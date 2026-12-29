/**
 * Coordinates checkbox and task mutations from rendered surfaces.
 *
 * The coordinator chooses editor-vs-disk routing, waits for persistence, records
 * one global undo operation, refreshes dependent views, and serializes work per
 * normalized path so one timestamp insertion cannot stale another line number.
 */

import { get } from "svelte/store";
import { toggleCheckbox, updateTaskPriority, updateTaskStatus } from "../api.js";
import { toErrorMessage } from "../errors.js";
import { minimalTextChange } from "../textChanges.js";
import type { SourceEdit } from "../types.js";
import { playTaskDoneSound } from "../taskCompletionSound.js";
import {
  statusChangedAtTimestamp,
  type TaskStatusContentChange,
} from "../taskStatusChanges.js";
import {
  appUndoStore,
  type AppUndoMutationOperation,
} from "./appUndo.js";
import { editorSessionStore } from "./editorSession.js";
import { rightPaneStore } from "./rightPane.js";
import { taskStore } from "./tasks.js";
import { workspaceStore } from "./workspace.js";

type MutationEditorState = {
  path: string | null;
  dirty: boolean;
  contentHash: string | null;
  content: string;
  saving: boolean;
  conflict: boolean;
  error: string | null;
};

export type MutationOutcome =
  | { status: "changed"; error: null }
  | { status: "unchanged"; error: null }
  | { status: "failed"; error: string };

export type MutationOperationDependencies = {
  getEditorState: () => MutationEditorState;
  getTaskConfig: () => {
    taskStates: string[];
    taskDoneSoundEnabled: boolean;
  };
  toggleEditorCheckbox: (line: number) => boolean;
  setEditorTaskStatus: (
    line: number,
    currentStatus: string,
    nextStatus: string,
    taskStates: string[],
    changedAt: string,
  ) => TaskStatusContentChange;
  setEditorTaskPriority: (
    line: number,
    priority: string | null,
    taskStates: string[],
  ) => boolean;
  saveEditor: () => Promise<boolean>;
  toggleCheckbox: typeof toggleCheckbox;
  updateTaskStatus: typeof updateTaskStatus;
  updateTaskPriority: typeof updateTaskPriority;
  pushUndo: (operation: AppUndoMutationOperation) => void;
  isolateEditorHistory: () => void;
  refreshTasks: () => Promise<void>;
  refreshRightPane: () => Promise<void>;
  playDoneSound: (nextStatus: string, taskStates: string[], enabled: boolean) => void;
  now: () => Date;
};

const changed: MutationOutcome = { status: "changed", error: null };
const unchanged: MutationOutcome = { status: "unchanged", error: null };

const defaultDependencies: MutationOperationDependencies = {
  getEditorState: () => get(editorSessionStore),
  getTaskConfig: () => {
    const workspace = get(workspaceStore);
    return {
      taskStates: workspace.taskStates,
      taskDoneSoundEnabled: workspace.taskDoneSoundEnabled,
    };
  },
  toggleEditorCheckbox: (line) => editorSessionStore.toggleCheckboxLine(line),
  setEditorTaskStatus: (line, currentStatus, nextStatus, taskStates, changedAt) =>
    editorSessionStore.setTaskStatusLine(
      line,
      currentStatus,
      nextStatus,
      taskStates,
      changedAt,
    ),
  setEditorTaskPriority: (line, priority, taskStates) =>
    editorSessionStore.setTaskPriorityLine(line, priority, taskStates),
  saveEditor: () => editorSessionStore.save(),
  toggleCheckbox,
  updateTaskStatus,
  updateTaskPriority,
  pushUndo: (operation) => appUndoStore.push(operation),
  isolateEditorHistory: () => {
    window.dispatchEvent(new CustomEvent("logtext-editor-isolate-history"));
  },
  refreshTasks: () => taskStore.refresh(),
  refreshRightPane: () => rightPaneStore.refresh(),
  playDoneSound: playTaskDoneSound,
  now: () => new Date(),
};

