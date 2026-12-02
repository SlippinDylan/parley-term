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
  readFirstJsonlLine,
  readRecentFiles,
  safeReadUtf8,
} from './base.js';

export interface CodexAdapterOptions {
  sessionsDir?: string;
}

export class CodexAdapter implements AgentAdapter {
  readonly kind = 'codex' as const;
  readonly defaultCommand = 'codex';
  readonly startupDelayMs = 1500;
  private readonly sessionsDir: string;

  constructor(options: CodexAdapterOptions = {}) {
    this.sessionsDir =
      options.sessionsDir ?? path.join(os.homedir(), '.codex', 'sessions');
  }

  defaultArgs(): string[] {
    return ['-c', 'check_for_update_on_startup=false'];
  }

  permissionArgs(mode: PermissionMode): string[] {
    if (mode === 'auto') {
      return ['-a', 'never', '-s', 'workspace-write'];
    }
    if (mode === 'bypass') {
      return ['--dangerously-bypass-approvals-and-sandbox'];
    }
    return [];
  }

  preEnterDelayMs(text: string): number {
    return computePreEnterDelayMs(text, 500);
  }

  matchesProcess(titleOrCommand: string): boolean {
    return /\bcodex\b/i.test(titleOrCommand);
  }

  async findSessionFile(options: FindSessionOptions): Promise<string | undefined> {
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_SESSION_MAX_AGE_MS;
    const recentDirs = await listRecentDateDirs(this.sessionsDir, 3);

    const candidates: Array<{ path: string; mtimeMs: number }> = [];
    for (const dir of recentDirs) {
      const files = await readRecentFiles(
        dir,
        (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'),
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
        const meta = await readFirstJsonlLine(candidate.path);
        const payload =
          meta?.type === 'session_meta' && meta.payload && typeof meta.payload === 'object'
            ? (meta.payload as Record<string, unknown>)
            : undefined;
        if (
          options.sessionId &&
          typeof payload?.id === 'string' &&
          payload.id === options.sessionId
        ) {
          return candidate.path;
        }
        if (typeof payload?.cwd === 'string' && path.resolve(payload.cwd) === normalizedCwd) {
          return candidate.path;
        }
      }
      // Never fall back to another project's session when cwd is specified.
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
      parseCodexEvents(parseJsonlObjects(raw));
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
    const { messages } = parseCodexEvents(parseJsonlObjects(raw));
    return limit > 0 ? messages.slice(-limit) : messages;
  }
}

function parseCodexEvents(events: Record<string, unknown>[]): {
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
  let hasTaskLifecycle = false;

  events.forEach((event, idx) => {
    const eventType = typeof event.type === 'string' ? event.type : '';
    const timestamp = typeof event.timestamp === 'string' ? event.timestamp : undefined;

    if (eventType === 'event_msg' && event.payload && typeof event.payload === 'object') {
      const payload = event.payload as Record<string, unknown>;
      const payloadType = typeof payload.type === 'string' ? payload.type : '';
      if (payloadType === 'task_started') {
        hasTaskLifecycle = true;
      }
      if (payloadType === 'user_message' || payloadType === 'task_started') {
        lastUserIdx = idx;
        explicitDone = false;
        explicitWorking = true;
        const text = extractTextContent(payload.message ?? payload.text);
        if (text) {
          messages.push({ role: 'user', text, timestamp });
        }
      } else if (payloadType === 'agent_message' || payloadType === 'task_complete') {
        lastAssistantIdx = idx;
        explicitDone = true;
        explicitWorking = false;
        const text = extractTextContent(
          payload.last_agent_message ?? payload.message ?? payload.text,
        );
        if (text) {
          messages.push({ role: 'assistant', text, timestamp });
        }
      }
      return;
    }

    if (eventType === 'response_item' && event.payload && typeof event.payload === 'object') {
      const payload = event.payload as Record<string, unknown>;
      const payloadType = typeof payload.type === 'string' ? payload.type : '';
      const role = typeof payload.role === 'string' ? payload.role : '';
      if (payloadType === 'message' && role === 'user') {
        const text = extractTextContent(payload.content);
        if (text.startsWith('# AGENTS.md instructions')) {
          return;
        }
        lastUserIdx = idx;
        explicitDone = false;
        explicitWorking = true;
        if (text) {
          messages.push({ role: 'user', text, timestamp });
        }
      } else if (
        payloadType === 'function_call' ||
        payloadType === 'custom_tool_call' ||
        payloadType === 'mcp_tool_call'
      ) {
        explicitDone = false;
        explicitWorking = true;
      } else if (
        (payloadType === 'message' && role === 'assistant') ||
        payloadType === 'agent_message'
      ) {
        const text = extractTextContent(payload.content ?? payload.message);
        if (text) {
          lastAssistantIdx = idx;
          if (!hasTaskLifecycle) {
            explicitWorking = false;
          }
          messages.push({ role: 'assistant', text, timestamp });
        }
      }
      return;
    }

    if (eventType === 'turn.started') {
      lastUserIdx = idx;
      explicitDone = false;
      explicitWorking = true;
    } else if (eventType === 'turn.completed' || eventType === 'turn.failed') {
      lastAssistantIdx = idx;
      explicitDone = true;
      explicitWorking = false;
    }
  });

  return {
    messages: dedupeAdjacentMessages(messages),
    lastAssistantIdx,
    lastUserIdx,
    explicitDone,
    explicitWorking,
  };
}

function dedupeAdjacentMessages(messages: SessionMessage[]): SessionMessage[] {
  const result: SessionMessage[] = [];
  for (const msg of messages) {
    const prev = result.at(-1);
    if (prev && prev.role === msg.role && prev.text === msg.text) {
      continue;
    }
    result.push(msg);
  }
  return result;
}

async function listRecentDateDirs(rootDir: string, maxDirs: number): Promise<string[]> {
  const result: string[] = [];
  const years = await listSubdirsDesc(rootDir);
  for (const yearDir of years) {
    const months = await listSubdirsDesc(yearDir);
    for (const monthDir of months) {
      const days = await listSubdirsDesc(monthDir);
      for (const dayDir of days) {
        result.push(dayDir);
        if (result.length >= maxDirs) {
          return result;
        }
      }
    }
  }
  return result;
}

async function listSubdirsDesc(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}
