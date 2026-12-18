# Page plugins

A page plugin teaches GlassTab one site. It is a plain ES module that offers
actions. An agent runs an action on a tab with `run_page_action`. The action
drives the tab with real input, reads the page and saves what it finds as
items in GlassTab's item store.

GlassTab ships no site plugins. Every plugin it loads is one you wrote or
chose to install.

## How plugins load

At start, the daemon loads plugins from `~/.glasstab/plugins/` (or
`<home>/plugins/`) and then from each `--plugins-dir <dir>`, in the order
given. In each folder, sorted by name, a plugin is either:

- `<name>.mjs` or `<name>.js`: a plugin in one file, or
- `<name>/index.mjs` or `<name>/index.js`: a plugin in a folder of its own
  (`index.mjs` first).

Hidden entries and `node_modules` are skipped. The module's default export,
or else its named `plugin` export, is the plugin.

Loading is isolated. A module that throws on import, takes longer than 10
seconds to load or exports no sound plugin is left out. The other plugins
and the daemon go on. A diagnostic says why: `list_page_actions` answers
`diagnostics`, and `glasstab status` prints them. When two plugins share an
id, the first one loaded wins and a diagnostic names both.

Plugins run in the daemon's Node.js process. Install only plugins you trust.

### Reload without closing Chrome

```sh
glasstab restart
```

`restart` stops the daemon and starts it again, which loads every plugin
again. Chrome and its tabs stay open, and the tabs keep their ids.

### Signing in is the person's job

A plugin never signs in and never handles passwords. When a site needs an
account, the person signs in by hand in the GlassTab window, in the profile
the plugin runs in. A run then acts as that profile is signed in. Use extra
profiles (`create_profile`) to run as a second account.

## The contract

The published types are in the `glasstab/plugin` module. It has no runtime
dependencies.

| Export                 | What it is                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `PagePlugin`           | The plugin: `id`, `name`, optional `description`, `version`, `matches`, `home` and `pageCap`, and its `actions`. |
| `PluginAction`         | One action: `title`, `description`, optional `input` and `keepTabOpen`, and `run(context, input)`.               |
| `PluginActionContext`  | What `run` gets: the tab, its page, real input, the item store, state, progress and an abort signal.             |
| `definePlugin(plugin)` | Types a plugin for TypeScript authors. At run time it returns the plugin as it is.                               |
| `PluginManifest`       | A plugin as GlassTab describes it: everything but the handlers, plus the module it came from.                    |
| `CapturedItemInput`    | What `context.items.save` takes.                                                                                 |
| `PLUGIN_API_VERSION`   | The contract's version, `1`. GlassTab raises it on a breaking change.                                            |

It also exports the supporting types: `UrlPattern`, `InputField`,
`InputSchema`, `ImageRef`, `ItemKind`, `ItemFileInput`, `SavedItem`,
`Target`, `Locator`, `Downloaded`, `PageActor`, `PluginState` and
`PluginRunResult`.

### `PagePlugin`

- `id`: lowercase letters, digits and `-`, starting with a letter, at most
  32 characters. `local` and `glasstab` are reserved.
- `name`: the site or tool as people name it.
- `matches`: the pages it runs on. Each pattern has `hosts` (exact names, or
  `*.example.com` for subdomains), an optional `path` glob (`*` is any run of
  characters but `/`) and `schemes` (default `https` only; add `http` for a
  local development server). None: any http or https page.
- `home`: where a tab opened for a run starts. None: its actions need a tab
  already on the site.
- `pageCap`: runs at once per profile. Default 1, at most 8. Later runs wait
  their turn.
- `actions`: at least one. Names are lowercase letters, digits and `_`,
  starting with a letter.

### `PluginAction`

- `input.fields`: each is `string`, `number`, `boolean` or `images` (each
  image is `{ imageId }`, an image item from `list_items` or `keep_image`).
  `input.required` lists the fields an agent must give. GlassTab checks the
  input before a run starts.
- `keepTabOpen`: `true` when the page goes on working after the action
  returns. Otherwise a tab the run opened closes when the run completes. A
  failed run's tab always stays open for a person to look at.
- `run(context, input)` returns plain JSON: `{ items, note, ... }`. Throw an
  `Error` with a clear message to fail the run.

### `PluginActionContext`

- `plugin`, `action`, `runId`, `tabId`, `profile`, `url()` and `title()`.
- `page.evaluate(expression)`: runs an expression in the plugin's isolated
  world of the page. The page's own scripts cannot see it. The value comes
  back as JSON.
- `page.snapshot()`: the page's accessibility outline.
- `act`: real input, where each call waits for its effect: `goto`, `click`,
  `fill`, `upload`, `waitFor` and `download`. A target is `{ role, name }`,
  `{ text }`, `{ testId }` or `{ css }`, or a list of them tried in order.
- `items.save(item)`: saves a `CapturedItemInput` under the plugin in the
  item store and answers the `SavedItem`, whose `id` is
  `<plugin>/<collection>/<item>`.
- `state`: JSON kept between runs, per profile (`load()`, `save(value)`).
- `progress(step, label)`: names the step the run is on. A failed run names
  the step it failed in.
- `log(line)`: a line in the daemon's log (`<home>/logs/daemon.log` for a detached daemon), prefixed with the plugin id.
- `signal`: aborted when the run is cancelled or times out. Stop before the
  next step.

## Walkthrough: `examples/hello-plugin`

