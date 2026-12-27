# Rich Presence for Sharkord

A Sharkord plugin and a local helper for Discord-style Rich Presence. Games on your computer talk to the helper as if it were Discord. People on the server see what you are playing.

Target: Sharkord v0.0.35 (SDK v3).

> [!WARNING]
> A substantial portion of the code and all the tests in this project were written by LLMs. I try to review the code in my personal GitHub projects, not straight-up "vibe code" them, but I may have missed something here

## Plugin

Download `sharkord-rpc-<version>.tar.gz` from [Releases](https://github.com/TheSainEyereg/sharkord-discord-rpc/releases). Extract it into the server's plugins directory so that `sharkord-rpc/manifest.json` sits directly inside it. Enable plugins on the server, then enable Rich Presence. Members need the `USE_PLUGINS` permission.

### Build from source

You need Bun 1.4.5 and Git 2.49 or later (`git clone --revision`).

```sh
bun run setup
bun run build
```

The package is in `dist/`. To build straight into a test server's plugins directory, set `SHARKORD_PLUGINS_PATH` before running `bun run build`. Use `bun run dev` to rebuild on changes.

## Helper

On the computer where you play, download the portable helper from a [release tagged `helper-<version>`](https://github.com/TheSainEyereg/sharkord-discord-rpc/releases). Pick the build for your operating system and follow the [setup and pairing instructions](helper/README.md#download).

To [start the helper at login](helper/README.md#start-at-login), run `sharkord-rpc-helper --autostart-enable` from its permanent location.

### Build from source

You need a Rust toolchain (1.95 or later).

```sh
cargo build --release --manifest-path helper/Cargo.toml
```

Use the binary in `helper/target/release/` for [pairing](helper/README.md#pairing).

## Compatibility

✅ done · 🚧 planned · 🚫 out of scope.

### Sources

How activity is obtained.

| | Discord | Plugin | |
| --- | --- | --- | --- |
| IPC `discord-ipc-0` … `9` | ✅ | ✅ | |
| Handshake (`v`, `client_id`) + `READY` | ✅ | ✅ | |
| Frames (JSON commands) | ✅ | ✅ | |
| Close / ping / pong | ✅ | ✅ | |
| 8-byte little-endian header, max 64 KiB | ✅ | ✅ | |
| Several games at once | ✅ | ✅ | |
| Rich Presence published directly to Discord by games | ✅ | [🚧](helper/README.md#todo-discord-social-sdk) | Games can publish activity through the Discord Social SDK without using local IPC. |
| WebSocket RPC 6463–6472 (deprecated) | ✅ | 🚫 | Official docs: deprecated, private beta / Origin. Games use IPC. |
| Process scan (DetectableDB / Steam AppID) | ✅ | ✅ | Helper scans local processes against Discord DetectableDB and Steam AppID. |
| Registered Games (user-picked exe) | ✅ | 🚫 | Same: process detection, not a socket. |

### `SET_ACTIVITY`

`activity: null` clears presence. Types: Playing, Listening, Watching, Competing.

| | Discord | Plugin | |
| --- | --- | --- | --- |
| Name / `type` | ✅ | ✅ | |
| `status_display_type` | ✅ | ✅ | |
| `details`, `state` (+ URLs) | ✅ | ✅ | |
| Timestamps | ✅ | ✅ | |
| Large / small assets (portal keys, `mp:` / URLs) | ✅ | ✅ | |
| `invite_cover_image` | ✅ | ✅ | |
| Party size | ✅ | ✅ | |
| Buttons (max 2) | ✅ | ✅ | |
| `instance`, `flags`, `supported_platforms` | ✅ | ✅ | |
| Streaming `url` | ✅ | 🚫 | `SET_ACTIVITY` has no Streaming type (`url` is gateway-only). |
| Custom `emoji` | ✅ | 🚫 | Custom status, not game RPC. |

### Join / spectate

| | Discord | Plugin | |
| --- | --- | --- | --- |
| Secrets + `ACTIVITY_JOIN` / `SPECTATE` / `JOIN_REQUEST` / `INVITE` | ✅ | ✅ | |
| Accept / reject Ask to Join | ✅ | ✅ | |
| Invite another user | ✅ | ✅ | |
| `discord-{app_id}://` | ✅ | ✅ | Launches the game if it has registered the URL scheme. |
| Invite UI in Discord chat / overlay | ✅ | 🚫 | Join buttons go on the Sharkord profile slot. |

### Display

| | Discord | Plugin | |
| --- | --- | --- | --- |
| Member list (line under the name) | ✅ | ✅ | Slot `MEMBER_LIST_ITEM` sits **beside** the name. Host has no second line. |
| Own panel, bottom left (`Playing …`) | ✅ | ✅ | `USER_CONTROLS` sits between you and mute. The `online` line stays the host’s. |
| Profile / popover card | ✅ | ✅ | `USER_PROFILE` below the bio (same UI for popover and full profile). |
| Join / link buttons on the profile | ✅ | ✅ | Session actions appear next to DM or on each card for multiple activities. |
| Voice sidebar | ✅ | ✅ | Activity icon after the name in `VOICE_USER_ROW`. |
| Voice tile | ✅ | ✅ | Activity icon in the corner of `VOICE_USER_CARD`. |
| Friends / Active Now / DM list | ✅ | 🚫 | No such screen. |
| Join invite in chat | ✅ | 🚫 | No slot. Buttons go on the profile. |
| In-game overlay | ✅ | 🚫 |  |

[RPC](https://docs.discord.com/developers/topics/rpc) · [Activity object](https://docs.discord.com/developers/events/gateway-events#activity-object) · [Rich Presence](https://docs.discord.com/developers/discord-social-sdk/development-guides/setting-rich-presence)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks, and what to include in a bug report.
