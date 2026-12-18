// Finds and loads user page plugins at start: plain ES modules in `<home>/plugins/` and in each `--plugins-dir`.
//
// In each folder, sorted by name:
//   <name>.mjs or <name>.js            a plugin in one file
//   <name>/index.mjs or index.js       a plugin in a folder of its own (index.mjs first)
// Hidden entries and `node_modules` are skipped. A module's default export, else its `plugin` export, is the
// plugin. Folders are read in order: `<home>/plugins/` first, then each `--plugins-dir` as given. The first plugin
// with an id wins; a later one with the same id is not loaded, and a diagnostic names both.
//
// One plugin's failure never stops the others or the daemon: a module that throws on import, takes too long to
// load, or exports no sound plugin is left out, and a diagnostic says why. GlassTab ships no plugins of its own.

import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkPlugin, manifestOf } from "../domain/pluginRules.js";
import type { PagePlugin, PluginManifest } from "../plugin.js";
import { pluginsDir } from "./state.js";

/** A plugin that loaded, with its manifest. */
export interface LoadedPlugin {
	plugin: PagePlugin;
	manifest: PluginManifest;
}

/** Why a plugin module was left out, or something to know about one. */
export interface PluginDiagnostic {
	level: "error" | "warning";
	/** The module or folder it is about. */
	source: string;
	/** The plugin's id, when it was read. */
	pluginId?: string;
	message: string;
}

export interface LoadResult {
	plugins: Array<LoadedPlugin>;
	diagnostics: Array<PluginDiagnostic>;
	/** The folders read, in order. */
	dirs: Array<string>;
}

export interface LoadOptions {
	/** The data folder: `<home>/plugins/` is read first. */
	home: string;
	/** More folders (`--plugins-dir`), read after it, in order. */
	pluginsDirs?: ReadonlyArray<string>;
	/** How long one module may take to load. Default 10 s. */
	importTimeoutMs?: number;
	/** Imports a module. Default: dynamic `import()`. Tests stand in for it. */
	importModule?: (url: string) => Promise<unknown>;
}

const IMPORT_MS = 10_000;
const ENTRY_FILES = ["index.mjs", "index.js"];
const PLUGIN_FILE = /\.(?:mjs|js)$/;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** The plugin modules in one folder, in name order, and what was found there that is not one. */
export function discoverPlugins(dir: string): {
	modules: Array<string>;
	diagnostics: Array<PluginDiagnostic>;
} {
	const modules: Array<string> = [];
	const diagnostics: Array<PluginDiagnostic> = [];
	let names: Array<string>;
	try {
		names = readdirSync(dir).sort();
	} catch (error) {
		diagnostics.push({
			level: "error",
			source: dir,
			message: `the plugins folder cannot be read: ${errorText(error)}`,
		});
		return { modules, diagnostics };
	}
	for (const name of names) {
		if (name.startsWith(".") || name === "node_modules") continue;
		const path = join(dir, name);
		if (isDir(path)) {
			const entry = ENTRY_FILES.map((file) => join(path, file)).find(isFile);
			if (entry) modules.push(entry);
			else
				diagnostics.push({
					level: "warning",
					source: path,
					message: "a folder with no index.mjs or index.js: not a plugin",
				});
		} else if (PLUGIN_FILE.test(name) && isFile(path)) modules.push(path);
	}
	return { modules, diagnostics };
}

function importModule(url: string): Promise<unknown> {
	return import(url);
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>(function wait(_, fail) {
		timer = setTimeout(function expire() {
			fail(new Error(`${what} did not finish loading within ${ms / 1000}s`));
		}, ms);
	});
	return Promise.race([work, late]).finally(function stop() {
		clearTimeout(timer);
	});
}

/** The plugin a module exports: its default export, else its `plugin` export. */
export function exportedPlugin(mod: unknown): unknown {
	if (typeof mod !== "object" || mod === null) return undefined;
	const m = mod as Record<string, unknown>;
	return m.default ?? m.plugin;
}

/** The plugin folders, in the order they are read: `<home>/plugins/` first, then each extra one, once. */
export function pluginFolders(home: string, extra: ReadonlyArray<string> = []): Array<string> {
	const dirs: Array<string> = [];
	for (const dir of [pluginsDir(home), ...extra]) {
		const full = resolve(dir);
		if (!dirs.includes(full)) dirs.push(full);
	}
	return dirs;
}

/** Loads every plugin in the plugin folders. Never throws: each failure is a diagnostic. */
export async function loadPlugins(options: LoadOptions): Promise<LoadResult> {
	const dirs = pluginFolders(options.home, options.pluginsDirs);
	const plugins: Array<LoadedPlugin> = [];
	const diagnostics: Array<PluginDiagnostic> = [];
	const load = options.importModule ?? importModule;
	const timeout = options.importTimeoutMs ?? IMPORT_MS;
	const home = pluginsDir(options.home);
	for (const dir of dirs) {
		if (!existsSync(dir)) {
			// `<home>/plugins/` missing is the usual case: no plugins installed. A named folder missing is a mistake.
			if (dir !== resolve(home))
				diagnostics.push({
					level: "error",
					source: dir,
					message: "the plugins folder does not exist",
				});
			continue;
		}
		if (!isDir(dir)) {
			diagnostics.push({ level: "error", source: dir, message: "not a folder" });
			continue;
		}
		const found = discoverPlugins(dir);
		diagnostics.push(...found.diagnostics);
		for (const source of found.modules) {
			let mod: unknown;
			try {
				mod = await withTimeout(load(pathToFileURL(source).href), timeout, source);
			} catch (error) {
				diagnostics.push({
					level: "error",
					source,
					message: `the module failed to load: ${errorText(error)}`,
				});
				continue;
			}
			const checked = checkPlugin(exportedPlugin(mod));
			if (!checked.ok) {
				const id = exportedPlugin(mod) as { id?: unknown } | undefined;
				diagnostics.push({
					level: "error",
					source,
					...(typeof id?.id === "string" ? { pluginId: id.id } : {}),
					message: `not a sound plugin: ${checked.problems.join("; ")}`,
				});
				continue;
			}
			const plugin = checked.plugin;
			const first = plugins.find((p) => p.plugin.id === plugin.id);
			if (first) {
				diagnostics.push({
					level: "error",
					source,
					pluginId: plugin.id,
					message: `a plugin with id ${plugin.id} is already loaded from ${first.manifest.source}; this one is not loaded`,
				});
				continue;
			}
			plugins.push({ plugin, manifest: manifestOf(plugin, source) });
		}
	}
	return { plugins, diagnostics, dirs };
}
