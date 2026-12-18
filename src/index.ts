/** GlassTab package metadata and shared helpers. */

export const NAME = "GlassTab";
export const VERSION = "0.1.0";
export const FOOTER =
	"A Ctrl Shift Engineering product · https://ctrlshift.engineering · Build Curious Things.";

/** The one-line version banner printed by `glasstab --version`. */
export function versionLine(): string {
	return `${NAME} v${VERSION}`;
}

/** The help text printed by `glasstab --help`. */
export function helpText(): string {
	return [
		versionLine(),
		"",
		"A local-first browser MCP server. Share one Chrome for Testing window",
		"between a person and an agent.",
		"",
		"Usage: glasstab <command> [options]",
		"",
		"Commands:",
		"  start [options]        Start the daemon and its Chrome (detached; --foreground stays)",
		"  stop [--close-browser] Stop the daemon; Chrome keeps running unless --close-browser",
		"  restart [options]      Stop and start the daemon again: reloads plugins, keeps Chrome",
		"  status [--json] [--open]  Show the daemon, its Chrome, profiles and plugins",
		"  install-browser [--force] Install Chrome for Testing into the GlassTab home",
		"  upgrade-browser        Move to the newest Chrome for Testing build",
		"  mcp [options]          Stdio MCP server for agents; starts the daemon when needed",
		"  upload <file>... [--tab <id> --selector <css>]  Stage local files for a page's file input",
		"  setup-claude [--dry-run]  Register the gtab MCP server and skills with Claude Code",
		"",
		"Daemon options (start, restart, mcp):",
		"  --home <dir>           Data folder (GLASSTAB_HOME; default ~/.glasstab)",
		"  --port <n>             Port on 127.0.0.1 (GLASSTAB_PORT; default 4317; 0: any free one)",
		"  --chrome <path>        Chrome to run (GLASSTAB_CHROME)",
		"  --plugins-dir <dir>    Also load plugins from this folder (repeatable)",
		"  --allow-cookies        Let tools read and change cookies (GLASSTAB_ALLOW_COOKIES=1)",
		"  --allow-local-uploads  Let uploads take any local file path (GLASSTAB_ALLOW_LOCAL_UPLOADS=1)",
		"  --upload-dir <dir>     Let uploads take files inside this folder (repeatable)",
		"  --headless             Run Chrome with no window (GLASSTAB_HEADLESS=1)",
		"",
		"Options:",
		"  -h, --help       Show this help",
		"  -v, --version    Show the version",
		"",
		FOOTER,
	].join("\n");
}

export interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs the CLI on parsed arguments without touching the process. */
export function runCli(args: Array<string>): CliResult {
	const [first] = args;
	if (first === undefined || first === "-h" || first === "--help" || first === "help") {
		return { code: 0, stdout: `${helpText()}\n`, stderr: "" };
	}
	if (first === "-v" || first === "--version" || first === "version") {
		return { code: 0, stdout: `${versionLine()}\n`, stderr: "" };
	}
	return {
		code: 2,
		stdout: "",
		stderr: `glasstab: unknown command "${first}". Run "glasstab --help".\n`,
	};
}
