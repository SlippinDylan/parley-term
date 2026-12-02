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
  readRecentFiles,
  safeReadUtf8,
} from './base.js';

export interface GrokAdapterOptions {
  grokHome?: string;
}

export class GrokAdapter implements AgentAdapter {
  readonly kind = 'grok' as const;
  readonly defaultCommand = 'grok';
  private readonly grokHome: string;

  constructor(options: GrokAdapterOptions = {}) {
    this.grokHome =
      options.grokHome ?? process.env.GROK_HOME ?? path.join(os.homedir(), '.grok');
  }

  defaultArgs(): string[] {
    return [];
  }

  preEnterDelayMs(text: string): number {
    return computePreEnterDelayMs(text, 120);
  }

  matchesProcess(titleOrCommand: string): boolean {
    return /\bgrok\b/i.test(titleOrCommand);
  }

  async findSessionFile(options: FindSessionOptions): Promise<string | undefined> {
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_SESSION_MAX_AGE_MS;
    const candidateDirs = [
      path.join(this.grokHome, 'sessions'),
      path.join(this.grokHome, 'history'),
      this.grokHome,
    ];

    const candidates: Array<{ path: string; mtimeMs: number }> = [];
    for (const dir of candidateDirs) {
      const files = await readRecentFiles(
        dir,
        (name) =>
          (name.endsWith('.jsonl') || name.endsWith('.json')) &&
          name !== 'config.json' &&
          name !== 'auth.json',
        maxAgeMs,
        options.minMtimeMs,
      );
      for (const file of files) {
        if (options.excludePaths?.has(file.path)) {
          continue;
        }
        if (options.sessionId && file.path.includes(options.sessionId)) {
          return file.path;
        }
        candidates.push(file);
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (options.cwd) {
      const normalizedCwd = path.resolve(options.cwd);
      for (const candidate of candidates) {
        try {
          const head = (await fs.readFile(candidate.path, 'utf8')).slice(0, 4096);
          if (head.includes(normalizedCwd)) {
            return candidate.path;
          }
        } catch {
          // Ignore unreadable candidate.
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
      parseGrokSession(raw);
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
    const { messages } = parseGrokSession(raw);
    return limit > 0 ? messages.slice(-limit) : messages;
  }
}

function parseGrokSession(raw: string): {
  messages: SessionMessage[];
  lastAssistantIdx: number;
  lastUserIdx: number;
  explicitDone: boolean;
} {
  const trimmed = raw.trim();
  let items: Record<string, unknown>[] = [];
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (Array.isArray(obj.messages)) {
        items = obj.messages.filter(
          (m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'),
        );
      } else {
        items = [obj];
      }
    } catch {
      items = parseJsonlObjects(raw);
    }
  } else {
    items = parseJsonlObjects(raw);
  }

  const messages: SessionMessage[] = [];
  let lastAssistantIdx = -1;
  let lastUserIdx = -1;
  let explicitDone = false;

  items.forEach((item, idx) => {
    const type = typeof item.type === 'string' ? item.type : '';
    const role = typeof item.role === 'string' ? item.role : '';
    const timestamp = typeof item.timestamp === 'string' ? item.timestamp : undefined;
    const text = extractTextContent(item.content ?? item.message ?? item.text);

    if (role === 'user' || type === 'user_message') {
      lastUserIdx = idx;
      explicitDone = false;
      if (text) {
        messages.push({ role: 'user', text, timestamp });
      }
      return;
    }

    if (role === 'assistant' || type === 'assistant_message' || type === 'turn_completed') {
      if (text) {
        lastAssistantIdx = idx;
        messages.push({ role: 'assistant', text, timestamp });
      }
      if (type === 'turn_completed' || item.status === 'completed' || text.length > 0) {
        lastAssistantIdx = idx;
        explicitDone = true;
      }
    }
  });

  return { messages, lastAssistantIdx, lastUserIdx, explicitDone };
}
