import type Anthropic from '@anthropic-ai/sdk';
import { EXTRACTION_SCHEMA, SYSTEM_PROMPT } from './prompt';

export const DEFAULT_MODEL = 'claude-opus-5-5';
export const FALLBACK_MODEL = 'claude-sonnet-5-5';

/**
 * Request for one extraction. Works on Claude 4.6 and later, so ANTHROPIC_MODEL
 * may still name an older model. Structured outputs replace the forced tool call,
 * which the 5.5 models reject with a 400. max_tokens covers thinking plus rows.
 */
export function buildExtractionRequest(
  model: string,
  content: Anthropic.ContentBlockParam[]
): Anthropic.MessageStreamParams {
  return {
    model,
    max_tokens: 32_000,
    thinking: { type: 'adaptive' },
    output_config: {
      effort: 'medium',
      format: { type: 'json_schema', schema: EXTRACTION_SCHEMA },
    },
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content }],
  };
}

export type ExtractionOutput = { ok: true; data: unknown } | { ok: false; error: string };

/** The JSON is only complete, and only follows the schema, when stop_reason is end_turn. */
export function readExtraction(
  message: Pick<Anthropic.Message, 'stop_reason' | 'content'>
): ExtractionOutput {
  if (message.stop_reason === 'refusal') {
    return { ok: false, error: 'The model declined to process this document.' };
  }
  if (message.stop_reason === 'max_tokens') {
    return {
      ok: false,
      error: 'The document produced more rows than fit in one run. Split it and try again.',
    };
  }
  if (message.stop_reason !== 'end_turn') {
    return { ok: false, error: 'The model did not finish the extraction. Try again.' };
  }
  const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, error: 'The model returned unreadable output. Try again.' };
  }
}
