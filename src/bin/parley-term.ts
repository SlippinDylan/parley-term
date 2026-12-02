#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseDriverKind } from '../drivers/index.js';
import { createParleyServer } from '../server.js';
import { DRIVER_KINDS, type DriverKind } from '../types.js';
import { logger } from '../utils/logger.js';

function readPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = resolve(here, '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function parseCliArgs(argv: string[]): {
  help: boolean;
  version: boolean;
  driver?: DriverKind;
} {
  let help = false;
  let version = false;
  let driver: DriverKind | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--version' || arg === '-v') {
      version = true;
    } else if (arg === '--driver' && argv[i + 1]) {
      const parsed = parseDriverKind(argv[i + 1]);
      if (!parsed) {
        throw new Error(
          `Unsupported driver "${argv[i + 1]}". Expected one of: ${DRIVER_KINDS.join(', ')}.`,
        );
      }
      driver = parsed;
      i += 1;
    } else if (arg?.startsWith('--driver=')) {
      const val = arg.slice('--driver='.length);
      const parsed = parseDriverKind(val);
      if (!parsed) {
        throw new Error(
          `Unsupported driver "${val}". Expected one of: ${DRIVER_KINDS.join(', ')}.`,
        );
      }
      driver = parsed;
    }
  }

  return { help, version, driver };
}

function printHelp(version: string): void {
  process.stdout.write(
    `parley-term v${version}\n` +
      'Peer-to-peer MCP server for orchestrating interactive coding CLI agents across native terminal tabs.\n\n' +
      'Usage:\n' +
      '  parley-term [--driver <name>] [--version] [--help]\n\n' +
      'Options:\n' +
      `  --driver <name>  Override terminal driver (${DRIVER_KINDS.join(', ')})\n` +
      '  -v, --version    Print version and exit\n' +
      '  -h, --help       Print this help message and exit\n\n' +
      'Environment:\n' +
      '  PARLEY_DRIVER    Default terminal driver override\n' +
      '  PARLEY_DEBUG=1   Emit diagnostic logs to stderr\n',
  );
}

async function main(): Promise<void> {
  const version = readPackageVersion();
  const parsed = parseCliArgs(process.argv.slice(2));

  if (parsed.help) {
    printHelp(version);
    return;
  }

  if (parsed.version) {
    process.stdout.write(`${version}\n`);
    return;
  }

  const server = createParleyServer({
    version,
    driverOptions: { preferredDriver: parsed.driver },
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.debug(`parley-term v${version} connected over stdio`);

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error) => {
  logger.error('Fatal startup error', error);
  process.exit(1);
});
