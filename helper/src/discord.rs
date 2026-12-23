use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use ureq::Agent;

use crate::api::Api;
use crate::detectable::{self, DetectableDb};

#[derive(Clone)]
pub struct Discord {
    agent: Agent,
    names: Arc<Mutex<HashMap<String, String>>>,
    api: Api,
}

impl Discord {
    pub fn new(api: Api) -> Self {
        let agent: Agent = Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(5)))
            .build()
            .into();

        Self {
            agent,
            names: Arc::new(Mutex::new(HashMap::new())),
            api,
        }
    }

    pub fn application_name(&self, client_id: &str) -> Option<String> {
        if !valid_application_id(client_id) {
            return None;
        }

        if let Some(name) = self.cached(client_id) {
            return Some(name);
        }

        match self.fetch_application_name(client_id) {
            Ok(name) => {
                self.store(client_id, name.clone());
                Some(name)
            }
            Err(error) => {
                crate::log::verbose(format!("discord application lookup failed: {error}"));
                match self.api.application_rpc(client_id) {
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
        self.names
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(client_id)
            .cloned()
    }

    fn store(&self, client_id: &str, name: String) {
        self.names
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(client_id.to_string(), name);
    }

    pub fn fetch_detectable(&self) -> Result<DetectableDb, String> {
        let agent: Agent = Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(60)))
            .build()
            .into();
        let apps = get_json(
            &agent,
            "https://discord.com/api/v10/applications/detectable",
            32 * 1024 * 1024,
        )?;
        let exclusions = get_json(
            &agent,
            "https://discord.com/api/v10/games/detectable/exclusions",
            1024 * 1024,
        )
        .unwrap_or_else(|error| {
            crate::log::verbose(format!("detectable exclusions unavailable: {error}"));
            serde_json::json!({ "executables": [], "patterns": [] })
        });

        detectable::parse_download(&apps, &exclusions)
    }

    pub fn fetch_detectable_or_server(&self) -> Result<DetectableDb, String> {
        match self.fetch_detectable() {
            Ok(db) => Ok(db),
            Err(error) => {
                crate::log::verbose(format!("discord detectable lookup failed: {error}"));
                let (apps, exclusions) = self.api.detectable()?;
                detectable::parse_download(&apps, &exclusions)
            }
        }
    }

    fn fetch_application_name(&self, client_id: &str) -> Result<String, String> {
        let url = format!("https://discord.com/api/v10/applications/{client_id}/rpc");
        let mut response = self
            .agent
            .get(&url)
            .call()
            .map_err(|error| error.to_string())?;
        let body: Value = response
            .body_mut()
            .read_json()
            .map_err(|error| error.to_string())?;

        name_from_rpc(&body).ok_or_else(|| "application name missing".to_string())
    }
}

fn get_json(agent: &Agent, url: &str, limit: u64) -> Result<Value, String> {
    let mut response = agent.get(url).call().map_err(|error| error.to_string())?;
    let bytes = response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|error| error.to_string())?;
    serde_json::from_slice(&bytes).map_err(|error| error.to_string())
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
