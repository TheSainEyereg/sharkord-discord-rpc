use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize)]
pub struct ServerLink {
    pub server: String,
    pub token: String,
}

#[derive(Clone, Deserialize, Serialize)]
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
    Help,
    List,
    Remove(String),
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

pub fn parse_args() -> Result<Command, String> {
    parse(env::args().skip(1), env_pair()?)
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

pub fn remove(servers: &mut Vec<ServerLink>, server: &str) -> Result<(), String> {
    let before = servers.len();
    servers.retain(|entry| entry.server != server);

    if servers.len() == before {
        return Err(format!("no saved server {server}"));
    }

    Ok(())
}

pub fn usage() -> String {
    "Usage:\n\
     sharkord-rpc-helper\n\
     sharkord-rpc-helper --server URL --token TOKEN\n\
     sharkord-rpc-helper --list\n\
     sharkord-rpc-helper --remove URL\n\
     sharkord-rpc-helper --download-bridge [--force]\n\
     sharkord-rpc-helper --bridge\n\
     sharkord-rpc-helper --no-bridge\n\
     sharkord-rpc-helper --clear-detectable-cache\n\
     sharkord-rpc-helper --verbose\n\
     sharkord-rpc-helper -v\n\
     Or set SHARKORD_RPC_SERVER and SHARKORD_RPC_TOKEN."
        .to_string()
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

fn parse(
    args: impl IntoIterator<Item = String>,
    env: Option<ServerLink>,
) -> Result<Command, String> {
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
        match arg.as_str() {
            "--server" => {
                server = Some(args.next().ok_or("--server needs a URL")?);
            }
            "--token" => {
                token = Some(args.next().ok_or("--token needs a value")?);
            }
            "--remove" => {
                remove = Some(normalize_server(
                    &args.next().ok_or("--remove needs a URL")?,
                )?);
            }
            "--list" => list = true,
            "--download-bridge" => download = true,
            "--force" => force = true,
            "--clear-detectable-cache" => clear_detectable_cache = true,
            "--verbose" | "-v" => verbose = true,
            "--bridge" => {
                if bridge == Some(false) {
                    return Err(format!(
                        "--bridge cannot be combined with --no-bridge\n{}",
                        usage()
                    ));
                }
                bridge = Some(true);
            }
            "--no-bridge" => {
                if bridge == Some(true) {
                    return Err(format!(
                        "--bridge cannot be combined with --no-bridge\n{}",
                        usage()
                    ));
                }
                bridge = Some(false);
            }
            "--help" | "-h" => return Ok(Command::Help),
            other => return Err(format!("unknown argument: {other}\n{}", usage())),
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
            return Err(format!(
                "--download-bridge cannot be combined with other flags\n{}",
                usage()
            ));
        }

        return Ok(Command::DownloadBridge { force });
    }

    if force {
        return Err(format!("--force needs --download-bridge\n{}", usage()));
    }

    if list
        && (server.is_some()
            || token.is_some()
            || remove.is_some()
            || bridge.is_some()
            || clear_detectable_cache
            || verbose)
    {
        return Err(format!(
            "--list cannot be combined with other flags\n{}",
            usage()
        ));
    }

    if remove.is_some()
        && (server.is_some()
            || token.is_some()
            || bridge.is_some()
            || clear_detectable_cache
            || verbose)
    {
        return Err(format!(
            "--remove cannot be combined with --server, --token, --bridge, or --no-bridge\n{}",
            usage()
        ));
    }

    if list {
        return Ok(Command::List);
    }

    if let Some(server) = remove {
        return Ok(Command::Remove(server));
    }

    let upsert = match (server, token, env) {
        (Some(server), Some(token), _) => Some(link(server, token)?),
        (None, None, env) => env,
        (Some(_), None, _) => return Err("--server needs --token".to_string()),
        (None, Some(_), _) => return Err("--token needs --server".to_string()),
    };

    if let Some(enabled) = bridge {
        if upsert.is_none() {
            return Ok(Command::SetBridge(enabled));
        }

        return Ok(Command::Start {
            upsert,
            bridge: Some(enabled),
            clear_detectable_cache,
            verbose,
        });
    }

    Ok(Command::Start {
        upsert,
        bridge: None,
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

fn restrict_file(path: &Path) -> Result<(), String> {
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
        match parse(args(&[]), None).unwrap() {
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
            None,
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
    fn remove_and_list_are_separate_commands() {
        match parse(args(&["--remove", "https://chat.example/"]), None).unwrap() {
            Command::Remove(server) => assert_eq!(server, "https://chat.example"),
            _ => panic!("expected remove"),
        }

        match parse(args(&["--list"]), None).unwrap() {
            Command::List => {}
            _ => panic!("expected list"),
        }
    }

    #[test]
    fn download_and_bridge_flags_are_separate_commands() {
        match parse(args(&["--download-bridge"]), None).unwrap() {
            Command::DownloadBridge { force } => assert!(!force),
            _ => panic!("expected download"),
        }

        match parse(args(&["--download-bridge", "--force"]), None).unwrap() {
            Command::DownloadBridge { force } => assert!(force),
            _ => panic!("expected forced download"),
        }

        match parse(args(&["--no-bridge"]), None).unwrap() {
            Command::SetBridge(false) => {}
            _ => panic!("expected disable"),
        }

        match parse(args(&["--bridge"]), None).unwrap() {
            Command::SetBridge(true) => {}
            _ => panic!("expected enable"),
        }
    }

    #[test]
    fn clear_detectable_cache_still_starts() {
        match parse(args(&["--clear-detectable-cache"]), None).unwrap() {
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
        match parse(args(&["--verbose"]), None).unwrap() {
            Command::Start {
                upsert: None,
                bridge: None,
                clear_detectable_cache: false,
                verbose: true,
            } => {}
            _ => panic!("expected verbose start"),
        }

        match parse(args(&["-v"]), None).unwrap() {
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
