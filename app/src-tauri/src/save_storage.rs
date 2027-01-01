use serde::{Deserialize, Serialize};
use std::ffi::CString;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Current,
    Profile,
    Slot,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Profile => "profile",
            Self::Slot => "slot",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Address {
    game_id: String,
    kind: Kind,
    slot_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct StorageError {
    code: &'static str,
    field: Option<&'static str>,
    message: String,
}

impl StorageError {
    pub(crate) fn io(operation: &str, error: impl std::fmt::Display) -> Self {
        Self {
            code: "IO",
            field: None,
            message: format!("{operation}: {error}"),
        }
    }

    fn invalid(code: &'static str, field: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            field: Some(field),
            message: message.into(),
        }
    }
}

fn valid_id(id: &str, game: bool) -> bool {
    let mut bytes = id.bytes();
    bytes
        .next()
        .is_some_and(|first| first.is_ascii_lowercase() || (!game && first.is_ascii_digit()))
        && id.len() <= if game { 255 } else { 64 }
        && bytes.all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
}

fn check_game(id: &str) -> Result<(), StorageError> {
    if !valid_id(id, true) {
        return Err(StorageError::invalid(
            "INVALID_FIELD",
            "game_id",
            "Недопустимый ID игры.",
        ));
    }
    Ok(())
}

impl Address {
    fn filename(&self) -> Result<String, StorageError> {
        check_game(&self.game_id)?;
        match (&self.kind, self.slot_id.as_deref()) {
            (Kind::Slot, Some(id)) if valid_id(id, false) => Ok(format!("{id}.json")),
            (Kind::Current | Kind::Profile, None) => Ok(format!("{}.json", self.kind.name())),
            _ => Err(StorageError::invalid(
                "INVALID_FIELD",
                "slot_id",
                "Недопустимый ID слота для указанного вида записи.",
            )),
        }
    }

    // The TS repository validates the complete record against the game package.
    // The native boundary independently checks the envelope before touching disk.
    fn check_json(&self, json: &str) -> Result<(), StorageError> {
        let value: serde_json::Value = serde_json::from_str(json)
            .map_err(|error| StorageError::invalid("INVALID_JSON", "$", error.to_string()))?;
        if value["save_version"].as_u64() != Some(1) {
            return Err(StorageError::invalid(
                "UNSUPPORTED_VERSION",
                "save_version",
                "Ожидается версия сохранения 1.",
            ));
        }
        if value["kind"].as_str() != Some(self.kind.name()) {
            return Err(StorageError::invalid(
                "WRONG_KIND",
                "kind",
                "Вид записи не совпадает с адресом.",
            ));
        }
        if value["game_id"].as_str() != Some(self.game_id.as_str()) {
            return Err(StorageError::invalid(
                "WRONG_GAME",
                "game_id",
                "ID игры не совпадает с адресом.",
            ));
        }
        if match &self.slot_id {
            Some(id) => value["slot_id"].as_str() != Some(id),
            None => value.get("slot_id").is_some(),
        } {
            return Err(StorageError::invalid(
                "INVALID_FIELD",
                "slot_id",
                "ID слота не совпадает с адресом.",
            ));
        }
        Ok(())
    }
}

fn fd_path(file: &File) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

// Open each component relative to a pinned directory, and reject links at every level.
fn open_directory(app_data: &Path, path: &Path, create: bool) -> io::Result<File> {
    if !app_data.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Требуется абсолютный каталог данных.",
        ));
    }
    let open = |path: &Path| {
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(path)
    };
    // Android permits direct access to the private directory returned by Tauri,
    // but its parent directories may be symlinks or inaccessible for listing.
    #[cfg(target_os = "android")]
    let (mut directory, path) = (
        open(app_data)?,
        path.strip_prefix(app_data).map_err(io::Error::other)?,
    );
    #[cfg(target_os = "linux")]
    let mut directory = open(Path::new("/"))?;
    for component in path.components() {
        match component {
            Component::RootDir => continue,
            Component::Normal(name) => {
                let child = fd_path(&directory).join(name);
                directory = match open(&child) {
                    Err(error) if create && error.kind() == io::ErrorKind::NotFound => {
                        match DirBuilder::new().mode(0o700).create(&child) {
                            Err(error) if error.kind() != io::ErrorKind::AlreadyExists => {
                                return Err(error);
                            }
                            _ => open(&child)?,
                        }
                    }
                    result => result?,
                };
            }
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Недопустимый компонент каталога данных.",
                ));
            }
        }
    }
    Ok(directory)
}

fn absent<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

// O_PATH inspects a pinned inode without opening devices or blocking on a FIFO.
fn regular_file(path: &Path) -> io::Result<Option<File>> {
    let Some(file) = absent(
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
            .open(path),
    )?
    else {
        return Ok(None);
    };
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.nlink() > 1 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Ожидается обычный файл сохранения без ссылок.",
        ));
    }
    Ok(Some(file))
}

pub(crate) struct SaveStorage {
    app_data: PathBuf,
}

impl SaveStorage {
    pub(crate) fn new(app_data: PathBuf) -> Self {
        Self { app_data }
    }

    fn directory(&self, game_id: &str, slots: bool) -> PathBuf {
        let path = self.app_data.join("saves").join("v1").join(game_id);
        if slots { path.join("slots") } else { path }
    }

