use crate::worker::lock;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

use reqwest::Url;
use serde_json::{json, Value};

use crate::config::ServerLink;
use crate::http;

fn endpoint(link: &ServerLink, route: &str) -> Result<Url, String> {
    let mut url = Url::parse(&format!(
        "{}/plugins/sharkord-rpc/{route}",
        link.server.trim_end_matches('/')
    ))
    .map_err(|error| error.to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("server URL must use HTTP or HTTPS".into());
    }
    // The account label belongs to the saved link, not HTTP authentication.
    url.set_password(None)
        .map_err(|_| "invalid server URL".to_string())?;
    url.set_username("")
        .map_err(|_| "invalid server URL".to_string())?;
    Ok(url)
}

#[derive(Clone, Copy, Default)]
pub struct LocalClients {
    pub count: usize,
    pub disconnected_at: Option<tokio::time::Instant>,
}

#[derive(Clone)]
pub struct Api {
    pub client: reqwest::Client,
    servers: Arc<Mutex<Vec<ServerLink>>>,
    clients: Arc<Mutex<Vec<watch::Sender<LocalClients>>>>,
    offline: bool,
}

impl Api {
    pub fn new(servers: &[ServerLink]) -> reqwest::Result<Self> {
        let offline = std::env::var("SHARKORD_RPC_ALLOW_OFFLINE").is_ok_and(|value| value == "1");
        Ok(Self {
            offline,
            client: http::client()?,
            servers: Arc::new(Mutex::new(servers.to_vec())),
            clients: Arc::new(Mutex::new(
                servers
                    .iter()
                    .map(|_| {
                        watch::Sender::new(LocalClients {
                            count: usize::from(offline),
                            disconnected_at: None,
                        })
                    })
                    .collect(),
            )),
        })
    }

    pub fn server_count(&self) -> usize {
        lock(&self.servers).len()
    }

    pub fn links(&self) -> Vec<ServerLink> {
        lock(&self.servers).clone()
    }

    pub fn clients(&self, server: usize) -> watch::Sender<LocalClients> {
        lock(&self.clients)[server].clone()
    }

    pub fn pair(&self, link: ServerLink) -> (usize, bool) {
        let mut links = lock(&self.servers);
        if let Some(index) = crate::config::local_pair_index(&links, &link) {
            links[index] = link;
            return (index, false);
        }
        let index = links.len();
        links.push(link);
        lock(&self.clients).push(watch::Sender::new(LocalClients {
            count: usize::from(self.offline),
            disconnected_at: None,
        }));
        (index, true)
    }

    pub async fn post_activities(&self, server: usize, activities: &[Value]) -> Result<(), String> {
        let target = lock(&self.servers)[server].clone();
        self.client
            .post(endpoint(&target, "activity")?)
            .timeout(Duration::from_secs(10))
            .bearer_auth(&target.token)
            .json(&json!({ "activities": activities }))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map(|_| ())
            .map_err(|error| format!("{}: {}", target.server, error.without_url()))
    }

    pub async fn session_request(
        &self,
        server: usize,
        route: &str,
        body: Value,
    ) -> Result<Value, String> {
        let target = lock(&self.servers)[server].clone();
        let request = self
            .client
            .post(endpoint(&target, route)?)
            .bearer_auth(&target.token)
            .json(&body);
        http::json(request, 64 * 1024).await
    }

    pub async fn application_rpc(&self, client_id: &str) -> Result<Value, String> {
        self.first_json(&format!("application/{client_id}"), 1024 * 1024)
            .await
    }

    pub async fn detectable(&self) -> Result<(Value, Value), String> {
        let mut body = self.first_json("detectable", 32 * 1024 * 1024).await?;
        let apps = body
            .get_mut("apps")
            .map(Value::take)
            .ok_or_else(|| "detectable apps missing".to_string())?;
        let exclusions = body
            .get_mut("exclusions")
            .map(Value::take)
            .unwrap_or_else(|| json!({ "executables": [], "patterns": [] }));
        Ok((apps, exclusions))
    }

