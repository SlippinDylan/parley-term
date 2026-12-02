import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentAdapter,
  FindSessionOptions,
  PermissionMode,
  SessionMessage,
  TurnState,
} from '../types.js';
import {
  buildTurnStateFromMessages,
  computePreEnterDelayMs,
  DEFAULT_SESSION_MAX_AGE_MS,
  extractTextContent,
  parseJsonlObjects,
  resolveSessionCutoffMs,
  safeReadUtf8,
} from './base.js';

export interface AntigravityAdapterOptions {
  brainDir?: string;
}

export class AntigravityAdapter implements AgentAdapter {
  readonly kind = 'antigravity' as const;
  readonly defaultCommand = 'agy';
  readonly startupDelayMs = 3000;
  private readonly brainDir: string;

  constructor(options: AntigravityAdapterOptions = {}) {
    this.brainDir =
      options.brainDir ??
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
  }

  defaultArgs(): string[] {
    return [];
  }

  permissionArgs(mode: PermissionMode): string[] {
    if (mode === 'auto') {
      return ['--mode', 'auto'];
    }
    if (mode === 'bypass') {
      return ['--dangerously-skip-permissions'];
    }
    return [];
  }

  preEnterDelayMs(text: string): number {
    return computePreEnterDelayMs(text, 100);
  }

  matchesProcess(titleOrCommand: string): boolean {
    return /\b(agy|antigravity)\b/i.test(titleOrCommand);
  }

  async findSessionFile(options: FindSessionOptions): Promise<string | undefined> {
    if (options.sessionId) {
      const directPath = path.join(
        this.brainDir,
        options.sessionId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      try {
        await fs.access(directPath);
        return directPath;
      } catch {
        // Fall back to scanning recent conversations.
      }
    }

    let dirs: string[];
    try {
      const entries = await fs.readdir(this.brainDir, { withFileTypes: true });
      dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return undefined;
    }

    const maxAgeMs = options.maxAgeMs ?? DEFAULT_SESSION_MAX_AGE_MS;
    const cutoff = resolveSessionCutoffMs(maxAgeMs, options.minMtimeMs);
    const candidates: Array<{ path: string; mtimeMs: number }> = [];

    for (const id of dirs) {
      const transcriptPath = path.join(
        this.brainDir,
        id,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      if (options.excludePaths?.has(transcriptPath)) {
        continue;
      }
      try {
        const stat = await fs.stat(transcriptPath);
        if (
          options.minMtimeMs !== undefined &&
          stat.birthtimeMs > 0 &&
          stat.birthtimeMs < cutoff
        ) {
          continue;
        }
        if (stat.isFile() && stat.mtimeMs >= cutoff) {
          candidates.push({ path: transcriptPath, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // Skip conversations without transcript logs.
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (options.cwd) {
      const normalizedCwd = path.resolve(options.cwd);
      for (const candidate of candidates) {
        const head = await readTranscriptHead(candidate.path);
        if (head.includes(normalizedCwd)) {
          return candidate.path;
        }
      }
      // Fresh Antigravity transcripts do not include cwd; minMtimeMs + excludePaths already isolate new tabs.
      if (options.minMtimeMs !== undefined) {
        return candidates[0]?.path;
      }
      return undefined;
    }

    return candidates[0]?.path;
  }

  async readTurnState(sessionPath: string): Promise<TurnState> {
    const raw = await safeReadUtf8(sessionPath);
    if (!raw) {
      return { status: 'unknown', messageCount: 0, sessionPath };
    }

    const { messages, lastAssistantIdx, lastUserIdx, explicitDone, explicitWorking } =
      parseAntigravityEntries(parseJsonlObjects(raw));
    return buildTurnStateFromMessages(
      sessionPath,
      messages,
      lastAssistantIdx,
      lastUserIdx,
      explicitDone,
      explicitWorking,
    );
  }

  async readMessages(sessionPath: string, limit: number): Promise<SessionMessage[]> {
    const raw = await safeReadUtf8(sessionPath);
    if (!raw) {
      return [];
    }
    const { messages } = parseAntigravityEntries(parseJsonlObjects(raw));
    return limit > 0 ? messages.slice(-limit) : messages;
  }
}

function parseAntigravityEntries(entries: Record<string, unknown>[]): {
  messages: SessionMessage[];
  lastAssistantIdx: number;
  lastUserIdx: number;
  explicitDone: boolean;
  explicitWorking: boolean;
} {
  const messages: SessionMessage[] = [];
  let lastAssistantIdx = -1;
  let lastUserIdx = -1;
  let explicitDone = false;
  let explicitWorking = false;

  entries.forEach((entry, idx) => {
    const type = typeof entry.type === 'string' ? entry.type : '';
    const status = typeof entry.status === 'string' ? entry.status : '';
    const timestamp = typeof entry.created_at === 'string' ? entry.created_at : undefined;
    const text = extractTextContent(entry.content);

    if (type === 'USER_INPUT') {
      lastUserIdx = idx;
      explicitDone = false;
      explicitWorking = true;
      if (text) {
        messages.push({ role: 'user', text, timestamp });
      }
      return;
    }

    if (type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      if (text) {
        lastAssistantIdx = idx;
        messages.push({ role: 'assistant', text, timestamp });
      }
      if (toolCalls.length > 0 || status !== 'DONE') {
        explicitDone = false;
        explicitWorking = true;
      } else if (status === 'DONE' && text.length > 0) {
        lastAssistantIdx = idx;
        explicitDone = true;
        explicitWorking = false;
      }
    }
  });

  return { messages, lastAssistantIdx, lastUserIdx, explicitDone, explicitWorking };
}

async function readTranscriptHead(filePath: string): Promise<string> {
  try {
    const handle = await fs.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
}
