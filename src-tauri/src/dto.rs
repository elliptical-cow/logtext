//! Serializable data-transfer objects exposed to the Svelte frontend.
//!
//! DTOs intentionally keep Rust-internal indexes and filesystem types out of
//! the command contract. Field names are camel-cased to match TypeScript types.

use serde::Serialize;
use std::collections::HashMap;

use crate::app_state::WorkspaceState;
use crate::index::backlink_index::Backlink;
use crate::index::page_index::{Page, PageIndex};
use crate::workspace_config::{BacklinkViewConfig, NavigationLayoutConfig, TaskOverviewConfig};
use crate::Diagnostic;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSummaryDto {
    pub path: String,
    pub title: String,
    pub key: String,
    pub exists: bool,
    pub modified_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NavigationPathsDto {
    pub journal_folder: String,
    pub folder_page_sort: HashMap<String, String>,
    pub manual_page_order: HashMap<String, Vec<String>>,
    pub folder_colors: HashMap<String, String>,
    pub expanded_folders: Option<Vec<String>>,
    pub page_favorites: Vec<String>,
    pub recent_pages: Vec<String>,
    pub last_opened_at: HashMap<String, u64>,
    pub last_editor_path: Option<String>,
    pub last_right_pane_path: Option<String>,
}

impl From<&crate::workspace_config::WorkspaceConfig> for NavigationPathsDto {
    fn from(config: &crate::workspace_config::WorkspaceConfig) -> Self {
        Self {
            journal_folder: config.journal_folder.clone(),
            folder_page_sort: config.folder_page_sort.clone(),
            manual_page_order: config.manual_page_order.clone(),
            folder_colors: config.folder_colors.clone(),
            expanded_folders: config.expanded_folders.clone(),
            page_favorites: config.page_favorites.clone(),
            recent_pages: config.recent_pages.clone(),
            last_opened_at: config.last_opened_at.clone(),
            last_editor_path: config.last_editor_path.clone(),
            last_right_pane_path: config.last_right_pane_path.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStateDto {
    pub root: String,
    #[serde(flatten)]
    pub navigation: NavigationPathsDto,
    pub media_folder: String,
    pub journal_right_pane_continuous_scrolling: bool,
    pub pages: Vec<PageSummaryDto>,
    pub folders: Vec<String>,
    pub diagnostics: Vec<Diagnostic>,
    pub task_states: Vec<String>,
    pub task_state_colors: HashMap<String, String>,
    pub task_done_sound_enabled: bool,
    pub default_page_sort: String,
    pub navigation_layout: NavigationLayoutConfig,
    pub task_overview: TaskOverviewConfig,
    pub backlink_view: BacklinkViewConfig,
    pub slash_command_sort: String,
    pub slash_command_usage: HashMap<String, u64>,
    pub theme_mode: String,
}

pub fn workspace_state(workspace: &WorkspaceState) -> WorkspaceStateDto {
    WorkspaceStateDto {
        navigation: (&workspace.config).into(),
        root: workspace.root.to_string_lossy().to_string(),
        media_folder: workspace.config.media_folder.clone(),
        journal_right_pane_continuous_scrolling: workspace
            .config
            .journal_right_pane_continuous_scrolling,
        pages: page_summaries(&workspace.pages),
        folders: workspace.folders.clone(),
        diagnostics: workspace.pages.collision_diagnostics(),
        task_states: workspace.config.task_states.clone(),
        task_state_colors: workspace.config.task_state_colors.clone(),
        task_done_sound_enabled: workspace.config.task_done_sound_enabled,
        default_page_sort: workspace.config.default_page_sort.clone(),
        navigation_layout: workspace.config.navigation_layout.clone(),
        task_overview: workspace.config.task_overview.clone(),
        backlink_view: workspace.config.backlink_view.clone(),
        slash_command_sort: workspace.config.slash_command_sort.clone(),
        slash_command_usage: workspace.config.slash_command_usage.clone(),
        theme_mode: workspace.config.theme_mode.clone(),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePageResultDto {
    pub page: PageSummaryDto,
    pub pages: Vec<PageSummaryDto>,
    pub folders: Vec<String>,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateFolderResultDto {
    pub path: String,
    pub folders: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletePageResultDto {
    pub navigation: NavigationPathsDto,
    pub warning: Option<crate::app_error::AppError>,
    pub deleted_path: String,
    pub pages: Vec<PageSummaryDto>,
    pub folders: Vec<String>,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteFolderResultDto {
    pub navigation: NavigationPathsDto,
    pub warning: Option<crate::app_error::AppError>,
    pub deleted_path: String,
    pub deleted_page_paths: Vec<String>,
    pub pages: Vec<PageSummaryDto>,
    pub folders: Vec<String>,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkUpdateDto {
    pub updated_link_count: usize,
    pub rewritten_paths: Vec<String>,
    pub warning: Option<crate::app_error::AppError>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MovePageResultDto {
    pub navigation: NavigationPathsDto,
    pub old_path: String,
    pub page: PageSummaryDto,
    pub pages: Vec<PageSummaryDto>,
    pub folders: Vec<String>,
    pub diagnostics: Vec<Diagnostic>,
    #[serde(flatten)]
    pub links: LinkUpdateDto,
}

pub type RenamePageResultDto = MovePageResultDto;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameFolderResultDto {
    pub navigation: NavigationPathsDto,
    pub old_path: String,
    pub new_path: String,
    pub pages: Vec<PageSummaryDto>,
    pub folders: Vec<String>,
    pub diagnostics: Vec<Diagnostic>,
    pub renamed_page_count: usize,
    #[serde(flatten)]
    pub links: LinkUpdateDto,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageContentDto {
    pub path: String,
    pub content: String,
    pub modified_at: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageViewDto {
    pub source_hash: String,
    pub page: PageSummaryDto,
    pub content: String,
    pub backlinks: Vec<BacklinkViewDto>,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklinkViewDto {
    pub source_hash: String,
    pub source_path: String,
    pub source_title: String,
    pub source_headings: Vec<String>,
    pub block_markdown: String,
    pub line_numbers: Vec<usize>,
    pub line_start: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResultDto {
    pub path: String,
    pub title: String,
    pub line: usize,
    pub excerpt: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskItemDto {
    pub source_hash: String,
    pub path: String,
    pub title: String,
    pub line: usize,
    pub status: String,
    pub priority: Option<String>,
    pub source_headings: Vec<String>,
    pub parent_blocks: Vec<String>,
    pub linked_pages: Vec<TaskLinkDto>,
    pub attributes: Vec<TaskAttributeDto>,
    pub text: String,
    pub markdown: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskAttributeDto {
    pub line: usize,
    pub name: String,
    pub value: String,
    pub inherited: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskLinkDto {
    pub target: String,
    pub label: String,
    pub resolved_path: Option<String>,
    pub exists: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceEdit {
    pub from: usize,
    pub before: String,
    pub after: String,
    pub before_hash: String,
    pub after_hash: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskStatusResultDto {
    pub edit: SourceEdit,
    pub task: TaskItemDto,
    pub previous_status_changed_at_source: Option<String>,
    pub status_changed_at_source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskPriorityResultDto {
    pub edit: SourceEdit,
    pub task: TaskItemDto,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToggleCheckboxResultDto {
    pub edit: SourceEdit,
    pub source_hash: String,
    pub path: String,
    pub line: usize,
    pub checked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCleanupCandidateDto {
    pub path: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaTrashFailureDto {
    pub path: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaTrashResultDto {
    pub moved_paths: Vec<String>,
    pub skipped_paths: Vec<String>,
    pub failures: Vec<MediaTrashFailureDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum SavePageResultDto {
    #[serde(rename = "saved")]
    Saved {
        path: String,
        modified_at: String,
        content_hash: String,
    },
    #[serde(rename = "conflict")]
    Conflict {
        path: String,
        current_modified_at: String,
        current_content_hash: String,
        disk_content: String,
    },
}

pub(crate) fn page_summaries(index: &PageIndex) -> Vec<PageSummaryDto> {
    index.pages().into_iter().map(page_summary).collect()
}

pub(crate) fn page_summary(page: Page) -> PageSummaryDto {
    PageSummaryDto {
        path: page.path,
        title: page.title,
        key: page.key,
        exists: true,
        modified_at: page.modified_at,
    }
}

pub(crate) fn backlink_view(backlink: Backlink) -> BacklinkViewDto {
    BacklinkViewDto {
        source_hash: backlink.source_hash,
        source_path: backlink.source_path,
        source_title: backlink.source_title,
        source_headings: backlink.source_headings,
        block_markdown: backlink.block_markdown,
        line_numbers: backlink.line_numbers,
        line_start: backlink.line_start,
    }
}
