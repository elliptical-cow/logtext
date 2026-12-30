/**
 * Shared session state machine for file-backed editor-style panes.
 *
 * Request tokens prevent late opens from replacing a newer page. Save completion
 * checks the active path and preserves edits made in flight. History transitions
 * are committed only after the target loads successfully.
 */

import { writable } from "svelte/store";
import {
  setCheckboxLine as setCheckboxLineInContent,
  toggleCheckboxLine as toggleCheckboxLineInContent,
} from "../checkboxes.js";
import { toErrorMessage } from "../errors.js";
import { taskPriorityChange } from "../taskKeywords.js";
import {
  changeTaskStatusInContent,
  restoreTaskStatusInContent,
} from "../taskStatusChanges.js";
import type { PageContent, SavePageResult } from "../types";
import { createNavigationHistory, type PathMapping } from "./navigationHistory.js";

export type EditorSessionState = {
  path: string | null;
  content: string;
  modifiedAt: string | null;
  contentHash: string | null;
  revealLine: number | null;
  revealToken: number;
  reloadToken: number;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  conflict: boolean;
  diskContent: string | null;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string | null;
};

const initialState: EditorSessionState = {
  path: null,
  content: "",
  modifiedAt: null,
  contentHash: null,
  revealLine: null,
  revealToken: 0,
  reloadToken: 0,
  loading: false,
  saving: false,
  dirty: false,
  conflict: false,
  diskContent: null,
  canGoBack: false,
  canGoForward: false,
  error: null,
};

const conflictMessage = "File changed on disk. Reload from disk or overwrite disk.";

export type EditorSessionDependencies = {
  openPage: (path: string, readOnly?: boolean) => Promise<PageContent>;
  savePage: (
    path: string,
    content: string,
    expectedModifiedAt: string,
    expectedContentHash: string,
  ) => Promise<SavePageResult>;
  refreshPages?: () => Promise<void>;
  refreshRightPane: () => Promise<void>;
  notifyPageChanged?: (path: string) => void;
  recordPageOpened?: (path: string) => void;
  autoSaveDelayMs: number;
};

export type OpenEditorOptions = {
  forceReload?: boolean;
  line?: number;
  recordHistory?: boolean;
};

