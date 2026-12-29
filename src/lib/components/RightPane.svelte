<script lang="ts">
  import ErrorDialog from "./ErrorDialog.svelte";
  import { trapDialogFocus } from "../dialogFocus";
  import JournalFeed from "./JournalFeed.svelte";
  import MarkdownView from "./MarkdownView.svelte";
  import LinkedReferences from "./LinkedReferences.svelte";
  import PaneVisibilityButton from "./PaneVisibilityButton.svelte";
  import { linkOperations, type LinkTargetPane } from "../stores/linkOperations";
  import { mutationOperations } from "../stores/mutationOperations";
  import { rightPaneStore } from "../stores/rightPane";
  import { workspaceStore } from "../stores/workspace";
  import type { BacklinkView } from "../types";
  import { shouldUseContinuousJournalView } from "../journals";

  let lastPagePath: string | null = null;
  let missingLinkPath: string | null = null;
  let mutationError: string | null = null;
  let activeJournalPath: string | null = null;

  $: journalFeedActive = shouldUseContinuousJournalView(
    $rightPaneStore.path,
    $workspaceStore.journalFolder,
    $workspaceStore.journalRightPaneContinuousScrolling,
  );
  $: displayedRightPanePath = journalFeedActive
    ? activeJournalPath ?? $rightPaneStore.path
    : $rightPaneStore.path;
  $: journalSortMode = (
    $workspaceStore.folderPageSort[$workspaceStore.journalFolder] ??
    $workspaceStore.defaultPageSort
  );

  $: if ($rightPaneStore.path !== lastPagePath) {
    lastPagePath = $rightPaneStore.path;
    missingLinkPath = null;
    mutationError = null;
    activeJournalPath = $rightPaneStore.path;
  }

  function openWikiTarget(target: string, targetPane: LinkTargetPane) {
    void linkOperations.open(target, targetPane);
  }

  function openBacklinkInEditor(backlink: BacklinkView) {
    void linkOperations.open(backlink.sourcePath, "editor", { line: backlink.lineStart });
  }

  function openCurrentInEditor() {
    if (displayedRightPanePath) {
      void linkOperations.open(displayedRightPanePath, "editor");
    }
  }

  function openCurrentLineInEditor(path: string, line: number) {
    void linkOperations.open(path, "editor", { line });
  }

  function openBacklinkLineInEditor(backlink: BacklinkView, line: number) {
    void linkOperations.open(backlink.sourcePath, "editor", { line });
  }

  function closeErrorDialog() {
    mutationError = null;
    rightPaneStore.clearError();
  }

  function saveBacklinkOpenTasksOnly(openTasksOnly: boolean) {
    void workspaceStore.saveBacklinkViewConfig({
      ...$workspaceStore.backlinkView,
      openTasksOnly,
    });
  }

  function requestMissingPage(path: string) {
    missingLinkPath = path;
  }

  async function createMissingPage(openTarget: "editor" | "right") {
    if (!missingLinkPath) {
      return;
    }

    await linkOperations.createAndOpen(missingLinkPath, openTarget, {
      afterCreate: async () => {
        missingLinkPath = null;
        await rightPaneStore.refresh();
      },
    });
  }

  async function toggleCheckboxForPath(path: string | null, line: number, previousChecked: boolean, sourceHash: string) {
    const result = await mutationOperations.toggleCheckbox(path, line, previousChecked, sourceHash);
    mutationError = result.error;
    return result.status === "changed";
  }

  async function changeTaskStatusForPath(
    path: string | null,
    line: number,
    currentStatus: string,
    nextStatus: string,
    sourceHash: string,
  ) {
    const result = await mutationOperations.setTaskStatus(
      path,
      line,
      currentStatus,
      nextStatus,
      sourceHash,
    );
    mutationError = result.error;
    return result.status === "changed";
  }

  async function changeTaskPriorityForPath(
    path: string | null,
    line: number,
    currentPriority: string | null,
    nextPriority: string | null,
    sourceHash: string,
  ) {
    const result = await mutationOperations.setTaskPriority(
      path,
      line,
      currentPriority,
      nextPriority,
      sourceHash,
    );
    mutationError = result.error;
    return result.status === "changed";
  }
</script>

