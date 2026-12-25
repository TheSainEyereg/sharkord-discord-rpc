use crate::worker::lock;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;

use crate::api::Api;
use crate::detectable::{self, DetectableDb};
use crate::http;

#[derive(Clone)]
pub struct Discord {
    names: Arc<Mutex<HashMap<String, String>>>,
    api: Api,
}

impl Discord {
    pub fn new(api: Api) -> Self {
        Self {
            names: Arc::new(Mutex::new(HashMap::new())),
            api,
        }
    }

    pub async fn application_name(&self, client_id: &str) -> Option<String> {
        if !valid_application_id(client_id) {
            return None;
        }

        if let Some(name) = self.cached(client_id) {
            return Some(name);
        }

        match self.fetch_application_name(client_id).await {
            Ok(name) => {
                self.store(client_id, name.clone());
                Some(name)
            }
            Err(error) => {
                crate::log::verbose(format!("discord application lookup failed: {error}"));
                match self.api.application_rpc(client_id).await {
                    Ok(body) => {
                        if let Some(name) = name_from_rpc(&body) {
                            self.store(client_id, name.clone());
                            Some(name)
                        } else {
                            crate::log::verbose("server application lookup returned no name");
                            None
                        }
                    }
                    Err(server_error) => {
                        crate::log::verbose(format!(
                            "server application lookup failed: {server_error}"
                        ));
                        None
                    }
                }
            }
        }
    }

    fn cached(&self, client_id: &str) -> Option<String> {
        lock(&self.names).get(client_id).cloned()
    }

    fn store(&self, client_id: &str, name: String) {
        lock(&self.names).insert(client_id.to_string(), name);
    }

    async fn fetch_detectable(&self) -> Result<(Value, Value), String> {
        let client = &self.api.client;
        let apps = http::json(
            client.get("https://discord.com/api/v10/applications/detectable"),
            32 * 1024 * 1024,
        )
        .await?;
        let exclusions = http::json(
            client.get("https://discord.com/api/v10/games/detectable/exclusions"),
            1024 * 1024,
        )
        .await
        .unwrap_or_else(|error| {
            crate::log::verbose(format!("detectable exclusions unavailable: {error}"));
            serde_json::json!({ "executables": [], "patterns": [] })
        });
        Ok((apps, exclusions))
    }

    pub async fn fetch_detectable_or_server(&self) -> Result<DetectableDb, String> {
        let direct = match self.fetch_detectable().await {
            Ok(data) => parse_database(data).await,
            Err(error) => Err(error),
        };
        match direct {
            Ok(db) => Ok(db),
            Err(error) => {
                crate::log::verbose(format!("discord detectable lookup failed: {error}"));
                parse_database(self.api.detectable().await?).await
            }
        }
    }

    async fn fetch_application_name(&self, client_id: &str) -> Result<String, String> {
        let url = format!("https://discord.com/api/v10/applications/{client_id}/rpc");
        let request = self.api.client.get(url).timeout(Duration::from_secs(5));
        let body = http::json(request, 1024 * 1024).await?;
        name_from_rpc(&body).ok_or_else(|| "application name missing".to_string())
    }
}

async fn parse_database((apps, exclusions): (Value, Value)) -> Result<DetectableDb, String> {
    tokio::task::spawn_blocking(move || detectable::parse_download(&apps, &exclusions))
        .await
        .map_err(|error| error.to_string())?
}

fn valid_application_id(client_id: &str) -> bool {
    !client_id.is_empty()
        && client_id.len() <= 32
        && client_id.bytes().all(|byte| byte.is_ascii_digit())
}

fn name_from_rpc(body: &Value) -> Option<String> {
    let name = body.get("name")?.as_str()?.trim();

    if name.is_empty() {
        None
    } else {
        Some(name.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_application_name() {
        let body = json!({ "id": "1506330530394804254", "name": "Casualties Unknown" });
        assert_eq!(name_from_rpc(&body).as_deref(), Some("Casualties Unknown"));
    }

    #[test]
    fn rejects_bad_application_id() {
        assert!(!valid_application_id(""));
        assert!(!valid_application_id("abc"));
        assert!(!valid_application_id("../1"));
        assert!(valid_application_id("1506330530394804254"));
    }
}
