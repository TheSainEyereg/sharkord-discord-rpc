# AGENTS.md

Rules for `helper/`. Root `AGENTS.md` still applies. Closest file wins when they conflict.

This crate is `sharkord-rpc-helper`: a local Discord IPC stand-in for the plugin. It is not a Discord client.

Never:

- Call Discord’s network, gateway, Spotify, or overlay APIs
- Start Sharkord
- Add a crate unless the task needs it
- Log join/spectate secrets or tokens

From `helper/`:

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo build --release
```

Follow rustfmt and Clippy. Keep `Cargo.lock` committed. Comments, logs, and user-facing strings stay English.
