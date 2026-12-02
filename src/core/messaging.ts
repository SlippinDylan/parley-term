import { randomUUID } from 'node:crypto';
import type {
  AgentAdapter,
  ManagedAgent,
  TerminalDriver,
} from '../types.js';

export type SleepFn = (ms: number) => Promise<void>;

export const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

export interface SendMessageParams {
  driver: TerminalDriver;
  adapter: AgentAdapter;
  agent: ManagedAgent;
  message: string;
  sender?: string;
  includeHeader?: boolean;
  pressEnter?: boolean;
  isSelfTarget?: boolean;
  sleep?: SleepFn;
}

export interface SendMessageResult {
  correlationId: string;
  deliveredText: string;
  preEnterDelayMs: number;
}

export async function deliverAgentMessage(
  params: SendMessageParams,
): Promise<SendMessageResult> {
  if (params.isSelfTarget) {
    throw new Error(
      `Refusing to send message to caller's own tab (${params.agent.tabId}) to prevent a self-loop.`,
    );
  }

  const correlationId = randomUUID().slice(0, 8);
  const deliveredText = params.includeHeader
    ? formatHeaderMessage(params.message, params.sender ?? 'parley', correlationId)
    : params.message;

  if (params.agent.sessionPath) {
    const currentState = await params.adapter.readTurnState(params.agent.sessionPath);
    params.agent.lastTurnBaseline = {
      messageCount: currentState.messageCount,
      latestAssistantMessage: currentState.latestAssistantMessage,
    };
  }

  await params.driver.sendText(params.agent.tabId, deliveredText);

  const delayMs = params.adapter.preEnterDelayMs(deliveredText);
  if (params.pressEnter !== false) {
    const wait = params.sleep ?? defaultSleep;
    await wait(delayMs);
    await params.driver.sendKey(params.agent.tabId, 'enter');
  }

  return {
    correlationId,
    deliveredText,
    preEnterDelayMs: delayMs,
  };
}

function formatHeaderMessage(
  message: string,
  sender: string,
  correlationId: string,
): string {
  return `[From ${sender} | ref:${correlationId}]\n${message}`;
}
