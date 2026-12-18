# Quick start: verify GlassTab on a work laptop

This guide checks GlassTab v0.1 end to end on one laptop with stock Claude
Code. It needs nothing beyond Node.js and npm: no extra runtime, no network
tunnel and no remote machine. Each step says what you should see.

## Before you start

- macOS, or Linux x64 with a desktop session.
- Node.js 22 or later: `node --version`.
- Claude Code installed and signed in: `claude --version`.
- npm registry access, for GlassTab's two runtime dependencies
  (`@modelcontextprotocol/sdk` and `zod`).

## Install GlassTab

Pick one option.

### Option A: from a package tarball

On a machine with a built checkout, make the tarball:

```sh
cd glass-tab
npm ci
npm run build
npm pack            # writes glasstab-0.1.0.tgz
```

Copy `glasstab-0.1.0.tgz` to the laptop, then install it there:

```sh
npm install -g ./glasstab-0.1.0.tgz
```

### Option B: from the source repository

```sh
git clone https://github.com/ctrl-shift-eng/glass-tab.git
cd glass-tab
npm ci
npm run build
npm link
```

### Check the install

```sh
glasstab --version
```

You should see `GlassTab v0.1.0`.

## Step 1: a browser

```sh
glasstab install-browser
```

It downloads Google's Chrome for Testing into `~/.glasstab/browser/` and
prints its version and path. You need to do this only once.

You can skip this step when the laptop already has Playwright's Chromium
(`npx playwright install chromium`): GlassTab finds it in Playwright's
browser cache. To use another Chrome or Chromium build, pass its executable
with `--chrome <path>` or set `GLASSTAB_CHROME`.

## Step 2: register with Claude Code

```sh
glasstab setup-claude --dry-run   # optional: show what would change
glasstab setup-claude
```

It does two things:

- Adds a `gtab` entry to `mcpServers` in `~/.claude.json`: a stdio server
  that runs `glasstab mcp`. Every other key in the file is kept as it is.
- Copies the `gtab` and `page-plugin` skills into `~/.claude/skills/`.

Run `claude mcp list` to see `gtab` in the list.

## Step 3: verify with two Claude Code sessions

Open two terminals and start `claude` in each. Call them session 1 and
session 2.

### 3.1 One shared Chrome starts on its own

In session 1, ask:

> Use gtab to open https://example.com in a new tab.

The first tool call starts the GlassTab daemon and a Chrome for Testing
window. The tab opens in that window.

In session 2, ask:

> Use gtab to list the tabs.

Session 2 sees the same tab. Both sessions share one daemon and one Chrome.
Only one Chrome window appears, even if both sessions start at the same
moment: the daemon's startup lock lets one start win.

### 3.2 Navigate and read

In session 2, ask:

> Navigate that tab to https://example.org, then read a snapshot of it.

The window you see follows the navigation. The snapshot lists the page's
heading and link.

### 3.3 Storage, and the cookie block

In session 1, ask:

> Write the local storage key `glasstab-check` with the value `ok` on that
> tab, then read local storage back.

The read shows `glasstab-check`. Then ask:

> Read the cookies of that tab.

The tool answers with a `refused` error. Cookies are blocked unless you start GlassTab
with `--allow-cookies`.

### 3.4 Upload a local file

Open a page with a file input. In a session, ask the agent to open a tab on
any page with an `<input type="file">` and to tell you its tab id and the
input's CSS selector. Then, in a shell:

```sh
echo "hello from GlassTab" > /tmp/glasstab-check.txt
glasstab upload /tmp/glasstab-check.txt --tab <tabId> --selector 'input[type=file]'
```

The CLI reads the file, stages it with the daemon and gives it to the file
input. Without `--tab` and `--selector` it prints a `fileId` that the agent
passes to `upload_browser_files`.

### 3.5 The status page

```sh
glasstab status
glasstab status --open
```

The first command prints the daemon's pid, its MCP address, the Chrome in
use, the tabs, profiles, policy and plugins. The second opens the local
status page in your default browser, signed in.

### 3.6 Restart keeps Chrome open

```sh
glasstab restart
```

The daemon stops and starts again. The Chrome window and its tabs stay
open. In either Claude Code session, ask to list the tabs again: the next
tool call finds the new daemon on its own.

To stop the daemon and leave Chrome open, run `glasstab stop`. To quit
Chrome too, run `glasstab stop --close-browser`.

## Troubleshooting

**A profile refuses to open with a version message.** The `Last Version`
guard found that the profile was last opened by a different Chrome build.
Opening it with another build could drop its cookies. Run:

```sh
glasstab upgrade-browser
glasstab restart
```

`upgrade-browser` installs the newest stable Chrome for Testing and records
your consent for the existing profiles to move forward. A profile last
opened by a newer build never opens with an older one: point `--chrome` at
that build or a newer one.

**No Chrome found.** Run `glasstab install-browser`, pass `--chrome <path>`,
or set `GLASSTAB_CHROME`.

**Linux: the window does not come to the front.** Focusing a tab raises the
window with `xdotool` when it is installed. Without it, the tab still comes
to the front of its own window. `xdotool` is optional.

**The agent needs cookies.** Start GlassTab with cookie access, for this
run and later restarts:

```sh
glasstab restart --allow-cookies
```

A cookie is a login. Turn this on only when you trust the task.

**The agent needs files from a folder on disk.** Allow uploads from that
folder only:

```sh
glasstab restart --upload-dir ~/Documents/upload-me
```

`--upload-dir` is repeatable. `--allow-local-uploads` allows any local file.

`glasstab restart` with options starts the daemon with exactly those
options, not added to the last ones. Pass every option you want, for
example `glasstab restart --allow-cookies --upload-dir ~/Documents/upload-me`.
The daemon saves them in `~/.glasstab/daemon.json`, so a later
`glasstab restart` with no options keeps them.

**Something else.** `glasstab status` shows diagnostics. The daemon's log is
`~/.glasstab/logs/daemon.log`.

A Ctrl Shift Engineering product · https://ctrlshift.engineering · Build Curious Things.
