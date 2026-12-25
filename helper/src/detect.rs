use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use sysinfo::{ProcessRefreshKind, RefreshKind, System, UpdateKind};

use crate::activity::detected_activity;
use crate::detectable::{self, DetectableDb, DetectedGame, ProcessInfo};
use crate::discord::Discord;
use crate::ipc::Live;

const SCAN: Duration = Duration::from_secs(5);
const RETRY: Duration = Duration::from_secs(60);

pub fn start(discord: Discord, live: Arc<Mutex<Live>>) {
    thread::spawn(move || watch(discord, live));
}

fn watch(discord: Discord, live: Arc<Mutex<Live>>) {
    let mut db = None;
    let mut started: HashMap<String, i64> = HashMap::new();
    let mut last_ids = HashSet::new();
    let mut next_fetch = std::time::Instant::now();

    loop {
        if std::time::Instant::now() >= next_fetch {
            match load_db(&discord, db.is_none()) {
                Ok((loaded, refresh_after)) => {
                    db = Some(loaded);
                    next_fetch = std::time::Instant::now() + refresh_after;
                }
                Err(error) => {
                    crate::log::verbose(format!("detectable list unavailable: {error}"));
                    if db.is_none() {
                        publish(&live, &[], &mut started, &mut last_ids);
                    }
                    next_fetch = std::time::Instant::now() + RETRY;
                }
            }
        }

        if let Some(db) = db.as_ref() {
            let games = db.detect(&list_processes());
            publish(&live, &games, &mut started, &mut last_ids);
        }

        thread::sleep(SCAN);
    }
}

fn load_db(discord: &Discord, allow_cache: bool) -> Result<(DetectableDb, Duration), String> {
    if allow_cache {
        if let Some((cached, false)) = detectable::load_cache() {
            return Ok((cached, detectable::CACHE_MAX_AGE));
        }
    }

    match discord.fetch_detectable_or_server() {
        Ok(db) => {
            if let Err(error) = detectable::save_cache(&db) {
                crate::log::verbose(format!("cannot save detectable cache: {error}"));
            }
            Ok((db, detectable::CACHE_MAX_AGE))
        }
        Err(error) => {
            if let Some((cached, _)) = detectable::load_cache() {
                crate::log::verbose(format!("detectable refresh failed, using cache: {error}"));
                Ok((cached, RETRY))
            } else {
                Err(error)
            }
        }
    }
}

fn publish(
    live: &Arc<Mutex<Live>>,
    games: &[DetectedGame],
    started: &mut HashMap<String, i64>,
    last_ids: &mut HashSet<String>,
) {
    let ids = detectable::detected_ids(games);
    if ids == *last_ids {
        return;
    }
    *last_ids = ids;
    started.retain(|id, _| last_ids.contains(id));

    let mut scanned = HashMap::new();
    for game in games {
        let start = *started.entry(game.id.clone()).or_insert_with(activity_now);
        scanned.insert(
            game.id.clone(),
            detected_activity(&game.id, &game.name, start),
        );
    }

    let mut state = live.lock().unwrap_or_else(|error| error.into_inner());
    state.scanned = scanned;
    state.changed();
}

fn activity_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn list_processes() -> Vec<ProcessInfo> {
    let fields = ProcessRefreshKind::nothing()
        .without_tasks()
        .with_cmd(UpdateKind::Always)
        .with_exe(UpdateKind::Always)
        .with_environ(UpdateKind::Always);

    // Drop the raw environments after each scan. Only game metadata is needed.
    let system = match System::new_with_specifics(RefreshKind::nothing().with_processes(fields)) {
        Ok(system) => system,
        Err(error) => {
            crate::log::verbose(format!("cannot scan processes: {error}"));
            return Vec::new();
        }
    };
    system
        .processes()
        .values()
        .filter_map(|process| process_info(process.cmd(), process.exe(), process.environ()))
        .collect()
}

fn process_info(cmd: &[OsString], exe: Option<&Path>, environ: &[OsString]) -> Option<ProcessInfo> {
    // Wine can report the loader as the executable and the game as argv[0].
    let first = cmd
        .first()
        .filter(|arg| !arg.is_empty())
        .map(OsString::as_os_str);
    let image = exe.map(Path::as_os_str).filter(|path| !path.is_empty());
    let path = if cfg!(windows) {
        image.or(first)
    } else {
        first.or(image)
    }?;
    let argv0 = path.to_string_lossy().into_owned();
    let args = if cmd.is_empty() {
        argv0.clone()
    } else {
        cmd.join(OsStr::new(" ")).to_string_lossy().into_owned()
    };

    let mut steam_app_id = None;
    let mut steam_game_id = None;
    let mut wine = false;
    for entry in environ {
        let Some((key, value)) = entry.to_str().and_then(|s| s.split_once('=')) else {
            continue;
        };
        match key {
            "SteamAppId" if !value.is_empty() && value != "0" => steam_app_id = Some(value),
            "SteamGameId" if !value.is_empty() && value != "0" => steam_game_id = Some(value),
            "WINEPREFIX" if !value.is_empty() => wine = true,
            _ => {}
        }
    }

    Some(ProcessInfo {
        argv0,
        args,
        steam_app_id: steam_app_id.or(steam_game_id).map(str::to_owned),
        wine: !cfg!(windows) && wine,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_game_arguments_and_prefers_steam_app_id() {
        let cmd = ["hl2.exe".into(), "-game".into(), "hl2".into()];
        let env = ["SteamGameId=123".into(), "SteamAppId=220".into()];
        let game = process_info(&cmd, None, &env).unwrap();
        assert_eq!(game.args, "hl2.exe -game hl2");
        assert_eq!(game.steam_app_id.as_deref(), Some("220"));
    }

    #[test]
    fn falls_back_to_image_and_steam_game_id() {
        let env = ["SteamAppId=0".into(), "SteamGameId=2379780".into()];
        let game = process_info(&[], Some(Path::new("Balatro.exe")), &env).unwrap();
        assert_eq!(game.argv0, "Balatro.exe");
        assert_eq!(game.steam_app_id.as_deref(), Some("2379780"));
        assert!(process_info(&[], None, &env).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn wine_uses_the_game_command_instead_of_the_loader() {
        let cmd = [r"C:\Games\REPO.exe".into()];
        let env = ["WINEPREFIX=/games/compatdata/3241660/pfx".into()];
        let game = process_info(&cmd, Some(Path::new("/usr/bin/wine64")), &env).unwrap();
        assert_eq!(game.argv0, r"C:\Games\REPO.exe");
        assert!(game.wine);
    }

    #[cfg(windows)]
    #[test]
    fn windows_prefers_the_full_image_path() {
        let image = Path::new(r"C:\Games\Factorio\factorio.exe");
        let game = process_info(&["factorio.exe".into()], Some(image), &[]).unwrap();
        assert_eq!(Path::new(&game.argv0), image);
        assert!(!game.wine);
    }
}
