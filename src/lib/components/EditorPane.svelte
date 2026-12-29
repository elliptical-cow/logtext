<script lang="ts">
  import CodeMirrorEditor from "./CodeMirrorEditor.svelte";
  import ErrorDialog from "./ErrorDialog.svelte";
  import { trapDialogFocus } from "../dialogFocus";
  import LinkedReferences from "./LinkedReferences.svelte";
  import PaneVisibilityButton from "./PaneVisibilityButton.svelte";
  import { getPageView, savePastedImage } from "../api";
  import { toErrorMessage } from "../errors";
  import { editorSessionStore } from "../stores/editorSession";
  import { editorModeStore } from "../stores/editorMode";
  import { appUndoStore } from "../stores/appUndo";
  import { linkOperations, type LinkTargetPane } from "../stores/linkOperations";
  import { mutationOperations, type MutationOutcome } from "../stores/mutationOperations";
  import { workspaceStore } from "../stores/workspace";
  import type { BacklinkView, PageView } from "../types";

  let editor: { saveCurrentDocument: () => void } | null = null;
  let pageView: PageView | null = null;
  let pageViewLoading = false;
  let pageViewError: string | null = null;
  let mutationError: string | null = null;
  let pageViewRequestKey = "";
  let pageViewRequestSequence = 0;
  let missingLinkPath: string | null = null;

  $: nextPageViewRequestKey =
    $editorSessionStore.path && $editorSessionStore.contentHash
      ? `${$editorSessionStore.path}:${$editorSessionStore.contentHash}`
      : "";

  $: if (nextPageViewRequestKey !== pageViewRequestKey) {
    pageViewRequestKey = nextPageViewRequestKey;
    void loadEditorPageView($editorSessionStore.path);
  }

  async function loadEditorPageView(path: string | null) {
    const requestId = ++pageViewRequestSequence;
    missingLinkPath = null;
    mutationError = null;

    if (!path) {
      pageView = null;
      pageViewLoading = false;
      pageViewError = null;
      return;
    }

    pageViewLoading = !pageView || pageView.page.path !== path;
    pageViewError = null;

    try {
      const nextPageView = await getPageView(path);
      if (requestId !== pageViewRequestSequence) {
        return;
      }
      pageView = nextPageView;
    } catch (error) {
      if (requestId !== pageViewRequestSequence) {
        return;
      }
      pageView = null;
      pageViewError = toErrorMessage(error);
    } finally {
      if (requestId === pageViewRequestSequence) {
        pageViewLoading = false;
      }
    }
  }

  function openWikiTarget(target: string, targetPane: LinkTargetPane) {
    void linkOperations.open(target, targetPane);
  }

  function openBacklinkInEditor(backlink: BacklinkView) {
    void linkOperations.open(backlink.sourcePath, "editor", { line: backlink.lineStart });
  }

  function openCurrentInRightPane() {
    if ($editorSessionStore.path) {
      void linkOperations.open($editorSessionStore.path, "right");
    }
  }

  function openCurrentLineInRightPane(line: number) {
    if ($editorSessionStore.path) {
      void linkOperations.open($editorSessionStore.path, "right", { line });
    }
  }

  function openBacklinkLineInRightPane(backlink: BacklinkView, line: number) {
    void linkOperations.open(backlink.sourcePath, "right", { line });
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

  function closeErrorDialog() {
    if ($editorSessionStore.error) {
      editorSessionStore.clearError();
      return;
    }
    if (mutationError) {
      mutationError = null;
      return;
    }
    pageViewError = null;
  }

  async function finishBacklinkMutation(resultPromise: Promise<MutationOutcome>) {
    const result = await resultPromise;
    mutationError = result.error;

    if (result.status === "changed") {
      await loadEditorPageView($editorSessionStore.path);
    }
  }

  function toggleBacklinkCheckbox(path: string, line: number, previousChecked: boolean, sourceHash: string) {
    void finishBacklinkMutation(
      mutationOperations.toggleCheckbox(path, line, previousChecked, sourceHash),
    );
  }

  function changeBacklinkTaskStatus(
    path: string,
    line: number,
    currentStatus: string,
    nextStatus: string,
    sourceHash: string,
  ) {
    void finishBacklinkMutation(
      mutationOperations.setTaskStatus(path, line, currentStatus, nextStatus, sourceHash),
    );
  }

  function changeBacklinkTaskPriority(
    path: string,
    line: number,
    currentPriority: string | null,
    nextPriority: string | null,
    sourceHash: string,
  ) {
    void finishBacklinkMutation(
      mutationOperations.setTaskPriority(path, line, currentPriority, nextPriority, sourceHash),
    );
  }

  async function createMissingPage(openTarget: "editor" | "right") {
    if (!missingLinkPath) {
      return;
    }

    await linkOperations.createAndOpen(missingLinkPath, openTarget, {
      afterCreate: async () => {
        missingLinkPath = null;
        await loadEditorPageView($editorSessionStore.path);
      },
    });
  }

</script>

<section class="editor-pane" aria-label="Editor">
  <div class="pane-header">
    <div class="pane-title-group">
      <div class="pane-nav-actions" aria-label="Editor navigation">
        <button
          type="button"
          title="Back"
          aria-label="Back"
          disabled={!$editorSessionStore.canGoBack}
          on:click={() => void editorSessionStore.goBack()}
        >
          ‹
        </button>
        <button
          type="button"
          title="Forward"
          aria-label="Forward"
          disabled={!$editorSessionStore.canGoForward}
          on:click={() => void editorSessionStore.goForward()}
        >
          ›
        </button>
      </div>
      <h2>{$editorSessionStore.path ?? "Editor"}</h2>
      {#if $editorSessionStore.conflict && !$editorSessionStore.loading}
        <button type="button" on:click={() => editorSessionStore.showConflict()}>
          Resolve conflict
        </button>
      {/if}
      <button
        type="button"
        class="editor-save-button"
        title={$editorSessionStore.dirty ? "Save current file" : "No unsaved changes"}
        disabled={!$editorSessionStore.path || !$editorSessionStore.dirty || $editorSessionStore.saving || $editorSessionStore.loading || $editorSessionStore.conflict}
        on:click={() => editor?.saveCurrentDocument()}
      >
        Save
      </button>
    </div>
    <div class="editor-header-actions">
      <button
        class="editor-open-right-button pane-transfer-button"
        type="button"
        title="Open current editor page in right pane"
        disabled={!$editorSessionStore.path}
        on:click={openCurrentInRightPane}
      >
        Open Right
      </button>
      <PaneVisibilityButton pane="middle" />
    </div>
  </div>
  <ErrorDialog
    title="Editor Error"
    message={$editorSessionStore.error ?? mutationError ?? pageViewError}
    onClose={closeErrorDialog}
    secondaryActionLabel={$editorSessionStore.conflict ? "Reload from disk" : null}
    onSecondaryAction={$editorSessionStore.conflict ? () => editorSessionStore.reloadFromDisk() : null}
    primaryActionLabel={$editorSessionStore.conflict ? "Overwrite disk" : null}
    onPrimaryAction={$editorSessionStore.conflict ? () => editorSessionStore.overwriteDisk() : null}
  />
  <div class="editor-scroll">
    <CodeMirrorEditor
      bind:this={editor}
      value={$editorSessionStore.content}
      documentPath={$editorSessionStore.path}
      reloadToken={$editorSessionStore.reloadToken}
      pages={$workspaceStore.pages}
      taskStates={$workspaceStore.taskStates}
      taskStateColors={$workspaceStore.taskStateColors}
      folderColors={$workspaceStore.folderColors}
      taskDoneSoundEnabled={$workspaceStore.taskDoneSoundEnabled}
      slashCommandSort={$workspaceStore.slashCommandSort}
      slashCommandUsage={$workspaceStore.slashCommandUsage}
      mode={$editorModeStore}
      revealLine={$editorSessionStore.revealLine}
      revealToken={$editorSessionStore.revealToken}
      disabled={!$editorSessionStore.path || $editorSessionStore.loading}
      onChange={(content, saveImmediately) => editorSessionStore.setContent(content, saveImmediately)}
      onSave={(content) => void editorSessionStore.save(content)}
      onEditorHistoryChange={(path) => appUndoStore.recordEditorChange(path)}
      onEditorHistoryDiscard={(path, reloaded) => appUndoStore.discardEditorHistory(path, reloaded)}
      onOpenWikiLink={openWikiTarget}
      onMissingWikiLink={requestMissingPage}
      onOpenSourceLineInRightPane={openCurrentLineInRightPane}
      onPasteImage={savePastedImage}
      onPasteImageError={(error) => (pageViewError = toErrorMessage(error))}
      onSlashCommandUsed={(command) => void workspaceStore.recordSlashCommandUsage(command)}
    />
    {#if missingLinkPath}
      <div class="dialog-backdrop" role="presentation">
        <div
          class="rename-dialog missing-link-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="editor-missing-link-title"
          tabindex="-1"
          use:trapDialogFocus={{ onClose: () => (missingLinkPath = null) }}
        >
          <header><h2 id="editor-missing-link-title">Create missing page?</h2><p>{missingLinkPath}</p></header>
          <div class="dialog-actions">
            <button type="button" on:click={() => (missingLinkPath = null)}>Cancel</button>
            <button type="button" on:click={() => createMissingPage("right")}>Create + open right</button>
            <button type="button" class="primary-action" on:click={() => createMissingPage("editor")}>Create + open editor</button>
          </div>
        </div>
      </div>
    {/if}
    {#if pageViewLoading}
      <div class="editor-linked-references-status">Loading linked references</div>
    {:else if pageView && pageView.backlinks.length > 0}
      <LinkedReferences
        compact
        backlinks={pageView.backlinks}
        pages={$workspaceStore.pages}
        taskStates={$workspaceStore.taskStates}
        taskStateColors={$workspaceStore.taskStateColors}
        folderColors={$workspaceStore.folderColors}
        openTasksOnly={$workspaceStore.backlinkView.openTasksOnly}
        onOpenTasksOnlyChange={saveBacklinkOpenTasksOnly}
        onWikiLink={(target) => openWikiTarget(target, "right")}
        onMissingWikiLink={requestMissingPage}
        onOpenWikiLink={openWikiTarget}
        onOpenSourceInEditor={openBacklinkInEditor}
        onOpenSourceLineInRightPane={openBacklinkLineInRightPane}
        sourceLineMenuTargets={["right"]}
        enableTaskContextMenu
        enableTextCopyContextMenu
        onCheckboxToggle={toggleBacklinkCheckbox}
        onTaskStatusChange={changeBacklinkTaskStatus}
        onTaskPriorityChange={changeBacklinkTaskPriority}
      />
    {/if}
  </div>
</section>
