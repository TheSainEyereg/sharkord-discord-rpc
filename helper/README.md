# sharkord-rpc-helper

The helper sits on the same machine as the game and pretends to be Discord's local RPC socket. Games that already speak Discord IPC connect to it. The helper turns that into activity updates and POSTs them to the Sharkord plugin.

It is not a Discord client. It does not join Discord's gateway, and it does not read a Discord user token.

## Build

You need a Rust toolchain (1.88 or later).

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

The helper also scans processes against Discord DetectableDB, including Steam AppID. The list is cached as `detectable.json` next to `config.json`.

```sh
sharkord-rpc-helper --clear-detectable-cache
```

This deletes the cache and starts the helper, which downloads the list again. If Discord is unreachable, the helper asks a linked Sharkord server. The server answers only when an admin has turned on Discord API in the plugin settings. If that also fails and there is no cache, scanned activity is skipped. RPC still works. A missing game name is sent as the Client ID.

## Proton and Wine

Windows games under Proton or Wine use a named pipe. The helper can start [rpc-bridge](https://github.com/enderice2/rpc-bridge) in that Wine session. Injection is experimental, unstable, and off by default. Ubisoft Connect games have failed to launch with it on.

```sh
sharkord-rpc-helper --download-bridge
sharkord-rpc-helper --bridge
```

`--download-bridge` writes `bridge.exe` next to `config.json`. An existing file is left alone unless you pass `--force`. `--bridge` turns injection on, `--no-bridge` turns it off. Restart the helper after either flag.

With injection off, Proton-GE and Proton-CachyOS need the Steam launch option `PROTON_DISCORD_BRIDGE=1`. If those builds already started `bridge.exe`, the helper leaves it running.

If the game is already running, restart it.

The bridge runs on Proton 9, Proton 11.0, and Proton-GE. Wine 11.5 or newer needs Staging.

If a game sends `SET_ACTIVITY` without a name, the helper looks up the application name from Discord and caches it for the rest of the process. If Discord is unreachable, the helper asks a linked Sharkord server. The server answers only when an admin has turned on Discord API in the plugin settings.

Rebuild the helper and start it again after you update it.

## TODO: Discord Social SDK

> [!WARNING]
> Using a Discord user token is self-botting. That violates the Discord Terms of Service.

Discord Social SDK games can publish activity straight to Discord, without local IPC. To read that activity, and Spotify status, the helper would need:

- secure storage for the token: KWallet or GNOME Keyring on Linux, Keychain on macOS, Credential Manager on Windows
- a way to enter the token, typed in an interactive prompt so it does not stay in shell history
- a warning about self-botting, and a typed `yes` before the token is accepted (or something like this)

## Checks

From `helper/`:

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```
