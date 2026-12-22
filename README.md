# Rich Presence for Sharkord

A Sharkord plugin and a local helper for Discord-style Rich Presence. Games on your computer talk to the helper as if it were Discord. People on the server see what you are playing.

Target: Sharkord v0.0.35 (SDK v3).

## Plugin

You need Bun 1.4.5 and Git 2.49 or later (`git clone --revision`).

```sh
bun run setup
bun run build
```

The package is in `dist/`. To build straight into a test server's plugins directory, set `SHARKORD_PLUGINS_PATH` before running `bun run build`. Use `bun run dev` to rebuild on changes.

Enable plugins on the server, then enable Rich Presence. Members need the `USE_PLUGINS` permission.

## Helper

You need a Rust toolchain (1.80 or later).

```sh
cargo build --release --manifest-path helper/Cargo.toml
```

Run `helper/target/release/sharkord-rpc-helper` on the same machine as the game. Stop the official Discord desktop client if it is using the local RPC socket.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks, and what to include in a bug report.
