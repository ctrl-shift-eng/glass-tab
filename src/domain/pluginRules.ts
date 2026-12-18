// Page plugin rules: whether a page address is one a plugin runs on, and whether a loaded module's export is a
// sound plugin. Pure: the loader (src/main/pluginLoader.ts) imports the modules, this judges them.

import type { InputSchema, PagePlugin, PluginManifest, UrlPattern } from "../plugin.js";
import { isPluginId } from "./captureItems.js";
import { LOCAL_PLUGIN } from "./localImage.js";
import { EMPTY_SCHEMA, schemaProblems } from "./pagePrompt.js";

/** An action's name: lowercase letters, digits and `_`, starting with a letter. */
export const ACTION_NAME = /^[a-z][a-z0-9_]{0,63}$/;
export const PAGE_CAP_MAX = 8;
export const ACTIONS_MAX = 64;
/** Plugin ids no user plugin may take: GlassTab's own. */
export const RESERVED_PLUGIN_IDS: ReadonlySet<string> = new Set([LOCAL_PLUGIN, "glasstab"]);

// Matching -----------------------------------------------------------------------------------------------------

/** A glob of `*` (any run of characters but `/`) as a whole-string pattern. */
export function globToRegExp(glob: string): RegExp {
	const body = glob
		.split("*")
		.map(function escaped(part) {
			return part.replace(/[.+?^${}()|[\]\\/]/g, "\\$&");
		})
		.join("[^/]*");
	return new RegExp(`^${body}$`);
}

function hostMatches(pattern: string, hostname: string): boolean {
	const host = hostname.toLowerCase();
	const want = pattern.toLowerCase();
	if (want.startsWith("*.")) return host.endsWith(want.slice(1)) && host.length > want.length - 1;
	return host === want;
}

export function matchesPattern(pattern: UrlPattern, url: URL): boolean {
	const schemes = pattern.schemes ?? ["https"];
	const scheme = url.protocol.replace(/:$/, "");
	if (!(schemes as ReadonlyArray<string>).includes(scheme)) return false;
	if (
		!pattern.hosts.some(function host(h) {
			return hostMatches(h, url.hostname);
		})
	)
		return false;
	return !pattern.path || globToRegExp(pattern.path).test(url.pathname);
}

/** Whether `url` is a page a plugin runs on. No patterns: any http or https page. */
export function matchesUrl(
	plugin: { matches?: ReadonlyArray<UrlPattern> | undefined },
	url: string | undefined,
): boolean {
	const parsed = URL.parse(url ?? "");
	if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return false;
	const patterns = plugin.matches ?? [];
	if (patterns.length === 0) return true;
	return patterns.some(function one(p) {
		return matchesPattern(p, parsed);
	});
}

// Shape --------------------------------------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function patternProblems(value: unknown, at: string): Array<string> {
	if (!isObject(value)) return [`${at}: must be an object with hosts`];
	const problems: Array<string> = [];
	const hosts = value.hosts;
	if (
		!Array.isArray(hosts) ||
		hosts.length === 0 ||
		!hosts.every(function host(h) {
			return typeof h === "string" && /^(?:\*\.)?[A-Za-z0-9.-]{1,253}$/.test(h);
		})
	)
		problems.push(`${at}.hosts: a list of hostnames (or *.domain)`);
	if (value.path !== undefined && (typeof value.path !== "string" || !value.path.startsWith("/")))
		problems.push(`${at}.path: a path glob starting with /`);
	if (value.schemes !== undefined) {
		const schemes = value.schemes;
		if (
			!Array.isArray(schemes) ||
			schemes.length === 0 ||
			!schemes.every(function scheme(s) {
				return s === "https" || s === "http";
			})
		)
			problems.push(`${at}.schemes: a list of "https" and "http"`);
	}
	return problems;
}

