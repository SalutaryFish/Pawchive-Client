//! Concurrent consumers of the same provider file share one request. The
//! worker owns no receiver, so it stops when the last consumer leaves.
use crate::shared::error::{AppError, AppResult};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::watch;

type Listener<T> = watch::Receiver<Option<AppResult<T>>>;

pub(super) struct Inflight<T>(Mutex<HashMap<String, Weak<Listener<T>>>>);

impl<T> Default for Inflight<T> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<T: Clone + Send + Sync + 'static> Inflight<T> {
    pub async fn run(
        &self,
        key: String,
        task: impl std::future::Future<Output = AppResult<T>> + Send + 'static,
    ) -> AppResult<T> {
        let receiver = {
            let mut map = self.0.lock().unwrap_or_else(|err| err.into_inner());
            map.retain(|_, entry| entry.strong_count() > 0);
            if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
                existing
            } else {
                let (sender, receiver) = watch::channel(None);
                let receiver = Arc::new(receiver);
                map.insert(key, Arc::downgrade(&receiver));
                tokio::spawn(async move {
                    tokio::select! {
                        biased;
                        _ = sender.closed() => {},
                        result = task => { let _ = sender.send(Some(result)); }
                    }
                });
                receiver
            }
        };
        let mut listener = receiver.as_ref().clone();
        let value = listener
            .wait_for(Option::is_some)
            .await
            .map_err(|_| AppError::Cancelled)?;
        value.clone().ok_or(AppError::Cancelled)?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn dropping_one_observer_leaves_the_shared_request_alive() {
        let flights = Arc::new(Inflight::default());
        let (tx, rx) = tokio::sync::oneshot::channel();
        let first = flights.clone();
        let worker = tokio::spawn(async move {
            first
                .run("file".into(), async { Ok(rx.await.unwrap()) })
                .await
        });
        while flights.0.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
        let second = flights.run("file".into(), async { Ok(2) });
        tokio::pin!(second);
        tokio::select! { biased;
            _ = &mut second => panic!("must wait for original lookup"),
            _ = tokio::task::yield_now() => {}
        }
        worker.abort();
        let _ = worker.await;
        tx.send(1).unwrap();
        assert_eq!(second.await.unwrap(), 1);
        assert_eq!(
            flights.run("file".into(), async { Ok(3) }).await.unwrap(),
            3
        );
    }

    #[tokio::test]
    async fn dropping_last_observer_cancels_the_lookup() {
        let flights = Inflight::<()>::default();
        let (mut tx, rx) = tokio::sync::oneshot::channel();
        tokio::select! { biased;
            _ = flights.run("file".into(),async { rx.await.unwrap() }) => panic!("pending"),
            _ = tokio::task::yield_now() => {}
        }
        tokio::time::timeout(std::time::Duration::from_secs(1), tx.closed())
            .await
            .unwrap();
    }
}
