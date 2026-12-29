//! Workspace search and task mutation/query behavior.
//!
//! Whole-workspace reads prefer the disposable content snapshot. Task DTOs are
//! assembled from the parsed hierarchy here so the frontend does not repeat
//! inheritance rules for links and block attributes.

use std::fs;

use crate::app_state::WorkspaceState;
use crate::dto::{
    SearchResultDto, TaskAttributeDto, TaskItemDto, TaskLinkDto, ToggleCheckboxResultDto,
    UpdateTaskPriorityResultDto, UpdateTaskStatusResultDto,
};
use crate::index::page_index::Page;
use crate::page_io::content_hash;
use crate::parser::blocks::{
    checkbox_marker, list_marker_end, parse_blocks_with_task_states, parse_priority_cookie,
    task_status_prefix, BlockAttribute, ParsedBlock,
};
use crate::parser::wiki_links::{parse_wiki_links, WikiLink};
use crate::workspace::paths::workspace_write_path;

pub fn search_pages_in_workspace(
    workspace: &WorkspaceState,
    query: &str,
) -> Result<Vec<SearchResultDto>, String> {
    let normalized_query = query.trim().to_lowercase();

    if normalized_query.is_empty() {
        return Ok(Vec::new());
    }

    let mut results = Vec::new();

    for page in workspace.pages.pages() {
        if page_matches_filename(&page, &normalized_query) {
            results.push(RankedSearchResult {
                rank: SearchRank::Filename,
                result: SearchResultDto {
                    path: page.path.clone(),
                    title: page.title.clone(),
                    line: 1,
                    excerpt: page.path.clone(),
                },
            });
        }

        let content = workspace
            .contents
            .get_or_read(&workspace.root, &page.path)?;

        for (index, line) in content.lines().enumerate() {
            if let Some(rank) = classify_search_line(line, &normalized_query) {
                results.push(RankedSearchResult {
                    rank,
                    result: SearchResultDto {
                        path: page.path.clone(),
                        title: page.title.clone(),
                        line: index + 1,
                        excerpt: line.trim().to_string(),
                    },
                });
            }
        }
    }

    results.sort_by(|left, right| {
        left.rank
            .cmp(&right.rank)
            .then_with(|| left.result.path.cmp(&right.result.path))
            .then_with(|| left.result.line.cmp(&right.result.line))
            .then_with(|| left.result.excerpt.cmp(&right.result.excerpt))
    });

    Ok(results.into_iter().map(|result| result.result).collect())
}

