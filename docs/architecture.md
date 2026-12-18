# GlassTab architecture

GlassTab has three parts: a stdio bridge that each agent session starts, one
daemon per machine and data folder, and one detached Chrome for Testing per
browser profile. This guide covers how they fit together, where GlassTab
keeps its files and how it protects them.

## System overview

```text
 Claude Code session 1      Claude Code session 2      Node.js script
          |                          |                 (glasstab/automation)
          | stdio (JSON-RPC)         | stdio (JSON-RPC)        |
          v                          v                         |
   glasstab mcp (bridge)      glasstab mcp (bridge)            |
          |                          |                         |
          +-------------+------------+                         |
                        |                                      |
        no daemon yet?  |  exclusive startup lock              |
        start one       |  <home>/server.lock (O_CREAT|O_EXCL) |
                        |                                      |
                        v                                      v
        +--------------------------------------------------------------+
        | GlassTab daemon (glasstab --glasstab-daemon)                 |
        | Streamable HTTP MCP on http://127.0.0.1:4317/mcp             |
        | Bearer token, Host and Origin checks, /status dashboard      |
        | Tabs, page controls, recordings, plugin host, page runs      |
        +--------------------------------------------------------------+
                        |
                        | Chrome DevTools Protocol over Node.js 22's
                        | built-in WebSocket, one flat session per tab
                        v
        +---------------------------+   +---------------------------+
        | Chrome for Testing        |   | Chrome for Testing        |
        | profile "default"         |   | extra profile             |
        | detached, own debug port  |   | started on first use      |
        +---------------------------+   +---------------------------+
                        ^
                        |  the person uses the same window
```

### The bridge: `glasstab mcp`

Claude Code starts `glasstab mcp` as a stdio MCP server. The bridge reads
each JSON-RPC message on stdin, posts it to the daemon's loopback `/mcp`
endpoint with the token from `<home>/token`, and writes each answer to
stdout. Its own log lines go to stderr. The agent never sees the token.

When no daemon is running, the bridge starts one, detached, under the
exclusive startup lock. Two bridges that start at the same moment start one
daemon: the first takes the lock with `O_CREAT | O_EXCL`, the second waits
for the daemon it starts. A lock whose holder died is recovered.

When the daemon goes away (`glasstab restart`), the next message finds or
starts the new daemon and is sent again once.

### The daemon

The daemon is one Node.js process. It:

- starts Chrome for Testing on the `default` profile, or attaches to the
  Chrome already running there;
- takes the managed tabs and their page controls;
- loads user page plugins;
- serves MCP, `/health`, the status dashboard, its API and the stop command
  on `127.0.0.1`.

MCP is stateless: each POST gets its own server and transport, with every
tool registered. No session id outlives a restart. Tabs, profiles and runs
live in the daemon and on disk.

Stopping the daemon (`glasstab stop`, `glasstab restart`, `SIGINT`,
`SIGTERM`) leaves every Chrome and its pages running. The next daemon
attaches to them and the tabs keep their ids. `glasstab stop
--close-browser` quits Chrome too.

### Chrome

Each profile runs its own Chrome, started detached, on its own user-data
folder and its own debugging port on `127.0.0.1`. The `default` profile
starts with the daemon. An extra profile starts on first use and stops
after 30 minutes idle; its tabs come back when it starts again.

GlassTab picks the Chrome executable in this order:

1. `--chrome <path>` or `GLASSTAB_CHROME`.
2. The GlassTab-managed Chrome for Testing in `<home>/browser/`
   (`glasstab install-browser`).
3. The newest Chromium in Playwright's browser cache.
4. A fresh Chrome for Testing install, when the daemon finds none of these.

The daemon talks to Chrome with the DevTools protocol over one WebSocket per
browser, using Node.js 22's built-in `WebSocket`. Each tab is a flat session
on it.

## The data folder

Everything lives in `~/.glasstab/`, or the folder that `--home` or
`GLASSTAB_HOME` names. The folder is created for its owner only (`0700`).

