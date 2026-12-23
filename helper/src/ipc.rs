use std::collections::HashMap;
use std::io;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use interprocess::local_socket::prelude::*;
#[cfg(unix)]
use interprocess::local_socket::GenericFilePath;
#[cfg(windows)]
use interprocess::local_socket::GenericNamespaced;
use interprocess::local_socket::{ListenerOptions, Stream};
use serde_json::{json, Value};

use crate::activity::rpc_to_gateway;
use crate::api::Api;
use crate::detect;
use crate::discord::Discord;
use crate::frame::{read_frame, write_frame, OP_CLOSE, OP_FRAME, OP_HANDSHAKE, OP_PING, OP_PONG};

pub(crate) struct Live {
    activities: HashMap<u64, Value>,
    pub scanned: HashMap<String, Value>,
}

pub fn serve(api: Api, discord: Discord) -> io::Result<()> {
    let listener = bind_first()?;
    let live = Arc::new(Mutex::new(Live {
        activities: HashMap::new(),
        scanned: HashMap::new(),
    }));
    let next_id = Arc::new(Mutex::new(1u64));

    {
        let api = api.clone();
        thread::spawn(move || loop {
            thread::sleep(Duration::from_secs(15));
            if let Err(error) = api.ping() {
                eprintln!("ping failed: {error}");
            }
        });
    }

    detect::start(api.clone(), discord.clone(), Arc::clone(&live));

    eprintln!("listening for Discord RPC");

    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                let api = api.clone();
                let discord = discord.clone();
                let live = Arc::clone(&live);
                let next_id = Arc::clone(&next_id);
                thread::spawn(move || {
                    let id = {
                        let mut counter = next_id.lock().unwrap();
                        let id = *counter;
                        *counter += 1;
                        id
                    };
                    if let Err(error) = handle_client(stream, api, discord, live, id) {
                        eprintln!("rpc client ended: {error}");
                    }
                });
            }
            Err(error) => eprintln!("accept failed: {error}"),
        }
    }

    Ok(())
}

fn handle_client(
    mut stream: Stream,
    api: Api,
    discord: Discord,
    live: Arc<Mutex<Live>>,
    id: u64,
) -> io::Result<()> {
    let (opcode, payload) = read_frame(&mut stream)?;
    if opcode != OP_HANDSHAKE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "expected handshake",
        ));
    }

    let handshake: Value = serde_json::from_slice(&payload)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let client_id = handshake
        .get("client_id")
        .and_then(Value::as_str)
        .unwrap_or("0")
        .to_string();

    send_json(
        &mut stream,
        OP_FRAME,
        json!({
            "cmd": "DISPATCH",
            "evt": "READY",
            "data": {
                "v": 1,
                "config": {
                    "cdn_host": "cdn.discordapp.com",
                    "api_endpoint": "//discord.com/api",
                    "environment": "production"
                },
                "user": {
                    "id": "0",
                    "username": "sharkord",
                    "discriminator": "0",
                    "avatar": null,
                    "bot": false
                }
            }
        }),
    )?;

    loop {
        let (opcode, payload) = match read_frame(&mut stream) {
            Ok(frame) => frame,
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(error),
        };

        match opcode {
            OP_PING => write_frame(&mut stream, OP_PONG, &payload)?,
            OP_PONG => {}
            OP_CLOSE => break,
            OP_FRAME => {
                let message: Value = serde_json::from_slice(&payload)
                    .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
                handle_command(&mut stream, &api, &discord, &live, id, &client_id, message)?;
            }
            other => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unknown opcode {other}"),
                ));
            }
        }
    }

    clear_if_owner(&api, &live, id);
    Ok(())
}

fn handle_command(
    stream: &mut Stream,
    api: &Api,
    discord: &Discord,
    live: &Arc<Mutex<Live>>,
    id: u64,
    client_id: &str,
    message: Value,
) -> io::Result<()> {
    let cmd = message.get("cmd").and_then(Value::as_str).unwrap_or("");
    let nonce = message.get("nonce").cloned().unwrap_or(Value::Null);

    match cmd {
        "SET_ACTIVITY" => {
            let activity = message
                .pointer("/args/activity")
                .cloned()
                .unwrap_or(Value::Null);
            let gateway = if activity.is_null() {
                None
            } else {
                let has_name = activity
                    .get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.is_empty());
                let app_name = if has_name {
                    None
                } else {
                    discord.application_name(client_id)
                };
                rpc_to_gateway(&activity, client_id, app_name.as_deref())
            };

            if !activity.is_null() && gateway.is_none() {
                return send_error(stream, nonce, 4000, "invalid activity");
            }

            let snapshot = {
                let mut state = live.lock().unwrap_or_else(|error| error.into_inner());
                match &gateway {
                    Some(value) => {
                        state.activities.insert(id, value.clone());
                    }
                    None => {
                        state.activities.remove(&id);
                    }
                }
                activity_list(&state)
            };

            if let Err(error) = api.post_activities(&snapshot) {
                eprintln!("activity post failed: {error}");
            }

            send_json(
                stream,
                OP_FRAME,
                json!({
                    "cmd": "SET_ACTIVITY",
                    "data": gateway,
                    "evt": null,
                    "nonce": nonce
                }),
            )
        }
        "SUBSCRIBE" | "UNSUBSCRIBE" => send_json(
            stream,
            OP_FRAME,
            json!({
                "cmd": cmd,
                "data": null,
                "evt": message.get("evt").cloned().unwrap_or(Value::Null),
                "nonce": nonce
            }),
        ),
        _ => send_error(stream, nonce, 4002, "unknown command"),
    }
}