#[derive(Debug, Clone)]
struct RankedSearchResult {
    rank: SearchRank,
    result: SearchResultDto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum SearchRank {
    Filename,
    Heading,
    Text,
    Link,
}

fn page_matches_filename(page: &Page, normalized_query: &str) -> bool {
    let filename = page.path.rsplit('/').next().unwrap_or(&page.path);
    let page_name = filename.strip_suffix(".md").unwrap_or(filename);
    page_name.to_lowercase().contains(normalized_query)
}

fn classify_search_line(line: &str, normalized_query: &str) -> Option<SearchRank> {
    if let Some((_, heading)) = parse_heading(line) {
        if heading.to_lowercase().contains(normalized_query) {
            return Some(SearchRank::Heading);
        }
    }

    let links = parse_wiki_links(line);
    let text_without_links = strip_wiki_links(line, &links).to_lowercase();
    if text_without_links.contains(normalized_query) {
        return Some(SearchRank::Text);
    }

    if links
        .iter()
        .any(|link| wiki_link_matches(link, normalized_query))
    {
        return Some(SearchRank::Link);
    }

    None
}

fn strip_wiki_links(line: &str, links: &[WikiLink]) -> String {
    links.iter().fold(line.to_string(), |text, link| {
        text.replacen(&link.raw, "", 1)
    })
}

fn wiki_link_matches(link: &WikiLink, normalized_query: &str) -> bool {
    link.target.to_lowercase().contains(normalized_query)
        || link
            .alias
            .as_deref()
            .is_some_and(|alias| alias.to_lowercase().contains(normalized_query))
}

pub fn list_tasks_in_workspace(workspace: &WorkspaceState) -> Result<Vec<TaskItemDto>, String> {
    let mut tasks = Vec::new();

    for page in workspace.pages.pages() {
        let content = workspace
            .contents
            .get_or_read(&workspace.root, &page.path)?;
        let blocks = parse_blocks_with_task_states(&content, &workspace.config.task_states);
        let heading_contexts = heading_contexts_by_line(&content);

        collect_task_items(
            &blocks,
            &page,
            workspace,
            &heading_contexts,
            &content_hash(&content),
            &mut tasks,
        );
    }

    Ok(tasks)
}

pub(crate) fn update_task_status_in_workspace(
    workspace: &mut WorkspaceState,
    path: &str,
    line: usize,
    expected_status: &str,
    new_status: &str,
    changed_at: &str,
    expected_source_hash: Option<&str>,
) -> Result<UpdateTaskStatusResultDto, String> {
    validate_status_changed_at(changed_at)?;
    let status_changed_at_source = format!("status-changed-at:: {changed_at}");
    set_task_status_in_workspace(
        workspace,
        path,
        line,
        expected_status,
        new_status,
        StatusChangedAtExpectation::Ignore,
        Some(&status_changed_at_source),
        expected_source_hash,
    )
}

pub(crate) fn restore_task_status_in_workspace(
    workspace: &mut WorkspaceState,
    path: &str,
    line: usize,
    expected_status: &str,
    new_status: &str,
    expected_status_changed_at_source: Option<&str>,
    status_changed_at_source: Option<&str>,
    expected_source_hash: Option<&str>,
) -> Result<UpdateTaskStatusResultDto, String> {
    if let Some(source) = status_changed_at_source {
        validate_status_changed_at_source(source)?;
    }
    set_task_status_in_workspace(
        workspace,
        path,
        line,
        expected_status,
        new_status,
        StatusChangedAtExpectation::Exact(expected_status_changed_at_source),
        status_changed_at_source,
        expected_source_hash,
    )
}

fn set_task_status_in_workspace(
    workspace: &mut WorkspaceState,
    path: &str,
    line: usize,
    expected_status: &str,
    new_status: &str,
    expected_status_changed_at_source: StatusChangedAtExpectation<'_>,
    status_changed_at_source: Option<&str>,
    expected_source_hash: Option<&str>,
) -> Result<UpdateTaskStatusResultDto, String> {
    if line == 0 {
        return Err("Task line must be greater than 0".to_string());
    }

    if !workspace
        .config
        .task_states
        .iter()
        .any(|state| state == new_status)
    {
        return Err(format!("Unknown task status '{new_status}'"));
    }

    let resolved_path = workspace
        .pages
        .resolve_path(path)?
        .ok_or_else(|| "Page is not indexed".to_string())?;
    let page = workspace
        .pages
        .get_by_path(&resolved_path)
        .cloned()
        .ok_or_else(|| "Page is not indexed".to_string())?;
    let absolute_path = workspace_write_path(&workspace.root, &resolved_path)
        .ok_or_else(|| format!("Invalid page path '{resolved_path}'"))?;
    let content = fs::read_to_string(&absolute_path)
        .map_err(|error| format!("Failed to read page '{}': {error}", resolved_path))?;
    verify_source(&content, expected_source_hash)?;
    let line_range = line_content_range(&content, line)
        .ok_or_else(|| format!("Task line {line} does not exist"))?;
    let line_text = &content[line_range.clone()];
    let status_span = task_status_span(line_text, &workspace.config.task_states)
        .ok_or_else(|| format!("Line {line} is not a recognized task"))?;
    let current_status = &line_text[status_span.clone()];

    if current_status != expected_status {
        return Err(format!(
            "Task status changed from '{expected_status}' to '{current_status}'. Refresh tasks."
        ));
    }

    let blocks = parse_blocks_with_task_states(&content, &workspace.config.task_states);
    let task_block = find_block_by_start_line(&blocks, line)
        .filter(|block| block.task_status.as_deref() == Some(current_status))
        .ok_or_else(|| format!("Task block on line {line} could not be parsed"))?;
    let normalized_status = if list_marker_end(line_text).is_some() {
        new_status.to_string()
    } else {
        format!("- {new_status}")
    };
    let mut changes = vec![(
        line_range.start + status_span.start..line_range.start + status_span.end,
        normalized_status,
    )];

    let existing_attribute = task_block
        .attributes
        .iter()
        .find(|attribute| attribute.name.eq_ignore_ascii_case("status-changed-at"));
    let previous_status_changed_at_source = existing_attribute
        .map(|attribute| status_changed_at_source_from_content(&content, attribute.line))
        .transpose()?;

    if let StatusChangedAtExpectation::Exact(expected) = expected_status_changed_at_source {
        if expected != previous_status_changed_at_source.as_deref() {
            return Err("Task status metadata changed. Refresh tasks.".to_string());
        }
    }

    if let Some(attribute) = existing_attribute {
        let attribute_range = line_content_range(&content, attribute.line)
            .ok_or_else(|| format!("Attribute line {} does not exist", attribute.line))?;
        let attribute_line = &content[attribute_range.clone()];
        let content_start = list_marker_end(attribute_line)
            .ok_or_else(|| format!("Attribute line {} is not a list item", attribute.line))?;

        if let Some(source) = status_changed_at_source {
            changes.push((
                attribute_range.start + content_start..attribute_range.end,
                source.to_string(),
            ));
        } else {
            changes.push((
                full_line_removal_range(&content, attribute.line)
                    .ok_or_else(|| format!("Attribute line {} does not exist", attribute.line))?,
                String::new(),
            ));
        }
    } else if let Some(source) = status_changed_at_source {
        let indentation = child_attribute_indentation(&content, line_text, task_block);
        let attribute_line = format!("{indentation}- {source}");
        let insertion_after_line = task_block
            .children
            .first()
            .map(|child| child.line_start.saturating_sub(1))
            .unwrap_or(task_block.line_end);
        let insertion_anchor = line_content_range(&content, insertion_after_line)
            .ok_or_else(|| format!("Task block line {insertion_after_line} does not exist"))?;
        let (insertion_point, insertion) =
            attribute_line_insertion(&content, &insertion_anchor, &attribute_line);
        changes.push((insertion_point..insertion_point, insertion));
    }

    changes.sort_by_key(|change| std::cmp::Reverse(change.0.start));
    let mut updated_content = content.clone();
    for (range, replacement) in changes {
        updated_content.replace_range(range, &replacement);
    }

    let (task, edit) = save_task_change(
        workspace,
        &page,
        &absolute_path,
        &content,
        updated_content,
        line,
    )?;

    Ok(UpdateTaskStatusResultDto {
        edit,
        task,
        previous_status_changed_at_source,
        status_changed_at_source: status_changed_at_source.unwrap_or_default().to_string(),
    })
}

#[derive(Debug, Clone, Copy)]
enum StatusChangedAtExpectation<'a> {
    Ignore,
    Exact(Option<&'a str>),
}

fn find_block_by_start_line(blocks: &[ParsedBlock], line: usize) -> Option<&ParsedBlock> {
    for block in blocks {
        if block.line_start == line {
            return Some(block);
        }
        if let Some(found) = find_block_by_start_line(&block.children, line) {
            return Some(found);
        }
    }
    None
}

fn child_attribute_indentation(content: &str, task_line: &str, task_block: &ParsedBlock) -> String {
    if let Some(child) = task_block.children.first() {
        if let Some(range) = line_content_range(content, child.line_start) {
            let child_line = &content[range];
            return child_line[..leading_indent_end(child_line)].to_string();
        }
    }

    if let Some(marker_end) = list_marker_end(task_line) {
        let indent = leading_indent_end(task_line);
        return format!(
            "{}{}",
            &task_line[..indent],
            " ".repeat(marker_end - indent)
        );
    }

    format!("{}  ", &task_line[..leading_indent_end(task_line)])
}

fn attribute_line_insertion(
    content: &str,
    task_range: &std::ops::Range<usize>,
    attribute_line: &str,
) -> (usize, String) {
    let remaining = &content[task_range.end..];
    if remaining.starts_with("\r\n") {
        return (task_range.end + 2, format!("{attribute_line}\r\n"));
    }
    if remaining.starts_with('\n') {
        return (task_range.end + 1, format!("{attribute_line}\n"));
    }

    let newline = if content.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    (task_range.end, format!("{newline}{attribute_line}"))
}

fn status_changed_at_source_from_content(content: &str, line: usize) -> Result<String, String> {
    let range = line_content_range(content, line)
        .ok_or_else(|| format!("Attribute line {line} does not exist"))?;
    let line_text = &content[range];
    let content_start = list_marker_end(line_text)
        .ok_or_else(|| format!("Attribute line {line} is not a list item"))?;
    Ok(line_text[content_start..].to_string())
}

fn full_line_removal_range(content: &str, line: usize) -> Option<std::ops::Range<usize>> {
    let range = line_content_range(content, line)?;
    let remaining = &content[range.end..];
    if remaining.starts_with("\r\n") {
        return Some(range.start..range.end + 2);
    }
    if remaining.starts_with('\n') {
        return Some(range.start..range.end + 1);
    }

    let mut start = range.start;
    if start > 0 && content.as_bytes()[start - 1] == b'\n' {
        start -= 1;
        if start > 0 && content.as_bytes()[start - 1] == b'\r' {
            start -= 1;
        }
    }
    Some(start..range.end)
}

fn validate_status_changed_at(value: &str) -> Result<(), String> {
    let bytes = value.as_bytes();
    let separators_are_valid = bytes.len() == 20
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && bytes[16] == b':'
        && bytes[19] == b'Z';
    let digits_are_valid = bytes
        .iter()
        .enumerate()
        .all(|(index, byte)| matches!(index, 4 | 7 | 10 | 13 | 16 | 19) || byte.is_ascii_digit());
    if !separators_are_valid || !digits_are_valid {
        return Err("Task status timestamp must use UTC YYYY-MM-DDTHH:MM:SSZ format".to_string());
    }

    let number = |range: std::ops::Range<usize>| {
        value[range]
            .parse::<u32>()
            .map_err(|_| "Task status timestamp contains an invalid number".to_string())
    };
    let month = number(5..7)?;
    let day = number(8..10)?;
    let hour = number(11..13)?;
    let minute = number(14..16)?;
    let second = number(17..19)?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return Err("Task status timestamp is outside the supported UTC range".to_string());
    }

