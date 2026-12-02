import { describe, expect, it } from 'vitest';
import type { CommandRunner } from '../src/drivers/exec.js';
import {
  GhosttyDriver,
  ITerm2Driver,
  KittyDriver,
  TmuxDriver,
  WezTermDriver,
  resolveDriver,
} from '../src/drivers/index.js';

const SEP = '\x1f';
const REC = '\x1e';

describe('Terminal Drivers', () => {
  it('GhosttyDriver lists tabs, opens tabs, inputs text, sends keys, and closes tabs via osascript', async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const exec: CommandRunner = async (file, args) => {
      calls.push({ file, args });
      const script = args[1] ?? '';
      if (script.includes('get version')) {
        return { stdout: '1.4.0\n', stderr: '' };
      }
      if (script.includes('repeat with w in windows') && script.includes('set out to ""')) {
        return {
          stdout: [
            ['win-1', 'tab-1', 'codex', '/repo', '1234', '/dev/ttys001', 'true'].join(SEP),
            ['win-1', 'tab-2', 'zsh', '/tmp', '5678', '/dev/ttys002', 'false'].join(SEP),
          ].join(REC),
          stderr: '',
        };
      }
      if (script.includes('new surface configuration')) {
        return {
          stdout: ['win-1', 'tab-3', 'codex-worker', '/repo', '9999', '/dev/ttys003', 'true'].join(SEP),
          stderr: '',
        };
      }
      return { stdout: 'ok\n', stderr: '' };
    };

    const driver = new GhosttyDriver(exec, 'darwin');
    expect(await driver.isAvailable()).toBe(true);

    const tabs = await driver.listTabs();
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toMatchObject({
      id: 'tab-1',
      driver: 'ghostty',
      title: 'codex',
      cwd: '/repo',
      pid: 1234,
      tty: '/dev/ttys001',
      isFocused: true,
    });

    const opened = await driver.openTab({
      cwd: '/repo',
      title: 'codex-worker',
      command: 'codex',
      args: ['-c', 'check_for_update_on_startup=false'],
      env: { FOO: 'bar' },
    });
    expect(opened.id).toBe('tab-3');
    const openCall = calls.find((c) => c.args[1]?.includes('new surface configuration'));
    expect(openCall?.args).toContain('FOO=bar');
    expect(openCall?.args[6]).toBe('false');

    await driver.sendText('tab-3', 'line 1\nline 2');
    await driver.sendKey('tab-3', 'ctrl-c');
    await driver.closeTab('tab-3');

    const keyCall = calls.at(-2);
    expect(keyCall?.args.slice(-3)).toEqual(['tab-3', 'c', 'control']);
    const closeCall = calls.at(-1);
    expect(closeCall?.args.slice(-1)).toEqual(['tab-3']);
  });

  it('ITerm2Driver lists sessions, opens tab, writes text without newline, and sends control chars', async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const exec: CommandRunner = async (file, args) => {
      calls.push({ file, args });
      const script = args[1] ?? '';
      if (script.includes('name of processes')) {
        return { stdout: 'true\n', stderr: '' };
      }
      if (script.includes('set out to ""')) {
        return {
          stdout: ['10', 'iterm-sess-1', 'claude', '/dev/ttys010', 'true'].join(SEP) + REC,
          stderr: '',
        };
      }
      if (script.includes('create tab with default profile')) {
        return {
          stdout: ['10', 'iterm-sess-2', 'claude-worker', '/dev/ttys011', 'true'].join(SEP),
          stderr: '',
        };
      }
      return { stdout: 'ok\n', stderr: '' };
    };

    const driver = new ITerm2Driver(exec, 'darwin');
    expect(await driver.isAvailable()).toBe(true);
    const tabs = await driver.listTabs();
    expect(tabs[0]?.id).toBe('iterm-sess-1');

    const opened = await driver.openTab({
      cwd: '/repo',
      title: 'claude-worker',
      command: 'claude',
    });
    expect(opened.id).toBe('iterm-sess-2');
    expect(opened.cwd).toBe('/repo');
    const openCall = calls.find((c) => c.args[1]?.includes('create tab with default profile'));
    expect(openCall?.args[6]).toBe('false');

    await driver.sendText('iterm-sess-2', 'hello');
    await driver.sendKey('iterm-sess-2', 'enter');
    await driver.closeTab('iterm-sess-2');
    expect(calls.at(-2)?.args.slice(-2)).toEqual(['iterm-sess-2', '13']);
  });

  it('WezTermDriver parses JSON panes, spawns tabs, and pipes send-text via stdin', async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const exec: CommandRunner = async (_file, args, opts) => {
      calls.push({ args, stdin: opts?.stdin });
      if (args[0] === 'cli' && args[1] === 'list') {
        return {
          stdout: JSON.stringify([
            {
              window_id: 1,
              pane_id: 10,
              tab_title: 'main',
              cwd: 'file:///Users/test/repo',
              is_active: true,
              tty_name: '/dev/ttys010',
            },
            {
              window_id: 1,
              pane_id: 42,
              tab_title: 'opencode',
              cwd: 'file:///Users/test/repo',
              is_active: false,
              tty_name: '/dev/ttys020',
            },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'cli' && args[1] === 'spawn') {
        return { stdout: '42\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const driver = new WezTermDriver(exec);
    expect(await driver.isAvailable()).toBe(true);
    const opened = await driver.openTab({
      cwd: '/Users/test/repo',
      title: 'opencode',
      command: 'opencode',
    });
    expect(opened.id).toBe('42');
    expect(opened.cwd).toBe('/Users/test/repo');

    await driver.sendText('42', 'review diff');
    await driver.sendKey('42', 'enter');
    await driver.closeTab('42');

    const textCall = calls.find((c) => c.args.includes('send-text') && !c.args.includes('--no-paste'));
    expect(textCall?.stdin).toBe('review diff');
    const enterCall = calls.find((c) => c.args.includes('--no-paste'));
    expect(enterCall?.stdin).toBe('\r');
    const restoreFocusCall = calls.find((c) => c.args.includes('activate-pane'));
    expect(restoreFocusCall?.args).toEqual(['cli', 'activate-pane', '--pane-id', '10']);
  });

  it('KittyDriver parses nested OS windows/tabs and uses kitty @ remote commands', async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const exec: CommandRunner = async (_file, args, opts) => {
      calls.push({ args, stdin: opts?.stdin });
      if (args[1] === 'ls') {
        return {
          stdout: JSON.stringify([
            {
              id: 1,
              tabs: [
                {
                  id: 10,
                  title: 'grok-tab',
                  is_focused: true,
                  windows: [{ id: 77, title: 'grok', cwd: '/repo', pid: 555, is_focused: true }],
                },
              ],
            },
          ]),
          stderr: '',
        };
      }
      if (args[1] === 'launch') {
        return { stdout: '77\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const driver = new KittyDriver(exec);
    expect(await driver.isAvailable()).toBe(true);
    const opened = await driver.openTab({
      cwd: '/repo',
      title: 'grok-tab',
      command: 'grok',
    });
    expect(opened.id).toBe('77');
    expect(opened.pid).toBe(555);

    await driver.sendText('77', 'check tests');
    await driver.sendKey('77', 'escape');
    await driver.closeTab('77');

    expect(calls.some((c) => c.args.includes('--stdin') && c.stdin === 'check tests')).toBe(true);
    const launchCall = calls.find((c) => c.args.includes('launch'));
    expect(launchCall?.args).toContain('--keep-focus');
  });

  it('TmuxDriver uses load-buffer + paste-buffer -p for safe multiline text', async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const exec: CommandRunner = async (_file, args, opts) => {
      calls.push({ args, stdin: opts?.stdin });
      if (args.includes('list-sessions')) {
        return { stdout: 'main: 1 windows\n', stderr: '' };
      }
      if (args.includes('new-window')) {
        return { stdout: '%9\n', stderr: '' };
      }
      if (args.includes('list-panes')) {
        return {
          stdout: ['main', '%9', 'codex-worker', 'codex', '/repo', '888', '/dev/ttys009', '0'].join(SEP) + '\n',
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    };

    const driver = new TmuxDriver(exec, undefined);
    expect(await driver.isAvailable()).toBe(true);
    const opened = await driver.openTab({
      cwd: '/repo',
      title: 'codex-worker',
      command: 'codex',
    });
    expect(opened.id).toBe('%9');

    await driver.sendText('%9', 'line 1\nline 2');
    await driver.sendKey('%9', 'enter');
    await driver.closeTab('%9');

    const loadCall = calls.find((c) => c.args.includes('load-buffer'));
    expect(loadCall?.stdin).toBe('line 1\nline 2');
    const pasteCall = calls.find((c) => c.args.includes('paste-buffer'));
    expect(pasteCall?.args).toContain('-p');
    expect(pasteCall?.args).toContain('%9');

    const bgOpenCall = calls.find((c) => c.args.includes('new-window'));
    expect(bgOpenCall?.args).toContain('-d');

    await driver.openTab({
      cwd: '/repo',
      title: 'focused-worker',
      command: 'codex',
      focus: true,
    });
    const focusedOpenCall = calls.filter((c) => c.args.includes('new-window')).at(-1);
    expect(focusedOpenCall?.args).not.toContain('-d');
  });

  it('resolveDriver respects explicit preference and host terminal environment markers', async () => {
    const exec: CommandRunner = async (_file, args) => {
      if (args.some((a) => a.includes('get version'))) {
        return { stdout: '1.4.0\n', stderr: '' };
      }
      throw new Error('unavailable');
    };

    const ghostty = await resolveDriver({
      env: { TERM_PROGRAM: 'ghostty' },
      platform: 'darwin',
      exec,
    });
    expect(ghostty.kind).toBe('ghostty');

    const forcedTmux = await resolveDriver({
      preferredDriver: 'tmux',
      env: { TERM_PROGRAM: 'ghostty' },
      platform: 'darwin',
      exec,
    });
    expect(forcedTmux.kind).toBe('tmux');
  });

  it('GhosttyDriver serializes concurrent AppleScript executions via its internal mutex', async () => {
    let active = 0;
    let maxActive = 0;
    const exec: CommandRunner = async (_file, args) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      if (args[1]?.includes('set out to ""')) {
        return { stdout: '', stderr: '' };
      }
      return {
        stdout: ['win-1', 'tab-x', 'worker', '/repo', '111', '/dev/ttys009', 'false'].join(SEP),
        stderr: '',
      };
    };

    const driver = new GhosttyDriver(exec, 'darwin');
    await Promise.all([
      driver.openTab({ cwd: '/repo', title: 'w1', command: 'codex' }),
      driver.openTab({ cwd: '/repo', title: 'w2', command: 'claude' }),
      driver.listTabs(),
    ]);
    expect(maxActive).toBe(1);
  });
});