    pub(crate) fn read(&self, address: &Address) -> Result<Option<String>, StorageError> {
        let name = address.filename()?;
        let path = self.directory(&address.game_id, matches!(address.kind, Kind::Slot));
        let read = || -> io::Result<Option<Vec<u8>>> {
            let Some(directory) = absent(open_directory(&self.app_data, &path, false))? else {
                return Ok(None);
            };
            let Some(file) = regular_file(&fd_path(&directory).join(name))? else {
                return Ok(None);
            };
            fs::read(fd_path(&file)).map(Some)
        };
        read()
            .map_err(|error| StorageError::io("Чтение сохранения", error))?
            .map(|bytes| {
                String::from_utf8(bytes).map_err(|_| {
                    StorageError::invalid(
                        "INVALID_JSON",
                        "$",
                        "Сохранение должно быть записано в UTF-8.",
                    )
                })
            })
            .transpose()
    }

    pub(crate) fn write(&self, address: &Address, json: &str) -> Result<(), StorageError> {
        let name = address.filename()?;
        address.check_json(json)?;
        let path = self.directory(&address.game_id, matches!(address.kind, Kind::Slot));
        open_directory(&self.app_data, &path, true)
            .and_then(|directory| {
                replace_record(&directory, &name, |file| file.write_all(json.as_bytes()))
            })
            .map_err(|error| StorageError::io("Запись сохранения", error))
    }

    /// Atomically replace one private game namespace. A crash before exchange leaves
    /// the old game unchanged; after it, the new namespace is complete.
    pub(crate) fn reset_progress(
        &self,
        game_id: &str,
        profile_json: &str,
        current_json: &str,
    ) -> Result<(), StorageError> {
        check_game(game_id)?;
        for (kind, json) in [(Kind::Profile, profile_json), (Kind::Current, current_json)] {
            Address {
                game_id: game_id.into(),
                kind,
                slot_id: None,
            }
            .check_json(json)?;
        }
        let reset = || -> io::Result<()> {
            let path = self.app_data.join("saves").join("v1");
            let parent = open_directory(&self.app_data, &path, true)?;
            let target = fd_path(&parent).join(game_id);
            // Reject symlinks/non-directories in the existing game namespace before swapping.
            let previous = absent(
                OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
                    .open(&target),
            )?;
            let (staging_name, staging_path) = loop {
                let seq = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
                let name = format!(".reset-{}-{seq}", std::process::id());
                let staging = fd_path(&parent).join(&name);
                match DirBuilder::new().mode(0o700).create(&staging) {
                    Ok(()) => break (name, staging),
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(error) => return Err(error),
                }
            };
            let prepared = (|| -> io::Result<()> {
                let directory = OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
                    .open(&staging_path)?;
                replace_record(&directory, "profile.json", |file| {
                    file.write_all(profile_json.as_bytes())
                })?;
                replace_record(&directory, "current.json", |file| {
                    file.write_all(current_json.as_bytes())
                })?;
                directory.sync_all()?;
                let flags = if previous.is_some() {
                    libc::RENAME_EXCHANGE as libc::c_uint
                } else {
                    libc::RENAME_NOREPLACE as libc::c_uint
                };
                atomic_directory_rename(&parent, &staging_name, game_id, flags)?;
                Ok(())
            })();
            if let Err(error) = prepared {
                let _ = fs::remove_dir_all(&staging_path);
                return Err(error);
            }
            // Exchange has committed. Do not report a failed transaction after this point,
            // which would let old in-memory callbacks repopulate the newly cleared namespace.
            let _ = parent.sync_all();
            if previous.is_some() {
                if let Err(error) = fs::remove_dir_all(&staging_path) {
                    eprintln!("Не удалось удалить скрытый старый каталог сброса: {error}");
                }
            }
            Ok(())
        };
        reset().map_err(|error| StorageError::io("Полный сброс прогресса", error))
    }

    pub(crate) fn list_slots(&self, game_id: &str) -> Result<Vec<String>, StorageError> {
        check_game(game_id)?;
        let list = || -> io::Result<Vec<String>> {
            let Some(directory) = absent(open_directory(
                &self.app_data,
                &self.directory(game_id, true),
                false,
            ))?
            else {
                return Ok(Vec::new());
            };
            let mut ids = Vec::new();
            for entry in fs::read_dir(fd_path(&directory))? {
                let entry = entry?;
                let name = entry.file_name();
                if let Some(id) = name
                    .to_str()
                    .and_then(|name| name.strip_suffix(".json"))
                    .filter(|id| valid_id(id, false))
                {
                    // Report every candidate. A corrupt file or wrong type is diagnosed by read().
                    ids.push(id.to_owned());
                }
            }
            ids.sort_unstable();
            Ok(ids)
        };
        list().map_err(|error| StorageError::io("Перечисление слотов", error))
    }
}

fn atomic_directory_rename(
    parent: &File,
    source: &str,
    target: &str,
    flags: libc::c_uint,
) -> io::Result<()> {
    let source = CString::new(source)?;
    let target = CString::new(target)?;
    // Both names are single checked components relative to the same pinned parent.
    // Linux and Android expose this syscall; Android flag constants have a signed type.
    // If renameat2 is blocked by the OS or unavailable on the filesystem, fail before clearing any save.
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            parent.as_raw_fd(),
            source.as_ptr(),
            parent.as_raw_fd(),
            target.as_ptr(),
            flags,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn replace_record(
    directory: &File,
    name: &str,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<()> {
    let directory = fd_path(directory);
    let target = directory.join(name);
    regular_file(&target)?;
    let (temp, mut file) = loop {
        let sequence = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let path = directory.join(format!(".save-{}-{sequence}.tmp", std::process::id()));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
        {
            Ok(file) => break (path, file),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    };
    let prepared = write(&mut file).and_then(|()| file.sync_all());
    drop(file);
    let result = prepared.and_then(|()| fs::rename(&temp, target));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(test)]
mod tests;
