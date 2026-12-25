use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::task::{spawn_blocking, JoinSet};
use tokio::time::sleep;

use crate::config;
use crate::worker::{lock, supervise};

const POLL: Duration = Duration::from_millis(150);
const RETRY_DELAY: Duration = Duration::from_secs(30);
const GAME_EXIT_GRACE: Duration = Duration::from_secs(1);

struct Prefix {
    path: String,
    wine: PathBuf,
    environ: Vec<(String, String)>,
    steam_app_id: Option<String>,
    foreign_bridge: bool,
    our_bridge: bool,
    game_running: bool,
}

#[derive(Default)]
struct Watcher {
    children: HashMap<String, Child>,
    failed_at: HashMap<String, Instant>,
    warned_late: HashSet<String>,
    seen_game: HashSet<String>,
    finished: HashSet<String>,
    game_gone_at: HashMap<String, Instant>,
    scanned: bool,
}

pub fn start(enabled: bool, workers: &mut JoinSet<()>) {
    if !enabled {
        eprintln!("For Proton/Wine games, set PROTON_DISCORD_BRIDGE=1.");
        return;
    }

    crate::log::verbose("Proton/Wine injection is experimental and unstable.");

    let bridge = match config::bridge_path() {
        Ok(path) if path.is_file() => path,
        _ => {
            eprintln!("bridge.exe is missing. Download it with --download-bridge.");
            return;
        }
    };

    // A replacement worker must keep ownership of already running children.
    let watcher = Arc::new(Mutex::new(Watcher::default()));
    workers.spawn(supervise("Proton bridge watcher", move || {
        watch(bridge, watcher)
    }));
}

async fn watch(bridge: PathBuf, watcher: Arc<Mutex<Watcher>>) {
    loop {
        let state = watcher.clone();
        let path = bridge.clone();
        // Keep /proc walks and process management off the IPC runtime.
        if spawn_blocking(move || lock(&state).poll(&path))
            .await
            .is_err()
        {
            return;
        }
        sleep(POLL).await;
    }
}

impl Watcher {
    fn poll(&mut self, bridge: &Path) {
        let Self {
            children,
            failed_at,
            warned_late,
            seen_game,
            finished,
            game_gone_at,
            scanned,
        } = self;
        let prefixes = scan_prefixes();
        let install_scripts = running_install_scripts();
        let live: HashSet<String> = prefixes.iter().map(|prefix| prefix.path.clone()).collect();

        let mut exited = Vec::new();
        children.retain(|path, child| {
            if live.contains(path) {
                if matches!(child.try_wait(), Ok(None)) {
                    true
                } else {
                    exited.push(path.clone());
                    false
                }
            } else {
                let _ = child.kill();
                let _ = child.wait();
                false
            }
        });
        for path in exited {
            failed_at.insert(path, Instant::now());
        }

        failed_at.retain(|path, _| live.contains(path));
        warned_late.retain(|path| live.contains(path));
        seen_game.retain(|path| live.contains(path));
        finished.retain(|path| live.contains(path));
        game_gone_at.retain(|path, _| live.contains(path));

        for prefix in &prefixes {
            if prefix.game_running {
                seen_game.insert(prefix.path.clone());
                game_gone_at.remove(&prefix.path);
            } else if seen_game.contains(&prefix.path) {
                // Host wine for our bridge used to look like the game. After it
                // reparented bridge.exe, the scan saw no game and killed the
                // bridge while the real game was still starting. Wait a moment
                // so one missed poll does not end the session.
                let gone_at = game_gone_at
                    .entry(prefix.path.clone())
                    .or_insert_with(Instant::now);
                if gone_at.elapsed() >= GAME_EXIT_GRACE && finished.insert(prefix.path.clone()) {
                    stop_our_bridge(&prefix.path, children);
                }
                continue;
            }

            if !*scanned
                && prefix.game_running
                && !prefix.foreign_bridge
                && !prefix.our_bridge
                && warned_late.insert(prefix.path.clone())
            {
                eprintln!(
                    "Proton/Wine already running in {}. Restart the game.",
                    prefix.path
                );
            }

            if finished.contains(&prefix.path)
                || children.contains_key(&prefix.path)
                || prefix.our_bridge
                || prefix.foreign_bridge
            {
                continue;
            }

            // Proton wineserver runs in a pressure-vessel container (separate
            // mount and user namespaces). Unprivileged nsenter fails with EPERM,
            // so the helper starts Proton wine on the host and copies the
            // wineserver environment. The host process keeps the host mount
            // namespace; copied LD_LIBRARY_PATH still points at
            // /usr/lib/pressure-vessel/overrides, which is absent on the host.
            // The wineserver socket in /tmp is shared, so this host wine client
            // still attaches to the prefix.
            //
            // If that attach happens while Steam is running iscriptevaluator.exe,
            // the install script does not finish and the game never starts
            // (Watch Dogs 2: Ubisoft Connect never appeared). Skip injection
            // until no iscriptevaluator process remains for this AppID.
            if prefix
                .steam_app_id
                .as_ref()
                .is_some_and(|app_id| install_scripts.contains(app_id))
            {
                continue;
            }

            if failed_at
                .get(&prefix.path)
                .is_some_and(|failed| failed.elapsed() < RETRY_DELAY)
            {
                continue;
            }

            match spawn_bridge(prefix, bridge) {
                Ok(child) => {
                    // The next poll checks for an early exit after the same 150 ms delay.
                    children.insert(prefix.path.clone(), child);
                    failed_at.remove(&prefix.path);
                    crate::log::verbose(format!("started Wine bridge for {}", prefix.path));
                }
                Err(error) => {
                    eprintln!("wine bridge failed for {}: {error}", prefix.path);
                    failed_at.insert(prefix.path.clone(), Instant::now());
                }
            }
        }

        stop_orphaned_bridges(&live);
        *scanned = true;
    }
}

