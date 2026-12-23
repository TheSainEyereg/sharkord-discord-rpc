# sharkord-rpc-helper

The helper sits on the same machine as the game and pretends to be Discord's local RPC socket. Games that already speak Discord IPC connect to it. The helper turns that into activity updates and POSTs them to the Sharkord plugin.

It is not a Discord client. It does not join Discord's gateway, and it does not read a Discord user token.

## Build

You need a Rust toolchain (1.80 or later).

```sh
cargo build --release --manifest-path helper/Cargo.toml
```

The binary is `helper/target/release/sharkord-rpc-helper`.

## Pairing

In Sharkord, open user settings, open the Rich Presence tab, and link the helper. Copy the command from that tab and run it on the machine where the game will run. The command stores the server URL and token, then starts the helper.

The token is not a Sharkord session. It only lets this helper post activity for that user.

Saved servers live in:

- Linux: `$XDG_CONFIG_HOME/sharkord-rpc-helper/config.json`, or `~/.config/sharkord-rpc-helper/config.json`
- macOS: `~/Library/Application Support/sharkord-rpc-helper/config.json`
- Windows: `%APPDATA%\sharkord-rpc-helper\config.json`

The directory is private to the user. After the first successful link, `sharkord-rpc-helper` with no arguments starts with every saved server.

```sh
sharkord-rpc-helper --list
sharkord-rpc-helper --remove https://chat.example
```

`--list` prints saved servers. `--remove URL` drops one. Starting with `--server` and `--token` adds or updates that server and then runs with the full saved list.

## Running

Stop the official Discord desktop client if it owns the local RPC socket. Only one process can listen there. Stop the helper before you add or remove a server.

One helper process can post to several saved servers. It still listens on one set of sockets: `discord-ipc-0` through `discord-ipc-9`. Start the helper before the game.

Native Linux and Windows games that speak Discord RPC can connect while the helper is running.

Windows games under Proton or Wine open a named pipe instead of that Linux socket. On Linux the helper watches for those Wine prefixes and starts [rpc-bridge](https://github.com/enderice2/rpc-bridge) in the same Wine session. Download the pinned release once:

```sh
sharkord-rpc-helper --download-bridge
```

That writes `bridge.exe` next to `config.json`. You can replace the file yourself. `--download-bridge` leaves an existing file alone; add `--force` to download it again. Injection is on by default. Turn it off or on with:

```sh
sharkord-rpc-helper --no-bridge
sharkord-rpc-helper --bridge
```

Restart the helper after changing that flag.

You do not need a Steam launch option when injection is on and `bridge.exe` is in place. If Proton-GE or Proton-CachyOS already started its own `bridge.exe`, the helper leaves that process alone. If injection is off and a Proton or Wine game is running, GE-Proton and Proton-CachyOS still need `PROTON_DISCORD_BRIDGE=1`, or you can download the bridge and turn injection back on. If the helper starts after the game, restart the game. Proton 9, Proton 11.0, and Proton-GE can run the bridge. Wine 11.5 or newer needs Staging: that is where Wine added Unix sockets, and newer Wine also blocks the raw syscalls the bridge uses as a fallback.

If a game sends `SET_ACTIVITY` without a name, the helper looks up the application name from Discord's public application endpoint and caches it for the rest of the process.

Rebuild the helper and start it again after you update it.

## Checks

From `helper/`:

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```