[`examples/hello-plugin/index.mjs`](../examples/hello-plugin/index.mjs) is
the smallest working plugin. It is plain ESM with no build step and no
imports. Its one action, `collect_headings`, reads the tab's title, its h1
to h3 headings and a short summary, and saves them as an item.

The plugin is typed with a JSDoc line, so editors show the published types:

```js
/** @type {import("glasstab/plugin").PagePlugin} */
const plugin = {
	id: "hello-plugin",
	name: "Hello plugin",
	// No `matches`: it runs on any http or https page.
	actions: {
		collect_headings: {
			title: "Collect headings",
			description: "Reads the tab's title, its h1 to h3 headings and a short summary, ...",
			input: {
				fields: {
					url: { type: "string", title: "Address to open first", maxLength: 2000 },
					maxHeadings: {
						type: "number",
						title: "Most headings to keep",
						minimum: 1,
						maximum: 200,
						default: 50,
					},
				},
			},
			async run(context, input) {
				// ...
			},
		},
	},
};

export default plugin;
```

Its `run` takes four steps, each announced with `context.progress`:

1. When `input.url` is given, `context.act.goto(input.url)`.
2. `context.act.waitFor({ css: "body" }, 10_000)` waits for the page.
3. `context.page.evaluate(...)` reads the title, headings and summary in the
   isolated world. It never changes the page.
4. `context.items.save(...)` saves `summary.md` and `page.json` in the
   `pages` collection, then the action returns `{ items: [saved.id], ... }`.

It checks `context.signal.aborted` before saving, so a cancelled run stops
cleanly.

### Try it

From a GlassTab checkout, load the examples folder for this run:

```sh
glasstab restart --plugins-dir ./examples
```

Or install it for every run:

```sh
mkdir -p ~/.glasstab/plugins
cp -R examples/hello-plugin ~/.glasstab/plugins/hello-plugin
glasstab restart
```

`glasstab restart` with options uses only the options you give. Repeat any
others you started with, such as `--allow-cookies`.

Then ask your agent:

> Use gtab to list the page actions, then run the hello-plugin action
> collect_headings on a new tab with url https://example.com, wait for the
> run and read the item it saved.

The agent calls `list_page_actions`, `run_page_action`, `wait_page_run` and
`read_item`. If the plugin did not load, `list_page_actions` answers why in
`diagnostics`.

### The edit loop

1. Edit `~/.glasstab/plugins/<id>/index.mjs`.
2. `glasstab restart`.
3. Run the action again. A failed run's `reason` names the step; its tab is
   still open to look at.

The bundled `page-plugin` skill, installed by `glasstab setup-claude`, walks
an agent through writing a plugin from a recording
(`record_browser_actions`, `read_browser_recording`).

### TypeScript plugins

Type a plugin with `definePlugin` for inference, then compile it to an
`.mjs` or `.js` file in the plugins folder. GlassTab loads JavaScript only.

```ts
import { definePlugin } from "glasstab/plugin";

export default definePlugin({
	id: "example-site",
	name: "Example site",
	matches: [{ hosts: ["example.com"] }],
	home: "https://example.com/",
	actions: {
		save_title: {
			title: "Save the title",
			description: "Reads the page title and saves it as an item.",
			async run(context) {
				const title = String(await context.page.evaluate("document.title"));
				const saved = await context.items.save({
					kind: "files",
					title,
					files: [{ path: "title.txt", text: `${title}\n` }],
				});
				return { items: [saved.id] };
			},
		},
	},
});
```

## Standalone scripts: `glasstab/automation`

For a one-off automation, write a Node.js script instead of a plugin. The
`glasstab/automation` module drives a tab of the running daemon over its MCP
endpoint, with real input, signed in as the tab's profile is. It has no
dependencies beyond Node.js 22. You can also copy its single source file,
`automation/glasstab-browser.ts`, next to your script.

```js
import { connectGlassTab } from "glasstab/automation";

const browser = await connectGlassTab({ tab: process.argv[2] });
await browser.goto("https://example.com/search");
await browser.fill({ label: "Search" }, "glass");
await browser.click({ role: "button", name: "Search" });
await browser.waitFor({ text: "Results", timeoutMs: 60_000 });
```

- `connectGlassTab({ tab, url?, token?, log?, env? })` connects to a tab,
  checks that it answers and returns a `GlassTabBrowser`.
- The address is `GLASSTAB_MCP_URL`, else the running daemon's port from
  `<home>/server.json`. The token is `GLASSTAB_TOKEN`, else `<home>/token`.
  The home folder is `GLASSTAB_HOME`, else `~/.glasstab`. The token is read,
  never printed.
- `GlassTabBrowser` has `goto`, `reload`, `back`, `click`, `dblclick`,
  `rightclick`, `hover`, `fill`, `type`, `press`, `select`, `check`,
  `uncheck`, `scroll`, `upload`, `waitFor`, `waitForDownload`, `snapshot`,
  `find` and `call` (any `gtab` tool by name).
- A `Locator` finds an element the way a recording describes it: `role` and
  `name` first, then `label`, `text`, `testId`, `css` or a snapshot `ref`.
- A step that cannot go on throws a `GlassTabError` with what the page
  showed.

A recording (`read_browser_recording`) is the usual starting point for both
a plugin and a script.

## Keep plugins private

Keep site-specific plugins, recordings, saved bodies and items out of public
repositories. They describe your accounts and the sites you use.

A Ctrl Shift Engineering product · https://ctrlshift.engineering · Build Curious Things.
