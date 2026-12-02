import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_NAME = 'Parley';
const WORKFLOWS = {
  CI: '构建与测试',
  'Publish to npm': 'npm 打包与发布',
};

const clean = value => String(value ?? '').replace(/\s+/g, ' ').slice(0, 240);
const escape = value => clean(value).replace(/([\\`*_~|<>@\[\]])/g, '\\$1');

const conclusions = {
  success: '成功',
  failure: '失败',
  cancelled: '已取消',
  timed_out: '超时',
  skipped: '已跳过',
  action_required: '需要人工处理',
  neutral: '无成功或失败结论',
  stale: '已过期',
};

function repository(event) {
  const name = event.repository?.full_name;
  if (!/^[\w.-]+\/[\w.-]+$/.test(name ?? '')) throw new Error('Invalid repository.');
  return name;
}

function identifier(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid GitHub event identifier.');
  return value;
}

function buildEmbed(title, repo, detail, url, color = 0x5865f2) {
  return {
    username: APP_NAME,
    allowed_mentions: { parse: [] },
    embeds: [{
      title: `${APP_NAME} · ${escape(title)}`,
      description: `${escape(repo)}\n${escape(detail)}`,
      url,
      color,
    }],
  };
}

export function reportsRun(event) {
  const run = event.workflow_run;
  return event.action === 'completed'
    && Object.hasOwn(WORKFLOWS, run?.name)
    && ['push', 'workflow_dispatch'].includes(run.event);
}

export function notification(eventName, event) {
  const repo = repository(event);
  const base = `https://github.com/${repo}`;
  let title, detail, url = base, color = 0x5865f2;

  switch (eventName) {
    case 'push': {
      const ref = String(event.ref ?? '');
      const isTag = ref.startsWith('refs/tags/');
      title = event.deleted
        ? (isTag ? '标签已删除' : '分支已删除')
        : (isTag ? '标签已推送' : '代码已推送');
      detail = event.head_commit?.message ? `${ref} · ${event.head_commit.message}` : ref;
      break;
    }
    case 'pull_request_target':
      title = event.pull_request.merged ? 'PR 已合并' : `PR ${event.action}`;
      detail = `#${event.number} ${event.pull_request.title}`;
      url = `${base}/pull/${identifier(event.number)}`;
      if (event.pull_request.merged) color = 0x57f287;
      break;
    case 'issues':
    case 'issue_comment': {
      const kind = event.issue.pull_request ? 'PR' : 'Issue';
      title = eventName === 'issue_comment' ? `${kind} 有新评论` : `${kind} ${event.action}`;
      detail = `#${event.issue.number} ${event.issue.title}`;
      url = `${base}/${kind === 'PR' ? 'pull' : 'issues'}/${identifier(event.issue.number)}`;
      break;
    }
    case 'pull_request_review':
    case 'pull_request_review_comment':
      title = eventName === 'pull_request_review_comment' ? 'PR 有代码评论' : `PR 审核：${event.review.state}`;
      detail = `#${event.pull_request.number} ${event.pull_request.title}`;
      url = `${base}/pull/${identifier(event.pull_request.number)}`;
      break;
    case 'release': {
      if (event.action !== 'published') return null;
      const tag = String(event.release?.tag_name ?? '');
      const releaseName = String(event.release?.name ?? '');
      title = '发行版已发布';
      detail = releaseName && releaseName !== tag ? `${tag} · ${releaseName}` : (tag || releaseName);
      if (typeof event.release?.html_url === 'string' && event.release.html_url.startsWith(`${base}/releases/`)) {
        url = event.release.html_url;
      }
      color = 0x57f287;
      break;
    }
    case 'workflow_run': {
      const run = event.workflow_run;
      if (!reportsRun(event)) return null;
      if (run.conclusion === 'success') return null;
      if (!Object.hasOwn(conclusions, run.conclusion)) {
        throw new Error('Missing or unknown workflow stage conclusion.');
      }

      title = `${WORKFLOWS[run.name]}${conclusions[run.conclusion]}`;
      detail = [run.head_branch, String(run.head_sha).slice(0, 7), `#${run.run_number}`]
        .filter(Boolean)
        .join(' · ');
      url = `${base}/actions/runs/${identifier(run.id)}`;
      color = ['failure', 'timed_out'].includes(run.conclusion) ? 0xed4245 : 0x99aab5;
      break;
    }
    default:
      return null;
  }

  return buildEmbed(title, repo, detail, url, color);
}

export function stageStartNotification(name, environment) {
  return stageNotification(name, 'start', environment);
}

export function stageResultNotification(name, result, environment) {
  if (!['success', 'failure'].includes(result)) throw new Error('Unknown stage result.');
  return stageNotification(name, result, environment);
}

function stageNotification(name, result, environment) {
  if (!Object.hasOwn(WORKFLOWS, name)) throw new Error('Unknown workflow stage.');
  const sourceSHA = environment.GITHUB_SHA;
  if (!/^[a-f0-9]{40}$/.test(sourceSHA ?? '')) throw new Error('Invalid build commit SHA.');
  const runId = Number(environment.GITHUB_RUN_ID);
  identifier(runId);
  const repo = repository({ repository: { full_name: environment.GITHUB_REPOSITORY } });
  const title = `${WORKFLOWS[name]}${result === 'start' ? '已开始' : conclusions[result]}`;
  const color = result === 'start' ? 0x5865f2 : result === 'success' ? 0x57f287 : 0xed4245;
  return buildEmbed(
    title,
    repo,
    `${environment.GITHUB_REF_NAME} · ${sourceSHA.slice(0, 7)}`,
    `https://github.com/${repo}/actions/runs/${runId}`,
    color,
  );
}

export function ciStartNotifications(event, environment) {
  const payloads = [];
  if (environment.GITHUB_EVENT_NAME === 'push' && environment.GITHUB_RUN_ATTEMPT === '1') {
    payloads.push(notification('push', event));
  }
  payloads.push(stageStartNotification('CI', environment));
  return payloads;
}

export async function send(payload, webhook, fetcher = fetch) {
  let endpoint;
  try {
    endpoint = new URL(webhook);
  } catch {
    throw new Error('Invalid Discord webhook configuration.');
  }
  if (
    endpoint.protocol !== 'https:'
    || !['discord.com', 'discordapp.com'].includes(endpoint.hostname)
    || !endpoint.pathname.startsWith('/api/webhooks/')
  ) {
    throw new Error('Invalid Discord webhook configuration.');
  }
  endpoint.searchParams.set('wait', 'true');
  let response;
  try {
    response = await fetcher(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });
  } catch {
    throw new Error('Discord request failed.');
  }
  if (!response.ok) throw new Error(`Discord returned HTTP ${response.status}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    let payloads;
    const args = process.argv.slice(2);
    if (args.length) {
      if (args.length === 1 && args[0] === '--ci-start') {
        const event = process.env.GITHUB_EVENT_NAME === 'push'
          ? JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'))
          : {};
        payloads = ciStartNotifications(event, process.env);
      } else if (args.length === 2 && args[0] === '--stage-start') {
        payloads = [stageStartNotification(args[1], process.env)];
      } else if (args.length === 3 && args[0] === '--stage-result') {
        payloads = [stageResultNotification(args[1], args[2], process.env)];
      } else {
        throw new Error('Use --ci-start, --stage-start <workflow>, --stage-result <workflow> <success|failure>, or no arguments.');
      }
    } else {
      const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
      payloads = [notification(process.env.GITHUB_EVENT_NAME, event)];
    }
    for (const payload of payloads) {
      if (payload) await send(payload, process.env.DISCORD_WEBHOOK_URL);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
