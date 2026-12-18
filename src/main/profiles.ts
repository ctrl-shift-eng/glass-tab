// Browser profiles: `default`, built in, plus named extra profiles listed in `<home>/profiles.json`. Each profile
// has its own folder `<home>/profiles/<id>/` with Chrome's user data in `chrome/`, and runs its own Chrome
// (profileChromes.ts), so their cookies never mix. `default` is never in the registry and is never removed.
//
// The registry is written atomically (a temporary file renamed over it), readable by its owner only.

import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { BrowserError } from "../domain/browser.js";
import { browserPids, profileVersion } from "./chrome.js";

/** The built-in profile. */
export const DEFAULT_PROFILE = "default";

/** What a profile id is: 1 to 32 of a-z, 0-9 and -, starting with a letter or digit. */
export const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const LABEL_MAX = 64;

export interface ProfileRecord {
	id: string;
	label?: string;
	createdAt: string;
}

/** A profile as listed: the built-in one has no record of its own. */
export interface ProfileInfo {
	id: string;
	label?: string;
	createdAt?: string;
	builtIn: boolean;
}

/** Why `id` cannot name a profile, or null when it can. `default` is a valid id; `createProfile` refuses it. Pure. */
export function profileIdProblem(id: unknown): string | null {
	return typeof id === "string" && PROFILE_ID.test(id)
		? null
		: `"${String(id)}" is not a profile id: 1 to 32 of a-z, 0-9 and -, starting with a letter or digit`;
}

/** A label as kept: trimmed, one line, at most 64 characters; empty is none. Pure. */
export function cleanLabel(label: string | undefined): string | undefined {
	const clean = (label ?? "").replace(/\s+/g, " ").trim().slice(0, LABEL_MAX);
	return clean || undefined;
}

export function profilesFile(state: string): string {
	return join(state, "profiles.json");
}

/** A profile's own folder: `<home>/profiles/<id>`. */
export function profileHome(state: string, id: string): string {
	return join(state, "profiles", id);
}

/** Chrome's user-data folder for a profile: `<home>/profiles/<id>/chrome`. */
export function profileDir(state: string, id: string = DEFAULT_PROFILE): string {
	return join(profileHome(state, id), "chrome");
}

/** The registry from the file's text, keeping only well-formed extra profiles, each id once. Pure. */
export function parseProfiles(text: string): Array<ProfileRecord> {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return [];
	}
	const list =
		typeof raw === "object" && raw !== null ? (raw as { profiles?: unknown }).profiles : undefined;
	if (!Array.isArray(list)) return [];
	const seen = new Set<string>();
	const out: Array<ProfileRecord> = [];
	for (const entry of list as Array<unknown>) {
		if (typeof entry !== "object" || entry === null) continue;
		const { id, label, createdAt } = entry as {
			id?: unknown;
			label?: unknown;
			createdAt?: unknown;
		};
		if (typeof id !== "string" || profileIdProblem(id) || id === DEFAULT_PROFILE || seen.has(id))
			continue;
		seen.add(id);
		const clean = typeof label === "string" ? cleanLabel(label) : undefined;
		out.push({
			id,
			...(clean ? { label: clean } : {}),
			createdAt: typeof createdAt === "string" ? createdAt : "",
		});
	}
	return out;
}

/** The extra profiles, from the file. A missing or broken file is none. */
export function readProfiles(state: string): Array<ProfileRecord> {
	try {
		return parseProfiles(readFileSync(profilesFile(state), "utf8"));
	} catch {
		return [];
	}
}