fn stop_our_bridge(prefix: &str, children: &mut HashMap<String, Child>) {
    if let Some(mut child) = children.remove(prefix) {
        let _ = child.kill();
        let _ = child.wait();
    }

    // wine reparents bridge.exe, so killing the Child handle is not enough.
    kill_our_bridge_processes(prefix);
    crate::log::verbose(format!("stopped Wine bridge for {prefix}"));
}

fn stop_orphaned_bridges(live: &HashSet<String>) {
    kill_our_bridge_processes_except(live);
}

fn spawn_bridge(prefix: &Prefix, bridge: &Path) -> Result<Child, String> {
    let runtime = env::var("XDG_RUNTIME_DIR").unwrap_or_else(|_| "/tmp".to_string());
    let mut command = Command::new(&prefix.wine);
    command
        .arg(bridge)
        .arg("--rpc")
        .arg(&runtime)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    for (key, value) in &prefix.environ {
        command.env(key, value);
    }

    command.env("WINEPREFIX", &prefix.path);
    command.env("XDG_RUNTIME_DIR", &runtime);

    command
        .spawn()
        .map_err(|error| format!("cannot start {}: {error}", prefix.wine.display()))
}

fn scan_prefixes() -> Vec<Prefix> {
    let mut prefixes: HashMap<String, Prefix> = HashMap::new();
    let Ok(entries) = fs::read_dir("/proc") else {
        return Vec::new();
    };

    for entry in entries.flatten() {
        let pid = entry.file_name();
        let Some(pid) = pid.to_str() else {
            continue;
        };
        if !pid.chars().all(|ch| ch.is_ascii_digit()) {
            continue;
        }

        let proc_dir = PathBuf::from("/proc").join(pid);
        let environ = read_environ(&proc_dir.join("environ"));
        let Some(path) = environ
            .get("WINEPREFIX")
            .cloned()
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let path = normalize_prefix(&path);
        let cmdline = read_cmdline(&proc_dir.join("cmdline"));
        let exe = fs::read_link(proc_dir.join("exe")).ok();

        let prefix = prefixes.entry(path.clone()).or_insert_with(|| Prefix {
            path: path.clone(),
            wine: PathBuf::new(),
            environ: environ
                .iter()
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
            steam_app_id: steam_app_id(&environ),
            foreign_bridge: false,
            our_bridge: false,
            game_running: false,
        });

        if prefix.steam_app_id.is_none() {
            prefix.steam_app_id = steam_app_id(&environ);
        }

        if is_wineserver(exe.as_deref(), &cmdline) {
            if let Some(wine) = exe.as_deref().and_then(wine_from_wineserver) {
                prefix.wine = wine;
                prefix.environ = environ
                    .iter()
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect();
                prefix.steam_app_id = steam_app_id(&environ).or(prefix.steam_app_id.clone());
            }
        }

        if cmdline_has_our_bridge(&cmdline) {
            prefix.our_bridge = true;
        } else if cmdline_has_foreign_bridge(&cmdline) {
            prefix.foreign_bridge = true;
        }

        if !is_prefix_helper(exe.as_deref(), &cmdline) {
            prefix.game_running = true;
        }
    }

    prefixes
        .into_values()
        .filter(|prefix| !prefix.wine.as_os_str().is_empty())
        .collect()
}

