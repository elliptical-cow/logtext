import assert from "node:assert/strict";
import test from "node:test";

import { get } from "svelte/store";
import {
  createAppUndoStore,
  type AppUndoDependencies,
} from "../src/lib/stores/appUndo.js";
import { taskPriorityChange } from "../src/lib/taskKeywords.js";
import {
  restoreTaskStatusInContent,
  statusChangedAtSourceInContent,
} from "../src/lib/taskStatusChanges.js";
import type { TaskItem } from "../src/lib/types.js";

type EditorState = ReturnType<AppUndoDependencies["getEditorState"]>;

function baseHarness(editor: EditorState) {
  const calls: string[] = [];
  const disk = new Map<string, string>();

  const dependencies: AppUndoDependencies = {
    getEditorState: () => editor,
    getTaskStates: () => ["TODO", "WAITING", "DONE"],
    requestEditorHistoryChange: async (direction) => {
      calls.push(`editor:${direction}`);
      return true;
    },
    isolateEditorHistory: () => {
      calls.push("isolate");
    },
    setEditorCheckboxLine: (_line, checked) => {
      calls.push(`checkbox:${checked}`);
      editor.content = editor.content.replace(/\[[ xX]\]/, checked ? "[x]" : "[ ]");
      return true;
    },
    restoreEditorTaskStatusLine: (
      line,
      currentStatus,
      nextStatus,
      taskStates,
      statusChangedAtSource,
    ) => {
      calls.push(`status:${currentStatus}->${nextStatus}`);
      const result = restoreTaskStatusInContent(
        editor.content,
        line,
        currentStatus,
        nextStatus,
        taskStates,
        statusChangedAtSource,
      );
      editor.content = result.content;
      return result;
    },
    setEditorTaskPriorityLine: (_line, priority, taskStates) => {
      calls.push(`priority:${priority ?? "none"}`);
      const change = taskPriorityChange(editor.content, 0, priority, taskStates);
      if (!change) {
        return false;
      }
      editor.content = `${editor.content.slice(0, change.from)}${change.insert}${editor.content.slice(change.to)}`;
      return true;
    },
    saveEditor: async () => {
      calls.push("save");
      return true;
    },
    getPageView: async (path) => ({
      sourceHash: "fixture",
      page: { path, title: path, key: path.toLowerCase(), exists: true, modifiedAt: 0 },
      content: disk.get(path) ?? "",
      backlinks: [],
      diagnostics: [],
    }),
    toggleCheckbox: async (path, line) => {
      const content = disk.get(path) ?? "";
      const checked = !/\[x\]/i.test(content);
      disk.set(path, content.replace(/\[[ xX]\]/, checked ? "[x]" : "[ ]"));
      calls.push(`disk-checkbox:${checked}`);
      return { path, line, checked, sourceHash: "fixture" };
    },
    restoreTaskStatus: async (
      path,
      line,
      currentStatus,
      nextStatus,
      expectedStatusChangedAtSource,
      statusChangedAtSource,
    ) => {
      const content = disk.get(path) ?? "";
      assert.equal(
        statusChangedAtSourceInContent(content, line),
        expectedStatusChangedAtSource,
      );
      const result = restoreTaskStatusInContent(
        content,
        line,
        currentStatus,
        nextStatus,
        ["TODO", "WAITING", "DONE"],
        statusChangedAtSource,
      );
      disk.set(path, result.content);
      calls.push(`disk-status:${currentStatus}->${nextStatus}`);
      return {
        task: task(path, line, nextStatus, priorityFromContent(disk.get(path) ?? "")),
        previousStatusChangedAtSource: result.previousStatusChangedAtSource,
        statusChangedAtSource: result.statusChangedAtSource ?? "",
      };
    },
    updateTaskPriority: async (path, line, priority) => {
      const content = disk.get(path) ?? "";
      const change = taskPriorityChange(content, 0, priority, ["TODO", "WAITING", "DONE"]);
      if (change) {
        disk.set(path, `${content.slice(0, change.from)}${change.insert}${content.slice(change.to)}`);
      }
      calls.push(`disk-priority:${priority ?? "none"}`);
      return { task: task(path, line, statusFromContent(disk.get(path) ?? ""), priority) };
    },
    refreshTasks: async () => {
      calls.push("refresh-tasks");
    },
    refreshRightPane: async () => {
      calls.push("refresh-right");
    },
  };

  return { calls, dependencies, disk };
}

