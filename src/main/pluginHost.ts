// The page plugins the daemon loaded (pluginLoader.ts), and how their actions run on a tab: the action's input
// checked again, a `PluginActionContext` of its own for the run (the tab driven with real input, read in an
// isolated world, items saved to the store), and its result kept to plain JSON. Runs (pageRuns.ts) call
// `runAction`; tools list `listActions` and `getDiagnostics`.
//
// The host reaches the browser through a `PluginTabPort`; `browserTabPort` makes the real one from the tab
// registry (tabs.ts) and the page controls (pageControl.ts). Tests stand in for it.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Downloaded, PageActor as EnginePageActor } from "../domain/locator.js";
import { checkInput, describeInput } from "../domain/pagePrompt.js";
import { RUN_LIMITS } from "../domain/pageRuns.js";
import { matchesUrl } from "../domain/pluginRules.js";
import type {
	CapturedItemInput,
	InputSchema,
	PageActor,
	PluginActionContext,
	PluginManifest,
	PluginRunResult,
	PluginState,
	SavedItem,
	UrlPattern,
} from "../plugin.js";
import { CdpActor } from "./pageActor.js";
import type { PageControls } from "./pageControl.js";
import { type LoadedPlugin, loadPlugins, type PluginDiagnostic } from "./pluginLoader.js";
import { DEFAULT_PROFILE } from "./profiles.js";
import { itemsDir, pluginStateDir } from "./state.js";
import { ItemStore } from "./store.js";
import type { Tabs } from "./tabs.js";

/** What the host needs of a tab. */
export interface PluginTabPort {
	/** The tab's address, title and profile now. Throws when there is no such tab. */
	info(tabId: string): { url: string; title: string; profile: string };
	/** The tab driven with real input, held to `signal`: once it is aborted, no press is begun. */
	actor(tabId: string, signal: AbortSignal): PageActor;
	/** An expression run in the plugins' isolated world of the tab's page, its value as JSON. */
	evaluate(tabId: string, expression: string): Promise<unknown>;
	/** The tab's accessibility outline. */
	snapshot(tabId: string): Promise<string>;
	/** Work done on the tab for an agent: a recording tags what happens meanwhile as the agent's. */
	asAgent<T>(tabId: string, work: () => Promise<T>): Promise<T>;
}

/** Where plugins save items. */
export interface ItemSaver {
	saveItem(plugin: string, item: CapturedItemInput, profile?: string): Promise<SavedItem>;
}

export interface PluginHostOptions {
	plugins: ReadonlyArray<LoadedPlugin>;
	diagnostics?: ReadonlyArray<PluginDiagnostic>;
	tabs: PluginTabPort;
	items: ItemSaver;
	/** `<home>/plugin-state`: each plugin's state, per profile. */
	stateDir: string;
	/** A step of run `runId` began. */
	progress?: (runId: string, step: number, label: string) => void;
	log?: (line: string) => void;
}

/** One action, as a tool lists it. */
export interface ActionInfo {
	plugin: string;
	pluginName: string;
	action: string;
	title: string;
	description: string;
	input: InputSchema;
	/** One line per input field. */
	inputHelp: Array<string>;
	keepTabOpen: boolean;
	matches: ReadonlyArray<UrlPattern>;
	home?: string;
}

export interface ActionRequest {
	tabId: string;
	plugin: string;
	action: string;
	input: unknown;
	runId: string;
	/** Aborted when the run gives up on the action. */
	signal?: AbortSignal;
}

/** What an action came to: its result, and every item it saved (those it named and those it saved). */
export interface ActionOutcome {
	result: PluginRunResult;
	items: Array<string>;
}

/** A refused action request: no such plugin or action, the wrong page, bad input. */
export class PluginActionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PluginActionError";
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The result an action returned, as plain JSON within the limit. Throws why not. */
export function cleanResult(value: unknown): PluginRunResult {
	if (value === undefined || value === null) return {};
	if (typeof value !== "object" || Array.isArray(value))
		throw new PluginActionError("the action must return an object (or nothing)");
	let text: string;
	try {
		text = JSON.stringify(value);
	} catch (error) {
		throw new PluginActionError(`the action's result is not JSON: ${errorText(error)}`);
	}
	if (text.length > RUN_LIMITS.result)
		throw new PluginActionError(
			`the action's result is over ${RUN_LIMITS.result} characters as JSON`,
		);
	return JSON.parse(text) as PluginRunResult;
}

