import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentAdapter,
  FindSessionOptions,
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
  private readonly brainDir: string;

  constructor(options: AntigravityAdapterOptions = {}) {
    this.brainDir =
      options.brainDir ??
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
  }

  defaultArgs(): string[] {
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
      return undefined;
    }

    return candidates[0]?.path;
  }

  async readTurnState(sessionPath: string): Promise<TurnState> {
    const raw = await safeReadUtf8(sessionPath);
    if (!raw) {
      return { status: 'unknown', messageCount: 0, sessionPath };
    }

    const { messages, lastAssistantIdx, lastUserIdx, explicitDone } =
      parseAntigravityEntries(parseJsonlObjects(raw));
    return buildTurnStateFromMessages(
      sessionPath,
      messages,
      lastAssistantIdx,
      lastUserIdx,
      explicitDone,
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
} {
  const messages: SessionMessage[] = [];
  let lastAssistantIdx = -1;
  let lastUserIdx = -1;
  let explicitDone = false;

  entries.forEach((entry, idx) => {
    const type = typeof entry.type === 'string' ? entry.type : '';
    const status = typeof entry.status === 'string' ? entry.status : '';
    const timestamp = typeof entry.created_at === 'string' ? entry.created_at : undefined;
    const text = extractTextContent(entry.content);

    if (type === 'USER_INPUT') {
      lastUserIdx = idx;
      explicitDone = false;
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
      if (status === 'DONE' && toolCalls.length === 0 && text.length > 0) {
        lastAssistantIdx = idx;
        explicitDone = true;
      } else if (toolCalls.length > 0) {
        explicitDone = false;
      }
    }
  });

  return { messages, lastAssistantIdx, lastUserIdx, explicitDone };
}

async function readTranscriptHead(filePath: string): Promise<string> {
  try {
    const handle = await fs.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(16 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
}
