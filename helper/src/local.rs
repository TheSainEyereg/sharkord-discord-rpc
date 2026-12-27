use std::io;
use std::num::NonZeroU32;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use reqwest::Url;
use ring::rand::SecureRandom;
use ring::{aead, agreement, hmac, pbkdf2, rand};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Semaphore};
use tokio::task::JoinSet;
use tokio::time::{interval, timeout};
use tokio_tungstenite::tungstenite::{
    handshake::server::{ErrorResponse, Request, Response},
    http::StatusCode,
    protocol::{Message, WebSocketConfig},
};
use tokio_tungstenite::{accept_hdr_async_with_config, WebSocketStream};

use crate::{
    api::{Api, LocalClients},
    config::{self, ServerLink},
    control::Control,
    ipc::{events::Relay, publisher::Publisher, Live},
};

const PORTS: std::ops::RangeInclusive<u16> = 16460..=16464;
const PAIR_SECONDS: u64 = 120;
const PAIR_ALPHABET: &str = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PAIR_ITERATIONS: NonZeroU32 = NonZeroU32::new(200_000).unwrap();
static PAIR_WORKERS: Semaphore = Semaphore::const_new(2);

#[derive(Clone, Deserialize, PartialEq, Serialize)]
struct Pairing {
    code: String,
    expires: u64,
}

fn unix_time() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn pairing_path() -> Result<PathBuf, String> {
    Ok(config::private_dir()?.join("local-pairing.json"))
}

fn random_bytes<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    rand::SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| io::Error::other("random source unavailable"))?;
    Ok(bytes)
}

pub(crate) fn helper_id() -> io::Result<String> {
    let mut bytes = random_bytes::<16>()?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let id = hex(&bytes);
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &id[..8],
        &id[8..12],
        &id[12..16],
        &id[16..20],
        &id[20..]
    ))
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut result = String::new();
    for byte in bytes {
        let _ = write!(result, "{byte:02x}");
    }
    result
}

fn from_hex(text: &str) -> Option<Vec<u8>> {
    text.as_bytes()
        .chunks(2)
        .map(|pair| {
            if pair.len() != 2 {
                return None;
            }
            u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()
        })
        .collect()
}

fn account_url(origin: &str, user: &str) -> Option<String> {
    if user.is_empty() || user.len() > 20 || !user.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut url = Url::parse(origin).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.origin().ascii_serialization() != origin {
        return None;
    }
    url.set_username(user).ok()?;
    Some(url.as_str().trim_end_matches('/').to_owned())
}

pub async fn authorize_pairing(
    control: &Control,
    code: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let code = code.to_ascii_uppercase();
    let valid = code.split_once('-').is_some_and(|(first, second)| {
        first.len() == 4
            && second.len() == 4
            && first
                .chars()
                .chain(second.chars())
                .all(|ch| PAIR_ALPHABET.contains(ch))
    });
    if !valid {
        return Err("expected a pairing code in the form XXXX-XXXX".into());
    }

    let _guard = control.command_lock()?;
    if !control.running()? {
        control.start().await?;
    }
    let pairing = Pairing {
        code,
        expires: unix_time() + PAIR_SECONDS,
    };
    let path = pairing_path()?;
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec(&pairing)?)?;
    config::restrict_file(&tmp)?;
    std::fs::rename(tmp, path)?;
    println!("Waiting for Sharkord to finish pairing.");
    Ok(())
}

