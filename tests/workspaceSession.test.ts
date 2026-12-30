import assert from "node:assert/strict";
import test from "node:test";
import { get } from "svelte/store";
import { workspaceStore } from "../src/lib/stores/workspace.js";

test("a completed move updates journal and session paths even with a link warning", async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const navigation = {
    journalFolder: "archive/journal",
    lastEditorPath: "archive/journal/2026-08-09.md",
    lastRightPanePath: "archive/journal/2026-08-09.md",
    folderColors: { "archive/journal": "red" },
    lastOpenedAt: { "archive/journal/2026-08-09.md": 42 },
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (command: string) => {
          if (command === "open_workspace") return { root: "A", pages: [], journalFolder: "journal" };
          if (command === "list_pages") return [];
          if (command === "move_folder") {
            return {
              navigation, pages: [], folders: ["archive/journal"], diagnostics: [],
              oldPath: "journal", newPath: "archive/journal", rewrittenPaths: [],
              warning: { message: "Link update failed", detail: "Source.md" },
            };
          }
          throw new Error("Missing file");
        },
      },
    },
  });
  try {
    await workspaceStore.open("A");
    const result = await workspaceStore.moveFolder("journal", "archive");
    assert.equal(result?.newPath, "archive/journal");
    assert.equal(get(workspaceStore).journalFolder, navigation.journalFolder);
    assert.equal(get(workspaceStore).lastEditorPath, navigation.lastEditorPath);
    assert.equal(get(workspaceStore).lastRightPanePath, navigation.lastRightPanePath);
    assert.deepEqual(get(workspaceStore).folderColors, navigation.folderColors);
    assert.deepEqual(get(workspaceStore).lastOpenedAt, navigation.lastOpenedAt);
    assert.equal(get(workspaceStore).errorDetail, "Source.md");
    await workspaceStore.refreshPages();
    assert.equal(get(workspaceStore).error, "Link update failed");
    assert.equal(await workspaceStore.deletePage(navigation.lastEditorPath), null);
    assert.equal(get(workspaceStore).lastEditorPath, navigation.lastEditorPath);
  } finally {
    workspaceStore.clear();
    if (originalWindow) {
      Object.defineProperty(globalThis, "window", originalWindow);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
});

test("workspace changes replace views only after success and ignore a stale page list", async () => {
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const replaced: (string | null)[] = [];
  const beforeReplace = () => replaced.push(get(workspaceStore).root);
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: { path: string }) => {
          if (command === "list_pages") {
            await delayed;
            return [{ path: "old.md" }];
          }
          if (args.path === "missing") {
            throw new Error("Missing workspace");
          }
          return { root: args.path, pages: [], taskStates: [], taskStateColors: {} };
        },
      },
    },
  });
  try {
    await workspaceStore.open("A");
    const refresh = workspaceStore.refreshPages();
    await workspaceStore.open("missing", beforeReplace);
    assert.equal(get(workspaceStore).root, "A");
    assert.deepEqual(replaced, []);
    await workspaceStore.open("B", beforeReplace);
    await workspaceStore.open("A", beforeReplace);
    release();
    await refresh;
    assert.deepEqual(replaced, ["A", "B"]);
    assert.deepEqual(get(workspaceStore).pages, []);
  } finally {
    workspaceStore.clear();
    if (originalWindow) {
      Object.defineProperty(globalThis, "window", originalWindow);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
});
