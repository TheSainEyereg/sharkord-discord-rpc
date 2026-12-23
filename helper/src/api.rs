use std::time::Duration;

use serde_json::{json, Value};
use ureq::Agent;

use crate::config::ServerLink;

#[derive(Clone)]
struct Target {
    activity_url: String,
    ping_url: String,
    application_url: String,
    detectable_url: String,
    token: String,
    server: String,
}

#[derive(Clone)]
pub struct Api {
    agent: Agent,
    targets: Vec<Target>,
}

impl Api {
    pub fn new(servers: &[ServerLink]) -> Self {
        let agent: Agent = Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(60)))
            .build()
            .into();

        Self {
            agent,
            targets: servers
                .iter()
                .map(|link| Target {
                    activity_url: format!("{}/plugins/sharkord-rpc/activity", link.server),
                    ping_url: format!("{}/plugins/sharkord-rpc/ping", link.server),
                    application_url: format!(
                        "{}/plugins/sharkord-rpc/discord/application",
                        link.server
                    ),
                    detectable_url: format!(
                        "{}/plugins/sharkord-rpc/discord/detectable",
                        link.server
                    ),
                    token: link.token.clone(),
                    server: link.server.clone(),
                })
                .collect(),
        }
    }

    pub fn post_activities(&self, activities: &[Value]) -> Result<(), String> {
        self.fan_out(|target| {
            self.post(
                &target.activity_url,
                &target.token,
                json!({ "activities": activities }),
            )
        })
    }

    pub fn server_count(&self) -> usize {
        self.targets.len()
    }

    pub fn session_request(
        &self,
        server: usize,
        route: &str,
        body: Value,
    ) -> Result<Value, String> {
        let target = &self.targets[server];
        let mut response = self
            .agent
            .post(format!("{}/plugins/sharkord-rpc/{route}", target.server))
            .header("Authorization", &format!("Bearer {}", target.token))
            .send_json(&body)
            .map_err(|error| error.to_string())?;
        let bytes = response
            .body_mut()
            .with_config()
            .limit(64 * 1024)
            .read_to_vec()
            .map_err(|error| error.to_string())?;
        serde_json::from_slice(&bytes).map_err(|error| error.to_string())
    }

    pub fn ping(&self) -> Result<(), String> {
        self.fan_out(|target| self.post(&target.ping_url, &target.token, json!({})))
    }

    pub fn application_rpc(&self, client_id: &str) -> Result<Value, String> {
        self.first_json(|target| {
            self.get_json(
                &format!("{}/{client_id}", target.application_url),
                &target.token,
                1024 * 1024,
            )
        })
    }

    pub fn detectable(&self) -> Result<(Value, Value), String> {
        let body = self.first_json(|target| {
            self.get_json(&target.detectable_url, &target.token, 32 * 1024 * 1024)
        })?;
        let apps = body
            .get("apps")
            .cloned()
            .ok_or_else(|| "detectable apps missing".to_string())?;
        let exclusions = body
            .get("exclusions")
            .cloned()
            .unwrap_or_else(|| json!({ "executables": [], "patterns": [] }));

        Ok((apps, exclusions))
    }

    fn first_json(&self, send: impl Fn(&Target) -> Result<Value, String>) -> Result<Value, String> {
        let mut errors = Vec::new();

        for target in &self.targets {
            match send(target) {
                Ok(value) => return Ok(value),
                Err(error) => errors.push(format!("{}: {error}", target.server)),
            }
        }

        Err(errors.join("; "))
    }

    fn get_json(&self, url: &str, token: &str, limit: u64) -> Result<Value, String> {
        let mut response = self
            .agent
            .get(url)
            .header("Authorization", &format!("Bearer {token}"))
            .call()
            .map_err(|error| error.to_string())?;
        let bytes = response
            .body_mut()
            .with_config()
            .limit(limit)
            .read_to_vec()
            .map_err(|error| error.to_string())?;

        serde_json::from_slice(&bytes).map_err(|error| error.to_string())
    }

    fn fan_out(&self, send: impl Fn(&Target) -> Result<(), String>) -> Result<(), String> {
        let mut errors = Vec::new();

        for target in &self.targets {
            if let Err(error) = send(target) {
                errors.push(format!("{}: {error}", target.server));
            }
        }

        if errors.len() == self.targets.len() {
            return Err(errors.join("; "));
        }

        for error in errors {
            eprintln!("{error}");
        }

        Ok(())
    }

    fn post(&self, url: &str, token: &str, body: Value) -> Result<(), String> {
        self.agent
            .post(url)
            .header("Authorization", &format!("Bearer {token}"))
            .send_json(&body)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}
