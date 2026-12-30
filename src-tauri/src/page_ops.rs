//! App-managed page and folder mutations.
//!
//! Operations validate workspace-relative paths, update affected wiki links,
//! and synchronize derived state. Recovery paths rebuild the indexes when a
//! multi-file operation cannot finish cleanly.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::app_error::{AppError, AppResult};
use crate::app_state::WorkspaceState;
use crate::dto::{
    page_summaries, page_summary, CreateFolderResultDto, CreatePageResultDto,
    DeleteFolderResultDto, DeletePageResultDto, LinkUpdateDto, MovePageResultDto,
    RenameFolderResultDto, RenamePageResultDto,
};
use crate::index::page_index::{default_h1_for_path, Page, PageIndex};
use crate::parser::wiki_links::rewrite_wiki_link_targets;
use crate::workspace::paths::{
    case_insensitive_key, folder_path_from_target, markdown_path_from_page_target,
    page_key_from_relative_path, workspace_write_path,
};
use crate::workspace::scanner::scan_workspace_excluding;
use crate::workspace_config::{save_workspace_config, WorkspaceConfig};
use crate::workspace_index::reindex_workspace;

struct LinkRewrite {
    page_path: String,
    absolute_path: PathBuf,
    original: String,
    rewritten: String,
    replacements: usize,
}

pub(crate) fn create_page_in_workspace(
    workspace: &mut WorkspaceState,
    path: String,
) -> AppResult<CreatePageResultDto> {
    let markdown_path =
        markdown_path_from_page_target(&path).ok_or_else(|| invalid_page_path(&path))?;
    let markdown_path = lowercase_markdown_file_name(&markdown_path);
    ensure_valid_journal_page_target(workspace, &markdown_path)?;
    ensure_page_outside_media_folder(workspace, &markdown_path)?;
    let key =
        page_key_from_relative_path(&markdown_path).ok_or_else(|| invalid_page_path(&path))?;

    if !workspace.pages.paths_for_key(&key).is_empty() {
        return Err(AppError::already_exists(
            "A page with this path already exists, ignoring case. Choose another name.",
        ));
    }

    let absolute_path = workspace_write_path(&workspace.root, &markdown_path)
        .ok_or_else(|| invalid_page_path(&path))?;

    if absolute_path.exists() {
        return Err(AppError::already_exists(
            "A page with this path already exists. Choose another name.",
        ));
    }

    if let Some(parent) = absolute_path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            AppError::io(
                "The page folder could not be created. Check its permissions and try again.",
                format!(
                    "Failed to create page directory '{}': {error}",
                    parent.display()
                ),
            )
        })?;
    }

    let content = default_page_content(&markdown_path);
    let mut file = fs::File::create_new(&absolute_path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            return AppError::already_exists("A page with this path already exists.");
        }
        AppError::io("Could not create the page.", error.to_string())
    })?;
    if let Err(error) = file.write_all(content.as_bytes()) {
        drop(file);
        let cleanup = fs::remove_file(&absolute_path);
        return Err(AppError::io(
            "The page could not be created. Check the folder permissions and try again.",
            format!("Failed to create page '{markdown_path}': {error}. Cleanup: {cleanup:?}"),
        ));
    }
    drop(file);

    let page = workspace
        .index_page_content(markdown_path.clone(), content)
        .ok_or_else(|| {
            AppError::internal(
                "The page was created, but Logtext could not add it to the workspace index. Refresh the workspace.",
                format!("Failed to index created page '{markdown_path}'"),
            )
        })?;
    refresh_workspace_folders(workspace)?;

    Ok(CreatePageResultDto {
        page: page_summary(page),
        pages: page_summaries(&workspace.pages),
        folders: workspace.folders.clone(),
        diagnostics: workspace.pages.collision_diagnostics(),
    })
}

pub(crate) fn create_folder_in_workspace(
    workspace: &mut WorkspaceState,
    path: String,
) -> AppResult<CreateFolderResultDto> {
    let folder_path = folder_path_from_target(&path).ok_or_else(|| invalid_folder_path(&path))?;
    ensure_valid_journal_folder_target(workspace, &folder_path)?;
    ensure_folder_outside_media_folder(workspace, &folder_path)?;
    let absolute_path = workspace_write_path(&workspace.root, &folder_path)
        .ok_or_else(|| invalid_folder_path(&path))?;

    if absolute_path.exists() {
        return Err(AppError::already_exists(
            "A folder with this path already exists. Choose another name.",
        ));
    }

    fs::create_dir_all(&absolute_path).map_err(|error| {
        AppError::io(
            "The folder could not be created. Check the parent folder permissions and try again.",
            format!("Failed to create folder '{}': {error}", folder_path),
        )
    })?;
    refresh_workspace_folders(workspace)?;

    Ok(CreateFolderResultDto {
        path: folder_path,
        folders: workspace.folders.clone(),
    })
}

fn default_page_content(path: &str) -> String {
    default_h1_for_path(path)
}

fn lowercase_markdown_file_name(path: &str) -> String {
    let Some((folder, file_name)) = path.rsplit_once('/') else {
        return path.to_lowercase();
    };

    format!("{folder}/{}", file_name.to_lowercase())
}

pub(crate) fn delete_page_in_workspace(
    workspace: &mut WorkspaceState,
    path: String,
) -> AppResult<DeletePageResultDto> {
    let resolved_path = workspace
        .pages
        .resolve_path(&path)
        .map_err(|detail| ambiguous_page_path(&path, detail))?
        .ok_or_else(|| page_not_found(&path))?;
    let absolute_path = workspace_write_path(&workspace.root, &resolved_path)
        .ok_or_else(|| invalid_page_path(&path))?;

    if !absolute_path.is_file() {
        return Err(page_not_found(&resolved_path));
    }

    let config = prepare_config(workspace, &resolved_path, None, false)?;
    fs::remove_file(&absolute_path).map_err(|error| {
        AppError::io(
            "The page could not be deleted. Check its permissions and try again.",
            format!("Failed to delete page '{}': {error}", resolved_path),
        )
    })?;

    workspace.remove_indexed_page(&resolved_path);
    let folder_error = refresh_workspace_folders(workspace).err();
    let warning = combine_warnings(apply_config(workspace, config), folder_error);

    Ok(DeletePageResultDto {
        navigation: (&workspace.config).into(),
        warning,
        deleted_path: resolved_path,
        pages: page_summaries(&workspace.pages),
        folders: workspace.folders.clone(),
        diagnostics: workspace.pages.collision_diagnostics(),
    })
}

pub(crate) fn delete_folder_in_workspace(
    workspace: &mut WorkspaceState,
    path: String,
) -> AppResult<DeleteFolderResultDto> {
    let folder = normalize_folder_path(&path)?;
    ensure_folder_does_not_control_media(workspace, &folder)?;
    let absolute_path =
        workspace_write_path(&workspace.root, &folder).ok_or_else(|| invalid_folder_path(&path))?;

    if !absolute_path.is_dir() {
        return Err(folder_not_found(&folder));
    }

    if absolute_path
        .read_dir()
        .map_err(|error| {
            AppError::io(
                "The folder contents could not be checked. Check its permissions and try again.",
                format!("Failed to inspect folder '{}': {error}", folder),
            )
        })?
        .next()
        .is_some()
    {
        return Err(AppError::folder_not_empty(
            "The folder is not empty. Move or delete its contents first.",
        ));
    }

    let config = prepare_config(workspace, &folder, None, true)?;
    fs::remove_dir(&absolute_path).map_err(|error| {
        AppError::io(
            "The folder could not be deleted. Check its permissions and try again.",
            format!("Failed to delete folder '{}': {error}", folder),
        )
    })?;

    let index_error = reindex_after_file_operation(workspace).err();
    let warning = combine_warnings(apply_config(workspace, config), index_error);

    Ok(DeleteFolderResultDto {
        navigation: (&workspace.config).into(),
        warning,
        deleted_path: folder,
        deleted_page_paths: Vec::new(),
        pages: page_summaries(&workspace.pages),
        folders: workspace.folders.clone(),
        diagnostics: workspace.pages.collision_diagnostics(),
    })
}

