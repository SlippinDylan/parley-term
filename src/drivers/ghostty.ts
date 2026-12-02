import type {
  OpenTabOptions,
  TerminalDriver,
  TerminalKey,
  TerminalTab,
} from '../types.js';
import { buildShellCommandLine, runCommand, type CommandRunner } from './exec.js';

const FIELD_SEP = '\x1f';
const RECORD_SEP = '\x1e';

const LIST_TABS_SCRIPT = `
set out to ""
tell application "Ghostty"
  repeat with w in windows
    set wid to id of w
    repeat with t in tabs of w
      set tid to id of t
      set tname to name of t
      set tsel to selected of t
      set term to focused terminal of t
      set tcwd to ""
      set tpid to ""
      set ttty to ""
      try
        set tcwd to working directory of term
      end try
      try
        set tpid to pid of term as text
      end try
      try
        set ttty to tty of term
      end try
      set out to out & wid & "${FIELD_SEP}" & tid & "${FIELD_SEP}" & tname & "${FIELD_SEP}" & tcwd & "${FIELD_SEP}" & tpid & "${FIELD_SEP}" & ttty & "${FIELD_SEP}" & (tsel as text) & "${RECORD_SEP}"
    end repeat
  end repeat
end tell
return out
`.trim();

const OPEN_TAB_SCRIPT = `
on run argv
  set cwdArg to item 1 of argv
  set titleArg to item 2 of argv
  set cmdLineArg to item 3 of argv
  set focusArg to item 4 of argv
  set envCount to (item 5 of argv) as integer
  set envList to {}
  repeat with i from 6 to (5 + envCount)
    set end of envList to item i of argv
  end repeat

  tell application "Ghostty"
    set conf to new surface configuration
    if cwdArg is not "" then
      set initial working directory of conf to cwdArg
    end if
    if (count of envList) > 0 then
      set environment variables of conf to envList
    end if
    if cmdLineArg is not "" then
      -- Launch via initial input so the user's configured login shell PATH is loaded.
      set initial input of conf to cmdLineArg & linefeed
    end if

    set prevTab to missing value
    if (count of windows) > 0 then
      try
        set prevTab to selected tab of front window
      end try
      set newTab to new tab in front window with configuration conf
      set winId to id of front window
    else
      set newWin to new window with configuration conf
      set newTab to selected tab of newWin
      set winId to id of newWin
    end if

    if titleArg is not "" then
      set name override of newTab to titleArg
    end if

    if prevTab is not missing value and focusArg is not "true" then
      try
        select tab prevTab
      end try
    end if

    set tid to id of newTab
    set tname to name of newTab
    set term to focused terminal of newTab
    set tcwd to ""
    set tpid to ""
    set ttty to ""
    try
      set tcwd to working directory of term
    end try
    try
      set tpid to pid of term as text
    end try
    try
      set ttty to tty of term
    end try
    return winId & "${FIELD_SEP}" & tid & "${FIELD_SEP}" & tname & "${FIELD_SEP}" & tcwd & "${FIELD_SEP}" & tpid & "${FIELD_SEP}" & ttty & "${FIELD_SEP}" & focusArg
  end tell
end run
`.trim();

const SEND_TEXT_SCRIPT = `
on run argv
  set targetId to item 1 of argv
  set textArg to item 2 of argv
  tell application "Ghostty"
    repeat with w in windows
      repeat with t in tabs of w
        if (id of t) is targetId then
          input text textArg to focused terminal of t
          return "ok"
        end if
      end repeat
    end repeat
  end tell
  error "Ghostty tab not found: " & targetId
end run
`.trim();

const SEND_KEY_SCRIPT = `
on run argv
  set targetId to item 1 of argv
  set keyArg to item 2 of argv
  set modArg to item 3 of argv
  tell application "Ghostty"
    repeat with w in windows
      repeat with t in tabs of w
        if (id of t) is targetId then
          set term to focused terminal of t
          if modArg is "" then
            send key keyArg to term
          else
            send key keyArg modifiers modArg to term
          end if
          return "ok"
        end if
      end repeat
    end repeat
  end tell
  error "Ghostty tab not found: " & targetId
end run
`.trim();

