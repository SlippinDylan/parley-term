import type {
  AgentAdapter,
  AgentKind,
  FindSessionOptions,
  PermissionMode,
  SessionMessage,
  TurnState,
} from '../types.js';
import { AntigravityAdapter } from './antigravity.js';
import { computePreEnterDelayMs } from './base.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { GrokAdapter } from './grok.js';
import { OpenCodeAdapter } from './opencode.js';

export class CustomAdapter implements AgentAdapter {
  readonly kind = 'custom' as const;
  readonly defaultCommand: string;

  constructor(command = 'sh') {
    this.defaultCommand = command;
  }

  defaultArgs(): string[] {
    return [];
  }

  permissionArgs(_mode: PermissionMode): string[] {
    return [];
  }

  preEnterDelayMs(text: string): number {
    return computePreEnterDelayMs(text, 100);
  }

  matchesProcess(): boolean {
    return false;
  }

  async findSessionFile(_options: FindSessionOptions): Promise<string | undefined> {
    return undefined;
  }

  async readTurnState(sessionPath: string): Promise<TurnState> {
    return { status: 'unknown', messageCount: 0, sessionPath };
  }

  async readMessages(_sessionPath: string, _limit: number): Promise<SessionMessage[]> {
    return [];
  }
}

export interface AdapterRegistryOptions {
  codexSessionsDir?: string;
  claudeProjectsDir?: string;
  antigravityBrainDir?: string;
  openCodeStorageDir?: string;
  openCodeDbPath?: string;
  grokHome?: string;
}

export function createAdapterRegistry(
  options: AdapterRegistryOptions = {},
): Record<AgentKind, AgentAdapter> {
  return {
    codex: new CodexAdapter({ sessionsDir: options.codexSessionsDir }),
    claude: new ClaudeAdapter({ projectsDir: options.claudeProjectsDir }),
    antigravity: new AntigravityAdapter({ brainDir: options.antigravityBrainDir }),
    opencode: new OpenCodeAdapter({
      storageDir: options.openCodeStorageDir,
      dbPath: options.openCodeDbPath,
    }),
    grok: new GrokAdapter({ grokHome: options.grokHome }),
    custom: new CustomAdapter(),
  };
}

export function inferAgentKind(
  titleOrCommand: string,
  registry: Record<AgentKind, AgentAdapter>,
): AgentKind {
  const candidates: AgentKind[] = ['codex', 'claude', 'antigravity', 'opencode', 'grok'];
  for (const kind of candidates) {
    if (registry[kind].matchesProcess(titleOrCommand)) {
      return kind;
    }
  }
  return 'custom';
}

export {
  CodexAdapter,
  ClaudeAdapter,
  AntigravityAdapter,
  OpenCodeAdapter,
  GrokAdapter,
};