    Ok(())
}

fn validate_status_changed_at_source(source: &str) -> Result<(), String> {
    if source.contains(['\r', '\n']) {
        return Err("Task status attribute must fit on one line".to_string());
    }
    let Some((name, _)) = source.split_once("::") else {
        return Err("Task status attribute must use status-changed-at:: value".to_string());
    };
    if !name.eq_ignore_ascii_case("status-changed-at") {
        return Err("Task status attribute must use status-changed-at:: value".to_string());
    }
    Ok(())
}

pub(crate) fn update_task_priority_in_workspace(
    workspace: &mut WorkspaceState,
    path: &str,
    line: usize,
    priority: Option<String>,
    expected_source_hash: Option<&str>,
) -> Result<UpdateTaskPriorityResultDto, String> {
    if line == 0 {
        return Err("Task line must be greater than 0".to_string());
    }

    if let Some(priority) = &priority {
        validate_task_priority(priority)?;
    }

    let resolved_path = workspace
        .pages
        .resolve_path(path)?
        .ok_or_else(|| "Page is not indexed".to_string())?;
    let page = workspace
        .pages
        .get_by_path(&resolved_path)
        .cloned()
        .ok_or_else(|| "Page is not indexed".to_string())?;
    let absolute_path = workspace_write_path(&workspace.root, &resolved_path)
        .ok_or_else(|| format!("Invalid page path '{resolved_path}'"))?;
    let content = fs::read_to_string(&absolute_path)
        .map_err(|error| format!("Failed to read page '{}': {error}", resolved_path))?;
    verify_source(&content, expected_source_hash)?;
    let line_range = line_content_range(&content, line)
        .ok_or_else(|| format!("Task line {line} does not exist"))?;
    let line_text = &content[line_range.clone()];
    let status_span = task_status_span(line_text, &workspace.config.task_states)
        .ok_or_else(|| format!("Line {line} is not a recognized task"))?;
    let blocks = parse_blocks_with_task_states(&content, &workspace.config.task_states);
    if !find_block_by_start_line(&blocks, line).is_some_and(|block| block.task_status.is_some()) {
        return Err(format!("Line {line} is not a recognized task"));
    }
    let priority_span = task_priority_span(line_text, status_span.end);

    let mut updated_content = content.clone();
    match (priority, priority_span.as_ref()) {
        (Some(priority), Some(span)) => {
            updated_content.replace_range(
                line_range.start + span.cookie.start..line_range.start + span.cookie.end,
                &format!("[#{priority}]"),
            );
        }
        (Some(priority), None) => {
            updated_content.insert_str(
                line_range.start + status_span.end,
                &format!(" [#{priority}]"),
            );
        }
        (None, Some(span)) => {
            updated_content.replace_range(
                line_range.start + span.removal.start..line_range.start + span.removal.end,
                "",
            );
        }
        (None, None) => {}
    }

    let (task, edit) = save_task_change(
        workspace,
        &page,
        &absolute_path,
        &content,
        updated_content,
        line,
    )?;

    Ok(UpdateTaskPriorityResultDto { task, edit })
}

