//! Write a complete replacement next to its destination before publishing it.

use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::Path;

use crate::workspace::paths::is_link_like;

#[cfg(unix)]
fn link_count(file: &File) -> io::Result<u64> {
    use std::os::unix::fs::MetadataExt;
    Ok(file.metadata()?.nlink())
}

#[cfg(windows)]
fn link_count(file: &File) -> io::Result<u64> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // The file owns the handle and the API initializes the output on success.
    unsafe {
        if GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(info.assume_init().nNumberOfLinks.into())
    }
}

pub(crate) fn writable_file(path: &Path) -> io::Result<File> {
    let metadata = fs::symlink_metadata(path)?;
    if is_link_like(&metadata) || !metadata.is_file() || metadata.permissions().readonly() {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "File is linked or read-only",
        ));
    }
    let file = OpenOptions::new().read(true).write(true).open(path)?;
    if link_count(&file)? > 1 {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "This file has multiple hard links. Save is blocked to preserve them. Use a separate copy.",
        ));
    }
    Ok(file)
}

pub(crate) fn replace_text(path: &Path, original: &str, content: &str) -> io::Result<()> {
    write_text(path, Some(original), |file| {
        file.write_all(content.as_bytes())
    })
}

pub(crate) fn save_config(path: &Path, content: &str) -> io::Result<()> {
    let original = match fs::read_to_string(path) {
        Ok(text) => Some(text),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    write_text(path, original.as_deref(), |file| {
        file.write_all(content.as_bytes())
    })
}

fn write_text(
    path: &Path,
    original: Option<&str>,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::from(ErrorKind::InvalidInput))?;
    let mut temporary = tempfile::Builder::new()
        .prefix(".logtext-")
        .suffix(".tmp")
        .tempfile_in(parent)?;
    if original.is_some() {
        let permissions = writable_file(path)?.metadata()?.permissions();
        temporary.as_file().set_permissions(permissions)?;
    }
    write(temporary.as_file_mut())?;
    temporary.as_file().sync_all()?;
    if let Some(expected) = original {
        let mut current = writable_file(path)?;
        let mut actual = String::new();
        std::io::Read::read_to_string(&mut current, &mut actual)?;
        if actual != expected {
            return Err(io::Error::new(
                ErrorKind::WouldBlock,
                "File changed on disk. Reload before saving.",
            ));
        }
        drop(current);
        temporary.persist(path).map_err(|error| error.error)?;
    } else {
        temporary
            .persist_noclobber(path)
            .map_err(|error| error.error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_hardlinks_created_during_staging() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("page.md");
        let alias = dir.path().join("alias.md");
        fs::write(&path, "original").unwrap();
        let result = write_text(&path, Some("original"), |file| {
            file.write_all(b"local")?;
            fs::hard_link(&path, &alias)
        });
        assert!(result.unwrap_err().to_string().contains("hard link"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "original");
        assert_eq!(fs::read_to_string(&alias).unwrap(), "original");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn preserves_permissions_and_rejects_read_only_files() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("page.md");
        fs::write(&path, "original").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        replace_text(&path, "original", "updated").unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o640
        );
        fs::set_permissions(&path, fs::Permissions::from_mode(0o440)).unwrap();
        assert!(replace_text(&path, "updated", "blocked").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "updated");
    }

    #[test]
    fn interrupted_write_keeps_original_and_cleans_up() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("page.md");
        fs::write(&path, "original").unwrap();
        let result = write_text(&path, Some("original"), |file| {
            file.write_all(b"partial")?;
            Err(io::Error::other("write failed"))
        });
        assert!(result.is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "original");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn detects_external_changes_during_staging() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("page.md");
        fs::write(&path, "original").unwrap();
        let result = write_text(&path, Some("original"), |file| {
            file.write_all(b"local")?;
            fs::write(&path, "external")
        });
        assert_eq!(result.unwrap_err().kind(), ErrorKind::WouldBlock);
        assert_eq!(fs::read_to_string(&path).unwrap(), "external");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn failed_publish_preserves_an_existing_destination() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".config");
        let result = write_text(&path, None, |file| {
            file.write_all(b"local")?;
            fs::write(&path, "external")
        });
        assert!(result.is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "external");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
