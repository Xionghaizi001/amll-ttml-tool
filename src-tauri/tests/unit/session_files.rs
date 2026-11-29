use super::{GrantedFile, fs, valid_picker_extension};
use std::io::Write;

#[test]
fn file_picker_extension_matches_the_web_suffix_grammar() {
    for valid in ["onnx", "c++", "123456789012345"] {
        assert!(valid_picker_extension(valid), "{valid}");
    }
    for invalid in [
        "",
        "*.*",
        ".onnx",
        "tar.gz",
        "a/b",
        "x-y",
        "a;b",
        "1234567890123456",
    ] {
        assert!(!valid_picker_extension(invalid), "{invalid}");
    }
}

#[test]
fn new_file_grant_can_create_once_without_overwriting_a_new_destination() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("weights.bin");
    let mut grant = GrantedFile {
        path: path.clone(),
        create: true,
        writable: true,
    };
    let write = |grant: &mut GrantedFile, content: &[u8]| {
        let mut temp = tempfile::NamedTempFile::new_in(directory.path()).unwrap();
        temp.write_all(content).unwrap();
        grant.replace(temp)
    };

    fs::write(&path, b"another process").unwrap();
    assert!(write(&mut grant, &[0, 255]).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"another process");

    fs::remove_file(&path).unwrap();
    write(&mut grant, &[0, 255]).unwrap();
    assert_eq!(fs::read(&path).unwrap(), [0, 255]);

    write(&mut grant, &[200]).unwrap();
    assert_eq!(fs::read(&path).unwrap(), [200]);
}