pub(crate) fn toggle_checkbox_in_workspace(
    workspace: &mut WorkspaceState,
    path: &str,
    line: usize,
    expected_source_hash: Option<&str>,
) -> Result<ToggleCheckboxResultDto, String> {
    if line == 0 {
        return Err("Checkbox line must be greater than 0".to_string());
    }

    let resolved_path = workspace
        .pages
        .resolve_path(path)?
        .ok_or_else(|| "Page is not indexed".to_string())?;
    let absolute_path = workspace_write_path(&workspace.root, &resolved_path)
        .ok_or_else(|| format!("Invalid page path '{resolved_path}'"))?;
    let content = fs::read_to_string(&absolute_path)
        .map_err(|error| format!("Failed to read page '{}': {error}", resolved_path))?;
    verify_source(&content, expected_source_hash)?;
    let line_range = line_content_range(&content, line)
        .ok_or_else(|| format!("Checkbox line {line} does not exist"))?;
    let line_text = &content[line_range.clone()];
    let blocks = parse_blocks_with_task_states(&content, &workspace.config.task_states);
    if !find_block_by_start_line(&blocks, line).is_some_and(|block| !block.is_protected) {
        return Err(format!("Line {line} is not an editable checkbox item"));
    }
    let marker_span = checkbox_marker_span(line_text)
        .ok_or_else(|| format!("Line {line} is not a recognized checkbox item"))?;
    let current_marker = &line_text[marker_span.clone()];
    let checked = !current_marker.eq_ignore_ascii_case("[x]");
    let next_marker = if checked { "[x]" } else { "[ ]" };

    let mut updated_content = content.clone();
    updated_content.replace_range(
        line_range.start + marker_span.start..line_range.start + marker_span.end,
        next_marker,
    );

    crate::atomic_write::replace_text(&absolute_path, &content, &updated_content)
        .map_err(|error| format!("Failed to write page '{}': {error}", resolved_path))?;
    let edit = source_edit(&content, &updated_content);
    let source_hash = edit.after_hash.clone();
    workspace.index_page_content(resolved_path.clone(), updated_content);

    Ok(ToggleCheckboxResultDto {
        edit,
        source_hash,
        path: resolved_path,
        line,
        checked,
    })
}

