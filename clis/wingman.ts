#!/usr/bin/env bun
import { runSessionQueueCli } from "./session-queue";

import { runFlightDeckPgCli } from '../src/flightdeck-pg/cli';
import { runForgejoCli } from '../src/forgejo/cli';
import { runDispatchCli } from './dispatch';
import { runTopicsCli } from '../src/topics/cli';

function usage(): never {
  console.log(`Ambulando CLI (wingman compatible)

Usage:
  ambulando flightdeck <command> [options]
  ambulando forgejo issues <list|read|create|comment> [options]
  ambulando topics <find|show|source|status|init|clear> [options]
  ambulando dispatch [create|status|list|inbox|acknowledge|close|retry] [options]
  ambulando session queue list [--session <id>]
  ambulando session queue reconcile <item-id> --revision <revision> --claim-token <token> --resolution accepted|retry --reason <text>
  ambulando session queue consume <item-id> --revision <revision> --reason <incorporation>
  ambulando session queue acknowledge <item-id> --revision <revision> --reason <text>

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
  if (command === 'topics') {
    process.exit(await runTopicsCli(rest, { stdout: (text) => console.log(text), stderr: (text) => console.error(text) }));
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
