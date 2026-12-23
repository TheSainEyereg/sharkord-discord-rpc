use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use interprocess::local_socket::prelude::*;
use serde_json::Value;

use crate::frame::{read_frame, OP_CLOSE, OP_FRAME, OP_HANDSHAKE, OP_PING, OP_PONG};
use crate::ipc::{connect_slot, Writer};

struct Replay {
    subscriptions: HashMap<String, Vec<u8>>,
    activity: Option<Vec<u8>>,
}

struct Peer {
    slot: u8,
    writer: Arc<Writer>,
}

struct Inner {
    handshake: Vec<u8>,
    replay: Mutex<Replay>,
    peers: Mutex<Vec<Peer>>,
    stop: Arc<AtomicBool>,
    game: Arc<Writer>,
    own_slot: Arc<AtomicU8>,
}

pub struct Session {
    inner: Arc<Inner>,
}

impl Session {
    pub fn start(handshake: Vec<u8>, game: Arc<Writer>, own_slot: Arc<AtomicU8>) -> Self {
        let inner = Arc::new(Inner {
            handshake,
            replay: Mutex::new(Replay {
                subscriptions: HashMap::new(),
                activity: None,
            }),
            peers: Mutex::new(Vec::new()),
            stop: Arc::new(AtomicBool::new(false)),
            game,
            own_slot,
        });
        let poll = Arc::clone(&inner);
        thread::spawn(move || poll_peers(&poll));
        Self { inner }
    }

    pub fn forward_frame(&self, message: &Value, payload: &[u8]) {
        let cmd = message.get("cmd").and_then(Value::as_str).unwrap_or("");
        let mut replay = self.inner.replay.lock().unwrap();

        match cmd {
            "SUBSCRIBE" => {
                if let Some(evt) = message.get("evt").and_then(Value::as_str) {
                    replay
                        .subscriptions
                        .insert(evt.to_string(), payload.to_vec());
                }
            }
            "UNSUBSCRIBE" => {
                if let Some(evt) = message.get("evt").and_then(Value::as_str) {
                    replay.subscriptions.remove(evt);
                }
            }
            "SET_ACTIVITY" => replay.activity = Some(payload.to_vec()),
            _ => {}
        }
        self.forward(OP_FRAME, payload);
    }

    pub fn forward(&self, opcode: u32, payload: &[u8]) {
        let mut peers = self.inner.peers.lock().unwrap();
        peers.retain(|peer| peer.writer.send(opcode, payload).is_ok());
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.inner.stop.store(true, Ordering::Relaxed);
        self.forward(OP_CLOSE, &[]);
    }
}

fn poll_peers(inner: &Inner) {
    while !inner.stop.load(Ordering::Relaxed) {
        attach_missing(inner);
        thread::sleep(Duration::from_secs(1));
    }
}

fn attach_missing(inner: &Inner) {
    let own = inner.own_slot.load(Ordering::Relaxed);
    let connected: Vec<u8> = inner
        .peers
        .lock()
        .unwrap()
        .iter()
        .map(|peer| peer.slot)
        .collect();

    for slot in 0..10 {
        if inner.stop.load(Ordering::Relaxed) {
            return;
        }
        if slot == own || connected.contains(&slot) {
            continue;
        }
        let _ = open_peer(slot, inner);
    }
}

fn open_peer(slot: u8, inner: &Inner) -> io::Result<()> {
    let stream = connect_slot(slot)?;
    stream.set_recv_timeout(Some(Duration::from_secs(2)))?;
    stream.set_send_timeout(Some(Duration::from_secs(2)))?;

    let writer = Arc::new(Writer {
        stream,
        lock: Mutex::new(()),
    });
    writer.send(OP_HANDSHAKE, &inner.handshake)?;

    let ready = wait_ready(&writer)?;
    if ready_from_helper(&ready) {
        return Ok(());
    }

    writer
        .stream
        .set_recv_timeout(Some(Duration::from_millis(500)))?;

    let reader = Arc::clone(&writer);
    {
        // Register the peer before another frame can change the replay state.
        let replay = inner.replay.lock().unwrap();
        replay_state(&writer, &replay)?;
        inner.peers.lock().unwrap().push(Peer { slot, writer });
    }
    let game = Arc::clone(&inner.game);
    let stop = Arc::clone(&inner.stop);
    thread::spawn(move || read_peer(&reader, &game, &stop));

    Ok(())
}

fn wait_ready(writer: &Writer) -> io::Result<Value> {
    loop {
        let (opcode, payload) = read_frame(&mut &writer.stream)?;
        match opcode {
            OP_PING => writer.send(OP_PONG, &payload)?,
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

fn replay_state(writer: &Writer, replay: &Replay) -> io::Result<()> {
    for payload in replay.subscriptions.values() {
        writer.send(OP_FRAME, payload)?;
    }
    if let Some(payload) = &replay.activity {
        writer.send(OP_FRAME, payload)?;
    }

    Ok(())
}

fn read_peer(peer: &Writer, game: &Writer, stop: &AtomicBool) {
    while !stop.load(Ordering::Relaxed) {
        let (opcode, payload) = match read_frame(&mut &peer.stream) {
            Ok(frame) => frame,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                ) =>
            {
                continue;
            }
            Err(_) => break,
        };

        match opcode {
            OP_PING => {
                let _ = peer.send(OP_PONG, &payload);
            }
            OP_FRAME => {
                let Ok(message) = serde_json::from_slice::<Value>(&payload) else {
                    continue;
                };
                if should_forward_event(&message) {
                    let _ = game.send(OP_FRAME, &payload);
                }
            }
            OP_CLOSE => break,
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
