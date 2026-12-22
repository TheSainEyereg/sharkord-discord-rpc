# AGENTS.md

README.md and CONTRIBUTING.md are for humans. This file is for coding agents.

## Commands

From the repository root:

```sh
bun run setup
bun run lint
bun run check
bun run test
bun test src/server/index.test.ts
bun run build
bun run dev
```

Work on `helper/` follows [helper/AGENTS.md](helper/AGENTS.md). That file wins for the crate.

`setup` must run before `check` / `build`. It clones pinned Sharkord and plugin-builder into `.repos/` and links `@sharkord/plugin-sdk` and `@sharkord/ui`. `check` is `tsc --noEmit`, not the bundle. Lint is `eslint .` (ignores `.repos`, `dist`, `helper/target`). After edits, run lint, `check`, and the tests for the files you touched. Use `bun run build` when the plugin archive must change.

## Stack

Sharkord v0.0.35 plugin (SDK v3), Bun 1.4.5, TypeScript (strict), React 19 on the client, Rust 2021 for `helper/`. Package manager is Bun; pin versions with `--exact`. Never add npm or yarn lockfiles.

## Architecture

- `src/server` — plugin process. `onLoad` must call `ctx.ui.enable()` if the client bundle should load. `onUnload` must stop timers, sockets, and watchers.
- `src/client` — browser bundle Sharkord serves. CSS is a file under `src/client/` imported into the bundle.
- `helper/` — local Discord IPC stand-in. See [helper/AGENTS.md](helper/AGENTS.md).
- `.repos/` and `dist/` are generated. Edit sources only; do not hand-edit those trees.
- This is a server-installed plugin (`USE_PLUGINS`). It is not a Sharkord fork and not a client extension.

`src/server` must not import from `src/client`. The helper crate must not depend on the plugin TypeScript.

## Style

ESLint (`eslint.config.js`) is the formatter. Do not restyle to match other repos. Type only the SDK surface you use; a full `PluginContext` import breaks `tsc`. Prefer `@sharkord/ui` and Lucide versions already used by Sharkord for UI that sits in host slots. The settings tab uses `@sharkord/ui` only — no extra CSS for that tab.

Committed docs, UI strings, comments, and git messages are English. No Cyrillic.

## Boundaries

Never:

- Commit `.env*`, secrets, `.repos/`, `dist/`, or `helper/target/`
- Change or patch Sharkord (including anything under `.repos/sharkord`). This plugin uses the public SDK only.
- Start a Sharkord instance for tests. Verify with `bun` and `cargo` in this repo.
- Edit `README.md` or this `AGENTS.md` unless the user asked. Do not update them as a side effect of other work. They describe the project, not the current implementation status (no “not done yet”, no progress reports).

Ask first:

- New runtime dependencies
- Changes to `.github/workflows/`
- Edits to `CONTRIBUTING.md`

Member-list and voice-row slots render once per user: no per-row fetch or subscription.

## Testing

Plugin tests: `bun test src`. Helper checks are in [helper/AGENTS.md](helper/AGENTS.md). Add or update tests for behavior you change. CI is `.github/workflows/release.yml` (plugin archive + helper binaries on GitHub Release).

## Git

Commit titles describe the user-visible change (`Show playing status in the member list`), not the toolchain. Do not commit secrets. Do not force-push `main`.
