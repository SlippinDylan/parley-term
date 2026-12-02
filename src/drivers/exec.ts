import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileNode = promisify(execFile);

export interface ExecOptions {
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  stdin?: string;
  cwd?: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  file: string,
  args: string[],
  options?: ExecOptions,
) => Promise<ExecResult>;

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;

/**
 * Executes a binary directly without spawning a shell so untrusted text never
 * undergoes shell interpolation.
 */
export const runCommand: CommandRunner = async (file, args, options = {}) => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const mergedEnv = options.env
    ? { ...process.env, ...options.env }
    : process.env;

  if (options.stdin !== undefined) {
    return runWithStdin(file, args, options.stdin, timeoutMs, mergedEnv, options.cwd);
  }

  const { stdout, stderr } = await execFileNode(file, args, {
    timeout: timeoutMs,
    maxBuffer: MAX_BUFFER_BYTES,
    env: mergedEnv,
    cwd: options.cwd,
  });

  return {
    stdout: String(stdout ?? ''),
    stderr: String(stderr ?? ''),
  };
};

function runWithStdin(
  file: string,
  args: string[],
  stdinText: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env,
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGTERM');
        reject(new Error(`${file} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
        reject(new Error(`${file} failed (${code}): ${detail}`));
      }
    });

    child.stdin.on('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });

    child.stdin.end(stdinText, 'utf8');
  });
}

export function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9_./:=+-]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function buildShellCommandLine(command: string, args: string[] = []): string {
  return [command, ...args].map(shellQuote).join(' ');
}
