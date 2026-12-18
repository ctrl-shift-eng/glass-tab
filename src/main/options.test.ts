import assert from "node:assert/strict";
import { isAbsolute, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { tempDir } from "./fakes.test.js";
import {
	daemonArgs,
	hasDaemonOptions,
	optionsFile,
	parseDaemonOptions,
	readDaemonArgs,
	splitFlags,
	UsageError,
	writeDaemonOptions,
} from "./options.js";

const root = tempDir("options");
after(root.done);

describe("parseDaemonOptions", () => {
	it("defaults: port 4317, the home from GLASSTAB_HOME, nothing allowed", () => {
		const home = join(root.dir, "h");
		const options = parseDaemonOptions([], { GLASSTAB_HOME: home });
		assert.deepEqual(options, {
			home,
			port: 4317,
			pluginsDirs: [],
			policy: { allowCookies: false, allowLocalUploads: false, uploadDirs: [] },
			headless: false,
			foreground: false,
		});
	});

	it("reads every flag, = forms included, and flags win over the environment", () => {
		const options = parseDaemonOptions(
			[
				"--port=0",
				"--home",
				"rel/home",
				"--chrome",
				"/opt/chrome",
				"--plugins-dir",
				"a",
				"--plugins-dir=b",
				"--allow-cookies",
				"--upload-dir",
				"up",
				"--headless",
				"--foreground",
			],
			{ GLASSTAB_PORT: "5000", GLASSTAB_HOME: "/elsewhere" },
		);
		assert.equal(options.port, 0);
		assert.equal(options.home, resolve("rel/home"));
		assert.equal(options.chrome, "/opt/chrome");
		assert.deepEqual(options.pluginsDirs, [resolve("a"), resolve("b")]);
		assert.deepEqual(options.policy, {
			allowCookies: true,
			allowLocalUploads: false,
			uploadDirs: [resolve("up")],
		});
		assert.equal(options.headless, true);
		assert.equal(options.foreground, true);
	});

	it("reads the GLASSTAB_ variables", () => {
		const options = parseDaemonOptions([], {
			GLASSTAB_HOME: "/h",
			GLASSTAB_PORT: "0",
			GLASSTAB_ALLOW_COOKIES: "1",
			GLASSTAB_ALLOW_LOCAL_UPLOADS: "true",
			GLASSTAB_HEADLESS: "yes",
		});
		assert.equal(options.port, 0);
		assert.equal(options.policy.allowCookies, true);
		assert.equal(options.policy.allowLocalUploads, true);
		assert.equal(options.headless, true);
	});

	it("resolves GLASSTAB_UPLOAD_DIRS to absolute directories, once each", () => {
		const options = parseDaemonOptions(["--upload-dir", "up"], {
			GLASSTAB_UPLOAD_DIRS: ["up", "rel/dir", "/abs/dir", "./rel/dir"].join(":"),
		});
		assert.deepEqual(options.policy.uploadDirs, [
			resolve("up"),
			resolve("rel/dir"),
			resolve("/abs/dir"),
		]);
		for (const dir of options.policy.uploadDirs) assert.ok(isAbsolute(dir), dir);
		// What daemon.json keeps reads back the same from any working directory.
		assert.deepEqual(
			parseDaemonOptions(daemonArgs(options), {}).policy.uploadDirs,
			options.policy.uploadDirs,
		);
	});

	it("refuses bad ports, missing values and unknown options, unless rest takes them", () => {
		for (const args of [
			["--port", "99999"],
			["--port", "x"],
			["--port=-1"],
			["--home"],
			["--nope"],
		])
			assert.throws(() => parseDaemonOptions(args, { GLASSTAB_HOME: "/h" }), UsageError);
		assert.throws(() => parseDaemonOptions([], { GLASSTAB_PORT: "http" }), /GLASSTAB_PORT/);
		const rest: Array<string> = [];
		parseDaemonOptions(["--close-browser", "--headless", "file"], { GLASSTAB_HOME: "/h" }, rest);
		assert.deepEqual(rest, ["--close-browser", "file"]);
	});
});

describe("daemon arguments", () => {
	it("splits --flag=value", () => {
		assert.deepEqual(splitFlags(["--port=0", "-x=1", "--a", "b=c"]), [
			"--port",
			"0",
			"-x=1",
			"--a",
			"b=c",
		]);
	});

	it("knows which arguments name daemon options; --home and --foreground alone do not", () => {
		assert.equal(hasDaemonOptions(["--home", "/h", "--foreground"]), false);
		assert.equal(hasDaemonOptions(["--headless"]), true);
		assert.equal(hasDaemonOptions(["--port=0"]), true);
		assert.equal(hasDaemonOptions(["--allow-local-uploads"]), true);
	});

	it("round-trips through daemonArgs, and keeps them in daemon.json for restart", () => {
		const home = join(root.dir, "kept");
		const options = parseDaemonOptions(
			["--home", home, "--port", "0", "--plugins-dir", "p", "--allow-local-uploads", "--headless"],
			{},
		);
		assert.deepEqual(parseDaemonOptions(daemonArgs(options), {}), options);
		assert.equal(readDaemonArgs(home), null);
		writeDaemonOptions(options);
		assert.equal(optionsFile(home), join(home, "daemon.json"));
		assert.deepEqual(readDaemonArgs(home), daemonArgs(options));
		assert.ok(!daemonArgs(options).includes("--foreground"));
	});
});
