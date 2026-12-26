use crate::worker::{lock, supervise};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use interprocess::local_socket::tokio::{prelude::*, Listener, Stream};
#[cfg(unix)]
use interprocess::local_socket::GenericFilePath;
#[cfg(windows)]
use interprocess::local_socket::GenericNamespaced;
use interprocess::local_socket::ListenerOptions;
use serde_json::{json, Value};
use tokio::sync::{watch, Mutex as AsyncMutex};
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout};

use crate::activity::rpc_to_gateway;
use crate::api::{Api, LocalClients};
use crate::detect;
use crate::discord::Discord;
use crate::frame::{read_frame, write_frame, OP_CLOSE, OP_FRAME, OP_HANDSHAKE, OP_PING, OP_PONG};
use crate::relay::Session;

#[cfg(all(test, unix))]
static TEST_IPC_DIR: Mutex<Option<std::path::PathBuf>> = Mutex::new(None);

// Serialize complete frames without locking the read side of the stream.
pub(crate) struct Writer {
    pub(crate) stream: Stream,
    writable: AsyncMutex<bool>,
}

impl Writer {
    pub(crate) fn new(stream: Stream) -> Self {
        Self {
            stream,
            writable: AsyncMutex::new(true),
        }
    }

    pub(crate) async fn send(&self, opcode: u32, payload: &[u8]) -> io::Result<()> {
        let mut writable = self.writable.lock().await;
        if !*writable {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        // A cancelled or timed-out write may have sent just part of the frame.
        *writable = false;
        timeout(
            Duration::from_secs(2),
            write_frame(&mut &self.stream, opcode, payload),
        )
        .await??;
        *writable = true;
        Ok(())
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
    updates: watch::Sender<()>,
    next_offer_id: u64,
}

impl Live {
    pub fn changed(&self) {
        // A slow server only needs the most recent snapshot.
        self.updates.send_replace(());
    }
}

async fn publish(
    api: Api,
    live: Arc<Mutex<Live>>,
    server: usize,
    published: Arc<Mutex<HashSet<usize>>>,
) {
    let updates = lock(&live).updates.subscribe();
    let clients = api.clients(server).subscribe();
    sync_presence(
        &live,
        updates,
        clients,
        |snapshot| {
            let api = &api;
            async move { api.post_activities(server, &snapshot).await }
        },
        |active| {
            let mut published = lock(&published);
            if active {
                published.insert(server);
            } else {
                published.remove(&server);
            }
        },
    )
    .await;
}

async fn sync_presence<F: Future<Output = Result<(), String>>>(
    live: &Mutex<Live>,
    mut updates: watch::Receiver<()>,
    mut clients: watch::Receiver<LocalClients>,
    mut send: impl FnMut(Vec<Value>) -> F,
    mut publishing: impl FnMut(bool),
) {
    let mut active = false;
    loop {
        let local = *clients.borrow_and_update();
        if local.count == 0 {
            if active {
                let deadline = local
                    .disconnected_at
                    .unwrap_or_else(tokio::time::Instant::now)
                    + Duration::from_secs(5);
                match tokio::time::timeout_at(deadline, clients.wait_for(|local| local.count > 0))
                    .await
                {
                    Ok(Ok(_)) => continue,
                    Ok(Err(_)) => return,
                    Err(_) => {}
                }
                if clients.borrow().count > 0 {
                    continue;
                }
                let _ = send(Vec::new()).await;
                publishing(false);
                active = false;
            }
            if clients.wait_for(|local| local.count > 0).await.is_err() {
                return;
            }
            continue;
        }

        updates.borrow_and_update();
        let snapshot = activity_list(&lock(live));
        publishing(true);
        active = true;
        let delay = match send(snapshot).await {
            Ok(()) => Duration::from_secs(15),
            Err(error) => {
                eprintln!("activity post failed: {error}");
                Duration::from_secs(5)
            }
        };
        tokio::select! {
            _ = sleep(delay) => {},
            _ = updates.changed() => {},
            _ = clients.changed() => {},
        }
    }
}

pub async fn serve(
    api: Api,
    discord: Discord,
    control: &crate::control::Control,
    bridge: bool,
) -> io::Result<()> {
    let (mut listener, mut slot) = bind_first().await?;
    if slot != 0 {
        eprintln!(
            "Helper bound discord-ipc-{slot}, not discord-ipc-0. Games connect to the first slot, so this helper may miss IPC. Restart the other Discord clients. The helper will take discord-ipc-0 when that slot is free."
        );
    }
    let own_slot = Arc::new(AtomicU8::new(slot));
    let live = Arc::new(Mutex::new(Live::default()));
    let mut next_id = 1;
    let mut workers = JoinSet::new();
    #[cfg(target_os = "linux")]
    crate::proton::start(bridge, &mut workers);
    #[cfg(not(target_os = "linux"))]
    let _ = bridge;
    let published = Arc::new(Mutex::new(HashSet::new()));
    let (added, mut new_links) = tokio::sync::mpsc::unbounded_channel();
    let local_api = api.clone();
    workers.spawn(async move {
        if let Err(error) = crate::local::listen(local_api, added).await {
            eprintln!("local helper listener unavailable: {error}");
        }
    });
    let start_link = |workers: &mut JoinSet<()>, server| {
        let state = live.clone();
        let sender = api.clone();
        let published = published.clone();
        workers.spawn(supervise("presence publisher", move || {
            publish(sender, state, server, published)
        }));

        let source = api.clone();
        let state = live.clone();
        workers.spawn(supervise("event poll", move || {
            poll_events(source, state, server)
        }));
    };
    for server in 0..api.server_count() {
        start_link(&mut workers, server);
    }

    let scanner = discord.clone();
    let state = live.clone();
    workers.spawn(supervise("game detector", move || {
        detect::watch(scanner, state)
    }));
    crate::log::verbose("listening for Discord RPC");
    control.ready(slot, api.server_count())?;
    let mut check = tokio::time::interval(Duration::from_millis(100));
    let mut reclaim = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            _ = check.tick() => {
                if control.stopping()? {
                    break;
                }
            }
            _ = reclaim.tick(), if slot != 0 => {
                if let Ok(first) = bind_slot(0).await {
                    listener = first;
                    slot = 0;
                    own_slot.store(0, Ordering::Relaxed);
                    control.ready(slot, api.server_count())?;
                }
            }
            Some(server) = new_links.recv() => {
                if control.stopping()? {
                    break;
                }
                start_link(&mut workers, server);
                control.ready(slot, api.server_count())?;
            }
            Some(result) = workers.join_next() => {
                if let Err(error) = result {
                    eprintln!("helper task failed: {error}");
                }
            }
            result = listener.accept() => match result {
                Ok(stream) => {
                    let id = next_id;
                    next_id += 1;
                    let client = handle_client(
                        stream, api.clone(), discord.clone(), live.clone(), id, own_slot.clone(),
                    );
                    workers.spawn(async move {
                        if let Err(error) = client.await {
                            crate::log::verbose(format!("rpc client ended: {error}"));
                        }
                    });
                }
                Err(error) => {
                    eprintln!("accept failed: {error}");
                    sleep(Duration::from_millis(100)).await;
                }
            }
        }
    }

