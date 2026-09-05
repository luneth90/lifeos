import { VERSION } from './utils/version.js';

export async function run(args: string[]): Promise<void> {
	const cmd = args[0];
	switch (cmd) {
		case 'init':
			return (await import('./commands/init.js')).default(args.slice(1));
		case 'upgrade': {
			await (await import('./commands/upgrade.js')).default(args.slice(1));
			return;
		}
		case 'doctor': {
			await (await import('./commands/doctor.js')).default(args.slice(1));
			return;
		}
		case 'rename': {
			await (await import('./commands/rename.js')).default(args.slice(1));
			return;
		}
		case 'archive': {
			await (await import('./commands/archive.js')).default(args.slice(1));
			return;
		}
		case 'rules': {
			await (await import('./commands/rules.js')).default(args.slice(1));
			return;
		}
		case 'help':
		case '--help':
		case '-h':
			return printHelp();
		case '--version':
		case '-V':
			return printVersion();
		default:
			console.error(`Unknown command: ${cmd}\nRun "lifeos help" for usage.`);
			process.exit(1);
	}
}

function printHelp(): void {
	console.log(`lifeos v${VERSION} — AI-native knowledge OS

Usage:
  lifeos                       Start MCP server (default)
  lifeos init [path] [options] Create a new LifeOS vault
  lifeos upgrade [path] [opts] Upgrade assets, configuration, project identities, and database atomically
  lifeos doctor [path]         Check vault health
  lifeos rename [path]         Rename a vault directory
  lifeos rules <cmd> [path]    List, audit, classify, archive or restore memory
  lifeos archive [path] [opts] Archive done projects/drafts/plans and old diaries

Options (archive):
  --candidates <file>  Candidate manifest JSON file (default: stdin)
  --date <YYYY-MM-DD>  Archive date (default: today)
  --dry-run            Validate and print the plan without moving or writing files
  --skip-notify        Skip memory index notifications (notifications are enabled by default)

Options (init / upgrade):
  --lang, -l <zh|en>   Language preset (default: auto-detect / from config)

Options (upgrade):
  --scope-map, -m <file>  Use a V4 scope map file (default: generate one from the legacy database)
  --accept-scope-map      Accept all existing valid suggestions after review (placeholder scopes are rejected)
  --restore <journal>     Restore explicitly from an external cutover journal

V1–V3 upgrades add missing project IDs and discover high-confidence repository bindings from explicit source paths in legacy memory.

Options (global):
  --help, -h           Show this help
  --version, -V        Show version`);
}

function printVersion(): void {
	console.log(`lifeos v${VERSION}`);
}