/** A plugin's state file in a profile: `<dir>/<profile>/<plugin>.json`. */
export function pluginStateFile(dir: string, plugin: string, profile = DEFAULT_PROFILE): string {
	return join(dir, profile, `${plugin}.json`);
}

/** Each plugin's state per profile: read once, kept in memory, written whole. */
export function pluginStates(
	dir: string,
	log: (line: string) => void,
): (plugin: string, profile: string) => PluginState {
	const states = new Map<string, PluginState>();
	return function stateOf(plugin: string, profile: string): PluginState {
		const file = pluginStateFile(dir, plugin, profile);
		const known = states.get(file);
		if (known) return known;
		let value: unknown;
		let read = false;
		const state: PluginState = {
			load() {
				if (!read) {
					read = true;
					try {
						value = JSON.parse(readFileSync(file, "utf8"));
					} catch {
						value = undefined;
					}
				}
				return value;
			},
			save(next) {
				read = true;
				value = next;
				try {
					mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
					writeFileSync(file, JSON.stringify(next), { mode: 0o600 });
				} catch (error) {
					log(`${plugin} plugin: its state was not kept: ${errorText(error)}`);
				}
			},
		};
		states.set(file, state);
		return state;
	};
}

export interface LoadHostOptions
	extends Omit<PluginHostOptions, "plugins" | "diagnostics" | "stateDir"> {
	home: string;
	pluginsDirs?: ReadonlyArray<string>;
	importTimeoutMs?: number;
}

export class PluginHost {
	private readonly byId = new Map<string, LoadedPlugin>();
	private readonly diagnostics: Array<PluginDiagnostic>;
	private readonly log: (line: string) => void;
	private readonly state: (plugin: string, profile: string) => PluginState;

	constructor(private readonly options: PluginHostOptions) {
		this.log = options.log ?? console.error;
		for (const loaded of options.plugins)
			if (!this.byId.has(loaded.plugin.id)) this.byId.set(loaded.plugin.id, loaded);
		this.diagnostics = [...(options.diagnostics ?? [])];
		this.state = pluginStates(options.stateDir, this.log);
	}

	/** Loads the plugins in `<home>/plugins/` and each `pluginsDirs`, and hosts them. Never throws for a plugin. */
	static async load(options: LoadHostOptions): Promise<PluginHost> {
		const loaded = await loadPlugins({
			home: options.home,
			...(options.pluginsDirs ? { pluginsDirs: options.pluginsDirs } : {}),
			...(options.importTimeoutMs !== undefined
				? { importTimeoutMs: options.importTimeoutMs }
				: {}),
		});
		const log = options.log ?? console.error;
		for (const d of loaded.diagnostics)
			if (d.level === "error") log(`plugins: ${d.source}: ${d.message}`);
		if (loaded.plugins.length > 0)
			log(`plugins: loaded ${loaded.plugins.map((p) => p.plugin.id).join(", ")}`);
		return new PluginHost({
			...options,
			plugins: loaded.plugins,
			diagnostics: loaded.diagnostics,
			stateDir: pluginStateDir(options.home),
		});
	}

	/** Every loaded plugin's manifest, in load order. */
	listPlugins(): Array<PluginManifest> {
		return [...this.byId.values()].map((p) => p.manifest);
	}

	getPlugin(id: string): LoadedPlugin | undefined {
		return this.byId.get(id);
	}

	/** Why plugins were left out, and warnings, in the order they were found. */
	getDiagnostics(): Array<PluginDiagnostic> {
		return this.diagnostics.map((d) => ({ ...d }));
	}

