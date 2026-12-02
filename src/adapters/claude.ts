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
  readRecentFiles,
  safeReadUtf8,
  slugifyClaudeProjectPath,
} from './base.js';

export interface ClaudeAdapterOptions {
  projectsDir?: string;
}

const CLAUDE_PARLEY_ALLOWED_TOOLS = [
  'mcp__parley-term__list_agents',
  'mcp__parley-term__open_agent',
  'mcp__parley-term__send_message',
  'mcp__parley-term__wait_for_reply',
  'mcp__parley-term__read_history',
  'mcp__parley-term__send_key',
  'mcp__parley-term__close_agent',
].join(',');

export class ClaudeAdapter implements AgentAdapter {
  readonly kind = 'claude' as const;
  readonly defaultCommand = 'claude';
  readonly startupDelayMs = 1500;
  private readonly projectsDir: string;

  constructor(options: ClaudeAdapterOptions = {}) {
    this.projectsDir =
      options.projectsDir ?? path.join(os.homedir(), '.claude', 'projects');
  }

  defaultArgs(): string[] {
    return [];
  }

  permissionArgs(mode: PermissionMode): string[] {
    if (mode === 'auto') {
      return ['--permission-mode', 'acceptEdits', '--allowedTools', CLAUDE_PARLEY_ALLOWED_TOOLS];
    }
    if (mode === 'bypass') {
      return ['--dangerously-skip-permissions'];
    }
    return [];
  }

  preEnterDelayMs(text: string): number {
    return computePreEnterDelayMs(text, 80);
  }

  matchesProcess(titleOrCommand: string): boolean {
    return /\bclaude\b/i.test(titleOrCommand);
  }

  async findSessionFile(options: FindSessionOptions): Promise<string | undefined> {
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_SESSION_MAX_AGE_MS;
    const candidateDirs: string[] = [];

    if (options.cwd) {
      candidateDirs.push(
        path.join(this.projectsDir, slugifyClaudeProjectPath(path.resolve(options.cwd))),
      );
    } else {
      try {
        const entries = await fs.readdir(this.projectsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            candidateDirs.push(path.join(this.projectsDir, entry.name));
          }
        }
      } catch {
        return undefined;
      }
    }

    const candidates: Array<{ path: string; mtimeMs: number }> = [];
    for (const dir of candidateDirs) {
      const files = await readRecentFiles(
        dir,
        (name) => name.endsWith('.jsonl') && !name.startsWith('agent-'),
        maxAgeMs,
        options.minMtimeMs,
      );
      for (const file of files) {
        if (options.excludePaths?.has(file.path)) {
          continue;
        }
        if (options.sessionId && path.basename(file.path, '.jsonl') === options.sessionId) {
          return file.path;
        }
        candidates.push(file);
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0]?.path;
  }

  async readTurnState(sessionPath: string): Promise<TurnState> {
    const raw = await safeReadUtf8(sessionPath);
    if (!raw) {
      return { status: 'unknown', messageCount: 0, sessionPath };
    }

    const { messages, lastAssistantIdx, lastUserIdx, explicitDone, explicitWorking } =
      parseClaudeEntries(parseJsonlObjects(raw));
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
    const { messages } = parseClaudeEntries(parseJsonlObjects(raw));
    return limit > 0 ? messages.slice(-limit) : messages;
  }
}

function parseClaudeEntries(entries: Record<string, unknown>[]): {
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
    if (entry.isMeta === true) {
      return;
    }

    const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
    const entryType = typeof entry.type === 'string' ? entry.type : '';
    if (
      entryType === 'api-request-blob' ||
      entryType === 'api-request' ||
      entryType === 'api-request-shape'
    ) {
      return;
    }

    const msgObj =
      entry.message && typeof entry.message === 'object'
        ? (entry.message as Record<string, unknown>)
        : entry;

    const role =
      typeof msgObj.role === 'string'
        ? msgObj.role
        : entryType === 'user' || entryType === 'assistant'
          ? entryType
          : '';

    const rawContent = msgObj.content ?? entry.content;
    const text = extractTextContent(rawContent);
    if (role === 'user') {
      // Tool result user frames do not necessarily mean a human prompt unless text is present.
      if (text) {
        lastUserIdx = idx;
        explicitDone = false;
        explicitWorking = true;
        messages.push({ role: 'user', text, timestamp });
      }
      return;
    }

    if (role === 'assistant') {
      const stopReason =
        typeof msgObj.stop_reason === 'string' ? msgObj.stop_reason : undefined;
      const hasToolUse =
        Array.isArray(rawContent) &&
        rawContent.some(
          (block) =>
            block && typeof block === 'object' && (block as Record<string, unknown>).type === 'tool_use',
        );

      if (text) {
        lastAssistantIdx = idx;
        messages.push({ role: 'assistant', text, timestamp });
      }
      if (stopReason === 'end_turn') {
        lastAssistantIdx = idx;
        explicitDone = true;
        explicitWorking = false;
      } else if (stopReason === 'tool_use' || hasToolUse) {
        explicitDone = false;
        explicitWorking = true;
      } else if (text) {
        explicitWorking = false;
      }
      return;
    }

    if (
      entryType === 'system' &&
      (entry.subtype === 'stop_hook_summary' || entry.subtype === 'turn_duration')
    ) {
      lastAssistantIdx = idx;
      explicitDone = true;
      explicitWorking = false;
    }
  });

  return { messages, lastAssistantIdx, lastUserIdx, explicitDone, explicitWorking };
}