fn verify_source(content: &str, expected: Option<&str>) -> Result<(), String> {
    if expected.is_some_and(|hash| content_hash(content) != hash) {
        return Err("The source changed. Refresh the view and select the item again.".into());
    }
    Ok(())
}

// The editor uses UTF-16 offsets. Keep the changed span on Unicode scalar
// boundaries, including any intervening Markdown between status and metadata.
fn source_edit(before: &str, after: &str) -> crate::dto::SourceEdit {
    let prefix = before
        .chars()
        .zip(after.chars())
        .take_while(|(a, b)| a == b)
        .map(|(ch, _)| ch.len_utf8())
        .sum::<usize>();
    let left = &before[prefix..];
    let right = &after[prefix..];
    let suffix = left
        .chars()
        .rev()
        .zip(right.chars().rev())
        .take_while(|(a, b)| a == b)
        .map(|(ch, _)| ch.len_utf8())
        .sum::<usize>();
    crate::dto::SourceEdit {
        from: before[..prefix].encode_utf16().count(),
        before: left[..left.len() - suffix].into(),
        after: right[..right.len() - suffix].into(),
        before_hash: content_hash(before),
        after_hash: content_hash(after),
    }
}

fn save_task_change(
    workspace: &mut WorkspaceState,
    page: &Page,
    absolute_path: &std::path::Path,
    original: &str,
    updated: String,
    line: usize,
) -> Result<(TaskItemDto, crate::dto::SourceEdit), String> {
    let blocks = parse_blocks_with_task_states(&updated, &workspace.config.task_states);
    let heading_contexts = heading_contexts_by_line(&updated);
    let mut tasks = Vec::new();
    collect_task_items(
        &blocks,
        page,
        workspace,
        &heading_contexts,
        &content_hash(&updated),
        &mut tasks,
    );
    let task = tasks
        .into_iter()
        .find(|task| task.line == line)
        .ok_or_else(|| "Updated task could not be read back".to_string())?;
    crate::atomic_write::replace_text(absolute_path, original, &updated)
        .map_err(|error| format!("Failed to write page '{}': {error}", page.path))?;
    let edit = source_edit(original, &updated);
    workspace.index_page_content(page.path.clone(), updated);
    Ok((task, edit))
}

