#!/usr/bin/env node
// The `glasstab` CLI. `--glasstab-daemon` runs the daemon itself (daemon.ts); a known command runs it
// (main/commands.ts); anything else is help, the version, or an unknown command (index.ts).
import { runCli } from "./index.js";
import { isCommand, runCommand, runDaemonMain } from "./main/commands.js";
import { DAEMON_FLAG } from "./main/serverFile.js";

const io = {
	stdout(text: string): void {
		process.stdout.write(text);
	},
	stderr(text: string): void {
		process.stderr.write(text);
	},
	env: process.env,
};

/** Ends the process once what was written has gone out: a pipe on macOS is written asynchronously. */
function finish(code: number): void {
	process.exitCode = code;
	process.stdout.write("", function flushed() {
		process.stderr.write("", function done() {
			process.exit(code);
		});
	});
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const [first, ...rest] = args;
	if (first === DAEMON_FLAG) {
		finish(await runDaemonMain(rest, io));
		return;
	}
	if (isCommand(first)) {
		// The bridge and the daemon hold handles open; a finished command ends the process.
		finish(await runCommand(first, rest, io));
		return;
	}
	const result = runCli(args);
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	process.exitCode = result.code;
}

void main();
