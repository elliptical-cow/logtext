//! Page reads and conflict-aware writes.
//!
//! Saves compare the content hash supplied by the editor with current disk
//! content. Modification time is returned as useful metadata, but is not the
//! sole conflict signal because filesystem timestamp precision varies.

use std::fs;
use std::path::PathBuf;
use std::time::SystemTime;

use crate::app_state::WorkspaceState;
use crate::dto::{PageContentDto, SavePageResultDto};
use crate::index::page_index::markdown_with_default_h1;
use crate::workspace::paths::workspace_write_path;
use crate::workspace::scanner::file_modified_at_millis;

pub fn content_hash(content: &str) -> String {
    // This fast fingerprint detects concurrent edits; it is not used as a
    // cryptographic digest or as proof that content is trustworthy.
    let mut hash = 0xcbf29ce484222325_u64;

    for byte in content.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }

    format!("{hash:016x}")
}

pub(crate) fn open_page_in_workspace(
    workspace: &mut WorkspaceState,
    path: String,
    read_only: bool,
) -> Result<PageContentDto, String> {
    let path = workspace.pages.resolve_path(&path)?.unwrap_or(path);
    let absolute_path = workspace_write_path(&workspace.root, &path)
        .ok_or_else(|| "Invalid page path".to_string())?;
    if !absolute_path.is_file() {
        return Err("Page does not exist".to_string());
    }

    let mut content = fs::read_to_string(&absolute_path)
        .map_err(|error| format!("Failed to read page '{path}': {error}"))?;
    if !read_only {
        if let Some(updated) = markdown_with_default_h1(&content, &path) {
            crate::atomic_write::replace_text(&absolute_path, &content, &updated)
                .map_err(|error| format!("Failed to add page heading '{path}': {error}"))?;
            content = updated;
            workspace.index_page_content(path.clone(), content.clone());
        }
    }

    Ok(PageContentDto {
        path,
        content_hash: content_hash(&content),
        content,
        modified_at: modified_at_millis(&absolute_path)?,
    })
}

pub(crate) fn save_page_to_disk(
    relative_path: String,
    absolute_path: PathBuf,
    content: String,
    _expected_modified_at: String,
    expected_content_hash: String,
) -> Result<SavePageResultDto, String> {
    if !absolute_path.is_file() {
        return Err("Page does not exist".to_string());
    }

    let disk_content = fs::read_to_string(&absolute_path)
        .map_err(|error| format!("Failed to read page '{}': {error}", relative_path))?;
    let current_modified_at = modified_at_millis(&absolute_path)?;
    let current_content_hash = content_hash(&disk_content);

    if current_content_hash != expected_content_hash {
        return Ok(SavePageResultDto::Conflict {
            path: relative_path,
            current_modified_at,
            current_content_hash,
            disk_content,
        });
    }

    if let Err(error) = crate::atomic_write::replace_text(&absolute_path, &disk_content, &content) {
        if error.kind() == std::io::ErrorKind::WouldBlock {
            let disk_content = fs::read_to_string(&absolute_path).map_err(|e| e.to_string())?;
            return Ok(SavePageResultDto::Conflict {
                path: relative_path,
                current_modified_at: modified_at_millis(&absolute_path)?,
                current_content_hash: content_hash(&disk_content),
                disk_content,
            });
        }
        return Err(format!("Failed to write page '{relative_path}': {error}"));
    }

    let modified_at = modified_at_millis(&absolute_path)
        .unwrap_or_else(|_| system_time_millis(SystemTime::now()));

    Ok(SavePageResultDto::Saved {
        path: relative_path,
        modified_at,
        content_hash: content_hash(&content),
    })
}

