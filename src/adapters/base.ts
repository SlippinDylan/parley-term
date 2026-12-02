import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionMessage, TurnState } from '../types.js';

export const DEFAULT_SESSION_MAX_AGE_MS = 10 * 60 * 1000;
const FS_MTIME_SKEW_MS = 50;

export function resolveSessionCutoffMs(maxAgeMs: number, minMtimeMs?: number): number {
  const ageCutoff = Date.now() - maxAgeMs;
  if (minMtimeMs === undefined) {
    return ageCutoff;
  }
  // Linux CLOCK_REALTIME_COARSE filesystem mtime updates can lag Date.now() by a few ms.
  return Math.max(ageCutoff, Math.max(0, minMtimeMs - FS_MTIME_SKEW_MS));
}

export function expandHomeDir(targetPath: string, homeDir: string = os.homedir()): string {
  if (targetPath === '~') {
    return homeDir;
  }
  if (targetPath.startsWith('~/')) {
    return path.join(homeDir, targetPath.slice(2));
  }
  return targetPath;
}

export function computePreEnterDelayMs(text: string, minDelayMs = 80): number {
  const lineCount = text.split('\n').length - 1;
  const charCount = text.length;
  const dynamicDelay =
    lineCount > 0 || charCount > 200
      ? Math.min(2000, 100 + lineCount * 10 + Math.floor((charCount / 1000) * 50))
      : 50;
  return Math.max(minDelayMs, dynamicDelay);
}

export function slugifyClaudeProjectPath(projectPath: string): string {
  return projectPath.replace(/[/.]/g, '-');
}

export function parseJsonlObjects(raw: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        results.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Partial trailing lines are expected while another process is still writing.
    }
  }
  return results;
}

export function extractTextContent(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (!Array.isArray(value)) {
    return '';
  }
  const chunks: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.trim()) {
        chunks.push(item.trim());
      }
      continue;
    }
    if (!item || typeof item !== 'object') {
      continue;
    }
    const block = item as Record<string, unknown>;
    const blockType = typeof block.type === 'string' ? block.type : '';
    if (
      (blockType === '' ||
        blockType === 'text' ||
        blockType === 'output_text' ||
        blockType === 'input_text') &&
      typeof block.text === 'string' &&
      block.text.trim()
    ) {
      chunks.push(block.text.trim());
    }
  }
  return chunks.join('\n').trim();
}

export interface FileEntry {
  path: string;
  mtimeMs: number;
}

export async function readRecentFiles(
  dir: string,
  predicate: (name: string) => boolean,
  maxAgeMs: number = DEFAULT_SESSION_MAX_AGE_MS,
  minMtimeMs?: number,
): Promise<FileEntry[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }

  const cutoff = resolveSessionCutoffMs(maxAgeMs, minMtimeMs);
  const matched: FileEntry[] = [];
  for (const name of entries) {
    if (!predicate(name)) {
      continue;
    }
    const fullPath = path.join(dir, name);
    try {
      const stat = await fs.stat(fullPath);
      if (stat.isFile() && stat.mtimeMs >= cutoff) {
        matched.push({ path: fullPath, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // Ignore files deleted concurrently.
    }
  }

  matched.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return matched;
}

export async function readFirstJsonlLine(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const handle = await fs.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(16 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const chunk = buffer.subarray(0, bytesRead).toString('utf8');
      const firstLine = chunk.split('\n')[0]?.trim();
      if (!firstLine) {
        return undefined;
      }
      const parsed: unknown = JSON.parse(firstLine);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

export async function safeReadUtf8(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

export function buildTurnStateFromMessages(
  sessionPath: string,
  messages: SessionMessage[],
  lastAssistantIdx: number,
  lastUserIdx: number,
  explicitDone = false,
): TurnState {
  const assistantMessages = messages.filter((m) => m.role === 'assistant');
  const latestAssistantMessage = assistantMessages.at(-1)?.text;

  if (lastAssistantIdx < 0 && lastUserIdx < 0) {
    return {
      status: 'unknown',
      messageCount: messages.length,
      sessionPath,
    };
  }

  if (lastUserIdx > lastAssistantIdx) {
    return {
      status: 'working',
      latestAssistantMessage,
      messageCount: messages.length,
      sessionPath,
    };
  }

  if (lastAssistantIdx >= 0 && (explicitDone || lastAssistantIdx > lastUserIdx)) {
    return {
      status: 'idle',
      latestAssistantMessage,
      messageCount: messages.length,
      sessionPath,
    };
  }

  return {
    status: 'working',
    latestAssistantMessage,
    messageCount: messages.length,
    sessionPath,
  };
}
