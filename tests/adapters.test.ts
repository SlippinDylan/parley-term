import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AntigravityAdapter,
  ClaudeAdapter,
  CodexAdapter,
  GrokAdapter,
  OpenCodeAdapter,
} from '../src/adapters/index.js';
import { slugifyClaudeProjectPath as slugifyDirect } from '../src/adapters/base.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'parley-adapter-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('CLI Session Adapters', () => {
  it('CodexAdapter discovers rollout JSONL by cwd and parses idle vs working turns', async () => {
    const root = makeTempDir();
    const dayDir = path.join(root, '2026', '12', '02');
    mkdirSync(dayDir, { recursive: true });
    const sessionFile = path.join(dayDir, 'rollout-2026-12-02T15-00-00-thread-123.jsonl');

    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'thread-123', cwd: '/tmp/my-repo' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Check tests' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'All 12 tests pass.' } }),
      ].join('\n') + '\n',
    );

    const adapter = new CodexAdapter({ sessionsDir: root });
    expect(adapter.preEnterDelayMs('hi')).toBeGreaterThanOrEqual(500);
    const found = await adapter.findSessionFile({ cwd: '/tmp/my-repo' });
    expect(found).toBe(sessionFile);

    const state = await adapter.readTurnState(sessionFile);
    expect(state.status).toBe('idle');
    expect(state.latestAssistantMessage).toBe('All 12 tests pass.');

    // Append new user message -> becomes working
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'thread-123', cwd: '/tmp/my-repo' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Check tests' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'All 12 tests pass.' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Now refactor' } }),
      ].join('\n') + '\n',
    );

    const workingState = await adapter.readTurnState(sessionFile);
    expect(workingState.status).toBe('working');
    const history = await adapter.readMessages(sessionFile, 10);
    expect(history).toHaveLength(3);
  });

  it('ClaudeAdapter maps project slug and extracts assistant text blocks', async () => {
    const root = makeTempDir();
    const projectPath = '/Users/dev/my.repo';
    const slugDir = path.join(root, slugifyDirect(projectPath));
    mkdirSync(slugDir, { recursive: true });
    const sessionFile = path.join(slugDir, 'sess-abc.jsonl');

    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Summarize diff' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Refactored 2 drivers cleanly.' }],
          },
        }),
      ].join('\n') + '\n',
    );

    const adapter = new ClaudeAdapter({ projectsDir: root });
    const found = await adapter.findSessionFile({ cwd: projectPath });
    expect(found).toBe(sessionFile);

    const state = await adapter.readTurnState(sessionFile);
    expect(state.status).toBe('idle');
    expect(state.latestAssistantMessage).toBe('Refactored 2 drivers cleanly.');
  });

  it('AntigravityAdapter discovers brain transcript.jsonl and distinguishes tool calls vs final reply', async () => {
    const root = makeTempDir();
    const logDir = path.join(root, 'conv-999', '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const transcript = path.join(logDir, 'transcript.jsonl');

    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: 'Review /tmp/work' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'read_file' }],
        }),
      ].join('\n') + '\n',
    );

    const adapter = new AntigravityAdapter({ brainDir: root });
    const found = await adapter.findSessionFile({ cwd: '/tmp/work' });
    expect(found).toBe(transcript);

    const working = await adapter.readTurnState(transcript);
    expect(working.status).toBe('working');

    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: 'Review /tmp/work' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'read_file' }],
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Looks solid, zero issues.',
        }),
      ].join('\n') + '\n',
    );

    const done = await adapter.readTurnState(transcript);
    expect(done.status).toBe('idle');
    expect(done.latestAssistantMessage).toBe('Looks solid, zero issues.');
  });

  it('OpenCodeAdapter reads directory-based message and part storage', async () => {
    const storageRoot = makeTempDir();
    const sessionDir = path.join(storageRoot, 'session', 'proj-1');
    const msgDir = path.join(storageRoot, 'message', 'ses-1');
    const part1Dir = path.join(storageRoot, 'part', 'msg-1');
    const part2Dir = path.join(storageRoot, 'part', 'msg-2');
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(msgDir, { recursive: true });
    mkdirSync(part1Dir, { recursive: true });
    mkdirSync(part2Dir, { recursive: true });

    writeFileSync(
      path.join(sessionDir, 'ses-1.json'),
      JSON.stringify({ id: 'ses-1', directory: '/tmp/opencode-proj' }),
    );
    writeFileSync(
      path.join(msgDir, 'msg-1.json'),
      JSON.stringify({ id: 'msg-1', role: 'user', time: { created: 1000 } }),
    );
    writeFileSync(
      path.join(part1Dir, 'part-1.json'),
      JSON.stringify({ type: 'text', text: 'Run lint' }),
    );
    writeFileSync(
      path.join(msgDir, 'msg-2.json'),
      JSON.stringify({ id: 'msg-2', role: 'assistant', time: { created: 2000, completed: 3000 } }),
    );
    writeFileSync(
      path.join(part2Dir, 'part-1.json'),
      JSON.stringify({ type: 'text', text: 'Lint passed with 0 errors.' }),
    );

    const adapter = new OpenCodeAdapter({ storageDir: storageRoot });
    const found = await adapter.findSessionFile({ cwd: '/tmp/opencode-proj' });
    expect(found).toBe(msgDir);

    const state = await adapter.readTurnState(msgDir);
    expect(state.status).toBe('idle');
    expect(state.latestAssistantMessage).toBe('Lint passed with 0 errors.');
  });

  it('GrokAdapter discovers session files in GROK_HOME and parses turn state', async () => {
    const grokHome = makeTempDir();
    const sessionsDir = path.join(grokHome, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const sessionFile = path.join(sessionsDir, 'session-1.jsonl');

    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'session_meta', cwd: '/tmp/grok-proj' }),
        JSON.stringify({ role: 'user', content: 'Check build' }),
        JSON.stringify({ role: 'assistant', content: 'Build succeeded.', status: 'completed' }),
      ].join('\n') + '\n',
    );

    const adapter = new GrokAdapter({ grokHome });
    const found = await adapter.findSessionFile({ cwd: '/tmp/grok-proj' });
    expect(found).toBe(sessionFile);

    const state = await adapter.readTurnState(sessionFile);
    expect(state.status).toBe('idle');
    expect(state.latestAssistantMessage).toBe('Build succeeded.');
  });

  it('enforces strict cwd matching and excludePaths without cross-project fallback', async () => {
    const codexRoot = makeTempDir();
    const dayDir = path.join(codexRoot, '2026', '12', '02');
    mkdirSync(dayDir, { recursive: true });
    const otherProjFile = path.join(dayDir, 'rollout-2026-12-02T16-00-00-other.jsonl');
    writeFileSync(
      otherProjFile,
      JSON.stringify({ type: 'session_meta', payload: { id: 'other', cwd: '/tmp/other-project' } }) + '\n',
    );

    const codexAdapter = new CodexAdapter({ sessionsDir: codexRoot });
    expect(await codexAdapter.findSessionFile({ cwd: '/tmp/my-project' })).toBeUndefined();
    expect(
      await codexAdapter.findSessionFile({
        cwd: '/tmp/other-project',
        excludePaths: new Set([otherProjFile]),
      }),
    ).toBeUndefined();

    const claudeRoot = makeTempDir();
    const otherClaudeDir = path.join(claudeRoot, slugifyDirect('/tmp/other-claude'));
    mkdirSync(otherClaudeDir, { recursive: true });
    const otherClaudeFile = path.join(otherClaudeDir, 'sess-other.jsonl');
    writeFileSync(
      otherClaudeFile,
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }) + '\n',
    );

    const claudeAdapter = new ClaudeAdapter({ projectsDir: claudeRoot });
    expect(await claudeAdapter.findSessionFile({ cwd: '/tmp/my-claude' })).toBeUndefined();
    expect(
      await claudeAdapter.findSessionFile({
        cwd: '/tmp/other-claude',
        excludePaths: new Set([otherClaudeFile]),
      }),
    ).toBeUndefined();
  });

  it('CodexAdapter handles >16KB session_meta lines, task_started/task_complete, and AGENTS.md frames', async () => {
    const root = makeTempDir();
    const dayDir = path.join(root, '2026', '12', '02');
    mkdirSync(dayDir, { recursive: true });
    const sessionFile = path.join(dayDir, 'rollout-2026-12-02T21-00-00-large.jsonl');
    const largeBlob = 'x'.repeat(24 * 1024);

    writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'large-thread', cwd: '/tmp/large-codex', base_instructions: { text: largeBlob } },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '# AGENTS.md instructions\nGlobal rule' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'hello' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '我会按顺序调用工具。' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'custom_tool_call', name: 'exec', input: 'ls' },
        }),
      ].join('\n') + '\n',
    );

    const adapter = new CodexAdapter({ sessionsDir: root });
    expect(await adapter.findSessionFile({ cwd: '/tmp/large-codex' })).toBe(sessionFile);
    expect((await adapter.readTurnState(sessionFile)).status).toBe('working');

    writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'large-thread', cwd: '/tmp/large-codex', base_instructions: { text: largeBlob } },
        }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '# AGENTS.md instructions\nGlobal rule' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'hello' }],
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete', last_agent_message: '你好，有什么可以帮你的？' },
        }),
      ].join('\n') + '\n',
    );

    const doneState = await adapter.readTurnState(sessionFile);
    expect(doneState.status).toBe('idle');
    expect(doneState.latestAssistantMessage).toBe('你好，有什么可以帮你的？');
    const history = await adapter.readMessages(sessionFile, 10);
    expect(history.map((m) => m.text)).toEqual(['hello', '你好，有什么可以帮你的？']);
  });

  it('ClaudeAdapter keeps working during tool_use preamble and ignores api-request-blob frames', async () => {
    const root = makeTempDir();
    const projectPath = '/Users/dev/claude-tool-use';
    const slugDir = path.join(root, slugifyDirect(projectPath));
    mkdirSync(slugDir, { recursive: true });
    const sessionFile = path.join(slugDir, 'sess-tool.jsonl');

    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Run check' } }),
        JSON.stringify({ type: 'api-request-blob', role: 'user', content: 'Run check' }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'text', text: '我先加载工具。' }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'call-1', name: 'mcp__parley-term__list_agents', input: {} }],
          },
        }),
      ].join('\n') + '\n',
    );

    const adapter = new ClaudeAdapter({ projectsDir: root });
    expect((await adapter.readTurnState(sessionFile)).status).toBe('working');

    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Run check' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'text', text: '我先加载工具。' }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '全部检查完成。' }],
          },
        }),
        JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 1200 }),
      ].join('\n') + '\n',
    );

    const done = await adapter.readTurnState(sessionFile);
    expect(done.status).toBe('idle');
    expect(done.latestAssistantMessage).toBe('全部检查完成。');
  });

  it('GrokAdapter resolves nested chat_history.jsonl, ignores active_sessions.json as log, and surfaces permission_requested', async () => {
    const grokHome = makeTempDir();
    const workDir = '/tmp/grok-v1-proj';
    const sessionId = '01a236b7-test';
    const sessionDir = path.join(grokHome, 'sessions', encodeURIComponent(workDir), sessionId);
    mkdirSync(sessionDir, { recursive: true });

    writeFileSync(
      path.join(grokHome, 'active_sessions.json'),
      JSON.stringify([{ session_id: sessionId, pid: 4321, cwd: workDir }]),
    );

    const chatPath = path.join(sessionDir, 'chat_history.jsonl');
    const eventsPath = path.join(sessionDir, 'events.jsonl');
    writeFileSync(
      chatPath,
      [
        JSON.stringify({ type: 'user', content: [{ type: 'text', text: '<user_info>os</user_info>' }] }),
        JSON.stringify({ type: 'user', content: [{ type: 'text', text: '<user_query>\nhello\n</user_query>' }] }),
        JSON.stringify({ type: 'assistant', content: '', tool_calls: [{ id: '1', name: 'run_terminal_command' }] }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      eventsPath,
      JSON.stringify({ type: 'permission_requested', tool_name: 'run_terminal_command' }) + '\n',
    );

    const adapter = new GrokAdapter({ grokHome });
    const found = await adapter.findSessionFile({ cwd: workDir, pid: 4321 });
    expect(found).toBe(chatPath);

    const waiting = await adapter.readTurnState(chatPath);
    expect(waiting.status).toBe('waiting_for_user');
    expect(waiting.reason).toContain('run_terminal_command');

    writeFileSync(
      chatPath,
      [
        JSON.stringify({ type: 'user', content: [{ type: 'text', text: '<user_query>\nhello\n</user_query>' }] }),
        JSON.stringify({ type: 'assistant', content: '你好！我是 Grok。' }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      eventsPath,
      [
        JSON.stringify({ type: 'permission_requested', tool_name: 'run_terminal_command' }),
        JSON.stringify({ type: 'permission_resolved', tool_name: 'run_terminal_command', decision: 'allow' }),
        JSON.stringify({ type: 'turn_ended', outcome: 'completed' }),
      ].join('\n') + '\n',
    );

    const done = await adapter.readTurnState(chatPath);
    expect(done.status).toBe('idle');
    expect(done.latestAssistantMessage).toBe('你好！我是 Grok。');

    // A new turn entering waiting_for_model phase resets idle back to working.
    writeFileSync(
      eventsPath,
      [
        JSON.stringify({ type: 'turn_ended', outcome: 'completed' }),
        JSON.stringify({ type: 'phase_changed', phase: 'waiting_for_model' }),
      ].join('\n') + '\n',
    );
    expect((await adapter.readTurnState(chatPath)).status).toBe('working');
  });

  it('OpenCodeAdapter reads SQLite opencode.db (session_v2, session_message, session_part)', async () => {
    const root = makeTempDir();
    const dbPath = path.join(root, 'opencode.db');
    const workDir = '/tmp/opencode-sqlite-proj';
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          directory TEXT NOT NULL,
          time_updated INTEGER NOT NULL,
          time_idle INTEGER,
          idle_outcome TEXT
        );
        CREATE TABLE session_message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          type TEXT NOT NULL,
          seq INTEGER NOT NULL,
          time_created INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE session_part (
          message_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          type TEXT NOT NULL,
          data TEXT NOT NULL
        );
      `);
      const now = Date.now();
      db.prepare('INSERT INTO session_v2 (id, directory, time_updated, time_idle, idle_outcome) VALUES (?, ?, ?, ?, ?)')
        .run('ses-sql-1', workDir, now, now, 'succeeded');
      db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)')
        .run('m1', 'ses-sql-1', 'user', 1, now - 100, JSON.stringify({ text: 'hello' }));
      db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)')
        .run('m2', 'ses-sql-1', 'assistant', 2, now - 50, JSON.stringify({}));
      db.prepare('INSERT INTO session_part (message_id, session_id, ordinal, type, data) VALUES (?, ?, ?, ?, ?)')
        .run('m2', 'ses-sql-1', 0, 'text', JSON.stringify({ text: '你好！OpenCode 就绪。' }));
      db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)')
        .run('m3', 'ses-sql-1', 'idle', 3, now, JSON.stringify({ outcome: 'succeeded' }));
    } finally {
      db.close();
    }

    const adapter = new OpenCodeAdapter({
      storageDir: path.join(root, 'storage'),
      dbPath,
    });
    const found = await adapter.findSessionFile({ cwd: workDir });
    expect(found).toBe(`${dbPath}#ses-sql-1`);

    const state = await adapter.readTurnState(found!);
    expect(state.status).toBe('idle');
    expect(state.latestAssistantMessage).toBe('你好！OpenCode 就绪。');

    const msgs = await adapter.readMessages(found!, 10);
    expect(msgs.map((m) => `${m.role}:${m.text}`)).toEqual([
      'user:hello',
      'assistant:你好！OpenCode 就绪。',
    ]);
  });

  it('AntigravityAdapter binds fresh transcripts lacking cwd when minMtimeMs is provided', async () => {
    const root = makeTempDir();
    const openedAt = Date.now() - 50;
    const logDir = path.join(root, 'conv-no-cwd', '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const transcript = path.join(logDir, 'transcript.jsonl');
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nhello\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: '你好！有什么我可以帮你的？' }),
      ].join('\n') + '\n',
    );

    const adapter = new AntigravityAdapter({ brainDir: root });
    expect(await adapter.findSessionFile({ cwd: '/tmp/unmentioned-dir' })).toBeUndefined();
    expect(await adapter.findSessionFile({ cwd: '/tmp/unmentioned-dir', minMtimeMs: openedAt })).toBe(
      transcript,
    );
  });
});
