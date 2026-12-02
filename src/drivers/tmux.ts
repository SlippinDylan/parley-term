import { randomUUID } from 'node:crypto';
import type {
  OpenTabOptions,
  TerminalDriver,
  TerminalKey,
  TerminalTab,
} from '../types.js';
import { buildShellCommandLine, runCommand, type CommandRunner } from './exec.js';

const FIELD_SEP = '\x1f';

const TMUX_LIST_FORMAT = [
  '#{session_name}',
  '#{pane_id}',
  '#{window_name}',
  '#{pane_current_command}',
  '#{pane_current_path}',
  '#{pane_pid}',
  '#{pane_tty}',
  '#{pane_active}',
].join(FIELD_SEP);

const TMUX_KEY_MAP: Record<TerminalKey, string> = {
  enter: 'C-m',
  escape: 'Escape',
  'ctrl-c': 'C-c',
  'ctrl-d': 'C-d',
  tab: 'Tab',
  up: 'Up',
  down: 'Down',
};

export class TmuxDriver implements TerminalDriver {
  readonly kind = 'tmux' as const;

  constructor(
    private readonly exec: CommandRunner = runCommand,
    private readonly socketPath: string | undefined = detectTmuxSocket(),
  ) {}

  private socketArgs(): string[] {
    return this.socketPath ? ['-S', this.socketPath] : [];
  }

  private async tmux(args: string[], stdin?: string): Promise<string> {
    const { stdout } = await this.exec(
      'tmux',
      [...this.socketArgs(), ...args],
      stdin !== undefined ? { stdin } : undefined,
    );
    return stdout;
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.tmux(['list-sessions']);
      return true;
    } catch {
      return false;
    }
  }

  async listTabs(): Promise<TerminalTab[]> {
    const stdout = await this.tmux(['list-panes', '-a', '-F', TMUX_LIST_FORMAT]);
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map(parseTmuxLine);
  }

  async openTab(options: OpenTabOptions): Promise<TerminalTab> {
    const envPrefix = Object.entries(options.env ?? {})
      .map(([k, v]) => `${k}=${quoteEnv(v)}`)
      .join(' ');
    const baseCmd = buildShellCommandLine(options.command, options.args ?? []);
    const commandLine = envPrefix ? `${envPrefix} ${baseCmd}` : baseCmd;

    const args = ['new-window'];
    if (!options.focus) {
      args.push('-d');
    }
    args.push('-P', '-F', '#{pane_id}', '-c', options.cwd);
    if (options.title) {
      args.push('-n', options.title);
    }
    args.push(commandLine);

    const stdout = await this.tmux(args);
    const paneId = stdout.trim();

    const tabs = await this.listTabs();
    return (
      tabs.find((tab) => tab.id === paneId) ?? {
        id: paneId,
        driver: 'tmux',
        title: options.title ?? options.command,
        cwd: options.cwd,
        isFocused: Boolean(options.focus),
      }
    );
  }

  async sendText(tabId: string, text: string): Promise<void> {
    const bufferName = `parley-${randomUUID().slice(0, 8)}`;
    await this.tmux(['load-buffer', '-b', bufferName, '-'], text);
    try {
      await this.tmux(['paste-buffer', '-d', '-p', '-b', bufferName, '-t', tabId]);
    } catch (error) {
      await this.tmux(['delete-buffer', '-b', bufferName]).catch(() => undefined);
      throw error;
    }
  }

  async sendKey(tabId: string, key: TerminalKey): Promise<void> {
    await this.tmux(['send-keys', '-t', tabId, TMUX_KEY_MAP[key]]);
  }

  async closeTab(tabId: string): Promise<void> {
    await this.tmux(['kill-pane', '-t', tabId]);
  }
}

function detectTmuxSocket(): string | undefined {
  if (process.env.PARLEY_TMUX_SOCKET) {
    return process.env.PARLEY_TMUX_SOCKET;
  }
  const tmuxEnv = process.env.TMUX;
  if (!tmuxEnv) {
    return undefined;
  }
  const [socket] = tmuxEnv.split(',');
  return socket || undefined;
}

function parseTmuxLine(line: string): TerminalTab {
  const [
    sessionName = '',
    id = '',
    windowName = '',
    currentCommand = '',
    cwd = '',
    pidRaw = '',
    tty = '',
    activeRaw = '',
  ] = line.split(FIELD_SEP);

  const pid = Number.parseInt(pidRaw, 10);
  const title =
    windowName && currentCommand && windowName !== currentCommand
      ? `${windowName} (${currentCommand})`
      : windowName || currentCommand;

  return {
    id,
    driver: 'tmux',
    title,
    cwd,
    pid: Number.isFinite(pid) && pid > 0 ? pid : undefined,
    tty: tty || undefined,
    windowId: sessionName || undefined,
    isFocused: activeRaw.trim() === '1',
  };
}

function quoteEnv(value: string): string {
  if (/^[a-zA-Z0-9_./:=+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
