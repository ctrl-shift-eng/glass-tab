// The published page plugin contract: `import type { PagePlugin } from "glasstab/plugin"`.
//
// A page plugin is a plain ES module that GlassTab loads at start from `~/.glasstab/plugins/` (and from any
// `--plugins-dir`). Its default export (or a named `plugin` export) is a `PagePlugin`: an id, a name, the pages it
// runs on, and its actions. An agent runs an action on a tab (`run_page_action`); the action gets a
// `PluginActionContext` that drives the tab (`act`), reads it (`page`), and saves what it captures (`items`).
//
// Plain ESM plugins need no build step and no runtime import. Type them with JSDoc:
//
//   /** @type {import("glasstab/plugin").PagePlugin} */
//   export default { id: "hello", name: "Hello", actions: { ... } };
//
// TypeScript plugins can use `definePlugin` for inference. This module has no runtime dependencies.

/** The version of this contract. A plugin may read it; GlassTab bumps it on a breaking change. */
export const PLUGIN_API_VERSION = 1;

// Matching -----------------------------------------------------------------------------------------------------

/**
 * Pages a plugin runs on. `hosts`: exact hostnames, or `*.example.com` for its subdomains (not the bare domain).
 * `path`: a glob on the address's path, where `*` is any run of characters but `/`. `schemes`: default `https`
 * only; add `http` for a local development server.
 */
export interface UrlPattern {
	hosts: ReadonlyArray<string>;
	path?: string;
	schemes?: ReadonlyArray<"https" | "http">;
}

// Action input -------------------------------------------------------------------------------------------------

/** A field of an action's input: what an agent must or may pass. */
export type InputField =
	| {
			type: "string";
			title: string;
			description?: string;
			enum?: ReadonlyArray<string>;
			default?: string;
			/** At most this many characters. Default 10,000. */
			maxLength?: number;
	  }
	| {
			type: "number";
			title: string;
			description?: string;
			minimum?: number;
			maximum?: number;
			default?: number;
	  }
	| { type: "boolean"; title: string; description?: string; default?: boolean }
	| {
			type: "images";
			title: string;
			description?: string;
			/** At most this many images. Each is `{ imageId }`, an image item in GlassTab's item store. */
			max?: number;
	  };

export interface InputSchema {
	fields: Readonly<Record<string, InputField>>;
	required?: ReadonlyArray<string>;
}

/** An image an action takes: an item the store keeps, by its id (`<plugin>/<collection>/<item>`). */
export interface ImageRef {
	imageId: string;
}

// Items ----------------------------------------------------------------------------------------------------------

/** The kinds of what a plugin saves. */
export type ItemKind = "image" | "files" | "message";

/**
 * A file of an item. Give its content as `bytes`, as `text` (written as UTF-8), or as `file`, a path on this
 * machine to copy (what `act.download` gave). `path` is its name inside the item: plain folder and file names.
 */
export type ItemFileInput = { path: string; contentType?: string } & (
	| { bytes: Uint8Array }
	| { text: string }
	| { file: string }
);

/** What a plugin saves to the item store (`context.items.save`). */
export interface CapturedItemInput {
	/** The collection it goes in. Default `{ id: "default" }`. */
	collection?: { id: string; title?: string };
	/** The plugin's own id for it: saving the same id again replaces it. Default: a new id. */
	itemId?: string;
	kind: ItemKind;
	title: string;
	/** When the page made it (ms since the epoch). Default: now. */
	at?: number;
	files: ReadonlyArray<ItemFileInput>;
	/** The file that shows it best (an image, a summary). */
	main?: string;
	/** The address it came from. */
	sourceUrl?: string;
	/** Short notes of how it was made: at most 20 entries of plain text. */
	meta?: Readonly<Record<string, string>>;
}

/** An item as the store keeps it. */
export interface SavedItem {
	/** `<plugin>/<collection>/<item>`: how tools and `read_item` name it. */
	id: string;
	/** The folder its files are in, on this machine. */
	dir: string;
	files: ReadonlyArray<{ path: string; contentType: string; size: number }>;
}

// The context ----------------------------------------------------------------------------------------------------

/** An element, as a recording names it: role and accessible name first, then text, test id, then CSS. */
export interface Target {
	role?: string;
	name?: string;
	text?: string;
	testId?: string;
	css?: string;
}

