use crate::worker::{lock, supervise};
use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout};

use crate::frame::{read_frame, OP_CLOSE, OP_FRAME, OP_HANDSHAKE, OP_PING, OP_PONG};
use crate::ipc::{connect_slot, Writer};

type Frame = (u32, Arc<[u8]>);

#[derive(Default)]
struct Replay {
    subscriptions: HashMap<String, Arc<[u8]>>,
    activity: Option<Arc<[u8]>>,
    peers: Vec<mpsc::Sender<Frame>>,
}

impl Replay {
    fn forward(&mut self, opcode: u32, payload: Arc<[u8]>) {
        // A slow peer reconnects and replays the latest state instead of stalling the game.
        self.peers
            .retain(|peer| peer.try_send((opcode, payload.clone())).is_ok());
    }
}

pub struct Session {
    replay: Arc<Mutex<Replay>>,
    tasks: JoinSet<()>,
}

impl Session {
    pub fn start(handshake: Vec<u8>, game: Arc<Writer>, own_slot: Arc<AtomicU8>) -> Self {
        let mut session = Self {
            replay: Arc::default(),
            tasks: JoinSet::new(),
        };
        let handshake = Arc::new(handshake);
        for slot in 0..10 {
            let game = game.clone();
            let handshake = handshake.clone();
            let own_slot = own_slot.clone();
            let replay = session.replay.clone();
            session
                .tasks
                .spawn(supervise("IPC relay", move || async move {
                    loop {
                        if slot != own_slot.load(Ordering::Relaxed) {
                            let _ = relay_peer(slot, &handshake, &game, &replay).await;
                        }
                        sleep(Duration::from_secs(1)).await;
                    }
                }));
        }
        session
    }

    pub fn forward_frame(&self, message: &Value, payload: Vec<u8>) {
        let payload: Arc<[u8]> = payload.into();
        let mut replay = lock(&self.replay);
        match (message["cmd"].as_str(), message["evt"].as_str()) {
            (Some("SUBSCRIBE"), Some(evt)) => {
                replay
                    .subscriptions
                    .insert(evt.to_string(), payload.clone());
            }
            (Some("UNSUBSCRIBE"), Some(evt)) => {
                replay.subscriptions.remove(evt);
            }
            (Some("SET_ACTIVITY"), _) => replay.activity = Some(payload.clone()),
            _ => {}
        }
        replay.forward(OP_FRAME, payload);
    }

    pub async fn close(self) {
        let peers = std::mem::take(&mut lock(&self.replay).peers);
        for peer in &peers {
            let _ = peer.try_send((OP_CLOSE, Arc::from([])));
        }
        // Drain queued frames before dropping the session and aborting idle slot tasks.
        let _ = timeout(Duration::from_millis(250), async {
            for peer in peers {
                peer.closed().await;
            }
        })
        .await;
    }

    pub fn forward(&self, opcode: u32, payload: &[u8]) {
        lock(&self.replay).forward(opcode, payload.into());
    }
}

async fn relay_peer(
    slot: u8,
    handshake: &[u8],
    game: &Writer,
    replay: &Mutex<Replay>,
) -> io::Result<()> {
    let peer = timeout(Duration::from_secs(2), async {
        let peer = Writer::new(connect_slot(slot).await?);
        peer.send(OP_HANDSHAKE, handshake).await?;
        if ready_from_helper(&wait_ready(&peer).await?) {
            return Err(io::Error::other("cannot relay to another helper"));
        }
        Ok(peer)
    })
    .await??;

    let (sender, mut frames) = mpsc::channel(32);
    let initial: Vec<_> = {
        // Subscribe and copy the current state together so no update falls between them.
        let mut state = lock(replay);
        state.peers.retain(|p| !p.is_closed());
        state.peers.push(sender);
        state
            .subscriptions
            .values()
            .chain(state.activity.iter())
            .cloned()
            .collect()
    };

    let write = async {
        for payload in initial {
            peer.send(OP_FRAME, &payload).await?;
        }
        while let Some((opcode, payload)) = frames.recv().await {
            peer.send(opcode, &payload).await?;
            if opcode == OP_CLOSE {
                return Ok(());
            }
        }
        peer.send(OP_CLOSE, &[]).await
    };

    // Keep an incomplete read alive across writes, including fragmented headers.
    tokio::select! {
        result = read_peer(&peer, game) => result,
        result = write => result,
    }
}

async fn wait_ready(writer: &Writer) -> io::Result<Value> {
    loop {
        let (opcode, payload) = read_frame(&mut &writer.stream).await?;
        match opcode {
            OP_PING => writer.send(OP_PONG, &payload).await?,
            OP_PONG => {}
            OP_CLOSE => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "discord closed before READY",
                ));
            }
            OP_FRAME => {
                let message: Value = serde_json::from_slice(&payload)
                    .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
                if message.get("evt").and_then(Value::as_str) == Some("READY") {
                    return Ok(message);
                }
            }
            _ => {}
        }
    }
}

fn ready_from_helper(ready: &Value) -> bool {
    ready.pointer("/data/user/username").and_then(Value::as_str) == Some("sharkord")
}

async fn read_peer(peer: &Writer, game: &Writer) -> io::Result<()> {
    loop {
        let (opcode, payload) = read_frame(&mut &peer.stream).await?;
        match opcode {
            OP_PING => peer.send(OP_PONG, &payload).await?,
            OP_FRAME => {
                if let Ok(message) = serde_json::from_slice::<Value>(&payload) {
                    if should_forward_event(&message) {
                        game.send(OP_FRAME, &payload).await?;
                    }
                }
            }
            OP_CLOSE => return Ok(()),
            _ => {}
        }
    }
}

fn should_forward_event(message: &Value) -> bool {
    if message.get("cmd").and_then(Value::as_str) != Some("DISPATCH") {
        return false;
    }
    if message.get("evt").and_then(Value::as_str) == Some("READY") {
        return false;
    }

    // Command replies carry the game nonce. The helper already answered those.
    message.get("nonce").is_none_or(Value::is_null)
}
