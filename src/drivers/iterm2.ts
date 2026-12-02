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
tell application "iTerm2"
  repeat with w in windows
    set wid to id of w as text
    set curTab to current tab of w
    repeat with t in tabs of w
      set isSel to (t is curTab)
      set s to current session of t
      set sid to unique ID of s
      set sname to name of s
      set stty to ""
      try
        set stty to tty of s
      end try
      set out to out & wid & "${FIELD_SEP}" & sid & "${FIELD_SEP}" & sname & "${FIELD_SEP}" & stty & "${FIELD_SEP}" & (isSel as text) & "${RECORD_SEP}"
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

  tell application "iTerm2"
    set prevTab to missing value
    if (count of windows) > 0 then
      set targetWindow to current window
      try
        set prevTab to current tab of targetWindow
      end try
      set newTab to (create tab with default profile in targetWindow)
    else
      set targetWindow to (create window with default profile)
      set newTab to current tab of targetWindow
    end if

    set s to current session of newTab
    if titleArg is not "" then
      tell s to set name to titleArg
    end if

    set fullCmd to ""
    if cwdArg is not "" then
      set fullCmd to "cd " & quoted form of cwdArg
    end if
    if cmdLineArg is not "" then
      if fullCmd is not "" then
        set fullCmd to fullCmd & " && " & cmdLineArg
      else
        set fullCmd to cmdLineArg
      end if
    end if
    if fullCmd is not "" then
      tell s to write text fullCmd
    end if

    if prevTab is not missing value and focusArg is not "true" then
      try
        select prevTab
      end try
    end if

    set wid to id of targetWindow as text
    set sid to unique ID of s
    set sname to name of s
    set stty to ""
    try
      set stty to tty of s
    end try
    return wid & "${FIELD_SEP}" & sid & "${FIELD_SEP}" & sname & "${FIELD_SEP}" & stty & "${FIELD_SEP}" & focusArg
  end tell
end run
`.trim();

const SEND_TEXT_SCRIPT = `
on run argv
  set targetId to item 1 of argv
  set textArg to item 2 of argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (unique ID of s) is targetId then
            tell s to write text textArg newline NO
            return "ok"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "iTerm2 session not found: " & targetId
end run
`.trim();

const SEND_CONTROL_CHAR_SCRIPT = `
on run argv
  set targetId to item 1 of argv
  set asciiCode to (item 2 of argv) as integer
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (unique ID of s) is targetId then
            tell s to write text (ASCII character asciiCode) newline NO
            return "ok"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "iTerm2 session not found: " & targetId
end run
`.trim();

const SEND_ESCAPE_SEQ_SCRIPT = `
on run argv
  set targetId to item 1 of argv
  set seqSuffix to item 2 of argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (unique ID of s) is targetId then
            tell s to write text ((ASCII character 27) & seqSuffix) newline NO
            return "ok"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "iTerm2 session not found: " & targetId
end run
`.trim();

const CLOSE_TAB_SCRIPT = `
on run argv
  set targetId to item 1 of argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (unique ID of s) is targetId then
            close s
            return "ok"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "iTerm2 session not found: " & targetId
end run
`.trim();

export class ITerm2Driver implements TerminalDriver {
  readonly kind = 'iterm2' as const;

  constructor(
    private readonly exec: CommandRunner = runCommand,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  async isAvailable(): Promise<boolean> {
    if (this.platform !== 'darwin') {
      return false;
    }
    try {
      const { stdout } = await this.exec('osascript', [
        '-e',
        'tell application "System Events" to (name of processes) contains "iTerm2"',
      ]);
      return stdout.trim().toLowerCase() === 'true';
    } catch {
      return false;
    }
  }

  async listTabs(): Promise<TerminalTab[]> {
    const { stdout } = await this.exec('osascript', ['-e', LIST_TABS_SCRIPT]);
    return stdout
      .split(RECORD_SEP)
      .map((row) => row.trim())
      .filter(Boolean)
      .map(parseITermRecord);
  }

  async openTab(options: OpenTabOptions): Promise<TerminalTab> {
    const envPrefix = Object.entries(options.env ?? {})
      .map(([k, v]) => `${k}=${shellEnvValue(v)}`)
      .join(' ');
    const baseCmd = buildShellCommandLine(options.command, options.args ?? []);
    const commandLine = envPrefix ? `${envPrefix} ${baseCmd}` : baseCmd;

    const { stdout } = await this.exec('osascript', [
      '-e',
      OPEN_TAB_SCRIPT,
      '--',
      options.cwd,
      options.title ?? '',
      commandLine,
      options.focus ? 'true' : 'false',
    ]);

    const tab = parseITermRecord(stdout.trim());
    return { ...tab, cwd: options.cwd };
  }

  async sendText(tabId: string, text: string): Promise<void> {
    await this.exec('osascript', ['-e', SEND_TEXT_SCRIPT, '--', tabId, text]);
  }

  async sendKey(tabId: string, key: TerminalKey): Promise<void> {
    switch (key) {
      case 'enter':
        await this.exec('osascript', ['-e', SEND_CONTROL_CHAR_SCRIPT, '--', tabId, '13']);
        return;
      case 'escape':
        await this.exec('osascript', ['-e', SEND_CONTROL_CHAR_SCRIPT, '--', tabId, '27']);
        return;
      case 'ctrl-c':
        await this.exec('osascript', ['-e', SEND_CONTROL_CHAR_SCRIPT, '--', tabId, '3']);
        return;
      case 'ctrl-d':
        await this.exec('osascript', ['-e', SEND_CONTROL_CHAR_SCRIPT, '--', tabId, '4']);
        return;
      case 'tab':
        await this.exec('osascript', ['-e', SEND_CONTROL_CHAR_SCRIPT, '--', tabId, '9']);
        return;
      case 'up':
        await this.exec('osascript', ['-e', SEND_ESCAPE_SEQ_SCRIPT, '--', tabId, '[A']);
        return;
      case 'down':
        await this.exec('osascript', ['-e', SEND_ESCAPE_SEQ_SCRIPT, '--', tabId, '[B']);
        return;
    }
  }

  async closeTab(tabId: string): Promise<void> {
    await this.exec('osascript', ['-e', CLOSE_TAB_SCRIPT, '--', tabId]);
  }
}

function parseITermRecord(record: string): TerminalTab {
  const [windowId = '', id = '', title = '', tty = '', selectedRaw = ''] =
    record.split(FIELD_SEP);

  return {
    id,
    driver: 'iterm2',
    title,
    cwd: '',
    tty: tty || undefined,
    windowId: windowId || undefined,
    isFocused: selectedRaw.trim().toLowerCase() === 'true',
  };
}

function shellEnvValue(value: string): string {
  if (/^[a-zA-Z0-9_./:=+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
