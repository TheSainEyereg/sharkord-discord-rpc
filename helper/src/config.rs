use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub struct ServerLink {
    pub server: String,
    pub token: String,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub struct Config {
    pub servers: Vec<ServerLink>,
    pub bridge: bool,
}

#[derive(Deserialize, Serialize)]
struct Stored {
    #[serde(default)]
    servers: Vec<ServerLink>,
    #[serde(default = "default_bridge")]
    bridge: bool,
}

pub enum Command {
    StartBackground,
    Stop,
    Restart,
    Status,
    EnableAutostart,
    DisableAutostart,
    AutostartStatus,
    Help,
    Version,
    List,
    Remove(String),
    PairingCode(String),
    DownloadBridge {
        force: bool,
    },
    SetBridge(bool),
    Start {
        upsert: Option<ServerLink>,
        bridge: Option<bool>,
        clear_detectable_cache: bool,
        verbose: bool,
    },
}

pub const HELP: &str = r#"Share game activity with Sharkord through Discord RPC and process detection.

Usage:
  sharkord-rpc-helper [OPTIONS]
  sharkord-rpc-helper --server <URL> --token <TOKEN> [OPTIONS]
  sharkord-rpc-helper <ACTION>
  sharkord-rpc-helper --download-bridge [--force]
  sharkord-rpc-helper --pairing-code <CODE>

With no arguments, run in the foreground using all saved servers.
With no saved servers, run as a Discord RPC relay.
Start the helper before launching a game.

Server options:
      --server <URL>          Save a server and run. Requires --token.
      --token <TOKEN>         Pairing token from Sharkord. Requires --server.
                              Use https://user@chat.example.com to save
                              separate accounts on the same server.

Server actions:
      --list                  List saved server URLs.
      --pairing-code <CODE>   Pair using the command copied from Sharkord.
      --remove <URL>          Unlink a server.

Process actions:
      --start                 Start in the background using saved servers.
      --stop                  Stop the helper without changing autostart.
      --restart               Stop and start in the background.
      --status                Show process ID, server count and IPC slot.

Autostart actions (Linux requires a systemd user session):
      --enable-autostart      Run this executable at login. Repeat after moving
                              it to replace the previous path.
      --disable-autostart     Remove the login entry and keep running.
      --autostart-status      Check the login entry for the current user.

Proton and Wine (Linux):
      --download-bridge       Download rpc-bridge and print its path.
      --force                 Replace an existing file with --download-bridge.
      --bridge                Enable experimental bridge injection.
      --no-bridge             Disable bridge injection (default).

Other options:
      --clear-detectable-cache  Clear the game detection cache and run.
  -v, --verbose                 Show diagnostic messages in the foreground.
  -h, --help                    Print help and exit.
  -V, --version                 Print the version and exit.

Environment:
  Set SHARKORD_RPC_SERVER and SHARKORD_RPC_TOKEN together instead of passing
  --server and --token. Explicit options take precedence. Both methods save
  the server and token for future runs.
  Set SHARKORD_RPC_ALLOW_OFFLINE=1 to publish without a local Sharkord
  connection when the browser cannot reach the helper.

Examples:
  sharkord-rpc-helper --server https://chat.example.com --token YOUR_TOKEN
  sharkord-rpc-helper --enable-autostart
  sharkord-rpc-helper --status

Changing a linked server restarts a running helper. Some games need to be
restarted to reconnect.
"#;

pub fn parse_args() -> Result<Command, String> {
    parse(env::args().skip(1).collect(), env_pair())
}

pub fn load() -> Result<Config, String> {
    load_from(&config_path()?)
}

pub fn save(config: &Config) -> Result<(), String> {
    save_to(&config_path()?, config)
}

pub fn upsert(servers: &mut Vec<ServerLink>, link: ServerLink) {
    if let Some(existing) = servers.iter_mut().find(|entry| entry.server == link.server) {
        existing.token = link.token;
        return;
    }

    servers.push(link);
}

pub fn local_pair_index(servers: &[ServerLink], link: &ServerLink) -> Option<usize> {
    if let Some(index) = servers.iter().position(|old| old.server == link.server) {
        return Some(index);
    }

    let target = reqwest::Url::parse(&link.server).ok()?;
    servers.iter().position(|old| {
        old.token == link.token
            && reqwest::Url::parse(&old.server).is_ok_and(|url| {
                url.username().is_empty()
                    && url.password().is_none()
                    && url.path() == "/"
                    && url.query().is_none()
                    && url.fragment().is_none()
                    && url.origin() == target.origin()
            })
    })
}

pub fn remove(servers: &mut Vec<ServerLink>, server: &str) -> Result<(), String> {
    let before = servers.len();
    servers.retain(|entry| entry.server != server);

    if servers.len() == before {
        return Err(format!("no saved server {server}"));
    }

    Ok(())
}

pub fn bridge_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("bridge.exe"))
}

