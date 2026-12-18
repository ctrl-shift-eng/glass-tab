# GlassTab

GlassTab is a local-first browser MCP server. It runs one persistent Chrome
for Testing window on your machine. You use that window with your own
signed-in accounts. Your coding agent inspects and drives the same tabs
through the `gtab` MCP server.

## Why GlassTab

Most browser tools for agents start a fresh, empty browser for each session
and close it at the end. GlassTab does the opposite:

- **One shared window.** Chrome runs detached from any agent session. You
  and the agent see the same tabs at the same time.
- **It stays open.** Chrome keeps running when an agent session ends, when
  the daemon restarts and when you reload plugins.
- **You sign in, by hand.** Your accounts live in Chrome profiles on your
  machine. The agent never asks for a password.
- **Stock Claude Code.** `glasstab setup-claude` registers a plain stdio MCP
  server. Every Claude Code session on the machine shares one daemon and one
  Chrome, with no token to copy.

## Requirements

- Node.js 22 or later.
- macOS (Apple silicon or Intel) or Linux (x64). On Linux arm64, point
  GlassTab at your own Chrome or Chromium with `--chrome`.
- A desktop session for the Chrome window. `--headless` runs Chrome with no
  window, for tests and servers.

## Quick start

GlassTab is not on the npm registry yet. Install it from source or from a
package tarball.

From source:

```sh
git clone https://github.com/ctrl-shift-eng/glass-tab.git
cd glass-tab
npm ci
npm run build
npm link
```

From a tarball made with `npm pack` in a built checkout:

```sh
npm install -g ./glasstab-0.1.0.tgz
```

Then:

```sh
glasstab install-browser   # download Chrome for Testing into ~/.glasstab/browser/
glasstab setup-claude      # register the gtab MCP server and install the skills
```

1. Open Claude Code. Ask it to use `gtab`, for example: "use gtab to open
   example.com and read the headings".
2. The first tool call starts the GlassTab daemon and its Chrome window.
   Nothing else needs to be started by hand.
3. Run `glasstab status --open` to see the daemon, its tabs, profiles and
   plugins on the local status page.

The [work laptop quick start](docs/quickstart-work-laptop.md) walks through
a full check, step by step.

## Commands

| Command                                                   | What it does                                                                                                                                                           |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `glasstab start [options]`                                | Start the daemon and its Chrome, detached. `--foreground` keeps the daemon in this terminal.                                                                           |
| `glasstab stop [--close-browser]`                         | Stop the daemon. Chrome keeps running unless you pass `--close-browser`.                                                                                               |
| `glasstab restart [options]`                              | Stop and start the daemon. Reloads plugins and keeps Chrome and its tabs open. With no options it reuses the last start's options.                                     |
| `glasstab status [--json] [--open]`                       | Show the daemon, its Chrome, tabs, profiles, policy and plugins. `--open` opens the status page. Exits 3 when the daemon is not running.                               |
| `glasstab install-browser [--force]`                      | Install Chrome for Testing into the GlassTab home.                                                                                                                     |
| `glasstab upgrade-browser`                                | Move to the newest stable Chrome for Testing build and allow existing profiles to open with it.                                                                        |
| `glasstab mcp [options]`                                  | The stdio MCP server for agents. Starts the daemon when none is running.                                                                                               |
| `glasstab upload <file>... [--tab <id> --selector <css>]` | Stage local files for a page's file input. Also takes `--ref`, `--nth`, `--name` and `--json`.                                                                         |
| `glasstab setup-claude [--dry-run]`                       | Register the `gtab` MCP server and the `gtab` and `page-plugin` skills with Claude Code. Also takes `--claude-config`, `--skills-dir`, `--bin`, `--home` and `--json`. |
| `glasstab --help`, `glasstab --version`                   | Show the help or the version.                                                                                                                                          |

`stop`, `status`, `install-browser`, `upgrade-browser` and `upload` also take
`--home <dir>`.

### Daemon options

`start`, `restart` and `mcp` take these options. Each one also has an
environment variable. A flag turns a permission on; so does its variable.

