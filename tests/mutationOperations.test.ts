import assert from "node:assert/strict";
import test from "node:test";

import {
  createMutationOperations,
  type MutationOperationDependencies,
} from "../src/lib/stores/mutationOperations.js";
import type { AppUndoMutationOperation } from "../src/lib/stores/appUndo.js";
import type { UpdateTaskStatusResult } from "../src/lib/types.js";

const edit = { from: 0, before: "a", after: "b", beforeHash: "old", afterHash: "new" };

type EditorState = ReturnType<MutationOperationDependencies["getEditorState"]>;

function harness(editor: EditorState) {
  const calls: string[] = [];
  const undoOperations: AppUndoMutationOperation[] = [];

  const dependencies: MutationOperationDependencies = {
    getEditorState: () => ({ ...editor }),
    getTaskConfig: () => ({
      taskStates: ["TODO", "WAITING", "DONE"],
      taskDoneSoundEnabled: true,
    }),
    toggleEditorCheckbox: (line) => {
      editor.content = "b";
      calls.push(`editor-checkbox:${line}`);
      return true;
    },
    setEditorTaskStatus: (line, currentStatus, nextStatus, _taskStates, changedAt) => {
      editor.content = "b";
      calls.push(`editor-status:${line}:${currentStatus}->${nextStatus}:${changedAt}`);
      return {
        changed: true,
        content: "",
        changes: [],
        previousStatusChangedAtSource: null,
        statusChangedAtSource: `status-changed-at:: ${changedAt}`,
      };
    },
    setEditorTaskPriority: (line, priority) => {
      editor.content = "b";
      calls.push(`editor-priority:${line}:${priority ?? "none"}`);
      return true;
    },
    saveEditor: async () => {
      editor.contentHash = "new";
      calls.push("save");
      return editor.contentHash;
    },
    toggleCheckbox: async (path, line) => {
      calls.push(`disk-checkbox:${path}:${line}`);
      return { edit, path, line, checked: true, sourceHash: "fixture" };
    },
    updateTaskStatus: async (path, line, currentStatus, nextStatus, changedAt) => {
      calls.push(`disk-status:${path}:${line}:${currentStatus}->${nextStatus}:${changedAt}`);
      return {
        edit,
        task: task(path, line, nextStatus, null),
        previousStatusChangedAtSource: null,
        statusChangedAtSource: `status-changed-at:: ${changedAt}`,
      };
    },
    updateTaskPriority: async (path, line, priority) => {
      calls.push(`disk-priority:${path}:${line}:${priority ?? "none"}`);
      return { edit, task: task(path, line, "TODO", priority) };
    },
    pushUndo: (operation) => {
      calls.push(`undo:${operation.kind}`);
      undoOperations.push(operation);
    },
    isolateEditorHistory: () => {
      calls.push("isolate");
    },
    refreshTasks: async () => {
      calls.push("refresh-tasks");
    },
    refreshRightPane: async () => {
      calls.push("refresh-right");
    },
    playDoneSound: (status, taskStates, enabled) => {
      calls.push(`sound:${status}:${taskStates.at(-1)}:${enabled}`);
    },
    now: () => new Date("2026-09-16T12:32:18Z"),
  };

  return { calls, dependencies, undoOperations };
}

function editorState(path: string | null): EditorState {
  return {
    path,
    content: "a",
    contentHash: "old",
    dirty: false,
    saving: false,
    conflict: false,
    error: null,
  };
}

test("refuses a stale rendered target before editing or recording undo", async () => {
  const editor = editorState("Inbox.md");
  editor.contentHash = "saved";
  editor.dirty = true;
  const { calls, dependencies, undoOperations } = harness(editor);
  const operations = createMutationOperations(dependencies);
  assert.equal((await operations.toggleCheckbox("Inbox.md", 2, false, "saved")).status, "failed");
  editor.dirty = false;
  assert.equal((await operations.setTaskStatus("Inbox.md", 2, "TODO", "DONE", "old")).status, "failed");
  assert.equal((await operations.setTaskPriority("Inbox.md", 2, null, "A", "old")).status, "failed");
  assert.deepEqual(calls, []);
  assert.deepEqual(undoOperations, []);
});

test("coordinates an editor-backed checkbox change in one operation", async () => {
  const editor = editorState("Inbox.md");
  editor.dirty = true;
  const { calls, dependencies, undoOperations } = harness(editor);
  const operations = createMutationOperations(dependencies);

  const outcome = await operations.toggleCheckbox("Inbox.md", 4, false);

  assert.deepEqual(outcome, { status: "changed", error: null });
  assert.deepEqual(calls, [
    "isolate",
    "editor-checkbox:4",
    "save",
    "undo:checkbox",
    "refresh-tasks",
    "refresh-right",
    "isolate",
  ]);
  assert.deepEqual(undoOperations, [
    {
      kind: "checkbox",
      path: "Inbox.md",
      line: 4,
      edit,
      beforeChecked: false,
      afterChecked: true,
    },
  ]);
});

test("records the saved snapshot hash even if the editor advances before undo is recorded", async () => {
  const editor = editorState("Inbox.md");
  const { dependencies, undoOperations } = harness(editor);
  dependencies.saveEditor = async () => {
    editor.content = "later edit";
    editor.contentHash = "later hash";
    return "new";
  };
  await createMutationOperations(dependencies).toggleCheckbox("Inbox.md", 1, false, "old");
  assert.deepEqual(undoOperations[0].edit, edit);
});