    drop(listener);
    workers.shutdown().await;
    // A pending long poll or a slow server must not delay the other clears.
    let published = std::mem::take(&mut *lock(&published));
    for server in published {
        let api = api.clone();
        workers.spawn(async move {
            let _ = api.post_activities(server, &[]).await;
        });
    }
    let _ = timeout(Duration::from_secs(2), async {
        while workers.join_next().await.is_some() {}
    })
    .await;
    Ok(())
}

struct Registration {
    live: Arc<Mutex<Live>>,
    id: u64,
}

impl Drop for Registration {
    fn drop(&mut self) {
        clear_if_owner(&self.live, self.id);
    }
}

async fn handle_client(
    mut stream: Stream,
    api: Api,
    discord: Discord,
    live: Arc<Mutex<Live>>,
    id: u64,
    own_slot: Arc<AtomicU8>,
) -> io::Result<()> {
    let (opcode, payload) = timeout(Duration::from_secs(5), read_frame(&mut stream)).await??;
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

    let writer = Arc::new(Writer::new(stream));
    let registration = Registration {
        live: live.clone(),
        id,
    };
    let mut reader = &writer.stream;
    lock(&live).clients.insert(
        id,
        Client {
            app: client_id.clone(),
            writer: writer.clone(),
            events: HashSet::new(),
            offers: Vec::new(),
        },
    );
    let relay = Session::start(payload, writer.clone(), own_slot);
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
    )
    .await?;

    loop {
        let (opcode, payload) = match read_frame(&mut reader).await {
            Ok(frame) => frame,
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(error),
        };

        match opcode {
            OP_PING => {
                relay.forward(OP_PING, &payload);
                writer.send(OP_PONG, &payload).await?;
            }
            OP_PONG => relay.forward(OP_PONG, &payload),
            OP_CLOSE => break,
            OP_FRAME => {
                let message: Value = serde_json::from_slice(&payload)
                    .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
                relay.forward_frame(&message, payload);
                handle_command(&writer, &api, &discord, &live, id, &client_id, message).await?;
            }
            other => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unknown opcode {other}"),
                ));
            }
        }
    }

    drop(registration);
    relay.close().await;
    Ok(())
}

