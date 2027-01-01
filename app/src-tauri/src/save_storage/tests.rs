use super::*;
use std::os::unix::fs::symlink;

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        loop {
            let sequence = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "phonesim-save-tests-{}-{sequence}",
                std::process::id()
            ));
            match DirBuilder::new().mode(0o700).create(&path) {
                Ok(()) => return Self(path),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("test directory: {error}"),
            }
        }
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn address(game_id: &str, kind: Kind, slot_id: Option<&str>) -> Address {
    Address {
        game_id: game_id.into(),
        kind,
        slot_id: slot_id.map(str::to_owned),
    }
}

// Filesystem fixtures exercise the native envelope. The TS suite checks full codec validity.
fn json(address: &Address, marker: &str) -> String {
    let mut value = serde_json::json!({
        "save_version": 1, "game_id": address.game_id, "kind": address.kind.name(), "marker": marker,
    });
    if let Some(id) = &address.slot_id {
        value["slot_id"] = serde_json::json!(id);
    }
    value.to_string()
}

#[test]
fn persists_independent_records_on_disk_and_lists_even_damaged_slots() {
    let temp = TestDirectory::new();
    let app_data = temp.0.join("app");
    let store = SaveStorage::new(app_data.clone());
    let current = address("first_game", Kind::Current, None);
    let profile = address("first_game", Kind::Profile, None);
    let first = address("first_game", Kind::Slot, Some("slot-1"));
    let second = address("first_game", Kind::Slot, Some("slot-2"));
    let other = address("other_game", Kind::Current, None);

    assert_eq!(store.read(&current).unwrap(), None);
    assert!(store.list_slots("first_game").unwrap().is_empty());
    assert!(!app_data.exists());

    for address in [&current, &profile, &second, &first, &other] {
        store.write(address, &json(address, "original")).unwrap();
    }
    let slots = app_data.join("saves/v1/first_game/slots");
    fs::write(slots.join(".save-abandoned.tmp"), "temporary").unwrap();
    fs::write(slots.join("unrelated.txt"), "unrelated").unwrap();
    fs::write(slots.join("SLOT.json"), "invalid filename").unwrap();
    fs::write(slots.join("damaged.json"), "{").unwrap();
    fs::write(slots.join("encoding.json"), [0xff]).unwrap();

    let reopened = SaveStorage::new(app_data.clone());
    assert_eq!(
        reopened.list_slots("first_game").unwrap(),
        ["damaged", "encoding", "slot-1", "slot-2"]
    );
    assert!(reopened.list_slots("other_game").unwrap().is_empty());
    assert_eq!(
        reopened
            .read(&address("first_game", Kind::Slot, Some("damaged")))
            .unwrap()
            .as_deref(),
        Some("{")
    );
    assert_eq!(
        reopened
            .read(&address("first_game", Kind::Slot, Some("encoding")))
            .unwrap_err()
            .code,
        "INVALID_JSON"
    );
    assert_eq!(fs::read(slots.join("encoding.json")).unwrap(), [0xff]);

    let replacement = json(&current, "replacement");
    reopened.write(&current, &replacement).unwrap();
    assert_eq!(
        fs::read(app_data.join("saves/v1/first_game/current.json")).unwrap(),
        replacement.as_bytes()
    );
    assert_eq!(
        store.read(&current).unwrap().as_deref(),
        Some(replacement.as_str())
    );
    for address in [&profile, &second, &first, &other] {
        assert_eq!(
            reopened.read(address).unwrap(),
            Some(json(address, "original"))
        );
    }
}

#[test]
fn atomic_replace_keeps_previous_file_on_partial_write_and_returns_whole_records() {
    let temp = TestDirectory::new();
    let directory = open_directory(&temp.0, &temp.0, false).unwrap();
    let target = temp.0.join("current.json");
    fs::write(&target, b"old").unwrap();
    let pinned_old = File::open(&target).unwrap();
    let failed = replace_record(&directory, "current.json", |file| {
        file.write_all(b"partial")?;
        assert_eq!(fs::read(&target)?, b"old");
        Err(io::Error::other("injected partial write"))
    });
    assert!(failed.is_err());
    assert_eq!(fs::read(&target).unwrap(), b"old");
    assert_eq!(fs::read_dir(&temp.0).unwrap().count(), 1);
    replace_record(&directory, "current.json", |file| file.write_all(b"new")).unwrap();
    assert_eq!(fs::read(fd_path(&pinned_old)).unwrap(), b"old");
    assert_eq!(fs::read(&target).unwrap(), b"new");
    assert_eq!(fs::read_dir(&temp.0).unwrap().count(), 1);
}

