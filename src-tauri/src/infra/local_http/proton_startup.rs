use super::*;
use std::sync::Weak;
use tokio::sync::OnceCell;

// A two-byte header probe can cost an entire encrypted block. Share that
// work with playback, but keep only one block per server and never persist it.
pub(super) type Slot<R> = Arc<Mutex<Option<Entry<R>>>>;

pub(super) struct Entry<R> {
    reader: Weak<R>,
    length: u64,
    data: Arc<OnceCell<Arc<Vec<u8>>>>,
}

pub(super) async fn read<R: Send + Sync + 'static>(
    slot: &Slot<R>,
    reader: &Arc<R>,
    offset: u64,
    length: u64,
    fetch: impl std::future::Future<Output = AppResult<Vec<u8>>>,
) -> AppResult<Arc<Vec<u8>>> {
    if offset != 0 || length > 4 * MIB {
        return fetch.await.map(Arc::new);
    }
    let data = {
        let mut current = slot.lock().unwrap_or_else(|e| e.into_inner());
        let key = Arc::downgrade(reader);
        match current.as_ref() {
            Some(entry) if entry.reader.ptr_eq(&key) && entry.length == length => {
                entry.data.clone()
            }
            _ => {
                let data = Arc::new(OnceCell::new());
                *current = Some(Entry {
                    reader: key,
                    length,
                    data: data.clone(),
                });
                data
            }
        }
    };

    // Only the initializer fetches. Cancellation and failures leave the
    // cell empty so another range can retry without a cached error.
    data.get_or_try_init(|| async {
        let bytes = fetch.await?;
        if bytes.len() as u64 != length {
            return Err(AppError::InvalidResponse(
                "short Proton startup block".into(),
            ));
        }
        let slot = Arc::downgrade(slot);
        let generation = Arc::downgrade(&data);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(15)).await;
            if let Some(slot) = slot.upgrade() {
                let mut current = slot.lock().unwrap_or_else(|e| e.into_inner());
                if current
                    .as_ref()
                    .is_some_and(|e| generation.ptr_eq(&Arc::downgrade(&e.data)))
                {
                    *current = None;
                }
            }
        });
        Ok(Arc::new(bytes))
    })
    .await
    .cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn proton_startup_shares_probe_and_playback_only_within_one_revision() {
        let slot = Arc::new(Mutex::new(None));
        let revision = Arc::new(1);
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let fetch = || async {
            calls.fetch_add(1, Ordering::Relaxed);
            tokio::task::yield_now().await;
            Ok(vec![1, 2, 3, 4])
        };
        let (probe, play) = tokio::join!(
            read(&slot, &revision, 0, 4, fetch()),
            read(&slot, &revision, 0, 4, fetch())
        );
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        let play = play.unwrap();
        assert!(Arc::ptr_eq(&probe.unwrap(), &play));
        assert!(Arc::ptr_eq(
            &read(&slot, &revision, 0, 4, fetch()).await.unwrap(),
            &play
        ));
        read(&slot, &revision, 4, 4, fetch()).await.unwrap();
        read(&slot, &Arc::new(2), 0, 4, fetch()).await.unwrap();
        assert_eq!(calls.load(Ordering::Relaxed), 3);
    }

    #[tokio::test]
    async fn proton_startup_retries_failed_reads() {
        let slot = Arc::new(Mutex::new(None));
        let revision = Arc::new(1);
        assert!(
            read(&slot, &revision, 0, 1, async { Err(AppError::Cancelled) })
                .await
                .is_err()
        );
        assert_eq!(
            *read(&slot, &revision, 0, 1, async { Ok(vec![9]) })
                .await
                .unwrap(),
            vec![9]
        );
    }
}