pub(crate) fn move_page_in_workspace(
    workspace: &mut WorkspaceState,
    path: String,
    target_folder: String,
) -> AppResult<MovePageResultDto> {
    let resolved_path = workspace
        .pages
        .resolve_path(&path)
        .map_err(|detail| ambiguous_page_path(&path, detail))?
        .ok_or_else(|| page_not_found(&path))?;
    let file_name = resolved_path
        .rsplit('/')
        .next()
        .ok_or_else(|| invalid_page_path(&path))?;
    let target_folder = normalize_move_target(&target_folder)?;
    let target_path = child_path(&target_folder, file_name);

    move_page_to_path(workspace, resolved_path, target_path)
}

fn move_page_to_path(
    workspace: &mut WorkspaceState,
    resolved_path: String,
    target_path: String,
) -> AppResult<MovePageResultDto> {
    if resolved_path == target_path {
        let page = workspace
            .pages
            .get_by_path(&resolved_path)
            .ok_or_else(|| page_not_found(&resolved_path))?
            .clone();
        return Ok(MovePageResultDto {
            navigation: (&workspace.config).into(),
            old_path: resolved_path,
            page: page_summary(page),
            pages: page_summaries(&workspace.pages),
            folders: workspace.folders.clone(),
            diagnostics: workspace.pages.collision_diagnostics(),
            links: LinkUpdateDto::default(),
        });
    }

    ensure_valid_journal_page_target(workspace, &target_path)?;
    ensure_page_outside_media_folder(workspace, &target_path)?;

    ensure_page_target_available(&workspace.pages, &target_path, Some(&resolved_path))?;

    let source_absolute_path = workspace_write_path(&workspace.root, &resolved_path)
        .ok_or_else(|| invalid_page_path(&resolved_path))?;
    let target_absolute_path = workspace_write_path(&workspace.root, &target_path)
        .ok_or_else(|| invalid_page_path(&target_path))?;

    if !source_absolute_path.is_file() {
        return Err(page_not_found(&resolved_path));
    }

    let content = fs::read_to_string(&source_absolute_path).map_err(|error| {
        AppError::io(
            "The page could not be read before moving it. Check its permissions and try again.",
            format!("Failed to read page '{}': {error}", resolved_path),
        )
    })?;
    check_writable(&source_absolute_path, &resolved_path)?;
    let plan = prepare_link_rewrites(
        workspace,
        &HashMap::from([(resolved_path.clone(), target_path.clone())]),
        &resolved_path,
        &target_path,
    )?;
    let config = prepare_config(workspace, &resolved_path, Some(&target_path), false)?;
    if let Some(parent) = target_absolute_path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            AppError::io(
                "The target folder could not be created. Check its permissions and try again.",
                format!(
                    "Failed to create target directory '{}': {error}",
                    parent.display()
                ),
            )
        })?;
    }

    rename_without_overwrite(&source_absolute_path, &target_absolute_path).map_err(|error| {
        AppError::io(
            "The page could not be moved. Check the source and target folder permissions and try again.",
            format!("Failed to move page '{resolved_path}' to '{target_path}': {error}"),
        )
    })?;

    workspace.remove_indexed_page(&resolved_path);
    let page = workspace
        .index_page_content(target_path.clone(), content)
        .ok_or_else(|| {
            AppError::internal(
                "The page was moved, but Logtext could not update the workspace index. Refresh the workspace.",
                format!("Failed to index moved page '{target_path}'"),
            )
        })?;
    let mut links = rewrite_links_to_targets_with_recovery(workspace, plan);
    let folder_error = refresh_workspace_folders(workspace).err();
    links.warning = combine_warnings(links.warning, folder_error);
    links.warning = combine_warnings(links.warning, apply_config(workspace, config));
    let page = workspace
        .pages
        .get_by_path(&target_path)
        .cloned()
        .unwrap_or(page);

    Ok(MovePageResultDto {
        navigation: (&workspace.config).into(),
        old_path: resolved_path,
        page: page_summary(page),
        pages: page_summaries(&workspace.pages),
        folders: workspace.folders.clone(),
        diagnostics: workspace.pages.collision_diagnostics(),
        links,
    })
}

pub(crate) fn move_folder_in_workspace(
    workspace: &mut WorkspaceState,
    path: String,
    target_folder: String,
) -> AppResult<RenameFolderResultDto> {
    let old_folder = normalize_folder_path(&path)?;
    let target_folder = normalize_move_target(&target_folder)?;
    if target_folder == old_folder || target_folder.starts_with(&format!("{old_folder}/")) {
        return Err(AppError::invalid_path(
            "A folder cannot be moved into itself. Choose a different target folder.",
        ));
    }
    let folder_name = old_folder
        .rsplit('/')
        .next()
        .ok_or_else(|| invalid_folder_path(&old_folder))?;
    let new_folder = child_path(&target_folder, folder_name);

    move_folder_to_path(workspace, old_folder, new_folder)
}

pub(crate) fn rename_page_in_workspace(
    workspace: &mut WorkspaceState,
    path: String,
    new_name: String,
) -> AppResult<RenamePageResultDto> {
    let resolved_path = workspace
        .pages
        .resolve_path(&path)
        .map_err(|detail| ambiguous_page_path(&path, detail))?
        .ok_or_else(|| page_not_found(&path))?;
    let target_path = renamed_page_path(&resolved_path, &new_name)?;

    move_page_to_path(workspace, resolved_path, target_path)
}

pub(crate) fn rename_folder_in_workspace(
    workspace: &mut WorkspaceState,
    path: String,
    new_name: String,
) -> AppResult<RenameFolderResultDto> {
    let old_folder = normalize_folder_path(&path)?;
    let new_folder = renamed_folder_path(&old_folder, &new_name)?;

    move_folder_to_path(workspace, old_folder, new_folder)
}

