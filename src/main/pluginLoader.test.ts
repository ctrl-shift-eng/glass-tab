import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { tempDir } from "./fakes.test.js";
import { discoverPlugins, exportedPlugin, loadPlugins, pluginFolders } from "./pluginLoader.js";
import { pluginsDir } from "./state.js";

const root = tempDir("loader");
after(root.done);

let n = 0;
function fresh(name: string): string {
	const dir = join(root.dir, `${name}-${n++}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** A plain ESM plugin module with one action. */
function pluginSource(id: string, extra = ""): string {
	return `export default {
	id: ${JSON.stringify(id)},
	name: ${JSON.stringify(`Plugin ${id}`)},
	actions: { go: { title: "Go", description: "Goes.", async run() { return { id: ${JSON.stringify(id)} }; } } },
	${extra}
};
`;
}

function write(path: string, text: string): string {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
	return path;
}

describe("finding plugins", () => {
	it("finds files and folders with an index, in name order, skipping hidden and node_modules", () => {
		const dir = fresh("find");
		write(join(dir, "b.mjs"), "");
		write(join(dir, "a.js"), "");
		write(join(dir, "c", "index.js"), "");
		write(join(dir, "c", "index.mjs"), "");
		write(join(dir, "d", "readme.txt"), "");
		write(join(dir, ".hidden.mjs"), "");
		write(join(dir, "node_modules", "index.mjs"), "");
		write(join(dir, "notes.md"), "");
		const found = discoverPlugins(dir);
		assert.deepEqual(found.modules, [
			join(dir, "a.js"),
			join(dir, "b.mjs"),
			join(dir, "c", "index.mjs"),
		]);
		assert.equal(found.diagnostics.length, 1);
		assert.equal(found.diagnostics[0]?.level, "warning");
		assert.match(found.diagnostics[0]?.message ?? "", /no index\.mjs or index\.js/);
	});

	it("reads <home>/plugins first, then each extra folder once", () => {
		assert.deepEqual(pluginFolders("/data", ["/extra", "/data/plugins", "/extra"]), [
			"/data/plugins",
			"/extra",
		]);
	});

	it("takes the default export, else the plugin export", () => {
		assert.equal(exportedPlugin({ default: 1, plugin: 2 }), 1);
		assert.equal(exportedPlugin({ plugin: 2 }), 2);
		assert.equal(exportedPlugin(null), undefined);
	});
});

describe("loading plugins", () => {
	it("loads zero plugins, with no diagnostics, from a home with no plugins folder or an empty one", async () => {
		const home = fresh("empty-home");
		const none = await loadPlugins({ home });
		assert.deepEqual(none.plugins, []);
		assert.deepEqual(none.diagnostics, []);
		mkdirSync(pluginsDir(home));
		const empty = await loadPlugins({ home });
		assert.deepEqual(empty.plugins, []);
		assert.deepEqual(empty.diagnostics, []);
	});

	it("loads plain ESM plugins from <home>/plugins and --plugins-dir", async () => {
		const home = fresh("home");
		write(join(pluginsDir(home), "alpha.mjs"), pluginSource("alpha"));
		const extra = fresh("extra");
		write(join(extra, "beta", "index.mjs"), pluginSource("beta"));
		write(
			join(extra, "gamma.mjs"),
			`export const plugin = ${pluginSource("gamma").replace("export default ", "").trim()}`,
		);
		const loaded = await loadPlugins({ home, pluginsDirs: [extra] });
		assert.deepEqual(
			loaded.plugins.map((p) => p.plugin.id),
			["alpha", "beta", "gamma"],
		);
		assert.deepEqual(loaded.diagnostics, []);
		assert.equal(loaded.plugins[1]?.manifest.source, join(extra, "beta", "index.mjs"));
		assert.equal(loaded.plugins[1]?.manifest.actions.go?.title, "Go");
		assert.deepEqual(await loaded.plugins[0]?.plugin.actions.go?.run({} as never, {}), {
			id: "alpha",
		});
	});

	it("isolates a plugin that throws, fails to parse, or is not sound, and loads the rest", async () => {
		const home = fresh("bad-home");
		const dir = pluginsDir(home);
		write(join(dir, "a-throws.mjs"), "throw new Error('boom at import');\n");
		write(join(dir, "b-syntax.mjs"), "export default {\n");
		write(join(dir, "c-unsound.mjs"), "export default { id: 'Unsound', actions: {} };\n");
		write(join(dir, "d-nothing.mjs"), "export const other = 1;\n");
		write(join(dir, "e-good.mjs"), pluginSource("good"));
		const loaded = await loadPlugins({ home });
		assert.deepEqual(
			loaded.plugins.map((p) => p.plugin.id),
			["good"],
		);
		const errors = loaded.diagnostics.filter((d) => d.level === "error");
		assert.equal(errors.length, 4);
		assert.equal(errors[0]?.source, join(dir, "a-throws.mjs"));
		assert.match(errors[0]?.message ?? "", /failed to load: boom at import/);
		assert.match(errors[1]?.message ?? "", /failed to load/);
		assert.match(errors[2]?.message ?? "", /not a sound plugin: id: lowercase/);
		assert.equal(errors[2]?.pluginId, "Unsound");
		assert.match(errors[3]?.message ?? "", /default export \(or `plugin` export\)/);
	});

	it("keeps the first plugin with an id and records each later one", async () => {
		const home = fresh("dup-home");
		write(join(pluginsDir(home), "same.mjs"), pluginSource("same", "version: 'home',"));
		const first = fresh("dup-a");
		write(join(first, "same", "index.mjs"), pluginSource("same", "version: 'a',"));
		const second = fresh("dup-b");
		write(join(second, "same.mjs"), pluginSource("same", "version: 'b',"));
		const loaded = await loadPlugins({ home, pluginsDirs: [first, second] });
		assert.equal(loaded.plugins.length, 1);
		assert.equal(loaded.plugins[0]?.plugin.version, "home");
		assert.deepEqual(
			loaded.diagnostics.map((d) => [d.level, d.pluginId, d.source]),
			[
				["error", "same", join(first, "same", "index.mjs")],
				["error", "same", join(second, "same.mjs")],
			],
		);
		assert.match(
			loaded.diagnostics[0]?.message ?? "",
			new RegExp(
				`already loaded from ${join(pluginsDir(home), "same.mjs").replace(/[.\\/]/g, "\\$&")}`,
			),
		);
		// The same folders in the other order: the other plugin wins, deterministically.
		const swapped = await loadPlugins({ home: fresh("no-home"), pluginsDirs: [second, first] });
		assert.equal(swapped.plugins[0]?.plugin.version, "b");
	});

	it("records a named plugins folder that is missing or not a folder", async () => {
		const home = fresh("missing-home");
		const file = write(join(home, "a-file"), "");
		const loaded = await loadPlugins({ home, pluginsDirs: [join(home, "nope"), file] });
		assert.deepEqual(
			loaded.diagnostics.map((d) => d.message),
			["the plugins folder does not exist", "not a folder"],
		);
	});

	it("gives up on a module that takes too long to load", async () => {
		const home = fresh("slow-home");
		write(join(pluginsDir(home), "slow.mjs"), pluginSource("slow"));
		write(join(pluginsDir(home), "z-fine.mjs"), pluginSource("fine"));
		const loaded = await loadPlugins({
			home,
			importTimeoutMs: 20,
			importModule(url) {
				return url.endsWith("slow.mjs") ? new Promise(() => {}) : import(url);
			},
		});
		assert.deepEqual(
			loaded.plugins.map((p) => p.plugin.id),
			["fine"],
		);
		assert.match(loaded.diagnostics[0]?.message ?? "", /did not finish loading within 0\.02s/);
	});
});
