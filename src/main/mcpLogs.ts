// MCP's tool over the logs GlassTab keeps on disk (tabLogs.ts): a tab's saved console or network log, the open
// tab's or a closed one's.

import { z } from "zod";
import { TAB_ID } from "../domain/browser.js";
import { UNTRUSTED } from "./mcpBrowser.js";
import type { Maker, Tool } from "./mcpTools.js";
import type { LoggedTab, LogKind } from "./tabLogs.js";

/** What the tool needs of the logs (tabLogs.ts `TabLogs`). */
export interface LogsPort {
	read(tabId: string, kind: LogKind, limit: number): Array<unknown>;
	tabs(): Array<LoggedTab>;
}

const savedTabId = z
	.string()
	.regex(TAB_ID)
	.describe(
		"A tab's id: an open tab's, or a closed one's whose log is still kept (list them with no tabId).",
	);

export function logTools(tool: Maker, logs: LogsPort): Array<Tool> {
	return [
		tool(
			"read_tab_log",
			`A tab's console or network log as GlassTab saved it to disk (<home>/logs/tabs/<tabId>/), newest last: it lasts past the tab's close and the daemon's restart, where read_browser_console and read_browser_network read only what the open tab holds in memory. Network entries carry no headers or bodies. A closed tab's log is kept for 7 days. With no tabId, lists the tabs that have a log. ${UNTRUSTED}`,
			{
				tabId: savedTabId.optional(),
				kind: z.enum(["console", "network"]).optional().describe("Default console."),
				limit: z.number().int().min(1).max(1000).optional().describe("Default 100."),
			},
			async (a) => {
				if (a.tabId === undefined) return { tabs: logs.tabs() };
				const kind = a.kind ?? "console";
				return { tabId: a.tabId, kind, entries: logs.read(a.tabId, kind, a.limit ?? 100) };
			},
			"untrusted",
		),
	];
}
