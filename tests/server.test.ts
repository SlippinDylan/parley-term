import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createParleyServer, filterConflictingPermissionArgs } from '../src/server.js';
import { checkAgentProcessAlive } from '../src/core/process.js';
import { CodexAdapter } from '../src/adapters/index.js';
import type { OpenTabOptions, TerminalDriver, TerminalKey, TerminalTab } from '../src/types.js';

class MockDriver implements TerminalDriver {
  readonly kind = 'ghostty' as const;
  tabs: TerminalTab[] = [
    {
      id: 'existing-user-tab',
      driver: 'ghostty',
      title: 'zsh',
      cwd: '/tmp/existing',
      pid: 1001,
      isFocused: true,
    },
  ];
  openedOptions: OpenTabOptions[] = [];
  sentTexts: Array<{ tabId: string; text: string }> = [];
  sentKeys: Array<{ tabId: string; key: TerminalKey }> = [];
  closedTabs: string[] = [];

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async listTabs(): Promise<TerminalTab[]> {
    return [...this.tabs];
  }

  async openTab(options: OpenTabOptions): Promise<TerminalTab> {
    this.openedOptions.push(options);
    const tab: TerminalTab = {
      id: `tab-${this.tabs.length + 1}`,
      driver: 'ghostty',
      title: options.title ?? options.command,
      cwd: options.cwd,
      pid: 2000 + this.tabs.length,
      isFocused: false,
    };
    this.tabs.push(tab);
    return tab;
  }

  async sendText(tabId: string, text: string): Promise<void> {
    this.sentTexts.push({ tabId, text });
  }

  async sendKey(tabId: string, key: TerminalKey): Promise<void> {
    this.sentKeys.push({ tabId, key });
  }

