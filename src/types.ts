export const DRIVER_KINDS = ['ghostty', 'iterm2', 'wezterm', 'kitty', 'tmux'] as const;
export type DriverKind = (typeof DRIVER_KINDS)[number];

export const AGENT_KINDS = [
  'codex',
  'claude',
  'antigravity',
  'opencode',
  'grok',
  'custom',
] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export const PERMISSION_MODES = ['default', 'auto', 'bypass'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const TERMINAL_KEYS = [
  'enter',
  'escape',
  'ctrl-c',
  'ctrl-d',
  'tab',
  'up',
  'down',
] as const;
export type TerminalKey = (typeof TERMINAL_KEYS)[number];

export interface TerminalTab {
  id: string;
  driver: DriverKind;
  title: string;
  cwd: string;
  pid?: number;
  tty?: string;
  windowId?: string;
  isFocused: boolean;
}

export interface OpenTabOptions {
  cwd: string;
  title?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  focus?: boolean;
}

export interface TerminalDriver {
  readonly kind: DriverKind;
  isAvailable(): Promise<boolean>;
  listTabs(): Promise<TerminalTab[]>;
  openTab(options: OpenTabOptions): Promise<TerminalTab>;
  sendText(tabId: string, text: string): Promise<void>;
  sendKey(tabId: string, key: TerminalKey): Promise<void>;
  closeTab(tabId: string): Promise<void>;
}

export interface SessionMessage {
  role: 'user' | 'assistant' | 'system';
  text: string;
  timestamp?: string;
}

export type TurnStatus = 'idle' | 'working' | 'waiting_for_user' | 'exited' | 'unknown';

export interface TurnState {
  status: TurnStatus;
  latestAssistantMessage?: string;
  messageCount: number;
  sessionPath?: string;
  reason?: string;
}

export interface FindSessionOptions {
  cwd?: string;
  sessionId?: string;
  maxAgeMs?: number;
  minMtimeMs?: number;
  excludePaths?: ReadonlySet<string>;
  pid?: number;
}

export interface AgentAdapter {
  readonly kind: AgentKind;
  readonly defaultCommand: string;
  readonly startupDelayMs?: number;
  defaultArgs(): string[];
  permissionArgs?(mode: PermissionMode): string[];
  preEnterDelayMs(text: string): number;
  matchesProcess(titleOrCommand: string): boolean;
  findSessionFile(options: FindSessionOptions): Promise<string | undefined>;
  readTurnState(sessionPath: string): Promise<TurnState>;
  readMessages(sessionPath: string, limit: number): Promise<SessionMessage[]>;
}

export interface ManagedAgent {
  tabId: string;
  driver: DriverKind;
  label: string;
  agentKind: AgentKind;
  cwd: string;
  pid?: number;
  tty?: string;
  sessionPath?: string;
  openedByParley: boolean;
  openedAtMs?: number;
  createdAt: string;
  lastTurnBaseline?: {
    messageCount: number;
    latestAssistantMessage?: string;
  };
}
