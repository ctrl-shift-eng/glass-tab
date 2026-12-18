# hello-plugin

A minimal GlassTab page plugin. Its one action, `collect_headings`, reads the
tab it runs on (the page title, its h1 to h3 headings and a short summary) and
saves them to the item store as `summary.md` and `page.json`.

GlassTab never loads this example on its own. GlassTab ships no built-in site
plugins.

## Try it

Load it for one run of GlassTab with `--plugins-dir`, pointed at the folder
that holds this one:

```sh
glasstab restart --plugins-dir ./examples
```

Or install it for every run by copying the folder into your plugins folder:

```sh
mkdir -p ~/.glasstab/plugins
cp -R examples/hello-plugin ~/.glasstab/plugins/hello-plugin
glasstab restart
```

Then ask your agent to run the `hello-plugin` action `collect_headings` on a
tab. It returns the id of the saved item, which `read_item` opens.

## How it is built

- `index.mjs` is plain ESM with no build step and no imports. Its default
  export is the plugin.
- The JSDoc line `@type {import("glasstab/plugin").PagePlugin}` gives editors
  the published plugin types.
- The action reads the page with `context.page.evaluate`, which runs in an
  isolated world the page's own scripts cannot see.
- It drives the tab with `context.act` (`goto`, `waitFor`) and saves with
  `context.items.save`.
- It reports each step with `context.progress`, so the run shows where it is.