function actionProblems(name: string, value: unknown): Array<string> {
	const at = `actions.${name}`;
	if (!ACTION_NAME.test(name))
		return [`${at}: an action name is lowercase letters, digits and _, starting with a letter`];
	if (!isObject(value)) return [`${at}: must be an object with title, description and run`];
	const problems: Array<string> = [];
	if (typeof value.title !== "string" || value.title.length === 0)
		problems.push(`${at}.title: required text`);
	if (typeof value.description !== "string") problems.push(`${at}.description: required text`);
	if (typeof value.run !== "function") problems.push(`${at}.run: must be a function`);
	if (value.keepTabOpen !== undefined && typeof value.keepTabOpen !== "boolean")
		problems.push(`${at}.keepTabOpen: true or false`);
	if (value.input !== undefined)
		problems.push(
			...schemaProblems(value.input).map(function inAction(problem) {
				return `${at}: ${problem}`;
			}),
		);
	return problems;
}

export type CheckedPlugin =
	{ ok: true; plugin: PagePlugin } | { ok: false; problems: Array<string> };

/** Whether a module's export is a sound plugin, and every problem with it when not. */
export function checkPlugin(value: unknown): CheckedPlugin {
	if (!isObject(value))
		return {
			ok: false,
			problems: ["the module's default export (or `plugin` export) must be a plugin object"],
		};
	const problems: Array<string> = [];
	if (!isPluginId(value.id))
		problems.push(
			"id: lowercase letters, digits and -, starting with a letter, at most 32 characters",
		);
	else if (RESERVED_PLUGIN_IDS.has(value.id)) problems.push(`id: ${value.id} is GlassTab's own`);
	if (typeof value.name !== "string" || value.name.length === 0 || value.name.length > 100)
		problems.push("name: required text, at most 100 characters");
	for (const key of ["description", "version"])
		if (value[key] !== undefined && typeof value[key] !== "string")
			problems.push(`${key}: must be text`);
	if (value.matches !== undefined) {
		if (!Array.isArray(value.matches)) problems.push("matches: must be a list of patterns");
		else
			value.matches.forEach(function each(pattern, i) {
				problems.push(...patternProblems(pattern, `matches[${i}]`));
			});
	}
	if (value.home !== undefined) {
		const home = typeof value.home === "string" ? URL.parse(value.home) : null;
		if (!home || (home.protocol !== "https:" && home.protocol !== "http:"))
			problems.push("home: an http or https address");
	}
	if (
		value.pageCap !== undefined &&
		!(
			Number.isInteger(value.pageCap) &&
			Number(value.pageCap) >= 1 &&
			Number(value.pageCap) <= PAGE_CAP_MAX
		)
	)
		problems.push(`pageCap: a whole number from 1 to ${PAGE_CAP_MAX}`);
	if (!isObject(value.actions)) problems.push("actions: must be an object of actions");
	else {
		const names = Object.keys(value.actions);
		if (names.length === 0) problems.push("actions: a plugin needs at least one action");
		if (names.length > ACTIONS_MAX) problems.push(`actions: at most ${ACTIONS_MAX}`);
		for (const name of names) problems.push(...actionProblems(name, value.actions[name]));
	}
	return problems.length > 0
		? { ok: false, problems }
		: { ok: true, plugin: value as unknown as PagePlugin };
}

/** A plugin as GlassTab describes it: everything but its handlers. */
export function manifestOf(plugin: PagePlugin, source: string): PluginManifest {
	const actions: Record<
		string,
		{ title: string; description: string; input: InputSchema; keepTabOpen: boolean }
	> = {};
	for (const [name, action] of Object.entries(plugin.actions))
		actions[name] = {
			title: action.title,
			description: action.description,
			input: action.input ?? EMPTY_SCHEMA,
			keepTabOpen: action.keepTabOpen ?? false,
		};
	return {
		id: plugin.id,
		name: plugin.name,
		...(plugin.description !== undefined ? { description: plugin.description } : {}),
		...(plugin.version !== undefined ? { version: plugin.version } : {}),
		matches: plugin.matches ?? [],
		...(plugin.home !== undefined ? { home: plugin.home } : {}),
		pageCap: plugin.pageCap ?? 1,
		actions,
		source,
	};
}
