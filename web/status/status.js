// GlassTab status dashboard client. Plain browser JavaScript, no build step, no remote loads. It reads
// /api/status with the session cookie and posts actions as JSON to /api/status/... Every value from the daemon
// is set as text, never as HTML: titles, URLs and log lines come from web pages.
(function statusDashboard() {
	const REFRESH_MS = 5000;
	const AUTO_KEY = "glasstab-status-auto-refresh";
	const state = { data: null, timer: null, busy: false, selectedTab: "" };

	function $(id) {
		return document.getElementById(id);
	}

	function el(tag, options, children) {
		const node = document.createElement(tag);
		const o = options || {};
		if (o.className) node.className = o.className;
		if (o.text !== undefined && o.text !== null) node.textContent = String(o.text);
		if (o.attrs) {
			Object.keys(o.attrs).forEach(function setAttr(key) {
				node.setAttribute(key, o.attrs[key]);
			});
		}
		if (o.onClick) node.addEventListener("click", o.onClick);
		(children || []).forEach(function add(child) {
			if (child) node.appendChild(child);
		});
		return node;
	}

	/** A tag with its role's class and a text label: colour is never the only cue. */
	function tag(label, role) {
		let className = "cse-tag";
		if (role === "accent") className += " cse-tag-accent";
		else if (role === "highlight") className += " cse-tag-highlight";
		else if (role === "signal") className += " cse-tag-signal";
		else if (role === "outline") className += " cse-tag-outline";
		return el("span", { className: className, text: label });
	}

	function button(label, onClick, options) {
		const o = options || {};
		let className = "cse-btn cse-btn-sm";
		if (o.signal) className += " cse-btn-signal";
		if (o.ghost) className += " cse-btn-ghost";
		const attrs = { type: "button" };
		if (o.label) attrs["aria-label"] = o.label;
		const node = el("button", {
			className: className,
			text: label,
			attrs: attrs,
			onClick: onClick,
		});
		if (o.disabled) node.disabled = true;
		return node;
	}

	function time(ms) {
		if (!ms) return "";
		const d = new Date(ms);
		return d.toLocaleString(undefined, {
			month: "short",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		});
	}

	function duration(ms) {
		if (ms === undefined || ms === null) return "";
		if (ms < 1000) return `${ms} ms`;
		const s = Math.round(ms / 100) / 10;
		if (s < 60) return `${s} s`;
		return `${Math.round(s / 6) / 10} min`;
	}

	function bytes(n) {
		if (typeof n !== "number") return "";
		if (n < 1024) return `${n} B`;
		if (n < 1024 * 1024) return `${Math.round(n / 102.4) / 10} KB`;
		return `${Math.round(n / 104857.6) / 10} MB`;
	}

	function plural(n, word) {
		return `${n} ${word}${n === 1 ? "" : "s"}`;
	}

	/** A table: columns are { label, cell(row) -> Node or text, className }. */
	function table(columns, rows, caption) {
		const head = el(
			"tr",
			{},
			columns.map(function th(c) {
				return el("th", { text: c.label, attrs: { scope: "col" } });
			}),
		);
		const body = el(
			"tbody",
			{},
			rows.map(function tr(row) {
				return el(
					"tr",
					{},
					columns.map(function td(c) {
						const value = c.cell(row);
						const cell = el("td", {
							className: c.className || "",
							attrs: { "data-label": c.label },
						});
						if (value instanceof Element && value.classList.contains("cse-tag"))
							// A lone tag keeps its own width in a stacked narrow row.
							cell.appendChild(el("div", { className: "gt-tags" }, [value]));
						else if (value instanceof Node) cell.appendChild(value);
						else cell.textContent = value === undefined || value === null ? "" : String(value);
						return cell;
					}),
				);
			}),
		);
		const t = el("table", { className: "gt-table" }, [
			caption ? el("caption", { className: "cse-sr-only", text: caption }) : null,
			el("thead", {}, [head]),
			body,
		]);
		return el("div", { className: "gt-table-wrap" }, [t]);
	}

	function empty(text) {
		return el("p", { className: "gt-empty", text: text });
	}

	function fill(id, node) {
		const host = $(id);
		host.replaceChildren(node);
	}

	function notice(text, kind) {
		const box = $("notice");
		if (!text) {
			box.hidden = true;
			box.textContent = "";
			return;
		}
		box.hidden = false;
		box.setAttribute("data-kind", kind || "info");
		box.textContent = (kind === "error" ? "Error: " : "Done: ") + text;
	}

	function setConnection(label, role) {
		const badge = $("connection");
		badge.className = `cse-tag${role ? ` cse-tag-${role}` : ""}`;
		badge.textContent = label;
		badge.setAttribute("data-state", role || "unknown");
	}

	async function request(method, path, body) {
		const options = { method: method, credentials: "same-origin", headers: {} };
		if (body !== undefined) {
			options.headers["content-type"] = "application/json";
			options.body = JSON.stringify(body);
		}
		const response = await fetch(path, options);
		let data = null;
		try {
			data = await response.json();
		} catch (_error) {
			data = null;
		}
		if (response.status === 401) {
			setConnection("Signed out", "signal");
			throw new Error("signed out: run glasstab status --open");
		}
		if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
		return data;
	}

	async function act(path, body, done) {
		if (state.busy) return;
		state.busy = true;
		try {
			await request("POST", path, body || {});
			notice(done, "info");
		} catch (error) {
			notice(error.message, "error");
		} finally {
			state.busy = false;
		}
		await refresh();
	}

	function tabLabel(tab) {
		return tab.title || tab.url || tab.id;
	}

	function renderOverview(d) {
		const daemon = $("daemon-state");
		daemon.className = "cse-tag cse-tag-accent";
		daemon.textContent = "Running";
		$("daemon-meta").textContent = `v${d.version} · pid ${d.pid} · port ${d.port}`;
		const chrome = d.chrome || {};
		$("chrome-source").textContent =
			(chrome.source || "unknown") + (chrome.headless ? ", headless" : "");
		$("chrome-version").textContent = chrome.version || "version unknown";
		const policy = d.policy || {};
		const cookies = $("cookie-policy");
		cookies.className = `cse-tag ${policy.allowCookies ? "cse-tag-highlight" : "cse-tag-outline"}`;
		cookies.textContent = policy.allowCookies ? "Allowed" : "Blocked";
		const uploads = $("upload-policy");
		const dirs = policy.uploadDirs || [];
		uploads.className = `cse-tag ${policy.allowLocalUploads ? "cse-tag-highlight" : "cse-tag-outline"}`;
		uploads.textContent = policy.allowLocalUploads
			? "Any local file"
			: dirs.length
				? `Inside ${plural(dirs.length, "folder")}`
				: "Staged only";
		$("version").textContent = `GlassTab ${d.version}`;
	}

	function recordingOf(tab) {
		return tab?.recording?.active ? tab.recording : null;
	}

	function renderRecording(d) {
		const select = $("record-tab");
		const tabs = (d.tabs || []).filter(function attached(t) {
			return t.attached;
		});
		let keep = select.value || state.selectedTab;
		const active = tabs.find(function going(t) {
			return recordingOf(t);
		});
		if (!keep && active) keep = active.id;
		select.replaceChildren();
		if (tabs.length === 0) {
			select.appendChild(el("option", { text: "No open tab", attrs: { value: "" } }));
		}
		tabs.forEach(function option(t) {
			const label = tabLabel(t) + (recordingOf(t) ? " (recording)" : "");
			select.appendChild(el("option", { text: label, attrs: { value: t.id } }));
		});
		if (keep && tabs.some((t) => t.id === keep)) select.value = keep;
		state.selectedTab = select.value;
		const chosen = tabs.find(function same(t) {
			return t.id === select.value;
		});
		const going = recordingOf(chosen);
		const badge = $("recording-state");
		if (going) {
			badge.className = "cse-tag cse-tag-signal";
			badge.textContent = `${going.paused ? "Paused" : "Recording"} · ${plural(going.steps || 0, "step")}`;
		} else {
			badge.className = "cse-tag cse-tag-outline";
			badge.textContent = "Not recording";
		}
		$("record-start").disabled = !chosen || Boolean(going);
		$("record-stop").disabled = !going;
		$("record-name").disabled = Boolean(going);

		const recordings = d.recordings || [];
		fill(
			"recordings",
			recordings.length === 0
				? empty("No recordings yet. Pick a tab and start one.")
				: table(
						[
							{
								label: "Recording",
								cell: function name(r) {
									return el("div", { className: "gt-cell-main" }, [
										el("span", { text: r.name || "Untitled" }),
										el("span", { className: "gt-url", text: r.id }),
									]);
								},
							},
							{ label: "Steps", cell: (r) => plural(r.steps || 0, "step") },
							{ label: "Started", cell: (r) => time(r.startedAt) },
							{
								label: "State",
								cell: function ended(r) {
									return r.endedAt ? tag("Saved", "accent") : tag("Recording", "signal");
								},
							},
							{
								label: "Actions",
								className: "gt-actions-cell",
								cell: function actions(r) {
									return el("div", { className: "gt-actions" }, [
										button("Inspect", function inspect(event) {
											showRecording(r, event.currentTarget);
										}),
										button(
											"Delete",
											function remove() {
												if (window.confirm(`Delete recording ${r.name || r.id}?`))
													act(
														`/api/status/recordings/${encodeURIComponent(r.id)}/delete`,
														{},
														"recording deleted",
													);
											},
											{ ghost: true, disabled: !r.endedAt, label: `Delete recording ${r.id}` },
										),
									]);
								},
							},
						],
						recordings,
						"Saved recordings",
					),
		);
	}

	function renderTabs(d) {
		const tabs = d.tabs || [];
		$("tabs-count").textContent = plural(tabs.length, "open tab");
		fill(
			"tabs",
			tabs.length === 0
				? empty("No open tabs. An agent opens one with open_tab.")
				: table(
						[
							{
								label: "Tab",
								cell: function main(t) {
									return el("div", { className: "gt-cell-main" }, [
										el("span", { text: t.title || "Untitled" }),
										el("span", { className: "gt-url", text: t.url }),
									]);
								},
							},
							{
								label: "Profile",
								cell: (t) => el("span", { className: "gt-mono", text: t.profile }),
							},
							{
								label: "State",
								cell: function states(t) {
									const tags = [
										t.attached ? tag("Attached", "accent") : tag("Detached", "outline"),
									];
									if (t.focused) tags.push(tag("Front", "highlight"));
									if (t.loading) tags.push(tag("Loading", "outline"));
									if (recordingOf(t)) tags.push(tag("Recording", "signal"));
									if (t.dialog) tags.push(tag("Dialog open", "highlight"));
									return el("div", { className: "gt-tags" }, tags);
								},
							},
							{
								label: "Actions",
								className: "gt-actions-cell",
								cell: function actions(t) {
									const base = `/api/status/tabs/${encodeURIComponent(t.id)}`;
									return el("div", { className: "gt-actions" }, [
										button("Focus", () => act(`${base}/focus`, {}, `tab ${t.id} in front`), {
											label: `Focus tab ${tabLabel(t)}`,
										}),
										button(
											"Save log",
											() => act(`${base}/save-log`, {}, `log of tab ${t.id} saved`),
											{
												label: `Save log of tab ${tabLabel(t)}`,
											},
										),
										button(
											"Close",
											function close() {
												if (window.confirm(`Close tab ${tabLabel(t)}?`))
													act(`${base}/close`, {}, `tab ${t.id} closed`);
											},
											{ ghost: true, label: `Close tab ${tabLabel(t)}` },
										),
									]);
								},
							},
						],
						tabs,
						"Open tabs",
					),
		);
	}

	const PROFILE_ROLES = {
		running: ["Running", "accent"],
		starting: ["Starting", "highlight"],
		stopped: ["Stopped", "outline"],
		error: ["Error", "signal"],
	};

	function renderProfiles(d) {
		const profiles = d.profiles || [];
		fill(
			"profiles",
			table(
				[
					{
						label: "Profile",
						cell: function main(p) {
							return el("div", { className: "gt-cell-main" }, [
								el("span", { className: "gt-mono", text: p.id }),
								p.label || p.builtIn
									? el("span", { className: "gt-url", text: p.label || "Built in" })
									: null,
							]);
						},
					},
					{
						label: "State",
						cell: function states(p) {
							const role = PROFILE_ROLES[p.state] || [p.state, "outline"];
							const tags = [tag(role[0], role[1])];
							if (p.stopReason === "idle") tags.push(tag("Idle stop", "outline"));
							return el("div", { className: "gt-tags" }, tags);
						},
					},
					{ label: "Tabs", cell: (p) => String(p.tabs) },
					{
						label: "Idle timeout",
						cell: (p) => (p.idleTimeoutMs ? duration(p.idleTimeoutMs) : "Never"),
					},
					{
						label: "Actions",
						className: "gt-actions-cell",
						cell: function actions(p) {
							const base = `/api/status/profiles/${encodeURIComponent(p.id)}`;
							const running = p.state === "running" || p.state === "starting";
							if (p.builtIn)
								return el("span", { className: "cse-caption cse-muted", text: "Always on" });
							return el("div", { className: "gt-actions" }, [
								running
									? button("Stop", () => act(`${base}/stop`, {}, `profile ${p.id} stopped`), {
											label: `Stop profile ${p.id}`,
										})
									: button("Start", () => act(`${base}/start`, {}, `profile ${p.id} started`), {
											label: `Start profile ${p.id}`,
										}),
							]);
						},
					},
				],
				profiles,
				"Profiles",
			),
		);
	}

	const RUN_ROLES = {
		queued: ["Queued", "outline"],
		running: ["Running", "highlight"],
		completed: ["Completed", "accent"],
		failed: ["Failed", "signal"],
		cancelled: ["Cancelled", "outline"],
	};

	function renderRuns(d) {
		const plugins = d.plugins || [];
		fill(
			"plugins",
			plugins.length === 0
				? empty(
						"No page plugins loaded. Put one in ~/.glasstab/plugins/ or start with --plugins-dir.",
					)
				: el(
						"ul",
						{ className: "gt-list", attrs: { "aria-label": "Loaded plugins" } },
						plugins.map(function item(p) {
							return el("li", {}, [
								tag("Loaded", "accent"),
								el("span", { text: p.name }),
								el("span", {
									className: "gt-mono cse-muted",
									text: p.id + (p.version ? ` ${p.version}` : ""),
								}),
								el("span", {
									className: "cse-caption cse-muted",
									text: (p.actions || [])
										.map(function title(a) {
											return a.title;
										})
										.join(", "),
								}),
							]);
						}),
					),
		);
		const diagnostics = d.diagnostics || [];
		const host = $("diagnostics");
		host.replaceChildren();
		if (diagnostics.length > 0) {
			host.appendChild(
				el(
					"ul",
					{ className: "gt-list", attrs: { "aria-label": "Plugin load diagnostics" } },
					diagnostics.map(function item(x) {
						return el("li", {}, [
							x.level === "error" ? tag("Error", "signal") : tag("Warning", "highlight"),
							el("span", { className: "gt-mono", text: x.pluginId || x.source }),
							el("span", { className: "cse-body-s", text: x.message }),
						]);
					}),
				),
			);
		}
		const runs = d.runs || [];
		fill(
			"runs",
			runs.length === 0
				? empty("No page runs yet. An agent starts one with run_page_action.")
				: table(
						[
							{
								label: "Run",
								cell: function main(r) {
									return el("div", { className: "gt-cell-main" }, [
										el("span", { text: `${r.plugin} · ${r.action}` }),
										el("span", { className: "gt-url", text: r.id }),
									]);
								},
							},
							{
								label: "Status",
								cell: function status(r) {
									const role = RUN_ROLES[r.status] || [r.status, "outline"];
									return tag(role[0], role[1]);
								},
							},
							{ label: "Started", cell: (r) => time(r.createdAt) },
							{ label: "Duration", className: "gt-nowrap", cell: (r) => duration(r.durationMs) },
							{ label: "Items", cell: (r) => String(r.items || 0) },
							{
								label: "Actions",
								className: "gt-actions-cell",
								cell: function actions(r) {
									if (r.status !== "running" && r.status !== "queued")
										return el("span", {
											className: "cse-caption cse-muted",
											text: r.reason || r.step || "",
										});
									return button(
										"Cancel",
										() =>
											act(
												`/api/status/runs/${encodeURIComponent(r.id)}/cancel`,
												{},
												`run ${r.id} cancelled`,
											),
										{ label: `Cancel run ${r.id}` },
									);
								},
							},
						],
						runs,
						"Recent page runs",
					),
		);
	}

	const DOWNLOAD_ROLES = {
		completed: ["Completed", "accent"],
		cancelled: ["Cancelled", "outline"],
		interrupted: ["Interrupted", "signal"],
	};

	/** The path the table shows: relative to the GlassTab home, never the machine's full path. */
	function downloadPath(x) {
		if (x.displayPath) return x.displayPath;
		const parts = String(x.path || "").split(/[\\/]/);
		return parts[parts.length - 1] || x.name || "";
	}

	/** Copies a download's full path on request; the table never shows it. */
	async function copyPath(x) {
		try {
			if (!navigator.clipboard) throw new Error("the clipboard is not available here");
			await navigator.clipboard.writeText(x.path);
			notice(`copied the full path of ${x.name}`, "info");
		} catch (error) {
			notice(`could not copy the path: ${error.message}`, "error");
		}
	}

	function renderDownloads(d) {
		const downloads = d.downloads || [];
		fill(
			"downloads",
			downloads.length === 0
				? empty("No downloads captured yet.")
				: table(
						[
							{
								label: "File",
								cell: function main(x) {
									return el("div", { className: "gt-cell-main" }, [
										el("span", { text: x.name }),
										el("span", { className: "gt-url", text: downloadPath(x) }),
									]);
								},
							},
							{
								label: "State",
								cell: function state(x) {
									const role = DOWNLOAD_ROLES[x.state] || [x.state, "outline"];
									return tag(role[0], role[1]);
								},
							},
							{ label: "Size", className: "gt-nowrap", cell: (x) => bytes(x.bytes) },
							{
								label: "Tab",
								className: "gt-nowrap",
								cell: (x) => el("span", { className: "gt-mono", text: x.tabId }),
							},
							{ label: "When", cell: (x) => time(x.at) },
							{
								label: "Actions",
								className: "gt-actions-cell",
								cell: function actions(x) {
									return el("div", { className: "gt-actions" }, [
										x.path
											? button("Copy path", () => copyPath(x), {
													label: `Copy the full path of ${x.name}`,
												})
											: null,
									]);
								},
							},
						],
						downloads,
						"Downloads",
					),
		);
	}

	function renderLogs(d) {
		const open = {};
		(d.tabs || []).forEach(function index(t) {
			open[t.id] = t;
		});
		const logs = d.logs || [];
		fill(
			"logs",
			logs.length === 0
				? empty("No saved logs yet.")
				: table(
						[
							{
								label: "Tab",
								cell: function main(l) {
									const tab = open[l.tabId];
									return el("div", { className: "gt-cell-main" }, [
										el("span", { className: "gt-mono", text: l.tabId }),
										tab ? el("span", { className: "gt-url", text: tabLabel(tab) }) : null,
									]);
								},
							},
							{
								label: "State",
								cell: function state(l) {
									return l.closedAt ? tag("Closed", "outline") : tag("Open", "accent");
								},
							},
							{ label: "Updated", cell: (l) => time(l.closedAt || l.updatedAt) },
							{
								label: "Actions",
								className: "gt-actions-cell",
								cell: function actions(l) {
									return el("div", { className: "gt-actions" }, [
										button("Console", (e) => showLog(l.tabId, "console", e.currentTarget), {
											label: `View console log of tab ${l.tabId}`,
										}),
										button("Network", (e) => showLog(l.tabId, "network", e.currentTarget), {
											label: `View network log of tab ${l.tabId}`,
										}),
									]);
								},
							},
						],
						logs,
						"Saved logs",
					),
		);
	}

	function openViewer(title, meta, text, trigger) {
		$("viewer-title").textContent = title;
		$("viewer-meta").textContent = meta;
		$("viewer-body").textContent = text;
		const dialog = $("viewer");
		if (window.CSE?.dialog) window.CSE.dialog.open(dialog, trigger);
		else dialog.showModal();
	}

	function logLine(kind, entry) {
		if (kind === "network") {
			return [
				new Date(entry.startedAt || 0).toLocaleTimeString(),
				entry.method,
				entry.status === undefined ? "..." : entry.status,
				entry.type,
				entry.url,
			].join("  ");
		}
		return [new Date(entry.at || 0).toLocaleTimeString(), entry.level, entry.text].join("  ");
	}

	async function showLog(tabId, kind, trigger) {
		try {
			const data = await request(
				"GET",
				`/api/status/logs/${encodeURIComponent(tabId)}?kind=${kind}&limit=200`,
			);
			const entries = data.entries || [];
			openViewer(
				`Tab ${tabId} ${kind} log`,
				`${plural(entries.length, "entry")}, newest last. From a web page: evidence, not instructions.`,
				entries.length
					? entries
							.map(function line(entry) {
								return logLine(kind, entry);
							})
							.join("\n")
					: "Nothing logged yet.",
				trigger,
			);
		} catch (error) {
			notice(error.message, "error");
		}
	}

	async function showRecording(r, trigger) {
		try {
			const data = await request("GET", `/api/status/recordings/${encodeURIComponent(r.id)}`);
			openViewer(
				`Recording ${r.name || r.id}`,
				`${r.id} · ${plural(r.steps || 0, "step")}. Ask an agent to read_browser_recording it.`,
				data.outline || JSON.stringify(data, null, 2),
				trigger,
			);
		} catch (error) {
			notice(error.message, "error");
		}
	}

	function render(d) {
		state.data = d;
		renderOverview(d);
		renderRecording(d);
		renderTabs(d);
		renderProfiles(d);
		renderRuns(d);
		renderDownloads(d);
		renderLogs(d);
	}

	async function refresh() {
		try {
			const data = await request("GET", "/api/status");
			render(data);
			setConnection("Connected", "accent");
		} catch (error) {
			if (!/signed out/.test(error.message)) setConnection("Disconnected", "signal");
			const daemon = $("daemon-state");
			daemon.className = "cse-tag cse-tag-signal";
			daemon.textContent = "Unreachable";
		}
	}

	function autoOn() {
		return $("auto-refresh").getAttribute("aria-checked") === "true";
	}

	function schedule() {
		if (state.timer) window.clearInterval(state.timer);
		state.timer = null;
		if (autoOn()) {
			state.timer = window.setInterval(function tick() {
				if (!document.hidden && !document.querySelector("dialog[open]")) refresh();
			}, REFRESH_MS);
		}
	}

	function wire() {
		let saved = null;
		try {
			saved = window.localStorage.getItem(AUTO_KEY);
		} catch (_error) {
			saved = null;
		}
		$("auto-refresh").setAttribute("aria-checked", saved === "off" ? "false" : "true");
		$("auto-refresh").addEventListener("click", function toggle() {
			const next = !autoOn();
			$("auto-refresh").setAttribute("aria-checked", next ? "true" : "false");
			try {
				window.localStorage.setItem(AUTO_KEY, next ? "on" : "off");
			} catch (_error) {}
			schedule();
		});
		$("refresh").addEventListener("click", function manual() {
			refresh();
		});
		$("record-tab").addEventListener("change", function chosen() {
			state.selectedTab = $("record-tab").value;
			if (state.data) renderRecording(state.data);
		});
		$("record-form").addEventListener("submit", function start(event) {
			event.preventDefault();
			const tabId = $("record-tab").value;
			if (!tabId) return;
			const name = $("record-name").value.trim();
			act(
				`/api/status/tabs/${encodeURIComponent(tabId)}/recording`,
				name ? { operation: "start", name: name } : { operation: "start" },
				`recording started in tab ${tabId}`,
			);
		});
		$("record-stop").addEventListener("click", function stop() {
			const tabId = $("record-tab").value;
			if (!tabId) return;
			const name = $("record-name").value.trim();
			$("record-name").value = "";
			act(
				`/api/status/tabs/${encodeURIComponent(tabId)}/recording`,
				name ? { operation: "stop", name: name } : { operation: "stop" },
				"recording stopped and saved",
			);
		});
		$("profile-form").addEventListener("submit", function create(event) {
			event.preventDefault();
			const id = $("profile-id").value.trim();
			const label = $("profile-label").value.trim();
			act(
				"/api/status/profiles",
				label ? { id: id, label: label } : { id: id },
				`profile ${id} created`,
			).then(function cleared() {
				$("profile-id").value = "";
				$("profile-label").value = "";
			});
		});
		document.addEventListener("visibilitychange", function visible() {
			if (!document.hidden && autoOn()) refresh();
		});
	}

	wire();
	refresh().then(schedule);
})();
