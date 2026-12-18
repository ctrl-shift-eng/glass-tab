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
		"Options:",
		"  -h, --help       Show this help",
		"  -v, --version    Show the version",
		"",
		"Commands arrive in later releases of v0.1 development.",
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
