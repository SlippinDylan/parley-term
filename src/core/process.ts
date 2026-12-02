import { runCommand, type CommandRunner } from '../drivers/exec.js';
import type { AgentAdapter, ManagedAgent } from '../types.js';

export type AgentProcessChecker = (
  agent: Pick<ManagedAgent, 'pid' | 'tty' | 'agentKind'>,
  adapter: AgentAdapter,
) => Promise<boolean | undefined>;

interface PsRow {
  pid: number;
  ppid: number;
  tty: string;
  args: string;
}

export function normalizeTtyName(tty?: string): string | undefined {
  if (!tty) {
    return undefined;
  }
  const trimmed = tty.trim().replace(/^\/dev\//, '');
  if (!trimmed || trimmed === '?' || trimmed === '??') {
    return undefined;
  }
  return trimmed;
}

export function parsePsRows(stdout: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    const pidStr = match?.[1];
    const ppidStr = match?.[2];
    const ttyRaw = match?.[3];
    const cmdArgs = match?.[4];
    if (!pidStr || !ppidStr || !ttyRaw || !cmdArgs) {
      continue;
    }
    const pid = Number.parseInt(pidStr, 10);
    const ppid = Number.parseInt(ppidStr, 10);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) {
      continue;
    }
    rows.push({
      pid,
      ppid,
      tty: normalizeTtyName(ttyRaw) ?? ttyRaw,
      args: cmdArgs,
    });
  }
  return rows;
}

export async function checkAgentProcessAlive(
  agent: Pick<ManagedAgent, 'pid' | 'tty' | 'agentKind'>,
  adapter: AgentAdapter,
  exec: CommandRunner = runCommand,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean | undefined> {
  if (platform === 'win32' || agent.agentKind === 'custom') {
    return undefined;
  }
  const targetTty = normalizeTtyName(agent.tty);
  const rootPid = agent.pid;
  if (!targetTty && !rootPid) {
    return undefined;
  }

  let stdout: string;
  try {
    ({ stdout } = await exec('ps', ['-eo', 'pid=,ppid=,tty=,args=']));
  } catch {
    return undefined;
  }

  const rows = parsePsRows(stdout);
  if (rows.length === 0) {
    return undefined;
  }

  const matchedPids = new Set<number>();
  if (rootPid) {
    matchedPids.add(rootPid);
    let added = true;
    while (added) {
      added = false;
      for (const row of rows) {
        if (matchedPids.has(row.ppid) && !matchedPids.has(row.pid)) {
          matchedPids.add(row.pid);
          added = true;
        }
      }
    }
  }

  const relatedRows = rows.filter(
    (row) => (targetTty && row.tty === targetTty) || matchedPids.has(row.pid),
  );
  if (relatedRows.length === 0) {
    return undefined;
  }

  return relatedRows.some((row) => adapter.matchesProcess(row.args));
}

export const defaultIsAgentProcessAlive: AgentProcessChecker = (agent, adapter) =>
  checkAgentProcessAlive(agent, adapter);