async fn handle_command(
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
                    discord.application_name(client_id).await
                };
                rpc_to_gateway(&activity, client_id, app_name.as_deref())
            };

            if !activity.is_null() && gateway.is_none() {
                return send_error(stream, nonce, 4000, "invalid activity").await;
            }

            {
                let mut state = lock(live);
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
            .await
        }
        "SEND_ACTIVITY_JOIN_INVITE"
        | "CLOSE_ACTIVITY_REQUEST"
        | "CLOSE_ACTIVITY_JOIN_REQUEST"
        | "ACCEPT_ACTIVITY_INVITE" => {
            let invite = cmd == "ACCEPT_ACTIVITY_INVITE";
            let user = message.pointer("/args/user_id").and_then(Value::as_str);
            let offer = {
                let mut state = lock(live);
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
                return send_error(stream, nonce, 4000, "no pending request").await;
            };
            let accept = matches!(cmd, "SEND_ACTIVITY_JOIN_INVITE" | "ACCEPT_ACTIVITY_INVITE");
            let result = api
                .session_request(
                    offer.server,
                    "answer",
                    json!({ "id": offer.id, "applicationId": client_id, "accept": accept }),
                )
                .await;
            if !matches!(
                result.as_ref().ok().and_then(|res| res["status"].as_str()),
                Some("queued" | "declined")
            ) {
                return send_error(stream, nonce, 4000, "request unavailable").await;
            }
            send_json(
                stream,
                OP_FRAME,
                json!({"cmd":cmd, "evt":null, "nonce":nonce, "data":null}),
            )
            .await
        }
        "SUBSCRIBE" | "UNSUBSCRIBE" => {
            if let Some(evt) = message["evt"].as_str().filter(|evt| supported_event(evt)) {
                let mut state = lock(live);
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
            .await
        }
        _ => send_error(stream, nonce, 4002, "unknown command").await,
    }
}

async fn send_error(stream: &Writer, nonce: Value, code: i64, message: &str) -> io::Result<()> {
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
    .await
}

async fn send_json(stream: &Writer, opcode: u32, value: Value) -> io::Result<()> {
    let payload = serde_json::to_vec(&value)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    stream.send(opcode, &payload).await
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
    let mut state = lock(live);
    state.clients.remove(&id);
    if state.activities.remove(&id).is_some() {
        state.changed();
    }
}

