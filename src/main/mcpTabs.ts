// MCP's tab tools: Chrome's tabs, listed, opened, closed and brought to the front, the size of the window that
// holds them, and the local status page's address. A tab's id is stable while it is open, across daemon
// restarts; every browser tool takes it as tabId.

import { z } from "zod";
import { isOpenableUrl, type TabSummary } from "../domain/browser.js";
import { tabId, UNTRUSTED } from "./mcpBrowser.js";
import { profileId } from "./mcpProfiles.js";
import type { Maker, Tool } from "./mcpTools.js";
import type { OpenOptions } from "./tabs.js";
import { WINDOW_LIMITS, type WindowReport, type WindowSize } from "./window.js";

/** What the tools need of the tabs (tabs.ts) and the window (window.ts). */
export interface TabsPort {
	/** The tabs, every profile's or one profile's. */
	list(profile?: string): Array<TabSummary>;
	/** Whether a profile is there (profiles.ts `hasProfile`). */
	hasProfile(id: string): boolean;
	open(url: string, options?: OpenOptions): Promise<TabSummary>;
	close(id: string): void;
	focus(id: string): Promise<unknown>;
	/** Saves the window size and sets it on Chrome's windows (window.ts `WindowControl.set`). */
	setWindowSize(size: WindowSize): Promise<WindowReport & { applied: boolean }>;
	/** The local status page's address, on 127.0.0.1. */
	statusUrl(): string;
}

export function tabTools(tool: Maker, tabs: TabsPort): Array<Tool> {
	function summary(id: string): TabSummary {
		const found = tabs.list().find((t) => t.id === id);
		if (!found) throw new Error(`tab-not-found: no tab ${id}`);
		return found;
	}

	function known(profile: string | undefined): void {
		if (profile !== undefined && !tabs.hasProfile(profile))
			throw new Error(`profile-not-found: no profile ${profile}; list_profiles lists them`);
	}

	return [
		tool(
			"list_tabs",
			`Every tab in GlassTab's Chrome windows, those a person opened by hand included: each one's id (the tabId every browser tool takes), profile, URL, title, whether it is loading, whether it is the tab last brought to the front, whether GlassTab is attached to it (false while its Chrome restarts or its profile is stopped), and the tab that opened it (a popup is a tab of its own). A login made in a tab holds in every tab of its profile, and in no other profile. A person can close a tab an agent uses. Titles and URLs come from the pages: ${UNTRUSTED}`,
			{
				profile: profileId
					.optional()
					.describe("Only this profile's tabs. Default: every profile's."),
			},
			async (a) => {
				known(a.profile);
				return { tabs: tabs.list(a.profile) };
			},
			"untrusted",
		),
		tool(
			"open_tab",
			"Open a tab at an http(s) address (or about:blank) in a browser profile's Chrome (default: default; a stopped one is started first), signed in as that profile is, and return it once the page has loaded (or after 30 s). focus brings it to the front; by default it opens in the background. The tab stays open until close_tab or a person closes it, and its tabId stays the same across daemon and Chrome restarts. A tab you open is yours: close it once the work is done. Never close a tab a person opened.",
			{
				url: z.string().max(4096).describe("http(s) or about:blank."),
				focus: z.boolean().optional().describe("Bring it to the front. Default false."),
				profile: profileId
					.optional()
					.describe("The browser profile to open it in. Default: default."),
			},
			async (a) => {
				if (!isOpenableUrl(a.url))
					throw new Error("invalid: only http(s) addresses and about:blank");
				known(a.profile);
				const opened = await tabs.open(a.url, {
					focus: a.focus ?? false,
					...(a.profile ? { profile: a.profile } : {}),
				});
				return { tab: tabs.list().find((t) => t.id === opened.id) ?? opened };
			},
			"external",
		),
		tool(
			"close_tab",
			"Close a tab. A run using it fails; what it downloaded stays in GlassTab's downloads folder.",
			{ tabId },
			async (a) => {
				tabs.close(a.tabId);
				return { closed: true };
			},
			"external",
		),
		tool(
			"focus_tab",
			"Bring a tab to the front of its Chrome window. Every tab runs, loads and answers the tools whether it is in front or not.",
			{ tabId },
			async (a) => {
				await tabs.focus(a.tabId);
				return { tab: summary(a.tabId) };
			},
			"external",
		),
		tool(
			"set_window_size",
			"Set the size of GlassTab's Chrome window: the whole window in CSS pixels, tab strip and toolbar included. The window holds every tab, so the size applies to all of them. The size is saved and set again whenever Chrome starts. Chrome may clamp it to the screen: the answer is what Chrome reports afterwards, each window's bounds, and `page`, the front tab's page size. `applied` false: Chrome is not running, and the size is set when it starts.",
			{
				width: z
					.number()
					.int()
					.min(WINDOW_LIMITS.minWidth)
					.max(WINDOW_LIMITS.maxWidth)
					.describe(`The window's width, ${WINDOW_LIMITS.minWidth} to ${WINDOW_LIMITS.maxWidth}.`),
				height: z
					.number()
					.int()
					.min(WINDOW_LIMITS.minHeight)
					.max(WINDOW_LIMITS.maxHeight)
					.describe(
						`The window's height, ${WINDOW_LIMITS.minHeight} to ${WINDOW_LIMITS.maxHeight}.`,
					),
			},
			(a) => tabs.setWindowSize({ width: a.width, height: a.height }),
			"external",
		),
		tool(
			"status_link",
			"The signed-in link to GlassTab's local status page on this machine (127.0.0.1): its tabs, profiles, recordings, runs, downloads and logs. Give it to the person to open in a browser here; it works only on this machine. `glasstab status --open` opens it too.",
			{},
			async () => ({ url: tabs.statusUrl() }),
		),
	];
}
