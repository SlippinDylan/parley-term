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

export interface OpenCodeAdapterOptions {
  storageDir?: string;
}

interface OpenCodeMessageMeta {
  id?: string;
  role?: string;
  time?: { created?: number; completed?: number };
  completed?: number;
}

export class OpenCodeAdapter implements AgentAdapter {
  readonly kind = 'opencode' as const;
  readonly defaultCommand = 'opencode';
  private readonly storageDir: string;

  constructor(options: OpenCodeAdapterOptions = {}) {
    this.storageDir =
      options.storageDir ??
      path.join(os.homedir(), '.local', 'share', 'opencode', 'storage');
  }

  defaultArgs(): string[] {
    return [];
  }

  preEnterDelayMs(text: string): number {
    return computePreEnterDelayMs(text, 100);
  }

  matchesProcess(titleOrCommand: string): boolean {
    return /\bopencode\b/i.test(titleOrCommand);
  }

  async findSessionFile(options: FindSessionOptions): Promise<string | undefined> {
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_SESSION_MAX_AGE_MS;
    const cutoff = resolveSessionCutoffMs(maxAgeMs, options.minMtimeMs);

    // OpenCode stores messages per session under <storageDir>/message/<sessionId>/*.json
    // or session metadata under <storageDir>/session/<projectId>/<sessionId>.json.
    const messageRoot = path.join(this.storageDir, 'message');
    if (options.sessionId) {
      const directMessageDir = path.join(messageRoot, options.sessionId);
      if (!options.excludePaths?.has(directMessageDir)) {
        try {
          const stat = await fs.stat(directMessageDir);
          if (stat.isDirectory()) {
            return directMessageDir;
          }
        } catch {
          // Continue scanning.
        }
      }
    }

    const sessionRoot = path.join(this.storageDir, 'session');
    const sessionCandidates = await collectOpenCodeSessions(sessionRoot, cutoff);
    if (options.cwd) {
      const normalizedCwd = path.resolve(options.cwd);
      for (const item of sessionCandidates) {
        if (!item.directory || path.resolve(item.directory) !== normalizedCwd) {
          continue;
        }
        const msgDir = path.join(messageRoot, item.id);
        const candidatePath = (await isDirectory(msgDir)) ? msgDir : item.path;
        if (!options.excludePaths?.has(candidatePath)) {
          return candidatePath;
        }
      }
      return undefined;
    }

    for (const item of sessionCandidates) {
      const msgDir = path.join(messageRoot, item.id);
      const candidatePath = (await isDirectory(msgDir)) ? msgDir : item.path;
      if (!options.excludePaths?.has(candidatePath)) {
        return candidatePath;
      }
    }

    const newestMessageDir = await findNewestSubdir(messageRoot, cutoff, options.excludePaths);
    if (newestMessageDir) {
      return newestMessageDir;
    }

    return undefined;
  }

  async readTurnState(sessionPath: string): Promise<TurnState> {
    if (await isDirectory(sessionPath)) {
      return this.readDirectorySessionState(sessionPath);
    }
    const raw = await safeReadUtf8(sessionPath);
    if (!raw) {
      return { status: 'unknown', messageCount: 0, sessionPath };
    }
    return parseOpenCodeFileState(sessionPath, raw);
  }

  async readMessages(sessionPath: string, limit: number): Promise<SessionMessage[]> {
    if (await isDirectory(sessionPath)) {
      const { messages } = await this.readDirectoryMessages(sessionPath);
      return limit > 0 ? messages.slice(-limit) : messages;
    }
    const raw = await safeReadUtf8(sessionPath);
    if (!raw) {
      return [];
    }
    const messages = parseOpenCodeFileMessages(raw);
    return limit > 0 ? messages.slice(-limit) : messages;
  }

  private async readDirectoryMessages(messageDir: string): Promise<{
    messages: SessionMessage[];
    lastAssistantIdx: number;
    lastUserIdx: number;
    explicitDone: boolean;
  }> {
    let files: string[];
    try {
      files = (await fs.readdir(messageDir)).filter((f) => f.endsWith('.json'));
    } catch {
      return { messages: [], lastAssistantIdx: -1, lastUserIdx: -1, explicitDone: false };
    }

    const parsedMessages: Array<{
      meta: OpenCodeMessageMeta;
      created: number;
      text: string;
    }> = [];

    for (const file of files) {
      const raw = await safeReadUtf8(path.join(messageDir, file));
      if (!raw) {
        continue;
      }
      try {
        const meta = JSON.parse(raw) as OpenCodeMessageMeta;
        const msgId = meta.id ?? path.basename(file, '.json');
        const created = meta.time?.created ?? 0;
        const text = await this.readPartTexts(msgId);
        parsedMessages.push({ meta, created, text });
      } catch {
        // Ignore partial JSON writes.
      }
    }

    parsedMessages.sort((a, b) => a.created - b.created);

    const messages: SessionMessage[] = [];
    let lastAssistantIdx = -1;
    let lastUserIdx = -1;
    let explicitDone = false;

    parsedMessages.forEach((item, idx) => {
      const role = item.meta.role === 'user' ? 'user' : item.meta.role === 'assistant' ? 'assistant' : undefined;
      if (!role) {
        return;
      }
      const timestamp = item.created ? new Date(item.created).toISOString() : undefined;
      if (item.text) {
        messages.push({ role, text: item.text, timestamp });
      }
      if (role === 'user') {
        lastUserIdx = idx;
        explicitDone = false;
      } else {
        lastAssistantIdx = idx;
        const completedAt = item.meta.time?.completed ?? item.meta.completed;
        explicitDone = Boolean(completedAt) && item.text.length > 0;
      }
    });

    return { messages, lastAssistantIdx, lastUserIdx, explicitDone };
  }

