import assert from "node:assert/strict";
import test from "node:test";

import { get } from "svelte/store";
import {
  createAppUndoStore,
  type AppUndoDependencies,
} from "../src/lib/stores/appUndo.js";
type EditorState = ReturnType<AppUndoDependencies["getEditorState"]>;

function baseHarness(editor: EditorState) {
  const calls: string[] = [];
  const disk = new Map<string, string>();

  const dependencies: AppUndoDependencies = {
    getEditorState: () => editor,
    requestEditorHistoryChange: async (direction) => {
      calls.push(`editor:${direction}`);
      return true;
    },
    isolateEditorHistory: () => {
      calls.push("isolate");
    },
    saveEditor: async (content) => {
      calls.push("save");
      editor.content = content;
      editor.contentHash = content;
      return true;
    },
    getPageView: async (path) => ({
      sourceHash: disk.get(path) ?? "",
      page: { path, title: path, key: path.toLowerCase(), exists: true, modifiedAt: 0 },
      content: disk.get(path) ?? "",
      backlinks: [],
      diagnostics: [],
    }),
    savePage: async (path, content, modifiedAt, expectedHash) => {
      assert.equal(disk.get(path), expectedHash);
      disk.set(path, content);
      calls.push("disk-save");
      return { status: "saved", path, contentHash: content, modifiedAt };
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
    contentHash: content,
    dirty: false,
    saving: false,
    conflict: false,
    error: null,
  };
}

function edit(before: string, after: string) {
  return { from: 0, before, after, beforeHash: before, afterHash: after };
}

function pendingChange() {
  let finish!: (changed: boolean) => void;
  const result = new Promise<boolean>((resolve) => { finish = resolve; });
  return { result, finish };
}

for (const direction of ["undo", "redo"] as const) {
  test(`keeps newer changes and invalidates redo during ${direction}`, async () => {
    const { dependencies } = baseHarness(editorState("Inbox.md", "Text"));
    const store = createAppUndoStore(dependencies);
    store.recordEditorChange("Inbox.md");
    if (direction === "redo") await store.undoLast();
    const change = pendingChange();
    dependencies.requestEditorHistoryChange = () => change.result;
    const pending = direction === "undo" ? store.undoLast() : store.redoLast();
    store.recordEditorChange("Other.md");
    store.push({ kind: "task-status", path: "Tasks.md", line: 1, edit: edit("TODO", "DONE") });
    change.finish(true);
    assert.equal(await pending, true);
    assert.deepEqual(get(store).undoStack.map(({ path }) => path), ["Other.md", "Tasks.md"]);
    assert.deepEqual(get(store).redoStack, []);
    assert.equal(get(store).nextUndoLabel, "Change Task State");
    assert.equal(get(store).nextRedoLabel, null);
  });
}

for (const changed of [true, false]) {
  test(`clear isolates the next operation from an old completion (${changed})`, async () => {
    const { dependencies } = baseHarness(editorState("Inbox.md", "Text"));
    const store = createAppUndoStore(dependencies);
    const previous = pendingChange();
    dependencies.requestEditorHistoryChange = () => previous.result;
    store.recordEditorChange("Inbox.md");
    const stale = store.undoLast();
    store.clear();
    const current = pendingChange();
    dependencies.requestEditorHistoryChange = () => current.result;
    store.recordEditorChange("Inbox.md");
    const active = store.undoLast();
    previous.finish(changed);
    assert.equal(await stale, false);
    assert.equal(get(store).running, true);
    assert.equal(get(store).error, null);
    assert.equal(get(store).nextUndoLabel, "Edit");
    current.finish(true);
    assert.equal(await active, true);
    assert.equal(get(store).nextRedoLabel, "Edit");
  });
}

test("undoes and redoes editor, right-pane checkbox, editor in strict order", async () => {
  const editor = editorState("Inbox.md", "- [x] Checkbox");
  const { calls, dependencies } = baseHarness(editor);
  const store = createAppUndoStore(dependencies);

  store.recordEditorChange("Inbox.md");
  store.push({
    kind: "checkbox",
    edit: edit("- [ ] Checkbox", "- [x] Checkbox"),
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
    "save",
    "refresh-tasks",
    "refresh-right",
    "isolate",
    "editor:undo",
    "editor:redo",
    "isolate",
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

  const middle = "- DONE [#A] Item\n  - status-changed-at:: 2026-09-16T12:32:18Z";
  const original = "- TODO [#A] Item\n  - status-changed-at:: 2026-09-15T08:00:00Z";
  store.push({ kind: "task-status", path: "Inbox.md", line: 1, edit: edit(original, middle) });
  store.push({ kind: "task-priority", path: "Inbox.md", line: 1, edit: edit(middle, editor.content) });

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
  assert.equal(calls.filter((call) => call === "save").length, 4);
});

test("renaming a page drops obsolete CodeMirror markers and keeps rendered edits", () => {
  const { dependencies } = baseHarness(editorState("Inbox.md", "Text"));
  const store = createAppUndoStore(dependencies);
  const operation = {
    kind: "task-status" as const, path: "Inbox.md", line: 1, edit: edit("TODO", "DONE"),
  };
  store.push(operation);
  store.recordEditorChange("Inbox.md");
  store.mapPaths((path) => path === "Inbox.md" ? "Notes.md" : path);
  assert.deepEqual(get(store).undoStack, [{ ...operation, path: "Notes.md" }]);
  assert.equal(get(store).nextUndoLabel, "Change Task State");
});

test("deleting a page removes only its undo and redo entries", async () => {
  const { dependencies } = baseHarness(editorState("Inbox.md", "Text"));
  const store = createAppUndoStore(dependencies);
  store.recordEditorChange("Other.md");
  store.recordEditorChange("Inbox.md");
  await store.undoLast();
  store.mapPaths((path) => path === "Inbox.md" ? null : path);
  assert.deepEqual(get(store).undoStack.map(({ path }) => path), ["Other.md"]);
  assert.equal(get(store).nextRedoLabel, null);
});

test("disk reload drops only the replaced page's editor and mutation history", async () => {
  const { dependencies } = baseHarness(editorState("Inbox.md", "- [x] Item"));
  const store = createAppUndoStore(dependencies);
  const checkbox = {
    kind: "checkbox" as const, edit: edit("- [ ] Item", "- [x] Item"), path: "Inbox.md", line: 1,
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

  const middle = "- DONE [#A] Shared task\n  - status-changed-at:: 2026-09-16T12:32:18Z";
  store.push({ kind: "task-status", path: "Tasks.md", line: 1, edit: edit("- TODO [#A] Shared task", middle) });
  store.push({ kind: "task-priority", path: "Tasks.md", line: 1, edit: edit(middle, disk.get("Tasks.md")!) });

  assert.equal(await store.undoLast(), true);
  assert.equal(await store.undoLast(), true);
  assert.equal(disk.get("Tasks.md"), "- TODO [#A] Shared task");
  assert.equal(await store.redoLast(), true);
  assert.equal(await store.redoLast(), true);
  assert.equal(
    disk.get("Tasks.md"),
    "- DONE [#B] Shared task\n  - status-changed-at:: 2026-09-16T12:32:18Z",
  );
  assert.equal(calls.filter((call) => call === "disk-save").length, 4);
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

  const middle = "- TODO First\n- DONE Second\n  - status-changed-at:: 2026-09-16T12:31:00Z";
  store.push({ kind: "task-status", path: "Tasks.md", line: 2, edit: edit("- TODO First\n- TODO Second", middle) });
  store.push({ kind: "task-status", path: "Tasks.md", line: 1, edit: edit(middle, disk.get("Tasks.md")!) });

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
    edit: edit("- TODO Item", "- DONE Item\n  - status-changed-at:: 2026-09-16T12:32:18Z"),
  });

  assert.equal(await store.undoLast(), false);
  assert.equal(
    editor.content,
    "- DONE Item\n  - status-changed-at:: manually changed",
  );
  assert.equal(get(store).undoStack.length, 1);
  assert.match(get(store).error ?? "", /source changed/);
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
    edit: edit("- TODO Item", "- DONE Item\n  - status-changed-at:: 2026-09-16T12:32:18Z"),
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
    edit: edit("- [ ] Checkbox", "- [x] Checkbox"),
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
    edit: edit("- [ ] Checkbox", "- [x] Checkbox"),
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

test("restores exact text across editor and disk with CRLF and UTF-16 offsets", async () => {
  const prefix = "# 📌\r\n";
  const original = prefix + "TODO[#A] Item\r\n";
  const middle = prefix + "TODO Item\r\n";
  const final = prefix + "- DONE Item\r\n  - status-changed-at:: 2026-09-16T12:32:18Z\r\n";
  const editor = editorState("Inbox.md", final);
  const { dependencies, disk } = baseHarness(editor);
  const store = createAppUndoStore(dependencies);
  store.push({
    kind: "task-priority", path: "Inbox.md", line: 2,
    edit: { from: prefix.length + 4, before: "[#A]", after: "", beforeHash: original, afterHash: middle },
  });
  store.push({
    kind: "task-status", path: "Inbox.md", line: 2,
    edit: { ...edit(middle, final), from: prefix.length, before: middle.slice(prefix.length), after: final.slice(prefix.length) },
  });
  assert.equal(await store.undoLast(), true);
  assert.equal(editor.content, middle);
  disk.set("Inbox.md", middle);
  editor.path = null;
  assert.equal(await store.undoLast(), true);
  assert.equal(disk.get("Inbox.md"), original);
  assert.equal(await store.redoLast(), true);
  assert.equal(await store.redoLast(), true);
  assert.equal(disk.get("Inbox.md"), final);
});