pub fn detectable_cache_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("detectable.json"))
}

fn default_bridge() -> bool {
    false
}

fn parse(args: Vec<String>, env: Result<Option<ServerLink>, String>) -> Result<Command, String> {
    for arg in &args {
        match arg.as_str() {
            "-h" | "--help" => return Ok(Command::Help),
            "-V" | "--version" => return Ok(Command::Version),
            _ => {}
        }
    }

    if args.first().is_some_and(|flag| flag == "--pairing-code") {
        if let [_, code] = args.as_slice() {
            return Ok(Command::PairingCode(code.to_owned()));
        }
        return Err("use --pairing-code <CODE>".into());
    }

    let standalone = args.len() == 1;
    let mut server = None;
    let mut token = None;
    let mut remove = None;
    let mut list = false;
    let mut download = false;
    let mut force = false;
    let mut bridge = None;
    let mut clear_detectable_cache = false;
    let mut verbose = false;
    let mut args = args.into_iter();

    while let Some(arg) = args.next() {
        let (flag, value) = match arg.split_once('=') {
            Some((flag @ ("--server" | "--token" | "--remove"), value)) => {
                (flag, Some(value.to_owned()))
            }
            _ => (arg.as_str(), None),
        };
        match flag {
            "--server" | "--token" | "--remove" => {
                let value = value
                    .or_else(|| args.next().filter(|v| !v.starts_with('-')))
                    .ok_or_else(|| format!("{flag} requires a value"))?;
                match flag {
                    "--server" => server = Some(value),
                    "--token" => token = Some(value),
                    _ => remove = Some(normalize_server(&value)?),
                }
            }
            "--list" => list = true,
            "--download-bridge" => download = true,
            "--force" => force = true,
            "--clear-detectable-cache" => clear_detectable_cache = true,
            "--verbose" | "-v" => verbose = true,
            "--bridge" => {
                if bridge == Some(false) {
                    return Err("--bridge cannot be combined with --no-bridge".into());
                }
                bridge = Some(true);
            }
            "--no-bridge" => {
                if bridge == Some(true) {
                    return Err("--bridge cannot be combined with --no-bridge".into());
                }
                bridge = Some(false);
            }
            other => {
                let action = match other {
                    "--start" => Command::StartBackground,
                    "--stop" => Command::Stop,
                    "--restart" => Command::Restart,
                    "--status" => Command::Status,
                    "--enable-autostart" => Command::EnableAutostart,
                    "--disable-autostart" => Command::DisableAutostart,
                    "--autostart-status" => Command::AutostartStatus,
                    _ => {
                        return Err(format!(
                            "unknown argument: {}",
                            other.split('=').next().unwrap_or_default()
                        ))
                    }
                };
                if !standalone {
                    return Err(format!("{other} must be used on its own"));
                }
                return Ok(action);
            }
        }
    }

    if download {
        if list
            || remove.is_some()
            || server.is_some()
            || token.is_some()
            || bridge.is_some()
            || clear_detectable_cache
            || verbose
        {
            return Err("--download-bridge cannot be combined with other flags".into());
        }

        return Ok(Command::DownloadBridge { force });
    }

    if force {
        return Err("--force needs --download-bridge".into());
    }

    if list
        && (server.is_some()
            || token.is_some()
            || remove.is_some()
            || bridge.is_some()
            || clear_detectable_cache
            || verbose)
    {
        return Err("--list cannot be combined with other flags".into());
    }

    if remove.is_some()
        && (server.is_some()
            || token.is_some()
            || bridge.is_some()
            || clear_detectable_cache
            || verbose)
    {
        return Err("--remove cannot be combined with other options".into());
    }

    if list {
        return Ok(Command::List);
    }

    if let Some(server) = remove {
        return Ok(Command::Remove(server));
    }

    let upsert = match (server, token, env) {
        (Some(server), Some(token), _) => Some(link(server, token)?),
        (None, None, env) => env?,
        (Some(_), None, _) => return Err("--server needs --token".to_string()),
        (None, Some(_), _) => return Err("--token needs --server".to_string()),
    };

    if let Some(enabled) = bridge {
        if upsert.is_none() {
            if clear_detectable_cache || verbose {
                return Err(
                    "standalone bridge settings cannot be combined with run options".into(),
                );
            }
            return Ok(Command::SetBridge(enabled));
        }
    }

    Ok(Command::Start {
        upsert,
        bridge,
        clear_detectable_cache,
        verbose,
    })
}