#[test]
fn rejects_bad_addresses_envelopes_and_filesystem_links() {
    let temp = TestDirectory::new();
    let app_data = temp.0.join("app");
    let store = SaveStorage::new(app_data.clone());
    for id in [
        "",
        ".",
        "..",
        "../outside",
        "/tmp",
        "a/b",
        "a\\b",
        "a\0",
        "a\n",
        "UPPER",
    ] {
        let invalid = address(id, Kind::Current, None);
        assert_eq!(store.read(&invalid).unwrap_err().field, Some("game_id"));
        assert_eq!(store.list_slots(id).unwrap_err().code, "INVALID_FIELD");
        let invalid = address("game", Kind::Slot, Some(id));
        assert_eq!(
            store
                .write(&invalid, &json(&invalid, ""))
                .unwrap_err()
                .field,
            Some("slot_id")
        );
    }
    assert!(
        serde_json::from_str::<Address>(r#"{"gameId":"game","kind":"file","path":"/tmp"}"#)
            .is_err()
    );
    assert!(
        serde_json::from_str::<Address>(r#"{"gameId":"game","kind":"current","path":"/tmp"}"#)
            .is_err()
    );
    let current = address("game", Kind::Current, None);
    let slot = address("game", Kind::Slot, Some("safe"));
    assert_eq!(store.write(&current, "{").unwrap_err().code, "INVALID_JSON");
    assert_eq!(
        store.write(&current, &json(&slot, "")).unwrap_err().code,
        "WRONG_KIND"
    );
    assert_eq!(
        store
            .write(&current, &json(&address("other", Kind::Current, None), ""))
            .unwrap_err()
            .code,
        "WRONG_GAME"
    );
    assert_eq!(
        store
            .write(
                &slot,
                &json(&address("game", Kind::Slot, Some("other")), "")
            )
            .unwrap_err()
            .field,
        Some("slot_id")
    );
    assert!(!app_data.exists());

    let outside = temp.0.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("current.json"), b"outside").unwrap();
    symlink(&outside, &app_data).unwrap();
    assert_eq!(store.read(&current).unwrap_err().code, "IO");
    assert_eq!(
        store.write(&current, &json(&current, "")).unwrap_err().code,
        "IO"
    );
    fs::remove_file(&app_data).unwrap();

    let version = app_data.join("saves/v1");
    fs::create_dir_all(&version).unwrap();
    symlink(&outside, version.join("game")).unwrap();
    assert_eq!(store.read(&current).unwrap_err().code, "IO");
    assert_eq!(
        store.write(&current, &json(&current, "")).unwrap_err().code,
        "IO"
    );
    fs::remove_file(version.join("game")).unwrap();
    store.write(&slot, &json(&slot, "valid")).unwrap();

    let target = version.join("game/current.json");
    let outside_file = outside.join("current.json");
    symlink(&outside_file, &target).unwrap();
    assert_eq!(store.read(&current).unwrap_err().code, "IO");
    assert_eq!(
        store.write(&current, &json(&current, "")).unwrap_err().code,
        "IO"
    );
    assert!(target.symlink_metadata().unwrap().is_symlink());
    fs::remove_file(&target).unwrap();
    fs::hard_link(&outside_file, &target).unwrap();
    assert_eq!(store.read(&current).unwrap_err().code, "IO");
    assert_eq!(
        store.write(&current, &json(&current, "")).unwrap_err().code,
        "IO"
    );
    fs::remove_file(&target).unwrap();
    fs::create_dir(&target).unwrap();
    assert_eq!(store.read(&current).unwrap_err().code, "IO");
    assert_eq!(
        store.write(&current, &json(&current, "")).unwrap_err().code,
        "IO"
    );
    assert_eq!(fs::read(outside_file).unwrap(), b"outside");

    symlink(&outside, version.join("game/slots/linked.json")).unwrap();
    assert_eq!(store.list_slots("game").unwrap(), ["linked", "safe"]);
    assert_eq!(
        store
            .read(&address("game", Kind::Slot, Some("linked")))
            .unwrap_err()
            .code,
        "IO"
    );
    assert_eq!(store.read(&slot).unwrap(), Some(json(&slot, "valid")));
}

#[test]
fn concurrent_replacements_use_distinct_temporary_files() {
    let temp = TestDirectory::new();
    let directory = open_directory(&temp.0, &temp.0, false).unwrap();
    let target = temp.0.join("current.json");
    fs::write(&target, b"old").unwrap();
    let both_writing = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        let writers = [b"first".as_slice(), b"second".as_slice()].map(|bytes| {
            let directory = &directory;
            let both_writing = &both_writing;
            scope.spawn(move || {
                both_writing.wait();
                replace_record(directory, "current.json", |file| file.write_all(bytes))
            })
        });
        for writer in writers {
            writer.join().unwrap().unwrap();
        }
    });
    assert!(matches!(
        fs::read(&target).unwrap().as_slice(),
        b"first" | b"second"
    ));
    assert_eq!(fs::read_dir(&temp.0).unwrap().count(), 1);
}


