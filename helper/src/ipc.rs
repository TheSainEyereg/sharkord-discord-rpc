use std::collections::{HashMap, HashSet};
use std::io;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use interprocess::local_socket::prelude::*;
#[cfg(unix)]
use interprocess::local_socket::GenericFilePath;
#[cfg(windows)]
use interprocess::local_socket::GenericNamespaced;
use interprocess::local_socket::{ListenerNonblockingMode, ListenerOptions, Stream};
use serde_json::{json, Value};

use crate::activity::rpc_to_gateway;
use crate::api::Api;
use crate::detect;
use crate::discord::Discord;
use crate::frame::{read_frame, write_frame, OP_CLOSE, OP_FRAME, OP_HANDSHAKE, OP_PING, OP_PONG};
use crate::relay::Session;

#[cfg(all(test, unix))]
static TEST_IPC_DIR: Mutex<Option<std::path::PathBuf>> = Mutex::new(None);

// Serialize each complete frame while the same stream blocks on reads.
pub(crate) struct Writer {
    pub(crate) stream: Stream,
    pub(crate) lock: Mutex<()>,
}

impl Writer {
    pub(crate) fn send(&self, opcode: u32, payload: &[u8]) -> io::Result<()> {
        let _guard = self.lock.lock().unwrap();
        write_frame(&mut &self.stream, opcode, payload)
    }
}

struct Client {
    app: String,
    writer: Arc<Writer>,
    events: HashSet<String>,
    offers: Vec<Offer>,
}

struct Offer {
    server: usize,
    id: String,
    user: String,
    invite: bool,
    received: Instant,
}

#[derive(Default)]
pub(crate) struct Live {
    clients: HashMap<u64, Client>,
    activities: HashMap<u64, Value>,
    pub scanned: HashMap<String, Value>,
    publishers: Vec<SyncSender<()>>,
}

impl Live {
    pub fn changed(&self) {
        // One pending wake-up per server is enough. Each sender reads the latest state.
        for publisher in &self.publishers {
            let _ = publisher.try_send(());
        }
    }
}

fn sync_presence(
    live: &Mutex<Live>,
    updates: Receiver<()>,
    heartbeat: Duration,
    mut send: impl FnMut(&[Value]) -> Result<(), String>,
) {
    loop {
        let snapshot = activity_list(&live.lock().unwrap());
        // Always send the full snapshot, including clears, after a restart or missed update.
        let delay = match send(&snapshot) {
            Ok(()) => heartbeat,
            Err(error) => {
                eprintln!("activity post failed: {error}");
                heartbeat.min(Duration::from_secs(5))
            }
        };
        if let Err(RecvTimeoutError::Disconnected) = updates.recv_timeout(delay) {
            return;
        }
    }
}

pub fn serve(api: Api, discord: Discord, control: &crate::control::Control) -> io::Result<()> {
    let (mut listener, mut slot) = bind_first()?;
    if slot != 0 {
        eprintln!(
            "Helper bound discord-ipc-{slot}, not discord-ipc-0. Games connect to the first slot, so this helper may miss IPC. Restart the other Discord clients. The helper will take discord-ipc-0 when that slot is free."
        );
    }
    listener.set_nonblocking(ListenerNonblockingMode::Accept)?;
    let own_slot = Arc::new(AtomicU8::new(slot));
    let live = Arc::new(Mutex::new(Live::default()));
    let next_id = Arc::new(Mutex::new(1u64));

    let mut publishers = Vec::new();
    for server in 0..api.server_count() {
        let (publisher, updates) = sync_channel(1);
        live.lock().unwrap().publishers.push(publisher);
        let state = Arc::clone(&live);
        let sender = api.clone();
        publishers.push(thread::spawn(move || {
            sync_presence(&state, updates, Duration::from_secs(15), |snapshot| {
                sender.post_activities(server, snapshot)
            });
            let _ = sender.post_activities(server, &[]);
        }));

        let api = api.clone();
        let live = Arc::clone(&live);
        thread::spawn(move || poll_events(&api, &live, server));
    }

    detect::start(discord.clone(), Arc::clone(&live));

    crate::log::verbose("listening for Discord RPC");

    control.ready(slot, api.server_count())?;
    while !control.stopping()? {
        if let Some(first) = take_first_slot(slot) {
            first.set_nonblocking(ListenerNonblockingMode::Accept)?;
            listener = first;
            slot = 0;
            own_slot.store(0, Ordering::Relaxed);
            control.ready(slot, api.server_count())?;
            crate::log::verbose("bound discord-ipc-0");
        }

        match listener.accept() {
            Ok(stream) => {
                let api = api.clone();
                let discord = discord.clone();
                let live = Arc::clone(&live);
                let next_id = Arc::clone(&next_id);
                let own_slot = Arc::clone(&own_slot);
                thread::spawn(move || {
                    let id = {
                        let mut counter = next_id.lock().unwrap();
                        let id = *counter;
                        *counter += 1;
                        id
                    };
                    if let Err(error) =
                        handle_client(stream, api, discord, live.clone(), id, own_slot)
                    {
                        crate::log::verbose(format!("rpc client ended: {error}"));
                    }
                    clear_if_owner(&live, id);
                });
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(100));
            }
            Err(error) => eprintln!("accept failed: {error}"),
        }
    }

    drop(listener);
    live.lock().unwrap().publishers.clear();
    // Give each publisher a chance to clear its server without waiting on offline servers.
    let deadline = Instant::now() + Duration::from_secs(2);
    while publishers.iter().any(|worker| !worker.is_finished()) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(25));
    }
    Ok(())
}