pub async fn listen(
    api: Api,
    added: mpsc::UnboundedSender<usize>,
    live: Arc<Mutex<Live>>,
) -> io::Result<()> {
    let mut listener = None;
    for port in PORTS {
        if let Ok(bound) = TcpListener::bind(("127.0.0.1", port)).await {
            crate::log::verbose(format!("local helper listening on 127.0.0.1:{port}"));
            listener = Some(bound);
            break;
        }
    }
    let listener = listener.ok_or_else(|| io::Error::other("no local helper port available"))?;
    let mut clients = JoinSet::new();
    let path = pairing_path().map_err(io::Error::other)?;
    let (window, _) = watch::channel(None);
    let mut check_window = interval(Duration::from_millis(250));
    check_window.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            result = listener.accept(), if clients.len() < 64 => {
                let (stream, _) = result?;
                let api = api.clone();
                let added = added.clone();
                let window = window.clone();
                let live = live.clone();
                clients.spawn(async move {
                    let _ = handle(stream, api, added, window, live).await;
                });
            }
            _ = clients.join_next(), if !clients.is_empty() => {}
            _ = check_window.tick() => {
                if window.receiver_count() == 0 && window.borrow().is_none() {
                    continue;
                }
                let latest: Option<Pairing> = std::fs::read(&path).ok()
                    .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                    .filter(|pairing: &Pairing| pairing.expires > unix_time());
                window.send_if_modified(|current| {
                    if *current == latest {
                        return false;
                    }
                    *current = latest;
                    true
                });
            }
        }
    }
}

type Socket = WebSocketStream<TcpStream>;

async fn read_json(socket: &mut Socket) -> Option<Value> {
    let message = timeout(Duration::from_secs(8), socket.next())
        .await
        .ok()??
        .ok()?;
    if message.len() > 4096 {
        return None;
    }
    serde_json::from_str(message.to_text().ok()?).ok()
}

async fn send(socket: &mut Socket, value: Value) -> Option<()> {
    timeout(
        Duration::from_secs(5),
        socket.send(Message::Text(value.to_string().into())),
    )
    .await
    .ok()?
    .ok()
}

fn tag_field<'a>(message: &'a Value, field: &str) -> Option<&'a str> {
    message.get(field)?.as_str()
}

struct Connected {
    tab: Option<u64>,
    count: watch::Sender<LocalClients>,
    index: usize,
    token: String,
}

impl Drop for Connected {
    fn drop(&mut self) {
        self.count.send_modify(|clients| {
            clients.count -= 1;
            if let Some(tab) = self.tab {
                clients.relays -= 1;
                if clients.publisher == Some(tab) {
                    clients.publisher = None;
                }
            }
            if clients.count == 0 {
                clients.disconnected_at = Some(tokio::time::Instant::now());
            }
        });
    }
}