async fn bind_first() -> io::Result<(Listener, u8)> {
    let mut last_error = io::Error::new(io::ErrorKind::AddrInUse, "no free discord-ipc slot");

    for index in 0..10 {
        match bind_slot(index).await {
            Ok(listener) => {
                crate::log::verbose(format!("bound discord-ipc-{index}"));
                return Ok((listener, index));
            }
            Err(error) => last_error = error,
        }
    }

    Err(last_error)
}

async fn bind_slot(index: u8) -> io::Result<Listener> {
    #[cfg(unix)]
    {
        let path = unix_dir().join(format!("discord-ipc-{index}"));
        reclaim_stale_socket(&path).await?;
        let name = path.to_fs_name::<GenericFilePath>()?;
        ListenerOptions::new().name(name).create_tokio()
    }
    #[cfg(windows)]
    {
        let name = format!("discord-ipc-{index}");
        let name = name.to_ns_name::<GenericNamespaced>()?;
        ListenerOptions::new().name(name).create_tokio()
    }
}

pub(crate) async fn connect_slot(index: u8) -> io::Result<Stream> {
    #[cfg(unix)]
    {
        let path = unix_dir().join(format!("discord-ipc-{index}"));
        let name = path.to_fs_name::<GenericFilePath>()?;
        Stream::connect(name).await
    }
    #[cfg(windows)]
    {
        let name = format!("discord-ipc-{index}");
        let name = name.to_ns_name::<GenericNamespaced>()?;
        Stream::connect(name).await
    }
}

#[cfg(unix)]
fn unix_dir() -> std::path::PathBuf {
    #[cfg(test)]
    if let Some(dir) = lock(&TEST_IPC_DIR).clone() {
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
async fn reclaim_stale_socket(path: &std::path::Path) -> io::Result<()> {
    use std::os::unix::fs::FileTypeExt;
    match path.symlink_metadata() {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
        Ok(meta) if !meta.file_type().is_socket() => {
            return Err(io::Error::new(io::ErrorKind::AddrInUse, "not a socket"));
        }
        Ok(_) => {}
    }
    match timeout(
        Duration::from_millis(250),
        tokio::net::UnixStream::connect(path),
    )
    .await?
    {
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            "discord ipc socket is already in use",
        )),
        Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => {
            std::fs::remove_file(path)
        }
        Err(error) => Err(error),
    }
}

fn supported_event(event: &str) -> bool {
    matches!(
        event,
        "ACTIVITY_JOIN" | "ACTIVITY_SPECTATE" | "ACTIVITY_JOIN_REQUEST" | "ACTIVITY_INVITE"
    )
}

async fn poll_events(api: Api, live: Arc<Mutex<Live>>, server: usize) {
    let mut ack: Option<String> = None;
    let mut clients = api.clients(server).subscribe();
    loop {
        if clients.wait_for(|local| local.count > 0).await.is_err() {
            return;
        }
        let subscriptions: Vec<_> = {
            let state = lock(&live);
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
            sleep(Duration::from_secs(1)).await;
            continue;
        }
        let result = tokio::select! {
            result = api.session_request(server, "events", json!({"subscriptions": subscriptions, "ack":ack})) => result,
            _ = clients.wait_for(|local| local.count == 0) => continue,
        };
        match result {
            Ok(reply) => {
                ack = None;
                let event = &reply["event"];
                if !event.is_null() {
                    if dispatch_event(&live, server, event).await {
                        ack = event["receipt"].as_str().map(str::to_owned);
                    } else {
                        sleep(Duration::from_secs(1)).await;
                    }
                }
            }
            Err(_) => sleep(Duration::from_secs(5)).await,
        }
    }
}