    async fn first_json(&self, route: &str, limit: usize) -> Result<Value, String> {
        let mut errors = Vec::new();
        let mut tried = HashSet::new();
        for target in self.links() {
            let url = match endpoint(&target, &format!("discord/{route}")) {
                Ok(url) => url,
                Err(error) => {
                    errors.push(error);
                    continue;
                }
            };
            if !tried.insert(url.clone()) {
                continue;
            }
            let request = self.client.get(url).bearer_auth(&target.token);
            match http::json(request, limit).await {
                Ok(value) => return Ok(value),
                Err(error) => errors.push(format!("{}: {error}", target.server)),
            }
        }
        Err(errors.join("; "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::time::timeout;

    async fn receive(listener: &TcpListener, route: &str, token: &str) -> (TcpStream, Value) {
        let (socket, _) = listener.accept().await.unwrap();
        let mut reader = BufReader::new(socket);
        let mut headers = (&mut reader).lines();
        let line = headers.next_line().await.unwrap().unwrap();
        assert_eq!(line, format!("POST /plugins/sharkord-rpc/{route} HTTP/1.1"));
        let mut length = 0;
        let mut authenticated = false;
        while let Some(header) = headers.next_line().await.unwrap() {
            if header.is_empty() {
                break;
            }
            let (key, value) = header.split_once(": ").unwrap();
            if key.eq_ignore_ascii_case("content-length") {
                length = value.parse().unwrap();
            }
            if key.eq_ignore_ascii_case("authorization") {
                authenticated = value == format!("Bearer {token}");
            }
        }
        assert!(authenticated);
        let mut body = vec![0; length];
        reader.read_exact(&mut body).await.unwrap();
        (reader.into_inner(), serde_json::from_slice(&body).unwrap())
    }

    #[tokio::test]
    async fn proxy_tries_the_same_address_only_once() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut api = Api::new(&[
            ServerLink {
                server: format!("http://alice@{address}"),
                token: "first".into(),
            },
            ServerLink {
                server: format!("http://bob@{address}"),
                token: "second".into(),
            },
        ])
        .unwrap();
        api.client = reqwest::Client::builder().no_proxy().build().unwrap();

        let request = tokio::spawn(async move { api.application_rpc("123").await });
        let (socket, _) = listener.accept().await.unwrap();
        let mut reader = BufReader::new(socket);
        let mut headers = (&mut reader).lines();
        assert_eq!(
            headers.next_line().await.unwrap().unwrap(),
            "GET /plugins/sharkord-rpc/discord/application/123 HTTP/1.1"
        );
        while !headers.next_line().await.unwrap().unwrap().is_empty() {}
        reader
            .into_inner()
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        assert!(timeout(Duration::from_secs(2), request)
            .await
            .unwrap()
            .unwrap()
            .is_err());
    }

    #[tokio::test]
    async fn publishes_while_the_same_server_holds_an_event_poll() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut api = Api::new(&[
            ServerLink {
                server: format!("http://alice@{}", listener.local_addr().unwrap()),
                token: "alice-token".into(),
            },
            ServerLink {
                server: format!("http://bob@{}", listener.local_addr().unwrap()),
                token: "bob-token".into(),
            },
        ])
        .unwrap();
        api.client = reqwest::Client::builder().no_proxy().build().unwrap();
        let client = api.clone();
        let poll = tokio::spawn(async move {
            client
                .session_request(0, "events", json!({"ack":"received"}))
                .await
        });
        let (mut events, request) = receive(&listener, "events", "alice-token").await;
        assert_eq!(request["ack"], "received");
        let post =
            tokio::spawn(async move { api.post_activities(1, &[json!({"name":"Example"})]).await });
        let (mut activity, request) = timeout(
            Duration::from_secs(2),
            receive(&listener, "activity", "bob-token"),
        )
        .await
        .unwrap();
        assert_eq!(request["activities"][0]["name"], "Example");
        activity
            .write_all(b"HTTP/1.1 204 No Content\r\n\r\n")
            .await
            .unwrap();
        post.await.unwrap().unwrap();
        assert!(!poll.is_finished());
        events
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 14\r\n\r\n{\"event\":null}")
            .await
            .unwrap();
        assert_eq!(poll.await.unwrap().unwrap(), json!({"event":null}));
    }
}