fn move_folder_to_path(
    workspace: &mut WorkspaceState,
    old_folder: String,
    new_folder: String,
) -> AppResult<RenameFolderResultDto> {
    if old_folder == new_folder {
        return Ok(RenameFolderResultDto {
            navigation: (&workspace.config).into(),
            old_path: old_folder,
            new_path: new_folder,
            pages: page_summaries(&workspace.pages),
            folders: workspace.folders.clone(),
            diagnostics: workspace.pages.collision_diagnostics(),
            renamed_page_count: 0,
            links: LinkUpdateDto::default(),
        });
    }

    ensure_folder_does_not_control_media(workspace, &old_folder)?;
    ensure_valid_journal_folder_target(workspace, &new_folder)?;
    ensure_folder_outside_media_folder(workspace, &new_folder)?;

    let old_folder_prefix = format!("{old_folder}/");
    let pages_to_rename: Vec<Page> = workspace
        .pages
        .pages()
        .into_iter()
        .filter(|page| page.path.starts_with(&old_folder_prefix))
        .collect();
    let mut target_rewrites = HashMap::new();
    for page in &pages_to_rename {
        let suffix = page.path.strip_prefix(&old_folder_prefix).ok_or_else(|| {
            AppError::internal(
                "Logtext could not prepare the folder move. Refresh the workspace and try again.",
                format!(
                    "Failed to derive folder-relative page path '{}' from '{old_folder}'",
                    page.path
                ),
            )
        })?;
        let new_page_path = format!("{new_folder}/{suffix}");
        ensure_page_target_available(&workspace.pages, &new_page_path, Some(&page.path))?;
        target_rewrites.insert(page.path.clone(), new_page_path);
    }

    let old_absolute_path = workspace_write_path(&workspace.root, &old_folder)
        .ok_or_else(|| invalid_folder_path(&old_folder))?;
    let new_absolute_path = workspace_write_path(&workspace.root, &new_folder)
        .ok_or_else(|| invalid_folder_path(&new_folder))?;

    if !old_absolute_path.is_dir() {
        return Err(folder_not_found(&old_folder));
    }
    let is_case_only_rename =
        case_insensitive_key(&old_folder) == case_insensitive_key(&new_folder);
    if new_absolute_path.exists() && !is_case_only_rename {
        return Err(AppError::already_exists(
            "A folder already exists at the target path. Choose a different destination.",
        ));
    }
    for page in &pages_to_rename {
        let path = workspace_write_path(&workspace.root, &page.path)
            .ok_or_else(|| invalid_page_path(&page.path))?;
        check_writable(&path, &page.path)?;
    }
    let plan = prepare_link_rewrites(workspace, &target_rewrites, &old_folder, &new_folder)?;
    let config = prepare_config(workspace, &old_folder, Some(&new_folder), true)?;
    if let Some(parent) = new_absolute_path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            AppError::io(
                "The target folder could not be created. Check its permissions and try again.",
                format!(
                    "Failed to create target parent directory '{}': {error}",
                    parent.display()
                ),
            )
        })?;
    }

    rename_without_overwrite(&old_absolute_path, &new_absolute_path).map_err(|error| {
        AppError::io(
            "The folder could not be moved. Check the source and target folder permissions and try again.",
            format!("Failed to move folder '{old_folder}' to '{new_folder}': {error}"),
        )
    })?;

    let mut links = match reindex_after_file_operation(workspace) {
        Ok(()) => rewrite_links_to_targets_with_recovery(workspace, plan),
        Err(error) => LinkUpdateDto {
            warning: Some(error),
            ..Default::default()
        },
    };

    links.warning = combine_warnings(links.warning, apply_config(workspace, config));
    Ok(RenameFolderResultDto {
        navigation: (&workspace.config).into(),
        old_path: old_folder,
        new_path: new_folder,
        pages: page_summaries(&workspace.pages),
        folders: workspace.folders.clone(),
        diagnostics: workspace.pages.collision_diagnostics(),
        renamed_page_count: target_rewrites.len(),
        links,
    })
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn rename_without_overwrite(source: &Path, target: &Path) -> std::io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags, CWD};
    renameat_with(CWD, source, CWD, target, RenameFlags::NOREPLACE).map_err(Into::into)
}

