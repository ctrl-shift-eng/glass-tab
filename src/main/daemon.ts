// The daemon: one Node.js process (`glasstab --glasstab-daemon`, started by `glasstab start` or `glasstab mcp`). It
// starts Chrome for Testing on the default profile, or attaches to the one already running there (chrome.ts,
// profileChromes.ts), takes its tabs (tabs.ts) and their page controls (pageControl.ts), loads the user's page
// plugins (pluginHost.ts), and serves MCP, `/health`, the API and the stop command on 127.0.0.1 (mcpServer.ts).
//
// Stopping the daemon (SIGINT, SIGTERM, `glasstab stop`, `glasstab restart`) leaves every profile's Chrome and its
// pages running: the next daemon attaches to them and the tabs keep their ids. `glasstab stop --close-browser`
// asks it to quit them too (POST /stop). `<home>/server.json` is written once the daemon answers, and removed as
// it stops.

import { join } from "node:path";
import { errorText } from "../domain/browser.js";
import type { RecordingArgs } from "../domain/browserAdvanced.js";
import type { Obj } from "../domain/browserOps.js";
import { VERSION } from "../index.js";
import { installBrowser } from "./browserInstall.js";
import { findChrome, mainBrowserPid, startChrome } from "./chrome.js";
import { browserTools } from "./mcpBrowser.js";
import { itemTools } from "./mcpItems.js";
import { logTools } from "./mcpLogs.js";
import { type ProfileRow, profileTools } from "./mcpProfiles.js";
import { runTools } from "./mcpRuns.js";
import {
	type Route,
	type RunningMcp,
	sendJson,
	startMcpServer,
	unauthorized,
} from "./mcpServer.js";
import { tabTools } from "./mcpTabs.js";
import { type Tool, tool } from "./mcpTools.js";
import { type DaemonOptions, writeDaemonOptions } from "./options.js";
import { PageControls } from "./pageControl.js";
import { browserRunTabs, PageRuns } from "./pageRuns.js";
import { browserTabPort, PluginHost } from "./pluginHost.js";
import { explainStoppedTab, PROFILE_IDLE_MS, ProfileChromes } from "./profileChromes.js";
import {
	createProfile,
	DEFAULT_PROFILE,
	hasProfile,
	listProfiles,
	profileDir,
} from "./profiles.js";
import {
	DAEMON_FLAG,
	ensureToken,
	removeServer,
	runningServer,
	writeServer,
} from "./serverFile.js";
import { serverIdentity } from "./serverId.js";
import { downloadsLog, ensureStateDir, itemsDir, logsDir, runsDir, tabsFile } from "./state.js";
import { downloadDisplayPath, type StatusPort, statusLink, statusRoutes } from "./status.js";
import { ItemStore } from "./store.js";
import { TabLogs } from "./tabLogs.js";
import { Tabs } from "./tabs.js";
import { readTabs, type SavedTab, savedProfile, TabsSaver, unopened } from "./tabsFile.js";
import { focusTabById, type TabFocusPort, tabsWindowPort, WindowControl } from "./window.js";

/** Closed tabs' logs are swept this often. */
const SWEEP_MS = 60 * 60 * 1000;

export { DAEMON_FLAG };

/** A daemon that cannot start: another runs on the home, or Chrome cannot be found or started. */
export class DaemonRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DaemonRefused";
	}
}

export interface RunningDaemon {
	port: number;
	url: string;
	/** Stops the daemon. `quitChrome`: quit every profile's Chrome too. Resolves once it has stopped. */
	stop(quitChrome?: boolean): Promise<void>;
	/** Resolves with the exit code once the daemon has stopped, however it was stopped. */
	stopped: Promise<number>;
}

export interface DaemonDeps {
	log?: (line: string) => void;
	env?: NodeJS.ProcessEnv;
}

