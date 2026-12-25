use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config;

pub const CACHE_MAX_AGE: Duration = Duration::from_hours(24);

#[derive(Clone)]
pub struct DetectableDb {
    apps: Vec<App>,
    by_steam: HashMap<String, usize>,
    exclusions: Exclusions,
}

#[derive(Clone, Deserialize, Serialize)]
struct CacheFile {
    fetched_at: u64,
    apps: Vec<App>,
    exclusions: Exclusions,
}

#[derive(Clone, Deserialize, Serialize)]
struct App {
    id: String,
    name: String,
    executables: Vec<Executable>,
    steam_ids: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Executable {
    os: String,
    name: String,
    is_launcher: bool,
    arguments: Option<String>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct Exclusions {
    executables: Vec<String>,
    patterns: Vec<String>,
}

pub struct ProcessInfo {
    pub argv0: String,
    pub args: String,
    pub steam_app_id: Option<String>,
    pub wine: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DetectedGame {
    pub id: String,
    pub name: String,
}

pub fn cache_path() -> Result<std::path::PathBuf, String> {
    config::detectable_cache_path()
}

pub fn clear_cache() -> Result<(), String> {
    clear_cache_at(&cache_path()?)
}

fn clear_cache_at(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("cannot remove {}: {error}", path.display())),
    }
}

pub fn load_cache() -> Option<(DetectableDb, bool)> {
    let path = cache_path().ok()?;
    let text = fs::read_to_string(&path).ok()?;
    let cache: CacheFile = serde_json::from_str(&text).ok()?;
    let stale = now_secs().saturating_sub(cache.fetched_at) > CACHE_MAX_AGE.as_secs();
    Some((
        DetectableDb::from_parts(cache.apps, cache.exclusions),
        stale,
    ))
}

pub fn save_cache(db: &DetectableDb) -> Result<(), String> {
    let path = cache_path()?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)
            .map_err(|error| format!("cannot create {}: {error}", dir.display()))?;
        restrict_dir(dir)?;
    }

    let cache = CacheFile {
        fetched_at: now_secs(),
        apps: db.apps.clone(),
        exclusions: db.exclusions.clone(),
    };
    let text = serde_json::to_string(&cache)
        .map_err(|error| format!("cannot encode detectable cache: {error}"))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text).map_err(|error| format!("cannot write {}: {error}", tmp.display()))?;
    restrict_file(&tmp)?;
    fs::rename(&tmp, &path)
        .map_err(|error| format!("cannot replace {}: {error}", path.display()))?;
    restrict_file(&path)?;
    Ok(())
}

pub fn parse_download(apps: &Value, exclusions: &Value) -> Result<DetectableDb, String> {
    let raw_apps = apps
        .as_array()
        .ok_or_else(|| "detectable list is not an array".to_string())?;
    let mut parsed = Vec::new();

    for entry in raw_apps {
        let Some(id) = entry.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(name) = entry.get("name").and_then(Value::as_str) else {
            continue;
        };
        if id.is_empty() || name.is_empty() {
            continue;
        }

        let mut executables = Vec::new();
        if let Some(list) = entry.get("executables").and_then(Value::as_array) {
            for executable in list {
                let Some(os) = executable.get("os").and_then(Value::as_str) else {
                    continue;
                };
                let Some(exe_name) = executable.get("name").and_then(Value::as_str) else {
                    continue;
                };
                if os.is_empty() || exe_name.is_empty() {
                    continue;
                }
                executables.push(Executable {
                    os: os.to_string(),
                    name: exe_name.to_ascii_lowercase(),
                    is_launcher: executable
                        .get("is_launcher")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    arguments: executable
                        .get("arguments")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                        .map(str::to_string),
                });
            }
        }

        let mut steam_ids = Vec::new();
        if let Some(skus) = entry.get("third_party_skus").and_then(Value::as_array) {
            for sku in skus {
                if sku.get("distributor").and_then(Value::as_str) != Some("steam") {
                    continue;
                }
                if let Some(steam_id) = sku.get("id").and_then(Value::as_str) {
                    if !steam_id.is_empty() {
                        steam_ids.push(steam_id.to_string());
                    }
                }
            }
        }

        if executables.is_empty() && steam_ids.is_empty() {
            continue;
        }

        parsed.push(App {
            id: id.to_string(),
            name: name.to_string(),
            executables,
            steam_ids,
        });
    }

    Ok(DetectableDb::from_parts(
        parsed,
        parse_exclusions(exclusions),
    ))
}

impl DetectableDb {
    fn from_parts(apps: Vec<App>, exclusions: Exclusions) -> Self {
        let mut by_steam = HashMap::new();
        for (index, app) in apps.iter().enumerate() {
            for steam_id in &app.steam_ids {
                by_steam.entry(steam_id.clone()).or_insert(index);
            }
        }

        Self {
            apps,
            by_steam,
            exclusions,
        }
    }