#[test]
fn reset_replaces_profile_current_and_all_slots_without_touching_other_games() {
    let temp = TestDirectory::new();
    let app_data = temp.0.join("app");
    let store = SaveStorage::new(app_data.clone());
    let profile = address("first_game", Kind::Profile, None);
    let current = address("first_game", Kind::Current, None);
    let slot = address("first_game", Kind::Slot, Some("slot-1"));
    let other = address("other_game", Kind::Slot, Some("slot-1"));
    for addr in [&profile, &current, &slot, &other] {
        store.write(addr, &json(addr, "original")).unwrap();
    }
    fs::write(app_data.join("saves/v1/first_game/slots/damaged.json"), "{").unwrap();
    let reset_profile = json(&profile, "reset");
    let reset_current = json(&current, "reset");
    // Invalid envelope must leave every record intact, including slots.
    assert!(store.reset_progress("first_game", &reset_profile, &json(&other, "bad")).is_err());
    assert_eq!(store.read(&profile).unwrap(), Some(json(&profile, "original")));
    assert_eq!(store.read(&slot).unwrap(), Some(json(&slot, "original")));
    store.reset_progress("first_game", &reset_profile, &reset_current).unwrap();
    let reopened = SaveStorage::new(app_data.clone());
    assert_eq!(reopened.read(&profile).unwrap(), Some(reset_profile));
    assert_eq!(reopened.read(&current).unwrap(), Some(reset_current));
    assert_eq!(reopened.read(&slot).unwrap(), None);
    assert!(reopened.list_slots("first_game").unwrap().is_empty());
    assert_eq!(reopened.read(&other).unwrap(), Some(json(&other, "original")));
    assert_eq!(fs::read_dir(app_data.join("saves/v1")).unwrap().count(), 2);
}

#[test]
fn reset_new_namespace_and_reject_link_or_invalid_game_path() {
    let temp = TestDirectory::new();
    let app_data = temp.0.join("app");
    let store = SaveStorage::new(app_data.clone());
    let profile = address("first_game", Kind::Profile, None);
    let current = address("first_game", Kind::Current, None);
    let profile_json = json(&profile, "reset");
    let current_json = json(&current, "reset");
    store.reset_progress("first_game", &profile_json, &current_json).unwrap();
    assert_eq!(store.read(&current).unwrap(), Some(current_json.clone()));
    let outside = temp.0.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("keep.txt"), "keep").unwrap();
    symlink(&outside, app_data.join("saves/v1/linked")).unwrap();
    let linked_profile = address("linked", Kind::Profile, None);
    let linked_current = address("linked", Kind::Current, None);
    assert!(store.reset_progress("linked", &json(&linked_profile, "bad"), &json(&linked_current, "bad")).is_err());
    assert!(store.reset_progress("../outside", &profile_json, &current_json).is_err());
    assert_eq!(fs::read_to_string(outside.join("keep.txt")).unwrap(), "keep");
}
