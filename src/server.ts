import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  createAdapterRegistry,
  type AdapterRegistryOptions,
} from './adapters/index.js';
import { deliverAgentMessage, defaultSleep, type SleepFn } from './core/messaging.js';
import { defaultIsAgentProcessAlive, type AgentProcessChecker } from './core/process.js';
import { AgentRegistry } from './core/registry.js';
import { waitForAgentReply, type PidChecker } from './core/waiter.js';
import { resolveDriver, type DriverFactoryOptions } from './drivers/index.js';
import {
  AGENT_KINDS,
  PERMISSION_MODES,
  TERMINAL_KEYS,
  type AgentKind,
  type ManagedAgent,
  type PermissionMode,
  type TerminalDriver,
} from './types.js';
import { logger } from './utils/logger.js';

export interface ParleyServerOptions {
  version: string;
  driver?: TerminalDriver;
  driverOptions?: DriverFactoryOptions;
  adapterOptions?: AdapterRegistryOptions;
  env?: NodeJS.ProcessEnv;
  sleep?: SleepFn;
  isPidAlive?: PidChecker;
  isAgentProcessAlive?: AgentProcessChecker;
}

export function formatToolError(error: unknown): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
  };
}

function jsonContent(payload: unknown): {
  content: Array<{ type: 'text'; text: string }>;
} {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

export function resolvePermissionMode(
  explicit?: PermissionMode,
  env: NodeJS.ProcessEnv = process.env,
): PermissionMode {
  if (explicit) {
    return explicit;
  }
  const raw = env.PARLEY_PERMISSION_MODE?.trim().toLowerCase();
  if (raw === 'auto' || raw === 'bypass' || raw === 'default') {
    return raw;
  }
  return 'default';
}

type ArgConflictGroup = 'sandbox' | 'approval' | 'permissionMode' | 'allowedTools';

const FLAG_CONFLICT_GROUPS: Record<string, ArgConflictGroup[]> = {
  '-s': ['sandbox'],
  '--sandbox': ['sandbox'],
  '-a': ['approval'],
  '--ask-for-approval': ['approval'],
  '--full-auto': ['sandbox', 'approval'],
  '--approve-for-me': ['approval'],
  '--dangerously-bypass-approvals-and-sandbox': ['sandbox', 'approval'],
  '--permission-mode': ['permissionMode'],
  '--dangerously-skip-permissions': ['permissionMode'],
  '--always-approve': ['permissionMode'],
  '--mode': ['permissionMode'],
  '--auto': ['permissionMode'],
  '--allowedTools': ['allowedTools'],
  '--allowed-tools': ['allowedTools'],
};

const STARTUP_ALIVE_POLL_INTERVAL_MS = 300;
const STARTUP_ALIVE_MAX_ATTEMPTS = 10;

const VALUE_TAKING_FLAGS = new Set([
  '-s',
  '--sandbox',
  '-a',
  '--ask-for-approval',
  '--permission-mode',
  '--mode',
  '--allowedTools',
  '--allowed-tools',
]);

function extractFlagName(token: string): string {
  const eqIndex = token.indexOf('=');
  return eqIndex >= 0 ? token.slice(0, eqIndex) : token;
}

export function filterConflictingPermissionArgs(
  permissionArgs: string[],
  userArgs: string[],
): string[] {
  if (permissionArgs.length === 0 || userArgs.length === 0) {
    return permissionArgs;
  }

  const overriddenGroups = new Set<ArgConflictGroup>();
  for (const token of userArgs) {
    const groups = FLAG_CONFLICT_GROUPS[extractFlagName(token)];
    if (groups) {
      for (const group of groups) {
        overriddenGroups.add(group);
      }
    }
  }

  if (overriddenGroups.size === 0) {
    return permissionArgs;
  }

  const filtered: string[] = [];
  for (let i = 0; i < permissionArgs.length; i += 1) {
    const token = permissionArgs[i];
    if (token === undefined) {
      continue;
    }
    const flagName = extractFlagName(token);
    const groups = FLAG_CONFLICT_GROUPS[flagName];
    const conflicts = Boolean(groups?.some((g) => overriddenGroups.has(g)));
    const consumesNext = !token.includes('=') && VALUE_TAKING_FLAGS.has(flagName);
    if (conflicts) {
      if (consumesNext && i + 1 < permissionArgs.length) {
        i += 1;
      }
      continue;
    }
    filtered.push(token);
  }
  return filtered;
}

export function createParleyServer(options: ParleyServerOptions): McpServer {
  const server = new McpServer({
    name: 'parley-term',
    version: options.version,
  });

  const adapters = createAdapterRegistry(options.adapterOptions);
  const registry = new AgentRegistry(adapters, options.env);
  const isAgentProcessAlive = options.isAgentProcessAlive ?? defaultIsAgentProcessAlive;
  let resolvedDriverPromise: Promise<TerminalDriver> | undefined;

  const getDriver = async (): Promise<TerminalDriver> => {
    if (options.driver) {
      return options.driver;
    }
    resolvedDriverPromise ??= resolveDriver(options.driverOptions);
    return resolvedDriverPromise;
  };

  const resolveManagedAgent = async (target: string): Promise<{
    driver: TerminalDriver;
    agent: ManagedAgent;
  }> => {
    const driver = await getDriver();
    const tabs = await driver.listTabs();
    await registry.syncWithTabs(tabs);
    const agent = registry.get(target);
    if (!agent) {
      throw new Error(
        `Agent target "${target}" not found. Call list_agents to inspect active terminal tabs.`,
      );
    }
    return { driver, agent };
  };

  server.tool(
    'list_agents',
    'List active terminal tabs and any tracked or auto-discovered coding CLI agents (Codex, Claude Code, Antigravity, OpenCode, Grok).',
    {},
    async () => {
      try {
        const driver = await getDriver();
        const tabs = await driver.listTabs();
        const agents = await registry.syncWithTabs(tabs);
        const selfTabId = registry.resolveCallerTabId();

        return jsonContent({
          driver: driver.kind,
          selfTabId: selfTabId ?? null,
          agents: agents.map((agent) => ({
            tabId: agent.tabId,
            label: agent.label,
            agentKind: agent.agentKind,
            cwd: agent.cwd,
            pid: agent.pid ?? null,
            tty: agent.tty ?? null,
            sessionPath: agent.sessionPath ?? null,
            openedByParley: agent.openedByParley,
            isSelf: selfTabId === agent.tabId,
          })),
        });
      } catch (error) {
        logger.error('list_agents failed', error);
        return formatToolError(error);
      }
    },
  );

  server.tool(
    'open_agent',
    'Open a new terminal tab running a coding CLI agent without altering existing tabs or creating git worktrees.',
    {
      agent: z
        .enum(AGENT_KINDS)
        .describe('CLI kind to launch: codex, claude, antigravity, opencode, grok, or custom.'),
      cwd: z
        .string()
        .min(1)
        .describe(
          "Working directory for the new tab. Default to the caller's current active workspace or project directory (e.g. current repo or Desktop) so child session history stays grouped with the user's workspace; do not pass an external log, transcript, cache, or attachment directory unless explicitly requested.",
        ),
      label: z
        .string()
        .min(1)
        .optional()
        .describe('Human-readable tab title and addressing label (e.g. "codex-worker").'),
      command: z
        .string()
        .min(1)
        .optional()
        .describe('Optional binary override (required when agent is "custom").'),
      args: z
        .array(z.string())
        .optional()
        .describe('Additional CLI arguments passed through verbatim (model, flags, etc.).'),
      env: z
        .record(z.string())
        .optional()
        .describe('Optional environment variables for the spawned tab.'),
      focus: z
        .boolean()
        .optional()
        .default(false)
        .describe('Switch terminal focus to the new tab (default false to keep active focus).'),
      permissionMode: z
        .enum(PERMISSION_MODES)
        .optional()
        .describe(
          'Optional permission preset (default, auto, bypass). Falls back to PARLEY_PERMISSION_MODE env var or default.',
        ),
    },
    async ({ agent, cwd, label, command, args, env, focus, permissionMode }) => {
      try {
        const driver = await getDriver();
        const adapter = adapters[agent as AgentKind];
        const resolvedCwd = path.resolve(cwd);
        const cmd = command ?? adapter.defaultCommand;
        if (agent === 'custom' && !command) {
          throw new Error('Explicit "command" is required when agent is "custom".');
        }

        const resolvedMode = resolvePermissionMode(permissionMode, options.env);
        const permissionFlags = filterConflictingPermissionArgs(
          adapter.permissionArgs?.(resolvedMode) ?? [],
          args ?? [],
        );
        const mergedArgs = [
          ...adapter.defaultArgs(),
          ...permissionFlags,
          ...(args ?? []),
        ];
        const tabLabel = label ?? `${agent}-${Date.now().toString(36).slice(-4)}`;
        const openedAtMs = Date.now();
        const tab = await driver.openTab({
          cwd: resolvedCwd,
          title: tabLabel,
          command: cmd,
          args: mergedArgs,
          env,
          focus,
        });

        const sleep = options.sleep ?? defaultSleep;
        const startupDelayMs = adapter.startupDelayMs ?? 0;
        if (startupDelayMs > 0) {
          await sleep(startupDelayMs);
        }

        const managed = registry.register({
          tabId: tab.id,
          driver: driver.kind,
          label: tabLabel,
          agentKind: agent,
          cwd: tab.cwd || resolvedCwd,
          pid: tab.pid,
          tty: tab.tty,
          openedByParley: true,
          openedAtMs,
          createdAt: new Date(openedAtMs).toISOString(),
        });

        if (agent !== 'custom') {
          let alive = await isAgentProcessAlive(managed, adapter);
          for (let attempt = 1; alive === false && attempt < STARTUP_ALIVE_MAX_ATTEMPTS; attempt += 1) {
            await sleep(STARTUP_ALIVE_POLL_INTERVAL_MS);
            alive = await isAgentProcessAlive(managed, adapter);
          }
          if (alive === false) {
            throw new Error(
              `Launched "${agent}" in tab ${managed.tabId} ("${managed.label}"), but the CLI exited back to the shell immediately. Check the tab for CLI flag or startup errors.`,
            );
          }
        }

        return jsonContent({
          driver: driver.kind,
          tabId: managed.tabId,
          label: managed.label,
          agentKind: managed.agentKind,
          cwd: managed.cwd,
          pid: managed.pid ?? null,
          permissionMode: resolvedMode,
        });
      } catch (error) {
        logger.error('open_agent failed', error);
        return formatToolError(error);
      }
    },
  );

  server.tool(
    'send_message',
    'Send a prompt or instruction to a target agent tab using safe bracketed/paste input and a calibrated pre-Enter delay.',
    {
      target: z.string().min(1).describe('Target agent tabId or label.'),
      message: z.string().min(1).describe('Instruction or prompt text to deliver.'),
      sender: z
        .string()
        .min(1)
        .optional()
        .describe('Optional sender name included when includeHeader is true.'),
      includeHeader: z
        .boolean()
        .optional()
        .default(false)
        .describe('Prepend [From <sender> | ref:<id>] metadata header.'),
      pressEnter: z
        .boolean()
        .optional()
        .default(true)
        .describe('Automatically submit with Enter after pasting.'),
    },
    async ({ target, message, sender, includeHeader, pressEnter }) => {
      try {
        const { driver, agent } = await resolveManagedAgent(target);
        const adapter = adapters[agent.agentKind];

        if (agent.agentKind !== 'custom') {
          const alive = await isAgentProcessAlive(agent, adapter);
          if (alive === false) {
            throw new Error(
              `Refusing to send message: "${agent.agentKind}" is not running in tab "${agent.label}" (${agent.tabId}); the CLI exited back to the shell.`,
            );
          }
        }

        if (!agent.sessionPath && agent.agentKind !== 'custom') {
          agent.sessionPath = await adapter.findSessionFile({
            cwd: agent.cwd,
            minMtimeMs: agent.openedAtMs,
            excludePaths: registry.claimedSessionPaths(agent.tabId),
            pid: agent.pid,
          });
        }

        const result = await deliverAgentMessage({
          driver,
          adapter,
          agent,
          message,
          sender,
          includeHeader,
          pressEnter,
          isSelfTarget: registry.isSelfTarget(agent.tabId),
          sleep: options.sleep,
        });

        return jsonContent({
          tabId: agent.tabId,
          label: agent.label,
          agentKind: agent.agentKind,
          correlationId: result.correlationId,
          preEnterDelayMs: result.preEnterDelayMs,
          sessionPath: agent.sessionPath ?? null,
        });
      } catch (error) {
        logger.error('send_message failed', error);
        return formatToolError(error);
      }
    },
  );

  server.tool(
    'wait_for_reply',
    'Wait for the target agent to finish its current turn by monitoring its structured local session log (no screen scraping).',
    {
      target: z.string().min(1).describe('Target agent tabId or label.'),
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(3600)
        .optional()
        .default(120)
        .describe(
          'Maximum seconds to wait before returning timeout (default 120; keep <= 120 to stay within typical MCP client call timeouts and poll again if needed).',
        ),
      stallWarningSeconds: z
        .number()
        .int()
        .min(0)
        .max(1800)
        .optional()
        .default(60)
        .describe('Return early with waiting_for_user if no log activity occurs for this many seconds (0 disables).'),
      sessionPath: z
        .string()
        .min(1)
        .optional()
        .describe('Optional explicit session file/directory path override.'),
    },
    async ({ target, timeoutSeconds, stallWarningSeconds, sessionPath }, extra) => {
      try {
        const { agent } = await resolveManagedAgent(target);
        if (sessionPath) {
          agent.sessionPath = sessionPath;
        }
        const adapter = adapters[agent.agentKind];

        const result = await waitForAgentReply({
          adapter,
          agent,
          timeoutSeconds,
          stallWarningSeconds,
          signal: extra.signal,
          sleep: options.sleep,
          isPidAlive: options.isPidAlive,
          isAgentProcessAlive,
          getExcludePaths: () => registry.claimedSessionPaths(agent.tabId),
        });

        return jsonContent({
          tabId: agent.tabId,
          label: agent.label,
          agentKind: agent.agentKind,
          outcome: result.outcome,
          elapsedMs: result.elapsedMs,
          sessionPath: result.sessionPath ?? null,
          reply: result.reply ?? null,
          hint: result.hint ?? null,
        });
      } catch (error) {
        logger.error('wait_for_reply failed', error);
        return formatToolError(error);
      }
    },
  );

  server.tool(
    'read_history',
    'Read recent structured conversation messages from the target agent local session log.',
    {
      target: z.string().min(1).describe('Target agent tabId or label.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .default(10)
        .describe('Maximum number of recent messages to return.'),
      sessionPath: z
        .string()
        .min(1)
        .optional()
        .describe('Optional explicit session file/directory path override.'),
    },
    async ({ target, limit, sessionPath }) => {
      try {
        const { agent } = await resolveManagedAgent(target);
        if (sessionPath) {
          agent.sessionPath = sessionPath;
        }
        const adapter = adapters[agent.agentKind];

        if (!agent.sessionPath && agent.agentKind !== 'custom') {
          agent.sessionPath = await adapter.findSessionFile({
            cwd: agent.cwd,
            minMtimeMs: agent.openedAtMs,
            excludePaths: registry.claimedSessionPaths(agent.tabId),
            pid: agent.pid,
          });
        }

        if (!agent.sessionPath) {
          return jsonContent({
            tabId: agent.tabId,
            label: agent.label,
            agentKind: agent.agentKind,
            sessionPath: null,
            messages: [],
          });
        }

        const [turnState, messages] = await Promise.all([
          adapter.readTurnState(agent.sessionPath),
          adapter.readMessages(agent.sessionPath, limit),
        ]);

        return jsonContent({
          tabId: agent.tabId,
          label: agent.label,
          agentKind: agent.agentKind,
          sessionPath: agent.sessionPath,
          status: turnState.status,
          messages,
        });
      } catch (error) {
        logger.error('read_history failed', error);
        return formatToolError(error);
      }
    },
  );

  server.tool(
    'send_key',
    'Send a control or navigation key (enter, escape, ctrl-c, ctrl-d, tab, up, down) to a target agent tab.',
    {
      target: z.string().min(1).describe('Target agent tabId or label.'),
      key: z.enum(TERMINAL_KEYS).describe('Key to send to the tab.'),
    },
    async ({ target, key }) => {
      try {
        const { driver, agent } = await resolveManagedAgent(target);
        await driver.sendKey(agent.tabId, key);
        return jsonContent({
          tabId: agent.tabId,
          label: agent.label,
          key,
          sent: true,
        });
      } catch (error) {
        logger.error('send_key failed', error);
        return formatToolError(error);
      }
    },
  );

  server.tool(
    'close_agent',
    'Close a terminal tab opened by Parley. Refuses to close pre-existing external tabs unless allowExternal is explicitly true.',
    {
      target: z.string().min(1).describe('Target agent tabId or label.'),
      allowExternal: z
        .boolean()
        .optional()
        .default(false)
        .describe('Must be true to close a tab that was not opened by Parley.'),
    },
    async ({ target, allowExternal }) => {
      try {
        const { driver, agent } = await resolveManagedAgent(target);
        if (!agent.openedByParley && !allowExternal) {
          throw new Error(
            `Refusing to close external tab "${agent.label}" (${agent.tabId}) that was not opened by Parley. Pass allowExternal: true to override.`,
          );
        }
        await driver.closeTab(agent.tabId);
        registry.remove(agent.tabId);
        return jsonContent({
          tabId: agent.tabId,
          label: agent.label,
          closed: true,
        });
      } catch (error) {
        logger.error('close_agent failed', error);
        return formatToolError(error);
      }
    },
  );

  return server;
}