  private async readDirectorySessionState(messageDir: string): Promise<TurnState> {
    const { messages, lastAssistantIdx, lastUserIdx, explicitDone } =
      await this.readDirectoryMessages(messageDir);
    return buildTurnStateFromMessages(
      messageDir,
      messages,
      lastAssistantIdx,
      lastUserIdx,
      explicitDone,
    );
  }

  private async readPartTexts(messageId: string): Promise<string> {
    const partDir = path.join(this.storageDir, 'part', messageId);
    let files: string[];
    try {
      files = (await fs.readdir(partDir)).filter((f) => f.endsWith('.json')).sort();
    } catch {
      return '';
    }

    const parts: string[] = [];
    for (const file of files) {
      const raw = await safeReadUtf8(path.join(partDir, file));
      if (!raw) {
        continue;
      }
      try {
        const part = JSON.parse(raw) as Record<string, unknown>;
        if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          parts.push(part.text.trim());
        }
      } catch {
        // Ignore partial part files.
      }
    }
    return parts.join('\n').trim();
  }
}

function parseOpenCodeFileState(sessionPath: string, raw: string): TurnState {
  const messages = parseOpenCodeFileMessages(raw);
  let lastUserIdx = -1;
  let lastAssistantIdx = -1;
  messages.forEach((m, idx) => {
    if (m.role === 'user') {
      lastUserIdx = idx;
    } else if (m.role === 'assistant') {
      lastAssistantIdx = idx;
    }
  });
  return buildTurnStateFromMessages(sessionPath, messages, lastAssistantIdx, lastUserIdx);
}

function parseOpenCodeFileMessages(raw: string): SessionMessage[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (Array.isArray(parsed.messages)) {
        return toSessionMessages(parsed.messages);
      }
    } catch {
      // Fall through to JSONL parsing.
    }
  }
  return toSessionMessages(parseJsonlObjects(raw));
}

function toSessionMessages(items: unknown[]): SessionMessage[] {
  const messages: SessionMessage[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const role = obj.role === 'user' ? 'user' : obj.role === 'assistant' ? 'assistant' : undefined;
    if (!role) {
      continue;
    }
    const text = extractTextContent(obj.content ?? obj.text);
    if (text) {
      messages.push({ role, text });
    }
  }
  return messages;
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await fs.stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

async function collectOpenCodeSessions(
  sessionRoot: string,
  cutoffMs: number,
): Promise<Array<{ id: string; path: string; directory?: string; mtimeMs: number }>> {
  const results: Array<{ id: string; path: string; directory?: string; mtimeMs: number }> = [];
  let projectDirs: string[];
  try {
    const entries = await fs.readdir(sessionRoot, { withFileTypes: true });
    projectDirs = entries.filter((e) => e.isDirectory()).map((e) => path.join(sessionRoot, e.name));
  } catch {
    return results;
  }

  for (const dir of projectDirs) {
    let files: string[];
    try {
      files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const file of files) {
      const fullPath = path.join(dir, file);
      try {
        const stat = await fs.stat(fullPath);
        if (stat.mtimeMs < cutoffMs) {
          continue;
        }
        const raw = await fs.readFile(fullPath, 'utf8');
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        results.push({
          id: typeof parsed.id === 'string' ? parsed.id : path.basename(file, '.json'),
          path: fullPath,
          directory: typeof parsed.directory === 'string' ? parsed.directory : undefined,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // Ignore malformed or concurrent session metadata.
      }
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

async function findNewestSubdir(
  rootDir: string,
  cutoffMs: number,
  excludePaths?: ReadonlySet<string>,
): Promise<string | undefined> {
  try {
    const entries = await fs.readdir(rootDir, { withFileTypes: true });
    const candidates: Array<{ path: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const fullPath = path.join(rootDir, entry.name);
      if (excludePaths?.has(fullPath)) {
        continue;
      }
      const stat = await fs.stat(fullPath);
      if (stat.mtimeMs >= cutoffMs) {
        candidates.push({ path: fullPath, mtimeMs: stat.mtimeMs });
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0]?.path;
  } catch {
    return undefined;
  }
}