#[cfg(windows)]
fn rename_without_overwrite(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileW;

    let source: Vec<u16> = source.as_os_str().encode_wide().chain([0]).collect();
    let target: Vec<u16> = target.as_os_str().encode_wide().chain([0]).collect();
    // Both buffers are terminated and live for the duration of the call.
    if unsafe { MoveFileW(source.as_ptr(), target.as_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn rename_without_overwrite(_source: &Path, _target: &Path) -> std::io::Result<()> {
    Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
}

fn refresh_workspace_folders(workspace: &mut WorkspaceState) -> AppResult<()> {
    workspace.folders = scan_workspace_excluding(
        &workspace.root,
        Some(&workspace.config.media_folder),
    )
        .map_err(|detail| {
            AppError::io(
                "The file operation completed, but the folder list could not be refreshed. Refresh the workspace.",
                detail,
            )
        })?
        .folders;
    Ok(())
}

fn prepare_config(
    workspace: &WorkspaceState,
    old: &str,
    new: Option<&str>,
    folder: bool,
) -> AppResult<Option<WorkspaceConfig>> {
    let next = workspace
        .config
        .remap_paths(old, new, folder)
        .map_err(AppError::invalid_path)?;
    if next == workspace.config {
        return Ok(None);
    }
    let path = workspace_write_path(&workspace.root, ".config")
        .ok_or_else(|| invalid_page_path(".config"))?;
    if path.exists() {
        check_writable(&path, ".config")?;
    }
    Ok(Some(next))
}

fn apply_config(
    workspace: &mut WorkspaceState,
    config: Option<WorkspaceConfig>,
) -> Option<AppError> {
    let config = config?;
    workspace.config = config;
    save_workspace_config(&workspace.root, &workspace.config).err().map(|error| {
        AppError::io("The file operation completed, but the updated paths could not be saved in .config.", error)
    })
}

fn combine_warnings(first: Option<AppError>, second: Option<AppError>) -> Option<AppError> {
    let (mut first, second) = match (first, second) {
        (Some(first), Some(second)) => (first, second),
        (first, second) => return first.or(second),
    };
    first.message.push('\n');
    first.message.push_str(&second.message);
    if let Some(detail) = second.detail {
        let combined = first.detail.get_or_insert_with(String::new);
        if !combined.is_empty() {
            combined.push('\n');
        }
        combined.push_str(&detail);
    }
    Some(first)
}

fn check_writable(path: &Path, relative_path: &str) -> AppResult<()> {
    crate::atomic_write::writable_file(path).map_err(|error| {
        AppError::io(
            format!("The file operation was blocked. '{relative_path}' cannot be updated. {error}"),
            format!("Cannot update '{relative_path}': {error}"),
        )
    })?;
    Ok(())
}

fn prepare_link_rewrites(
    workspace: &WorkspaceState,
    targets: &HashMap<String, String>,
    old_path: &str,
    new_path: &str,
) -> AppResult<Vec<LinkRewrite>> {
    let mut plan = collect_link_rewrite_plan(workspace, targets)?;
    for rewrite in &mut plan {
        check_writable(&rewrite.absolute_path, &rewrite.page_path)?;
        if let Some(suffix) = rewrite.page_path.strip_prefix(old_path) {
            if suffix.is_empty() || suffix.starts_with('/') {
                rewrite.page_path = format!("{new_path}{suffix}");
                rewrite.absolute_path = workspace_write_path(&workspace.root, &rewrite.page_path)
                    .ok_or_else(|| invalid_page_path(&rewrite.page_path))?;
            }
        }
    }
    Ok(plan)
}

fn rewrite_links_to_targets_with_recovery(
    workspace: &mut WorkspaceState,
    plan: Vec<LinkRewrite>,
) -> LinkUpdateDto {
    let mut result = LinkUpdateDto::default();
    for rewrite in plan {
        if let Err(error) = crate::atomic_write::replace_text(
            &rewrite.absolute_path,
            &rewrite.original,
            &rewrite.rewritten,
        ) {
            let detail = format!("Failed to update links in '{}': {error}", rewrite.page_path);
            result.warning = Some(match reindex_workspace(workspace) {
                Ok(()) => AppError::io(
                    format!("The file operation completed, but links in '{}' could not be updated. Review affected links.", rewrite.page_path),
                    format!("{detail}. Workspace index was rebuilt after the link update failure."),
                ),
                Err(reindex_error) => AppError::internal(
                    "The file operation completed, but wiki links and the workspace index could not be updated. Reopen the workspace before continuing.",
                    format!("{detail}. Failed to rebuild workspace index after the link update failure: {reindex_error}"),
                ),
            });
            break;
        }
        result.updated_link_count += rewrite.replacements;
        result.rewritten_paths.push(rewrite.page_path.clone());
        workspace.index_page_content(rewrite.page_path, rewrite.rewritten);
    }
    result
}

fn collect_link_rewrite_plan(
    workspace: &WorkspaceState,
    target_rewrites: &HashMap<String, String>,
) -> AppResult<Vec<LinkRewrite>> {
    let mut rewrite_plan = Vec::new();

    for page in workspace.pages.pages() {
        let absolute_path = workspace_write_path(&workspace.root, &page.path)
            .ok_or_else(|| invalid_page_path(&page.path))?;
        let content = fs::read_to_string(&absolute_path).map_err(|error| {
            AppError::io(
                "A linked page could not be read. Check its permissions and try again.",
                format!("Failed to read page '{}': {error}", page.path),
            )
        })?;
        let (rewritten, replacements) = rewrite_wiki_link_targets(&content, |target| {
            // Only rewrite links that resolve to the moved page, even on a
            // filesystem where two distinct files share a case-insensitive key.
            let path = workspace.pages.resolve_path(target).ok().flatten()?;
            target_rewrites
                .get(&path)
                .map(|new| page_path_to_link_target(new))
        });

        if replacements == 0 {
            continue;
        }

        rewrite_plan.push(LinkRewrite {
            page_path: page.path,
            absolute_path,
            original: content,
            rewritten,
            replacements,
        });
    }

    Ok(rewrite_plan)
}

fn ensure_page_target_available(
    pages: &PageIndex,
    target_path: &str,
    source_path: Option<&str>,
) -> AppResult<()> {
    let target_key =
        page_key_from_relative_path(target_path).ok_or_else(|| invalid_page_path(target_path))?;
    if pages
        .paths_for_key(&target_key)
        .iter()
        .any(|path| Some(path.as_str()) != source_path)
    {
        return Err(AppError::already_exists(
            "A page with this path already exists, ignoring case. Choose another name or folder.",
        ));
    }

    Ok(())
}

fn ensure_valid_journal_page_target(
    workspace: &WorkspaceState,
    target_path: &str,
) -> AppResult<()> {
    let Some((folder, file_name)) = target_path.rsplit_once('/') else {
        return Ok(());
    };
    if folder.starts_with(&format!("{}/", workspace.config.journal_folder)) {
        return Err(journal_subfolder_error(&workspace.config.journal_folder));
    }
    if folder != workspace.config.journal_folder || is_valid_journal_file_name(file_name) {
        return Ok(());
    }

    Err(AppError::invalid_path(format!(
        "Pages directly inside '{}' must use a valid calendar date in the form YYYY-MM-DD.md.",
        workspace.config.journal_folder
    )))
}

fn ensure_valid_journal_folder_target(
    workspace: &WorkspaceState,
    folder_path: &str,
) -> AppResult<()> {
    if folder_path.starts_with(&format!("{}/", workspace.config.journal_folder)) {
        return Err(journal_subfolder_error(&workspace.config.journal_folder));
    }
    Ok(())
}

fn journal_subfolder_error(journal_folder: &str) -> AppError {
    AppError::invalid_path(format!(
        "The journal folder '{journal_folder}' cannot contain subfolders. Choose another location."
    ))
}

fn ensure_page_outside_media_folder(workspace: &WorkspaceState, page_path: &str) -> AppResult<()> {
    let media_prefix = format!("{}/", workspace.config.media_folder.to_ascii_lowercase());
    if page_path.to_ascii_lowercase().starts_with(&media_prefix) {
        return Err(media_folder_error(&workspace.config.media_folder));
    }
    Ok(())
}

fn ensure_folder_outside_media_folder(
    workspace: &WorkspaceState,
    folder_path: &str,
) -> AppResult<()> {
    let folder = folder_path.to_ascii_lowercase();
    let media = workspace.config.media_folder.to_ascii_lowercase();
    if folder == media || folder.starts_with(&format!("{media}/")) {
        return Err(media_folder_error(&workspace.config.media_folder));
    }
    Ok(())
}

fn ensure_folder_does_not_control_media(
    workspace: &WorkspaceState,
    folder_path: &str,
) -> AppResult<()> {
    let folder = folder_path.to_ascii_lowercase();
    let media = workspace.config.media_folder.to_ascii_lowercase();
    if folder == media || media.starts_with(&format!("{folder}/")) {
        return Err(media_folder_error(&workspace.config.media_folder));
    }
    Ok(())
}

fn media_folder_error(media_folder: &str) -> AppError {
    AppError::invalid_path(format!(
        "The configured media folder '{media_folder}' is managed by Logtext and cannot contain pages or be moved through the file tree."
    ))
}

pub(crate) fn is_valid_journal_file_name(file_name: &str) -> bool {
    let Some(date) = file_name.strip_suffix(".md") else {
        return false;
    };
    let bytes = date.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let Ok(year) = date[0..4].parse::<u32>() else {
        return false;
    };
    let Ok(month) = date[5..7].parse::<u32>() else {
        return false;
    };
    let Ok(day) = date[8..10].parse::<u32>() else {
        return false;
    };
    if year == 0 || !(1..=12).contains(&month) {
        return false;
    }

    let leap_year = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days_in_month = match month {
        2 if leap_year => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    (1..=days_in_month).contains(&day)
}

fn renamed_page_path(current_path: &str, new_name: &str) -> AppResult<String> {
    let new_file_name = normalized_leaf_markdown_file_name(new_name)?;
    let current_folder = current_path.rsplit_once('/').map(|(folder, _)| folder);

    Ok(match current_folder {
        Some(folder) => format!("{folder}/{new_file_name}"),
        None => new_file_name,
    })
}

fn renamed_folder_path(current_path: &str, new_name: &str) -> AppResult<String> {
    let new_folder_name = normalized_folder_name(new_name)?;
    let current_parent = current_path.rsplit_once('/').map(|(parent, _)| parent);

    Ok(match current_parent {
        Some(parent) => format!("{parent}/{new_folder_name}"),
        None => new_folder_name,
    })
}

fn normalize_move_target(path: &str) -> AppResult<String> {
    let path = path.trim().trim_matches('/').replace('\\', "/");
    if path.is_empty() {
        return Ok(path);
    }
    normalize_folder_path(&path)
}

fn child_path(folder: &str, name: &str) -> String {
    if folder.is_empty() {
        name.to_owned()
    } else {
        format!("{folder}/{name}")
    }
}

fn normalize_folder_path(path: &str) -> AppResult<String> {
    let normalized = path.trim().trim_matches('/');
    if normalized.is_empty() {
        return Err(AppError::invalid_path("Enter a folder path."));
    }
    if normalized
        .split('/')
        .any(|segment| normalized_folder_name(segment).is_err())
    {
        return Err(invalid_folder_path(path));
    }

    Ok(normalized.to_string())
}

fn normalized_leaf_markdown_file_name(value: &str) -> AppResult<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('\\') {
        return Err(AppError::invalid_path(
            "Enter a file name without a folder path.",
        ));
    }

    markdown_path_from_page_target(trimmed)
        .filter(|path| !path.contains('/'))
        .ok_or_else(|| AppError::invalid_path("Enter a valid page name."))
}

fn normalized_folder_name(value: &str) -> AppResult<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
    {
        return Err(AppError::invalid_path(
            "Enter a folder name without path separators or dot segments.",
        ));
    }

    Ok(trimmed.to_string())
}

fn reindex_after_file_operation(workspace: &mut WorkspaceState) -> AppResult<()> {
    reindex_workspace(workspace).map_err(|detail| {
        AppError::internal(
            "The file operation completed, but the workspace index could not be refreshed. Reopen the workspace before continuing.",
            detail,
        )
    })
}

fn invalid_page_path(path: &str) -> AppError {
    AppError::invalid_path(format!(
        "'{path}' is not a valid page path inside the workspace. Choose another path."
    ))
}

fn invalid_folder_path(path: &str) -> AppError {
    AppError::invalid_path(format!(
        "'{path}' is not a valid folder path inside the workspace. Choose another path."
    ))
}

fn page_not_found(path: &str) -> AppError {
    AppError::not_found(format!(
        "The page '{path}' no longer exists. Refresh the file list and try again."
    ))
}

fn folder_not_found(path: &str) -> AppError {
    AppError::not_found(format!(
        "The folder '{path}' no longer exists. Refresh the file list and try again."
    ))
}

fn ambiguous_page_path(path: &str, detail: String) -> AppError {
    AppError::conflict(
        format!(
            "More than one page matches '{path}' when letter case is ignored. Rename one of the pages and try again."
        ),
        detail,
    )
}

fn page_path_to_link_target(path: &str) -> String {
    path.strip_suffix(".md").unwrap_or(path).to_string()
}

#[cfg(test)]
mod tests {
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;
    use crate::content_snapshot::ContentSnapshot;
    use crate::index::backlink_index::BacklinkIndex;
    use crate::index::page_index::PageIndex;

    static TEMP_COUNTER: AtomicUsize = AtomicUsize::new(0);

    #[test]
    fn reports_both_link_and_configuration_failures_after_a_move() {
        let warning = combine_warnings(
            Some(AppError::io("Links failed", "Source.md")),
            Some(AppError::io("Configuration failed", ".config")),
        )
        .unwrap();
        assert_eq!(warning.message, "Links failed\nConfiguration failed");
        assert_eq!(warning.detail.as_deref(), Some("Source.md\n.config"));
    }

    #[test]
    fn accepts_only_real_calendar_date_names_in_the_journal_folder() {
        assert!(is_valid_journal_file_name("2024-02-29.md"));
        assert!(!is_valid_journal_file_name("2026-02-29.md"));
        assert!(!is_valid_journal_file_name("2026-2-09.md"));
        assert!(!is_valid_journal_file_name("notes.md"));
    }

    #[test]
    fn journal_page_operations_reject_invalid_target_names() {
        let root = temp_workspace();
        fs::write(root.join("notes.md"), "# Notes").unwrap();
        fs::create_dir_all(root.join("journal")).unwrap();
        fs::write(root.join("journal/2026-08-09.md"), "# 2026-08-09").unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: vec!["journal".to_string()],
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        reindex_workspace(&mut workspace).unwrap();

        let create_error = create_page_in_workspace(&mut workspace, "journal/notes".to_string())
            .expect_err("invalid journal page creation should fail");
        let move_error = move_page_in_workspace(
            &mut workspace,
            "notes.md".to_string(),
            "journal".to_string(),
        )
        .expect_err("moving an invalid filename into the journal should fail");
        let rename_error = rename_page_in_workspace(
            &mut workspace,
            "journal/2026-08-09.md".to_string(),
            "notes".to_string(),
        )
        .expect_err("renaming a journal page to an invalid filename should fail");
        let nested_page_error =
            create_page_in_workspace(&mut workspace, "journal/archive/2026-08-08".to_string())
                .expect_err("journal subfolders should not be created for pages");
        let nested_folder_error =
            create_folder_in_workspace(&mut workspace, "journal/archive".to_string())
                .expect_err("journal subfolders should not be created");

        assert_eq!(
            create_error.code,
            crate::app_error::AppErrorCode::InvalidPath
        );
        assert_eq!(move_error.code, crate::app_error::AppErrorCode::InvalidPath);
        assert_eq!(
            rename_error.code,
            crate::app_error::AppErrorCode::InvalidPath
        );
        assert_eq!(
            nested_page_error.code,
            crate::app_error::AppErrorCode::InvalidPath
        );
        assert_eq!(
            nested_folder_error.code,
            crate::app_error::AppErrorCode::InvalidPath
        );
        assert!(!root.join("journal/notes.md").exists());
        assert!(!root.join("journal/archive").exists());
        assert!(root.join("notes.md").is_file());
        assert!(root.join("journal/2026-08-09.md").is_file());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn journal_filename_rule_uses_the_configured_folder() {
        let root = temp_workspace();
        let mut config = WorkspaceConfig::default();
        config.journal_folder = "daily/logs".to_string();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config,
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };

        create_page_in_workspace(&mut workspace, "journal/notes".to_string()).unwrap();
        let error = create_page_in_workspace(&mut workspace, "daily/logs/notes".to_string())
            .expect_err("the configured journal folder should enforce date filenames");
        create_page_in_workspace(&mut workspace, "daily/logs/2026-08-09".to_string()).unwrap();

        assert_eq!(error.code, crate::app_error::AppErrorCode::InvalidPath);
        assert!(root.join("journal/notes.md").is_file());
        assert!(root.join("daily/logs/2026-08-09.md").is_file());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn renaming_journal_parent_keeps_existing_daily_pages_reachable() {
        let dir = tempfile::tempdir().unwrap();
        let mut workspace = WorkspaceState {
            root: dir.path().to_path_buf(),
            config: WorkspaceConfig {
                journal_folder: "daily/logs".into(),
                ..WorkspaceConfig::default()
            },
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        crate::workspace_config::save_workspace_config(&workspace.root, &workspace.config).unwrap();
        create_page_in_workspace(&mut workspace, "daily/logs/2026-08-09".into()).unwrap();
        rename_folder_in_workspace(&mut workspace, "daily".into(), "notes".into()).unwrap();
        let persisted =
            crate::workspace_config::load_or_create_workspace_config(&workspace.root).unwrap();
        let journal_path = format!("{}/2026-08-09.md", persisted.journal_folder);
        assert!(workspace.root.join("notes/logs/2026-08-09.md").is_file());
        assert_eq!(workspace.config.journal_folder, persisted.journal_folder);
        assert_eq!(journal_path, "notes/logs/2026-08-09.md");
        let result =
            move_folder_in_workspace(&mut workspace, "notes/logs".into(), "archive".into())
                .unwrap();
        assert_eq!(result.navigation.journal_folder, "archive/logs");
        assert!(result.links.warning.is_none());
        let persisted =
            crate::workspace_config::load_or_create_workspace_config(&workspace.root).unwrap();
        assert_eq!(persisted.journal_folder, "archive/logs");
        assert!(workspace.root.join("archive/logs/2026-08-09.md").is_file());
        assert!(create_page_in_workspace(&mut workspace, "archive/logs/notes".into()).is_err());
        assert!(create_page_in_workspace(&mut workspace, "archive/logs/2026-08-10".into()).is_ok());
        assert!(!workspace.root.join("daily").exists());
    }

    #[test]
    fn folder_and_page_changes_persist_navigation_paths_and_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let mut workspace = WorkspaceState {
            root: dir.path().to_path_buf(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        let old_page = "work/note.md";
        create_page_in_workspace(&mut workspace, old_page.into()).unwrap();
        create_page_in_workspace(&mut workspace, "archive/other.md".into()).unwrap();
        let config = &mut workspace.config;
        config.folder_colors.insert("work".into(), "red".into());
        config
            .folder_page_sort
            .insert("work".into(), "opened-desc".into());
        config.expanded_folders = Some(vec!["work".into(), "workbench".into()]);
        config.page_favorites = vec![old_page.into()];
        config.recent_pages = vec![old_page.into()];
        config.last_opened_at.insert(old_page.into(), 42);
        config.last_editor_path = Some(old_page.into());
        config.last_right_pane_path = Some(old_page.into());
        config
            .manual_page_order
            .insert("".into(), vec!["work".into(), "archive".into()]);
        config
            .manual_page_order
            .insert("work".into(), vec![old_page.into()]);
        config
            .manual_page_order
            .insert("archive".into(), vec!["archive/other.md".into()]);
        save_workspace_config(&workspace.root, config).unwrap();

        let result =
            move_folder_in_workspace(&mut workspace, "work".into(), "archive".into()).unwrap();
        let paths = result.navigation;
        assert_eq!(paths.folder_colors["archive/work"], "red");
        assert_eq!(paths.folder_page_sort["archive/work"], "opened-desc");
        assert_eq!(
            paths.expanded_folders.unwrap(),
            ["archive/work", "workbench"]
        );
        assert_eq!(paths.manual_page_order[""], ["archive"]);
        assert_eq!(
            paths.manual_page_order["archive"],
            ["archive/other.md", "archive/work"]
        );
        assert_eq!(
            paths.manual_page_order["archive/work"],
            ["archive/work/note.md"]
        );
        assert_eq!(paths.last_opened_at["archive/work/note.md"], 42);
        assert_eq!(
            paths.last_editor_path.as_deref(),
            Some("archive/work/note.md")
        );
        assert_eq!(
            paths.last_right_pane_path.as_deref(),
            Some("archive/work/note.md")
        );
        assert_eq!(paths.page_favorites, ["archive/work/note.md"]);
        assert_eq!(paths.recent_pages, ["archive/work/note.md"]);
        let renamed =
            rename_page_in_workspace(&mut workspace, "archive/work/note.md".into(), "new".into())
                .unwrap();
        assert_eq!(
            renamed.navigation.manual_page_order["archive/work"],
            ["archive/work/new.md"]
        );
        delete_page_in_workspace(&mut workspace, "archive/work/new.md".into()).unwrap();
        delete_folder_in_workspace(&mut workspace, "archive/work".into()).unwrap();
        let persisted =
            crate::workspace_config::load_or_create_workspace_config(&workspace.root).unwrap();
        assert!(persisted.folder_colors.is_empty());
        assert!(!persisted.folder_page_sort.contains_key("archive/work"));
        assert_eq!(persisted.expanded_folders.unwrap(), ["workbench"]);
        assert!(persisted.page_favorites.is_empty());
        assert!(persisted.recent_pages.is_empty());
        assert!(persisted.last_opened_at.is_empty());
        assert!(persisted.last_editor_path.is_none());
        assert!(persisted.last_right_pane_path.is_none());
        assert_eq!(persisted.manual_page_order["archive"], ["archive/other.md"]);
    }

    #[test]
    fn protected_configuration_blocks_a_journal_move_before_changing_paths() {
        let dir = tempfile::tempdir().unwrap();
        let mut workspace = WorkspaceState {
            root: dir.path().to_path_buf(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        create_page_in_workspace(&mut workspace, "journal/2026-08-09".into()).unwrap();
        save_workspace_config(&workspace.root, &workspace.config).unwrap();
        fs::hard_link(
            workspace.root.join(".config"),
            workspace.root.join("copy.txt"),
        )
        .unwrap();
        let error = move_folder_in_workspace(&mut workspace, "journal".into(), "archive".into())
            .unwrap_err();
        assert!(error.message.contains(".config"));
        assert!(error.message.contains("hard link"));
        assert!(workspace.root.join("journal/2026-08-09.md").is_file());
        assert!(!workspace.root.join("archive").exists());
        assert_eq!(workspace.config.journal_folder, "journal");
    }

    #[test]
    fn moving_a_folder_into_the_journal_is_rejected() {
        let root = temp_workspace();
        fs::create_dir_all(root.join("archive")).unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: vec!["archive".to_string()],
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };

        let error =
            move_folder_in_workspace(&mut workspace, "archive".to_string(), "journal".to_string())
                .expect_err("moving a subfolder into the journal should fail");

        assert_eq!(error.code, crate::app_error::AppErrorCode::InvalidPath);
        assert!(root.join("archive").is_dir());
        assert!(!root.join("journal/archive").exists());

        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn link_rewrite_failure_rebuilds_workspace_index() {
        let root = temp_workspace();
        fs::write(root.join("Alpha.md"), "# Alpha").unwrap();
        let source_path = root.join("Source.md");
        fs::write(&source_path, "- Link to [[Alpha]]").unwrap();
        fs::set_permissions(&source_path, fs::Permissions::from_mode(0o444)).unwrap();

        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::from_paths(vec!["Alpha.md".to_string(), "Source.md".to_string()]),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };

        let plan = collect_link_rewrite_plan(
            &workspace,
            &HashMap::from([("Alpha.md".to_string(), "archive/Alpha.md".to_string())]),
        )
        .unwrap();
        let result = rewrite_links_to_targets_with_recovery(&mut workspace, plan);

        fs::set_permissions(&source_path, fs::Permissions::from_mode(0o644)).unwrap();

        assert_eq!(result.updated_link_count, 0);
        assert!(result.rewritten_paths.is_empty());
        let error = result.warning.unwrap();
        assert_eq!(error.code, crate::app_error::AppErrorCode::Io);
        let detail = error.detail.unwrap();
        assert!(detail.contains("Failed to update links in 'Source.md'"));
        assert!(detail.contains("Workspace index was rebuilt"));
        assert_eq!(
            fs::read_to_string(&source_path).unwrap(),
            "- Link to [[Alpha]]"
        );
        assert_eq!(workspace.pages.pages().len(), 2);
        assert_eq!(
            workspace.backlinks.backlinks_for_target_key("alpha").len(),
            1
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn partial_link_rewrite_failure_reindexes_changed_and_unchanged_pages() {
        let root = temp_workspace();
        fs::write(root.join("Alpha.md"), "# Alpha").unwrap();
        let first_source = root.join("A-source.md");
        let second_source = root.join("B-source.md");
        fs::write(&first_source, "- First [[Alpha]]").unwrap();
        fs::write(&second_source, "- Second [[Alpha]]").unwrap();

        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        reindex_workspace(&mut workspace).unwrap();
        fs::set_permissions(&second_source, fs::Permissions::from_mode(0o444)).unwrap();

        let plan = collect_link_rewrite_plan(
            &workspace,
            &HashMap::from([("Alpha.md".to_string(), "archive/Alpha.md".to_string())]),
        )
        .unwrap();
        let result = rewrite_links_to_targets_with_recovery(&mut workspace, plan);

        fs::set_permissions(&second_source, fs::Permissions::from_mode(0o644)).unwrap();

        assert_eq!(result.updated_link_count, 1);
        assert_eq!(result.rewritten_paths, ["A-source.md"]);
        let error = result.warning.unwrap();
        assert_eq!(error.code, crate::app_error::AppErrorCode::Io);
        let detail = error.detail.unwrap();
        assert!(detail.contains("Failed to update links in 'B-source.md'"));
        assert!(detail.contains("Workspace index was rebuilt"));
        assert_eq!(
            fs::read_to_string(&first_source).unwrap(),
            "- First [[archive/Alpha]]"
        );
        assert_eq!(
            fs::read_to_string(&second_source).unwrap(),
            "- Second [[Alpha]]"
        );
        assert_eq!(
            workspace
                .backlinks
                .backlinks_for_target_key("archive/alpha")
                .len(),
            1
        );
        assert_eq!(
            workspace.backlinks.backlinks_for_target_key("alpha").len(),
            1
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn delete_folder_removes_empty_folder_and_reindexes_workspace() {
        let root = temp_workspace();
        fs::create_dir_all(root.join("projects/archive")).unwrap();
        fs::write(root.join("Inbox.md"), "# Inbox").unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: vec!["projects".to_string(), "projects/archive".to_string()],
            pages: PageIndex::from_paths(vec!["Inbox.md".to_string()]),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };

        let result =
            delete_folder_in_workspace(&mut workspace, "projects/archive".to_string()).unwrap();

        assert_eq!(result.deleted_path, "projects/archive");
        assert!(result.deleted_page_paths.is_empty());
        assert!(root.join("projects").exists());
        assert!(!root.join("projects/archive").exists());
        assert_eq!(workspace.pages.pages().len(), 1);
        assert_eq!(workspace.pages.pages()[0].path, "Inbox.md");

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn delete_folder_rejects_non_empty_folder() {
        let root = temp_workspace();
        fs::create_dir_all(root.join("projects/archive")).unwrap();
        fs::write(root.join("projects/Alpha.md"), "# Alpha").unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: vec!["projects".to_string(), "projects/archive".to_string()],
            pages: PageIndex::from_paths(vec!["projects/Alpha.md".to_string()]),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };

        let error = delete_folder_in_workspace(&mut workspace, "projects".to_string())
            .expect_err("non-empty folders should not be deleted");

        assert_eq!(error.code, crate::app_error::AppErrorCode::FolderNotEmpty);
        assert_eq!(
            error.message,
            "The folder is not empty. Move or delete its contents first."
        );
        assert!(root.join("projects").exists());
        assert!(root.join("projects/Alpha.md").exists());
        assert_eq!(workspace.pages.pages().len(), 1);

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn media_folder_is_hidden_from_page_and_folder_operations() {
        let root = temp_workspace();
        fs::create_dir_all(root.join("assets/media")).unwrap();
        fs::create_dir_all(root.join("projects")).unwrap();
        let mut config = WorkspaceConfig::default();
        config.media_folder = "assets/media".to_string();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config,
            folders: vec!["assets".to_string(), "projects".to_string()],
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };

        let page_error =
            create_page_in_workspace(&mut workspace, "assets/media/hidden-page".to_string())
                .expect_err("pages inside the media folder must be rejected");
        let folder_error =
            create_folder_in_workspace(&mut workspace, "assets/media/nested".to_string())
                .expect_err("managed media subfolders must be rejected");
        let rename_error = rename_folder_in_workspace(
            &mut workspace,
            "assets".to_string(),
            "renamed-assets".to_string(),
        )
        .expect_err("renaming an ancestor of the media folder must be rejected");

        assert_eq!(page_error.code, crate::app_error::AppErrorCode::InvalidPath);
        assert_eq!(
            folder_error.code,
            crate::app_error::AppErrorCode::InvalidPath
        );
        assert_eq!(
            rename_error.code,
            crate::app_error::AppErrorCode::InvalidPath
        );
        assert!(root.join("assets/media").is_dir());
        assert!(!root.join("assets/media/hidden-page.md").exists());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn moving_pages_and_folders_preserves_workspace_root_image_targets() {
        let root = temp_workspace();
        fs::create_dir_all(root.join("projects")).unwrap();
        fs::create_dir_all(root.join("media")).unwrap();
        fs::write(root.join("media/chart.png"), b"image").unwrap();
        fs::write(
            root.join("projects/Roadmap.md"),
            "# Roadmap\n\n![Chart](media/chart.png)",
        )
        .unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        reindex_workspace(&mut workspace).unwrap();

        let page_result = move_page_in_workspace(
            &mut workspace,
            "projects/Roadmap.md".to_string(),
            "archive/2026".to_string(),
        )
        .unwrap();
        assert_eq!(page_result.links.updated_link_count, 0);
        assert_eq!(
            fs::read_to_string(root.join("archive/2026/Roadmap.md")).unwrap(),
            "# Roadmap\n\n![Chart](media/chart.png)"
        );

        fs::create_dir_all(root.join("projects")).unwrap();
        fs::write(
            root.join("projects/Notes.md"),
            "# Notes\n\n![Chart](media/chart.png)",
        )
        .unwrap();
        reindex_workspace(&mut workspace).unwrap();
        let folder_result = move_folder_in_workspace(
            &mut workspace,
            "projects".to_string(),
            "archive".to_string(),
        )
        .unwrap();

        assert_eq!(folder_result.links.updated_link_count, 0);
        assert_eq!(
            fs::read_to_string(root.join("archive/projects/Notes.md")).unwrap(),
            "# Notes\n\n![Chart](media/chart.png)"
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rename_with_hardlinked_source_keeps_original_paths_and_links() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("B.md"), "# B").unwrap();
        fs::write(root.join("A.md"), "[[B]]").unwrap();
        fs::write(root.join("Linked.md"), "[[B]]").unwrap();
        fs::hard_link(root.join("Linked.md"), root.join("copy.txt")).unwrap();
        let mut workspace = WorkspaceState {
            root: root.to_path_buf(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        reindex_workspace(&mut workspace).unwrap();
        let error =
            rename_page_in_workspace(&mut workspace, "B.md".into(), "C".into()).unwrap_err();
        assert!(error.message.contains("Linked.md"));
        assert!(error.message.contains("hard link"));
        assert!(error.detail.unwrap().contains("hard link"));
        assert_eq!(fs::read_to_string(root.join("Linked.md")).unwrap(), "[[B]]");
        assert_eq!(
            (
                root.join("B.md").exists(),
                root.join("C.md").exists(),
                fs::read_to_string(root.join("A.md")).unwrap()
            ),
            (true, false, "[[B]]".to_string())
        );
    }

    #[test]
    fn read_only_link_blocks_move_before_creating_destination() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("projects")).unwrap();
        fs::write(root.join("projects/B.md"), "# B").unwrap();
        let source = root.join("Source.md");
        fs::write(&source, "[[projects/B]]").unwrap();
        let mut workspace = WorkspaceState {
            root: root.to_path_buf(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        reindex_workspace(&mut workspace).unwrap();
        let original = fs::metadata(&source).unwrap().permissions();
        let mut readonly = original.clone();
        readonly.set_readonly(true);
        fs::set_permissions(&source, readonly).unwrap();
        let folder = move_folder_in_workspace(&mut workspace, "projects".into(), "archive".into());
        let page = move_page_in_workspace(&mut workspace, "projects/B.md".into(), "archive".into());
        fs::set_permissions(&source, original).unwrap();
        for error in [folder.unwrap_err(), page.unwrap_err()] {
            assert!(error.message.contains("Source.md"));
            assert!(error.message.contains("read-only"));
        }
        assert!(!root.join("archive").exists());
        assert!(root.join("projects/B.md").is_file());
        assert_eq!(fs::read_to_string(&source).unwrap(), "[[projects/B]]");
        assert!(workspace.pages.get_by_path("projects/B.md").is_some());
    }

    #[test]
    fn move_folder_moves_pages_and_updates_links() {
        let root = temp_workspace();
        fs::create_dir_all(root.join("projects")).unwrap();
        fs::write(
            root.join("projects/Alpha.md"),
            "# Alpha\n[[projects/Alpha]]",
        )
        .unwrap();
        fs::write(root.join("Source.md"), "- See [[projects/Alpha]]").unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: vec!["projects".to_string()],
            pages: PageIndex::from_paths(vec![
                "projects/Alpha.md".to_string(),
                "Source.md".to_string(),
            ]),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };

        let result = move_folder_in_workspace(
            &mut workspace,
            "projects".to_string(),
            "archive".to_string(),
        )
        .unwrap();

        assert_eq!(result.old_path, "projects");
        assert_eq!(result.new_path, "archive/projects");
        assert_eq!(
            result.links.rewritten_paths,
            ["Source.md", "archive/projects/Alpha.md"]
        );
        assert!(result.links.warning.is_none());
        assert!(root.join("archive/projects/Alpha.md").is_file());
        assert_eq!(
            fs::read_to_string(root.join("archive/projects/Alpha.md")).unwrap(),
            "# Alpha\n[[archive/projects/Alpha]]"
        );
        assert_eq!(
            fs::read_to_string(root.join("Source.md")).unwrap(),
            "- See [[archive/projects/Alpha]]"
        );
        assert!(workspace
            .pages
            .get_by_path("archive/projects/Alpha.md")
            .is_some());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn move_and_rename_page_rewrite_links_for_non_ascii_paths() {
        let root = temp_workspace();
        fs::create_dir_all(root.join("projekte")).unwrap();
        fs::write(
            root.join("projekte/übersicht.md"),
            "# Übersicht\n[[projekte/übersicht]]",
        )
        .unwrap();
        fs::write(root.join("Quelle.md"), "- Siehe [[PROJEKTE/ÜBERSICHT]]").unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        reindex_workspace(&mut workspace).unwrap();

        move_page_in_workspace(
            &mut workspace,
            "projekte/übersicht.md".to_string(),
            "archiv".to_string(),
        )
        .unwrap();
        rename_page_in_workspace(
            &mut workspace,
            "archiv/übersicht.md".to_string(),
            "rückblick".to_string(),
        )
        .unwrap();

        assert!(root.join("archiv/rückblick.md").is_file());
        assert_eq!(
            fs::read_to_string(root.join("archiv/rückblick.md")).unwrap(),
            "# Übersicht\n[[archiv/rückblick]]"
        );
        assert_eq!(
            fs::read_to_string(root.join("Quelle.md")).unwrap(),
            "- Siehe [[archiv/rückblick]]"
        );
        assert!(workspace.pages.get_by_path("archiv/rückblick.md").is_some());
        assert_eq!(
            workspace
                .backlinks
                .backlinks_for_target_key("archiv/rückblick")
                .len(),
            2
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn link_rewrites_respect_exact_paths_and_leave_ambiguous_targets_alone() {
        let root = temp_workspace();
        fs::write(
            root.join("Source.md"),
            "[[Alpha.md]] [[alpha.md]] [[ALPHA]]",
        )
        .unwrap();
        let workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::from_paths(vec![
                "Alpha.md".into(),
                "alpha.md".into(),
                "Source.md".into(),
            ]),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        fs::write(root.join("Alpha.md"), "# Alpha").unwrap();
        fs::write(root.join("alpha.md"), "# alpha").unwrap();
        let plan = collect_link_rewrite_plan(
            &workspace,
            &HashMap::from([("Alpha.md".into(), "New.md".into())]),
        )
        .unwrap();
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].rewritten, "[[New]] [[alpha.md]] [[ALPHA]]");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn move_validates_the_same_path_that_will_be_written_and_indexed() {
        let root = temp_workspace();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        create_page_in_workspace(&mut workspace, "a.md".into()).unwrap();
        create_folder_in_workspace(&mut workspace, "work".into()).unwrap();
        for folder in ["./media", "./journal", "archive//notes", "archive/./notes"] {
            assert!(move_page_in_workspace(&mut workspace, "a.md".into(), folder.into()).is_err());
            assert!(
                move_folder_in_workspace(&mut workspace, "work".into(), folder.into()).is_err()
            );
        }
        assert!(root.join("a.md").is_file());
        assert!(root.join("work").is_dir());
        assert!(!root.join("media").exists());
        assert!(!root.join("journal").exists());
        assert!(!root.join("archive").exists());
        let moved =
            move_page_in_workspace(&mut workspace, "a.md".into(), "work\\notes".into()).unwrap();
        assert_eq!(moved.page.path, "work/notes/a.md");
        assert!(root.join("work/notes/a.md").is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refuses_targets_created_after_indexing() {
        let root = temp_workspace();
        fs::write(root.join("a.md"), "# A").unwrap();
        fs::write(root.join("source.md"), "[[a]]").unwrap();
        fs::create_dir(root.join("archive")).unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        reindex_workspace(&mut workspace).unwrap();
        fs::write(root.join("b.md"), "# B").unwrap();
        fs::write(root.join("archive/a.md"), "# External").unwrap();
        let rename = rename_page_in_workspace(&mut workspace, "a.md".into(), "b".into());
        let moved = move_page_in_workspace(&mut workspace, "a.md".into(), "archive".into());
        assert!(rename.is_err() && moved.is_err());
        assert_eq!(fs::read_to_string(root.join("a.md")).unwrap(), "# A");
        assert_eq!(fs::read_to_string(root.join("b.md")).unwrap(), "# B");
        assert_eq!(
            fs::read_to_string(root.join("archive/a.md")).unwrap(),
            "# External"
        );
        assert_eq!(fs::read_to_string(root.join("source.md")).unwrap(), "[[a]]");
        assert!(workspace.pages.get_by_path("a.md").is_some());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn refuses_linked_parents_and_dangling_targets_before_creation() {
        let root = temp_workspace();
        let external = temp_workspace();
        std::os::unix::fs::symlink(&external, root.join("linked")).unwrap();
        std::os::unix::fs::symlink(external.join("outside.md"), root.join("dangling.md")).unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        assert!(create_page_in_workspace(&mut workspace, "linked/sub/page".into()).is_err());
        assert!(create_folder_in_workspace(&mut workspace, "linked/sub".into()).is_err());
        assert!(create_page_in_workspace(&mut workspace, "dangling".into()).is_err());
        assert!(fs::read_dir(&external).unwrap().next().is_none());
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(external).unwrap();
    }

    #[test]
    fn failed_page_rename_keeps_files_index_and_config_unchanged() {
        let root = temp_workspace();
        fs::write(root.join("Alpha.md"), "# Alpha").unwrap();
        fs::write(root.join("Existing.md"), "# Existing").unwrap();
        let mut config = WorkspaceConfig::default();
        config.page_favorites = vec!["Alpha.md".to_string()];
        config.last_editor_path = Some("Alpha.md".to_string());
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config,
            folders: Vec::new(),
            pages: PageIndex::default(),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };
        reindex_workspace(&mut workspace).unwrap();
        let pages_before = workspace.pages.pages();
        let config_before = workspace.config.clone();

        let result = rename_page_in_workspace(
            &mut workspace,
            "Alpha.md".to_string(),
            "existing".to_string(),
        );

        let error = result.unwrap_err();
        assert_eq!(error.code, crate::app_error::AppErrorCode::AlreadyExists);
        assert!(root.join("Alpha.md").is_file());
        assert!(root.join("Existing.md").is_file());
        assert_eq!(workspace.pages.pages(), pages_before);
        assert_eq!(workspace.config, config_before);

        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_page_is_not_moved_before_validation() {
        let root = temp_workspace();
        let source = root.join("Alpha.md");
        fs::write(&source, "# Alpha").unwrap();
        fs::set_permissions(&source, fs::Permissions::from_mode(0o000)).unwrap();
        let mut workspace = WorkspaceState {
            root: root.clone(),
            config: WorkspaceConfig::default(),
            folders: Vec::new(),
            pages: PageIndex::from_paths(vec!["Alpha.md".to_string()]),
            backlinks: BacklinkIndex::default(),
            contents: ContentSnapshot::default(),
        };

        let result = move_page_in_workspace(
            &mut workspace,
            "Alpha.md".to_string(),
            "archive".to_string(),
        );

        fs::set_permissions(&source, fs::Permissions::from_mode(0o644)).unwrap();

        let error = result.unwrap_err();
        assert_eq!(error.code, crate::app_error::AppErrorCode::Io);
        assert!(error
            .detail
            .unwrap()
            .contains("Failed to read page 'Alpha.md'"));
        assert!(source.is_file());
        assert!(!root.join("archive/Alpha.md").exists());
        assert!(workspace.pages.get_by_path("Alpha.md").is_some());

        fs::remove_dir_all(root).unwrap();
    }

    fn temp_workspace() -> PathBuf {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let counter = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!("logtext-page-ops-test-{now}-{counter}"));
        fs::create_dir_all(&root).unwrap();
        root
    }
}