pub fn save_page_in_workspace(
    workspace: &mut WorkspaceState,
    path: &str,
    content: String,
    expected_modified_at: String,
    expected_content_hash: String,
) -> Result<SavePageResultDto, String> {
    let resolved_path = workspace
        .pages
        .resolve_path(path)?
        .ok_or_else(|| "Page is not indexed".to_string())?;
    let absolute_path = workspace_write_path(&workspace.root, &resolved_path)
        .ok_or_else(|| "Invalid page path".to_string())?;

    let result = save_page_to_disk(
        resolved_path.clone(),
        absolute_path,
        content.clone(),
        expected_modified_at,
        expected_content_hash,
    )?;

    if matches!(result, SavePageResultDto::Saved { .. }) {
        workspace.index_page_content(resolved_path, content);
    }

    Ok(result)
}

pub(crate) fn modified_at_millis(path: &PathBuf) -> Result<String, String> {
    file_modified_at_millis(path).map(|modified_at| modified_at.to_string())
}

fn system_time_millis(time: SystemTime) -> String {
    time.duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::UNIX_EPOCH;

    use super::*;
    use crate::content_snapshot::ContentSnapshot;
    use crate::index::backlink_index::BacklinkIndex;
    use crate::index::page_index::PageIndex;
    use crate::workspace_config::WorkspaceConfig;
    use crate::workspace_index::reindex_workspace;

    static TEMP_COUNTER: AtomicUsize = AtomicUsize::new(0);

    #[test]
    fn refuses_hardlinked_pages_without_changing_either_name() {
        let root = temp_workspace();
        let path = root.join("Inbox.md");
        let alias = root.join("Alias.md");
        fs::write(&path, "original").unwrap();
        fs::hard_link(&path, &alias).unwrap();
        let result = save_page_to_disk(
            "Inbox.md".into(),
            path.clone(),
            "changed".into(),
            String::new(),
            content_hash("original"),
        );
        assert!(result.unwrap_err().contains("hard link"));
        assert_eq!(fs::read_to_string(path).unwrap(), "original");
        assert_eq!(fs::read_to_string(alias).unwrap(), "original");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn read_only_reload_preserves_headingless_file_until_normal_open() {
        let root = temp_workspace();
        let path = root.join("Inbox.md");
        fs::write(&path, "external text").unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        let reloaded = open_page_in_workspace(&mut workspace, "Inbox.md".into(), true).unwrap();
        assert_eq!(reloaded.content, "external text");
        assert_eq!(reloaded.content_hash, content_hash("external text"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "external text");

        workspace
            .pages
            .insert_page("Inbox.md".into(), "external text");
        let opened = open_page_in_workspace(&mut workspace, "inbox.md".into(), false).unwrap();
        assert_eq!(opened.path, "Inbox.md");
        assert_eq!(opened.content, "# Inbox\n\nexternal text");
        assert_eq!(fs::read_to_string(path).unwrap(), opened.content);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn workspace_save_updates_page_title_and_backlinks() {
        let root = temp_workspace();
        let page_path = root.join("Inbox.md");
        fs::write(&page_path, "# Old title\n\n- [[Old target]]").unwrap();
        fs::write(root.join("Target.md"), "# Target").unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        reindex_workspace(&mut workspace).unwrap();

        let content = "# New title\n\n- [[Target]]".to_string();
        let result = save_page_in_workspace(
            &mut workspace,
            "Inbox.md",
            content.clone(),
            String::new(),
            content_hash("# Old title\n\n- [[Old target]]"),
        )
        .unwrap();

        assert!(matches!(result, SavePageResultDto::Saved { .. }));
        assert_eq!(fs::read_to_string(&page_path).unwrap(), content);
        assert_eq!(
            workspace.pages.get_by_path("Inbox.md").unwrap().title,
            "New title"
        );
        assert!(workspace
            .backlinks
            .backlinks_for_target_key("old target")
            .is_empty());
        assert_eq!(
            workspace.backlinks.backlinks_for_target_key("target").len(),
            1
        );
        assert_eq!(workspace.contents.get("Inbox.md"), Some(content.as_str()));

        fs::remove_dir_all(root).unwrap();
    }

    fn temp_workspace() -> PathBuf {
        let unique = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "logtext-page-io-test-{}-{nanos}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }
}
