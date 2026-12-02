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
  resolveSessionCutoffMs,
  safeReadUtf8,
} from './base.js';

const GROK_METADATA_FILES = new Set([
  'config.json',
  'auth.json',
  'active_sessions.json',
  'CHANGELOG.json',
  'models_cache.json',
  'settings_cache.json',
  'slash-mru.json',
  'tip_cursor.json',
  'version.json',
  'summary.json',
  'signals.json',
  'usage.json',
  'resources_state.json',
  'tool_definitions.json',
  'announcement_state.json',
  'prompt_context.json',
  'prompt_history.jsonl',
]);

export interface GrokAdapterOptions {
  grokHome?: string;
}

export class GrokAdapter implements AgentAdapter {
  readonly kind = 'grok' as const;
  readonly defaultCommand = 'grok';
  readonly startupDelayMs = 1500;
  private readonly grokHome: string;

  constructor(options: GrokAdapterOptions = {}) {
    this.grokHome =
      options.grokHome ?? process.env.GROK_HOME ?? path.join(os.homedir(), '.grok');
  }

  defaultArgs(): string[] {
    return [];
  }

  permissionArgs(mode: PermissionMode): string[] {
    if (mode === 'auto') {
      return ['--always-approve'];
    }
    if (mode === 'bypass') {
      return ['--permission-mode', 'bypassPermissions', '--sandbox', 'off'];
    }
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
    const cutoff = resolveSessionCutoffMs(maxAgeMs, options.minMtimeMs);
    const sessionsRoot = path.join(this.grokHome, 'sessions');

    // Grok 1.x stores active PID->session mappings in active_sessions.json as an index.
    const activeMatch = await this.findFromActiveSessions(sessionsRoot, options, cutoff);
    if (activeMatch) {
      return activeMatch;
    }

    // Grok 1.x nests sessions under ~/.grok/sessions/<encodeURIComponent(cwd)>/<session_id>/chat_history.jsonl.
    const nestedMatch = await this.findNestedChatHistory(sessionsRoot, options, cutoff);
    if (nestedMatch) {
      return nestedMatch;
    }

    // Legacy flat layout fallback under sessions/ and history/.
    const legacyDirs = [sessionsRoot, path.join(this.grokHome, 'history')];
    const candidates: Array<{ path: string; mtimeMs: number }> = [];
    for (const dir of legacyDirs) {
      const files = await readRecentFiles(
        dir,
        (name) =>
          (name.endsWith('.jsonl') || name.endsWith('.json')) &&
          !GROK_METADATA_FILES.has(name),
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
          const head = (await fs.readFile(candidate.path, 'utf8')).slice(0, 8192);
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

    const parsed = parseGrokSession(raw);
    let { explicitDone, explicitWorking } = parsed;
    let pendingPermissionReason: string | undefined;

    if (path.basename(sessionPath) === 'chat_history.jsonl') {
      const eventsPath = path.join(path.dirname(sessionPath), 'events.jsonl');
      const eventsRaw = await safeReadUtf8(eventsPath);
      if (eventsRaw) {
        const eventSignals = parseGrokEvents(parseJsonlObjects(eventsRaw));
        pendingPermissionReason = eventSignals.pendingPermissionReason;
        if (eventSignals.turnEnded !== undefined) {
          explicitDone = eventSignals.turnEnded;
          explicitWorking = !eventSignals.turnEnded;
        }
      }
    }

    const baseState = buildTurnStateFromMessages(
      sessionPath,
      parsed.messages,
      parsed.lastAssistantIdx,
      parsed.lastUserIdx,
      explicitDone,
      explicitWorking,
    );

    if (pendingPermissionReason) {
      return {
        ...baseState,
        status: 'waiting_for_user',
        reason: pendingPermissionReason,
      };
    }

    return baseState;
  }

  async readMessages(sessionPath: string, limit: number): Promise<SessionMessage[]> {
    const raw = await safeReadUtf8(sessionPath);
    if (!raw) {
      return [];
    }
    const { messages } = parseGrokSession(raw);
    return limit > 0 ? messages.slice(-limit) : messages;
  }

  private async findFromActiveSessions(
    sessionsRoot: string,
    options: FindSessionOptions,
    cutoff: number,
  ): Promise<string | undefined> {
    const indexRaw = await safeReadUtf8(path.join(this.grokHome, 'active_sessions.json'));
    if (!indexRaw) {
      return undefined;
    }

    let entries: unknown[];
    try {
      const parsed: unknown = JSON.parse(indexRaw);
      entries = Array.isArray(parsed) ? parsed : [];
    } catch {
      return undefined;
    }

    const normalizedCwd = options.cwd ? path.resolve(options.cwd) : undefined;
    const matched: Array<{ path: string; mtimeMs: number; pidExact: boolean }> = [];

    for (const item of entries) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const rec = item as Record<string, unknown>;
      const sessionId = typeof rec.session_id === 'string' ? rec.session_id : undefined;
      const entryCwd = typeof rec.cwd === 'string' ? path.resolve(rec.cwd) : undefined;
      const entryPid = typeof rec.pid === 'number' ? rec.pid : undefined;
      if (!sessionId || !entryCwd) {
        continue;
      }
      if (options.sessionId && sessionId !== options.sessionId) {
        continue;
      }
      if (normalizedCwd && entryCwd !== normalizedCwd) {
        continue;
      }

      const candidatePath = path.join(
        sessionsRoot,
        encodeURIComponent(entryCwd),
        sessionId,
        'chat_history.jsonl',
      );
      if (options.excludePaths?.has(candidatePath)) {
        continue;
      }

      try {
        const stat = await fs.stat(candidatePath);
        if (stat.isFile() && stat.mtimeMs >= cutoff) {
          matched.push({
            path: candidatePath,
            mtimeMs: stat.mtimeMs,
            pidExact: options.pid !== undefined && entryPid === options.pid,
          });
        }
      } catch {
        // Session directory may not have written chat_history.jsonl yet.
      }
    }

    matched.sort((a, b) => {
      if (a.pidExact !== b.pidExact) {
        return a.pidExact ? -1 : 1;
      }
      return b.mtimeMs - a.mtimeMs;
    });
    return matched[0]?.path;
  }

  private async findNestedChatHistory(
    sessionsRoot: string,
    options: FindSessionOptions,
    cutoff: number,
  ): Promise<string | undefined> {
    const cwdDirs: string[] = [];
    if (options.cwd) {
      cwdDirs.push(path.join(sessionsRoot, encodeURIComponent(path.resolve(options.cwd))));
    } else {
      try {
        const entries = await fs.readdir(sessionsRoot, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            cwdDirs.push(path.join(sessionsRoot, entry.name));
          }
        }
      } catch {
        return undefined;
      }
    }

    const candidates: Array<{ path: string; mtimeMs: number }> = [];
    for (const cwdDir of cwdDirs) {
      let sessionEntries: Array<{ name: string; isDirectory: () => boolean }>;
      try {
        sessionEntries = await fs.readdir(cwdDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of sessionEntries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const chatPath = path.join(cwdDir, entry.name, 'chat_history.jsonl');
        if (options.excludePaths?.has(chatPath)) {
          continue;
        }
        if (options.sessionId && entry.name === options.sessionId) {
          try {
            const stat = await fs.stat(chatPath);
            if (stat.isFile()) {
              return chatPath;
            }
          } catch {
            // Continue scanning.
          }
        }
        try {
          const stat = await fs.stat(chatPath);
          if (stat.isFile() && stat.mtimeMs >= cutoff) {
            candidates.push({ path: chatPath, mtimeMs: stat.mtimeMs });
          }
        } catch {
          // Skip subdirectories without chat_history.jsonl.
        }
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0]?.path;
  }
}

function parseGrokSession(raw: string): {
  messages: SessionMessage[];
  lastAssistantIdx: number;
  lastUserIdx: number;
  explicitDone: boolean;
  explicitWorking: boolean;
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
  let explicitWorking = false;

  items.forEach((item, idx) => {
    const type = typeof item.type === 'string' ? item.type : '';
    const role = typeof item.role === 'string' ? item.role : '';
    const timestamp = typeof item.timestamp === 'string' ? item.timestamp : undefined;
    const rawText = extractTextContent(item.content ?? item.message ?? item.text);

    if (role === 'user' || type === 'user' || type === 'user_message') {
      if (isGrokInjectedSystemFrame(rawText)) {
        return;
      }
      const cleanText = stripUserQueryTags(rawText);
      lastUserIdx = idx;
      explicitDone = false;
      explicitWorking = true;
      if (cleanText) {
        messages.push({ role: 'user', text: cleanText, timestamp });
      }
      return;
    }

    if (
      role === 'assistant' ||
      type === 'assistant' ||
      type === 'assistant_message' ||
      type === 'turn_completed'
    ) {
      const hasToolCalls = Array.isArray(item.tool_calls) && item.tool_calls.length > 0;
      if (rawText) {
        lastAssistantIdx = idx;
        messages.push({ role: 'assistant', text: rawText, timestamp });
      }
      if (hasToolCalls && !rawText) {
        explicitDone = false;
        explicitWorking = true;
      } else if (
        type === 'turn_completed' ||
        item.status === 'completed' ||
        (rawText.length > 0 && !hasToolCalls)
      ) {
        lastAssistantIdx = idx;
        explicitDone = true;
        explicitWorking = false;
      }
    }
  });

  return { messages, lastAssistantIdx, lastUserIdx, explicitDone, explicitWorking };
}

function parseGrokEvents(events: Record<string, unknown>[]): {
  pendingPermissionReason?: string;
  turnEnded?: boolean;
} {
  let pendingPermissionReason: string | undefined;
  let turnEnded: boolean | undefined;

  for (const event of events) {
    const type = typeof event.type === 'string' ? event.type : '';
    if (type === 'permission_requested') {
      const toolName = typeof event.tool_name === 'string' ? event.tool_name : 'unknown';
      pendingPermissionReason = `Grok requested permission for tool: ${toolName}`;
      turnEnded = false;
    } else if (type === 'permission_resolved') {
      pendingPermissionReason = undefined;
    } else if (
      type === 'loop_started' ||
      type === 'tool_started' ||
      (type === 'phase_changed' &&
        (event.phase === 'waiting_for_model' ||
          event.phase === 'tool_execution' ||
          event.phase === 'streaming_text' ||
          event.phase === 'permission_prompt'))
    ) {
      turnEnded = false;
    } else if (type === 'turn_ended') {
      pendingPermissionReason = undefined;
      turnEnded = event.outcome === 'completed' || event.outcome === undefined;
    }
  }

  return { pendingPermissionReason, turnEnded };
}

function isGrokInjectedSystemFrame(text: string): boolean {
  return (
    text.startsWith('<user_info>') ||
    text.startsWith('<rules>') ||
    text.startsWith('<system-reminder>')
  );
}

function stripUserQueryTags(text: string): string {
  return text
    .replace(/^<user_query>\s*/i, '')
    .replace(/\s*<\/user_query>$/i, '')
    .trim();
}
