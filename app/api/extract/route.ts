import Anthropic from '@anthropic-ai/sdk';
import { NextResponse } from 'next/server';
import { ExtractionResultSchema } from '@/lib/schema';
import { consumeDocument, getBalance, refundDocument, type ConsumeSource } from '@/lib/billing';
import { FREE_DOCUMENT_LIMIT } from '@/lib/leads';
import { formatUsd, PACKS } from '@/lib/pricing';
import { rateLimit, requestIp } from '@/lib/ratelimit';
import { sessionFromRequest } from '@/lib/session';
import {
  buildExtractionRequest,
  DEFAULT_MODEL,
  FALLBACK_MODEL,
  readExtraction,
} from '@/lib/extraction';
import { USER_PROMPT_PDF_INTRO, USER_PROMPT_TEXT } from '@/lib/prompt';

export const runtime = 'nodejs';
export const maxDuration = 180;

// Stop before Vercel kills the function at maxDuration, so the credit is refunded.
const MODEL_DEADLINE_MS = 165_000;
const MAX_TEXT_LEN = 250_000;
const MAX_PDF_BASE64_BYTES = 22 * 1024 * 1024;

function isOverload(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; message?: string };
  if (e.status === 529) return true;
  if (typeof e.message === 'string' && /overloaded/i.test(e.message)) return true;
  return false;
}

type ExtractBody = {
  text?: string;
  pdf?: string;
  filename?: string;
  lpa_text?: string;
  lpa_pdf?: string;
};

function asDoc(b64: string) {
  return {
    type: 'document' as const,
    source: {
      type: 'base64' as const,
      media_type: 'application/pdf' as const,
      data: b64,
    },
  };
}

