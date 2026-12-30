/**
 * Connects native menu/window events and global shortcuts to frontend stores.
 *
 * Store-owned failures stay with their store dialog. Direct shell actions use
 * the shared app-error reporter so one rejected action cannot create duplicate
 * popups in multiple layers.
 */

import {
  closeWorkspace,
  exitApplication,
  onCoreEvent,
  updateEditorModeMenuLabel,
  updateFormattedCopyMenuEnabled,
  updatePaneVisibilityMenu,
  updatePreferencesMenuEnabled,
  updateEditMenuLabels,
  updateTaskOverviewMenuLabel,
  updateThemeMenuLabel,
} from "./api";
import { confirm as confirmDialog, message, open } from "@tauri-apps/plugin-dialog";
import { get, writable } from "svelte/store";
import { runUserAction } from "./stores/appErrors.js";
import { collapseLevelFromShortcut } from "./keyboardShortcuts";
import { appUndoStore } from "./stores/appUndo";
import { editorSessionStore } from "./stores/editorSession";
import { editorModeStore } from "./stores/editorMode";
import { mainViewStore } from "./stores/mainView";
import { mutationOperations } from "./stores/mutationOperations";
import { rightPaneStore } from "./stores/rightPane";
import { taskStore } from "./stores/tasks";
import { themeStore } from "./stores/theme";
import { workspaceStore } from "./stores/workspace";
import { zoomStore } from "./stores/zoom";

let initialized = false;
export const workspaceTransition = writable(false);
let undoRunning = false;
let redoRunning = false;
let lastUndoKeyboardAt = 0;
let lastRedoKeyboardAt = 0;
let lastUndoMenuAt = 0;
let lastRedoMenuAt = 0;
const duplicateShortcutWindowMs = 300;
let editorUndoAvailable = false;
let editorRedoAvailable = false;