fn collect_task_items(
    blocks: &[ParsedBlock],
    page: &Page,
    workspace: &WorkspaceState,
    heading_contexts: &[Vec<String>],
    source_hash: &str,
    tasks: &mut Vec<TaskItemDto>,
) {
    TaskCollector {
        page,
        workspace,
        heading_contexts,
        source_hash,
        tasks,
    }
    .collect(blocks, &[], &[], &[]);
}

struct TaskCollector<'a> {
    page: &'a Page,
    workspace: &'a WorkspaceState,
    heading_contexts: &'a [Vec<String>],
    source_hash: &'a str,
    tasks: &'a mut Vec<TaskItemDto>,
}

impl TaskCollector<'_> {
    fn collect(
        &mut self,
        blocks: &[ParsedBlock],
        parent_links: &[WikiLink],
        parent_attributes: &[BlockAttribute],
        parent_blocks: &[String],
    ) {
        for block in blocks {
            let effective_attributes =
                merge_effective_attributes(parent_attributes, &block.attributes);

            if let Some(status) = &block.task_status {
                let direct_attribute_count = block.attributes.len();
                self.tasks.push(TaskItemDto {
                    source_hash: self.source_hash.to_string(),
                    path: self.page.path.clone(),
                    title: self.page.title.clone(),
                    line: block.line_start,
                    status: status.clone(),
                    priority: block.task_priority.clone(),
                    source_headings: self
                        .heading_contexts
                        .get(block.line_start.saturating_sub(1))
                        .cloned()
                        .unwrap_or_default(),
                    parent_blocks: parent_blocks.to_vec(),
                    linked_pages: task_links(
                        block,
                        parent_links,
                        &effective_attributes[direct_attribute_count..],
                        self.workspace,
                    ),
                    attributes: effective_attributes
                        .iter()
                        .enumerate()
                        .map(|(index, attribute)| TaskAttributeDto {
                            line: attribute.line,
                            name: attribute.name.clone(),
                            value: attribute.value.clone(),
                            inherited: index >= direct_attribute_count,
                        })
                        .collect(),
                    text: block.text.clone(),
                    markdown: block.markdown.clone(),
                });
            }

            let mut child_parent_links = parent_links.to_vec();
            child_parent_links.extend(block.links.iter().cloned());
            let mut child_parent_blocks = parent_blocks.to_vec();
            child_parent_blocks.push(block_context_text(block));

            self.collect(
                &block.children,
                &child_parent_links,
                &effective_attributes,
                &child_parent_blocks,
            );
        }
    }
}

fn merge_effective_attributes(
    parent_attributes: &[BlockAttribute],
    direct_attributes: &[BlockAttribute],
) -> Vec<BlockAttribute> {
    let direct_names = direct_attributes
        .iter()
        .map(|attribute| attribute.name.to_ascii_lowercase())
        .collect::<std::collections::HashSet<_>>();
    let mut attributes = direct_attributes.to_vec();
    attributes.extend(
        parent_attributes
            .iter()
            .filter(|attribute| !direct_names.contains(&attribute.name.to_ascii_lowercase()))
            .cloned(),
    );
    attributes
}

fn block_context_text(block: &ParsedBlock) -> String {
    block.text.trim().to_string()
}

fn heading_contexts_by_line(markdown: &str) -> Vec<Vec<String>> {
    let mut contexts = Vec::new();
    let mut current_headings: Vec<String> = Vec::new();

    for line in markdown.lines() {
        if let Some((level, heading)) = parse_heading(line) {
            current_headings.truncate(level.saturating_sub(1));
            current_headings.push(heading.to_string());
        }

        contexts.push(current_headings.clone());
    }

    contexts
}

fn parse_heading(line: &str) -> Option<(usize, &str)> {
    let trimmed = line.trim_start();
    let level = trimmed.bytes().take_while(|byte| *byte == b'#').count();
    if level == 0 || level > 6 || !matches!(trimmed.as_bytes().get(level), Some(b' ')) {
        return None;
    }

    let heading = trimmed[level + 1..].trim().trim_end_matches('#').trim();
    (!heading.is_empty()).then_some((level, heading))
}

