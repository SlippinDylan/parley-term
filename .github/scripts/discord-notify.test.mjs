import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ciStartNotifications,
  notification,
  reportsRun,
  send,
  stageResultNotification,
  stageStartNotification,
} from './discord-notify.mjs';

const repo = { full_name: 'SlippinDylan/parley-term' };
const sha = 'a'.repeat(40);
const env = {
  GITHUB_REPOSITORY: 'SlippinDylan/parley-term',
  GITHUB_REF_NAME: 'main',
  GITHUB_SHA: sha,
  GITHUB_RUN_ID: '42',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_RUN_ATTEMPT: '1',
};

test('formats collaboration events with escaped text and disabled mentions', () => {
  const push = notification('push', {
    repository: repo,
    ref: 'refs/heads/feat/test',
    head_commit: { message: 'fix @everyone *bold*' },
  });
  assert.equal(push.username, 'Parley');
  assert.deepEqual(push.allowed_mentions, { parse: [] });
  assert.match(push.embeds[0].title, /Parley · 代码已推送/);
  assert.match(push.embeds[0].description, /\\@everyone \\\*bold\\\*/);

  const pr = notification('pull_request_target', {
    repository: repo,
    action: 'closed',
    number: 12,
    pull_request: { title: 'Ship 0.1.0', merged: true },
  });
  assert.equal(pr.embeds[0].title, 'Parley · PR 已合并');
  assert.equal(pr.embeds[0].url, 'https://github.com/SlippinDylan/parley-term/pull/12');

  const release = notification('release', {
    repository: repo,
    action: 'published',
    release: {
      tag_name: 'v0.1.0',
      name: 'Release v0.1.0',
      html_url: 'https://github.com/SlippinDylan/parley-term/releases/tag/v0.1.0',
    },
  });
  assert.equal(release.embeds[0].title, 'Parley · 发行版已发布');
  assert.equal(release.embeds[0].color, 0x57f287);
});

test('orders push and CI notifications on main and v* tags', () => {
  const mainPayloads = ciStartNotifications(
    { repository: repo, ref: 'refs/heads/main', head_commit: { message: 'feat: sync' } },
    env,
  );
  assert.equal(mainPayloads.length, 2);
  assert.equal(mainPayloads[0].embeds[0].title, 'Parley · 代码已推送');
  assert.equal(mainPayloads[1].embeds[0].title, 'Parley · 构建与测试已开始');

  const dispatchPayloads = ciStartNotifications({}, { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' });
  assert.equal(dispatchPayloads.length, 1);
  assert.equal(dispatchPayloads[0].embeds[0].title, 'Parley · 构建与测试已开始');
});

test('suppresses duplicate CI success in workflow_run and reports failures cleanly', () => {
  assert.equal(
    stageStartNotification('CI', env).embeds[0].title,
    'Parley · 构建与测试已开始',
  );
  assert.equal(
    stageResultNotification('CI', 'success', env).embeds[0].title,
    'Parley · 构建与测试成功',
  );

  const succeeded = {
    action: 'completed',
    repository: repo,
    workflow_run: {
      id: 42,
      run_number: 7,
      name: 'CI',
      event: 'push',
      conclusion: 'success',
      head_branch: 'main',
      head_sha: sha,
    },
  };
  assert.equal(reportsRun(succeeded), true);
  assert.equal(notification('workflow_run', succeeded), null);

  const failed = {
    ...succeeded,
    workflow_run: { ...succeeded.workflow_run, conclusion: 'failure' },
  };
  const failedEmbed = notification('workflow_run', failed);
  assert.equal(failedEmbed.embeds[0].title, 'Parley · 构建与测试失败');
  assert.equal(failedEmbed.embeds[0].color, 0xed4245);
});

test('formats Publish to npm stage start, success, and workflow_run failure notifications', () => {
  assert.equal(
    stageStartNotification('Publish to npm', env).embeds[0].title,
    'Parley · npm 打包与发布已开始',
  );
  assert.equal(
    stageResultNotification('Publish to npm', 'success', env).embeds[0].title,
    'Parley · npm 打包与发布成功',
  );

  const failedPublish = {
    action: 'completed',
    repository: repo,
    workflow_run: {
      id: 99,
      run_number: 2,
      name: 'Publish to npm',
      event: 'push',
      conclusion: 'failure',
      head_branch: 'v0.1.0',
      head_sha: sha,
    },
  };
  assert.equal(reportsRun(failedPublish), true);
  assert.equal(notification('workflow_run', failedPublish).embeds[0].title, 'Parley · npm 打包与发布失败');
});

test('validates Discord webhook URL before posting', async () => {
  await assert.rejects(
    send({ username: 'Parley' }, 'https://example.com/webhook'),
    /Invalid Discord webhook configuration/,
  );
});