  async closeTab(tabId: string): Promise<void> {
    this.closedTabs.push(tabId);
    this.tabs = this.tabs.filter((t) => t.id !== tabId);
  }
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Parley MCP Server E2E', () => {
  it('supports full open -> send -> wait_for_reply -> read_history -> close lifecycle with guards', async () => {
    const codexDir = mkdtempSync(path.join(os.tmpdir(), 'parley-term-e2e-'));
    tempDirs.push(codexDir);
    const dayDir = path.join(codexDir, '2026', '12', '02');
    mkdirSync(dayDir, { recursive: true });
    const sessionFile = path.join(dayDir, 'rollout-2026-12-02T15-00-00-thread-e2e.jsonl');
    const workDir = path.join(codexDir, 'workspace');
    mkdirSync(workDir, { recursive: true });

    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'thread-e2e', cwd: workDir } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'init' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'ready' } }),
      ].join('\n') + '\n',
    );

    const driver = new MockDriver();
    const server = createParleyServer({
      version: '0.1.0',
      driver,
      adapterOptions: { codexSessionsDir: codexDir },
      env: { PARLEY_SELF_TAB_ID: 'existing-user-tab' },
      sleep: async () => undefined,
      isPidAlive: () => true,
      isAgentProcessAlive: async () => true,
    });

    const client = new Client({ name: 'test-client', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'close_agent',
      'list_agents',
      'open_agent',
      'read_history',
      'send_key',
      'send_message',
      'wait_for_reply',
    ]);

    const openRes = await client.callTool({
      name: 'open_agent',
      arguments: { agent: 'codex', cwd: workDir, label: 'codex-worker' },
    });
    expect(openRes.isError).toBeFalsy();

    // Prevent self-loop messaging
    const selfMsgRes = await client.callTool({
      name: 'send_message',
      arguments: { target: 'existing-user-tab', message: 'loop' },
    });
    expect(selfMsgRes.isError).toBe(true);

    // Prevent closing pre-existing external tab
    const closeExternalRes = await client.callTool({
      name: 'close_agent',
      arguments: { target: 'existing-user-tab' },
    });
    expect(closeExternalRes.isError).toBe(true);
    expect(driver.closedTabs).toHaveLength(0);

    // Send real task to codex-worker
    const sendRes = await client.callTool({
      name: 'send_message',
      arguments: { target: 'codex-worker', message: 'Review auth module', includeHeader: true, sender: 'antigravity' },
    });
    expect(sendRes.isError).toBeFalsy();
    expect(driver.sentTexts.at(-1)?.text).toContain('[From antigravity | ref:');
    expect(driver.sentKeys.at(-1)).toEqual({ tabId: 'tab-2', key: 'enter' });

    // Simulate Codex completing the turn in its JSONL file
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'thread-e2e', cwd: workDir } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'init' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'ready' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Review auth module' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'Auth check complete: no flaws found.' } }),
      ].join('\n') + '\n',
    );

    const waitRes = await client.callTool({
      name: 'wait_for_reply',
      arguments: { target: 'codex-worker', timeoutSeconds: 5, stallWarningSeconds: 10 },
    });
    const waitPayload = JSON.parse((waitRes.content[0] as { text: string }).text) as {
      outcome: string;
      reply: string;
    };
    expect(waitPayload.outcome).toBe('completed');
    expect(waitPayload.reply).toBe('Auth check complete: no flaws found.');

    const historyRes = await client.callTool({
      name: 'read_history',
      arguments: { target: 'codex-worker', limit: 2 },
    });
    const historyPayload = JSON.parse((historyRes.content[0] as { text: string }).text) as {
      messages: Array<{ role: string; text: string }>;
    };
    expect(historyPayload.messages).toHaveLength(2);

    const closeRes = await client.callTool({
      name: 'close_agent',
      arguments: { target: 'codex-worker' },
    });
    expect(closeRes.isError).toBeFalsy();
    expect(driver.closedTabs).toEqual(['tab-2']);

    await Promise.all([client.close(), server.close()]);
  });

  it('isolates newly opened tabs from stale session files in the same cwd and supports stallWarningSeconds=0', async () => {
    const codexDir = mkdtempSync(path.join(os.tmpdir(), 'parley-term-stale-'));
    tempDirs.push(codexDir);
    const dayDir = path.join(codexDir, '2026', '12', '02');
    mkdirSync(dayDir, { recursive: true });
    const workDir = path.join(codexDir, 'workspace');
    mkdirSync(workDir, { recursive: true });

    const staleFile = path.join(dayDir, 'rollout-2026-12-02T14-00-00-stale.jsonl');
    writeFileSync(
      staleFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'stale-id', cwd: workDir } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'old' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'old reply' } }),
      ].join('\n') + '\n',
    );
    const past = new Date(Date.now() - 10_000);
    utimesSync(staleFile, past, past);

    const driver = new MockDriver();
    const server = createParleyServer({
      version: '0.1.0',
      driver,
      adapterOptions: { codexSessionsDir: codexDir },
      sleep: async () => undefined,
      isPidAlive: () => true,
      isAgentProcessAlive: async () => true,
    });

    const client = new Client({ name: 'test-client', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    await client.callTool({
      name: 'open_agent',
      arguments: { agent: 'codex', cwd: workDir, label: 'fresh-codex' },
    });

    // send_message must NOT bind to staleFile created before open_agent
    const sendRes = await client.callTool({
      name: 'send_message',
      arguments: { target: 'fresh-codex', message: 'New task' },
    });
    const sendPayload = JSON.parse((sendRes.content[0] as { text: string }).text) as {
      sessionPath: string | null;
    };
    expect(sendPayload.sessionPath).toBeNull();

    // Now the newly spawned Codex writes its own fresh session file
    const freshFile = path.join(dayDir, 'rollout-2026-12-02T16-30-00-fresh.jsonl');
    writeFileSync(
      freshFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'fresh-id', cwd: workDir } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'New task' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'fresh reply' } }),
      ].join('\n') + '\n',
    );

    const waitRes = await client.callTool({
      name: 'wait_for_reply',
      arguments: { target: 'fresh-codex', timeoutSeconds: 5, stallWarningSeconds: 0 },
    });
    const waitPayload = JSON.parse((waitRes.content[0] as { text: string }).text) as {
      outcome: string;
      sessionPath: string;
      reply: string;
    };
    expect(waitPayload.outcome).toBe('completed');
    expect(waitPayload.sessionPath).toBe(freshFile);
    expect(waitPayload.reply).toBe('fresh reply');

    await Promise.all([client.close(), server.close()]);
  });

  it('prevents concurrent agents in the same cwd from claiming each other’s session files', async () => {
    const codexDir = mkdtempSync(path.join(os.tmpdir(), 'parley-term-multi-'));
    tempDirs.push(codexDir);
    const dayDir = path.join(codexDir, '2026', '12', '02');
    mkdirSync(dayDir, { recursive: true });
    const workDir = path.join(codexDir, 'shared-repo');
    mkdirSync(workDir, { recursive: true });

    const driver = new MockDriver();
    const server = createParleyServer({
      version: '0.1.0',
      driver,
      adapterOptions: { codexSessionsDir: codexDir },
      sleep: async () => undefined,
      isPidAlive: () => true,
      isAgentProcessAlive: async () => true,
    });

    const client = new Client({ name: 'test-client', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // Open codex-1 and bind it to rollout-1.jsonl
    await client.callTool({
      name: 'open_agent',
      arguments: { agent: 'codex', cwd: workDir, label: 'codex-1' },
    });
    const file1 = path.join(dayDir, 'rollout-2026-12-02T16-35-00-one.jsonl');
    writeFileSync(
      file1,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'one', cwd: workDir } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Task 1' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'Reply 1' } }),
      ].join('\n') + '\n',
    );
    const send1 = await client.callTool({
      name: 'send_message',
      arguments: { target: 'codex-1', message: 'Task 1' },
    });
    expect(JSON.parse((send1.content[0] as { text: string }).text).sessionPath).toBe(file1);

    // Open codex-2 in the SAME workDir before it creates rollout-2.jsonl
    await client.callTool({
      name: 'open_agent',
      arguments: { agent: 'codex', cwd: workDir, label: 'codex-2' },
    });
    // Backdate file1 slightly or keep same timestamp: even if file1 is newer than codex-2's open,
    // codex-2 must NOT steal file1 because codex-1 already claimed it.
    const send2 = await client.callTool({
      name: 'send_message',
      arguments: { target: 'codex-2', message: 'Task 2' },
    });
    expect(JSON.parse((send2.content[0] as { text: string }).text).sessionPath).toBeNull();

    // Once codex-2 writes rollout-2.jsonl, wait_for_reply binds exclusively to file2
    const file2 = path.join(dayDir, 'rollout-2026-12-02T16-35-01-two.jsonl');
    writeFileSync(
      file2,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'two', cwd: workDir } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Task 2' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'Reply 2' } }),
      ].join('\n') + '\n',
    );
    const wait2 = await client.callTool({
      name: 'wait_for_reply',
      arguments: { target: 'codex-2', timeoutSeconds: 5 },
    });
    const wait2Payload = JSON.parse((wait2.content[0] as { text: string }).text) as {
      outcome: string;
      sessionPath: string;
      reply: string;
    };
    expect(wait2Payload.outcome).toBe('completed');
    expect(wait2Payload.sessionPath).toBe(file2);
    expect(wait2Payload.reply).toBe('Reply 2');

    await Promise.all([client.close(), server.close()]);
  });

  it('resolves PARLEY_PERMISSION_MODE env and explicit permissionMode per agent kind', async () => {
    const driver = new MockDriver();
    const server = createParleyServer({
      version: '0.1.2',
      driver,
      env: { PARLEY_PERMISSION_MODE: 'auto' },
      sleep: async () => undefined,
      isPidAlive: () => true,
      isAgentProcessAlive: async () => true,
    });

    const client = new Client({ name: 'test-client', version: '0.1.2' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const autoCodex = await client.callTool({
      name: 'open_agent',
      arguments: { agent: 'codex', cwd: '/tmp/repo', label: 'auto-codex' },
    });
    expect(JSON.parse((autoCodex.content[0] as { text: string }).text).permissionMode).toBe('auto');
    expect(driver.openedOptions.at(-1)?.args).toEqual([
      '-c',
      'check_for_update_on_startup=false',
      '-a',
      'never',
      '-s',
      'workspace-write',
    ]);

    const bypassGrok = await client.callTool({
      name: 'open_agent',
      arguments: {
        agent: 'grok',
        cwd: '/tmp/repo',
        label: 'bypass-grok',
        permissionMode: 'bypass',
      },
    });
    expect(JSON.parse((bypassGrok.content[0] as { text: string }).text).permissionMode).toBe('bypass');
    expect(driver.openedOptions.at(-1)?.args).toEqual([
      '--permission-mode',
      'bypassPermissions',
      '--sandbox',
      'off',
    ]);

    await client.callTool({
      name: 'open_agent',
      arguments: { agent: 'claude', cwd: '/tmp/repo', label: 'auto-claude' },
    });
    expect(driver.openedOptions.at(-1)?.args).toEqual([
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      expect.stringContaining('mcp__parley-term__open_agent'),
    ]);

    // Explicit --sandbox read-only strips conflicting -s workspace-write from PARLEY_PERMISSION_MODE=auto
    await client.callTool({
      name: 'open_agent',
      arguments: {
        agent: 'codex',
        cwd: '/tmp/repo',
        label: 'readonly-codex',
        args: ['--sandbox', 'read-only'],
      },
    });
    expect(driver.openedOptions.at(-1)?.args).toEqual([
      '-c',
      'check_for_update_on_startup=false',
      '-a',
      'never',
      '--sandbox',
      'read-only',
    ]);
    expect(
      filterConflictingPermissionArgs(
        ['-a', 'never', '-s', 'workspace-write'],
        ['--dangerously-bypass-approvals-and-sandbox'],
      ),
    ).toEqual([]);
    expect(
      filterConflictingPermissionArgs(['-a', 'never', '-s', 'workspace-write'], ['--full-auto']),
    ).toEqual([]);
    expect(
      filterConflictingPermissionArgs(['-a', 'never', '-s', 'workspace-write'], ['--approve-for-me']),
    ).toEqual(['-s', 'workspace-write']);

    await Promise.all([client.close(), server.close()]);
  });

  it('detects crashed CLI subprocesses (open_agent, send_message, wait_for_reply) via checkAgentProcessAlive', async () => {
    const adapter = new CodexAdapter();
    expect(
      await checkAgentProcessAlive(
        { pid: 69911, tty: '/dev/ttys001', agentKind: 'codex' },
        adapter,
        async () => ({
          stdout: '69911 69910 ttys001 -/bin/zsh\n69999 69911 ttys001 codex --sandbox read-only\n',
          stderr: '',
        }),
        'darwin',
      ),
    ).toBe(true);
    expect(
      await checkAgentProcessAlive(
        { pid: 69911, tty: '/dev/ttys001', agentKind: 'codex' },
        adapter,
        async () => ({
          stdout: '69911 69910 ttys001 -/bin/zsh\n',
          stderr: '',
        }),
        'darwin',
      ),
    ).toBe(false);

    let agentAlive = true;
    const driver = new MockDriver();
    const server = createParleyServer({
      version: '0.1.3',
      driver,
      sleep: async () => undefined,
      isPidAlive: () => true,
      isAgentProcessAlive: async () => agentAlive,
    });

    const client = new Client({ name: 'test-client', version: '0.1.3' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const opened = await client.callTool({
      name: 'open_agent',
      arguments: { agent: 'codex', cwd: '/tmp/repo', label: 'crashed-codex' },
    });
    expect(opened.isError).toBeFalsy();

    // Simulate Codex exiting back to zsh before send_message / wait_for_reply
    agentAlive = false;

    const sendRes = await client.callTool({
      name: 'send_message',
      arguments: { target: 'crashed-codex', message: 'should refuse bare shell' },
    });
    expect(sendRes.isError).toBe(true);
    expect((sendRes.content[0] as { text: string }).text).toContain('exited back to the shell');
    expect(driver.sentTexts).toHaveLength(0);

    const waitRes = await client.callTool({
      name: 'wait_for_reply',
      arguments: { target: 'crashed-codex', timeoutSeconds: 5 },
    });
    const waitPayload = JSON.parse((waitRes.content[0] as { text: string }).text) as {
      outcome: string;
      hint: string;
    };
    expect(waitPayload.outcome).toBe('exited');
    expect(waitPayload.hint).toContain('fell back to idle prompt');

    await Promise.all([client.close(), server.close()]);
  });

  it('polls startup liveness briefly for slow shells before failing on immediate CLI exit', async () => {
    let checkCount = 0;
    const sleepCalls: number[] = [];
    const driver = new MockDriver();
    const server = createParleyServer({
      version: '0.1.3',
      driver,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      isPidAlive: () => true,
      isAgentProcessAlive: async () => {
        checkCount += 1;
        // Simulate slow .zshrc: false on first 2 checks, alive on 3rd
        return checkCount >= 3;
      },
    });

    const client = new Client({ name: 'test-client', version: '0.1.3' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const slowOpenRes = await client.callTool({
      name: 'open_agent',
      arguments: { agent: 'codex', cwd: '/tmp/repo', label: 'slow-shell-codex' },
    });
    expect(slowOpenRes.isError).toBeFalsy();
    expect(checkCount).toBe(3);
    // 1 startupDelayMs (1500) + 2 retry sleeps (300, 300)
    expect(sleepCalls).toEqual([1500, 300, 300]);

    // Always false across all 10 attempts should fail with immediate exit error
    let alwaysDeadCount = 0;
    const deadDriver = new MockDriver();
    const deadServer = createParleyServer({
      version: '0.1.3',
      driver: deadDriver,
      sleep: async () => undefined,
      isPidAlive: () => true,
      isAgentProcessAlive: async () => {
        alwaysDeadCount += 1;
        return false;
      },
    });
    const deadClient = new Client({ name: 'test-client-dead', version: '0.1.3' });
    const [deadClientTransport, deadServerTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([deadServer.connect(deadServerTransport), deadClient.connect(deadClientTransport)]);

    const deadOpenRes = await deadClient.callTool({
      name: 'open_agent',
      arguments: { agent: 'codex', cwd: '/tmp/repo', label: 'dead-codex' },
    });
    expect(deadOpenRes.isError).toBe(true);
    expect((deadOpenRes.content[0] as { text: string }).text).toContain('exited back to the shell immediately');
    expect(alwaysDeadCount).toBe(10);

    await Promise.all([client.close(), server.close(), deadClient.close(), deadServer.close()]);
  });
});