export async function setupCoreEvents() {
  if (initialized) {
    return;
  }

  initialized = true;

  await onCoreEvent(
    "application-close-requested",
    userAction("Could not close Logtext", () => finishWorkspaceAction(exitApplication)),
  );

  await onCoreEvent("page-list-changed", async () => {
    if (!get(workspaceStore).root) {
      return;
    }

    await workspaceStore.refreshPages();
  });

  await onCoreEvent("index-updated", async () => {
    if (!get(workspaceStore).root) {
      return;
    }

    // The watcher emits both events for each batch. Only the index event reloads tasks.
    await Promise.all([rightPaneStore.refresh(), taskStore.refresh()]);
  });

  await onCoreEvent(
    "menu-open-workspace",
    userAction("Could not open the workspace folder dialog", openWorkspaceFromDialog),
  );

  for (const [eventName, commandId] of [
    ["menu-quick-open", "app.quickOpen"],
    ["menu-command-palette", "app.commandPalette"],
    ["menu-workspace-search", "workspace.search"],
    ["menu-copy-formatted", "editor.copyFormatted"],
  ] as const) {
    await onCoreEvent(eventName, async () => {
      window.dispatchEvent(new CustomEvent("logtext-execute-command", { detail: { id: commandId } }));
    });
  }

  await onCoreEvent(
    "menu-new-file",
    userAction("Could not create a new file", async () => {
      const workspace = get(workspaceStore);
      if (!workspace.root) {
        await message("Open a workspace before creating a file.", {
          title: "Logtext",
          kind: "warning",
        });
        return;
      }

      window.dispatchEvent(new CustomEvent("logtext-new-page", { detail: { folderPath: "" } }));
    }),
  );

  await onCoreEvent(
    "menu-close-workspace",
    userAction("Could not close the workspace", () => withWorkspaceTransition(closeCurrentWorkspace)),
  );

  await onCoreEvent("menu-save", async () => {
    await editorSessionStore.save();
  });

  await onCoreEvent(
    "menu-clean-media",
    userAction("Could not prepare media cleanup", async () => {
      if (!get(workspaceStore).root) {
        await message("Open a workspace before cleaning media.", {
          title: "Logtext",
          kind: "warning",
        });
        return;
      }

      let editor = get(editorSessionStore);
      if (editor.saving) {
        await message("Wait for the current save to finish before cleaning media.", {
          title: "Logtext",
          kind: "warning",
        });
        return;
      }
      if (editor.conflict) {
        await message("Resolve the current editor conflict before cleaning media.", {
          title: "Logtext",
          kind: "warning",
        });
        return;
      }
      if (editor.dirty) {
        await editorSessionStore.save();
        editor = get(editorSessionStore);
        if (editor.dirty || editor.conflict || editor.saving) {
          await message("Save the current page successfully before cleaning media.", {
            title: "Logtext",
            kind: "warning",
          });
          return;
        }
      }

      window.dispatchEvent(new CustomEvent("logtext-clean-media"));
    }),
  );

  setupUndoRedoMenuLabels();
  setupThemeMenuLabel();
  setupTaskOverviewMenuLabel();
  setupEditorModeMenuLabel();
  setupPaneVisibilityMenu();
  setupPreferencesMenuState();
  window.addEventListener("logtext-editor-history-availability", handleEditorHistoryAvailability);
  window.addEventListener(
    "logtext-editor-selection-availability",
    handleEditorSelectionAvailability,
  );

  await onCoreEvent(
    "menu-undo",
    userAction("Could not undo the last action", () => handleUndoRequest("menu")),
  );

  await onCoreEvent(
    "menu-redo",
    userAction("Could not redo the last action", () => handleRedoRequest("menu")),
  );

  window.addEventListener("keydown", handleGlobalUndoKeydown, { capture: true });
  window.addEventListener("keydown", handleGlobalViewKeydown, { capture: true });

  await onCoreEvent("menu-toggle-dark-mode", async () => {
    await workspaceStore.saveThemeMode(themeStore.toggle());
  });

  await onCoreEvent("menu-toggle-task-overview", async () => {
    await toggleTaskOverview();
  });

  await onCoreEvent("menu-workspace-health", async () => {
    window.dispatchEvent(
      new CustomEvent("logtext-execute-command", { detail: { id: "view.workspaceHealth" } }),
    );
  });

  await onCoreEvent("menu-toggle-editor-mode", async () => {
    editorModeStore.toggle();
  });

  await onCoreEvent("menu-toggle-left-pane", async () => {
    window.dispatchEvent(new CustomEvent("logtext-toggle-left-pane"));
  });

  await onCoreEvent("menu-toggle-middle-pane", async () => {
    window.dispatchEvent(new CustomEvent("logtext-toggle-middle-pane"));
  });

  await onCoreEvent("menu-toggle-right-pane", async () => {
    window.dispatchEvent(new CustomEvent("logtext-toggle-right-pane"));
  });

  await onCoreEvent("menu-reset-layout", async () => {
    window.dispatchEvent(new CustomEvent("logtext-reset-layout"));
  });

  for (let level = 1; level <= 9; level += 1) {
    await onCoreEvent(`menu-collapse-blocks-below-level-${level}`, async () => {
      mainViewStore.set("editor");
      window.setTimeout(() => {
        window.dispatchEvent(
          new CustomEvent("logtext-collapse-all-blocks-below-level", {
            detail: { level },
          }),
        );
      }, 0);
    });
  }

  await onCoreEvent("menu-expand-all-blocks", async () => {
    mainViewStore.set("editor");
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent("logtext-expand-all-blocks"));
    }, 0);
  });

  await onCoreEvent("menu-zoom-in", async () => {
    zoomStore.zoomIn();
  });

  await onCoreEvent("menu-zoom-out", async () => {
    zoomStore.zoomOut();
  });

  await onCoreEvent("menu-reset-zoom", async () => {
    zoomStore.reset();
  });

  await onCoreEvent("menu-about", async () => {
    window.dispatchEvent(new CustomEvent("logtext-show-about"));
  });

  await onCoreEvent("menu-keyboard-shortcuts", async () => {
    window.dispatchEvent(new CustomEvent("logtext-show-keyboard-shortcuts"));
  });

  await onCoreEvent("menu-preferences", async () => {
    window.dispatchEvent(new CustomEvent("logtext-show-preferences"));
  });
}

function setupPreferencesMenuState() {
  let lastEnabled: boolean | undefined;
  workspaceStore.subscribe((workspace) => {
    const enabled = Boolean(workspace.root);
    if (enabled === lastEnabled) {
      return;
    }
    lastEnabled = enabled;
    void updatePreferencesMenuEnabled(enabled).catch(() => {});
  });
}

function setupThemeMenuLabel() {
  themeStore.subscribe((mode) => {
    void updateThemeMenuLabel(mode === "dark").catch(() => {});
  });
}

function setupTaskOverviewMenuLabel() {
  mainViewStore.subscribe((view) => {
    void updateTaskOverviewMenuLabel(view === "tasks").catch(() => {});
  });
}

function setupEditorModeMenuLabel() {
  editorModeStore.subscribe((mode) => {
    void updateEditorModeMenuLabel(mode === "live-preview").catch(() => {});
  });
}