function editorState(path: string | null, content: string): EditorState {
  return {
    path,
    content,
    dirty: false,
    saving: false,
    conflict: false,
    error: null,
  };
}

test("undoes and redoes editor, right-pane checkbox, editor in strict order", async () => {
  const editor = editorState("Inbox.md", "- [x] Checkbox");
  const { calls, dependencies } = baseHarness(editor);
  const store = createAppUndoStore(dependencies);

  store.recordEditorChange("Inbox.md");
  store.push({
    kind: "checkbox",
    path: "Inbox.md",
    line: 1,
    beforeChecked: false,
    afterChecked: true,
  });
  store.recordEditorChange("Inbox.md");

  assert.equal(await store.undoLast(), true);
  assert.equal(await store.undoLast(), true);
  assert.equal(await store.undoLast(), true);
  assert.equal(await store.redoLast(), true);
  assert.equal(await store.redoLast(), true);
  assert.equal(await store.redoLast(), true);

  assert.deepEqual(calls, [
    "editor:undo",
    "isolate",
    "checkbox:false",
    "save",
    "refresh-tasks",
    "refresh-right",
    "isolate",
    "editor:undo",
    "editor:redo",
    "isolate",
    "checkbox:true",
    "save",
    "refresh-tasks",
    "refresh-right",
    "isolate",
    "editor:redo",
  ]);
  assert.equal(get(store).nextUndoLabel, "Edit");
  assert.equal(get(store).nextRedoLabel, null);
});

test("routes status and priority undo through an open editor page", async () => {
  const editor = editorState(
    "Inbox.md",
    "- DONE [#B] Item\n  - status-changed-at:: 2026-09-16T12:32:18Z",
  );
  const { calls, dependencies } = baseHarness(editor);
  const store = createAppUndoStore(dependencies);

  store.push({
    kind: "task-status",
    path: "Inbox.md",
    line: 1,
    beforeStatus: "TODO",
    afterStatus: "DONE",
    beforeStatusChangedAtSource: "status-changed-at:: 2026-09-15T08:00:00Z",
    afterStatusChangedAtSource: "status-changed-at:: 2026-09-16T12:32:18Z",
  });
  store.push({
    kind: "task-priority",
    path: "Inbox.md",
    line: 1,
    beforePriority: "A",
    afterPriority: "B",
  });

  assert.equal(await store.undoLast(), true);
  assert.equal(await store.undoLast(), true);
  assert.equal(
    editor.content,
    "- TODO [#A] Item\n  - status-changed-at:: 2026-09-15T08:00:00Z",
  );
  assert.equal(await store.redoLast(), true);
  assert.equal(await store.redoLast(), true);
  assert.equal(
    editor.content,
    "- DONE [#B] Item\n  - status-changed-at:: 2026-09-16T12:32:18Z",
  );
  assert.deepEqual(
    calls.filter((call) => call.startsWith("status:") || call.startsWith("priority:")),
    ["priority:A", "status:DONE->TODO", "status:TODO->DONE", "priority:B"],
  );
});

