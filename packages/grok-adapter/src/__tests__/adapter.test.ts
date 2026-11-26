import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createGrokAdapter } from '../index.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AdapterEvent, FixyExecutionContext, FixyInvocationMeta } from '@fixy/core';

let tmpDir: string;
let binDir: string;
let communityBinDir: string;
let originalPath: string;
let originalGrokHome: string | undefined;

// A fake Grok Build CLI that follows the documented headless behaviour.
const MOCK_GROK = `#!/bin/bash
if [[ "$1" == "--help" ]]; then
  echo "Usage: grok [OPTIONS]"
  echo "  --output-format <FMT>  plain | json | streaming-json"
  exit 0
fi
if [[ "$1" == "--version" ]]; then
  echo "grok 0.2.93"
  exit 0
fi

PROMPT_FILE=""
RESUME=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prompt-file) PROMPT_FILE="$2"; shift 2 ;;
    --resume) RESUME="$2"; shift 2 ;;
    *) shift ;;
  esac
done

PROMPT="$(cat "$PROMPT_FILE")"

if [[ "$PROMPT" == "FAIL" ]]; then
  echo '{"type":"error","message":"not authenticated"}'
  exit 1
fi

echo '{"type":"thought","data":"Thinking about it"}'
echo '{"type":"tool_call","toolCallId":"t1","toolName":"read_file","status":"pending","rawInput":{"path":"src/a.ts"}}'
echo '{"type":"tool_call_update","toolCallId":"t1","status":"in_progress"}'
echo '{"type":"tool_call_update","toolCallId":"t1","status":"completed"}'
if [[ -n "$RESUME" ]]; then
  echo '{"type":"text","data":"Resumed "}'
  echo '{"type":"text","data":"'"$RESUME"'"}'
  echo '{"type":"end","stopReason":"end_turn","sessionId":"'"$RESUME"'","usage":{"input_tokens":5,"output_tokens":2}}'
else
  echo '{"type":"text","data":"You said: "}'
  echo '{"type":"text","data":"'"$PROMPT"'"}'
  echo '{"type":"some_future_event","x":1}'
  echo '{"type":"end","stopReason":"end_turn","sessionId":"sess-123","usage":{"input_tokens":10,"output_tokens":4}}'
fi
exit 0
`;

// The unrelated community CLI that also installs as "grok".
const MOCK_COMMUNITY_GROK = `#!/bin/bash
if [[ "$1" == "--help" ]]; then
  echo "Usage: grok [options]"
  echo "  -p, --prompt <prompt>  process a single prompt and exit"
  echo "  --format <fmt>"
  exit 0
fi
exit 1
`;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixy-grok-test-'));
  binDir = path.join(tmpDir, 'bin');
  communityBinDir = path.join(tmpDir, 'community-bin');
  fs.mkdirSync(binDir);
  fs.mkdirSync(communityBinDir);
  fs.writeFileSync(path.join(binDir, 'grok'), MOCK_GROK, { mode: 0o755 });
  fs.writeFileSync(path.join(communityBinDir, 'grok'), MOCK_COMMUNITY_GROK, { mode: 0o755 });

  originalPath = process.env.PATH ?? '';
  originalGrokHome = process.env['GROK_HOME'];
  process.env.PATH = binDir + ':' + originalPath;
  process.env['GROK_HOME'] = path.join(tmpDir, 'grok-home');
});