async fn handle(
    stream: TcpStream,
    api: Api,
    added: mpsc::UnboundedSender<usize>,
    window: watch::Sender<Option<Pairing>>,
    live: Arc<Mutex<Live>>,
) -> Option<()> {
    let mut origin = String::new();
    let mut socket = timeout(
        Duration::from_secs(3),
        accept_hdr_async_with_config(
            stream,
            |request: &Request, response: Response| {
                let from = request
                    .headers()
                    .get("origin")
                    .and_then(|value| value.to_str().ok());
                if request.uri().path() != "/sharkord-rpc/v1"
                    || from.is_none_or(|from| account_url(from, "1").is_none())
                {
                    let mut error = ErrorResponse::new(None);
                    *error.status_mut() = StatusCode::FORBIDDEN;
                    return Err(error);
                }
                origin = from.unwrap_or_default().to_owned();
                Ok(response)
            },
            Some(
                WebSocketConfig::default()
                    .max_message_size(Some(64 * 1024))
                    .max_frame_size(Some(64 * 1024)),
            ),
        ),
    )
    .await
    .ok()?
    .ok()?;

    let nonce = random_bytes::<32>().ok()?;
    let challenge = hex(&nonce);
    send(
        &mut socket,
        json!({"version":1,"challenge":challenge,"helperVersion":env!("CARGO_PKG_VERSION")}),
    )
    .await?;
    let request = read_json(&mut socket).await?;
    let account = tag_field(&request, "userId")?;
    let server = account_url(&origin, account)?;

    if request["type"] == "pair" {
        let mut window = window.subscribe();
        let pairing = tokio::select! {
            result = timeout(Duration::from_secs(PAIR_SECONDS), window.wait_for(|current| {
                current.as_ref().is_some_and(|pairing| pairing.expires > unix_time())
            })) => result.ok()?.ok()?.clone()?,
            _ = socket.next() => return None,
        };
        drop(window);
        pair(&mut socket, &api, &added, server, &nonce, &request, pairing).await?;
        return Some(());
    }

    if request["type"] != "presence" {
        return None;
    }
    let proof = from_hex(tag_field(&request, "proof")?)?;
    let origin_url = Url::parse(&origin).ok()?;
    let event_nonce = tag_field(&request, "eventNonce")
        .filter(|value| value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()));
    let tab = if event_nonce.is_some() && request["relayPresence"] == true {
        Some(Publisher::next_id())
    } else {
        None
    };
    let links = api.links();
    let mut registrations = Vec::new();
    for (index, link) in links.iter().enumerate() {
        let Ok(url) = Url::parse(&link.server) else {
            continue;
        };
        if url.origin() != origin_url.origin()
            || !(url.username().is_empty() || url.username() == account)
        {
            continue;
        }
        let key = hmac::Key::new(hmac::HMAC_SHA256, link.token.as_bytes());
        if hmac::verify(
            &key,
            format!("presence:{origin}:{account}:{challenge}").as_bytes(),
            &proof,
        )
        .is_ok()
        {
            let count = api.clients(index);
            count.send_modify(|clients| {
                clients.count += 1;
                if let Some(id) = tab {
                    clients.relays += 1;
                    clients.publisher.get_or_insert(id);
                }
                clients.disconnected_at = None;
            });
            registrations.push(Connected {
                tab,
                count,
                index,
                token: link.token.clone(),
            });
        }
    }
    if registrations.is_empty() {
        return None;
    }
    let mut connected = json!({"type":"connected","helperVersion":env!("CARGO_PKG_VERSION")});
    let link = registrations.first()?;
    if let Some(value) = event_nonce {
        let key = hmac::Key::new(hmac::HMAC_SHA256, link.token.as_bytes());
        let mut response = format!("events:{origin}:{account}:{challenge}:{value}");
        if tab.is_some() {
            connected["helperId"] = json!(api.helper_id.as_str());
            response.push(':');
            response.push_str(&api.helper_id);
        }
        let signed = hmac::sign(&key, response.as_bytes());
        connected["eventProof"] = json!(hex(signed.as_ref()));
    }
    send(&mut socket, connected).await?;
    let mut relay: Option<Relay> = None;
    let mut publisher = None;
    if let Some(tab) = tab {
        if read_json(&mut socket).await?["type"] != "events" {
            return None;
        }
        publisher = Some(Publisher::new(tab, link.count.clone(), live.clone()));
    }

    let mut roles = link.count.subscribe();
    let mut legacy_events = false;
    // WebSocket ping/pong is handled by the browser even when its JS timers slow down.
    let mut ping = interval(Duration::from_secs(15));
    let mut waiting = false;
    loop {
        tokio::select! {
            _ = ping.tick() => {
                let links = api.links();
                registrations.retain(|client| links.get(client.index).is_some_and(|link| link.token == client.token));
                if waiting || registrations.is_empty() {
                    break;
                }
                waiting = true;
                timeout(Duration::from_secs(5), socket.send(Message::Ping(nonce.to_vec().into()))).await.ok()?.ok()?;
            }
            _ = roles.changed(), if legacy_events => {
                let link = registrations.first()?;
                let active = roles.borrow_and_update().relays == 0;
                if active && relay.is_none() {
                    relay = Some(Relay::new(link.index, live.clone()));
                } else if !active && relay.take().is_some() {
                    send(&mut socket, json!({"type":"subscriptions","subscriptions":[]})).await?;
                }
            }
            snapshot = async { publisher.as_mut()?.next().await }, if publisher.is_some() => {
                send(&mut socket, snapshot?).await?;
            }
            outgoing = async { relay.as_mut()?.next().await }, if relay.is_some() => {
                send(&mut socket, outgoing?).await?;
            }
            message = socket.next() => match message {
                Some(Ok(Message::Text(text))) if event_nonce.is_some() => {
                    let message: Value = serde_json::from_str(&text).ok()?;
                    let link = registrations.first()?;
                    if api.links().get(link.index)?.token != link.token {
                        break;
                    }
                    match message["type"].as_str()? {
                        "snapshotAck" => {
                            let active = publisher.as_mut()?.acknowledge(message["sequence"].as_u64()?);
                            if active && relay.is_none() {
                                relay = Some(Relay::new(link.index, live.clone()));
                            }
                        }
                        "events" if publisher.is_none() && !legacy_events => {
                            legacy_events = true;
                            roles.mark_changed();
                        }
                        "command" | "answerResult" if legacy_events && relay.is_none() => continue,
                        "command" => {
                            let ack = relay.as_ref()?.deliver(&message["command"]).await?;
                            send(&mut socket, ack).await?;
                        }
                        "answerResult" => relay.as_mut()?.complete(&message),
                        _ => break,
                    }
                }
                Some(Ok(Message::Pong(payload))) if payload.as_ref() == nonce => waiting = false,
                Some(Ok(Message::Ping(_))) => timeout(Duration::from_secs(5), socket.flush()).await.ok()?.ok()?,
                _ => break,
            }
        }
    }
    Some(())
}