| Option                             | Environment variable                   | Default                                                                      |
| ---------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------- |
| `--home <dir>`                     | `GLASSTAB_HOME`                        | `~/.glasstab`                                                                |
| `--port <n>`                       | `GLASSTAB_PORT`                        | `4317` on `127.0.0.1` (`0`: any free port)                                   |
| `--chrome <path>`                  | `GLASSTAB_CHROME`                      | Managed Chrome for Testing, then Playwright's Chromium, then a fresh install |
| `--plugins-dir <dir>` (repeatable) | none                                   | Only `~/.glasstab/plugins/`                                                  |
| `--allow-cookies`                  | `GLASSTAB_ALLOW_COOKIES=1`             | Cookies blocked                                                              |
| `--allow-local-uploads`            | `GLASSTAB_ALLOW_LOCAL_UPLOADS=1`       | Host file paths blocked                                                      |
| `--upload-dir <dir>` (repeatable)  | `GLASSTAB_UPLOAD_DIRS` (`:`-separated) | None                                                                         |
| `--headless`                       | `GLASSTAB_HEADLESS=1`                  | A visible window                                                             |

Scripts on `glasstab/automation` also read `GLASSTAB_MCP_URL` and
`GLASSTAB_TOKEN`.

## What it can do

The `gtab` MCP server has 49 tools:

- **Tabs and windows.** List, open, focus and close tabs, set the window
  size, and get a link to the status page.
- **Read and act.** Accessibility snapshots with a ref per element,
  screenshots, page state, JavaScript evaluation, real mouse and keyboard
  input, navigation, dialogs, popups and frames, and raw DevTools protocol
  commands.
- **Console and network.** Console messages, network requests, and request
  and response bodies, with secrets masked. Per-tab logs on disk outlive the
  tab for 7 days.
- **Storage.** Read and write local storage, session storage, IndexedDB and
  Cache storage. Cookies only with `--allow-cookies`.
- **Files.** Downloads land in GlassTab's own folder and can be read back.
  Uploads take staged files or base64 bytes. Host file paths only with
  `--allow-local-uploads` or `--upload-dir`.
- **Recordings.** Record what a person does in a tab, with marks, step
  screenshots and request bodies, as the starting point for an automation.
- **Profiles.** Extra Chrome profiles, each with its own cookies, to be
  signed in as two accounts side by side.
- **Page plugins.** Your own ES modules that add site actions agents run
  with `run_page_action`. Their results are saved as items. GlassTab ships
  no site plugins. See the [plugin guide](docs/plugins.md).
- **Status page.** A local dashboard at `http://127.0.0.1:4317/status`.
  `glasstab status --open` and the `status_link` tool open it signed in.

## Security and privacy defaults

- The daemon listens on `127.0.0.1` only.
- Every MCP and API request needs the bearer token in `~/.glasstab/token`,
  a file only you can read (mode `0600`). The token is compared in
  constant time.
- Requests with a `Host` other than `127.0.0.1:<port>` or
  `localhost:<port>` are refused, as are browser requests from any other
  `Origin`.
- The status page signs in with a login derived from the token. The token
  itself never reaches a browser.
- Cookies are blocked by default, also through `browser_cdp`.
- Uploads from host file paths are blocked by default.
- Request and response bodies, recordings and addresses are masked for
  secrets. Password fields are never recorded and never screenshotted.
- The `Last Version` guard refuses to open a profile with a different
  Chrome build than the one that last opened it, so cookies are not lost
  silently. `glasstab upgrade-browser` records your consent to move forward.

The [architecture guide](docs/architecture.md) covers the full security
model.

## Documentation

- [Work laptop quick start](docs/quickstart-work-laptop.md)
- [Architecture](docs/architecture.md)
- [Page plugins](docs/plugins.md)
- [Example plugin](examples/hello-plugin/)

## License

GlassTab is published under the [MIT license](LICENSE). Copyright (c) 2026
Ctrl Shift Enterprises LLC.

A Ctrl Shift Engineering product · https://ctrlshift.engineering · Build Curious Things.