test("disk reload drops only the replaced page's editor and mutation history", async () => {
  const { dependencies } = baseHarness(editorState("Inbox.md", "- [x] Item"));
  const store = createAppUndoStore(dependencies);
  const checkbox = {
    kind: "checkbox" as const, path: "Inbox.md", line: 1,
    beforeChecked: false, afterChecked: true,
  };
  store.push({ ...checkbox, path: "Other.md" });
  store.push(checkbox);
  store.recordEditorChange("Inbox.md");
  await store.undoLast();
  assert.equal(get(store).redoStack.length, 1);
  store.discardEditorHistory("Inbox.md", true);
  assert.deepEqual(get(store).undoStack, [{ ...checkbox, path: "Other.md" }]);
  assert.deepEqual(get(store).redoStack, []);
});

test("records each CodeMirror history group supplied by the editor", () => {
  const editor = editorState("Inbox.md", "Text");
  const { dependencies } = baseHarness(editor);
  const store = createAppUndoStore(dependencies);

  store.recordEditorChange("Inbox.md");
  store.recordEditorChange("Inbox.md");

  assert.equal(get(store).undoStack.length, 2);
  assert.equal(get(store).nextUndoLabel, "Edit");
});

test("keeps task-overview and backlink task changes in one disk-backed history", async () => {
  const editor = editorState("Other.md", "- TODO Other");
  const { calls, dependencies, disk } = baseHarness(editor);
  const store = createAppUndoStore(dependencies);
  disk.set(
    "Tasks.md",
    "- DONE [#B] Shared task\n  - status-changed-at:: 2026-09-16T12:32:18Z",
  );

  const taskOverviewStatusChange = {
    kind: "task-status" as const,
    path: "Tasks.md",
    line: 1,
    beforeStatus: "TODO",
    afterStatus: "DONE",
    beforeStatusChangedAtSource: null,
    afterStatusChangedAtSource: "status-changed-at:: 2026-09-16T12:32:18Z",
  };
  const backlinkPriorityChange = {
    kind: "task-priority" as const,
    path: "Tasks.md",
    line: 1,
    beforePriority: "A",
    afterPriority: "B",
  };
  store.push(taskOverviewStatusChange);
  store.push(backlinkPriorityChange);

  assert.equal(await store.undoLast(), true);
  assert.equal(await store.undoLast(), true);
  assert.equal(disk.get("Tasks.md"), "- TODO [#A] Shared task");
  assert.equal(await store.redoLast(), true);
  assert.equal(await store.redoLast(), true);
  assert.equal(
    disk.get("Tasks.md"),
    "- DONE [#B] Shared task\n  - status-changed-at:: 2026-09-16T12:32:18Z",
  );
  assert.deepEqual(
    calls.filter((call) => call.startsWith("disk-")),
    [
      "disk-priority:A",
      "disk-status:DONE->TODO",
      "disk-status:TODO->DONE",
      "disk-priority:B",
    ],
  );
});

test("removes inserted status metadata on undo so earlier task lines stay valid", async () => {
  const editor = editorState("Other.md", "- TODO Other");
  const { dependencies, disk } = baseHarness(editor);
  const store = createAppUndoStore(dependencies);
  disk.set(
    "Tasks.md",
    [
      "- DONE First",
      "  - status-changed-at:: 2026-09-16T12:32:18Z",
      "- DONE Second",
      "  - status-changed-at:: 2026-09-16T12:31:00Z",
    ].join("\n"),
  );

  store.push({
    kind: "task-status",
    path: "Tasks.md",
    line: 2,
    beforeStatus: "TODO",
    afterStatus: "DONE",
    beforeStatusChangedAtSource: null,
    afterStatusChangedAtSource: "status-changed-at:: 2026-09-16T12:31:00Z",
  });
  store.push({
    kind: "task-status",
    path: "Tasks.md",
    line: 1,
    beforeStatus: "TODO",
    afterStatus: "DONE",
    beforeStatusChangedAtSource: null,
    afterStatusChangedAtSource: "status-changed-at:: 2026-09-16T12:32:18Z",
  });

  assert.equal(await store.undoLast(), true);
  assert.equal(
    disk.get("Tasks.md"),
    "- TODO First\n- DONE Second\n  - status-changed-at:: 2026-09-16T12:31:00Z",
  );
  assert.equal(await store.undoLast(), true);
  assert.equal(disk.get("Tasks.md"), "- TODO First\n- TODO Second");
});

