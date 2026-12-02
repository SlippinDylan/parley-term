import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from '../drivers/exec.js';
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

export interface OpenCodeAdapterOptions {
  storageDir?: string;
  dbPath?: string;
}

interface OpenCodeMessageMeta {
  id?: string;
  role?: string;
  time?: { created?: number; completed?: number };
  completed?: number;
}

type SqliteRow = Record<string, unknown>;

export class OpenCodeAdapter implements AgentAdapter {
  readonly kind = 'opencode' as const;
  readonly defaultCommand = 'opencode';
  readonly startupDelayMs = 1500;
  private readonly storageDir: string;
  private readonly dbPath: string;

  constructor(options: OpenCodeAdapterOptions = {}) {
    this.storageDir =
      options.storageDir ??
      path.join(os.homedir(), '.local', 'share', 'opencode', 'storage');
    this.dbPath =
      options.dbPath ??
      path.join(path.dirname(this.storageDir), 'opencode.db');
  }

  defaultArgs(): string[] {
    return [];
  }

  permissionArgs(mode: PermissionMode): string[] {
    if (mode === 'auto' || mode === 'bypass') {
      return ['--auto'];
    }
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

    if (await isFile(this.dbPath)) {
      const dbMatch = await findSessionInSqlite(this.dbPath, options, cutoff);
      if (dbMatch || options.cwd) {
        return dbMatch;
      }
    }

    // Legacy OpenCode file storage fallback (<storageDir>/message/<sessionId>/*.json).
    const messageRoot = path.join(this.storageDir, 'message');
    if (options.sessionId) {
      const directMessageDir = path.join(messageRoot, options.sessionId);
      if (!options.excludePaths?.has(directMessageDir) && (await isDirectory(directMessageDir))) {
        return directMessageDir;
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

    return findNewestSubdir(messageRoot, cutoff, options.excludePaths);
  }

  async readTurnState(sessionPath: string): Promise<TurnState> {
    const virtual = parseSqliteVirtualPath(sessionPath);
    if (virtual) {
      return readSqliteTurnState(sessionPath, virtual.dbPath, virtual.sessionId);
    }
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
    const virtual = parseSqliteVirtualPath(sessionPath);
    if (virtual) {
      const { messages } = await readSqliteConversation(virtual.dbPath, virtual.sessionId);
      return limit > 0 ? messages.slice(-limit) : messages;
    }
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
      const role =
        item.meta.role === 'user'
          ? 'user'
          : item.meta.role === 'assistant'
            ? 'assistant'
            : undefined;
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

function parseSqliteVirtualPath(sessionPath: string): { dbPath: string; sessionId: string } | undefined {
  const hashIdx = sessionPath.lastIndexOf('#');
  if (hashIdx <= 0) {
    return undefined;
  }
  const dbPath = sessionPath.slice(0, hashIdx);
  const sessionId = sessionPath.slice(hashIdx + 1);
  if (!dbPath.endsWith('.db') || !sessionId) {
    return undefined;
  }
  return { dbPath, sessionId };
}

async function querySqliteRows(
  dbPath: string,
  sql: string,
  params: Array<string | number> = [],
): Promise<SqliteRow[]> {
  try {
    const sqliteMod = await import('node:sqlite');
    const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare(sql).all(...params) as SqliteRow[];
    } finally {
      db.close();
    }
  } catch {
    // Fallback to sqlite3 CLI on Node runtimes older than v22.5.0 without node:sqlite.
    const renderedSql = bindSqliteCliParams(sql, params);
    try {
      const { stdout } = await runCommand('sqlite3', ['-readonly', '-json', dbPath, renderedSql]);
      const parsed: unknown = stdout.trim() ? JSON.parse(stdout) : [];
      return Array.isArray(parsed) ? (parsed as SqliteRow[]) : [];
    } catch {
      return [];
    }
  }
}

function bindSqliteCliParams(sql: string, params: Array<string | number>): string {
  let idx = 0;
  return sql.replace(/\?/g, () => {
    const value = params[idx++];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
    const str = String(value ?? '');
    return `'${str.replace(/'/g, "''")}'`;
  });
}

async function findSessionInSqlite(
  dbPath: string,
  options: FindSessionOptions,
  cutoffMs: number,
): Promise<string | undefined> {
  const rows = await querySqliteRows(
    dbPath,
    'SELECT id, directory, time_updated FROM session_v2 WHERE time_updated >= ? ORDER BY time_updated DESC LIMIT 50',
    [cutoffMs],
  );
  const normalizedCwd = options.cwd ? path.resolve(options.cwd) : undefined;

  for (const row of rows) {
    const id = typeof row.id === 'string' ? row.id : undefined;
    const directory = typeof row.directory === 'string' ? row.directory : undefined;
    if (!id) {
      continue;
    }
    const virtualPath = `${dbPath}#${id}`;
    if (options.excludePaths?.has(virtualPath)) {
      continue;
    }
    if (options.sessionId && id === options.sessionId) {
      return virtualPath;
    }
    if (normalizedCwd && (!directory || path.resolve(directory) !== normalizedCwd)) {
      continue;
    }
    return virtualPath;
  }

  return undefined;
}

async function readSqliteConversation(
  dbPath: string,
  sessionId: string,
): Promise<{
  messages: SessionMessage[];
  lastAssistantIdx: number;
  lastUserIdx: number;
  explicitDone: boolean;
  explicitWorking: boolean;
}> {
  const [sessionRows, messageRows, partRows] = await Promise.all([
    querySqliteRows(
      dbPath,
      'SELECT time_updated, time_idle, idle_outcome FROM session_v2 WHERE id = ? LIMIT 1',
      [sessionId],
    ),
    querySqliteRows(
      dbPath,
      'SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC',
      [sessionId],
    ),
    querySqliteRows(
      dbPath,
      'SELECT message_id, ordinal, type, data FROM session_part WHERE session_id = ? ORDER BY ordinal ASC',
      [sessionId],
    ),
  ]);

  const partsByMessage = new Map<string, string[]>();
  for (const part of partRows) {
    const msgId = typeof part.message_id === 'string' ? part.message_id : undefined;
    const partType = typeof part.type === 'string' ? part.type : '';
    const partDataRaw = typeof part.data === 'string' ? part.data : '';
    if (!msgId || partType !== 'text' || !partDataRaw) {
      continue;
    }
    try {
      const parsed = JSON.parse(partDataRaw) as Record<string, unknown>;
      if (typeof parsed.text === 'string' && parsed.text.trim()) {
        const list = partsByMessage.get(msgId) ?? [];
        list.push(parsed.text.trim());
        partsByMessage.set(msgId, list);
      }
    } catch {
      // Ignore malformed JSON part.
    }
  }

  const messages: SessionMessage[] = [];
  let lastAssistantIdx = -1;
  let lastUserIdx = -1;
  let explicitDone = false;
  let explicitWorking = false;

  messageRows.forEach((row, idx) => {
    const id = typeof row.id === 'string' ? row.id : '';
    const type = typeof row.type === 'string' ? row.type : '';
    const created = typeof row.time_created === 'number' ? row.time_created : 0;
    const timestamp = created > 0 ? new Date(created).toISOString() : undefined;

    if (type === 'user') {
      let text = '';
      if (typeof row.data === 'string' && row.data) {
        try {
          const parsed = JSON.parse(row.data) as Record<string, unknown>;
          text = extractTextContent(parsed.text ?? parsed.content);
        } catch {
          // Ignore partial JSON.
        }
      }
      lastUserIdx = idx;
      explicitDone = false;
      explicitWorking = true;
      if (text) {
        messages.push({ role: 'user', text, timestamp });
      }
      return;
    }

    if (type === 'assistant') {
      const text = (partsByMessage.get(id) ?? []).join('\n').trim();
      if (text) {
        lastAssistantIdx = idx;
        messages.push({ role: 'assistant', text, timestamp });
      }
      return;
    }

    if (type === 'idle') {
      lastAssistantIdx = idx;
      explicitDone = true;
      explicitWorking = false;
    }
  });

  const sessionMeta = sessionRows[0];
  if (sessionMeta && messages.some((m) => m.role === 'assistant')) {
    const timeIdle = typeof sessionMeta.time_idle === 'number' ? sessionMeta.time_idle : 0;
    const timeUpdated = typeof sessionMeta.time_updated === 'number' ? sessionMeta.time_updated : 0;
    if (timeIdle > 0 && timeIdle >= timeUpdated && lastUserIdx < lastAssistantIdx) {
      explicitDone = true;
      explicitWorking = false;
    }
  }

  return { messages, lastAssistantIdx, lastUserIdx, explicitDone, explicitWorking };
}

async function readSqliteTurnState(
  sessionPath: string,
  dbPath: string,
  sessionId: string,
): Promise<TurnState> {
  const { messages, lastAssistantIdx, lastUserIdx, explicitDone, explicitWorking } =
    await readSqliteConversation(dbPath, sessionId);
  return buildTurnStateFromMessages(
    sessionPath,
    messages,
    lastAssistantIdx,
    lastUserIdx,
    explicitDone,
    explicitWorking,
  );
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

async function isFile(targetPath: string): Promise<boolean> {
  try {
    return (await fs.stat(targetPath)).isFile();
  } catch {
    return false;
  }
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