	/** Every action, or only those whose plugin runs on `url`. */
	listActions(url?: string): Array<ActionInfo> {
		const out: Array<ActionInfo> = [];
		for (const { manifest } of this.byId.values()) {
			if (url !== undefined && !matchesUrl(manifest, url)) continue;
			for (const [action, spec] of Object.entries(manifest.actions))
				out.push({
					plugin: manifest.id,
					pluginName: manifest.name,
					action,
					title: spec.title,
					description: spec.description,
					input: spec.input,
					inputHelp: describeInput(spec.input),
					keepTabOpen: spec.keepTabOpen,
					matches: manifest.matches,
					...(manifest.home !== undefined ? { home: manifest.home } : {}),
				});
		}
		return out;
	}

	/** Whether `url` is a page the plugin runs on. */
	matches(pluginId: string, url: string): boolean {
		const loaded = this.byId.get(pluginId);
		return loaded !== undefined && matchesUrl(loaded.manifest, url);
	}

	/** The plugin's action and its checked input, or why not. */
	checkRequest(
		pluginId: string,
		action: string,
		input: unknown,
	): { ok: true; input: Record<string, unknown> } | { ok: false; error: string } {
		const loaded = this.byId.get(pluginId);
		if (!loaded) return { ok: false, error: `no page plugin ${pluginId} is loaded` };
		const spec = Object.hasOwn(loaded.manifest.actions, action)
			? loaded.manifest.actions[action]
			: undefined;
		if (!spec) return { ok: false, error: `${pluginId} has no action ${action}` };
		const checked = checkInput(spec.input, input);
		return checked.ok
			? { ok: true, input: checked.value }
			: { ok: false, error: `input: ${checked.error}` };
	}

	/**
	 * Runs a plugin's action on a tab, as run `runId`. Throws `PluginActionError` for a refused request, or the
	 * action's own error.
	 */
	async runAction(request: ActionRequest): Promise<ActionOutcome> {
		const checked = this.checkRequest(request.plugin, request.action, request.input);
		if (!checked.ok) throw new PluginActionError(checked.error);
		const loaded = this.byId.get(request.plugin) as LoadedPlugin;
		const action = loaded.plugin.actions[request.action];
		if (!action) throw new PluginActionError(`${request.plugin} has no action ${request.action}`);
		const tab = this.options.tabs.info(request.tabId);
		if (!matchesUrl(loaded.manifest, tab.url))
			throw new PluginActionError(
				`tab ${request.tabId} is not on a page ${loaded.manifest.name} runs on (${tab.url || "no address"})`,
			);
		const signal = request.signal ?? new AbortController().signal;
		const saved: Array<string> = [];
		const context = this.contextFor(request, tab.profile, signal, saved);
		const value = await this.options.tabs.asAgent(request.tabId, function run() {
			return action.run(context, checked.input);
		});
		const result = cleanResult(value);
		const named = Array.isArray(result.items)
			? result.items.filter((x): x is string => typeof x === "string")
			: [];
		const items = [...new Set([...named, ...saved])];
		return { result, items };
	}

	private contextFor(
		request: ActionRequest,
		profile: string,
		signal: AbortSignal,
		saved: Array<string>,
	): PluginActionContext {
		const { tabs, items, progress } = this.options;
		const { tabId, plugin, action, runId } = request;
		const log = this.log;
		const state = this.state(plugin, profile);
		return {
			plugin,
			action,
			runId,
			tabId,
			profile,
			url() {
				try {
					return tabs.info(tabId).url;
				} catch {
					return "";
				}
			},
			title() {
				try {
					return tabs.info(tabId).title;
				} catch {
					return "";
				}
			},
			page: {
				evaluate(expression) {
					if (signal.aborted) return Promise.reject(new Error("the run was stopped"));
					return tabs.evaluate(tabId, expression);
				},
				snapshot() {
					return tabs.snapshot(tabId);
				},
			},
			act: tabs.actor(tabId, signal),
			items: {
				async save(item) {
					const kept = await items.saveItem(plugin, item, profile);
					saved.push(kept.id);
					return kept;
				},
			},
			state,
			progress(step, label) {
				progress?.(runId, step, String(label));
			},
			log(line) {
				log(`${plugin} plugin: ${String(line)}`);
			},
			signal,
		};
	}
}