function setupPaneVisibilityMenu() {
  let lastState = "";
  workspaceStore.subscribe((workspace) => {
    const enabled = Boolean(workspace.root);
    const { leftPaneVisible, middlePaneVisible, rightPaneVisible } = workspace.navigationLayout;
    const state = JSON.stringify({
      enabled,
      leftPaneVisible,
      middlePaneVisible,
      rightPaneVisible,
    });
    if (state === lastState) {
      return;
    }
    lastState = state;
    void updatePaneVisibilityMenu(
      leftPaneVisible,
      middlePaneVisible,
      rightPaneVisible,
      enabled,
    ).catch(() => {});
  });
}

function setupUndoRedoMenuLabels() {
  let lastUndoLabel: string | null | undefined;
  let lastRedoLabel: string | null | undefined;
  let lastUndoEnabled: boolean | undefined;
  let lastRedoEnabled: boolean | undefined;

  appUndoStore.subscribe((state) => {
    const undoEnabled = Boolean(state.nextUndoLabel) || editorUndoAvailable;
    const redoEnabled = Boolean(state.nextRedoLabel) || editorRedoAvailable;

    if (
      state.nextUndoLabel === lastUndoLabel &&
      state.nextRedoLabel === lastRedoLabel &&
      undoEnabled === lastUndoEnabled &&
      redoEnabled === lastRedoEnabled
    ) {
      return;
    }

    lastUndoLabel = state.nextUndoLabel;
    lastRedoLabel = state.nextRedoLabel;
    lastUndoEnabled = undoEnabled;
    lastRedoEnabled = redoEnabled;
    void updateEditMenuLabels(
      state.nextUndoLabel,
      state.nextRedoLabel,
      undoEnabled,
      redoEnabled,
    ).catch(() => {});
  });
}

function handleEditorHistoryAvailability(event: Event) {
  if (!(event instanceof CustomEvent)) {
    return;
  }

  editorUndoAvailable = Boolean(event.detail?.undo);
  editorRedoAvailable = Boolean(event.detail?.redo);
  const state = get(appUndoStore);
  void updateEditMenuLabels(
    state.nextUndoLabel,
    state.nextRedoLabel,
    Boolean(state.nextUndoLabel) || editorUndoAvailable,
    Boolean(state.nextRedoLabel) || editorRedoAvailable,
  ).catch(() => {});
}

function handleEditorSelectionAvailability(event: Event) {
  const enabled = event instanceof CustomEvent && Boolean(event.detail?.selected);
  void updateFormattedCopyMenuEnabled(enabled).catch(() => {});
}

function handleGlobalUndoKeydown(event: KeyboardEvent) {
  if (!isUndoRedoShortcut(event)) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();

  if (isRedoShortcut(event)) {
    void runUserAction("Could not redo the last action", () =>
      handleRedoRequest("keyboard"),
    );
  } else {
    void runUserAction("Could not undo the last action", () =>
      handleUndoRequest("keyboard"),
    );
  }
}

function userAction(context: string, action: () => void | Promise<void>) {
  return async () => {
    await runUserAction(context, action);
  };
}

function handleGlobalViewKeydown(event: KeyboardEvent) {
  const collapseLevel = collapseLevelFromShortcut(event);
  if (collapseLevel !== null) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    mainViewStore.set("editor");
    window.setTimeout(() => {
      window.dispatchEvent(
        new CustomEvent("logtext-collapse-all-blocks-below-level", {
          detail: { level: collapseLevel },
        }),
      );
    }, 0);
    return;
  }

  if (event.altKey || event.isComposing || !event.shiftKey || (!event.metaKey && !event.ctrlKey)) {
    return;
  }

  const key = event.key.toLowerCase();
  if (!["e", "t", "l"].includes(key)) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();

  if (key === "e") {
    mainViewStore.set("editor");
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent("logtext-expand-all-blocks"));
    }, 0);
    return;
  }

  if (key === "t") {
    void toggleTaskOverview();
    return;
  }

  if (key === "l") {
    editorModeStore.toggle();
  }
}

async function toggleTaskOverview() {
  if (get(mainViewStore) === "tasks") {
    mainViewStore.set("editor");
    return;
  }

  mainViewStore.set("tasks");
  await taskStore.refresh();
}

function isUndoRedoShortcut(event: KeyboardEvent) {
  if (event.altKey || event.isComposing) {
    return false;
  }

  const modifier = event.metaKey || event.ctrlKey;
  if (!modifier) {
    return false;
  }

  const key = event.key.toLowerCase();
  return key === "z" || key === "y";
}