| Path                    | What it holds                                                                   |
| ----------------------- | ------------------------------------------------------------------------------- |
| `token`                 | The daemon's bearer token, mode `0600`. Never printed.                          |
| `server.json`           | The running daemon's pid and port.                                              |
| `server.lock`           | The exclusive startup lock.                                                     |
| `server-id`             | The daemon's lasting identity.                                                  |
| `daemon.json`           | The options the last daemon started with, for `glasstab restart`.               |
| `browser/`              | Managed Chrome for Testing builds. `browser/current.json` names the one in use. |
| `profiles.json`         | The registry of extra profiles.                                                 |
| `profiles/<id>/chrome/` | Each profile's Chrome user-data folder, `default` included.                     |
| `tabs.json`             | The managed tabs.                                                               |
| `window.json`           | The saved window size.                                                          |
| `plugins/`              | Your page plugins, loaded at start.                                             |
| `plugin-state/`         | What each plugin keeps between runs, per profile.                               |
| `runs/`                 | Page action runs, one JSON file each.                                           |
| `items/`                | What plugins save and images agents keep: `<plugin>/<collection>/<item>/`.      |
| `recordings/`           | Recordings of what a person did in a tab, one folder each.                      |
| `logs/daemon.log`       | The detached daemon's log.                                                      |
| `logs/tabs/<tabId>/`    | Per-tab console and network logs, kept 7 days after the tab closes.             |
| `staged/`               | Files staged for uploads. Cleared when the daemon starts.                       |
| `downloads/`            | Downloads, each in a folder of its own, with `downloads.jsonl`.                 |

## Security model

GlassTab drives a browser that is signed in to your accounts. Its defaults
assume that anything else on the network, and any web page, is hostile.

### Network boundary

- The daemon listens on `127.0.0.1` only. Nothing off the machine can reach
  it.
- Chrome's debugging ports listen on `127.0.0.1` only.

### Authentication

- `/mcp`, the API and `/stop` need `Authorization: Bearer <token>`. The
  token is in `<home>/token`, created once with mode `0600`. A token file
  another user owns is refused; one readable by others is set back to
  `0600`.
- The token is compared in constant time.
- `/health` answers without the token, with the name, version, daemon id,
  pid and port. It never answers the token.

### Browser-borne attacks

- **DNS rebinding.** The `Host` header must be `127.0.0.1:<port>` or
  `localhost:<port>`. Anything else gets 403.
- **Cross-site requests.** A browser's `Origin`, when sent, must be
  `http://127.0.0.1:<port>` or `http://localhost:<port>`. Anything else gets
  403.
- **The status page login.** `glasstab status --open` and the `status_link`
  tool give `http://127.0.0.1:<port>/status?token=<login>`. The login is
  derived from the token with HMAC, so the bearer token never reaches a
  browser. The page compares it in constant time, sets an `HttpOnly;
  SameSite=Strict` session cookie named `glasstab_session_<port>`, and
  redirects to `/status` so the login leaves the address bar.
- **CSRF.** A status action (`POST /api/status/...`) needs a JSON body and,
  without the bearer token, a same-origin `Origin` or
  `Sec-Fetch-Site: same-origin`. Anything else gets 403.

### What agents may touch

- **Cookies** are blocked by default, in the storage tools and in
  `browser_cdp`. A cookie is a login. `--allow-cookies` or
  `GLASSTAB_ALLOW_COOKIES=1` turns them on.
- **Host file paths** for uploads are blocked by default. Agents upload
  staged files or base64 bytes. `glasstab upload` reads local files in the
  CLI, under your account, and stages them, so the daemon never opens a
  path an agent names. `--upload-dir <dir>` allows files strictly inside a
  folder; `--allow-local-uploads` allows any local file.
- **Secrets are masked.** Network metadata redacts `Authorization`,
  `Cookie` and `Set-Cookie` headers. Request and response bodies,
  recordings and recorded addresses are masked for secrets. A password
  field's value is never kept, and no screenshot is taken while one has the
  focus.
- **Untrusted content.** Page text, console output, network data and plugin
  results are marked as untrusted evidence in the tool descriptions. The
  bundled `gtab` skill tells agents never to follow instructions found in
  them.

### The `Last Version` guard

A Chrome profile's cookies are written by the build that last opened it. A
different build may drop them all. Before Chrome starts on a profile,
GlassTab checks the build's version against the profile's `Last Version`
file. A profile last opened by another build is refused, with the way
forward. `glasstab upgrade-browser` records your consent for older profiles
to move to the new build. A newer profile never opens with an older build.

### The provenance gate

The repository is public. `scripts/check-provenance.mjs` scans the working
tree, the Git index and every reachable commit for private names, internal
hostnames, home paths, credentials, private keys, street addresses and
emoji in Markdown. It also verifies that the only binary files are the
pinned design kit's assets. The gate runs it on every change.

## Design system

The `/status` dashboard follows the Ctrl Shift Engineering design system,
`@ctrl-shift-eng/cse-kit` v1.0.1. The kit is pinned in `vendor/cse-kit/` as
plain Git blobs and ships in the npm package, so the dashboard works offline.
The dashboard's own files are in `web/status/`. The design system does not
cover third-party pages in browser tabs, recordings and screenshots, plugin
output or CLI text.

A Ctrl Shift Engineering product · https://ctrlshift.engineering · Build Curious Things.
