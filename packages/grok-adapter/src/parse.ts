// packages/grok-adapter/src/parse.ts
//
// Parsers for Grok Build CLI headless output.
//
// `grok --output-format streaming-json` prints one JSON object per line. Each
// object has a `type`; the ones Fixy cares about are:
//   thought          { data }                        reasoning chunk
//   text             { data }                        response text chunk
//   tool_call        { toolCallId, toolName, ... }   tool started
//   tool_call_update { toolCallId, status, ... }     tool progress / result
//   end              { sessionId, usage, ... }       always the last line
//   error            { message }                     failure
// Unknown types are ignored, as the Grok docs recommend.
//
// `--output-format json` (one object at the end, with `text` and `sessionId`)
// is also accepted, so users who override the format via `grokArgs` still work.

export interface GrokStreamResult {
  sessionId: string | null;
  summary: string;
  errorMessage: string | null;
  inputTokens?: number;
  outputTokens?: number;
}

export type GrokEvent = Record<string, unknown> & { type?: unknown };

export function tryParseJson(line: string): GrokEvent | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as GrokEvent;
    }
    return null;
  } catch {
    return null;
  }
}

/** Text carried by a `text` or `thought` chunk. Grok uses `data`; fall back defensively. */
export function chunkText(obj: GrokEvent): string {
  for (const key of ['data', 'text', 'content']) {
    const value = obj[key];
    if (typeof value === 'string') return value;
  }
  return '';
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readUsage(usage: unknown): { inputTokens?: number; outputTokens?: number } {
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return {};
  const u = usage as Record<string, unknown>;
  const out: { inputTokens?: number; outputTokens?: number } = {};
  if (typeof u['input_tokens'] === 'number') out.inputTokens = u['input_tokens'];
  if (typeof u['output_tokens'] === 'number') out.outputTokens = u['output_tokens'];
  return out;
}

export function parseGrokStreamJson(stdout: string): GrokStreamResult {
  if (stdout.trim().length === 0) {
    return { sessionId: null, summary: '', errorMessage: null };
  }

  let sessionId: string | null = null;
  let errorMessage: string | null = null;
  let finalText: string | null = null;
  const textChunks: string[] = [];
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let sawJson = false;

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const obj = tryParseJson(line);
    if (obj === null) continue;
    sawJson = true;

    const type = obj['type'];

    if (type === 'text') {
      textChunks.push(chunkText(obj));
    } else if (type === 'end') {
      sessionId = asNonEmptyString(obj['sessionId']) ?? sessionId;
      const usage = readUsage(obj['usage']);
      inputTokens = usage.inputTokens ?? inputTokens;
      outputTokens = usage.outputTokens ?? outputTokens;
    } else if (type === 'error') {
      errorMessage = asNonEmptyString(obj['message']) ?? 'grok reported an error';
    } else if (type === undefined && typeof obj['text'] === 'string') {
      // `--output-format json`: a single object with no `type`.
      finalText = obj['text'];
      sessionId = asNonEmptyString(obj['sessionId']) ?? sessionId;
      const usage = readUsage(obj['usage']);
      inputTokens = usage.inputTokens ?? inputTokens;
      outputTokens = usage.outputTokens ?? outputTokens;
    }
  }

  // Plain-text output (e.g. `--output-format plain` via grokArgs): use it as-is.
  if (!sawJson) {
    return { sessionId: null, summary: stdout.trim(), errorMessage: null };
  }

  const summary = (finalText ?? textChunks.join('')).trim();
  return { sessionId, summary, errorMessage, inputTokens, outputTokens };
}