fn handle_client(
    mut stream: Stream,
    api: Api,
    discord: Discord,
    live: Arc<Mutex<Live>>,
    id: u64,
    own_slot: Arc<AtomicU8>,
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

    let writer = Arc::new(Writer {
        stream,
        lock: Mutex::new(()),
    });
    let mut reader = &writer.stream;
    live.lock().unwrap().clients.insert(
        id,
        Client {
            app: client_id.clone(),
            writer: writer.clone(),
            events: HashSet::new(),
            offers: Vec::new(),
        },
    );
    let relay = Session::start(payload.clone(), writer.clone(), own_slot);
    send_json(
        &writer,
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
        let (opcode, payload) = match read_frame(&mut reader) {
            Ok(frame) => frame,
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(error),
        };

        match opcode {
            OP_PING => {
                relay.forward(OP_PING, &payload);
                writer.send(OP_PONG, &payload)?;
            }
            OP_PONG => relay.forward(OP_PONG, &payload),
            OP_CLOSE => break,
            OP_FRAME => {
                let message: Value = serde_json::from_slice(&payload)
                    .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
                relay.forward_frame(&message, &payload);
                handle_command(&writer, &api, &discord, &live, id, &client_id, message)?;
            }
            other => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unknown opcode {other}"),
                ));
            }
        }
    }

    Ok(())
}

fn handle_command(
    stream: &Writer,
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

            {
                let mut state = live.lock().unwrap_or_else(|error| error.into_inner());
                match &gateway {
                    Some(value) => {
                        state.activities.insert(id, value.clone());
                    }
                    None => {
                        state.activities.remove(&id);
                    }
                }
                state.changed();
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
        "SEND_ACTIVITY_JOIN_INVITE"
        | "CLOSE_ACTIVITY_REQUEST"
        | "CLOSE_ACTIVITY_JOIN_REQUEST"
        | "ACCEPT_ACTIVITY_INVITE" => {
            let invite = cmd == "ACCEPT_ACTIVITY_INVITE";
            let user = message.pointer("/args/user_id").and_then(Value::as_str);
            let offer = {
                let mut state = live.lock().unwrap();
                let client = state.clients.get_mut(&id).unwrap();
                client
                    .offers
                    .iter()
                    .position(|o| {
                        o.invite == invite
                            && Some(o.user.as_str()) == user
                            && o.received.elapsed() < Duration::from_secs(90)
                    })
                    .map(|index| client.offers.remove(index))
            };
            let Some(offer) = offer else {
                return send_error(stream, nonce, 4000, "no pending request");
            };
            let accept = matches!(cmd, "SEND_ACTIVITY_JOIN_INVITE" | "ACCEPT_ACTIVITY_INVITE");
            let result = api.session_request(
                offer.server,
                "answer",
                json!({ "id": offer.id, "applicationId": client_id, "accept": accept }),
            );
            if !matches!(
                result.as_ref().ok().and_then(|res| res["status"].as_str()),
                Some("queued" | "declined")
            ) {
                return send_error(stream, nonce, 4000, "request unavailable");
            }
            send_json(
                stream,
                OP_FRAME,
                json!({"cmd":cmd, "evt":null, "nonce":nonce, "data":null}),
            )
        }
        "SUBSCRIBE" | "UNSUBSCRIBE" => {
            if let Some(evt) = message["evt"].as_str().filter(|evt| supported_event(evt)) {
                let mut state = live.lock().unwrap();
                let client = state.clients.get_mut(&id).unwrap();
                if cmd == "SUBSCRIBE" {
                    client.events.insert(evt.to_string());
                } else {
                    client.events.remove(evt);
                }
            }
            send_json(
                stream,
                OP_FRAME,
                json!({
                    "cmd": cmd,
                    "data": null,
                    "evt": message.get("evt").cloned().unwrap_or(Value::Null),
                    "nonce": nonce
                }),
            )
        }
        _ => send_error(stream, nonce, 4002, "unknown command"),
    }
}