function isRedoShortcut(event: KeyboardEvent) {
  const key = event.key.toLowerCase();
  return key === "y" || (key === "z" && event.shiftKey);
}

async function handleUndoRequest(source: "keyboard" | "menu") {
  const now = Date.now();
  if (
    undoRunning ||
    (source === "menu" && now - lastUndoKeyboardAt < duplicateShortcutWindowMs) ||
    (source === "keyboard" && now - lastUndoMenuAt < duplicateShortcutWindowMs)
  ) {
    return;
  }

  undoRunning = true;
  if (source === "keyboard") {
    lastUndoKeyboardAt = now;
  } else {
    lastUndoMenuAt = now;
  }
  try {
    if (nativeEditableElementFocused()) {
      document.execCommand("undo");
      return;
    }

    const undone = await appUndoStore.undoLast();
    const undoState = get(appUndoStore);
    if (!undone && undoState.error) {
      await message(undoState.error, { title: "Logtext", kind: "warning" });
      return;
    }

    if (!undone && get(mainViewStore) === "editor") {
      window.dispatchEvent(new CustomEvent("logtext-editor-undo"));
    }
  } finally {
    undoRunning = false;
  }
}

async function handleRedoRequest(source: "keyboard" | "menu") {
  const now = Date.now();
  if (
    redoRunning ||
    (source === "menu" && now - lastRedoKeyboardAt < duplicateShortcutWindowMs) ||
    (source === "keyboard" && now - lastRedoMenuAt < duplicateShortcutWindowMs)
  ) {
    return;
  }

  redoRunning = true;
  if (source === "keyboard") {
    lastRedoKeyboardAt = now;
  } else {
    lastRedoMenuAt = now;
  }
  try {
    if (nativeEditableElementFocused()) {
      document.execCommand("redo");
      return;
    }

    const redone = await appUndoStore.redoLast();
    const undoState = get(appUndoStore);
    if (!redone && undoState.error) {
      await message(undoState.error, { title: "Logtext", kind: "warning" });
      return;
    }

    if (!redone && get(mainViewStore) === "editor") {
      window.dispatchEvent(new CustomEvent("logtext-editor-redo"));
    }
  } finally {
    redoRunning = false;
  }
}

function nativeEditableElementFocused() {
  const active = document.activeElement;
  if (!active) {
    return false;
  }

  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    return true;
  }

  if (!(active instanceof HTMLElement) || !active.isContentEditable) {
    return false;
  }

  return !active.closest(".cm-editor");
}

async function openWorkspaceFromDialog() {
  const selected = await open({
    directory: true,
    multiple: false,
    title: "Open Logtext workspace",
  });

  if (typeof selected === "string") {
    await finishWorkspaceAction(() => workspaceStore.open(selected, clearWorkspaceViews));
  }
}

async function closeCurrentWorkspace() {
  const editor = get(editorSessionStore);
  if (editor.saving || editor.loading) {
    await message("Wait for the current page operation to finish before closing the workspace.", {
      title: "Logtext",
      kind: "warning",
    });
    return;
  }
  if (
    (editor.dirty || editor.conflict) &&
    !(await confirmDialog("Close workspace and discard unsaved editor changes?", {
      title: "Logtext",
      kind: "warning",
    }))
  ) {
    return;
  }
  await closeWorkspace();
  clearWorkspaceViews();
  workspaceStore.clear();
}

async function finishWorkspaceAction(action: () => Promise<void>) {
  await withWorkspaceTransition(async () => {
    if (await editorSessionStore.flush()) {
      await action();
    } else if (get(editorSessionStore).conflict) {
      editorSessionStore.showConflict();
    } else if (get(editorSessionStore).loading) {
      await message("Wait for the current page to finish loading.", {
        title: "Logtext",
        kind: "warning",
      });
    }
  });
}

async function withWorkspaceTransition(action: () => Promise<void>) {
  if (get(workspaceTransition)) {
    return;
  }
  workspaceTransition.set(true);
  try {
    if (get(appUndoStore).running || mutationOperations.hasPendingChanges() || get(workspaceStore).loading) {
      await message("Wait for the current workspace operation to finish and try again.", {
        title: "Logtext",
        kind: "warning",
      });
      return;
    }
    await action();
  } finally {
    workspaceTransition.set(false);
  }
}

function clearWorkspaceViews() {
  editorSessionStore.clear();
  rightPaneStore.clear();
  taskStore.clear();
  appUndoStore.clear();
  mainViewStore.set("editor");
}
