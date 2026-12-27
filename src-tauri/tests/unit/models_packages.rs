use super::*;

#[test]
fn no_runtime_is_required_for_startup() {
    let root = tempfile::tempdir().unwrap();
    let store = RuntimeStore::new(Some(root.path().to_owned()));
    for runtime in [Runtime::Ort, Runtime::Llama] {
        assert_eq!(store.status(runtime).status, Status::NotInstalled);
        assert!(store.resolve(runtime).is_err());
    }
}

#[test]
fn reject_unsigned_and_unsafe_runtime_paths() {
    let root = tempfile::tempdir().unwrap();
    let store = RuntimeStore::new(Some(root.path().to_owned()));
    let source = tempfile::tempdir().unwrap();
    fs::write(source.path().join(MANIFEST), "{}").unwrap();
    fs::write(source.path().join(SIGNATURE), "invalid").unwrap();
    assert!(store.install(Runtime::Ort, source.path()).is_err());
    for name in ["../x", "C:lib.dll", "a/b", "a\\b", "file.", "x.gguf"] {
        assert!(!safe_name(name));
    }
    assert!(!valid_version("../1.2.3"));
}

#[test]
#[ignore = "run separately with AMLL_TEST_PACKAGES containing two signed versions per runtime"]
fn signed_runtime_lifecycle() {
    let packages = PathBuf::from(std::env::var_os("AMLL_TEST_PACKAGES").unwrap());
    let root = tempfile::tempdir().unwrap();
    let weights = root.path().join("weights.gguf");
    fs::write(&weights, b"keep").unwrap();
    let mut store = RuntimeStore::new(Some(root.path().join("model-runtimes")));
    store.public_key = fs::read_to_string(packages.join("qa.key.pub")).unwrap();
    for runtime in [Runtime::Llama, Runtime::Ort] {
        let first = packages.join(format!("{}1", runtime.name()));
        let second = packages.join(format!("{}2", runtime.name()));
        store.install(runtime, &first).unwrap();
        let loaded = store.resolve(runtime).unwrap();
        assert!(loaded.providers.contains(&ExecutionProvider::Cpu));
        let dir = store.locked(runtime).unwrap().version("1.0.1");
        assert!(dir.exists());
        let extra = dir.join("undeclared.dll");
        fs::write(&extra, b"extra").unwrap();
        assert_eq!(store.status(runtime).status, Status::InitializationFailed);
        fs::remove_file(extra).unwrap();
        let damaged = tempfile::tempdir().unwrap();
        for file in fs::read_dir(&second).unwrap() {
            let file = file.unwrap();
            fs::copy(file.path(), damaged.path().join(file.file_name())).unwrap();
        }
        let entry = store.manifest(&second, runtime).unwrap().entry;
        fs::write(damaged.path().join(entry), b"corrupt").unwrap();
        assert!(store.install(runtime, damaged.path()).is_err());
        assert_eq!(store.status(runtime).version.as_deref(), Some("1.0.1"));
        store.install(runtime, &second).unwrap();
        let status = store.status(runtime);
        assert_eq!(status.version.as_deref(), Some("1.0.2"));
        assert_eq!(
            status.status,
            if runtime == Runtime::Ort {
                Status::RestartRequired
            } else {
                Status::Available
            }
        );
        store.rollback(runtime).unwrap();
        assert_eq!(store.status(runtime).status, Status::Available);
        store.uninstall(runtime).unwrap();
        assert_eq!(store.status(runtime).status, Status::NotInstalled);
        assert!(dir.exists());
        drop(loaded);
        store.status(runtime);
        assert_eq!(dir.exists(), runtime == Runtime::Ort);
        assert_eq!(fs::read(&weights).unwrap(), b"keep");
    }
}
