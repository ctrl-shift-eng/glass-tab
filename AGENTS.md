Mode: cse
Workflow: trunk
Visibility: public

# GlassTab

This is ctrl-shift-eng/glass-tab, a public open-source project under the MIT
license. GlassTab is a local-first browser MCP server: it runs a persistent
Chrome for Testing window that a person uses while an agent inspects and
controls the same tabs. The npm package and the CLI are both `glasstab`.
`gtab` is only the trigger name for the MCP server and the agent skill.

## Release rules

This public repository takes intentional releases only. Never start feature
work here directly. A change needs explicit maintainer approval, recorded as
`Target repo approved by Bryan: ctrl-shift-eng/glass-tab (Forgejo + GitHub, public, <date>)`.
Without that record, stop before the first change.

Push identical commits on `main` to Forgejo (`origin`) and public GitHub
(`github`). Use plain Git blobs only. Never use Git LFS, not even for the
vendored design kit.

## Provenance hygiene

- Every file and every commit is public. Never commit internal hostnames,
  private network names or URLs, personal home paths, secrets, tokens,
  credentials, street addresses or ZIP codes, even in examples, tests or
  commit messages.
- Commit author and committer emails must be the public company address or a
  GitHub noreply address.
- Keep site-specific plugins, recordings, screenshots, browser profiles and
  downloads out of Git. Use synthetic data in tests and examples.
- No binary files, except the pinned design kit assets that
  `scripts/check-provenance.mjs` verifies against the kit's manifest and lock.
- No emoji in Markdown.
- `node scripts/check-provenance.mjs --root . --self-test` scans the worktree,
  the Git index and every reachable commit. Run it again before any push to
  public GitHub.

## Code style

- Node.js 22 or later, TypeScript in `src/`, compiled to `dist/` with `tsc`.
  No Bun-only APIs. Use built-in `fetch`, `WebSocket` and `node:test`.
- Biome formats and lints (`npm run lint`). Tabs, 100-column lines.
- Prefer function declarations over arrow-function constants.
- Write array types as `Array<Type>`.
- Use `unknown` over `any`, and narrow it.
- Tests are `src/**/*.test.ts` and `automation/*.test.ts`. They compile to `.test-dist/` and run with
  `node --test`. They never ship in `dist/`.
- Scripts in `scripts/` are zero-dependency Node ESM (`.mjs`).

## Gates

- Light gate, once per phase and per fix round: `npm run gate:light`
  (lint, build, typecheck, tests, `cse-kit check vendor/cse-kit`,
  `cse-kit lint web/status`, provenance).
- Full gate, once before review and push: `npm run gate` (the light gate, plus
  smoke tests and an `npm pack --dry-run` check of the package contents).
  `GLASSTAB_SKIP_SMOKE=1` skips the smoke tests.

## Design system

Web interfaces follow the Ctrl Shift Engineering design system,
`@ctrl-shift-eng/cse-kit` v1.0.1, pinned at `vendor/cse-kit/` as plain Git
blobs. Covered: the local `/status` HTML/CSS dashboard and any `ai-docs`
pages. Not covered: third-party web pages loaded in browser tabs, captured
recordings and screenshots, user plugin output, and CLI terminal text.
Use the flat five-colour palette, offline typography, hairline borders and
light and dark themes. The dashboard's HTML, CSS and JS live in `web/status/`
and ship in the npm package with the kit's runtime files. To pin a new kit
release, run `node scripts/pin-cse-kit.mjs <cse-kit-X.Y.Z.tgz> --sha256 <hex>`
and add the printed lock digest to `APPROVED_KIT_LOCKS` in
`scripts/check-provenance.mjs`.
