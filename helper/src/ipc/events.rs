use super::{dispatch_event, Live};
use crate::worker::lock;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, watch, OnceCell};
use tokio::time::timeout;

struct Answer {
    id: String,
    application: String,
    accept: bool,
    result: oneshot::Sender<bool>,
}

struct Receipt {
    created: Instant,
    delivered: Arc<OnceCell<()>>,
}

#[derive(Default)]
pub(super) struct Events {
    updates: watch::Sender<()>,
    routes: HashMap<usize, Vec<mpsc::Sender<Answer>>>,
    receipts: HashMap<(usize, String), Receipt>,
}

impl Events {
    pub(super) fn changed(&self) {
        self.updates.send_replace(());
    }
}

pub(super) async fn answer(
    live: &Mutex<Live>,
    server: usize,
    id: &str,
    application: &str,
    accept: bool,
) -> bool {
    let routes = lock(live)
        .events
        .routes
        .get(&server)
        .cloned()
        .unwrap_or_default();
    for route in routes {
        let (result, response) = oneshot::channel();
        if route
            .try_send(Answer {
                id: id.into(),
                application: application.into(),
                accept,
                result,
            })
            .is_err()
        {
            continue;
        }
        match timeout(Duration::from_secs(5), response).await {
            Ok(Ok(ok)) => return ok,
            Ok(Err(_)) => continue,
            Err(_) => return false,
        }
    }
    false
}

pub(crate) struct Relay {
    server: usize,
    live: Arc<Mutex<Live>>,
    updates: watch::Receiver<()>,
    answers: mpsc::Receiver<Answer>,
    pending: HashMap<String, oneshot::Sender<bool>>,
}

impl Relay {
    pub fn new(server: usize, live: Arc<Mutex<Live>>) -> Self {
        let (tx, answers) = mpsc::channel(16);
        let mut updates = {
            let mut state = lock(&live);
            state.events.routes.entry(server).or_default().push(tx);
            state.events.updates.subscribe()
        };
        updates.mark_changed();
        Self {
            server,
            live,
            updates,
            answers,
            pending: HashMap::new(),
        }
    }

    pub async fn next(&mut self) -> Option<Value> {
        tokio::select! {
            _ = self.updates.changed() => {
                let state = lock(&self.live);
                let subscriptions: Vec<_> = state.clients.values().flat_map(|client| {
                    client.events.iter().map(|event| json!({"applicationId":client.app,"event":event}))
                }).collect();
                Some(json!({"type":"subscriptions","subscriptions":subscriptions}))
            }
            answer = self.answers.recv() => {
                let answer = answer?;
                self.pending.retain(|_, result| !result.is_closed());
                let message = json!({"type":"answer","id":answer.id,"applicationId":answer.application,"accept":answer.accept});
                self.pending.insert(answer.id, answer.result);
                Some(message)
            }
        }
    }

    pub fn complete(&mut self, message: &Value) {
        if let Some(id) = message["id"].as_str() {
            if let Some(result) = self.pending.remove(id) {
                let _ = result.send(message["ok"] == true);
            }
        }
    }