export function createEditorSessionStore(dependencies: EditorSessionDependencies) {
  const { subscribe, set, update } = writable<EditorSessionState>(initialState);
  let currentState = initialState;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingImmediateSave = false;
  let activeSave: Promise<string | null> | null = null;
  let openSequence = 0;
  const navigationHistory = createNavigationHistory();

  subscribe((state) => {
    currentState = state;
  });

  function clearSaveTimer() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  function scheduleAutoSave() {
    clearSaveTimer();
    saveTimer = setTimeout(() => {
      void saveWithHash(undefined, false);
    }, dependencies.autoSaveDelayMs);
  }

  async function open(path: string, options: OpenEditorOptions = {}) {
    if (currentState.path === path && !options.forceReload) {
      update((state) => ({
        ...state,
        revealLine: options.line ?? state.revealLine,
        revealToken: options.line ? state.revealToken + 1 : state.revealToken,
        error: null,
      }));
      dependencies.recordPageOpened?.(path);
      return true;
    }

    if (currentState.saving) {
      update((state) => ({
        ...state,
        error: "Wait for the current save to finish before opening another page.",
      }));
      return false;
    }

    if (currentState.conflict) {
      update((state) => ({
        ...state,
        error: "Resolve the current file conflict before opening another page.",
      }));
      return false;
    }

    if (currentState.dirty) {
      const saved = await save();

      if (!saved || currentState.dirty || currentState.conflict) {
        return false;
      }
    }

    clearSaveTimer();
    // Opening cannot be cancelled at the Tauri boundary. The sequence token
    // prevents a slower, older request from replacing the latest selection.
    const requestId = ++openSequence;
    const previousPath = currentState.path;
    update((state) => ({ ...state, loading: true, error: null }));

    try {
      const page = await dependencies.openPage(path);
      if (requestId !== openSequence) {
        return false;
      }
      if (options.recordHistory !== false && previousPath && previousPath !== page.path) {
        navigationHistory.record(previousPath, page.path);
      }
      const historyAvailability = navigationHistory.availability();
      set({
        path: page.path,
        content: page.content,
        modifiedAt: page.modifiedAt,
        contentHash: page.contentHash,
        revealLine: options.line ?? null,
        revealToken: options.line ? currentState.revealToken + 1 : currentState.revealToken,
        reloadToken: currentState.reloadToken,
        loading: false,
        saving: false,
        dirty: false,
        conflict: false,
        diskContent: null,
        ...historyAvailability,
        error: null,
      });
      dependencies.recordPageOpened?.(page.path);
      return true;
    } catch (error) {
      if (requestId !== openSequence) {
        return false;
      }
      update((state) => ({
        ...state,
        loading: false,
        error: toErrorMessage(error),
      }));
      return false;
    }
  }

  async function flush() {
    while (currentState.saving || currentState.dirty) {
      if (currentState.conflict || currentState.loading) {
        return false;
      }
      const saved = await (currentState.saving ? activeSave : save());
      if (!saved) {
        return false;
      }
    }
    return !currentState.loading && !currentState.conflict;
  }

  async function save(contentOverride?: string) {
    return (await saveWithHash(contentOverride)) !== null;
  }

  async function saveWithHash(contentOverride?: string, immediate = true) {
    if (contentOverride !== undefined) {
      update((value) => ({
        ...value,
        content: contentOverride,
        dirty: value.dirty || contentOverride !== value.content,
      }));
    }

    const state = currentState;

    if (state.saving) {
      pendingImmediateSave ||= immediate;
      return null;
    }

    clearSaveTimer();

    if (
      !state.path ||
      !state.dirty ||
      state.loading ||
      state.conflict ||
      !state.modifiedAt ||
      !state.contentHash
    ) {
      return null;
    }

    activeSave = saveSnapshot(state.path, state.content, state.modifiedAt, state.contentHash);
    return activeSave;
  }

  async function saveSnapshot(
    savePath: string,
    savedContent: string,
    modifiedAt: string,
    contentHash: string,
  ) {
    const requestId = openSequence;
    update((value) => ({ ...value, saving: true, error: null }));

    let result: SavePageResult;
    try {
      result = await dependencies.savePage(savePath, savedContent, modifiedAt, contentHash);
    } catch (error) {
      if (requestId === openSequence) {
        pendingImmediateSave = false;
        update((state) => ({ ...state, saving: false, error: toErrorMessage(error) }));
      }
      return null;
    }

    if (requestId !== openSequence) return null;
    const saveImmediately = pendingImmediateSave;
    pendingImmediateSave = false;
    if (result.status === "conflict") {
      update((state) => ({
        ...state,
        modifiedAt: result.currentModifiedAt,
        contentHash: result.currentContentHash,
        saving: false,
        conflict: true,
        diskContent: result.diskContent,
        error: conflictMessage,
      }));
      return null;
    }

    // Only the snapshot just written is clean. Edits made during the write
    // must use its hash as their base, even if a refresh takes longer.
    update((state) => ({
      ...state,
      path: result.path,
      modifiedAt: result.modifiedAt,
      contentHash: result.contentHash,
      saving: false,
      dirty: state.content !== savedContent,
      conflict: false,
      diskContent: null,
      error: null,
    }));
    if (currentState.dirty) {
      if (saveImmediately) {
        void save();
      } else {
        scheduleAutoSave();
      }
    }
    void refreshSavedPage(result.path, requestId);
    return result.contentHash;
  }

  async function refreshSavedPage(path: string, requestId: number) {
    try {
      dependencies.notifyPageChanged?.(path);
      await dependencies.refreshPages?.();
      await dependencies.refreshRightPane();
    } catch (error) {
      if (requestId === openSequence && !currentState.error) {
        update((state) => ({ ...state, error: toErrorMessage(error) }));
      }
    }
  }

  async function reloadFromDisk() {
    const { path, conflict, loading, saving } = currentState;
    if (!path || !conflict || loading || saving) {
      return;
    }

    if (await readDiskVersion(path, true)) {
      await refreshSavedPage(path, openSequence);
    }
  }

  async function readDiskVersion(path: string, discardDraft: boolean) {
    const previousContent = currentState.content;
    clearSaveTimer();
    const requestId = ++openSequence;
    update((state) => ({ ...state, loading: true, error: null }));
    try {
      const page = await dependencies.openPage(path, true);
      if (requestId !== openSequence) {
        return false;
      }
      if (currentState.content !== previousContent || (!discardDraft && currentState.dirty)) {
        update((state) => ({
          ...state,
          modifiedAt: page.modifiedAt,
          contentHash: page.contentHash,
          loading: false,
          conflict: true,
          diskContent: page.content,
          error: conflictMessage,
        }));
        return false;
      }
      update((state) => ({
        ...state,
        ...page,
        reloadToken: state.reloadToken + 1,
        loading: false,
        dirty: false,
        conflict: false,
        diskContent: null,
        error: null,
      }));
      return true;
    } catch (error) {
      if (requestId === openSequence) {
        update((state) => ({ ...state, loading: false, conflict: true, error: toErrorMessage(error) }));
      }
      return false;
    }
  }

  async function goBack() {
    await navigationHistory.goBack(currentState.path, (targetPath) =>
      open(targetPath, { recordHistory: false }),
    );
    syncHistoryFlags();
  }

  async function goForward() {
    await navigationHistory.goForward(currentState.path, (targetPath) =>
      open(targetPath, { recordHistory: false }),
    );
    syncHistoryFlags();
  }

  function syncHistoryFlags() {
    update((state) => ({
      ...state,
      ...navigationHistory.availability(),
    }));
  }

  async function overwriteDisk() {
    const { path, conflict, loading, saving } = currentState;
    if (!path || !conflict || loading || saving) {
      return;
    }

    update((state) => ({ ...state, conflict: false, dirty: true }));
    const requestId = openSequence;
    if (!(await save()) && requestId === openSequence) {
      update((state) => ({ ...state, conflict: true }));
    }
  }

  function resetSession(availability: ReturnType<typeof navigationHistory.availability>) {
    clearSaveTimer();
    pendingImmediateSave = false;
    openSequence += 1;
    activeSave = null;
    set({ ...initialState, ...availability });
  }

  return {
    subscribe,
    open,
    goBack,
    goForward,
    clearError() {
      update((state) => ({ ...state, error: null }));
    },
    showConflict() {
      if (currentState.conflict) {
        update((state) => ({ ...state, error: conflictMessage }));
      }
    },
    setContent(content: string, saveImmediately = false) {
      update((state) => {
        if (!state.path || state.conflict) {
          return { ...state, content };
        }

        return { ...state, content, dirty: true, error: null };
      });
      if (saveImmediately) {
        void save();
      } else {
        scheduleAutoSave();
      }
    },
    toggleCheckboxLine(line: number) {
      const result = toggleCheckboxLineInContent(currentState.content, line);
      if (!result.changed) {
        return false;
      }

      update((state) => ({
        ...state,
        content: result.content,
        dirty: true,
        error: null,
      }));
      scheduleAutoSave();
      return true;
    },
    setCheckboxLine(line: number, checked: boolean) {
      const result = setCheckboxLineInContent(currentState.content, line, checked);
      if (!result.changed) {
        return result.checked === checked;
      }

      update((state) => ({
        ...state,
        content: result.content,
        dirty: true,
        error: null,
      }));
      scheduleAutoSave();
      return true;
    },
    setTaskStatusLine(
      line: number,
      currentStatus: string,
      nextStatus: string,
      taskStates: string[],
      changedAt: string,
    ) {
      const result = changeTaskStatusInContent(
        currentState.content,
        line,
        currentStatus,
        nextStatus,
        taskStates,
        changedAt,
      );
      if (!result.changed) {
        return result;
      }

      update((state) => ({
        ...state,
        content: result.content,
        dirty: true,
        error: null,
      }));
      scheduleAutoSave();
      return result;
    },
    restoreTaskStatusLine(
      line: number,
      currentStatus: string,
      nextStatus: string,
      taskStates: string[],
      statusChangedAtSource: string | null,
    ) {
      const result = restoreTaskStatusInContent(
        currentState.content,
        line,
        currentStatus,
        nextStatus,
        taskStates,
        statusChangedAtSource,
      );
      if (!result.changed) {
        return result;
      }

      update((state) => ({
        ...state,
        content: result.content,
        dirty: true,
        error: null,
      }));
      scheduleAutoSave();
      return result;
    },
    setTaskPriorityLine(line: number, priority: string | null, taskStates: string[]) {
      const lineRange = lineContentRange(currentState.content, line);
      if (!lineRange) {
        return false;
      }

      const lineText = currentState.content.slice(lineRange.start, lineRange.end);
      const change = taskPriorityChange(lineText, 0, priority, taskStates);
      if (!change) {
        return false;
      }

      const content = replaceContentRange(
        currentState.content,
        lineRange.start + change.from,
        lineRange.start + change.to,
        change.insert,
      );
      update((state) => ({
        ...state,
        content,
        dirty: true,
        error: null,
      }));
      scheduleAutoSave();
      return true;
    },
    save,
    saveWithHash,
    flush,
    clear() {
      navigationHistory.clear();
      resetSession(navigationHistory.availability());
    },
    async mapPaths(mapPath: PathMapping, rewrittenPaths: readonly string[] = []) {
      const availability = navigationHistory.mapPaths(mapPath);
      const path = currentState.path && mapPath(currentState.path);
      if (path || !currentState.path) {
        update((state) => ({ ...state, path, ...availability }));
        if (path && rewrittenPaths.includes(path)) {
          await readDiskVersion(path, false);
        }
        return;
      }

      resetSession(availability);
    },
    reloadFromDisk,
    overwriteDisk,
  };
}

function replaceContentRange(content: string, from: number, to: number, insert: string) {
  return `${content.slice(0, from)}${insert}${content.slice(to)}`;
}

function lineContentRange(content: string, targetLine: number) {
  if (targetLine <= 0) {
    return null;
  }

  let currentLine = 1;
  let lineStart = 0;

  for (let index = 0; index < content.length; index += 1) {
    if (content[index] !== "\n") {
      continue;
    }

    if (currentLine === targetLine) {
      const lineEnd = index > lineStart && content[index - 1] === "\r" ? index - 1 : index;
      return { start: lineStart, end: lineEnd };
    }

    currentLine += 1;
    lineStart = index + 1;
  }

  return currentLine === targetLine ? { start: lineStart, end: content.length } : null;
}