async fn pair(
    socket: &mut Socket,
    api: &Api,
    added: &mpsc::UnboundedSender<usize>,
    server: String,
    nonce: &[u8; 32],
    request: &Value,
    pairing: Pairing,
) -> Option<()> {
    let client_key = tag_field(request, "publicKey")?;
    if client_key.len() != 130 {
        return None;
    }
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, from_hex(client_key)?);
    let path = pairing_path().ok()?;
    let private =
        agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rand::SystemRandom::new())
            .ok()?;
    let public = hex(private.compute_public_key().ok()?.as_ref());
    let transcript = format!(
        "sharkord-pair-v1:{server}:{client_key}:{public}:{}",
        hex(nonce)
    );
    let proof_transcript = transcript.clone();
    let code = pairing.code.clone();
    let permit = PAIR_WORKERS.try_acquire().ok()?;
    // Derive the session keys from both the short code and the ephemeral shared secret.
    let (proof, credential_key) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let shared = agreement::agree_ephemeral(private, &peer, |secret| secret.to_vec()).ok()?;
        let mut stretched = [0; 32];
        pbkdf2::derive(
            pbkdf2::PBKDF2_HMAC_SHA256,
            PAIR_ITERATIONS,
            proof_transcript.as_bytes(),
            code.as_bytes(),
            &mut stretched,
        );
        let stretched = hmac::Key::new(hmac::HMAC_SHA256, &stretched);
        let secret = hmac::sign(&stretched, &shared);
        let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_ref());
        Some((
            hex(hmac::sign(&key, b"helper").as_ref()),
            hmac::sign(&key, b"credential"),
        ))
    })
    .await
    .ok()??;
    send(
        socket,
        json!({"type":"approved","proof":proof,"publicKey":public}),
    )
    .await?;
    let message = read_json(socket).await?;
    let mut sealed = from_hex(tag_field(&message, "credential")?)?;
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, credential_key.as_ref()).ok()?,
    );
    let iv = aead::Nonce::try_assume_unique_for_key(&nonce[..12]).ok()?;
    let token = key
        .open_in_place(iv, aead::Aad::from(transcript.as_bytes()), &mut sealed)
        .ok()?;
    let token = std::str::from_utf8(token).ok()?;
    if token.is_empty() || token.len() > 256 {
        return None;
    }
    let link = ServerLink {
        server,
        token: token.to_owned(),
    };
    {
        let control = Control::new().ok()?;
        let _guard = control.command_lock().ok()?;
        let current: Pairing = serde_json::from_slice(&std::fs::read(&path).ok()?).ok()?;
        if current.code != pairing.code || current.expires <= unix_time() {
            return None;
        }
        std::fs::remove_file(path).ok()?;
        let mut stored = config::load().ok()?;
        if let Some(index) = config::local_pair_index(&stored.servers, &link) {
            stored.servers[index] = link.clone();
        } else {
            stored.servers.push(link.clone());
        }
        config::save(&stored).ok()?;
        let (index, fresh) = api.pair(link);
        if fresh {
            let _ = added.send(index);
        }
    }
    send(socket, json!({"type":"paired"})).await
}

#[cfg(all(test, unix))]
pub(crate) async fn test_socket(stream: TcpStream, api: Api, live: Arc<Mutex<Live>>) {
    let (added, _) = mpsc::unbounded_channel();
    let (window, _) = watch::channel(None);
    handle(stream, api, added, window, live).await;
}