/** Starts the daemon on `options.home`. Resolves once it answers on its port and server.json names it. */
export async function startDaemon(
	options: DaemonOptions,
	deps: DaemonDeps = {},
): Promise<RunningDaemon> {
	const log = deps.log ?? console.error;
	const env = deps.env ?? process.env;
	const home = ensureStateDir(options.home);
	const other = runningServer(home);
	if (other)
		throw new DaemonRefused(`a GlassTab daemon already runs on ${home} (pid ${other.pid})`);
	const token = ensureToken(home);
	const serverId = serverIdentity(home);
	const found = await findChrome({
		state: home,
		env,
		...(options.chrome !== undefined ? { explicit: options.chrome } : {}),
		autoInstall: true,
		install: () => installBrowser(home),
		log,
	});
	log(`glasstab: ${found.source} Chrome at ${found.path}`);

	const store = new ItemStore(itemsDir(home), { log });
	const logs = new TabLogs({ dir: logsDir(home), downloads: downloadsLog(home), log });
	const controls = new PageControls({ state: home, policy: options.policy, log });
	let chromes: ProfileChromes | null = null;
	let runs: PageRuns | null = null;
	function touch(profile: string): void {
		chromes?.touch(profile);
	}
	const tabs = new Tabs({
		state: home,
		logs,
		hooks: controls.hooks(),
		log,
		start(profile) {
			if (!chromes) return Promise.reject(new Error("the daemon is starting"));
			return chromes.ensure(profile);
		},
		used(id) {
			try {
				touch(tabs.profileOf(id));
			} catch {}
		},
		profileUsed: touch,
	});
	controls.bind(tabs);
	const windowControl = new WindowControl(home, tabsWindowPort(tabs), { log });

	const host = await PluginHost.load({
		home,
		pluginsDirs: options.pluginsDirs,
		tabs: browserTabPort(tabs, controls),
		items: store,
		progress(runId, step, label) {
			runs?.progress(runId, step, label);
		},
		log,
	});
	const pageRuns = new PageRuns(browserRunTabs(tabs), host, {
		dir: runsDir(home),
		log,
		hasProfile: (id) => hasProfile(home, id),
	});
	runs = pageRuns;
	pageRuns.boot();

	/** The saved tabs, for the default profile's first Chrome. */
	let bootTabs: ReturnType<typeof readTabs> | null = readTabs(tabsFile(home));
	/** Each extra profile's saved tabs, till its first Chrome reopens or attaches to them. */
	const waiting = new Map<string, Array<SavedTab>>();
	for (const tab of bootTabs.tabs) {
		const profile = savedProfile(tab);
		if (profile !== DEFAULT_PROFILE && hasProfile(home, profile))
			waiting.set(profile, [...(waiting.get(profile) ?? []), tab]);
	}

	let stopping: Promise<void> | null = null;
	let resolveStopped: (code: number) => void = () => {};
	const stopped = new Promise<number>(function wait(done) {
		resolveStopped = done;
	});

	const profileChromes = new ProfileChromes({
		state: home,
		start: (_id, dir) =>
			startChrome({
				chrome: found.path,
				profile: dir,
				headless: options.headless,
				acceptedFrom: found.acceptedFrom,
				log,
			}),
		async connect(id, running) {
			if (id !== DEFAULT_PROFILE) {
				const saved = { tabs: waiting.get(id) ?? [], focused: tabs.focused() };
				await tabs.connectProfile(id, running, saved, running.launched);
				const left = unopened(
					saved.tabs.filter((tab) => running.launched || tab.pending),
					tabs.list(id),
				).map((tab): SavedTab => ({ ...tab, pending: true }));
				if (left.length > 0) waiting.set(id, left);
				else waiting.delete(id);
				log(`glasstab: profile ${id}: Chrome is up (port ${running.port})`);
				void windowControl.applySaved(id);
				return;
			}
			const saved = bootTabs ?? { tabs: [], focused: tabs.focused() };
			bootTabs = null;
			await tabs.connect(running, saved, running.launched);
			void windowControl.applySaved(DEFAULT_PROFILE);
		},
		fatal(why) {
			log(`glasstab: ${why}; not starting Chrome again. The daemon stops.`);
			void stop(false, 1);
		},
		log,
	});
	chromes = profileChromes;
	profileChromes.onChange(function changed(status) {
		if (status.id !== DEFAULT_PROFILE && (status.state === "stopped" || status.state === "error"))
			tabs.disconnectProfile(status.id);
	});

	try {
		await profileChromes.boot();
	} catch (error) {
		await pageRuns.dispose().catch(() => {});
		tabs.dispose();
		await controls.dispose().catch(() => {});
		logs.dispose();
		throw new DaemonRefused(`Chrome did not start: ${errorText(error)}`);
	}

	/** The tabs for tabs.json: the ones held, then the ones still waiting for their profile's Chrome. */
	function savedTabs(): Array<SavedTab> {
		const held = tabs.known();
		const ids = new Set(held.map((tab) => tab.id));
		return [...held, ...[...waiting.values()].flat().filter((tab) => !ids.has(tab.id))];
	}
	const saver = new TabsSaver(
		tabsFile(home),
		() => ({ tabs: savedTabs(), focused: tabs.focused() }),
		500,
		log,
	);
	saver.save();
	tabs.onChange(() => saver.changed());

	/** Something goes on in the profile: a run on it, a download, a tab being opened, a recording. */
	function profileInUse(profile: string): boolean {
		if (tabs.downloading(profile) || tabs.opening(profile)) return true;
		const recording = controls.recordStatus();
		return tabs
			.list(profile)
			.some(
				(tab) =>
					recording.get(tab.id)?.active === true ||
					pageRuns.listRuns({ tabId: tab.id, limit: 5 }).some((r) => r.status === "running"),
			);
	}
	const stopIdle = profileChromes.startIdleTimer(profileInUse);
	const openIds = () =>
		new Set([...tabs.list(), ...[...waiting.values()].flat()].map((tab) => tab.id));
	logs.sweep(openIds());
	const sweep = setInterval(() => logs.sweep(openIds()), SWEEP_MS);
	sweep.unref();

	function explain(id: string, error: unknown): unknown {
		return explainStoppedTab(id, error, {
			profileOf(tabId) {
				try {
					return tabs.profileOf(tabId);
				} catch {
					return [...waiting].find(([, saved]) => saved.some((t) => t.id === tabId))?.[0] ?? null;
				}
			},
			state: (profile) => profileChromes.statusOf(profile).state,
			reason: (profile) => profileChromes.stopReason(profile),
		});
	}

	function profileRows(): Array<ProfileRow> {
		return listProfiles(home).map(function row(p): ProfileRow {
			const status = profileChromes.statusOf(p.id);
			const held = tabs.list(p.id).length;
			const pending = waiting.get(p.id)?.length ?? 0;
			return {
				id: p.id,
				...(p.label ? { label: p.label } : {}),
				builtIn: p.builtIn,
				...(p.createdAt ? { createdAt: p.createdAt } : {}),
				state: status.state,
				...(status.error ? { error: status.error } : {}),
				...(status.stopReason ? { stopReason: status.stopReason } : {}),
				tabs: held + pending,
			};
		});
	}

	async function devtools(
		tabId: string,
		operation: "open" | "close",
	): Promise<{ url: string; open: boolean }> {
		const { url } = controls.devtools(tabId);
		const cdp = tabs.browserCdp(tabs.profileOf(tabId));
		if (!cdp) throw new Error(`detached: tab ${tabId}'s Chrome is not running`);
		const { targetInfos } = await cdp.send<{
			targetInfos?: Array<{ targetId: string; url: string }>;
		}>("Target.getTargets");
		const open = (targetInfos ?? []).filter((t) => t.url === url);
		if (operation === "open") {
			if (open.length === 0) await cdp.send("Target.createTarget", { url });
			return { url, open: true };
		}
		for (const t of open)
			await cdp.send("Target.closeTarget", { targetId: t.targetId }).catch(() => {});
		return { url, open: false };
	}

	let mcp: RunningMcp | null = null;
	/** The signed-in link to the status page (status.ts): its token is derived from the daemon's. */
	function statusUrl(): string {
		return statusLink(mcp?.port ?? options.port, token);
	}

	/** Focusing a tab: the window raise needs the Chrome process of the tab's profile. */
	const tabFocus: TabFocusPort = {
		focus: (id) => tabs.focus(id),
		profileOf: (id) => tabs.profileOf(id),
		browserCdp: (profile) => tabs.browserCdp(profile),
		targetId: (id) => tabs.handle(id).targetId,
		browserPid: (profile) => mainBrowserPid(profileDir(home, profile)),
	};

	const tools: ReadonlyArray<Tool> = [
		...tabTools(tool, {
			list: (profile) => tabs.list(profile),
			hasProfile: (id) => hasProfile(home, id),
			open: (url, openOptions) => tabs.open(url, openOptions),
			close: (id) => tabs.close(id),
			async focus(id) {
				await focusTabById(tabFocus, id, { headless: options.headless });
			},
			setWindowSize: (size) => windowControl.set(size),
			statusUrl,
		}),
		...profileTools(tool, {
			list: profileRows,
			create(id, label) {
				createProfile(home, { id, ...(label ? { label } : {}) });
			},
			start: (id) => profileChromes.ensure(id),
			stop: (id) => profileChromes.stop(id),
		}),
		...browserTools(tool, controls, {
			window: (id) => windowControl.ofTab(id) as Promise<Obj | null>,
			devtools,
			closePopup(id, popupId) {
				if (!controls.popups(id).some((p) => p.id === popupId))
					throw new Error(`invalid: ${popupId} is not a window tab ${id} opened`);
				tabs.close(popupId);
			},
			explain,
		}),
		...logTools(tool, logs),
		...runTools(tool, host, pageRuns, (id) => tabs.get(id).url),
		...itemTools(tool, store, controls.staging),
	];

	/** Chrome's own version string, read once over CDP from the default profile's browser. */
	let chromeProduct: string | null = null;
	async function chromeVersionText(): Promise<string | null> {
		if (chromeProduct) return chromeProduct;
		const cdp = tabs.browserCdp(DEFAULT_PROFILE);
		if (!cdp) return null;
		const answer = await cdp
			.send<{ product?: string }>("Browser.getVersion")
			.catch(() => ({ product: undefined }));
		chromeProduct = answer.product ?? null;
		return chromeProduct;
	}

	async function statusData(): Promise<Obj> {
		const recordingNow = controls.recordStatus();
		const saved = await controls
			.recording(undefined, { command: "recordings", limit: 20 })
			.catch((error: unknown) => ({ recordings: [], error: errorText(error) }));
		return {
			name: "glasstab",
			version: VERSION,
			serverId,
			pid: process.pid,
			port: mcp?.port ?? null,
			home,
			now: Date.now(),
			chrome: {
				path: found.path,
				source: found.source,
				headless: options.headless,
				version: await chromeVersionText(),
			},
			policy: options.policy,
			profiles: profileRows().map((row) => ({
				...row,
				idleTimeoutMs: row.builtIn ? null : PROFILE_IDLE_MS,
			})),
			tabs: tabs.list().map((tab) => ({ ...tab, recording: recordingNow.get(tab.id) ?? null })),
			plugins: host.listPlugins().map((m) => ({
				id: m.id,
				name: m.name,
				source: m.source,
				...(m.version ? { version: m.version } : {}),
				actions: Object.entries(m.actions).map(([id, a]) => ({ id, title: a.title })),
			})),
			diagnostics: host.getDiagnostics(),
			runs: pageRuns.listRuns({ limit: 20 }),
			recordings: Array.isArray(saved.recordings) ? saved.recordings : [],
			downloads: logs
				.downloads(20)
				.map((d) => ({ ...d, displayPath: downloadDisplayPath(home, d.path) })),
			logs: logs.tabs().slice(0, 30),
			statusUrl: statusUrl(),
		};
	}

	const statusPort: StatusPort = {
		snapshot: statusData,
		async focusTab(id) {
			await focusTabById(tabFocus, id, { headless: options.headless });
			return { focused: id };
		},
		async closeTab(id) {
			tabs.close(id);
			return { closed: id };
		},
		async saveTabLog(id) {
			tabs.get(id);
			logs.flush();
			const kept = logs.tabs().find((t) => t.tabId === id);
			return { tabId: id, saved: kept !== undefined, updatedAt: kept?.updatedAt ?? null };
		},
		recording: (id, operation, name) =>
			controls.recording(id, {
				command: "record",
				operation,
				...(name ? { name } : {}),
			} as RecordingArgs),
		readRecording: (id) =>
			controls.recording(undefined, {
				command: "recording-read",
				recordingId: id,
			} as RecordingArgs),
		deleteRecording: (id) =>
			controls.recording(undefined, {
				command: "record",
				operation: "delete",
				recordingId: id,
			} as RecordingArgs),
		async createProfile(id, label) {
			createProfile(home, { id, ...(label ? { label } : {}) });
			return { created: id };
		},
		async startProfile(id) {
			if (!hasProfile(home, id)) throw new Error(`no profile ${id}`);
			await profileChromes.ensure(id);
			return { started: id };
		},
		async stopProfile(id) {
			if (!hasProfile(home, id)) throw new Error(`no profile ${id}`);
			await profileChromes.stop(id);
			return { stopped: id };
		},
		async cancelRun(id) {
			return pageRuns.cancelRun(id, "cancelled from the status page");
		},
		async readLog(id, kind, limit) {
			return { tabId: id, kind, entries: logs.read(id, kind, limit) };
		},
	};

	const routes: Array<Route> = [
		function stopRoute(request, response, context) {
			if (context.url.pathname !== "/stop") return false;
			if (!context.authorized) {
				unauthorized(response);
				return true;
			}
			if (request.method !== "POST") {
				sendJson(response, 405, { error: "POST only" }, { allow: "POST" });
				return true;
			}
			const quit = context.url.searchParams.get("chrome") !== "0";
			sendJson(response, 200, { stopping: true, chrome: quit, pid: process.pid });
			setTimeout(() => void stop(quit), 50);
			return true;
		},
		...statusRoutes({ token, port: statusPort, log }),
	];

	async function shutdown(quitChrome: boolean): Promise<void> {
		log(quitChrome ? "glasstab: stopping, and quitting Chrome" : "glasstab: stopping");
		stopIdle();
		clearInterval(sweep);
		await pageRuns.dispose().catch((error: unknown) => log(`glasstab: runs: ${errorText(error)}`));
		await profileChromes.settle();
		saver.stop();
		tabs.dispose();
		await controls.dispose().catch((error: unknown) => log(`glasstab: ${errorText(error)}`));
		for (const id of await profileChromes.release(quitChrome))
			log(
				id === DEFAULT_PROFILE
					? "glasstab: Chrome did not quit in time"
					: `glasstab: Chrome for profile ${id} did not quit in time`,
			);
		logs.dispose();
		await mcp?.close();
		removeServer(home);
		log("glasstab: stopped");
	}

	function stop(quitChrome = false, code = 0): Promise<void> {
		if (!stopping)
			stopping = shutdown(quitChrome)
				.catch((error: unknown) => log(`glasstab: stopping failed: ${errorText(error)}`))
				.finally(() => resolveStopped(code));
		return stopping;
	}

	try {
		mcp = await startMcpServer({
			token,
			port: options.port,
			tools: () => tools,
			version: VERSION,
			serverId,
			routes,
			log,
		});
	} catch (error) {
		await stop(false, 1);
		throw new DaemonRefused(`cannot listen on 127.0.0.1:${options.port}: ${errorText(error)}`);
	}
	writeDaemonOptions(options);
	writeServer(home, {
		pid: process.pid,
		port: mcp.port,
		startedAt: new Date().toISOString(),
		version: VERSION,
	});
	log(`glasstab: daemon ${process.pid} ready on ${join(home)} (port ${mcp.port})`);
	const port = mcp.port;
	return {
		port,
		url: mcp.url,
		stop: (quitChrome = false) => stop(quitChrome),
		stopped,
	};
}

/**
 * The daemon process's own main: starts it, stops it on SIGINT and SIGTERM (leaving Chrome running), and answers
 * the exit code once it has stopped.
 */
export async function runDaemon(options: DaemonOptions, deps: DaemonDeps = {}): Promise<number> {
	const log = deps.log ?? console.error;
	let daemon: RunningDaemon;
	try {
		daemon = await startDaemon(options, deps);
	} catch (error) {
		log(`glasstab: ${errorText(error)}`);
		return 1;
	}
	function signalled(signal: NodeJS.Signals): void {
		log(`glasstab: ${signal}`);
		void daemon.stop(false);
	}
	process.on("SIGINT", signalled);
	process.on("SIGTERM", signalled);
	const code = await daemon.stopped;
	process.off("SIGINT", signalled);
	process.off("SIGTERM", signalled);
	return code;
}
