import type {
  OpenTabOptions,
  TerminalDriver,
  TerminalKey,
  TerminalTab,
} from '../types.js';
import { runCommand, type CommandRunner } from './exec.js';

interface WezTermPaneInfo {
  window_id?: number;
  tab_id?: number;
  pane_id: number;
  title?: string;
  tab_title?: string;
  cwd?: string;
  is_active?: boolean;
  tty_name?: string;
}

const WEZTERM_KEY_MAP: Record<TerminalKey, string> = {
  enter: '\r',
  escape: '\x1b',
  'ctrl-c': '\x03',
  'ctrl-d': '\x04',
  tab: '\t',
  up: '\x1b[A',
  down: '\x1b[B',
};

export class WezTermDriver implements TerminalDriver {
  readonly kind = 'wezterm' as const;

  constructor(private readonly exec: CommandRunner = runCommand) {}

  async isAvailable(): Promise<boolean> {
    try {
      await this.exec('wezterm', ['cli', 'list', '--format', 'json']);
      return true;
    } catch {
      return false;
    }
  }

  async listTabs(): Promise<TerminalTab[]> {
    const { stdout } = await this.exec('wezterm', ['cli', 'list', '--format', 'json']);
    const panes = JSON.parse(stdout) as WezTermPaneInfo[];
    return panes.map((pane) => ({
      id: String(pane.pane_id),
      driver: 'wezterm',
      title: pane.tab_title || pane.title || '',
      cwd: normalizeCwdUri(pane.cwd ?? ''),
      tty: pane.tty_name || undefined,
      windowId: pane.window_id !== undefined ? String(pane.window_id) : undefined,
      isFocused: Boolean(pane.is_active),
    }));
  }

  async openTab(options: OpenTabOptions): Promise<TerminalTab> {
    let previousFocusedPaneId: string | undefined;
    if (!options.focus) {
      const existingTabs = await this.listTabs().catch(() => []);
      previousFocusedPaneId = existingTabs.find((tab) => tab.isFocused)?.id;
    }

    const args = ['cli', 'spawn', '--cwd', options.cwd];
    const cmdTokens =
      Object.keys(options.env ?? {}).length > 0
        ? [
            'env',
            ...Object.entries(options.env ?? {}).map(([k, v]) => `${k}=${v}`),
            options.command,
            ...(options.args ?? []),
          ]
        : [options.command, ...(options.args ?? [])];

    args.push('--', ...cmdTokens);
    const { stdout } = await this.exec('wezterm', args);
    const paneId = stdout.trim();

    if (options.title) {
      await this.exec('wezterm', [
        'cli',
        'set-tab-title',
        '--pane-id',
        paneId,
        options.title,
      ]);
    }

    if (!options.focus && previousFocusedPaneId && previousFocusedPaneId !== paneId) {
      await this.exec('wezterm', [
        'cli',
        'activate-pane',
        '--pane-id',
        previousFocusedPaneId,
      ]).catch(() => undefined);
    }

    const tabs = await this.listTabs();
    return (
      tabs.find((tab) => tab.id === paneId) ?? {
        id: paneId,
        driver: 'wezterm',
        title: options.title ?? options.command,
        cwd: options.cwd,
        isFocused: Boolean(options.focus),
      }
    );
  }

  async sendText(tabId: string, text: string): Promise<void> {
    await this.exec('wezterm', ['cli', 'send-text', '--pane-id', tabId], {
      stdin: text,
    });
  }

  async sendKey(tabId: string, key: TerminalKey): Promise<void> {
    await this.exec(
      'wezterm',
      ['cli', 'send-text', '--pane-id', tabId, '--no-paste'],
      { stdin: WEZTERM_KEY_MAP[key] },
    );
  }

  async closeTab(tabId: string): Promise<void> {
    await this.exec('wezterm', ['cli', 'kill-pane', '--pane-id', tabId]);
  }
}

function normalizeCwdUri(raw: string): string {
  if (!raw.startsWith('file://')) {
    return raw;
  }
  try {
    return decodeURIComponent(new URL(raw).pathname);
  } catch {
    return raw;
  }
}