fn env_pair() -> Result<Option<ServerLink>, String> {
    let server = env::var("SHARKORD_RPC_SERVER").unwrap_or_default();
    let token = env::var("SHARKORD_RPC_TOKEN").unwrap_or_default();

    match (server.is_empty(), token.is_empty()) {
        (true, true) => Ok(None),
        (false, false) => Ok(Some(link(server, token)?)),
        (false, true) => Err("SHARKORD_RPC_SERVER needs SHARKORD_RPC_TOKEN".to_string()),
        (true, false) => Err("SHARKORD_RPC_TOKEN needs SHARKORD_RPC_SERVER".to_string()),
    }
}

fn link(server: String, token: String) -> Result<ServerLink, String> {
    let token = token.trim().to_string();

    if token.is_empty() {
        return Err("token is empty".to_string());
    }

    Ok(ServerLink {
        server: normalize_server(&server)?,
        token,
    })
}

fn normalize_server(server: &str) -> Result<String, String> {
    let server = server.trim().trim_end_matches('/').to_string();

    if server.is_empty() {
        return Err("server URL is empty".to_string());
    }

    Ok(server)
}

fn config_path() -> Result<PathBuf, String> {
    Ok(config_dir()?.join("config.json"))
}

pub fn private_dir() -> Result<PathBuf, String> {
    let dir = config_dir()?;
    fs::create_dir_all(&dir)
        .map_err(|error| format!("cannot create {}: {error}", dir.display()))?;
    restrict_dir(&dir)?;
    Ok(dir)
}

fn config_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        let appdata = env::var("APPDATA").map_err(|_| "APPDATA is not set".to_string())?;
        return Ok(PathBuf::from(appdata).join("sharkord-rpc-helper"));
    }

    #[cfg(target_os = "macos")]
    {
        let home = env::var("HOME").map_err(|_| "HOME is not set".to_string())?;
        return Ok(PathBuf::from(home).join("Library/Application Support/sharkord-rpc-helper"));
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = env::var("XDG_CONFIG_HOME") {
            if !xdg.is_empty() {
                return Ok(PathBuf::from(xdg).join("sharkord-rpc-helper"));
            }
        }

        let home = env::var("HOME").map_err(|_| "HOME is not set".to_string())?;
        Ok(PathBuf::from(home).join(".config/sharkord-rpc-helper"))
    }
}

fn load_from(path: &Path) -> Result<Config, String> {
    match fs::read_to_string(path) {
        Ok(text) => {
            let stored: Stored = serde_json::from_str(&text)
                .map_err(|error| format!("invalid config {}: {error}", path.display()))?;
            Ok(Config {
                servers: stored.servers,
                bridge: stored.bridge,
            })
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Config {
            servers: Vec::new(),
            bridge: false,
        }),
        Err(error) => Err(format!("cannot read {}: {error}", path.display())),
    }
}

fn save_to(path: &Path, config: &Config) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)
            .map_err(|error| format!("cannot create {}: {error}", dir.display()))?;
        restrict_dir(dir)?;
    }

    let stored = Stored {
        servers: config.servers.clone(),
        bridge: config.bridge,
    };
    let text = serde_json::to_string_pretty(&stored)
        .map_err(|error| format!("cannot encode config: {error}"))?;
    let tmp = path.with_extension("json.tmp");

    fs::write(&tmp, text).map_err(|error| format!("cannot write {}: {error}", tmp.display()))?;
    restrict_file(&tmp)?;
    fs::rename(&tmp, path)
        .map_err(|error| format!("cannot replace {}: {error}", path.display()))?;
    restrict_file(path)?;
    Ok(())
}

fn restrict_dir(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("cannot chmod {}: {error}", path.display()))?;
    }

    let _ = path;
    Ok(())
}