test("keeps undo pending when editor task metadata changed independently", async () => {
  const editor = editorState(
    "Inbox.md",
    "- DONE Item\n  - status-changed-at:: manually changed",
  );
  const { dependencies } = baseHarness(editor);
  const store = createAppUndoStore(dependencies);
  store.push({
    kind: "task-status",
    path: "Inbox.md",
    line: 1,
    beforeStatus: "TODO",
    afterStatus: "DONE",
    beforeStatusChangedAtSource: null,
    afterStatusChangedAtSource: "status-changed-at:: 2026-09-16T12:32:18Z",
  });

  assert.equal(await store.undoLast(), false);
  assert.equal(
    editor.content,
    "- DONE Item\n  - status-changed-at:: manually changed",
  );
  assert.equal(get(store).undoStack.length, 1);
  assert.equal(get(store).error, "Task status metadata changed. Refresh tasks.");
});

test("keeps undo pending when disk task metadata changed independently", async () => {
  const editor = editorState("Other.md", "- TODO Other");
  const { dependencies, disk } = baseHarness(editor);
  const store = createAppUndoStore(dependencies);
  disk.set("Tasks.md", "- DONE Item\n  - status-changed-at:: manually changed");
  store.push({
    kind: "task-status",
    path: "Tasks.md",
    line: 1,
    beforeStatus: "TODO",
    afterStatus: "DONE",
    beforeStatusChangedAtSource: null,
    afterStatusChangedAtSource: "status-changed-at:: 2026-09-16T12:32:18Z",
  });

  assert.equal(await store.undoLast(), false);
  assert.equal(disk.get("Tasks.md"), "- DONE Item\n  - status-changed-at:: manually changed");
  assert.equal(get(store).undoStack.length, 1);
});

test("keeps a failed operation on the undo stack and reports the save error", async () => {
  const editor = editorState("Inbox.md", "- [x] Checkbox");
  editor.error = "File changed on disk.";
  const { dependencies } = baseHarness(editor);
  dependencies.saveEditor = async () => false;
  const store = createAppUndoStore(dependencies);
  store.push({
    kind: "checkbox",
    path: "Inbox.md",
    line: 1,
    beforeChecked: false,
    afterChecked: true,
  });

  assert.equal(await store.undoLast(), false);
  assert.equal(get(store).undoStack.length, 1);
  assert.equal(get(store).redoStack.length, 0);
  assert.equal(get(store).nextUndoLabel, "Uncheck");
  assert.equal(get(store).error, "File changed on disk.");
});

test("does not apply a rendered mutation while its editor page is saving", async () => {
  const editor = editorState("Inbox.md", "- [x] Checkbox");
  editor.saving = true;
  const { calls, dependencies } = baseHarness(editor);
  const store = createAppUndoStore(dependencies);
  store.push({
    kind: "checkbox",
    path: "Inbox.md",
    line: 1,
    beforeChecked: false,
    afterChecked: true,
  });

  assert.equal(await store.undoLast(), false);
  assert.deepEqual(calls, []);
  assert.equal(get(store).undoStack.length, 1);
  assert.match(get(store).error ?? "", /current save/);
});

function task(path: string, line: number, status: string, priority: string | null): TaskItem {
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
    text: "Shared task",
    markdown: `- ${status} Shared task`,
  };
}

function statusFromContent(content: string) {
  return ["TODO", "WAITING", "DONE"].find((status) => content.includes(status)) ?? "TODO";
}

function priorityFromContent(content: string) {
  return /\[#([^\]]+)\]/.exec(content)?.[1] ?? null;
}