/** Writes the registry through a temporary file, so a crash leaves the old one or the new one. */
export function writeProfiles(state: string, profiles: ReadonlyArray<ProfileRecord>): void {
	mkdirSync(state, { recursive: true, mode: 0o700 });
	const file = profilesFile(state);
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify({ profiles }, null, 1)}\n`, { mode: 0o600 });
	renameSync(temp, file);
}

/** Every profile: `default` first, then the registry's in order. */
export function listProfiles(state: string): Array<ProfileInfo> {
	return [
		{ id: DEFAULT_PROFILE, builtIn: true },
		...readProfiles(state).map(function info(p): ProfileInfo {
			return { ...p, builtIn: false };
		}),
	];
}

/** Whether `id` names a profile: `default`, or one in the registry. */
export function hasProfile(state: string, id: string): boolean {
	return (
		id === DEFAULT_PROFILE ||
		readProfiles(state).some(function named(p) {
			return p.id === id;
		})
	);
}

/**
 * Adds an extra profile to the registry. Throws `bad-profile` on a bad id and `profile-exists` on a taken one or
 * `default`. Its folder is made on first start.
 */
export function createProfile(
	state: string,
	options: { id: string; label?: string; now?: () => Date },
): ProfileRecord {
	const problem = profileIdProblem(options.id);
	if (problem) throw new BrowserError("bad-profile", problem);
	if (options.id === DEFAULT_PROFILE)
		throw new BrowserError("profile-exists", `"${DEFAULT_PROFILE}" is the built-in profile`);
	const profiles = readProfiles(state);
	if (
		profiles.some(function taken(p) {
			return p.id === options.id;
		})
	)
		throw new BrowserError("profile-exists", `a profile "${options.id}" already exists`);
	const label = cleanLabel(options.label);
	const record: ProfileRecord = {
		id: options.id,
		...(label ? { label } : {}),
		createdAt: (options.now ?? (() => new Date()))().toISOString(),
	};
	writeProfiles(state, [...profiles, record]);
	return record;
}

/** Takes an extra profile out of the registry; its folder stays. False when it was not there. Refuses `default`. */
export function removeProfile(state: string, id: string): boolean {
	if (id === DEFAULT_PROFILE)
		throw new BrowserError(
			"invalid",
			`"${DEFAULT_PROFILE}" is the built-in profile and is never removed`,
		);
	const profiles = readProfiles(state);
	const rest = profiles.filter(function other(p) {
		return p.id !== id;
	});
	if (rest.length === profiles.length) return false;
	writeProfiles(state, rest);
	return true;
}

/**
 * A folder's real path, links followed. A folder not there (yet) is its nearest existing parent's real path with
 * the rest added.
 */
export function realPath(path: string): string {
	const full = resolve(path);
	try {
		return realpathSync(full);
	} catch {
		const parent = dirname(full);
		return parent === full ? full : join(realPath(parent), basename(full));
	}
}

/**
 * Deletes an extra profile's folder, `<home>/profiles/<id>/`, and nothing else: never `default`'s, never a folder
 * that is not directly under `<home>/profiles`, never one a Chrome runs on. False when there was no folder.
 */
export function deleteProfileFolder(
	state: string,
	id: string,
	running: (dir: string) => boolean = function anyPids(dir) {
		return browserPids(dir).length > 0;
	},
): boolean {
	if (id === DEFAULT_PROFILE)
		throw new BrowserError(
			"invalid",
			`"${DEFAULT_PROFILE}" is the built-in profile; its folder is never deleted`,
		);
	const problem = profileIdProblem(id);
	if (problem) throw new BrowserError("bad-profile", problem);
	const home = profileHome(state, id);
	const parent = realPath(join(state, "profiles"));
	if (realPath(home) !== join(parent, id))
		throw new BrowserError(
			"invalid",
			`${home} is not a profile folder under ${parent}; not deleting it`,
		);
	if (running(profileDir(state, id)))
		throw new BrowserError("busy", `a Chrome runs on profile ${id}; stop it first`);
	if (!existsSync(home)) return false;
	rmSync(home, { recursive: true, force: true });
	return true;
}

/** The `Last Version` of every profile that has been opened: what `upgradeBrowser` may move forward. */
export function profileVersions(state: string): Array<string> {
	const out = new Set<string>();
	for (const { id } of listProfiles(state)) {
		const version = profileVersion(profileDir(state, id));
		if (version) out.add(version);
	}
	return [...out];
}