pub(crate) fn restrict_file(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("cannot chmod {}: {error}", path.display()))?;
    }

    let _ = path;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    #[test]
    fn start_without_args_uses_saved_servers() {
        match parse(args(&[]), Ok(None)).unwrap() {
            Command::Start {
                upsert,
                bridge,
                clear_detectable_cache,
                verbose,
            } => {
                assert!(upsert.is_none());
                assert!(bridge.is_none());
                assert!(!clear_detectable_cache);
                assert!(!verbose);
            }
            _ => panic!("expected start"),
        }
    }

    #[test]
    fn start_with_server_and_token_upserts() {
        match parse(
            args(&["--server", "https://chat.example/", "--token", "abc"]),
            Ok(None),
        )
        .unwrap()
        {
            Command::Start {
                upsert: Some(link),
                bridge: None,
                clear_detectable_cache: false,
                verbose: false,
            } => {
                assert_eq!(link.server, "https://chat.example");
                assert_eq!(link.token, "abc");
            }
            _ => panic!("expected upsert"),
        }
    }

    #[test]
    fn explicit_pair_overrides_invalid_environment_and_accepts_equals() {
        let command = parse(
            args(&["--server=https://chat.example/", "--token=test=token"]),
            Err("incomplete environment".into()),
        )
        .unwrap();
        let Command::Start {
            upsert: Some(server),
            ..
        } = command
        else {
            panic!("expected a server");
        };
        assert_eq!(server.server, "https://chat.example");
        assert_eq!(server.token, "test=token");
    }

    #[test]
    fn remove_and_list_are_separate_commands() {
        match parse(args(&["--remove", "https://chat.example/"]), Ok(None)).unwrap() {
            Command::Remove(server) => assert_eq!(server, "https://chat.example"),
            _ => panic!("expected remove"),
        }

        match parse(args(&["--list"]), Ok(None)).unwrap() {
            Command::List => {}
            _ => panic!("expected list"),
        }
    }

    #[test]
    fn download_and_bridge_flags_are_separate_commands() {
        match parse(args(&["--download-bridge"]), Ok(None)).unwrap() {
            Command::DownloadBridge { force } => assert!(!force),
            _ => panic!("expected download"),
        }

        match parse(args(&["--download-bridge", "--force"]), Ok(None)).unwrap() {
            Command::DownloadBridge { force } => assert!(force),
            _ => panic!("expected forced download"),
        }

        match parse(args(&["--no-bridge"]), Ok(None)).unwrap() {
            Command::SetBridge(false) => {}
            _ => panic!("expected disable"),
        }

        match parse(args(&["--bridge"]), Ok(None)).unwrap() {
            Command::SetBridge(true) => {}
            _ => panic!("expected enable"),
        }
    }

    #[test]
    fn clear_detectable_cache_still_starts() {
        match parse(args(&["--clear-detectable-cache"]), Ok(None)).unwrap() {
            Command::Start {
                upsert: None,
                bridge: None,
                clear_detectable_cache: true,
                verbose: false,
            } => {}
            _ => panic!("expected start after cache clear"),
        }
    }

    #[test]
    fn verbose_still_starts() {
        match parse(args(&["--verbose"]), Ok(None)).unwrap() {
            Command::Start {
                upsert: None,
                bridge: None,
                clear_detectable_cache: false,
                verbose: true,
            } => {}
            _ => panic!("expected verbose start"),
        }

        match parse(args(&["-v"]), Ok(None)).unwrap() {
            Command::Start { verbose: true, .. } => {}
            _ => panic!("expected short verbose start"),
        }
    }

    #[test]
    fn upsert_replaces_token_for_the_same_server() {
        let mut servers = vec![ServerLink {
            server: "https://chat.example".into(),
            token: "old".into(),
        }];

        upsert(
            &mut servers,
            ServerLink {
                server: "https://chat.example".into(),
                token: "new".into(),
            },
        );
        upsert(
            &mut servers,
            ServerLink {
                server: "https://other.example".into(),
                token: "zzz".into(),
            },
        );

        assert_eq!(servers.len(), 2);
        assert_eq!(servers[0].token, "new");
    }

    #[test]
    fn account_labels_keep_links_to_the_same_server_separate() {
        let mut servers = Vec::new();
        for address in [
            "https://chat.example",
            "https://alice@chat.example",
            "https://bob@chat.example",
        ] {
            upsert(&mut servers, link(address.into(), "first".into()).unwrap());
        }
        let alice = "https://alice@chat.example";
        upsert(
            &mut servers,
            link(format!("{alice}/"), "replacement".into()).unwrap(),
        );
        assert_eq!(servers.len(), 3);
        assert_eq!(servers[1].token, "replacement");
        remove(&mut servers, alice).unwrap();
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[0].server, "https://chat.example");
        assert_eq!(servers[1].server, "https://bob@chat.example");
    }

    #[test]
    fn save_and_load_round_trip() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!("sharkord-rpc-helper-test-{nanos}"));
        let path = dir.join("config.json");
        let config = Config {
            servers: vec![ServerLink {
                server: "https://chat.example".into(),
                token: "secret".into(),
            }],
            bridge: false,
        };

        save_to(&path, &config).unwrap();
        let loaded = load_from(&path).unwrap();
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(loaded.servers.len(), 1);
        assert_eq!(loaded.servers[0].server, "https://chat.example");
        assert_eq!(loaded.servers[0].token, "secret");
        assert!(!loaded.bridge);
    }

    #[test]
    fn old_config_without_bridge_keeps_injection_off() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!("sharkord-rpc-helper-old-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        fs::write(
            &path,
            r#"{"servers":[{"server":"https://chat.example","token":"secret"}]}"#,
        )
        .unwrap();

        let loaded = load_from(&path).unwrap();
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(loaded.servers.len(), 1);
        assert!(!loaded.bridge);
    }
}
