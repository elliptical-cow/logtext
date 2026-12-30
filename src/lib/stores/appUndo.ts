/**
 * Application-level undo/redo for mutations performed outside direct typing.
 *
 * CodeMirror remains authoritative for editor history. This stack interleaves
 * editor markers with rendered task/checkbox operations so mixed undo sequences
 * preserve the order in which the user performed them.
 */

import { get, writable } from "svelte/store";
import { getPageView, savePage } from "../api.js";
import { toErrorMessage } from "../errors.js";
import type { SourceEdit } from "../types.js";
import { editorSessionStore } from "./editorSession.js";
import type { PathMapping } from "./navigationHistory.js";
import { rightPaneStore } from "./rightPane.js";
import { taskStore } from "./tasks.js";
import { workspaceStore } from "./workspace.js";

type EditorChangeOperation = {
  kind: "editor-change";
  path: string;
};

export type AppUndoMutationOperation = {
  path: string;
  line: number;
  edit: SourceEdit;
} & (
  | { kind: "checkbox"; beforeChecked: boolean; afterChecked: boolean }
  | { kind: "task-status" }
  | { kind: "task-priority" }
);

type AppUndoOperation = EditorChangeOperation | AppUndoMutationOperation;

type AppUndoState = {
  undoStack: AppUndoOperation[];
  redoStack: AppUndoOperation[];
  nextUndoLabel: string | null;
  nextRedoLabel: string | null;
  running: boolean;
  error: string | null;
};

type UndoEditorState = {
  path: string | null;
  content: string;
  contentHash: string | null;
  dirty: boolean;
  saving: boolean;
  conflict: boolean;
  error: string | null;
};

export type AppUndoDependencies = {
  getEditorState: () => UndoEditorState;
  requestEditorHistoryChange: (direction: "undo" | "redo") => Promise<boolean>;
  isolateEditorHistory: () => void;
  saveEditor: (content: string) => Promise<boolean>;
  getPageView: typeof getPageView;
  savePage: typeof savePage;
  refreshTasks: () => Promise<void>;
  refreshRightPane: () => Promise<void>;
};

const initialState: AppUndoState = {
  undoStack: [],
  redoStack: [],
  nextUndoLabel: null,
  nextRedoLabel: null,
  running: false,
  error: null,
};

const maxUndoActions = 50;

const defaultDependencies: AppUndoDependencies = {
  getEditorState: () => get(editorSessionStore),
  requestEditorHistoryChange,
  isolateEditorHistory: () => {
    window.dispatchEvent(new CustomEvent("logtext-editor-isolate-history"));
  },
  saveEditor: (content) => editorSessionStore.save(content),
  getPageView,
  savePage: (path, content, modifiedAt, hash) =>
    savePage(path, content, modifiedAt, hash, get(workspaceStore).root ?? undefined),
  refreshTasks: () => taskStore.refresh(),
  refreshRightPane: () => rightPaneStore.refresh(),
};

export function createAppUndoStore(dependencies: AppUndoDependencies = defaultDependencies) {
  const { subscribe, set, update } = writable<AppUndoState>(initialState);

  let generation = 0;
  let revision = 0;

  function append(operation: AppUndoOperation) {
    revision++;
    update((state) =>
      withLabels({
        ...state,
        undoStack: [...state.undoStack, operation].slice(-maxUndoActions),
        redoStack: [],
        error: null,
      }),
    );
  }

  async function applyLast(direction: "undo" | "redo") {
    const state = get({ subscribe });
    const source = direction === "undo" ? "undoStack" : "redoStack";
    const destination = direction === "undo" ? "redoStack" : "undoStack";
    const operation = state[source].at(-1);
    if (!operation || state.running) {
      return false;
    }

    const startedGeneration = generation;
    const startedRevision = revision;
    update((current) => ({ ...current, running: true, error: null }));
    try {
      await applyOperation(operation, direction, dependencies);
      if (startedGeneration !== generation) return false;

      update((current) => {
        const transfer = startedRevision === revision && current[source].includes(operation);
        return withLabels({
          ...current,
          [source]: current[source].filter((entry) => entry !== operation),
          [destination]: transfer
            ? [...current[destination], operation].slice(-maxUndoActions)
            : current[destination],
          running: false,
        });
      });
      return true;
    } catch (error) {
      if (startedGeneration === generation) {
        update((current) => ({ ...current, running: false, error: toErrorMessage(error) }));
      }
      return false;
    }
  }

  return {
    subscribe,
    clear() {
      generation++;
      set(initialState);
    },
    push(operation: AppUndoMutationOperation) {
      append(operation);
    },
    recordEditorChange(path: string | null) {
      if (path) append({ kind: "editor-change", path });
    },
    mapPaths(mapPath: PathMapping) {
      const remap = (stack: AppUndoOperation[]) => stack.flatMap((entry) => {
        const path = mapPath(entry.path);
        // CodeMirror resets its local history when the document path changes.
        if (!path || (entry.kind === "editor-change" && path !== entry.path)) return [];
        return [path === entry.path ? entry : { ...entry, path }];
      });
      update((state) => withLabels({
        ...state,
        undoStack: remap(state.undoStack),
        redoStack: remap(state.redoStack),
        error: null,
      }));
    },
    discardEditorHistory(path: string | null, reloaded = false) {
      const keep = (operation: AppUndoOperation) =>
        operation.path !== path || (!reloaded && operation.kind !== "editor-change");
      update((state) =>
        withLabels({
          ...state,
          undoStack: state.undoStack.filter(keep),
          redoStack: state.redoStack.filter(keep),
          error: null,
        }),
      );
    },
    undoLast: () => applyLast("undo"),
    redoLast: () => applyLast("redo"),
  };
}