fn send_error(stream: &mut Stream, nonce: Value, code: i64, message: &str) -> io::Result<()> {
    send_json(
        stream,
        OP_FRAME,
        json!({
            "cmd": "DISPATCH",
            "evt": "ERROR",
            "data": { "code": code, "message": message },
            "nonce": nonce
        }),
    )
}

fn send_json(stream: &mut Stream, opcode: u32, value: Value) -> io::Result<()> {
    let payload = serde_json::to_vec(&value)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    write_frame(stream, opcode, &payload)
}

pub(crate) fn activity_list(live: &Live) -> Vec<Value> {
    let mut out: Vec<Value> = live.activities.values().cloned().collect();
    let rpc_ids: std::collections::HashSet<String> = out
        .iter()
        .filter_map(|activity| {
            activity
                .get("application_id")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    let rpc_names: std::collections::HashSet<String> = out
        .iter()
        .filter_map(|activity| {
            activity
                .get("name")
                .and_then(Value::as_str)
                .map(normalized_name)
        })
        .filter(|name| !name.is_empty())
        .collect();

    for (id, activity) in &live.scanned {
        let name = normalized_name(activity.get("name").and_then(Value::as_str).unwrap_or(""));
        if !rpc_ids.contains(id) && (name.is_empty() || !rpc_names.contains(&name)) {
            out.push(activity.clone());
        }
    }

    out
}

fn normalized_name(name: &str) -> String {
    name.chars()
        .filter(|ch| ch.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn clear_if_owner(api: &Api, live: &Arc<Mutex<Live>>, id: u64) {
    let snapshot = {
        let mut state = live.lock().unwrap_or_else(|error| error.into_inner());
        if state.activities.remove(&id).is_none() {
            return;
        }
        activity_list(&state)
    };

    if let Err(error) = api.post_activities(&snapshot) {
        eprintln!("clear failed: {error}");
    }
}

fn bind_first() -> io::Result<interprocess::local_socket::Listener> {
    let mut last_error = io::Error::new(io::ErrorKind::AddrInUse, "no free discord-ipc slot");

    for index in 0..10 {
        match bind_slot(index) {
            Ok(listener) => {
                eprintln!("bound discord-ipc-{index}");
                return Ok(listener);
            }
            Err(error) => last_error = error,
        }
    }

    Err(last_error)
}

fn bind_slot(index: u8) -> io::Result<interprocess::local_socket::Listener> {
    #[cfg(unix)]
    {
        let path = unix_dir().join(format!("discord-ipc-{index}"));
        reclaim_stale_socket(&path)?;
        let name = path.to_fs_name::<GenericFilePath>()?;
        ListenerOptions::new().name(name).create_sync()
    }
    #[cfg(windows)]
    {
        let name = format!("discord-ipc-{index}");
        let name = name.to_ns_name::<GenericNamespaced>()?;
        ListenerOptions::new().name(name).create_sync()
    }
}

#[cfg(unix)]
fn unix_dir() -> std::path::PathBuf {
    for key in ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"] {
        if let Ok(value) = std::env::var(key) {
            if !value.is_empty() {
                return std::path::PathBuf::from(value);
            }
        }
    }
    std::path::PathBuf::from("/tmp")
}

#[cfg(unix)]
fn reclaim_stale_socket(path: &std::path::Path) -> io::Result<()> {
    if !path.exists() {
        return Ok(());
    }

    match std::os::unix::net::UnixStream::connect(path) {
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            "discord ipc socket is already in use",
        )),
        Err(_) => std::fs::remove_file(path),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rpc_hides_scanned_game_with_the_same_name() {
        let mut live = Live {
            activities: HashMap::new(),
            scanned: HashMap::new(),
        };
        live.activities.insert(
            1,
            json!({
                "name": "R.E.P.O.",
                "application_id": "1412070858389717093",
                "details": "Main Menu"
            }),
        );
        live.scanned.insert(
            "1344368447928401961".into(),
            json!({
                "name": "R.E.P.O.",
                "application_id": "1344368447928401961"
            }),
        );

        let list = activity_list(&live);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["application_id"], "1412070858389717093");
    }

    #[test]
    fn rpc_hides_scanned_game_when_punctuation_differs() {
        let mut live = Live {
            activities: HashMap::new(),
            scanned: HashMap::new(),
        };
        live.activities.insert(
            1,
            json!({
                "name": "Casualties Unknown",
                "application_id": "1506330530394804254",
                "details": "Preparing for an expedition"
            }),
        );
        live.scanned.insert(
            "999".into(),
            json!({
                "name": "Casualties: Unknown",
                "application_id": "999"
            }),
        );

        let list = activity_list(&live);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["name"], "Casualties Unknown");
        assert_eq!(list[0]["details"], "Preparing for an expedition");
    }
}
