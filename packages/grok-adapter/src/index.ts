// packages/grok-adapter/src/index.ts
//
// Adapter for xAI's Grok Build CLI (`grok`), driven in headless mode:
//   grok --prompt-file <tmp> --output-format streaming-json [--resume <id>]
//
// Notes on Grok's headless mode that shape this adapter:
// - Piped stdin is NOT read as the prompt, so the prompt goes through a temp
//   file (`--prompt-file`), which also avoids argv length limits.
// - Every `-p` call starts a fresh session; the `end` event carries the
//   `sessionId`, which we pass back with `--resume` on the next turn.
// - `--no-auto-update` keeps background update checks out of automated runs.
//
// A different, community "grok" CLI (superagent-ai/grok-cli) also installs a
// `grok` binary with incompatible flags; `probe()` detects and reports it.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  FixyAdapter,
  FixyModelInfo,
  FixyProbeResult,
  FixyExecutionContext,
  FixyExecutionResult,
} from '@fixy/core';

import {
  buildInheritedEnv,
  redactEnvForLogs,
  resolveCommand,
  runChildProcess,
} from '@fixy/adapter-utils';

import { loadSettings } from '@fixy/core';

import { chunkText, parseGrokStreamJson, tryParseJson } from './parse.js';

function grokHome(): string {
  return process.env['GROK_HOME'] ?? path.join(os.homedir(), '.grok');
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Best-effort file/command hint for a tool_call event. */
function toolTarget(obj: Record<string, unknown>): string | undefined {
  const locations = obj['locations'];
  if (Array.isArray(locations) && locations.length > 0) {
    const first = locations[0] as Record<string, unknown> | undefined;
    if (first && typeof first['path'] === 'string') return first['path'];
  }
  const raw = obj['rawInput'];
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const input = raw as Record<string, unknown>;
    for (const key of ['file_path', 'path', 'command']) {
      if (typeof input[key] === 'string') return input[key];
    }
  }
  return undefined;
}

class GrokAdapter implements FixyAdapter {
  readonly id = 'grok';
  readonly name = 'Grok Build';

