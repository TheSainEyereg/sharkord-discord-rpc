use super::{activity_list, Live};
use crate::api::LocalClients;
use crate::worker::lock;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::{sleep_until, Instant};

const HEARTBEAT: Duration = Duration::from_secs(10);
const ACK_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) struct Publisher {
    tab: u64,
    clients: watch::Sender<LocalClients>,
    roles: watch::Receiver<LocalClients>,
    live: Arc<Mutex<Live>>,
    updates: watch::Receiver<()>,
    publishing: bool,
    pending: Option<u64>,
    deadline: Instant,
}

impl Publisher {
    pub fn next_id() -> u64 {
        // Shared by all tabs so an old publisher cannot overwrite a newer snapshot.
        static NEXT: AtomicU64 = AtomicU64::new(1);
        NEXT.fetch_add(1, Ordering::Relaxed)
    }

    pub fn new(tab: u64, clients: watch::Sender<LocalClients>, live: Arc<Mutex<Live>>) -> Self {
        let updates = lock(&live).updates.subscribe();
        Self {
            tab,
            roles: clients.subscribe(),
            clients,
            live,
            updates,
            publishing: false,
            pending: None,
            deadline: Instant::now(),
        }
    }

    pub fn acknowledge(&mut self, sequence: u64) -> bool {
        if self.pending == Some(sequence) {
            self.pending = None;
            self.deadline = Instant::now() + HEARTBEAT;
            return self.publishing;
        }
        false
    }

    pub async fn next(&mut self) -> Option<Value> {
        // Browser WebSocket pong frames continue even when JavaScript is frozen.
        // Only a server acknowledgement proves that the whole route is working.
        if self.pending.is_some() {
            sleep_until(self.deadline).await;
            return None;
        }

        loop {
            if self.roles.borrow().publisher.is_none() {
                self.clients.send_if_modified(|clients| {
                    if clients.publisher.is_some() {
                        return false;
                    }
                    clients.publisher = Some(self.tab);
                    true
                });
            }
            let publish = self.roles.borrow_and_update().publisher == Some(self.tab);
            if publish && !self.publishing {
                self.deadline = Instant::now();
            }
            self.publishing = publish;

            if Instant::now() >= self.deadline {
                let sequence = Self::next_id();
                self.pending = Some(sequence);
                self.deadline = Instant::now() + ACK_TIMEOUT;
                let mut frame = json!({"type":"snapshot","sequence":sequence});
                if publish {
                    self.updates.borrow_and_update();
                    frame["activities"] = json!(activity_list(&lock(&self.live)));
                }
                return Some(frame);
            }

            tokio::select! {
                _ = sleep_until(self.deadline) => {}
                _ = self.roles.changed() => {}
                _ = self.updates.changed(), if publish => self.deadline = Instant::now(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::advance;

    #[tokio::test(start_paused = true)]
    async fn a_frozen_publisher_loses_its_role_and_the_next_tab_gets_the_latest_snapshot() {
        let live = Arc::new(Mutex::new(Live::default()));
        let clients = watch::Sender::new(LocalClients {
            count: 2,
            relays: 2,
            publisher: Some(1),
            ..Default::default()
        });
        let mut first = Publisher::new(1, clients.clone(), live.clone());
        let mut second = Publisher::new(2, clients.clone(), live.clone());
        let start = first.next().await.unwrap();
        assert_eq!(start["activities"], json!([]));
        let standby = second.next().await.unwrap();
        assert!(standby.get("activities").is_none());
        assert!(!second.acknowledge(standby["sequence"].as_u64().unwrap()));
        for name in ["Old", "New"] {
            let mut state = lock(&live);
            state.activities.insert(1, json!({"name":name}));
            state.changed();
        }
        assert!(!first.acknowledge(standby["sequence"].as_u64().unwrap()));
        advance(ACK_TIMEOUT).await;
        assert!(first.next().await.is_none());
        clients.send_modify(|state| state.publisher = None);
        let takeover = second.next().await.unwrap();
        assert_eq!(takeover["activities"], json!([{"name":"New"}]));
        assert!(takeover["sequence"].as_u64() > start["sequence"].as_u64());
        assert!(second.acknowledge(takeover["sequence"].as_u64().unwrap()));
        let now = Instant::now();
        let heartbeat = second.next().await.unwrap();
        assert_eq!(now.elapsed(), HEARTBEAT);
        assert_eq!(heartbeat["activities"], takeover["activities"]);
        lock(&live).activities.clear();
        lock(&live).changed();
        second.acknowledge(heartbeat["sequence"].as_u64().unwrap());
        assert_eq!(second.next().await.unwrap()["activities"], json!([]));
        assert_eq!(now.elapsed(), HEARTBEAT);
    }
}