/** A target, or a list tried in order: the first that finds an element wins. */
export type Locator = Target | ReadonlyArray<Target>;

/** A file the page downloaded, whole, on this machine. */
export interface Downloaded {
	path: string;
	name: string;
	bytes: number;
	mimeType?: string;
}

/** Drives the tab with real input. Each call waits for what it does to land, or throws why not. */
export interface PageActor {
	goto(url: string, timeoutMs?: number): Promise<void>;
	click(target: Locator, timeoutMs?: number): Promise<void>;
	fill(target: Locator, text: string, timeoutMs?: number): Promise<void>;
	/** Files on this machine, given to a file input or the chooser the target opens. */
	upload(target: Locator, paths: ReadonlyArray<string>, timeoutMs?: number): Promise<void>;
	waitFor(target: Locator, timeoutMs?: number): Promise<void>;
	/** What clicking the target downloads, once it is whole. */
	download(target: Locator, timeoutMs?: number): Promise<Downloaded>;
}

/** What a plugin keeps between runs, per browser profile: JSON, read once, written whole. */
export interface PluginState {
	load(): unknown;
	save(value: unknown): void;
}

/** What an action is given. Everything it does to the tab or the store goes through it. */
export interface PluginActionContext {
	readonly plugin: string;
	readonly action: string;
	readonly runId: string;
	readonly tabId: string;
	/** The browser profile the tab is in. */
	readonly profile: string;
	/** Where the tab is now. */
	url(): string;
	/** The tab's title now. */
	title(): string;
	readonly page: {
		/**
		 * An expression run in the plugin's isolated world of the page (the page's own scripts cannot see it), its
		 * value returned as JSON. A thrown error rejects.
		 */
		evaluate(expression: string): Promise<unknown>;
		/** The page's accessibility outline, with a ref per element. */
		snapshot(): Promise<string>;
	};
	/** The tab driven with real input. */
	readonly act: PageActor;
	readonly items: {
		/** Saves an item to the store under this plugin. Rejects, saying why, when it is refused. */
		save(item: CapturedItemInput): Promise<SavedItem>;
	};
	readonly state: PluginState;
	/** Says which step the action is on: its run shows it as it goes. */
	progress(step: number, label: string): void;
	log(line: string): void;
	/** Aborted when the run is cancelled or times out: stop before the next step. */
	readonly signal: AbortSignal;
}

/** What an action made: the ids of the items it saved, and anything else it says, as JSON. */
export interface PluginRunResult {
	items?: Array<string>;
	note?: string;
	[key: string]: unknown;
}

// The plugin ------------------------------------------------------------------------------------------------------

export interface PluginAction {
	title: string;
	description: string;
	/** What the action takes. None: no input. */
	input?: InputSchema;
	/**
	 * The action starts work the page goes on with after it returns. A tab its run opened stays open, as closing it
	 * would cut that work off. Default false: a tab the run opened closes when the run completes.
	 */
	keepTabOpen?: boolean;
	run(
		context: PluginActionContext,
		input: Record<string, unknown>,
	): Promise<PluginRunResult | undefined>;
}

export interface PagePlugin {
	/** Lowercase letters, digits and `-`, starting with a letter, at most 32. `local` is GlassTab's own. */
	id: string;
	/** As people name the site or the tool. */
	name: string;
	description?: string;
	version?: string;
	/** The pages it runs on. None or empty: any http or https page. */
	matches?: ReadonlyArray<UrlPattern>;
	/** Where a tab opened for one of its actions starts. None: its actions need a tab already on its site. */
	home?: string;
	/** Tabs its actions run on at once, per profile. Default 1, at most 8. */
	pageCap?: number;
	/** At least one. Names: lowercase letters, digits and `_`, starting with a letter. */
	actions: Readonly<Record<string, PluginAction>>;
}

/** A plugin as GlassTab describes it: everything but the handlers, and where it was loaded from. */
export interface PluginManifest {
	id: string;
	name: string;
	description?: string;
	version?: string;
	matches: ReadonlyArray<UrlPattern>;
	home?: string;
	pageCap: number;
	actions: Readonly<
		Record<string, { title: string; description: string; input: InputSchema; keepTabOpen: boolean }>
	>;
	/** The module it was loaded from. */
	source: string;
}

/** Types a plugin for TypeScript authors. At run time it returns the plugin as it is. */
export function definePlugin<P extends PagePlugin>(plugin: P): P {
	return plugin;
}
