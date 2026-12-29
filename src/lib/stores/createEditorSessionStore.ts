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
  let pendingSave = false;
  let pendingImmediateSave = false;
  let activeSave: Promise<boolean> | null = null;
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

  function scheduleAutoSave(save: () => Promise<unknown>) {
    clearSaveTimer();
    saveTimer = setTimeout(() => {
      void save();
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
      await save();

      if (currentState.dirty || currentState.conflict || currentState.error) {
        return false;
      }
    }

    clearSaveTimer();
    pendingSave = false;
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

  async function save(contentOverride?: string, immediate = true) {
    if (contentOverride !== undefined) {
      update((value) => ({
        ...value,
        content: contentOverride,
        dirty: value.dirty || contentOverride !== value.content,
      }));
    }

    const state = currentState;

    if (state.saving) {
      pendingSave = true;
      pendingImmediateSave ||= immediate;
      return false;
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
      return false;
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

    try {
      const result = await dependencies.savePage(
        savePath,
        savedContent,
        modifiedAt,
        contentHash,
      );

      if (requestId !== openSequence) {
        return false;
      }
      if (result.status === "saved") {
        let needsFollowUpSave = false;

        update((value) => {
          if (value.path !== savePath) {
            return value;
          }

          // Typing remains enabled during the disk round trip. Preserve those
          // newer edits and queue another save instead of replacing them with
          // the just-persisted snapshot.
          const changedSinceSave = value.content !== savedContent;
          needsFollowUpSave = changedSinceSave || pendingSave;

          return {
            ...value,
            path: result.path,
            modifiedAt: result.modifiedAt,
            contentHash: result.contentHash,
            saving: false,
            dirty: changedSinceSave,
            conflict: false,
            diskContent: null,
            error: null,
          };
        });

        const saveImmediately = pendingImmediateSave;
        pendingSave = false;
        pendingImmediateSave = false;

        if (needsFollowUpSave) {
          if (saveImmediately) {
            void save();
          } else {
            scheduleAutoSave(() => save(undefined, false));
          }
        }

        dependencies.notifyPageChanged?.(result.path);
        await dependencies.refreshPages?.();
        await dependencies.refreshRightPane();
        return true;
      }

      update((value) => {
        if (value.path !== savePath) {
          return value;
        }

        return {
          ...value,
          modifiedAt: result.currentModifiedAt,
          contentHash: result.currentContentHash,
          saving: false,
          conflict: true,
          diskContent: result.diskContent,
          error: conflictMessage,
        };
      });
      pendingSave = false;
      pendingImmediateSave = false;
      return false;
    } catch (error) {
      if (requestId !== openSequence) {
        return false;
      }
      update((value) => {
        if (value.path !== savePath) {
          return value;
        }

        return {
          ...value,
          saving: false,
          error: toErrorMessage(error),
        };
      });
      pendingSave = false;
      pendingImmediateSave = false;
      return false;
    }
  }

  async function reloadFromDisk() {
    const { path, conflict, loading, saving } = currentState;
    if (!path || !conflict || loading || saving) {
      return;
    }

    if (await readDiskVersion(path, true)) {
      dependencies.notifyPageChanged?.(path);
      await dependencies.refreshPages?.();
      await dependencies.refreshRightPane();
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
    if (!(await save()) && currentState.diskContent !== null) {
      update((state) => ({ ...state, conflict: true }));
    }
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
        scheduleAutoSave(() => save(undefined, false));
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
      scheduleAutoSave(save);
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
      scheduleAutoSave(save);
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
      scheduleAutoSave(save);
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
      scheduleAutoSave(save);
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
      scheduleAutoSave(save);
      return true;
    },
    save,
    flush,
    clear() {
      clearSaveTimer();
      pendingSave = false;
      pendingImmediateSave = false;
      openSequence += 1;
      activeSave = null;
      navigationHistory.clear();
      set(initialState);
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

      clearSaveTimer();
      pendingSave = false;
      pendingImmediateSave = false;
      openSequence += 1;
      activeSave = null;
      set({ ...initialState, ...availability });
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