async fn dispatch_event(live: &Mutex<Live>, server: usize, event: &Value) -> bool {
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
        let mut state = lock(live);
        let offer_id = state.next_offer_id;
        state.next_offer_id = state.next_offer_id.wrapping_add(1);
        let Some(client) = state
            .clients
            .values_mut()
            .find(|c| c.app == app && c.events.contains(evt))
        else {
            return false;
        };
        if matches!(evt, "ACTIVITY_JOIN_REQUEST" | "ACTIVITY_INVITE") {
            // Game replies identify the requester by user_id alone. Sharkord IDs are server-local.
            if !data["user"]["id"].is_string() {
                return false;
            }
            let user = client
                .offers
                .iter()
                .find(|offer| {
                    offer.server == server
                        && offer.id == id
                        && offer.invite == (evt == "ACTIVITY_INVITE")
                })
                .map(|offer| offer.user.clone())
                .unwrap_or_else(|| offer_id.to_string());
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
    .await
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test(start_paused = true)]
    async fn last_tab_gets_a_grace_period_and_reconnect_publishes_the_latest_snapshot() {
        let live = Arc::new(Mutex::new(Live::default()));
        let updates = lock(&live).updates.subscribe();
        let (tabs, clients) = watch::channel(LocalClients::default());
        let set_tabs = |count| {
            tabs.send_replace(LocalClients {
                count,
                disconnected_at: (count == 0).then(tokio::time::Instant::now),
            });
        };
        let (send, mut received) = tokio::sync::mpsc::unbounded_channel();
        let worker_live = live.clone();
        let worker = tokio::spawn(async move {
            sync_presence(
                &worker_live,
                updates,
                clients,
                |snapshot| {
                    send.send(snapshot).unwrap();
                    std::future::ready(Ok(()))
                },
                |_| {},
            )
            .await;
        });

        let game = json!({"name":"Example", "created_at":123});
        let next_game = json!({"name":"Next", "created_at":124});
        lock(&live).activities.insert(1, game.clone());
        tokio::task::yield_now().await;
        assert!(received.try_recv().is_err());

        set_tabs(2);
        assert_eq!(received.recv().await.unwrap(), std::slice::from_ref(&game));
        set_tabs(1);
        assert_eq!(received.recv().await.unwrap(), [game]);

        set_tabs(0);
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(4)).await;
        assert!(received.try_recv().is_err());
        lock(&live).activities.insert(1, next_game.clone());
        set_tabs(1);
        assert_eq!(received.recv().await.unwrap(), [next_game]);

        set_tabs(0);
        assert!(received.recv().await.unwrap().is_empty());
        tokio::time::advance(Duration::from_secs(30)).await;
        assert!(received.try_recv().is_err());
        worker.abort();
    }

    #[test]
    fn slow_server_gets_latest_state_without_blocking_another_server() {
        let mut state = Live::default();
        let mut pending = state.updates.subscribe();
        let mut ready = state.updates.subscribe();
        state.activities.insert(1, json!({"name":"Example"}));
        state.changed();
        assert!(ready.has_changed().unwrap());
        ready.borrow_and_update();

        let live = Mutex::new(state);
        clear_if_owner(&live, 1);
        assert!(ready.has_changed().unwrap());
        ready.borrow_and_update();
        assert!(pending.has_changed().unwrap());
        pending.borrow_and_update();
        assert!(!pending.has_changed().unwrap());
        assert!(activity_list(&lock(&live)).is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn only_a_matching_subscription_receives_the_dispatch() {
        let path = std::env::temp_dir().join(format!("sharkord-rpc-test-{}", std::process::id()));
        let name = path.to_fs_name::<GenericFilePath>().unwrap();
        let listener = ListenerOptions::new()
            .name(name.clone())
            .create_tokio()
            .unwrap();
        let mut game = Stream::connect(name).await.unwrap();
        let writer = Arc::new(Writer::new(listener.accept().await.unwrap()));
        let live = Mutex::new(Live::default());
        lock(&live).clients.insert(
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
        assert!(!dispatch_event(&live, 0, &event).await);
        event["applicationId"] = json!("123");
        event["event"] = json!("ACTIVITY_SPECTATE");
        assert!(!dispatch_event(&live, 0, &event).await);
        event["event"] = json!("ACTIVITY_JOIN");
        assert!(dispatch_event(&live, 0, &event).await);
        let (op, payload) = read_frame(&mut game).await.unwrap();
        assert_eq!(op, OP_FRAME);
        let frame: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(
            frame,
            json!({"cmd":"DISPATCH", "evt":"ACTIVITY_JOIN", "data":{"secret":"test"}})
        );

        lock(&live).clients.get_mut(&1).unwrap().events.clear();
        assert!(!dispatch_event(&live, 0, &event).await);

        lock(&live)
            .clients
            .get_mut(&1)
            .unwrap()
            .events
            .insert("ACTIVITY_JOIN_REQUEST".into());
        event["event"] = json!("ACTIVITY_JOIN_REQUEST");
        event["data"] = json!({"user":{"id":"7","username":"Player"}});
        let mut user_ids = HashSet::new();
        for server in 0..2 {
            assert!(dispatch_event(&live, server, &event).await);
            let (_, payload) = read_frame(&mut game).await.unwrap();
            let frame: Value = serde_json::from_slice(&payload).unwrap();
            assert!(user_ids.insert(frame["data"]["user"]["id"].as_str().unwrap().to_owned()));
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
    async fn with_ipc_dir(test: impl AsyncFnOnce()) {
        static LOCK: AsyncMutex<()> = AsyncMutex::const_new(());
        let _guard = LOCK.lock().await;
        let dir = std::env::temp_dir().join(format!(
            "sharkord-rpc-ipc-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        *lock(&TEST_IPC_DIR) = Some(dir.clone());
        timeout(Duration::from_secs(8), test())
            .await
            .expect("IPC test timed out");
        *lock(&TEST_IPC_DIR) = None;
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
    #[tokio::test]
    async fn relays_set_activity_to_another_discord_socket() {
        with_ipc_dir(async || {
            let discord = bind_slot(1).await.unwrap();
            let (seen, activity) = tokio::sync::oneshot::channel();
            let peer = tokio::spawn(async move {
                let mut stream = discord.accept().await.unwrap();
                let (opcode, _) = read_frame(&mut stream).await.unwrap();
                assert_eq!(opcode, OP_HANDSHAKE);
                write_frame(&mut stream, OP_FRAME, &ready("discord"))
                    .await
                    .unwrap();
                loop {
                    let (opcode, payload) = read_frame(&mut stream).await.unwrap();
                    if opcode != OP_FRAME {
                        continue;
                    }
                    let message: Value = serde_json::from_slice(&payload).unwrap();
                    if message["cmd"] == "SET_ACTIVITY" {
                        seen.send(message).unwrap();
                        assert_eq!(read_frame(&mut stream).await.unwrap().0, OP_CLOSE);
                        break;
                    }
                }
            });

            let helper = bind_slot(0).await.unwrap();
            let live = Arc::new(Mutex::new(Live::default()));
            let own_slot = Arc::new(AtomicU8::new(0));
            let state = live.clone();
            let client = tokio::spawn(async move {
                let stream = helper.accept().await.unwrap();
                let api = Api::new(&[]).unwrap();
                let discord = Discord::new(api.clone());
                handle_client(stream, api, discord, live, 1, own_slot)
                    .await
                    .unwrap();
            });

            let mut game = connect_slot(0).await.unwrap();
            write_frame(&mut game, OP_HANDSHAKE, br#"{"v":1,"client_id":"123"}"#)
                .await
                .unwrap();
            let (opcode, payload) = read_frame(&mut game).await.unwrap();
            assert_eq!(opcode, OP_FRAME);
            let hello: Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(hello["evt"], "READY");

            let set = json!({
                "cmd": "SET_ACTIVITY",
                "nonce": "1",
                "args": { "pid": 1, "activity": { "name": "Chess" } }
            });
            write_frame(&mut game, OP_FRAME, &serde_json::to_vec(&set).unwrap())
                .await
                .unwrap();
            let (_, payload) = read_frame(&mut game).await.unwrap();
            let reply: Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(reply["cmd"], "SET_ACTIVITY");

            let relayed = timeout(Duration::from_secs(3), activity)
                .await
                .unwrap()
                .expect("discord socket should receive SET_ACTIVITY");
            assert_eq!(relayed["args"]["activity"]["name"], "Chess");
            write_frame(&mut game, OP_CLOSE, &[]).await.unwrap();
            timeout(Duration::from_secs(2), peer)
                .await
                .unwrap()
                .unwrap();
            client.await.unwrap();
            let live = lock(&state);
            assert!(live.clients.is_empty() && live.activities.is_empty());
        })
        .await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn peer_reconnect_replays_subscriptions_and_only_the_latest_activity() {
        use tokio::io::AsyncWriteExt;

        with_ipc_dir(async || {
            let helper = bind_slot(0).await.unwrap();
            let discord = bind_slot(1).await.unwrap();
            let mut game = connect_slot(0).await.unwrap();
            let writer = Arc::new(Writer::new(helper.accept().await.unwrap()));
            let relay = Session::start(b"{}".to_vec(), writer, Arc::new(AtomicU8::new(0)));
            let subscribe = json!({"cmd":"SUBSCRIBE","evt":"ACTIVITY_JOIN"});
            let first = json!({"cmd":"SET_ACTIVITY","nonce":"1"});
            let last = json!({"cmd":"SET_ACTIVITY","nonce":"2"});
            for frame in [&subscribe, &first, &last] {
                relay.forward_frame(frame, serde_json::to_vec(frame).unwrap());
            }

            for _ in 0..2 {
                let mut peer = discord.accept().await.unwrap();
                assert_eq!(read_frame(&mut peer).await.unwrap().0, OP_HANDSHAKE);
                write_frame(&mut peer, OP_FRAME, &ready("discord"))
                    .await
                    .unwrap();
                for expected in [&subscribe, &last] {
                    let (_, payload) = read_frame(&mut peer).await.unwrap();
                    assert_eq!(
                        &serde_json::from_slice::<Value>(&payload).unwrap(),
                        expected
                    );
                }

                // An outbound ping must not interrupt the partially read inbound frame.
                let event = br#"{"cmd":"DISPATCH","evt":"ACTIVITY_JOIN"}"#;
                let mut frame = Vec::new();
                write_frame(&mut frame, OP_FRAME, event).await.unwrap();
                peer.write_all(&frame[..3]).await.unwrap();
                relay.forward(OP_PING, b"ping");
                assert_eq!(
                    read_frame(&mut peer).await.unwrap(),
                    (OP_PING, b"ping".to_vec())
                );
                peer.write_all(&frame[3..]).await.unwrap();
                assert_eq!(
                    read_frame(&mut game).await.unwrap(),
                    (OP_FRAME, event.to_vec())
                );
                write_frame(&mut peer, OP_CLOSE, &[]).await.unwrap();
            }
        })
        .await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stalled_handshake_times_out_without_registering_a_game() {
        with_ipc_dir(async || {
            let listener = bind_slot(0).await.unwrap();
            let _silent = connect_slot(0).await.unwrap();
            let stream = listener.accept().await.unwrap();
            let api = Api::new(&[]).unwrap();
            let live = Arc::new(Mutex::new(Live::default()));
            tokio::time::pause();
            let error = handle_client(
                stream,
                api.clone(),
                Discord::new(api),
                live.clone(),
                1,
                Arc::new(AtomicU8::new(0)),
            )
            .await
            .unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::TimedOut);
            assert!(lock(&live).clients.is_empty());
        })
        .await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn takes_the_first_slot_after_it_is_released() {
        with_ipc_dir(async || {
            let first = bind_slot(0).await.unwrap();
            let (_, slot) = bind_first().await.unwrap();
            assert_eq!(slot, 1);
            drop(first);
            assert!(bind_slot(0).await.is_ok());
        })
        .await;
    }
}
