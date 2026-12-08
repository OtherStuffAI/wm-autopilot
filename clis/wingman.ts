#!/usr/bin/env bun
import { runSessionQueueCli } from "./session-queue";

import { runFlightDeckPgCli } from '../src/flightdeck-pg/cli';
import { runForgejoCli } from '../src/forgejo/cli';
import { runDispatchCli } from './dispatch';

function usage(): never {
  console.log(`Ambulando CLI (wingman compatible)

Usage:
  bun clis/wingman.ts flightdeck <command> [options]
  bun clis/wingman.ts forgejo issues <list|read|create|comment> [options]
  bun clis/wingman.ts dispatch [create|status|list|inbox|acknowledge|close|retry] [options]
  bun clis/wingman.ts session queue list [--session <id>]
  bun clis/wingman.ts session queue reconcile <item-id> --revision <revision> --claim-token <token> --resolution accepted|retry --reason <text>
  bun clis/wingman.ts session queue consume <item-id> --revision <revision> --reason <incorporation>
  bun clis/wingman.ts session queue acknowledge <item-id> --revision <revision> --reason <text>

The retired board/sync command path has been removed from production CLI handling.
Use the PG-native Flight Deck command group instead.`);
  process.exit(0);
}

async function main() {
  if (process.execArgv.includes('--check')) {
    return;
  }
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === 'help') usage();
  if (command === 'session' && rest[0] === 'queue') {
    process.exit(await runSessionQueueCli(rest.slice(1)));
  }
  if (command === 'dispatch') {
    process.exit(await runDispatchCli(rest));
  }
  if (command === 'forgejo') {
    const result = await runForgejoCli(rest, {
      stdout: (text) => console.log(text),
      stderr: (text) => console.error(text),
    });
    process.exit(result.exitCode);
  }
  if (command !== 'flightdeck') throw new Error(`Unknown command: ${command}. Use ambulando --help.`);
  const result = await runFlightDeckPgCli(rest, {
    stdout: (text) => console.log(text),
    stderr: (text) => console.error(text),
  });
  process.exit(result.exitCode);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
