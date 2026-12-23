use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::config;

const POLL: Duration = Duration::from_millis(150);
const RETRY_DELAY: Duration = Duration::from_secs(30);

struct Prefix {
    path: String,
    wine: PathBuf,
    environ: Vec<(String, String)>,
    foreign_bridge: bool,
    our_bridge: bool,
}

struct Watch {
    child: Child,
}

pub fn start(enabled: bool) {
    thread::spawn(move || {
        if let Err(error) = watch(enabled) {
            eprintln!("proton bridge watcher failed: {error}");
        }
    });
}

fn watch(enabled: bool) -> Result<(), String> {
    let mut children: HashMap<String, Watch> = HashMap::new();
    let mut failed_at: HashMap<String, Instant> = HashMap::new();
    let mut warned_late: HashSet<String> = HashSet::new();
    let mut warned_disabled = false;
    let mut warned_missing = false;
    let mut first_scan = true;

    loop {
        let prefixes = scan_prefixes();
        let live: HashSet<String> = prefixes.iter().map(|prefix| prefix.path.clone()).collect();
        let bridge = config::bridge_path().ok().filter(|path| path.is_file());

        let mut exited = Vec::new();
        children.retain(|path, watch| {
            if live.contains(path) {
                if matches!(watch.child.try_wait(), Ok(None)) {
                    true
                } else {
                    exited.push(path.clone());
                    false
                }
            } else {
                let _ = watch.child.kill();
                let _ = watch.child.wait();
                false
            }
        });
        for path in exited {
            failed_at.insert(path, Instant::now());
        }

        failed_at.retain(|path, _| live.contains(path));
        warned_late.retain(|path| live.contains(path));

        if !prefixes.is_empty() && !enabled && !warned_disabled {
            eprintln!(
                "Proton/Wine injection is off. For GE-Proton or Proton-CachyOS set PROTON_DISCORD_BRIDGE=1, or run sharkord-rpc-helper --download-bridge and sharkord-rpc-helper --bridge."
            );
            warned_disabled = true;
        }

        if enabled && !prefixes.is_empty() && bridge.is_none() && !warned_missing {
            eprintln!("bridge.exe is missing. Run sharkord-rpc-helper --download-bridge.");
            warned_missing = true;
        }

        if enabled {
            if let Some(bridge) = bridge.as_deref() {
                for prefix in &prefixes {
                    if first_scan
                        && !prefix.foreign_bridge
                        && !prefix.our_bridge
                        && warned_late.insert(prefix.path.clone())
                    {
                        eprintln!(
                            "A Proton or Wine game is already running in {}. Restart the game after the helper starts the bridge.",
                            prefix.path
                        );
                    }

                    if children.contains_key(&prefix.path)
                        || prefix.our_bridge
                        || prefix.foreign_bridge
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
                        Ok(mut child) => {
                            thread::sleep(Duration::from_millis(150));
                            match child.try_wait() {
                                Ok(Some(_)) => {
                                    eprintln!("Wine bridge exited for {}", prefix.path);
                                    failed_at.insert(prefix.path.clone(), Instant::now());
                                }
                                _ => {
                                    eprintln!("started Wine bridge for {}", prefix.path);
                                    failed_at.remove(&prefix.path);
                                    children.insert(prefix.path.clone(), Watch { child });
                                }
                            }
                        }
                        Err(error) => {
                            eprintln!("wine bridge failed for {}: {error}", prefix.path);
                            failed_at.insert(prefix.path.clone(), Instant::now());
                        }
                    }
                }
            }
        }

        first_scan = false;
        thread::sleep(POLL);
    }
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
            foreign_bridge: false,
            our_bridge: false,
        });

        if is_wineserver(exe.as_deref(), &cmdline) {
            if let Some(wine) = exe.as_deref().and_then(wine_from_wineserver) {
                prefix.wine = wine;
                prefix.environ = environ
                    .iter()
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect();
            }
        }

        if cmdline_has_our_bridge(&cmdline) {
            prefix.our_bridge = true;
        } else if cmdline_has_foreign_bridge(&cmdline) {
            prefix.foreign_bridge = true;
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
}
