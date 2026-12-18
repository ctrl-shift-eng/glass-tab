// Where GlassTab keeps everything: `~/.glasstab`, or `GLASSTAB_HOME` (tests use a throwaway folder).
//
//   <home>/token                 the daemon's bearer token (0600)
//   <home>/server.json           the running daemon's pid and port
//   <home>/server.lock           the exclusive startup lock
//   <home>/server-id             the daemon's lasting identity
//   <home>/browser/              GlassTab-managed Chrome for Testing builds (browserInstall.ts)
//   <home>/profiles.json         the extra profiles' registry (profiles.ts)
//   <home>/profiles/<id>/chrome  each profile's Chrome user-data folder, `default` included
//   <home>/tabs.json             the managed tabs (tabsFile.ts)
//   <home>/window.json           the saved window size (window.ts)
//   <home>/logs/tabs/<tabId>/    per-tab console and network logs (tabLogs.ts)
//   <home>/downloads/            downloads, each in a folder of its own
//   <home>/plugins/              user page plugins, loaded at start (pluginLoader.ts)
//   <home>/plugin-state/         what each plugin keeps between runs, per profile (pluginHost.ts)
//   <home>/items/                what plugins save, and kept images (store.ts)
//   <home>/runs/                 page action runs, one JSON file each (pageRuns.ts)

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type Env = Record<string, string | undefined>;

/** The GlassTab data folder: `GLASSTAB_HOME` when set, else `<home>/.glasstab`. */
export function stateDir(env: Env = process.env, home: string = homedir()): string {
	const override = env.GLASSTAB_HOME?.trim();
	return override ? resolve(override) : join(home, ".glasstab");
}

/** Makes the data folder (owner only) and answers it. */
export function ensureStateDir(state: string): string {
	mkdirSync(state, { recursive: true, mode: 0o700 });
	return state;
}

export function tokenFile(state: string): string {
	return join(state, "token");
}

export function browserDir(state: string): string {
	return join(state, "browser");
}

export function logsDir(state: string): string {
	return join(state, "logs", "tabs");
}

export function downloadsDir(state: string): string {
	return join(state, "downloads");
}

export function downloadsLog(state: string): string {
	return join(state, "downloads", "downloads.jsonl");
}

export function tabsFile(state: string): string {
	return join(state, "tabs.json");
}

export function pluginsDir(state: string): string {
	return join(state, "plugins");
}

/** Files staged for uploads (stage_browser_file, inline upload files): cleared when the daemon starts. */
export function stagedDir(state: string): string {
	return join(state, "staged");
}

/** Recordings of what a person does in a tab (pageRecorder.ts). */
export function recordingsDir(state: string): string {
	return join(state, "recordings");
}

/** What page plugins save, and images an agent keeps (store.ts). */
export function itemsDir(state: string): string {
	return join(state, "items");
}

/** Page action runs, one file each (pageRuns.ts). */
export function runsDir(state: string): string {
	return join(state, "runs");
}

/** What each plugin keeps between runs (pluginHost.ts). */
export function pluginStateDir(state: string): string {
	return join(state, "plugin-state");
}
