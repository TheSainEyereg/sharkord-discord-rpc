# Contributing

Use English for issues, pull requests, comments, and user-facing documentation. Small changes and minimal reproduction examples are welcome.

## Development

Use Bun 1.4.5, Git 2.49 or later, and Rust 1.80 or later. Run these commands from the repository root:

```sh
bun run setup
bun run lint
bun run check
bun run test
bun run build
cargo test --manifest-path helper/Cargo.toml
cargo build --release --manifest-path helper/Cargo.toml
```

`setup` fetches the pinned Sharkord SDK and plugin builder into the ignored `.repos/` directory and links `@sharkord/plugin-sdk` and `@sharkord/ui`. `check` checks TypeScript separately from the build. `test` runs the plugin tests. Keep generated builds in `dist/` and `helper/target/` out of commits.

## Where to start

- `src/server/index.ts` — plugin process; enables the client bundle.
- `src/client/index.ts` — browser bundle Sharkord loads.
- `helper/src/main.rs` — local Discord RPC helper.

When reporting a problem, include your Sharkord version, OS, whether the official Discord client was running, and whether the helper was running. Remove any private chat content before sharing.
