use std::time::Duration;

use serde_json::{json, Value};
use ureq::Agent;

use crate::config::ServerLink;

#[derive(Clone)]
struct Target {
    activity_url: String,
    ping_url: String,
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
            .timeout_global(Some(Duration::from_secs(10)))
            .build()
            .into();

        Self {
            agent,
            targets: servers
                .iter()
                .map(|link| Target {
                    activity_url: format!("{}/plugins/sharkord-rpc/activity", link.server),
                    ping_url: format!("{}/plugins/sharkord-rpc/ping", link.server),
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

    pub fn ping(&self) -> Result<(), String> {
        self.fan_out(|target| self.post(&target.ping_url, &target.token, json!({})))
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
