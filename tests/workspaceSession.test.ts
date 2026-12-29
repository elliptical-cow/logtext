import assert from "node:assert/strict";
import test from "node:test";
import { get } from "svelte/store";
import { workspaceStore } from "../src/lib/stores/workspace.js";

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
