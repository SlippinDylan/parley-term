import type {
  AgentAdapter,
  AgentKind,
  ManagedAgent,
  TerminalTab,
} from '../types.js';
import { inferAgentKind } from '../adapters/index.js';

export class AgentRegistry {
  private readonly agents = new Map<string, ManagedAgent>();
  private readonly labelToTabId = new Map<string, string>();

  constructor(
    private readonly adapters: Record<AgentKind, AgentAdapter>,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  register(agent: ManagedAgent): ManagedAgent {
    this.agents.set(agent.tabId, agent);
    if (agent.label) {
      this.labelToTabId.set(agent.label, agent.tabId);
    }
    return agent;
  }

  get(target: string): ManagedAgent | undefined {
    const byId = this.agents.get(target);
    if (byId) {
      return byId;
    }
    const mappedId = this.labelToTabId.get(target);
    return mappedId ? this.agents.get(mappedId) : undefined;
  }

  remove(tabId: string): void {
    const existing = this.agents.get(tabId);
    if (existing?.label && this.labelToTabId.get(existing.label) === tabId) {
      this.labelToTabId.delete(existing.label);
    }
    this.agents.delete(tabId);
  }

  claimedSessionPaths(excludeTabId?: string): Set<string> {
    const claimed = new Set<string>();
    for (const agent of this.agents.values()) {
      if (agent.tabId !== excludeTabId && agent.sessionPath) {
        claimed.add(agent.sessionPath);
      }
    }
    return claimed;
  }

  async syncWithTabs(tabs: TerminalTab[]): Promise<ManagedAgent[]> {
    const activeIds = new Set(tabs.map((t) => t.id));
    for (const tabId of [...this.agents.keys()]) {
      if (!activeIds.has(tabId)) {
        this.remove(tabId);
      }
    }

    const result: ManagedAgent[] = [];
    for (const tab of tabs) {
      const existing = this.agents.get(tab.id);
      if (existing) {
        existing.cwd = tab.cwd || existing.cwd;
        existing.pid = tab.pid ?? existing.pid;
        existing.tty = tab.tty ?? existing.tty;
        if (!existing.sessionPath && existing.agentKind !== 'custom') {
          existing.sessionPath = await this.adapters[existing.agentKind].findSessionFile({
            cwd: existing.cwd,
            minMtimeMs: existing.openedAtMs,
            excludePaths: this.claimedSessionPaths(existing.tabId),
            pid: existing.pid,
          });
        }
        result.push(existing);
        continue;
      }

      const inferred = inferAgentKind(tab.title, this.adapters);
      const sessionPath =
        inferred !== 'custom' && tab.cwd
          ? await this.adapters[inferred].findSessionFile({
              cwd: tab.cwd,
              excludePaths: this.claimedSessionPaths(tab.id),
              pid: tab.pid,
            })
          : undefined;

      const discovered: ManagedAgent = {
        tabId: tab.id,
        driver: tab.driver,
        label: tab.title || tab.id,
        agentKind: inferred,
        cwd: tab.cwd,
        pid: tab.pid,
        tty: tab.tty,
        sessionPath,
        openedByParley: false,
        createdAt: new Date().toISOString(),
      };
      result.push(this.register(discovered));
    }

    return result;
  }

  resolveCallerTabId(): string | undefined {
    return (
      this.env.PARLEY_SELF_TAB_ID ||
      this.env.TMUX_PANE ||
      this.env.WEZTERM_PANE ||
      this.env.KITTY_WINDOW_ID ||
      undefined
    );
  }

  isSelfTarget(tabId: string): boolean {
    const selfId = this.resolveCallerTabId();
    return Boolean(selfId && selfId === tabId);
  }
}