fn task_links(
    block: &ParsedBlock,
    parent_links: &[WikiLink],
    inherited_attributes: &[BlockAttribute],
    workspace: &WorkspaceState,
) -> Vec<TaskLinkDto> {
    let mut subtree_links = Vec::new();
    collect_block_subtree_links(block, &mut subtree_links);

    parent_links
        .iter()
        .cloned()
        .chain(
            inherited_attributes
                .iter()
                .flat_map(|attribute| attribute.links.iter().cloned()),
        )
        .chain(subtree_links)
        .map(|link| match workspace.pages.resolve_path(&link.target) {
            Ok(Some(resolved_path)) => {
                let label = workspace
                    .pages
                    .get_by_path(&resolved_path)
                    .map(|page| page.title.clone())
                    .unwrap_or_else(|| link.label().to_string());

                TaskLinkDto {
                    target: link.target,
                    label,
                    resolved_path: Some(resolved_path),
                    exists: true,
                }
            }
            Ok(None) | Err(_) => TaskLinkDto {
                label: link.label().to_string(),
                target: link.target,
                resolved_path: None,
                exists: false,
            },
        })
        .collect()
}

fn collect_block_subtree_links(block: &ParsedBlock, links: &mut Vec<WikiLink>) {
    links.extend(block.links.iter().cloned());
    for child in &block.children {
        collect_block_subtree_links(child, links);
    }
}

fn line_content_range(content: &str, target_line: usize) -> Option<std::ops::Range<usize>> {
    let mut current_line = 1;
    let mut line_start = 0;

    for (index, character) in content.char_indices() {
        if character != '\n' {
            continue;
        }

        if current_line == target_line {
            let line_end = if index > line_start && content.as_bytes()[index - 1] == b'\r' {
                index - 1
            } else {
                index
            };
            return Some(line_start..line_end);
        }

        current_line += 1;
        line_start = index + 1;
    }

    (current_line == target_line).then_some(line_start..content.len())
}

fn task_status_span(line_text: &str, task_states: &[String]) -> Option<std::ops::Range<usize>> {
    let marker_end = list_marker_end(line_text).unwrap_or_else(|| leading_indent_end(line_text));
    let after_checkbox = checkbox_marker(&line_text[marker_end..])
        .filter(|marker| line_text[marker_end + marker.len()..].starts_with(char::is_whitespace))
        .map(str::len)
        .map(|offset| marker_end + offset)
        .unwrap_or(marker_end);
    let status_start = after_checkbox
        + line_text[after_checkbox..]
            .bytes()
            .take_while(|byte| *byte == b' ' || *byte == b'\t')
            .count();
    task_status_prefix(&line_text[status_start..], task_states)
        .map(|state| status_start..status_start + state.len())
}

struct TaskPrioritySpan {
    cookie: std::ops::Range<usize>,
    removal: std::ops::Range<usize>,
}

fn task_priority_span(line_text: &str, status_end: usize) -> Option<TaskPrioritySpan> {
    let rest = &line_text[status_end..];
    let whitespace_len = rest
        .bytes()
        .take_while(|byte| *byte == b' ' || *byte == b'\t')
        .count();
    let priority_start = status_end + whitespace_len;
    let priority_text = &line_text[priority_start..];
    let priority = parse_priority_cookie(priority_text)?;
    let cookie_end = priority_start + priority.len() + 3;
    let remove_start = if line_text[status_end..priority_start].trim().is_empty() {
        status_end
    } else {
        priority_start
    };
    Some(TaskPrioritySpan {
        cookie: priority_start..cookie_end,
        removal: remove_start..cookie_end,
    })
}

fn validate_task_priority(priority: &str) -> Result<(), String> {
    if priority.is_empty()
        || !priority
            .chars()
            .all(|char| char.is_ascii_alphanumeric() || char == '_' || char == '-')
    {
        return Err("Task priority must use letters, digits, underscores or dashes".to_string());
    }

    Ok(())
}

fn leading_indent_end(line_text: &str) -> usize {
    line_text
        .bytes()
        .take_while(|byte| *byte == b' ' || *byte == b'\t')
        .count()
}

fn checkbox_marker_span(line_text: &str) -> Option<std::ops::Range<usize>> {
    let start = list_marker_end(line_text)?;
    let marker = checkbox_marker(&line_text[start..])?;
    Some(start..start + marker.len())
}
