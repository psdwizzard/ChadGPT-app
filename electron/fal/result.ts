import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

export type Fields = Record<string, unknown>;

export function isObject(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Different relay versions put the same JSON in structuredContent, text, or both.
export function* payloads(result: CallToolResult): Generator<unknown> {
  if (result.structuredContent) yield result.structuredContent;
  for (const block of result.content) {
    if (block.type === 'resource_link') yield { url: block.uri, content_type: block.mimeType };
    if (block.type !== 'text') continue;
    const text = block.text.trim();
    if (text.startsWith('{') || text.startsWith('[')) {
      try { yield JSON.parse(text); continue; } catch { /* A plain text reply can start with a bracket. */ }
    }
    yield text;
  }
}

export function replyText(result: CallToolResult) {
  const text = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
  if (!result.structuredContent) return text;
  const json = JSON.stringify(result.structuredContent);
  return !text || text === json ? json : `${text}\n${json}`;
}