export async function POST(req: Request) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: 'ANTHROPIC_API_KEY not set on the server.' },
      { status: 500 }
    );
  }

  let body: ExtractBody;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const hasPdf = typeof body.pdf === 'string' && body.pdf.length > 0;
  const hasText = typeof body.text === 'string' && body.text.trim().length > 0;
  if (!hasPdf && !hasText) {
    return NextResponse.json(
      { error: 'Provide either `pdf` (base64) or `text`.' },
      { status: 400 }
    );
  }

  if (hasPdf && body.pdf!.length > MAX_PDF_BASE64_BYTES) {
    return NextResponse.json(
      {
        error: `PDF payload is ${Math.round(
          body.pdf!.length / 1024 / 1024
        )} MB (base64); cap is ${Math.round(MAX_PDF_BASE64_BYTES / 1024 / 1024)} MB.`,
      },
      { status: 413 }
    );
  }

  if (hasText && body.text!.length > MAX_TEXT_LEN) {
    return NextResponse.json(
      {
        error: `Document text is ${body.text!.length} characters; cap is ${MAX_TEXT_LEN}.`,
      },
      { status: 413 }
    );
  }

  const hasLpaPdf = typeof body.lpa_pdf === 'string' && body.lpa_pdf.length > 0;
  const hasLpaText = typeof body.lpa_text === 'string' && body.lpa_text.trim().length > 0;
  const lpaProvided = hasLpaPdf || hasLpaText;

  const ip = requestIp(req);
  const burstOk = await rateLimit('extract-ip', ip, 10, 10 * 60);
  const dailyOk = await rateLimit('extract-ip-day', ip, 60, 24 * 60 * 60);
  if (!burstOk || !dailyOk) {
    return NextResponse.json(
      { error: 'Rate limit reached. Wait a few minutes and try again.' },
      { status: 429 }
    );
  }

  // Spend control, per verified email: the free allowance first, then purchased
  // credits. The middleware has already established that the caller has a
  // session; this bounds what that session can spend. Failed extractions are
  // refunded via fail() below so an Anthropic outage never eats a credit.
  const session = await sessionFromRequest(req);
  let consumed: ConsumeSource | null = null;
  if (session) {
    consumed = await consumeDocument(session.email);
    if (!consumed) {
      return NextResponse.json(
        {
          error: `You have used your ${FREE_DOCUMENT_LIMIT} free documents. Credits are ${formatUsd(PACKS.single.amountCents)} per document, or ${formatUsd(PACKS.ten.amountCents)} for ${PACKS.ten.credits}.`,
          quota_exhausted: true,
          can_purchase: true,
        },
        { status: 402 }
      );
    }
  }

  const fail = async (resp: NextResponse) => {
    if (session && consumed) await refundDocument(session.email, consumed);
    return resp;
  };

  const client = new Anthropic({ apiKey, maxRetries: 4 });
  const primaryModel = process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;

  type ContentBlock =
    | { type: 'text'; text: string }
    | ReturnType<typeof asDoc>;

  const userContent: ContentBlock[] = [];

  if (hasPdf) {
    userContent.push(asDoc(body.pdf!));
  }
  if (hasLpaPdf) {
    userContent.push({
      type: 'text',
      text: 'The following document is the Limited Partnership Agreement (LPA) for cross-reference:',
    });
    userContent.push(asDoc(body.lpa_pdf!));
  }
  if (hasPdf) {
    userContent.push({ type: 'text', text: USER_PROMPT_PDF_INTRO(lpaProvided) });
  } else {
    userContent.push({
      type: 'text',
      text: USER_PROMPT_TEXT(body.text!, hasLpaText ? body.lpa_text! : undefined),
    });
  }

  const deadline = AbortSignal.timeout(MODEL_DEADLINE_MS);
  const callModel = (m: string) =>
    client.messages
      .stream(buildExtractionRequest(m, userContent), { signal: deadline })
      .finalMessage();
  const timedOut = () =>
    fail(
      NextResponse.json(
        { error: 'The extraction took too long and was stopped. Try again.' },
        { status: 504 }
      )
    );

  let response;
  let modelUsed = primaryModel;
  let fellBack = false;
  try {
    response = await callModel(primaryModel);
  } catch (err) {
    if (deadline.aborted) return timedOut();
    if (isOverload(err) && primaryModel !== FALLBACK_MODEL) {
      try {
        response = await callModel(FALLBACK_MODEL);
        modelUsed = FALLBACK_MODEL;
        fellBack = true;
      } catch (err2) {
        if (deadline.aborted) return timedOut();
        const message = err2 instanceof Error ? err2.message : 'Unknown Anthropic error.';
        return fail(
          NextResponse.json(
            {
              error: isOverload(err2)
                ? `Anthropic is temporarily overloaded (both ${primaryModel} and ${FALLBACK_MODEL}). Wait 30 seconds and try again — your inputs are preserved.`
                : `Extraction failed on fallback model: ${message}`,
            },
            { status: 503 }
          )
        );
      }
    } else {
      const message = err instanceof Error ? err.message : 'Unknown Anthropic error.';
      return fail(
        NextResponse.json(
          {
            error: isOverload(err)
              ? `Anthropic is temporarily overloaded. Wait 30 seconds and try again — your inputs are preserved.`
              : `Extraction failed: ${message}`,
          },
          { status: isOverload(err) ? 503 : 502 }
        )
      );
    }
  }

  const output = readExtraction(response);
  if (!output.ok) {
    return fail(NextResponse.json({ error: output.error }, { status: 502 }));
  }

  const parsed = ExtractionResultSchema.safeParse(output.data);
  if (!parsed.success) {
    return fail(
      NextResponse.json(
        {
          error: 'Model output failed schema validation.',
          details: parsed.error.flatten(),
          raw: output.data,
        },
        { status: 502 }
      )
    );
  }

  const balance = session ? await getBalance(session.email).catch(() => null) : null;

  return NextResponse.json({
    obligations: parsed.data.obligations,
    model: modelUsed,
    fell_back: fellBack,
    usage: response.usage,
    filename: body.filename ?? null,
    balance,
  });
}
