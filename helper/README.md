# sharkord-rpc-helper

The helper sits on the same machine as the game and pretends to be Discord's local RPC socket. Games that already speak Discord IPC connect to it. The helper turns that into activity updates and POSTs them to the Sharkord plugin.

It is not a Discord client. It does not join Discord's gateway, and it does not read a Discord user token.

## Download

Open [Releases](https://github.com/TheSainEyereg/sharkord-discord-rpc/releases) and look for a tag starting with `helper-`. Download the archive for your computer and extract it where you want to keep the portable helper. Each archive contains the executable and its license.

| Platform | Archive | Executable |
| --- | --- | --- |
| Windows x64 | `sharkord-rpc-helper-windows-x64.zip` | `sharkord-rpc-helper.exe` |
| Linux x64 | `sharkord-rpc-helper-linux-x64.tar.gz` | `sharkord-rpc-helper` |
| macOS on Apple silicon | `sharkord-rpc-helper-macos-arm64.tar.gz` | `sharkord-rpc-helper` |

The same release also has `detectable.json` and `rpc-bridge.zip`. The zip contains `bridge.exe` and the bridge license. Put `detectable.json` in the helper config directory if Discord and the Sharkord proxy are both unreachable and there is no local cache yet. The bridge zip is only for Linux.

Open a terminal in the extracted folder. On Linux and macOS, the archive preserves the executable permission. If your extraction tool removed it, restore it with this command.

```sh
chmod +x ./sharkord-rpc-helper
```

The commands below assume the helper is on your `PATH`. To run it from the current folder, replace `sharkord-rpc-helper` with `./sharkord-rpc-helper` on Linux and macOS or `.\sharkord-rpc-helper.exe` in Windows PowerShell. This also applies to the command you copy from Sharkord.

## Build from source

You need a Rust toolchain (1.88 or later).

```sh
cargo build --release --manifest-path helper/Cargo.toml
```

Find the binary in `helper/target/release/`.

## Pairing

In Sharkord, open user settings, open the Rich Presence tab, and link the helper. Copy the command from that tab and run it on the machine where the game will run. The command stores the server URL and token, then starts the helper.

Keep the command private. The token links the helper to your account for activity updates and game requests. Your shell may save it in its command history.

Saved servers live in:

- Linux: `$XDG_CONFIG_HOME/sharkord-rpc-helper/config.json`, or `~/.config/sharkord-rpc-helper/config.json`
- macOS: `~/Library/Application Support/sharkord-rpc-helper/config.json`
- Windows: `%APPDATA%\sharkord-rpc-helper\config.json`

The directory is private to the user. After the first successful link, `sharkord-rpc-helper` with no arguments starts with every saved server.

```sh
sharkord-rpc-helper --list
sharkord-rpc-helper --remove https://chat.example
```

`--list` prints saved server URLs. Run the pairing command from each server you want to add. One helper shares your activity with all linked servers.

## Running

Start the helper before the game. If Discord owns the local RPC socket, quit Discord first. Running the helper without arguments keeps it in the foreground. Press Ctrl+C to stop it, then use `--start` to run it in the background.

| Command | Effect |
| --- | --- |
| `sharkord-rpc-helper --start` | Start in the background with all saved servers. |
| `sharkord-rpc-helper --status` | Show the process ID, server count and IPC slot, or report that the helper is stopped. |
| `sharkord-rpc-helper --restart` | Restart in the background, or start if stopped. |
| `sharkord-rpc-helper --stop` | Stop the running helper, including one started at login. |

Only one instance runs at a time. Pairing with a new server, changing a token, removing a server or clearing the detection cache automatically restarts a running helper in the background. Repeating an unchanged pairing command leaves it running. Removing the last server stops it.

## Start at login

After pairing, run the following commands from the copy you intend to keep.

```sh
sharkord-rpc-helper --enable-autostart
sharkord-rpc-helper --autostart-status
```

The helper starts at your next desktop login. Use `--start` to start it now. If you move or rename the binary, run `--enable-autostart` again from the new location to replace the saved path.

`--stop` leaves autostart enabled. To turn it off and stop the current process, run both commands.

```sh
sharkord-rpc-helper --disable-autostart
sharkord-rpc-helper --stop
```

To update, stop the helper, replace the binary in place and run `--start`. Your saved servers and login entry stay in place.

## Game detection

Native Linux and Windows games that speak Discord RPC can connect while the helper is running.

The helper also scans processes against Discord DetectableDB, including Steam AppID. The list is cached as `detectable.json` next to `config.json`.

```sh
sharkord-rpc-helper --clear-detectable-cache
```

This deletes the cache and starts the helper, which downloads the list again. If Discord is unreachable, the helper asks a linked Sharkord server. The server answers only when an admin has enabled **Allow proxying Discord API requests** under **Discord API/CDN**. If that also fails and there is no cache, scanned activity is skipped. RPC still works. A missing game name is sent as the Client ID.

## Proton and Wine

Windows games under Proton or Wine use a named pipe. The helper can start [rpc-bridge](https://github.com/enderice2/rpc-bridge) in that Wine session. Injection is experimental, unstable, and off by default. Ubisoft Connect games have failed to launch with it on.

```sh
sharkord-rpc-helper --download-bridge
sharkord-rpc-helper --bridge
```

`--download-bridge` writes `bridge.exe` next to `config.json`. An existing file is left alone unless you pass `--force`. If that download fails, extract `bridge.exe` from `rpc-bridge.zip` on the helper release into the same directory. `--bridge` turns injection on, `--no-bridge` turns it off. Changing this setting automatically restarts a running helper. If it is stopped, run `--start` before launching the game.

With injection off, Proton-GE and Proton-CachyOS need the Steam launch option `PROTON_DISCORD_BRIDGE=1`. If those builds already started `bridge.exe`, the helper leaves it running.

If the game is already running, restart it.

The bridge runs on Proton 9, Proton 11.0, and Proton-GE. Wine 11.5 or newer needs Staging.

If a game sends `SET_ACTIVITY` without a name, the helper looks up the application name from Discord and caches it for the rest of the process. If Discord is unreachable, the helper asks a linked Sharkord server. The server answers only when an admin has enabled **Allow proxying Discord API requests** under **Discord API/CDN**.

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