export function createMutationOperations(
  dependencies: MutationOperationDependencies = defaultDependencies,
) {
  const activePaths = new Set<string>();

  return {
    hasPendingChanges() {
      return activePaths.size > 0;
    },
    async toggleCheckbox(
      path: string | null,
      line: number,
      previousChecked: boolean,
      sourceHash?: string,
    ): Promise<MutationOutcome> {
      if (!path) {
        return unchanged;
      }

      const guard = editorGuard(dependencies.getEditorState(), path, sourceHash, "changing this checkbox");
      if (guard) {
        return guard;
      }
      const mutationKey = beginFileMutation(activePaths, path);
      if (!mutationKey) {
        return failed(
          "Wait for the current file change to finish before changing this checkbox.",
        );
      }

      dependencies.isolateEditorHistory();
      try {
        const editor = dependencies.getEditorState();
        if (editor.path === path) {
          if (!dependencies.toggleEditorCheckbox(line)) {
            return failed(`Line ${line} is not a recognized checkbox item.`);
          }
          const edit = await saveEditorChange(editor, dependencies);
          if (!edit) {
            return failed(
              dependencies.getEditorState().error ?? "Checkbox change could not be saved.",
            );
          }
          dependencies.pushUndo({
            kind: "checkbox",
            edit,
            path,
            line,
            beforeChecked: previousChecked,
            afterChecked: !previousChecked,
          });
        } else {
          const result = await dependencies.toggleCheckbox(path, line, sourceHash);
          dependencies.pushUndo({
            kind: "checkbox",
            edit: result.edit,
            path: result.path,
            line: result.line,
            beforeChecked: previousChecked,
            afterChecked: result.checked,
          });
        }

        await refreshDerivedViews(dependencies);
        return changed;
      } catch (error) {
        await refreshDerivedViews(dependencies);
        return failed(`Could not change checkbox: ${toErrorMessage(error)}`);
      } finally {
        activePaths.delete(mutationKey);
        dependencies.isolateEditorHistory();
      }
    },

    async setTaskStatus(
      path: string | null,
      line: number,
      currentStatus: string,
      nextStatus: string,
      sourceHash?: string,
    ): Promise<MutationOutcome> {
      if (!path || !nextStatus || currentStatus === nextStatus) {
        return unchanged;
      }

      const guard = editorGuard(dependencies.getEditorState(), path, sourceHash, "changing this task status");
      if (guard) {
        return guard;
      }
      const mutationKey = beginFileMutation(activePaths, path);
      if (!mutationKey) {
        return failed(
          "Wait for the current file change to finish before changing this task status.",
        );
      }

      const { taskStates, taskDoneSoundEnabled } = dependencies.getTaskConfig();
      const changedAt = statusChangedAtTimestamp(dependencies.now());

      dependencies.isolateEditorHistory();
      try {
        const editor = dependencies.getEditorState();
        let operationPath = path;
        let operationLine = line;
        let edit: SourceEdit;
        if (editor.path === path) {
          const editorChange = dependencies.setEditorTaskStatus(
            line,
            currentStatus,
            nextStatus,
            taskStates,
            changedAt,
          );
          if (!editorChange.changed) {
            return failed(`Line ${line} is not a recognized task. Refresh tasks.`);
          }
          const saved = await saveEditorChange(editor, dependencies);
          if (!saved) {
            return failed(
              dependencies.getEditorState().error ?? "Task status could not be saved.",
            );
          }
          edit = saved;
        } else {
          const result = await dependencies.updateTaskStatus(
            path,
            line,
            currentStatus,
            nextStatus,
            changedAt,
            sourceHash,
          );
          operationPath = result.task.path;
          operationLine = result.task.line;
          edit = result.edit;
        }

        dependencies.pushUndo({
          kind: "task-status",
          path: operationPath,
          line: operationLine,
          edit,
        });
        dependencies.playDoneSound(nextStatus, taskStates, taskDoneSoundEnabled);
        await refreshDerivedViews(dependencies);
        return changed;
      } catch (error) {
        await refreshDerivedViews(dependencies);
        return failed(`Could not change task status: ${toErrorMessage(error)}`);
      } finally {
        activePaths.delete(mutationKey);
        dependencies.isolateEditorHistory();
      }
    },

    async setTaskPriority(
      path: string | null,
      line: number,
      currentPriority: string | null,
      nextPriority: string | null,
      sourceHash?: string,
    ): Promise<MutationOutcome> {
      if (!path || currentPriority === nextPriority) {
        return unchanged;
      }

      const guard = editorGuard(dependencies.getEditorState(), path, sourceHash, "changing this task priority");
      if (guard) {
        return guard;
      }
      const mutationKey = beginFileMutation(activePaths, path);
      if (!mutationKey) {
        return failed(
          "Wait for the current file change to finish before changing this task priority.",
        );
      }

      const { taskStates } = dependencies.getTaskConfig();

      dependencies.isolateEditorHistory();
      try {
        const editor = dependencies.getEditorState();
        let operationPath = path;
        let operationLine = line;
        let edit: SourceEdit;
        if (editor.path === path) {
          if (!dependencies.setEditorTaskPriority(line, nextPriority, taskStates)) {
            return failed(`Line ${line} is not a recognized task. Refresh tasks.`);
          }
          const saved = await saveEditorChange(editor, dependencies);
          if (!saved) {
            return failed(
              dependencies.getEditorState().error ?? "Task priority could not be saved.",
            );
          }
          edit = saved;
        } else {
          const result = await dependencies.updateTaskPriority(path, line, nextPriority, sourceHash);
          operationPath = result.task.path;
          operationLine = result.task.line;
          edit = result.edit;
        }

        dependencies.pushUndo({
          kind: "task-priority",
          path: operationPath,
          line: operationLine,
          edit,
        });
        await refreshDerivedViews(dependencies);
        return changed;
      } catch (error) {
        await refreshDerivedViews(dependencies);
        return failed(`Could not change task priority: ${toErrorMessage(error)}`);
      } finally {
        activePaths.delete(mutationKey);
        dependencies.isolateEditorHistory();
      }
    },
  };
}

