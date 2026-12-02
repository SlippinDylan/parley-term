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
});