test("routes disk-backed status and priority changes through the same policy", async () => {
  const editor = editorState("Other.md");
  const { calls, dependencies, undoOperations } = harness(editor);
  const operations = createMutationOperations(dependencies);

  assert.deepEqual(
    await operations.setTaskStatus("Tasks.md", 2, "TODO", "DONE"),
    { status: "changed", error: null },
  );
  assert.deepEqual(
    await operations.setTaskPriority("Tasks.md", 2, null, "A"),
    { status: "changed", error: null },
  );

  assert.deepEqual(calls, [
    "isolate",
    "disk-status:Tasks.md:2:TODO->DONE:2026-09-16T12:32:18Z",
    "undo:task-status",
    "sound:DONE:DONE:true",
    "refresh-tasks",
    "refresh-right",
    "isolate",
    "isolate",
    "disk-priority:Tasks.md:2:A",
    "undo:task-priority",
    "refresh-tasks",
    "refresh-right",
    "isolate",
  ]);
  assert.equal(undoOperations.length, 2);
});

test("records the canonical task location returned by the backend", async () => {
  const editor = editorState(null);
  const { dependencies, undoOperations } = harness(editor);
  dependencies.updateTaskStatus = async (_path, _line, _currentStatus, nextStatus) => ({
    edit,
    task: task("tasks/Inbox.md", 5, nextStatus, null),
    previousStatusChangedAtSource: null,
    statusChangedAtSource: "status-changed-at:: 2026-09-16T12:32:18Z",
  });
  const operations = createMutationOperations(dependencies);

  await operations.setTaskStatus("Tasks/inbox.md", 4, "TODO", "DONE");

  assert.deepEqual(undoOperations, [
    {
      kind: "task-status",
      path: "tasks/Inbox.md",
      line: 5,
      edit,
    },
  ]);
});

test("rejects rendered mutations while the target editor page has a conflict", async () => {
  const editor = editorState("Inbox.md");
  editor.dirty = true;
  editor.conflict = true;
  const { calls, dependencies, undoOperations } = harness(editor);
  const operations = createMutationOperations(dependencies);

  const outcome = await operations.setTaskStatus("Inbox.md", 3, "TODO", "DONE");

  assert.deepEqual(outcome, {
    status: "failed",
    error:
      "Wait for the current save or resolve the editor conflict before changing this task status.",
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(undoOperations, []);
});

test("does not report success, record undo, refresh, or play sound after a failed save", async () => {
  const editor = editorState("Inbox.md");
  const { calls, dependencies, undoOperations } = harness(editor);
  dependencies.saveEditor = async () => {
    calls.push("save");
    editor.error = "File changed on disk.";
    return null;
  };
  const operations = createMutationOperations(dependencies);

  const outcome = await operations.setTaskStatus("Inbox.md", 3, "TODO", "DONE");

  assert.deepEqual(outcome, { status: "failed", error: "File changed on disk." });
  assert.deepEqual(calls, [
    "isolate",
    "editor-status:3:TODO->DONE:2026-09-16T12:32:18Z",
    "save",
    "isolate",
  ]);
  assert.deepEqual(undoOperations, []);
});

test("returns a contextual failure when a disk mutation is rejected", async () => {
  const editor = editorState(null);
  const { calls, dependencies, undoOperations } = harness(editor);
  dependencies.updateTaskPriority = async () => {
    throw new Error("line changed externally");
  };
  const operations = createMutationOperations(dependencies);

  const outcome = await operations.setTaskPriority("Tasks.md", 8, "A", "B");

  assert.deepEqual(outcome, {
    status: "failed",
    error: "Could not change task priority: line changed externally",
  });
  assert.deepEqual(calls, ["isolate", "refresh-tasks", "refresh-right", "isolate"]);
  assert.deepEqual(undoOperations, []);
});

test("serializes rendered mutations for the same file", async () => {
  const editor = editorState(null);
  const { dependencies } = harness(editor);
  let finishStatusChange!: (result: UpdateTaskStatusResult) => void;
  dependencies.updateTaskStatus = () =>
    new Promise((resolve) => {
      finishStatusChange = resolve;
    });
  const operations = createMutationOperations(dependencies);

  const statusChange = operations.setTaskStatus("Tasks.md", 1, "TODO", "DONE");
  const overlappingPriorityChange = await operations.setTaskPriority(
    "tasks.md",
    3,
    null,
    "A",
  );

  assert.deepEqual(overlappingPriorityChange, {
    status: "failed",
    error: "Wait for the current file change to finish before changing this task priority.",
  });

  finishStatusChange({
    edit,
    task: task("Tasks.md", 1, "DONE", null),
    previousStatusChangedAtSource: null,
    statusChangedAtSource: "status-changed-at:: 2026-09-16T12:32:18Z",
  });
  assert.deepEqual(await statusChange, { status: "changed", error: null });
  assert.deepEqual(
    await operations.setTaskPriority("Tasks.md", 3, null, "A"),
    { status: "changed", error: null },
  );
});

test("treats requests without an actual state transition as unchanged", async () => {
  const editor = editorState(null);
  const { calls, dependencies } = harness(editor);
  const operations = createMutationOperations(dependencies);

  assert.deepEqual(await operations.toggleCheckbox(null, 1, false), {
    status: "unchanged",
    error: null,
  });
  assert.deepEqual(await operations.setTaskStatus("Tasks.md", 1, "TODO", "TODO"), {
    status: "unchanged",
    error: null,
  });
  assert.deepEqual(await operations.setTaskPriority("Tasks.md", 1, "A", "A"), {
    status: "unchanged",
    error: null,
  });
  assert.deepEqual(calls, []);
});

function task(path: string, line: number, status: string, priority: string | null) {
  return {
    path,
    title: path,
    line,
    status,
    priority,
    sourceHash: "fixture",
    sourceHeadings: [],
    parentBlocks: [],
    linkedPages: [],
    attributes: [],
    text: "Task",
    markdown: `- ${status} Task`,
  };
}