function withLabels(state: AppUndoState): AppUndoState {
  return {
    ...state,
    nextUndoLabel: actionLabel(state.undoStack.at(-1) ?? null, "undo"),
    nextRedoLabel: actionLabel(state.redoStack.at(-1) ?? null, "redo"),
  };
}

function actionLabel(operation: AppUndoOperation | null, direction: "undo" | "redo") {
  if (!operation) {
    return null;
  }

  if (operation.kind === "editor-change") {
    return "Edit";
  }

  if (operation.kind === "checkbox") {
    const targetChecked = direction === "undo" ? operation.beforeChecked : operation.afterChecked;
    return targetChecked ? "Check" : "Uncheck";
  }

  if (operation.kind === "task-status") {
    return "Change Task State";
  }

  return "Change Task Priority";
}

async function applyOperation(
  operation: AppUndoOperation,
  direction: "undo" | "redo",
  dependencies: AppUndoDependencies,
) {
  if (operation.kind === "editor-change") {
    await applyEditorOperation(operation, direction, dependencies);
    return;
  }

  const editor = dependencies.getEditorState();
  if (editor.path === operation.path && (editor.saving || editor.conflict)) {
    throw new Error(
      "Wait for the current save or resolve the editor conflict before undoing this change.",
    );
  }

  dependencies.isolateEditorHistory();
  try {
    const { edit, path } = operation;
    const undo = direction === "undo";
    const expectedHash = undo ? edit.afterHash : edit.beforeHash;
    const expected = undo ? edit.after : edit.before;
    const replacement = undo ? edit.before : edit.after;
    const inEditor = editor.path === path;
    const disk = inEditor ? null : await dependencies.getPageView(path);
    const content = disk?.content ?? editor.content;
    const hash = disk?.sourceHash ?? editor.contentHash;
    const end = edit.from + expected.length;
    if (
      (inEditor && editor.dirty) ||
      hash !== expectedHash ||
      edit.from > content.length ||
      content.slice(edit.from, end) !== expected
    ) {
      throw new Error("The source changed. Refresh the view before undoing or redoing this edit.");
    }
    const updated = content.slice(0, edit.from) + replacement + content.slice(end);
    if (disk) {
      const result = await dependencies.savePage(
        path, updated, String(disk.page.modifiedAt), expectedHash,
      );
      if (result.status !== "saved") {
        throw new Error("The file changed on disk. Refresh the view.");
      }
    } else if (!(await dependencies.saveEditor(updated))) {
      throw new Error(dependencies.getEditorState().error ?? "Could not save the editor page.");
    }
    await dependencies.refreshTasks();
    await dependencies.refreshRightPane();
  } finally {
    dependencies.isolateEditorHistory();
  }
}

async function applyEditorOperation(
  operation: EditorChangeOperation,
  direction: "undo" | "redo",
  dependencies: AppUndoDependencies,
) {
  const editor = dependencies.getEditorState();
  if (editor.path !== operation.path) {
    throw new Error("Editor undo history for this file is no longer available.");
  }

  const changed = await dependencies.requestEditorHistoryChange(direction);
  if (!changed) {
    throw new Error(`No editor ${direction} is available for this file.`);
  }
}

function requestEditorHistoryChange(direction: "undo" | "redo") {
  return new Promise<boolean>((resolve) => {
    let responded = false;
    window.dispatchEvent(
      new CustomEvent(direction === "undo" ? "logtext-editor-undo" : "logtext-editor-redo", {
        detail: {
          respond(changed: boolean) {
            responded = true;
            resolve(changed);
          },
        },
      }),
    );

    queueMicrotask(() => {
      // Resolve deterministically when no mounted editor owns the event.
      if (!responded) {
        resolve(false);
      }
    });
  });
}

export const appUndoStore = createAppUndoStore();
