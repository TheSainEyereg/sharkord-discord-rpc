use std::future::Future;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use tokio::task::JoinSet;
use tokio::time::sleep;

// Keep shared state accessible to cleanup and replacement tasks after a panic.
pub fn lock<T>(state: &Mutex<T>) -> MutexGuard<'_, T> {
    state.lock().unwrap_or_else(|error| error.into_inner())
}

// Only for permanent workers. Shutdown drops the supervisor and aborts its child.
pub async fn supervise<F: Future<Output = ()> + Send + 'static>(
    name: &str,
    start: impl FnOnce() -> F + Clone,
) {
    let mut task = JoinSet::new();
    loop {
        task.spawn(start.clone()());
        let reason = match task.join_next().await {
            Some(Err(error)) if error.is_panic() => "panicked",
            Some(Err(_)) => "was cancelled",
            _ => "returned unexpectedly",
        };
        eprintln!("{name} {reason}, restarting in 5 seconds");
        sleep(Duration::from_secs(5)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::sync::mpsc;
    use tokio::time::Instant;

    #[tokio::test(start_paused = true)]
    async fn restarts_after_panic_and_return_until_shutdown() {
        let state = Arc::new(Mutex::new(0));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let start = Instant::now();
        let supervisor = tokio::spawn(supervise("test", move || async move {
            let attempt = {
                let mut count = lock(&state);
                *count += 1;
                tx.send(*count).unwrap();
                if *count == 1 {
                    panic!("simulated failure holding shared state");
                }
                *count
            };
            if attempt == 3 {
                std::future::pending::<()>().await;
            }
        }));
        for attempt in 1..=3 {
            assert_eq!(rx.recv().await, Some(attempt));
            assert_eq!(start.elapsed(), Duration::from_secs(5 * (attempt - 1)));
        }
        supervisor.abort();
        assert!(supervisor.await.unwrap_err().is_cancelled());
        assert_eq!(rx.recv().await, None);
    }
}
