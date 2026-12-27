use std::{sync::Arc, time::Duration};

use tauri::async_runtime::{spawn, spawn_blocking};

use super::session_manager::ModelSessionManager;

pub fn start(manager: &Arc<ModelSessionManager>) {
    let timeout = manager.idle_unload_ms();
    if timeout == 0 {
        return;
    }
    let delay = Duration::from_millis((timeout / 4).clamp(1, 30_000));
    let weak = Arc::downgrade(manager);
    spawn(async move {
        loop {
            tokio::time::sleep(delay).await;
            let Some(manager) = weak.upgrade() else {
                break;
            };
            // Dropping a session can wait for a native backend or child process.
            match spawn_blocking(move || {
                let evicted = manager.evict_idle_sessions();
                manager.collect_unused_runtimes();
                evicted
            })
            .await
            {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => log::warn!("Idle model cleanup failed: {error}"),
                Err(error) => log::warn!("Idle model cleanup worker failed: {error}"),
            }
        }
    });
}