    pub async fn deliver(&self, command: &Value) -> Option<Value> {
        let receipt = command["receipt"].as_str()?;
        if receipt.len() != 32 || !receipt.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        // A tab can lose its connection after the IPC write but before the server sees the ack.
        let delivered = {
            let mut state = lock(&self.live);
            let receipts = &mut state.events.receipts;
            receipts.retain(|_, entry| entry.created.elapsed() < Duration::from_secs(120));
            let key = (self.server, receipt.to_owned());
            if receipts.len() >= 4096 && !receipts.contains_key(&key) {
                return None;
            }
            receipts
                .entry(key)
                .or_insert_with(|| Receipt {
                    created: Instant::now(),
                    delivered: Arc::default(),
                })
                .delivered
                .clone()
        };

        let result = delivered
            .get_or_try_init(|| async {
                dispatch_event(&self.live, self.server, command)
                    .await
                    .then_some(())
                    .ok_or(())
            })
            .await;
        let kind = if result.is_ok() { "ack" } else { "unavailable" };
        Some(json!({"type":kind,"receipt":receipt}))
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.answers.close();
        if let Some(routes) = lock(&self.live).events.routes.get_mut(&self.server) {
            routes.retain(|route| !route.is_closed());
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::api::Api;
    use crate::config::ServerLink;
    use crate::discord::Discord;
    use crate::frame::{read_frame, write_frame, OP_FRAME, OP_HANDSHAKE};
    use crate::ipc::{bind_slot, connect_slot, handle_client, tests::with_ipc_dir};
    use futures_util::{SinkExt, StreamExt};
    use interprocess::local_socket::traits::tokio::Listener;
    use ring::hmac;
    use std::sync::atomic::AtomicU8;
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::{
        client_async,
        tungstenite::{client::IntoClientRequest, Message},
        WebSocketStream,
    };

    async fn receive(socket: &mut WebSocketStream<TcpStream>) -> Value {
        loop {
            if let Message::Text(frame) = socket.next().await.unwrap().unwrap() {
                return serde_json::from_str(&frame).unwrap();
            }
        }
    }

    async fn send(socket: &mut WebSocketStream<TcpStream>, frame: Value) {
        socket
            .send(Message::Text(frame.to_string().into()))
            .await
            .unwrap();
    }

    fn sign(text: &str) -> String {
        let key = hmac::Key::new(hmac::HMAC_SHA256, b"test-token");
        hmac::sign(&key, text.as_bytes())
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn api() -> Api {
        Api::new(&[ServerLink {
            server: "https://7@example.test".into(),
            token: "test-token".into(),
        }])
        .unwrap()
    }

    async fn connect(live: Arc<Mutex<Live>>) -> WebSocketStream<TcpStream> {
        connect_tab(live, api(), false).await
    }

    async fn connect_tab(
        live: Arc<Mutex<Live>>,
        api: Api,
        relay: bool,
    ) -> WebSocketStream<TcpStream> {
        let id = api.helper_id.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let stream = listener.accept().await.unwrap().0;
            crate::local::test_socket(stream, api, live).await;
        });
        let mut request = format!("ws://{address}/sharkord-rpc/v1")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("Origin", "https://example.test".parse().unwrap());
        let (mut socket, _) = client_async(request, TcpStream::connect(address).await.unwrap())
            .await
            .unwrap();
        let hello = receive(&mut socket).await;
        let challenge = hello["challenge"].as_str().unwrap();
        let nonce = "a".repeat(64);
        let proof = sign(&format!("presence:https://example.test:7:{challenge}"));
        send(
            &mut socket,
            json!({"type":"presence","userId":"7","eventNonce":nonce,"proof":proof,"relayPresence":relay}),
        )
        .await;
        let connected = receive(&mut socket).await;
        let mut response = format!("events:https://example.test:7:{challenge}:{nonce}");
        if relay {
            assert_eq!(connected["helperId"], id.as_str());
            response.push(':');
            response.push_str(&id);
        }
        assert_eq!(connected["eventProof"], sign(&response));
        send(&mut socket, json!({"type":"events"})).await;
        socket
    }

    #[tokio::test]
    async fn only_the_publisher_gets_activity_and_game_subscriptions() {
        tokio::time::timeout(Duration::from_secs(3), handoff())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn legacy_event_routes_pause_while_a_publisher_is_connected() {
        tokio::time::timeout(Duration::from_secs(3), async {
            let api = api();
            let live = Arc::new(Mutex::new(Live::default()));
            let mut legacy = connect_tab(live.clone(), api.clone(), false).await;
            assert_eq!(receive(&mut legacy).await["type"], "subscriptions");
            let mut publisher = connect_tab(live.clone(), api, true).await;
            assert_eq!(receive(&mut legacy).await["subscriptions"], json!([]));
            assert!(lock(&live).events.routes[&0].is_empty());
            publisher.close(None).await.unwrap();
            assert_eq!(receive(&mut legacy).await["type"], "subscriptions");
            assert_eq!(lock(&live).events.routes[&0].len(), 1);
        })
        .await
        .unwrap();
    }

    async fn handoff() {
        let api = api();
        let live = Arc::new(Mutex::new(Live::default()));
        let mut first = connect_tab(live.clone(), api.clone(), true).await;
        let mut second = connect_tab(live.clone(), api.clone(), true).await;
        let snapshot = receive(&mut first).await;
        assert_eq!(snapshot["activities"], json!([]));
        let standby = receive(&mut second).await;
        assert!(standby.get("activities").is_none());
        for (socket, frame) in [(&mut first, snapshot), (&mut second, standby)] {
            send(
                socket,
                json!({"type":"snapshotAck","sequence":frame["sequence"]}),
            )
            .await;
        }
        assert_eq!(receive(&mut first).await["type"], "subscriptions");
        assert_eq!(api.clients(0).borrow().relays, 2);
        let game = json!({"name":"Chess"});
        lock(&live).activities.insert(1, game.clone());
        lock(&live).changed();
        assert_eq!(receive(&mut first).await["activities"], json!([game]));
        first.close(None).await.unwrap();
        let takeover = receive(&mut second).await;
        assert_eq!(takeover["activities"], json!([game]));
        send(
            &mut second,
            json!({"type":"snapshotAck","sequence":takeover["sequence"]}),
        )
        .await;
        assert_eq!(receive(&mut second).await["type"], "subscriptions");
        assert_eq!(api.clients(0).borrow().relays, 1);
    }

    #[tokio::test]
    async fn authenticated_websocket_relays_subscriptions_commands_and_game_answers() {
        with_ipc_dir(round_trip).await;
    }

    async fn round_trip() {
        let live = Arc::new(Mutex::new(Live::default()));
        let mut socket = connect(live.clone()).await;
        assert_eq!(receive(&mut socket).await["subscriptions"], json!([]));
        let listener = bind_slot(0).await.unwrap();
        let mut game = connect_slot(0).await.unwrap();
        let stream = listener.accept().await.unwrap();
        let discord = Discord::new(Api::new(&[]).unwrap());
        tokio::spawn(handle_client(
            stream,
            discord,
            live.clone(),
            1,
            Arc::new(AtomicU8::new(0)),
        ));
        write_frame(&mut game, OP_HANDSHAKE, br#"{"v":1,"client_id":"123"}"#)
            .await
            .unwrap();
        read_frame(&mut game).await.unwrap();

        let command = json!({
            "type": "command",
            "command": {
                "id": "15", "applicationId": "123", "event": "ACTIVITY_JOIN_REQUEST",
                "receipt": "b".repeat(32), "data": {"user": {"id": "2", "username": "Guest"}}
            }
        });
        send(&mut socket, command.clone()).await;
        assert_eq!(receive(&mut socket).await["type"], "unavailable");

        write_frame(
            &mut game,
            OP_FRAME,
            br#"{"cmd":"SUBSCRIBE","evt":"ACTIVITY_JOIN_REQUEST"}"#,
        )
        .await
        .unwrap();
        read_frame(&mut game).await.unwrap();
        assert_eq!(
            receive(&mut socket).await["subscriptions"],
            json!([{"applicationId":"123","event":"ACTIVITY_JOIN_REQUEST"}])
        );
        send(&mut socket, command.clone()).await;
        let ack = receive(&mut socket).await;
        assert_eq!(ack, json!({"type":"ack","receipt":"b".repeat(32)}));
        let frame: Value = serde_json::from_slice(&read_frame(&mut game).await.unwrap().1).unwrap();
        assert_eq!(frame["evt"], "ACTIVITY_JOIN_REQUEST");

        socket.close(None).await.unwrap();
        let mut next = connect(live).await;
        receive(&mut next).await;
        send(&mut next, command).await;
        assert_eq!(receive(&mut next).await, ack);
        let reply = json!({
            "cmd": "SEND_ACTIVITY_JOIN_INVITE", "nonce": "answer",
            "args": {"user_id": frame["data"]["user"]["id"]}
        });
        write_frame(&mut game, OP_FRAME, reply.to_string().as_bytes())
            .await
            .unwrap();
        assert_eq!(
            receive(&mut next).await,
            json!({"type":"answer","id":"15","applicationId":"123","accept":true})
        );
        send(
            &mut next,
            json!({"type":"answerResult","id":"15","ok":true}),
        )
        .await;
        let confirmed: Value =
            serde_json::from_slice(&read_frame(&mut game).await.unwrap().1).unwrap();
        assert_eq!(confirmed["nonce"], "answer");
        assert!(confirmed["evt"].is_null());
        write_frame(
            &mut game,
            OP_FRAME,
            br#"{"cmd":"UNSUBSCRIBE","evt":"ACTIVITY_JOIN_REQUEST"}"#,
        )
        .await
        .unwrap();
        assert_eq!(receive(&mut next).await["subscriptions"], json!([]));
    }
}
