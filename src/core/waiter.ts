import { promises as fs } from 'node:fs';
import type { AgentAdapter, ManagedAgent, TurnState } from '../types.js';
import { defaultSleep, type SleepFn } from './messaging.js';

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

    if (options.agent.pid && !isPidAlive(options.agent.pid)) {
      return {
        outcome: 'exited',
        reply: lastState.latestAssistantMessage,
        sessionPath: options.agent.sessionPath,
        turnState: { ...lastState, status: 'exited' },
        elapsedMs: Date.now() - start,
        hint: `Agent process (PID ${options.agent.pid}) is no longer running. Inspect tab ${options.agent.tabId}.`,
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
        return {
          outcome: 'waiting_for_user',
          reply: state.latestAssistantMessage,
          sessionPath: options.agent.sessionPath,
          turnState: { ...state, status: 'waiting_for_user' },
          elapsedMs: Date.now() - start,
          hint: `No session log progress for ${Math.round((Date.now() - lastActivityAt) / 1000)}s. Check tab "${options.agent.label}" (${options.agent.tabId}) for an interactive permission or confirmation prompt.`,
        };
      }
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
  try {
    return (await fs.stat(targetPath)).mtimeMs;
  } catch {
    return 0;
  }
}
