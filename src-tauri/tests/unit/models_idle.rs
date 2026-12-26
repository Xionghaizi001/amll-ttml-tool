use super::{
    Arc, Duration, ModelFormat, ModelSessionManager, SessionBudget, StubBackend,
    TensorSessionOptions, dummy_files, thread,
};
use crate::models::idle;
use std::time::Instant;

#[test]
fn idle_worker_reclaims_unused_sessions_without_another_open() {
    let manager = Arc::new(ModelSessionManager::new(
        vec![Arc::new(StubBackend::default())],
        SessionBudget {
            idle_unload_ms: 40,
            ..SessionBudget::default()
        },
    ));
    let owner = manager.create_owner().unwrap();
    let open = |id| {
        manager
            .open_tensor_session_blocking(
                &manager.begin_open(&owner, id).unwrap(),
                ModelFormat::Onnx,
                &dummy_files(),
                &TensorSessionOptions::default(),
            )
            .unwrap()
    };
    let held = open("held");
    let (_handle, _token, guard) = manager
        .acquire_tensor_session(&held.session_id, &owner, None)
        .unwrap();
    open("unused");
    idle::start(&manager);

    let wait_for_count = |expected| {
        let deadline = Instant::now() + Duration::from_secs(3);
        while manager.list_sessions(&owner).unwrap().len() != expected {
            assert!(Instant::now() < deadline, "idle eviction timed out");
            thread::sleep(Duration::from_millis(10));
        }
    };
    wait_for_count(1);
    assert_eq!(
        manager.list_sessions(&owner).unwrap()[0].session_id,
        held.session_id
    );
    drop(guard);
    wait_for_count(0);
}