    pub fn detect(&self, processes: &[ProcessInfo]) -> Vec<DetectedGame> {
        let mut found = HashMap::new();

        for process in processes {
            if self.excluded(process) || is_infrastructure(process) {
                continue;
            }

            if let Some(game) = self.match_executable(process) {
                found.insert(game.id.clone(), game);
                continue;
            }

            if let Some(game) = self.match_steam(process) {
                found.entry(game.id.clone()).or_insert(game);
            }
        }

        let mut games: Vec<DetectedGame> = found.into_values().collect();
        games.sort_by(|left, right| left.id.cmp(&right.id));
        games
    }

    fn match_executable(&self, process: &ProcessInfo) -> Option<DetectedGame> {
        let path = normalize_path(&process.argv0);
        let candidates = path_candidates(&path);
        let basename = candidates.first().cloned().unwrap_or_default();
        let want_os = detectable_os(process);

        for app in &self.apps {
            for executable in &app.executables {
                if executable.is_launcher || executable.os != want_os {
                    continue;
                }
                if !executable_matches(executable, &candidates, &basename) {
                    continue;
                }
                if let Some(arguments) = &executable.arguments {
                    if !process.args.contains(arguments) {
                        continue;
                    }
                }
                return Some(DetectedGame {
                    id: app.id.clone(),
                    name: app.name.clone(),
                });
            }
        }

        None
    }

    fn match_steam(&self, process: &ProcessInfo) -> Option<DetectedGame> {
        let steam_id = process.steam_app_id.as_deref()?;
        if steam_id.is_empty() || steam_id == "0" {
            return None;
        }

        let index = *self.by_steam.get(steam_id)?;
        let app = self.apps.get(index)?;
        Some(DetectedGame {
            id: app.id.clone(),
            name: app.name.clone(),
        })
    }

    fn excluded(&self, process: &ProcessInfo) -> bool {
        let basename = basename(&normalize_path(&process.argv0));
        if self
            .exclusions
            .executables
            .iter()
            .any(|name| name == &basename)
        {
            return true;
        }

        self.exclusions
            .patterns
            .iter()
            .any(|pattern| pattern_matches(pattern, &basename))
    }
}

fn parse_exclusions(value: &Value) -> Exclusions {
    let mut exclusions = Exclusions::default();
    if let Some(list) = value.get("executables").and_then(Value::as_array) {
        for entry in list {
            if let Some(name) = entry.as_str() {
                exclusions.executables.push(name.to_ascii_lowercase());
            }
        }
    }
    if let Some(list) = value.get("patterns").and_then(Value::as_array) {
        for entry in list {
            if let Some(pattern) = entry.as_str() {
                exclusions.patterns.push(pattern.to_string());
            }
        }
    }
    exclusions
}

fn executable_matches(executable: &Executable, candidates: &[String], basename: &str) -> bool {
    if let Some(exact) = executable.name.strip_prefix('>') {
        return basename == exact;
    }

    candidates
        .iter()
        .any(|candidate| candidate == &executable.name)
}

fn detectable_os(process: &ProcessInfo) -> &'static str {
    if process.wine || (!cfg!(windows) && process.argv0.to_ascii_lowercase().ends_with(".exe")) {
        return "win32";
    }

    #[cfg(windows)]
    {
        "win32"
    }
    #[cfg(target_os = "macos")]
    {
        "darwin"
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        "linux"
    }
}

fn path_candidates(path: &str) -> Vec<String> {
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    let mut candidates = Vec::new();

    for index in 0..parts.len() {
        candidates.push(parts[index..].join("/"));
    }

    // Discord lists macOS games as `Hearthstone.app`, while the process path is
    // `.../Hearthstone.app/Contents/MacOS/Hearthstone`.
    for (index, part) in parts.iter().enumerate() {
        if part.ends_with(".app") {
            candidates.push((*part).to_string());
            for start in 0..=index {
                candidates.push(parts[start..=index].join("/"));
            }
        }
    }

    let extra: Vec<String> = candidates
        .iter()
        .flat_map(|candidate| {
            [
                candidate.replace(".x64", ""),
                candidate.replace("x64", ""),
                candidate.replace("_64", ""),
                candidate.replace("64", ""),
            ]
        })
        .collect();
    candidates.extend(extra);
    candidates
}

fn normalize_path(path: &str) -> String {
    path.trim()
        .trim_matches('"')
        .replace('\\', "/")
        .to_ascii_lowercase()
}

fn basename(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_string()
}

fn is_infrastructure(process: &ProcessInfo) -> bool {
    let name = basename(&normalize_path(&process.argv0));
    const NAMES: &[&str] = &[
        "steam",
        "steam.exe",
        "steam_osx",
        "steamwebhelper",
        "steamwebhelper.exe",
        "reaper",
        "proton",
        "wineserver",
        "wineserver64",
        "winedevice.exe",
        "services.exe",
        "plugplay.exe",
        "rpcss.exe",
        "explorer.exe",
        "svchost.exe",
        "wineboot.exe",
        "start.exe",
        "tabtip.exe",
        "gameoverlayui",
        "gameoverlayui.exe",
        "sharkord-rpc-helper",
        "bridge.exe",
    ];

    NAMES.contains(&name.as_str())
        || name.starts_with("steamlinuxruntime")
        || name.starts_with("pv-")
        || name.starts_with("pressure-vessel")
}