const CLOSE_TAB_SCRIPT = `
on run argv
  set targetId to item 1 of argv
  tell application "Ghostty"
    repeat with w in windows
      repeat with t in tabs of w
        if (id of t) is targetId then
          close tab t
          return "ok"
        end if
      end repeat
    end repeat
  end tell
  error "Ghostty tab not found: " & targetId
end run
`.trim();

const GHOSTTY_KEY_MAP: Record<TerminalKey, { key: string; modifiers: string }> = {
  enter: { key: 'enter', modifiers: '' },
  escape: { key: 'escape', modifiers: '' },
  'ctrl-c': { key: 'c', modifiers: 'control' },
  'ctrl-d': { key: 'd', modifiers: 'control' },
  tab: { key: 'tab', modifiers: '' },
  up: { key: 'up', modifiers: '' },
  down: { key: 'down', modifiers: '' },
};

export class GhosttyDriver implements TerminalDriver {
  readonly kind = 'ghostty' as const;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly exec: CommandRunner = runCommand,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async isAvailable(): Promise<boolean> {
    if (this.platform !== 'darwin') {
      return false;
    }
    try {
      const { stdout } = await this.exec('osascript', [
        '-e',
        'tell application "Ghostty" to get version',
      ]);
      return stdout.trim().length > 0;
    } catch {
      return false;
    }
  }

  async listTabs(): Promise<TerminalTab[]> {
    return this.enqueue(async () => {
      const { stdout } = await this.exec('osascript', ['-e', LIST_TABS_SCRIPT]);
      const records = stdout
        .split(RECORD_SEP)
        .map((row) => row.trim())
        .filter(Boolean);

      return records.map(parseGhosttyTabRecord);
    });
  }

  async openTab(options: OpenTabOptions): Promise<TerminalTab> {
    return this.enqueue(async () => {
      const commandLine = buildShellCommandLine(options.command, options.args ?? []);
      const envEntries = Object.entries(options.env ?? {}).map(
        ([key, value]) => `${key}=${value}`,
      );

      const { stdout } = await this.exec('osascript', [
        '-e',
        OPEN_TAB_SCRIPT,
        '--',
        options.cwd,
        options.title ?? '',
        commandLine,
        options.focus ? 'true' : 'false',
        String(envEntries.length),
        ...envEntries,
      ]);

      return parseGhosttyTabRecord(stdout.trim());
    });
  }

  async sendText(tabId: string, text: string): Promise<void> {
    return this.enqueue(async () => {
      await this.exec('osascript', ['-e', SEND_TEXT_SCRIPT, '--', tabId, text]);
    });
  }

  async sendKey(tabId: string, key: TerminalKey): Promise<void> {
    return this.enqueue(async () => {
      const mapped = GHOSTTY_KEY_MAP[key];
      await this.exec('osascript', [
        '-e',
        SEND_KEY_SCRIPT,
        '--',
        tabId,
        mapped.key,
        mapped.modifiers,
      ]);
    });
  }

  async closeTab(tabId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.exec('osascript', ['-e', CLOSE_TAB_SCRIPT, '--', tabId]);
    });
  }
}

function parseGhosttyTabRecord(record: string): TerminalTab {
  const [windowId = '', id = '', title = '', cwd = '', pidRaw = '', tty = '', selectedRaw = ''] =
    record.split(FIELD_SEP);

  const parsedPid = Number.parseInt(pidRaw, 10);
  return {
    id,
    driver: 'ghostty',
    title,
    cwd,
    pid: Number.isFinite(parsedPid) && parsedPid > 0 ? parsedPid : undefined,
    tty: tty || undefined,
    windowId: windowId || undefined,
    isFocused: selectedRaw.trim().toLowerCase() === 'true',
  };
}
