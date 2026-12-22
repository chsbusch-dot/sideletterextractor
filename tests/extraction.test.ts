import { describe, expect, it } from 'vitest';
import { buildExtractionRequest, DEFAULT_MODEL, readExtraction } from '../lib/extraction';
import { EXTRACTION_SCHEMA } from '../lib/prompt';

type Node = { type?: unknown; properties?: Record<string, Node>; items?: Node } & Record<string, unknown>;

function objects(node: Node): Node[] {
  const kids = [...Object.values(node.properties ?? {}), ...(node.items ? [node.items] : [])];
  return [...(node.type === 'object' ? [node] : []), ...kids.flatMap(objects)];
}

describe('buildExtractionRequest', () => {
  const req = buildExtractionRequest(DEFAULT_MODEL, [{ type: 'text', text: 'x' }]);

  it('sends no parameter that the 5.5 models reject', () => {
    expect(req).not.toHaveProperty('tool_choice');
    expect(req).not.toHaveProperty('temperature');
    expect(req.thinking).toEqual({ type: 'adaptive' });
  });

  it('closes every object in the schema and requires every field', () => {
    const all = objects(EXTRACTION_SCHEMA as unknown as Node);
    expect(all).toHaveLength(3);
    for (const o of all) {
      expect(o.additionalProperties).toBe(false);
      expect(o.required).toEqual(Object.keys(o.properties!));
    }
  });
});

describe('readExtraction', () => {
  const text = (t: string) => [{ type: 'text' as const, text: t, citations: null }];

  it('reads the JSON after a thinking block', () => {
    const out = readExtraction({
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: '', signature: 's' },
        ...text('{"obligations":[]}'),
      ],
    });
    expect(out).toEqual({ ok: true, data: { obligations: [] } });
  });

  it.each(['refusal', 'max_tokens', 'model_context_window_exceeded'] as const)(
    'fails on %s even when the text parses',
    (stop_reason) => {
      expect(readExtraction({ stop_reason, content: text('{"obligations":[]}') }).ok).toBe(false);
    }
  );

  it('fails on broken JSON', () => {
    expect(readExtraction({ stop_reason: 'end_turn', content: text('{"obl') }).ok).toBe(false);
  });
});