fn pattern_matches(pattern: &str, basename: &str) -> bool {
    if pattern == r"vcredist.*\.exe$" {
        return basename.starts_with("vcredist") && basename.ends_with(".exe");
    }

    false
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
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

pub fn detected_ids(games: &[DetectedGame]) -> HashSet<String> {
    games.iter().map(|game| game.id.clone()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_db() -> DetectableDb {
        parse_download(
            &json!([
                {
                    "id": "1209665818464358430",
                    "name": "Balatro",
                    "executables": [
                        { "os": "win32", "name": "balatro/balatro.exe", "is_launcher": false }
                    ],
                    "third_party_skus": [
                        { "distributor": "steam", "id": "2379780" }
                    ]
                },
                {
                    "id": "70",
                    "name": "Half-Life 2",
                    "executables": [
                        {
                            "os": "win32",
                            "name": ">hl2.exe",
                            "is_launcher": false,
                            "arguments": "-game hl2"
                        }
                    ],
                    "third_party_skus": []
                },
                {
                    "id": "427520",
                    "name": "Factorio",
                    "executables": [
                        { "os": "linux", "name": "factorio", "is_launcher": false },
                        { "os": "win32", "name": "factorio.exe", "is_launcher": false },
                        { "os": "darwin", "name": "factorio.app", "is_launcher": false }
                    ],
                    "third_party_skus": [
                        { "distributor": "steam", "id": "427520" }
                    ]
                },
                {
                    "id": "launcher",
                    "name": "Launcher Game",
                    "executables": [
                        { "os": "win32", "name": "launch.exe", "is_launcher": true }
                    ],
                    "third_party_skus": []
                }
            ]),
            &json!({
                "executables": ["crashreportclient.exe"],
                "patterns": ["vcredist.*\\.exe$"]
            }),
        )
        .unwrap()
    }

    fn process(argv0: &str, args: &str, steam: Option<&str>, wine: bool) -> ProcessInfo {
        ProcessInfo {
            argv0: argv0.to_string(),
            args: args.to_string(),
            steam_app_id: steam.map(str::to_string),
            wine,
        }
    }

    #[test]
    fn matches_wine_executable_suffix() {
        let games = sample_db().detect(&[process(
            r"C:\Program Files\Balatro\Balatro.exe",
            "",
            None,
            true,
        )]);
        assert_eq!(games[0].name, "Balatro");
        assert_eq!(games[0].id, "1209665818464358430");
    }

    #[test]
    fn matches_native_executable() {
        let argv0 = if cfg!(windows) {
            r"C:\Games\Factorio\factorio.exe"
        } else if cfg!(target_os = "macos") {
            "/Applications/factorio.app/Contents/MacOS/factorio"
        } else {
            "/usr/bin/factorio"
        };
        let games = sample_db().detect(&[process(argv0, "", None, false)]);
        assert_eq!(games[0].name, "Factorio");
    }

    #[test]
    fn app_bundle_is_a_path_candidate() {
        let candidates = path_candidates("/applications/factorio.app/contents/macos/factorio");
        assert!(candidates
            .iter()
            .any(|candidate| candidate == "factorio.app"));
    }

    #[test]
    fn matches_basename_and_arguments() {
        let games = sample_db().detect(&[process("hl2.exe", "-game hl2", None, true)]);
        assert_eq!(games[0].name, "Half-Life 2");
    }

    #[test]
    fn matches_steam_app_id_when_executable_is_unknown() {
        let games = sample_db().detect(&[process(
            "/steamapps/common/Balatro/balatro.x86_64",
            "",
            Some("2379780"),
            false,
        )]);
        assert_eq!(games[0].name, "Balatro");
    }

    #[test]
    fn skips_launchers_exclusions_and_steam_helpers() {
        let db = sample_db();
        assert!(db
            .detect(&[process("launch.exe", "", None, true)])
            .is_empty());
        assert!(db
            .detect(&[process("crashreportclient.exe", "", Some("2379780"), true)])
            .is_empty());
        assert!(db
            .detect(&[process("reaper", "", Some("2379780"), false)])
            .is_empty());
        assert!(db
            .detect(&[process("vcredist_x64.exe", "", None, true)])
            .is_empty());
    }

    #[test]
    fn clear_cache_removes_the_downloaded_file() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sharkord-detectable-cache-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("detectable.json");
        fs::write(&path, "{}").unwrap();

        clear_cache_at(&path).unwrap();
        assert!(!path.exists());
        clear_cache_at(&path).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }
}
