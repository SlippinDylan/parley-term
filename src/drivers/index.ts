import { DRIVER_KINDS, type DriverKind, type TerminalDriver } from '../types.js';
import type { CommandRunner } from './exec.js';
import { GhosttyDriver } from './ghostty.js';
import { ITerm2Driver } from './iterm2.js';
import { KittyDriver } from './kitty.js';
import { TmuxDriver } from './tmux.js';
import { WezTermDriver } from './wezterm.js';

export interface DriverFactoryOptions {
  preferredDriver?: DriverKind;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exec?: CommandRunner;
}

export function createDriverRegistry(
  options: DriverFactoryOptions = {},
): Record<DriverKind, TerminalDriver> {
  const platform = options.platform ?? process.platform;
  return {
    ghostty: new GhosttyDriver(options.exec, platform),
    iterm2: new ITerm2Driver(options.exec, platform),
    wezterm: new WezTermDriver(options.exec),
    kitty: new KittyDriver(options.exec),
    tmux: new TmuxDriver(options.exec),
  };
}

/**
 * Resolves the active terminal driver using explicit preference first, then
 * host terminal environment markers, and finally availability probing.
 */
export async function resolveDriver(
  options: DriverFactoryOptions = {},
): Promise<TerminalDriver> {
  const env = options.env ?? process.env;
  const registry = createDriverRegistry(options);

  const explicit = options.preferredDriver ?? parseDriverKind(env.PARLEY_DRIVER);
  if (explicit) {
    return registry[explicit];
  }

  const candidateOrder = buildCandidateOrder(env);
  for (const kind of candidateOrder) {
    if (await registry[kind].isAvailable()) {
      return registry[kind];
    }
  }

  throw new Error(
    `No supported terminal driver available (checked: ${candidateOrder.join(', ')}). ` +
      'Run inside Ghostty 1.3+, iTerm2, WezTerm, Kitty, or tmux, or set PARLEY_DRIVER.',
  );
}

export function parseDriverKind(value: string | undefined): DriverKind | undefined {
  if (!value) {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return (DRIVER_KINDS as readonly string[]).includes(normalized)
    ? (normalized as DriverKind)
    : undefined;
}

function buildCandidateOrder(env: NodeJS.ProcessEnv): DriverKind[] {
  const order: DriverKind[] = [];
  const pushUnique = (kind: DriverKind): void => {
    if (!order.includes(kind)) {
      order.push(kind);
    }
  };

  if (env.TMUX) {
    pushUnique('tmux');
  }
  if (env.TERM_PROGRAM === 'ghostty') {
    pushUnique('ghostty');
  }
  if (env.TERM_PROGRAM === 'iTerm.app') {
    pushUnique('iterm2');
  }
  if (env.WEZTERM_PANE || env.TERM_PROGRAM === 'WezTerm') {
    pushUnique('wezterm');
  }
  if (env.KITTY_WINDOW_ID || env.TERM === 'xterm-kitty') {
    pushUnique('kitty');
  }

  for (const fallback of DRIVER_KINDS) {
    pushUnique(fallback);
  }
  return order;
}

export { GhosttyDriver, ITerm2Driver, WezTermDriver, KittyDriver, TmuxDriver };
