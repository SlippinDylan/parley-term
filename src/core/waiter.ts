import { promises as fs } from 'node:fs';
import type { AgentAdapter, ManagedAgent, TurnState } from '../types.js';
import { defaultSleep, type SleepFn } from './messaging.js';
import { defaultIsAgentProcessAlive, type AgentProcessChecker } from './process.js';

export type PidChecker = (pid: number) => boolean;

export const defaultIsPidAlive: PidChecker = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
};

export interface WaitForReplyOptions {
  adapter: AgentAdapter;
  agent: ManagedAgent;
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  stallWarningSeconds?: number;
  signal?: AbortSignal;
  sleep?: SleepFn;
  isPidAlive?: PidChecker;
  isAgentProcessAlive?: AgentProcessChecker;
  getExcludePaths?: () => ReadonlySet<string>;
}

export interface WaitForReplyResult {
  outcome: 'completed' | 'waiting_for_user' | 'exited' | 'timeout' | 'aborted';
  reply?: string;
  sessionPath?: string;
  turnState: TurnState;
  elapsedMs: number;
  hint?: string;
}

export async function waitForAgentReply(
  options: WaitForReplyOptions,
): Promise<WaitForReplyResult> {
  const start = Date.now();
  const timeoutMs = (options.timeoutSeconds ?? 300) * 1000;
  const pollMs = options.pollIntervalMs ?? 1500;
  const stallMs = (options.stallWarningSeconds ?? 180) * 1000;
  const sleep = options.sleep ?? defaultSleep;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const isAgentProcessAlive = options.isAgentProcessAlive ?? defaultIsAgentProcessAlive;

  const baseline = options.agent.lastTurnBaseline;
  let lastObservedMtimeMs = 0;
  let lastActivityAt = start;
  let lastState: TurnState = {
    status: 'unknown',
    messageCount: baseline?.messageCount ?? 0,
    sessionPath: options.agent.sessionPath,
  };

  while (true) {
    if (options.signal?.aborted) {
      return {
        outcome: 'aborted',
        sessionPath: options.agent.sessionPath,
        turnState: lastState,
        elapsedMs: Date.now() - start,
        hint: 'Wait operation aborted by caller.',
      };
    }

    if (!options.agent.sessionPath && options.adapter.kind !== 'custom') {
      options.agent.sessionPath = await options.adapter.findSessionFile({
        cwd: options.agent.cwd,
        minMtimeMs: options.agent.openedAtMs,
        excludePaths: options.getExcludePaths?.(),
        pid: options.agent.pid,
      });
    }

    if (options.agent.sessionPath) {
      const mtimeMs = await getMtimeMs(options.agent.sessionPath);
      if (mtimeMs > lastObservedMtimeMs) {
        lastObservedMtimeMs = mtimeMs;
        lastActivityAt = Date.now();
      }

      const state = await options.adapter.readTurnState(options.agent.sessionPath);
      lastState = state;

      const hasNewReply =
        state.status === 'idle' &&
        Boolean(state.latestAssistantMessage) &&
        (!baseline ||
          state.messageCount > baseline.messageCount ||
          state.latestAssistantMessage !== baseline.latestAssistantMessage);

      if (hasNewReply) {
        options.agent.lastTurnBaseline = {
          messageCount: state.messageCount,
          latestAssistantMessage: state.latestAssistantMessage,
        };
        return {
          outcome: 'completed',
          reply: state.latestAssistantMessage,
          sessionPath: options.agent.sessionPath,
          turnState: state,
          elapsedMs: Date.now() - start,
        };
      }

      if (
        state.status === 'waiting_for_user' ||
        (stallMs > 0 && Date.now() - lastActivityAt >= stallMs && state.status === 'working')
      ) {
        const hint = state.reason
          ? `${state.reason}. Inspect tab "${options.agent.label}" (${options.agent.tabId}) or respond via send_key.`
          : `No session log progress for ${Math.round((Date.now() - lastActivityAt) / 1000)}s. Check tab "${options.agent.label}" (${options.agent.tabId}) for an interactive permission or confirmation prompt.`;
        return {
          outcome: 'waiting_for_user',
          reply: state.latestAssistantMessage,
          sessionPath: options.agent.sessionPath,
          turnState: { ...state, status: 'waiting_for_user' },
          elapsedMs: Date.now() - start,
          hint,
        };
      }
    } else if (
      options.adapter.kind !== 'custom' &&
      stallMs > 0 &&
      Date.now() - start >= stallMs
    ) {
      return {
        outcome: 'waiting_for_user',
        sessionPath: undefined,
        turnState: {
          status: 'waiting_for_user',
          messageCount: 0,
          reason: 'No session log created yet; target may be waiting on a first-run folder trust or startup confirmation prompt',
        },
        elapsedMs: Date.now() - start,
        hint: `No session log created for "${options.agent.label}" after ${Math.round((Date.now() - start) / 1000)}s. Tab ${options.agent.tabId} may be waiting on a first-run trust or confirmation prompt.`,
      };
    }

    const pidDead = Boolean(options.agent.pid && !isPidAlive(options.agent.pid));
    const cliAlive = pidDead ? false : await isAgentProcessAlive(options.agent, options.adapter);
    if (pidDead || cliAlive === false) {
      return {
        outcome: 'exited',
        reply: lastState.latestAssistantMessage,
        sessionPath: options.agent.sessionPath,
        turnState: { ...lastState, status: 'exited' },
        elapsedMs: Date.now() - start,
        hint: pidDead
          ? `Agent process (PID ${options.agent.pid}) is no longer running. Inspect tab ${options.agent.tabId}.`
          : `CLI process "${options.agent.agentKind}" is not running in tab "${options.agent.label}" (${options.agent.tabId}; shell fell back to idle prompt).`,
      };
    }

    if (Date.now() - start >= timeoutMs) {
      return {
        outcome: 'timeout',
        reply: lastState.latestAssistantMessage,
        sessionPath: options.agent.sessionPath,
        turnState: lastState,
        elapsedMs: Date.now() - start,
        hint: `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for "${options.agent.label}". Call wait_for_reply or read_history again, or inspect tab ${options.agent.tabId}.`,
      };
    }

    await sleep(pollMs);
  }
}

async function getMtimeMs(targetPath: string): Promise<number> {
  const hashIdx = targetPath.indexOf('#');
  const basePath = hashIdx >= 0 ? targetPath.slice(0, hashIdx) : targetPath;
  let maxMtime = 0;
  try {
    maxMtime = (await fs.stat(basePath)).mtimeMs;
  } catch {
    return 0;
  }
  if (basePath.endsWith('.db')) {
    try {
      const walMtime = (await fs.stat(`${basePath}-wal`)).mtimeMs;
      if (walMtime > maxMtime) {
        maxMtime = walMtime;
      }
    } catch {
      // WAL file may not exist when checkpointed.
    }
  }
  return maxMtime;
}