<aside class="right-pane" aria-label="Right pane" tabindex="-1" data-focus-entry>
  <div class="pane-header">
    <div class="pane-title-group">
      <div class="pane-nav-actions" aria-label="Right pane navigation">
        <button
          type="button"
          title="Back"
          aria-label="Back"
          disabled={!$rightPaneStore.canGoBack}
          on:click={() => void rightPaneStore.goBack()}
        >
          ‹
        </button>
        <button
          type="button"
          title="Forward"
          aria-label="Forward"
          disabled={!$rightPaneStore.canGoForward}
          on:click={() => void rightPaneStore.goForward()}
        >
          ›
        </button>
      </div>
      <h2>{displayedRightPanePath ?? "Right Pane"}</h2>
    </div>
    <div class="right-pane-header-actions">
      <button
        class="pane-transfer-button"
        type="button"
        title="Open current right pane page in editor"
        disabled={!displayedRightPanePath}
        on:click={openCurrentInEditor}
      >
        Open Editor
      </button>
      {#if $rightPaneStore.loading}
        <span class="status">Loading</span>
      {/if}
      <PaneVisibilityButton pane="right" />
    </div>
  </div>
  <ErrorDialog
    title="Right Pane Error"
    message={mutationError ?? $rightPaneStore.error}
    onClose={closeErrorDialog}
  />

  {#if missingLinkPath}
    <div class="dialog-backdrop" role="presentation">
      <div
        class="rename-dialog missing-link-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="right-missing-link-title"
        tabindex="-1"
        use:trapDialogFocus={{ onClose: () => (missingLinkPath = null) }}
      >
        <header><h2 id="right-missing-link-title">Create missing page?</h2><p>{missingLinkPath}</p></header>
        <div class="dialog-actions">
          <button type="button" on:click={() => (missingLinkPath = null)}>Cancel</button>
          <button type="button" on:click={() => createMissingPage("right")}>Create + open right</button>
          <button type="button" class="primary-action" on:click={() => createMissingPage("editor")}>Create + open editor</button>
        </div>
      </div>
    </div>
  {/if}

  {#if !$rightPaneStore.pageView}
    <div class="preview-empty">Open a page in the right pane to preview it with backlinks.</div>
  {:else if journalFeedActive && $rightPaneStore.path}
    <JournalFeed
      anchorPath={$rightPaneStore.path}
      anchorView={$rightPaneStore.pageView}
      pages={$workspaceStore.pages}
      journalFolder={$workspaceStore.journalFolder}
      sortMode={journalSortMode}
      lastOpenedAt={$workspaceStore.lastOpenedAt}
      taskStates={$workspaceStore.taskStates}
      taskStateColors={$workspaceStore.taskStateColors}
      folderColors={$workspaceStore.folderColors}
      openTasksOnly={$workspaceStore.backlinkView.openTasksOnly}
      highlightedLine={$rightPaneStore.revealLine}
      highlightToken={$rightPaneStore.revealToken}
      onActivePathChange={(path) => (activeJournalPath = path)}
      onWikiLink={openWikiTarget}
      onMissingWikiLink={requestMissingPage}
      onCheckboxToggle={toggleCheckboxForPath}
      onOpenSourceLineInEditor={openCurrentLineInEditor}
      onOpenBacklinkInEditor={openBacklinkInEditor}
      onOpenBacklinkLineInEditor={openBacklinkLineInEditor}
      onTaskStatusChange={changeTaskStatusForPath}
      onTaskPriorityChange={changeTaskPriorityForPath}
      onOpenTasksOnlyChange={saveBacklinkOpenTasksOnly}
      onError={(error) => (mutationError = error)}
    />
  {:else}
    {@const pageView = $rightPaneStore.pageView}
    <div class="right-pane-scroll">
      <article class="preview-content">
        <MarkdownView
          content={$rightPaneStore.pageView.content}
          sourcePath={$rightPaneStore.pageView.page.path}
          pages={$workspaceStore.pages}
          taskStates={$workspaceStore.taskStates}
          taskStateColors={$workspaceStore.taskStateColors}
          folderColors={$workspaceStore.folderColors}
          highlightedLine={$rightPaneStore.revealLine}
          highlightToken={$rightPaneStore.revealToken}
          onWikiLink={(target) => openWikiTarget(target, "right")}
          onMissingWikiLink={requestMissingPage}
          onCheckboxToggle={(line, checked) =>
            void toggleCheckboxForPath(pageView.page.path, line, checked, pageView.sourceHash)}
          onOpenWikiLink={openWikiTarget}
          enableWikiLinkEditorShortcut
          onOpenSourceLineInEditor={(line) =>
            $rightPaneStore.path && openCurrentLineInEditor($rightPaneStore.path, line)}
          sourceLineMenuTargets={["editor"]}
          enableTaskContextMenu
          enableTextCopyContextMenu
          enableMermaid
          onTaskStatusChange={(line, currentStatus, nextStatus) =>
            void changeTaskStatusForPath(pageView.page.path, line, currentStatus, nextStatus, pageView.sourceHash)}
          onTaskPriorityChange={(line, currentPriority, nextPriority) =>
            void changeTaskPriorityForPath(pageView.page.path, line, currentPriority, nextPriority, pageView.sourceHash)}
        />
      </article>

      {#if $rightPaneStore.pageView.backlinks.length > 0}
        <LinkedReferences
          backlinks={$rightPaneStore.pageView.backlinks}
          pages={$workspaceStore.pages}
          taskStates={$workspaceStore.taskStates}
          taskStateColors={$workspaceStore.taskStateColors}
          folderColors={$workspaceStore.folderColors}
          openTasksOnly={$workspaceStore.backlinkView.openTasksOnly}
          onOpenTasksOnlyChange={saveBacklinkOpenTasksOnly}
          onWikiLink={(target) => openWikiTarget(target, "right")}
          onMissingWikiLink={requestMissingPage}
          onOpenWikiLink={openWikiTarget}
          enableWikiLinkEditorShortcut
          onOpenSourceInEditor={openBacklinkInEditor}
          onOpenSourceLineInEditor={openBacklinkLineInEditor}
          sourceLineMenuTargets={["editor"]}
          enableTaskContextMenu
          enableTextCopyContextMenu
          enableMermaid
          onCheckboxToggle={(path, line, checked, sourceHash) => void toggleCheckboxForPath(path, line, checked, sourceHash)}
          onTaskStatusChange={(path, line, currentStatus, nextStatus, sourceHash) =>
            void changeTaskStatusForPath(path, line, currentStatus, nextStatus, sourceHash)}
          onTaskPriorityChange={(path, line, currentPriority, nextPriority, sourceHash) =>
            void changeTaskPriorityForPath(path, line, currentPriority, nextPriority, sourceHash)}
        />
      {/if}
    </div>
  {/if}
</aside>