afterAll(() => {
  process.env.PATH = originalPath;
  if (originalGrokHome === undefined) delete process.env['GROK_HOME'];
  else process.env['GROK_HOME'] = originalGrokHome;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeCtx(overrides: Partial<FixyExecutionContext> = {}): FixyExecutionContext {
  return {
    runId: 'test-run-001',
    agent: { id: 'grok', name: 'Grok Build' },
    threadContext: {
      threadId: 'thread-001',
      projectRoot: tmpDir,
      worktreePath: tmpDir,
      repoRef: null,
    },
    messages: [],
    prompt: 'Hello Grok',
    session: null,
    onLog: () => {},
    onMeta: () => {},
    onSpawn: () => {},
    signal: AbortSignal.timeout(30_000),
    ...overrides,
  } as unknown as FixyExecutionContext;
}

describe('GrokAdapter.probe()', () => {
  it('finds the Grok Build CLI and reports its version', async () => {
    const result = await createGrokAdapter().probe();
    expect(result.available).toBe(true);
    expect(result.version).toBe('grok 0.2.93');
  });

  it('reports auth ok when XAI_API_KEY is set', async () => {
    process.env['XAI_API_KEY'] = 'xai-test';
    try {
      const result = await createGrokAdapter().probe();
      expect(result.authStatus).toBe('ok');
    } finally {
      delete process.env['XAI_API_KEY'];
    }
  });

  it('reports available=false when grok is not on PATH', async () => {
    const savedPath = process.env.PATH;
    process.env.PATH = '/nonexistent-dir-fixy-test';
    try {
      const result = await createGrokAdapter().probe();
      expect(result.available).toBe(false);
      expect(result.detail).toContain('not found');
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('detects the unrelated community grok CLI', async () => {
    const savedPath = process.env.PATH;
    process.env.PATH = communityBinDir + ':' + originalPath;
    try {
      const result = await createGrokAdapter().probe();
      expect(result.available).toBe(false);
      expect(result.detail).toContain("isn't xAI's Grok Build");
    } finally {
      process.env.PATH = savedPath;
    }
  });
});

describe('GrokAdapter.execute()', () => {
  it('sends the prompt via --prompt-file and returns the streamed text', async () => {
    let meta: FixyInvocationMeta | null = null;
    let spawnPid: number | null = null;
    const result = await createGrokAdapter().execute(
      makeCtx({
        onMeta: (m: FixyInvocationMeta) => {
          meta = m;
        },
        onSpawn: (pid: number) => {
          spawnPid = pid;
        },
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.errorMessage).toBeNull();
    expect(result.summary).toBe('You said: Hello Grok');
    expect(result.inputTokens).toBe(10);
    expect(result.outputTokens).toBe(4);
    expect(spawnPid).toBeGreaterThan(0);

    const args = (meta as FixyInvocationMeta | null)?.args ?? [];
    expect(args).toContain('--prompt-file');
    expect(args).toContain('streaming-json');
    expect(args).toContain('--no-auto-update');
    expect(args).not.toContain('Hello Grok'); // prompt is never on the command line
  });

  it('removes the temporary prompt file afterwards', async () => {
    let promptFile = '';
    await createGrokAdapter().execute(
      makeCtx({
        onMeta: (m: FixyInvocationMeta) => {
          promptFile = m.args[m.args.indexOf('--prompt-file') + 1] ?? '';
        },
      }),
    );
    expect(promptFile).not.toBe('');
    expect(fs.existsSync(promptFile)).toBe(false);
  });

  it('returns the session id from the end event', async () => {
    const result = await createGrokAdapter().execute(makeCtx());
    expect(result.session).toEqual({ sessionId: 'sess-123', params: {} });
  });

  it('passes --resume when a session exists', async () => {
    let args: string[] = [];
    const result = await createGrokAdapter().execute(
      makeCtx({
        session: { sessionId: 'sess-777', params: {} },
        onMeta: (m: FixyInvocationMeta) => {
          args = m.args;
        },
      }),
    );
    expect(args).toContain('--resume');
    expect(args).toContain('sess-777');
    expect(result.summary).toBe('Resumed sess-777');
    expect(result.session?.sessionId).toBe('sess-777');
  });

  it('streams content, thinking and tool events', async () => {
    const events: AdapterEvent[] = [];
    const stdout: string[] = [];
    await createGrokAdapter().execute(
      makeCtx({
        onEvent: (e: AdapterEvent) => events.push(e),
        onLog: (stream, chunk) => {
          if (stream === 'stdout') stdout.push(chunk);
        },
      }),
    );

    expect(events).toContainEqual({ type: 'thinking', text: 'Thinking about it' });
    expect(events).toContainEqual({
      type: 'tool_start',
      name: 'read_file',
      file: 'src/a.ts',
      description: 'src/a.ts',
    });
    // Only one tool_end, for the "completed" update (not "in_progress").
    expect(events.filter((e) => e.type === 'tool_end')).toEqual([
      { type: 'tool_end', name: 'read_file', status: 'success' },
    ]);
    expect(stdout.join('')).toBe('You said: Hello Grok');
  });

  it('appends extra args and model', async () => {
    let args: string[] = [];
    await createGrokAdapter().execute(
      makeCtx({
        adapterArgs: { grok: '--effort high' },
        modelOverride: 'grok-4.6',
        onMeta: (m: FixyInvocationMeta) => {
          args = m.args;
        },
      }),
    );
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual([
      '--model',
      'grok-4.6',
    ]);
    expect(args.slice(-2)).toEqual(['--effort', 'high']);
  });

  it('reports the error message from an error event and keeps the old session', async () => {
    const result = await createGrokAdapter().execute(
      makeCtx({ prompt: 'FAIL', session: { sessionId: 'keep-me', params: {} } }),
    );
    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toBe('grok exited with code 1: not authenticated');
    expect(result.session?.sessionId).toBe('keep-me');
  });
});
