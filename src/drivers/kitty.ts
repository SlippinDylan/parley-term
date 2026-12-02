import type {
  OpenTabOptions,
  TerminalDriver,
  TerminalKey,
  TerminalTab,
} from '../types.js';
import { runCommand, type CommandRunner } from './exec.js';

interface KittyWindow {
  id: number;
  title?: string;
  cwd?: string;
  pid?: number;
  is_focused?: boolean;
}

interface KittyTab {
  id: number;
  title?: string;
  is_focused?: boolean;
  windows: KittyWindow[];
}

interface KittyOSWindow {
  id: number;
  tabs: KittyTab[];
}

const KITTY_KEY_MAP: Record<TerminalKey, string> = {
  enter: 'enter',
  escape: 'escape',
  'ctrl-c': 'ctrl+c',
  'ctrl-d': 'ctrl+d',
  tab: 'tab',
  up: 'up',
  down: 'down',
};

export class KittyDriver implements TerminalDriver {
  readonly kind = 'kitty' as const;

  constructor(private readonly exec: CommandRunner = runCommand) {}

  async isAvailable(): Promise<boolean> {
    try {
      await this.exec('kitty', ['@', 'ls']);
      return true;
    } catch {
      return false;
    }
  }

  async listTabs(): Promise<TerminalTab[]> {
    const { stdout } = await this.exec('kitty', ['@', 'ls']);
    const osWindows = JSON.parse(stdout) as KittyOSWindow[];
    const tabs: TerminalTab[] = [];

    for (const osWin of osWindows) {
      for (const tab of osWin.tabs ?? []) {
        const primaryWin =
          tab.windows.find((w) => w.is_focused) ?? tab.windows[0];
        if (!primaryWin) {
          continue;
        }
        tabs.push({
          id: String(primaryWin.id),
          driver: 'kitty',
          title: tab.title || primaryWin.title || '',
          cwd: primaryWin.cwd ?? '',
          pid: primaryWin.pid,
          windowId: String(osWin.id),
          isFocused: Boolean(tab.is_focused || primaryWin.is_focused),
        });
      }
    }

    return tabs;
  }

  async openTab(options: OpenTabOptions): Promise<TerminalTab> {
    const args = ['@', 'launch', '--type=tab', '--cwd', options.cwd];
    if (!options.focus) {
      args.push('--keep-focus');
    }
    if (options.title) {
      args.push('--tab-title', options.title);
    }
    for (const [key, value] of Object.entries(options.env ?? {})) {
      args.push('--env', `${key}=${value}`);
    }
    args.push(options.command, ...(options.args ?? []));

    const { stdout } = await this.exec('kitty', args);
    const windowId = stdout.trim();

    const tabs = await this.listTabs();
    return (
      tabs.find((tab) => tab.id === windowId) ?? {
        id: windowId,
        driver: 'kitty',
        title: options.title ?? options.command,
        cwd: options.cwd,
        isFocused: Boolean(options.focus),
      }
    );
  }

  async sendText(tabId: string, text: string): Promise<void> {
    await this.exec(
      'kitty',
      ['@', 'send-text', '--match', `id:${tabId}`, '--stdin'],
      { stdin: text },
    );
  }

  async sendKey(tabId: string, key: TerminalKey): Promise<void> {
    await this.exec('kitty', [
      '@',
      'send-key',
      '--match',
      `id:${tabId}`,
      KITTY_KEY_MAP[key],
    ]);
  }

  async closeTab(tabId: string): Promise<void> {
    await this.exec('kitty', ['@', 'close-window', '--match', `id:${tabId}`]);
  }
}
