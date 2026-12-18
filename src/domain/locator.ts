// How a page plugin names an element and what its hands on a tab can do: the `PageActor` contract the actor
// (src/main/pageActor.ts) fulfils and the plugin host hands to plugins. Pure.

/**
 * An element, as a recording names it: role and accessible name first, then text and test id, then CSS. A list is
 * tried in order, and the first that finds one wins.
 */
export interface Target {
	role?: string;
	name?: string;
	text?: string;
	testId?: string;
	css?: string;
}

export type Locator = Target | ReadonlyArray<Target>;

export interface Downloaded {
	path: string;
	name: string;
	bytes: number;
	mimeType?: string;
}

/** What a plugin's action does to its page. Each call waits for what it does to land, or throws why not. */
export interface PageActor {
	goto(url: string, timeoutMs?: number): Promise<void>;
	/**
	 * `bound.document`: the document (`documentId`) a press was armed on. The press is begun only on that document:
	 * one that changed or navigated between the arm and the press cancels it, no press begun (`PRESS_BLOCKED`).
	 */
	click(target: Locator, timeoutMs?: number, bound?: { document?: string }): Promise<void>;
	fill(target: Locator, text: string, timeoutMs?: number): Promise<void>;
	/** Files on this machine, given to a file input or the chooser the target opens. */
	upload(target: Locator, paths: ReadonlyArray<string>, timeoutMs?: number): Promise<void>;
	waitFor(target: Locator, timeoutMs?: number): Promise<void>;
	/** What clicking the target downloads, once it is whole. */
	download(target: Locator, timeoutMs?: number): Promise<Downloaded>;
	/** The same actor held to a run's signal: once it is aborted, a press is not begun. */
	withSignal?(signal: AbortSignal): PageActor;
	/**
	 * The tab's document now: its main frame and the loader that made it, as one opaque id. A new document (a
	 * navigation, a reload, a replacement) has another; one moved within itself (history) keeps it.
	 */
	documentId?(): Promise<string>;
}

/** What a step or wait says when the run gave up on its action (its timeout). */
export const GAVE_UP = "the run gave up on this action (it timed out)";

/**
 * The start of an actor's error when it cancelled a press bound to an armed document: the page's document changed
 * between the arm and the press, so no press was begun (the hover may have been).
 */
export const PRESS_BLOCKED = "press-blocked";

/** How a locator reads in a step's label: its first target. */
export function describeLocator(locator: Locator): string {
	const first: Target | undefined = Array.isArray(locator) ? locator[0] : (locator as Target);
	if (!first) return "nothing";
	if (first.role) return first.name ? `${first.role} "${first.name}"` : first.role;
	if (first.text) return `"${first.text}"`;
	if (first.testId) return `[data-testid=${first.testId}]`;
	return first.css ?? "an element";
}

/** A locator's targets, in the order they are tried. */
export function targetsOf(locator: Locator): ReadonlyArray<Target> {
	return Array.isArray(locator) ? locator : [locator as Target];
}