  async probe(): Promise<FixyProbeResult> {
    let resolvedCommand: string;
    try {
      resolvedCommand = await resolveCommand('grok');
    } catch {
      return {
        available: false,
        version: null,
        authStatus: 'unknown',
        detail: 'grok CLI not found in PATH (install: https://x.ai/cli)',
      };
    }

    const env = buildInheritedEnv();
    let helpText: string;
    try {
      const help = await runChildProcess({
        command: resolvedCommand,
        args: ['--help'],
        cwd: process.cwd(),
        env,
        timeoutMs: 10_000,
      });
      helpText = help.stdout + help.stderr;
    } catch (err) {
      return {
        available: false,
        version: null,
        authStatus: 'unknown',
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    if (helpText.length > 0 && !helpText.includes('--output-format')) {
      return {
        available: false,
        version: null,
        authStatus: 'unknown',
        detail:
          "found a 'grok' command, but it isn't xAI's Grok Build CLI (no --output-format flag)",
      };
    }

    let version: string | null = null;
    try {
      const v = await runChildProcess({
        command: resolvedCommand,
        args: ['--version'],
        cwd: process.cwd(),
        env,
        timeoutMs: 5_000,
      });
      if (v.exitCode === 0) version = v.stdout.trim() || null;
    } catch {
      // --version isn't documented for Grok Build; a missing version is fine.
    }

    const hasApiKey = (process.env['XAI_API_KEY'] ?? '').length > 0;
    const hasCachedLogin = await fileExists(path.join(grokHome(), 'auth.json'));

    return {
      available: true,
      version,
      authStatus: hasApiKey || hasCachedLogin ? 'ok' : 'unknown',
      detail: hasApiKey || hasCachedLogin ? null : "if requests fail, run 'grok login'",
    };
  }

  async getActiveModel(): Promise<string | null> {
    const settings = await loadSettings();
    return settings.grokModel.trim() || null;
  }

  async listModels(): Promise<FixyModelInfo[]> {
    // `grok models` lists what the signed-in account can use. Its text format
    // isn't documented, so take the first token of lines that look like ids.
    try {
      const resolvedCommand = await resolveCommand('grok');
      const result = await runChildProcess({
        command: resolvedCommand,
        args: ['models'],
        cwd: process.cwd(),
        env: buildInheritedEnv(),
        timeoutMs: 10_000,
      });
      if (result.exitCode === 0) {
        const ids = new Set<string>();
        for (const line of result.stdout.split('\n')) {
          const token = line.trim().split(/\s+/)[0] ?? '';
          if (/^grok[\w.-]*$/i.test(token)) ids.add(token);
        }
        if (ids.size > 0) return [...ids].map((id) => ({ id }));
      }
    } catch {
      // Fall through to the current setting.
    }
    const current = await this.getActiveModel();
    return current ? [{ id: current, description: 'Currently active' }] : [];
  }

  async execute(ctx: FixyExecutionContext): Promise<FixyExecutionResult> {
    const settings = await loadSettings();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fixy-grok-'));
    const promptFile = path.join(tmpDir, 'prompt.txt');
    await fs.writeFile(promptFile, ctx.prompt, 'utf8');

    const args: string[] = [
      '--prompt-file',
      promptFile,
      '--output-format',
      'streaming-json',
      '--no-auto-update',
      '--cwd',
      ctx.threadContext.worktreePath,
    ];

    if (ctx.session) {
      args.push('--resume', ctx.session.sessionId);
    }

    const model = ctx.modelOverride?.trim() || settings.grokModel.trim();
    if (model.length > 0) {
      args.push('--model', model);
    }

    const extraArgsStr = ctx.adapterArgs?.['grok'] ?? settings.grokArgs;
    if (extraArgsStr.trim().length > 0) {
      args.push(...extraArgsStr.trim().split(/\s+/));
    }

    const env = buildInheritedEnv({});
    const resolvedCommand = await resolveCommand('grok');

    ctx.onMeta({
      resolvedCommand,
      args,
      cwd: ctx.threadContext.worktreePath,
      env: redactEnvForLogs(env),
    });

    const toolNames = new Map<string, string>();
    const finishedTools = new Set<string>();

    const forwardLine = (line: string): void => {
      const obj = tryParseJson(line);
      if (obj === null) {
        ctx.onLog('stdout', line + '\n');
        return;
      }
      const type = obj['type'];
      if (type === 'text') {
        const text = chunkText(obj);
        if (text.length > 0) {
          ctx.onLog('stdout', text);
          ctx.onEvent?.({ type: 'content', text });
        }
      } else if (type === 'thought') {
        const text = chunkText(obj);
        if (text.length > 0) ctx.onEvent?.({ type: 'thinking', text });
      } else if (type === 'tool_call') {
        const id = String(obj['toolCallId'] ?? '');
        const name = typeof obj['toolName'] === 'string' ? obj['toolName'] : 'tool';
        toolNames.set(id, name);
        const target = toolTarget(obj);
        ctx.onEvent?.({ type: 'tool_start', name, file: target, description: target });
      } else if (type === 'tool_call_update') {
        const id = String(obj['toolCallId'] ?? '');
        const status = obj['status'];
        if ((status === 'completed' || status === 'failed') && !finishedTools.has(id)) {
          finishedTools.add(id);
          ctx.onEvent?.({
            type: 'tool_end',
            name: toolNames.get(id) ?? 'tool',
            status: status === 'failed' ? 'error' : 'success',
          });
        }
      }
      // end / error / usage / plan / unknown types are handled after completion.
    };

    let stdoutLineBuffer = '';
    let result;
    try {
      result = await runChildProcess({
        command: resolvedCommand,
        args,
        cwd: ctx.threadContext.worktreePath,
        env,
        signal: ctx.signal,
        onLog: (stream, chunk) => {
          if (stream === 'stderr') {
            if (chunk.trim().length > 0) ctx.onLog('stderr', chunk);
            return;
          }
          stdoutLineBuffer += chunk;
          const lines = stdoutLineBuffer.split('\n');
          stdoutLineBuffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.length > 0) forwardLine(trimmed);
          }
        },
        onSpawn: ctx.onSpawn,
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    if (stdoutLineBuffer.trim().length > 0) {
      forwardLine(stdoutLineBuffer.trim());
    }

    const parsed = parseGrokStreamJson(result.stdout);

    const warnings: string[] = [];
    if (result.stderr.trim().length > 0) {
      warnings.push(result.stderr.trim());
    }

    let errorMessage: string | null = null;
    if (result.exitCode !== 0 && !result.timedOut) {
      const detail = parsed.errorMessage ?? result.stderr.trim();
      errorMessage =
        detail.length > 0
          ? `grok exited with code ${result.exitCode}: ${detail}`
          : `grok exited with code ${result.exitCode}`;
    } else if (parsed.errorMessage) {
      errorMessage = `grok reported an error: ${parsed.errorMessage}`;
    }

    // Keep the previous session if this turn didn't report one (e.g. it failed
    // before reaching the model), so the conversation isn't lost.
    const sessionId = parsed.sessionId ?? ctx.session?.sessionId ?? null;

    return {
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      summary: parsed.summary,
      session: sessionId ? { sessionId, params: {} } : null,
      patches: [],
      warnings,
      errorMessage,
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
    };
  }
}

export function createGrokAdapter(): FixyAdapter {
  return new GrokAdapter();
}

export { parseGrokStreamJson } from './parse.js';
