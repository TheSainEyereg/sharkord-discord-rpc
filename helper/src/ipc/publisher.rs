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