fn send_error(stream: &Writer, nonce: Value, code: i64, message: &str) -> io::Result<()> {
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

fn send_json(stream: &Writer, opcode: u32, value: Value) -> io::Result<()> {
    let payload = serde_json::to_vec(&value)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    stream.send(opcode, &payload)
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

fn clear_if_owner(live: &Mutex<Live>, id: u64) {
    let mut state = live.lock().unwrap_or_else(|error| error.into_inner());
    state.clients.remove(&id);
    if state.activities.remove(&id).is_some() {
        state.changed();
    }
}

fn bind_first() -> io::Result<(interprocess::local_socket::Listener, u8)> {
    let mut last_error = io::Error::new(io::ErrorKind::AddrInUse, "no free discord-ipc slot");

    for index in 0..10 {
        match bind_slot(index) {
            Ok(listener) => {
                crate::log::verbose(format!("bound discord-ipc-{index}"));
                return Ok((listener, index));
            }
            Err(error) => last_error = error,
        }
    }

    Err(last_error)
}

fn take_first_slot(current: u8) -> Option<interprocess::local_socket::Listener> {
    if current == 0 {
        return None;
    }

    bind_slot(0).ok()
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

pub(crate) fn connect_slot(index: u8) -> io::Result<Stream> {
    #[cfg(unix)]
    {
        let path = unix_dir().join(format!("discord-ipc-{index}"));
        let name = path.to_fs_name::<GenericFilePath>()?;
        Stream::connect(name)
    }
    #[cfg(windows)]
    {
        let name = format!("discord-ipc-{index}");
        let name = name.to_ns_name::<GenericNamespaced>()?;
        Stream::connect(name)
    }
}

#[cfg(unix)]
fn unix_dir() -> std::path::PathBuf {
    #[cfg(test)]
    if let Some(dir) = TEST_IPC_DIR.lock().unwrap().clone() {
        return dir;
    }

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

fn supported_event(event: &str) -> bool {
    matches!(
        event,
        "ACTIVITY_JOIN" | "ACTIVITY_SPECTATE" | "ACTIVITY_JOIN_REQUEST" | "ACTIVITY_INVITE"
    )
}

fn poll_events(api: &Api, live: &Mutex<Live>, server: usize) {
    let mut ack: Option<String> = None;
    loop {
        let subscriptions: Vec<_> = {
            let state = live.lock().unwrap();
            state
                .clients
                .values()
                .flat_map(|client| {
                    client
                        .events
                        .iter()
                        .map(|event| json!({"applicationId": client.app, "event": event}))
                })
                .collect()
        };
        if subscriptions.is_empty() && ack.is_none() {
            thread::sleep(Duration::from_secs(1));
            continue;
        }
        match api.session_request(
            server,
            "events",
            json!({"subscriptions": subscriptions, "ack":ack}),
        ) {
            Ok(reply) => {
                ack = None;
                let event = &reply["event"];
                if !event.is_null() {
                    if dispatch_event(live, server, api.server_count(), event) {
                        ack = event["receipt"].as_str().map(str::to_owned);
                    } else {
                        thread::sleep(Duration::from_secs(1));
                    }
                }
            }
            Err(_) => thread::sleep(Duration::from_secs(5)),
        }
    }
}

fn dispatch_event(live: &Mutex<Live>, server: usize, server_count: usize, event: &Value) -> bool {
    let (Some(app), Some(evt), Some(id)) = (
        event["applicationId"].as_str(),
        event["event"].as_str(),
        event["id"].as_str(),
    ) else {
        return false;
    };
    if !supported_event(evt) {
        return false;
    }
    let mut data = event["data"].clone();
    let writer = {
        let mut state = live.lock().unwrap();
        let Some(client) = state
            .clients
            .values_mut()
            .find(|c| c.app == app && c.events.contains(evt))
        else {
            return false;
        };
        if matches!(evt, "ACTIVITY_JOIN_REQUEST" | "ACTIVITY_INVITE") {
            // Game replies identify the requester by user_id alone. Sharkord IDs are server-local.
            let Some(user) = data["user"]["id"]
                .as_str()
                .and_then(|id| id.parse::<u64>().ok())
                .and_then(|id| id.checked_mul(server_count as u64))
                .and_then(|id| id.checked_add(server as u64))
            else {
                return false;
            };
            let user = user.to_string();
            data["user"]["id"] = json!(user);
            client.offers.retain(|o| {
                o.received.elapsed() < Duration::from_secs(90)
                    && !(o.server == server
                        && o.user == user
                        && o.invite == (evt == "ACTIVITY_INVITE"))
            });
            if client.offers.len() >= 32 {
                client.offers.remove(0);
            }
            client.offers.push(Offer {
                server,
                id: id.to_string(),
                user,
                invite: evt == "ACTIVITY_INVITE",
                received: Instant::now(),
            });
        } else if !data["secret"].is_string() {
            return false;
        }
        client.writer.clone()
    };
    send_json(
        &writer,
        OP_FRAME,
        json!({"cmd":"DISPATCH","evt":evt,"data":data}),
    )
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn heartbeat_replays_the_game_and_retries_a_failed_clear() {
        let (publisher, updates) = sync_channel(1);
        let mut state = Live::default();
        state.publishers.push(publisher);
        let game = json!({"name":"Example", "created_at":123});
        state.activities.insert(1, game.clone());
        let live = Mutex::new(state);
        let mut sent = Vec::new();

        sync_presence(&live, updates, Duration::ZERO, |snapshot| {
            sent.push(snapshot.to_vec());
            match sent.len() {
                2 => clear_if_owner(&live, 1),
                3 => return Err("server unavailable".into()),
                4 => live.lock().unwrap().publishers.clear(),
                _ => {}
            }
            Ok(())
        });

        assert_eq!(sent, [vec![game.clone()], vec![game], vec![], vec![]]);
    }

    #[test]
    fn slow_server_gets_latest_state_without_blocking_another_server() {
        let (slow, pending) = sync_channel(1);
        let (fast, ready) = sync_channel(1);
        let mut state = Live {
            publishers: vec![slow, fast],
            ..Live::default()
        };
        state.activities.insert(1, json!({"name":"Example"}));
        state.changed();
        ready.try_recv().unwrap();

        let live = Mutex::new(state);
        clear_if_owner(&live, 1);
        ready.try_recv().unwrap();
        pending.try_recv().unwrap();
        assert!(pending.try_recv().is_err());
        assert!(activity_list(&live.lock().unwrap()).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn only_a_matching_subscription_receives_the_dispatch() {
        let path = std::env::temp_dir().join(format!("sharkord-rpc-test-{}", std::process::id()));
        let name = path.to_fs_name::<GenericFilePath>().unwrap();
        let listener = ListenerOptions::new()
            .name(name.clone())
            .create_sync()
            .unwrap();
        let mut game = Stream::connect(name).unwrap();
        let writer = Arc::new(Writer {
            stream: listener.accept().unwrap(),
            lock: Mutex::new(()),
        });
        let live = Mutex::new(Live::default());
        live.lock().unwrap().clients.insert(
            1,
            Client {
                app: "123".into(),
                writer,
                events: HashSet::from(["ACTIVITY_JOIN".into()]),
                offers: Vec::new(),
            },
        );

        let mut event = json!({
            "applicationId": "456", "event": "ACTIVITY_JOIN", "id": "1",
            "data": { "secret": "test" }
        });
        assert!(!dispatch_event(&live, 0, 1, &event));
        event["applicationId"] = json!("123");
        event["event"] = json!("ACTIVITY_SPECTATE");
        assert!(!dispatch_event(&live, 0, 1, &event));
        event["event"] = json!("ACTIVITY_JOIN");
        assert!(dispatch_event(&live, 0, 1, &event));
        let (op, payload) = read_frame(&mut game).unwrap();
        assert_eq!(op, OP_FRAME);
        let frame: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(
            frame,
            json!({"cmd":"DISPATCH", "evt":"ACTIVITY_JOIN", "data":{"secret":"test"}})
        );

        live.lock()
            .unwrap()
            .clients
            .get_mut(&1)
            .unwrap()
            .events
            .clear();
        assert!(!dispatch_event(&live, 0, 1, &event));

        live.lock()
            .unwrap()
            .clients
            .get_mut(&1)
            .unwrap()
            .events
            .insert("ACTIVITY_JOIN_REQUEST".into());
        event["event"] = json!("ACTIVITY_JOIN_REQUEST");
        event["data"] = json!({"user":{"id":"7","username":"Player"}});
        for server in 0..2 {
            assert!(dispatch_event(&live, server, 2, &event));
            let (_, payload) = read_frame(&mut game).unwrap();
            let frame: Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(frame["data"]["user"]["id"], (14 + server).to_string());
        }
    }

    #[test]
    fn rpc_hides_scanned_game_with_the_same_name() {
        let mut live = Live::default();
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
        let mut live = Live::default();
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

    #[cfg(unix)]
    fn with_ipc_dir(test: impl FnOnce()) {
        static LOCK: Mutex<()> = Mutex::new(());
        let _guard = LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!(
            "sharkord-rpc-ipc-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        *TEST_IPC_DIR.lock().unwrap() = Some(dir.clone());
        test();
        *TEST_IPC_DIR.lock().unwrap() = None;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    fn ready(username: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "cmd": "DISPATCH",
            "evt": "READY",
            "data": { "user": { "username": username } }
        }))
        .unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn relays_set_activity_to_another_discord_socket() {
        with_ipc_dir(|| {
            let discord = bind_slot(1).unwrap();
            let (seen, activity) = std::sync::mpsc::channel();
            thread::spawn(move || {
                let mut stream = discord.accept().unwrap();
                let (opcode, _) = read_frame(&mut stream).unwrap();
                assert_eq!(opcode, OP_HANDSHAKE);
                write_frame(&mut stream, OP_FRAME, &ready("discord")).unwrap();
                loop {
                    let (opcode, payload) = read_frame(&mut stream).unwrap();
                    if opcode != OP_FRAME {
                        continue;
                    }
                    let message: Value = serde_json::from_slice(&payload).unwrap();
                    if message["cmd"] == "SET_ACTIVITY" {
                        seen.send(message).unwrap();
                        break;
                    }
                }
            });

            let helper = bind_slot(0).unwrap();
            let live = Arc::new(Mutex::new(Live::default()));
            let own_slot = Arc::new(AtomicU8::new(0));
            thread::spawn(move || {
                let stream = helper.accept().unwrap();
                let api = Api::new(&[]);
                let discord = Discord::new(api.clone());
                handle_client(stream, api, discord, live, 1, own_slot).unwrap();
            });

            let mut game = connect_slot(0).unwrap();
            write_frame(&mut game, OP_HANDSHAKE, br#"{"v":1,"client_id":"123"}"#).unwrap();
            let (opcode, payload) = read_frame(&mut game).unwrap();
            assert_eq!(opcode, OP_FRAME);
            let hello: Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(hello["evt"], "READY");

            let set = json!({
                "cmd": "SET_ACTIVITY",
                "nonce": "1",
                "args": { "pid": 1, "activity": { "name": "Chess" } }
            });
            write_frame(&mut game, OP_FRAME, &serde_json::to_vec(&set).unwrap()).unwrap();
            let (_, payload) = read_frame(&mut game).unwrap();
            let reply: Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(reply["cmd"], "SET_ACTIVITY");

            let relayed = activity
                .recv_timeout(Duration::from_secs(3))
                .expect("discord socket should receive SET_ACTIVITY");
            assert_eq!(relayed["args"]["activity"]["name"], "Chess");
        });
    }

    #[cfg(unix)]
    #[test]
    fn takes_the_first_slot_after_it_is_released() {
        with_ipc_dir(|| {
            let first = bind_slot(0).unwrap();
            let (_, slot) = bind_first().unwrap();
            assert_eq!(slot, 1);
            drop(first);
            assert!(take_first_slot(slot).is_some());
        });
    }
}