async function saveEditorChange(
  before: MutationEditorState,
  dependencies: MutationOperationDependencies,
): Promise<SourceEdit | null> {
  const change = minimalTextChange(before.content, dependencies.getEditorState().content);
  if (!change || !before.contentHash || !(await dependencies.saveEditor())) {
    return null;
  }
  const afterHash = dependencies.getEditorState().contentHash;
  if (!afterHash) return null;
  return {
    from: change.from,
    before: before.content.slice(change.from, change.to),
    after: change.insert,
    beforeHash: before.contentHash,
    afterHash,
  };
}

function beginFileMutation(activePaths: Set<string>, path: string) {
  // The page model is case-insensitive and paths can originate on any supported
  // platform, so equivalent spellings must share one mutation lock.
  const key = path.replaceAll("\\", "/").toLowerCase();
  if (activePaths.has(key)) {
    return null;
  }
  activePaths.add(key);
  return key;
}

function editorGuard(
  editor: MutationEditorState,
  path: string,
  sourceHash: string | undefined,
  action: string,
): MutationOutcome | null {
  if (editor.path !== path) {
    return null;
  }
  if (sourceHash !== undefined && (editor.dirty || editor.contentHash !== sourceHash)) {
    return failed("The source changed. Save the editor and select the item again.");
  }
  if (!editor.saving && !editor.conflict) {
    return null;
  }

  return failed(`Wait for the current save or resolve the editor conflict before ${action}.`);
}

async function refreshDerivedViews(dependencies: MutationOperationDependencies) {
  await dependencies.refreshTasks();
  await dependencies.refreshRightPane();
}

function failed(error: string): MutationOutcome {
  return { status: "failed", error };
}

export const mutationOperations = createMutationOperations();