// The real tab port ----------------------------------------------------------------------------------------------

const WORLD = "glasstab-plugin";
const EVALUATE_MS = 30_000;
const POLL_MS = 200;

function sleep(ms: number): Promise<void> {
	return new Promise((done) => setTimeout(done, ms));
}

/** What `browserTabPort` uses of the tab registry. */
export type TabsForPlugins = Pick<Tabs, "get" | "handle">;
/** What `browserTabPort` uses of the page controls. */
export type ControlsForPlugins = Pick<PageControls, "actorPort" | "control" | "downloads">;

/** Starts a download and waits for the tab's next download to finish. */
async function nextDownload(
	controls: ControlsForPlugins,
	tabId: string,
	start: () => Promise<void>,
	timeoutMs: number,
): Promise<Downloaded> {
	const before = new Set(controls.downloads(tabId).map((d) => d.id));
	await start();
	const end = Date.now() + timeoutMs;
	for (;;) {
		const d = controls.downloads(tabId).find((x) => !before.has(x.id));
		if (d?.state === "done")
			return { path: d.path, name: d.name, bytes: d.bytes, mimeType: d.mimeType };
		if (d?.state === "failed") throw new Error(`the download of ${d.name} failed`);
		if (Date.now() > end) throw new Error(`no download finished within ${timeoutMs / 1000}s`);
		await sleep(POLL_MS);
	}
}

/** The tab port over the live browser: the tab registry and its page controls. */
export function browserTabPort(tabs: TabsForPlugins, controls: ControlsForPlugins): PluginTabPort {
	/** Each tab's isolated world, by tab: made once per document, made again when it is gone. */
	const worlds = new Map<string, Promise<number>>();
	async function evaluateOnce(tabId: string, expression: string): Promise<unknown> {
		const port = controls.actorPort(tabId);
		let world = worlds.get(tabId);
		if (!world) {
			world = port.cdp
				.send<{ executionContextId: number }>(
					"Page.createIsolatedWorld",
					{ frameId: tabs.handle(tabId).targetId, worldName: WORLD },
					port.session,
				)
				.then((r) => r.executionContextId);
			worlds.set(tabId, world);
		}
		try {
			const r = await port.cdp.send<{
				result?: { value?: unknown };
				exceptionDetails?: { text?: string; exception?: { description?: string } };
			}>(
				"Runtime.evaluate",
				{ expression, contextId: await world, awaitPromise: true, returnByValue: true },
				port.session,
				EVALUATE_MS,
			);
			if (r.exceptionDetails)
				throw Object.assign(
					new Error(
						r.exceptionDetails.exception?.description ??
							r.exceptionDetails.text ??
							"the expression threw",
					),
					{ thrown: true },
				);
			return r.result?.value;
		} catch (error) {
			if (worlds.get(tabId) === world) worlds.delete(tabId);
			throw error;
		}
	}
	return {
		info(tabId) {
			const t = tabs.get(tabId);
			return { url: t.url, title: t.title, profile: t.profile };
		},
		actor(tabId, signal) {
			const port = controls.actorPort(tabId);
			const actor: EnginePageActor = new CdpActor(
				{
					cdp: port.cdp,
					session: port.session,
					chooser: port.chooser,
					download(start, timeoutMs) {
						return nextDownload(controls, tabId, start, timeoutMs);
					},
				},
				signal,
			);
			return actor;
		},
		async evaluate(tabId, expression) {
			try {
				return await evaluateOnce(tabId, expression);
			} catch (error) {
				// The page threw: that is the answer. Anything else: its document is gone, so once more in a new one.
				if ((error as { thrown?: boolean }).thrown) throw error;
				return evaluateOnce(tabId, expression);
			}
		},
		async snapshot(tabId) {
			return (await controls.control(tabId).snapshot({})).snapshot;
		},
		asAgent(tabId, work) {
			return controls.control(tabId).asAgent(work);
		},
	};
}

/** The item store in `<home>/items`. */
export function homeItemStore(home: string, log?: (line: string) => void): ItemStore {
	return new ItemStore(itemsDir(home), log ? { log } : {});
}