fn read_environ(path: &Path) -> HashMap<String, String> {
    let Ok(bytes) = fs::read(path) else {
        return HashMap::new();
    };

    parse_environ(&bytes)
}

fn parse_environ(bytes: &[u8]) -> HashMap<String, String> {
    let mut environ = HashMap::new();

    for entry in bytes.split(|byte| *byte == 0) {
        if entry.is_empty() {
            continue;
        }

        let Ok(text) = std::str::from_utf8(entry) else {
            continue;
        };
        let Some((key, value)) = text.split_once('=') else {
            continue;
        };
        environ.insert(key.to_string(), value.to_string());
    }

    environ
}

fn read_cmdline(path: &Path) -> String {
    fs::read(path)
        .ok()
        .map(|bytes| {
            bytes
                .split(|byte| *byte == 0)
                .filter(|part| !part.is_empty())
                .map(|part| String::from_utf8_lossy(part).into_owned())
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default()
}

fn normalize_prefix(path: &str) -> String {
    path.trim_end_matches('/').to_string()
}

fn is_wineserver(exe: Option<&Path>, cmdline: &str) -> bool {
    if let Some(exe) = exe {
        if exe
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("wineserver"))
        {
            return true;
        }
    }

    cmdline
        .split_whitespace()
        .next()
        .is_some_and(|arg| arg.ends_with("wineserver") || arg.ends_with("wineserver64"))
}

fn wine_from_wineserver(exe: &Path) -> Option<PathBuf> {
    let resolved = fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
    let dir = resolved.parent()?;

    for name in ["wine", "wine64"] {
        let wine = dir.join(name);
        if wine.is_file() {
            return Some(wine);
        }
    }

    None
}

fn is_prefix_helper(exe: Option<&Path>, cmdline: &str) -> bool {
    if is_wineserver(exe, cmdline) {
        return true;
    }

    if cmdline.trim().is_empty() {
        return true;
    }

    // The helper starts `wine <config>/bridge.exe`. That host process is not
    // the game. Counting it as the game made the watcher stop the bridge as
    // soon as wine reparented bridge.exe.
    if cmdline_has_our_bridge(cmdline) || cmdline_is_our_start_bridge(cmdline) {
        return true;
    }

    let path = cmdline
        .split_whitespace()
        .next()
        .map(|arg| arg.replace('\\', "/").to_ascii_lowercase())
        .unwrap_or_default();
    let name = path.rsplit('/').next().unwrap_or(&path);

    // After the game exits, Wine still leaves daemons such as lsass.exe.
    // Those live under system32/syswow64 and must not keep the session open.
    if path.contains("/windows/system32/") || path.contains("/windows/syswow64/") {
        return true;
    }

    matches!(
        name,
        "start.exe"
            | "xalia.exe"
            | "bridge.exe"
            | "steam.exe"
            | "gameoverlayui.exe"
            | "iscriptevaluator.exe"
    )
}

fn kill_our_bridge_processes(prefix: &str) {
    for pid in our_bridge_pids(Some(prefix), None) {
        kill_pid(&pid);
    }
}

fn kill_our_bridge_processes_except(live: &HashSet<String>) {
    for pid in our_bridge_pids(None, Some(live)) {
        kill_pid(&pid);
    }
}

fn our_bridge_pids(prefix: Option<&str>, live: Option<&HashSet<String>>) -> Vec<String> {
    let mut pids = Vec::new();
    let Ok(entries) = fs::read_dir("/proc") else {
        return pids;
    };

    for entry in entries.flatten() {
        let pid = entry.file_name();
        let Some(pid) = pid.to_str() else {
            continue;
        };
        if !pid.chars().all(|ch| ch.is_ascii_digit()) {
            continue;
        }

        let proc_dir = PathBuf::from("/proc").join(pid);
        let cmdline = read_cmdline(&proc_dir.join("cmdline"));
        if !cmdline_has_our_bridge(&cmdline) && !cmdline_is_our_start_bridge(&cmdline) {
            continue;
        }

        let environ = read_environ(&proc_dir.join("environ"));
        let Some(path) = environ
            .get("WINEPREFIX")
            .map(|value| normalize_prefix(value))
            .filter(|value| !value.is_empty())
        else {
            continue;
        };

        if let Some(wanted) = prefix {
            if path != wanted {
                continue;
            }
        }
        if let Some(live) = live {
            if live.contains(&path) {
                continue;
            }
        }

        pids.push(pid.to_string());
    }

    pids
}

fn cmdline_is_our_start_bridge(cmdline: &str) -> bool {
    let lower = cmdline.to_ascii_lowercase();
    lower.contains("start.exe")
        && lower.contains("bridge.exe")
        && lower.contains("sharkord-rpc-helper")
}

fn kill_pid(pid: &str) {
    let _ = Command::new("kill").args(["-TERM", pid]).status();
}

fn steam_app_id(environ: &HashMap<String, String>) -> Option<String> {
    ["SteamAppId", "STEAM_COMPAT_APP_ID", "SteamGameId"]
        .into_iter()
        .find_map(|key| {
            environ
                .get(key)
                .map(String::as_str)
                .filter(|value| !value.is_empty() && *value != "0")
                .map(str::to_string)
        })
}

fn running_install_scripts() -> HashSet<String> {
    let mut app_ids = HashSet::new();
    let Ok(entries) = fs::read_dir("/proc") else {
        return app_ids;
    };

    for entry in entries.flatten() {
        let pid = entry.file_name();
        let Some(pid) = pid.to_str() else {
            continue;
        };
        if !pid.chars().all(|ch| ch.is_ascii_digit()) {
            continue;
        }

        let proc_dir = PathBuf::from("/proc").join(pid);
        let cmdline = read_cmdline(&proc_dir.join("cmdline"));
        if !cmdline_is_install_script(&cmdline) {
            continue;
        }

        if let Some(app_id) = steam_app_id(&read_environ(&proc_dir.join("environ")))
            .or_else(|| app_id_from_install_script(&cmdline))
        {
            app_ids.insert(app_id);
        }
    }

    app_ids
}

fn cmdline_is_install_script(cmdline: &str) -> bool {
    cmdline.to_ascii_lowercase().contains("iscriptevaluator")
}

fn app_id_from_install_script(cmdline: &str) -> Option<String> {
    let lower = cmdline.to_ascii_lowercase();

    if let Some(rest) = lower.split("appid=").nth(1) {
        let id: String = rest.chars().take_while(|ch| ch.is_ascii_digit()).collect();
        if !id.is_empty() {
            return Some(id);
        }
    }

    let marker = "evaluatorscript_";
    let start = lower.find(marker)? + marker.len();
    let id: String = lower[start..]
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    if id.is_empty() {
        None
    } else {
        Some(id)
    }
}

fn cmdline_has_our_bridge(cmdline: &str) -> bool {
    let lower = cmdline.to_ascii_lowercase();
    lower.contains("sharkord-rpc-helper") && lower.contains("bridge.exe")
}

fn cmdline_has_foreign_bridge(cmdline: &str) -> bool {
    let lower = cmdline.to_ascii_lowercase();
    lower.contains("bridge.exe") && !cmdline_has_our_bridge(cmdline)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_wineprefix_from_environ() {
        let environ = parse_environ(b"WINEPREFIX=/tmp/pfx/\0PROTON_DISCORD_BRIDGE=1\0");
        assert_eq!(
            environ.get("WINEPREFIX").map(String::as_str),
            Some("/tmp/pfx/")
        );
        assert_eq!(
            environ.get("PROTON_DISCORD_BRIDGE").map(String::as_str),
            Some("1")
        );
    }

    #[test]
    fn detect_ge_bridge_and_our_bridge() {
        assert!(cmdline_has_foreign_bridge(
            r"c:\windows\system32\discord\bridge.exe --service"
        ));
        assert!(!cmdline_has_foreign_bridge(
            "/home/user/.config/sharkord-rpc-helper/bridge.exe --rpc /run/user/1000"
        ));
        assert!(cmdline_has_our_bridge(
            "wine /home/user/.config/sharkord-rpc-helper/bridge.exe --rpc /run/user/1000"
        ));
    }

    #[test]
    fn wine_binary_sits_next_to_wineserver() {
        let dir = env::temp_dir().join(format!(
            "sharkord-rpc-wine-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let wineserver = dir.join("wineserver");
        let wine = dir.join("wine");
        fs::write(&wineserver, []).unwrap();
        fs::write(&wine, []).unwrap();

        assert_eq!(
            wine_from_wineserver(&wineserver).as_deref(),
            Some(wine.as_path())
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn skip_when_proton_already_started_a_bridge() {
        assert!(cmdline_has_foreign_bridge("bridge.exe --service"));
        assert!(!cmdline_has_our_bridge("bridge.exe --service"));
    }

    #[test]
    fn wine_helpers_are_not_the_game() {
        assert!(is_prefix_helper(None, "wineserver"));
        assert!(is_prefix_helper(
            None,
            r"Z:\home\oleg\.config\sharkord-rpc-helper\bridge.exe --rpc /run/user/1000"
        ));
        assert!(is_prefix_helper(None, "xalia.exe"));
        assert!(is_prefix_helper(None, "iscriptevaluator.exe"));
        assert!(is_prefix_helper(None, r"C:\windows\system32\lsass.exe"));
        assert!(is_prefix_helper(None, ""));
        assert!(is_prefix_helper(
            None,
            "/home/user/.local/share/Steam/steamapps/common/Proton/files/bin/wine /home/user/.config/sharkord-rpc-helper/bridge.exe --rpc /run/user/1000"
        ));
        assert!(!is_prefix_helper(None, r"C:\Program Files\REPO\REPO.exe"));
        assert!(!is_prefix_helper(
            None,
            "/home/user/.local/share/Steam/steamapps/common/Proton/files/bin/wine64-preloader /home/user/.local/share/Steam/steamapps/common/Proton/files/bin/wine64 C:\\Program Files\\REPO\\REPO.exe"
        ));
    }

    #[test]
    fn reads_steam_install_script_app_id() {
        let cmdline = "reaper SteamLaunch AppId=447040 Install=1 -- proton run iscriptevaluator.exe legacycompat\\evaluatorscript_447040.vdf";
        assert!(cmdline_is_install_script(cmdline));
        assert_eq!(
            app_id_from_install_script(cmdline).as_deref(),
            Some("447040")
        );
        assert!(!cmdline_is_install_script(
            "proton run Watch_Dogs2.exe -eac_launcher"
        ));
    }
}
