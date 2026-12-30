import assert from "node:assert/strict";
import test from "node:test";

import { get } from "svelte/store";
import { createEditorSessionStore } from "../src/lib/stores/createEditorSessionStore.js";
import type { PageContent, SavePageResult } from "../src/lib/types.js";

function page(content: string, contentHash: string): PageContent {
  return {
    path: "Inbox.md",
    content,
    modifiedAt: "m0",
    contentHash,
  };
}

function savingStore(
  savePage: (
    path: string,
    content: string,
    modifiedAt: string,
    expectedContentHash: string,
  ) => Promise<SavePageResult>,
  notifyPageChanged?: (path: string) => void,
) {
  let diskContent = "original";
  let diskHash = "h0";
  let diskModifiedAt = "m0";

  return createEditorSessionStore({
    openPage: async () => ({
      path: "Inbox.md",
      content: diskContent,
      modifiedAt: diskModifiedAt,
      contentHash: diskHash,
    }),
    savePage: async (path, content, modifiedAt, expectedContentHash) => {
      const result = await savePage(path, content, modifiedAt, expectedContentHash);

      if (result.status === "saved") {
        diskContent = content;
        diskHash = result.contentHash;
        diskModifiedAt = result.modifiedAt;
      }

      return result;
    },
    refreshRightPane: async () => {},
    notifyPageChanged,
    autoSaveDelayMs: 10,
  });
}

test("publishes the saved page path for dependent multi-page views", async () => {
  const changedPaths: string[] = [];
  const store = savingStore(
    async () => ({
      status: "saved",
      path: "Inbox.md",
      modifiedAt: "m1",
      contentHash: "h1",
    }),
    (path) => changedPaths.push(path),
  );

  await store.open("Inbox.md");
  store.setContent("changed");
  await store.save();

  assert.deepEqual(changedPaths, ["Inbox.md"]);
});

test("a failed preview refresh cannot turn a committed write into a failed save", async () => {
  const store = createEditorSessionStore({
    openPage: async () => page("original", "h0"),
    savePage: async (path) => ({ status: "saved", path, contentHash: "h1", modifiedAt: "m1" }),
    refreshRightPane: async () => { throw new Error("preview unavailable"); },
    autoSaveDelayMs: 10000,
  });
  await store.open("Inbox.md");
  store.setContent("changed");
  assert.equal(await store.saveWithHash(), "h1");
  assert.equal(get(store).dirty, false);
  assert.equal(get(store).contentHash, "h1");
  assert.equal(get(store).error, "preview unavailable");
});

test("saves the same editor page repeatedly with updated content hashes", async () => {
  const saveCalls: Array<{
    content: string;
    expectedContentHash: string;
  }> = [];
  const store = savingStore(async (_path, content, _modifiedAt, expectedContentHash) => {
    saveCalls.push({ content, expectedContentHash });
    return {
      status: "saved",
      path: "Inbox.md",
      modifiedAt: `m${saveCalls.length}`,
      contentHash: `h${saveCalls.length}`,
    };
  });

  await store.open("Inbox.md");
  store.setContent("first");
  await store.save();
  store.setContent("second");
  await store.save();

  assert.deepEqual(saveCalls, [
    { content: "first", expectedContentHash: "h0" },
    { content: "second", expectedContentHash: "h1" },
  ]);
  assert.equal(get(store).dirty, false);
  assert.equal(get(store).contentHash, "h2");
});

test("saves repeated editor content overrides without requiring a reload", async () => {
  const saveCalls: Array<{
    content: string;
    expectedContentHash: string;
  }> = [];
  const store = savingStore(async (_path, content, _modifiedAt, expectedContentHash) => {
    saveCalls.push({ content, expectedContentHash });
    return {
      status: "saved",
      path: "Inbox.md",
      modifiedAt: `m${saveCalls.length}`,
      contentHash: `h${saveCalls.length}`,
    };
  });

  await store.open("Inbox.md");
  await store.save("first");
  await store.save("second");

  assert.deepEqual(saveCalls, [
    { content: "first", expectedContentHash: "h0" },
    { content: "second", expectedContentHash: "h1" },
  ]);
  assert.equal(get(store).content, "second");
  assert.equal(get(store).dirty, false);
  assert.equal(get(store).contentHash, "h2");
});

test("saves after the editor has already reported the same content as changed", async () => {
  const saveCalls: Array<{
    content: string;
    expectedContentHash: string;
  }> = [];
  const store = savingStore(async (_path, content, _modifiedAt, expectedContentHash) => {
    saveCalls.push({ content, expectedContentHash });
    return {
      status: "saved",
      path: "Inbox.md",
      modifiedAt: `m${saveCalls.length}`,
      contentHash: `h${saveCalls.length}`,
    };
  });

  await store.open("Inbox.md");
  store.setContent("first");
  await store.save("first");
  store.setContent("second");
  await store.save("second");

  assert.deepEqual(saveCalls, [
    { content: "first", expectedContentHash: "h0" },
    { content: "second", expectedContentHash: "h1" },
  ]);
  assert.equal(get(store).content, "second");
  assert.equal(get(store).dirty, false);
  assert.equal(get(store).contentHash, "h2");
});

test("a save from a cleared workspace cannot change the same page in the next session", async () => {
  let resolveSave!: (result: SavePageResult) => void;
  const saving = new Promise<SavePageResult>((resolve) => {
    resolveSave = resolve;
  });
  let disk = page("old workspace", "old");
  const store = createEditorSessionStore({
    openPage: async () => disk,
    savePage: async () => saving,
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10000,
  });
  await store.open("Inbox.md");
  const pending = store.save("old draft");
  store.clear();
  disk = page("new workspace", "new");
  await store.open("Inbox.md");
  resolveSave({ status: "saved", path: "Inbox.md", contentHash: "old-save", modifiedAt: "m1" });
  await pending;
  assert.equal(get(store).contentHash, "new");
  assert.equal(get(store).content, "new workspace");
  assert.equal(get(store).dirty, false);
});

test("flush waits for an in-flight save and saves the newest draft before leaving", async () => {
  let resolveFirst!: (result: SavePageResult) => void;
  const first = new Promise<SavePageResult>((resolve) => {
    resolveFirst = resolve;
  });
  const writes: string[] = [];
  const store = savingStore(async (path, content) => {
    writes.push(content);
    if (writes.length === 1) return first;
    return { status: "saved", path, contentHash: "h2", modifiedAt: "m2" };
  });
  await store.open("Inbox.md");
  const saving = store.save("first");
  store.setContent("latest");
  const flushed = store.flush();
  resolveFirst({ status: "saved", path: "Inbox.md", contentHash: "h1", modifiedAt: "m1" });
  assert.equal(await flushed, true);
  await saving;
  assert.deepEqual(writes, ["first", "latest"]);
  assert.equal(get(store).dirty, false);
  assert.equal(get(store).saving, false);
});

test("flush refuses to leave a conflicted page or a failed save", async () => {
  const store = savingStore(async () => { throw new Error("disk unavailable"); });
  await store.open("Inbox.md");
  store.setContent("draft");
  assert.equal(await store.flush(), false);
  assert.equal(get(store).content, "draft");
  assert.equal(get(store).dirty, true);
  assert.equal(get(store).error, "disk unavailable");
  store.clearError();
  assert.equal(get(store).error, null);
  assert.equal(get(store).content, "draft");
});

test("queues a follow-up autosave when content changes during an in-flight save", async () => {
  let resolveFirstSave: (result: SavePageResult) => void = () => {};
  const saveCalls: string[] = [];
  const store = savingStore(async (_path, content) => {
    saveCalls.push(content);

    if (saveCalls.length === 1) {
      return new Promise<SavePageResult>((resolve) => {
        resolveFirstSave = resolve;
      });
    }

    return {
      status: "saved",
      path: "Inbox.md",
      modifiedAt: "m2",
      contentHash: "h2",
    };
  });

  await store.open("Inbox.md");
  store.setContent("first");
  const firstSave = store.save();
  store.setContent("second");

  resolveFirstSave({
    status: "saved",
    path: "Inbox.md",
    modifiedAt: "m1",
    contentHash: "h1",
  });
  await firstSave;
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(saveCalls, ["first", "second"]);
  assert.equal(get(store).dirty, false);
  assert.equal(get(store).contentHash, "h2");
});

test("debounces typing changes until one period of inactivity", async () => {
  const saveCalls: string[] = [];
  const store = savingStore(async (_path, content) => {
    saveCalls.push(content);
    return {
      status: "saved",
      path: "Inbox.md",
      modifiedAt: "m1",
      contentHash: "h1",
    };
  });

  await store.open("Inbox.md");
  store.setContent("first");
  await new Promise((resolve) => setTimeout(resolve, 5));
  store.setContent("second");
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(saveCalls, ["second"]);
});

test("saves command changes immediately", async () => {
  const saveCalls: string[] = [];
  const store = savingStore(async (_path, content) => {
    saveCalls.push(content);
    return {
      status: "saved",
      path: "Inbox.md",
      modifiedAt: "m1",
      contentHash: "h1",
    };
  });

  await store.open("Inbox.md");
  store.setContent("command result", true);

  assert.deepEqual(saveCalls, ["command result"]);
});

test("saves a command change immediately after an in-flight save", async () => {
  let resolveFirstSave: (result: SavePageResult) => void = () => {};
  const saveCalls: string[] = [];
  const store = savingStore(async (_path, content) => {
    saveCalls.push(content);
    if (saveCalls.length === 1) {
      return new Promise<SavePageResult>((resolve) => {
        resolveFirstSave = resolve;
      });
    }
    return {
      status: "saved",
      path: "Inbox.md",
      modifiedAt: "m2",
      contentHash: "h2",
    };
  });

  await store.open("Inbox.md");
  store.setContent("typing");
  const firstSave = store.save();
  store.setContent("command result", true);

  resolveFirstSave({
    status: "saved",
    path: "Inbox.md",
    modifiedAt: "m1",
    contentHash: "h1",
  });
  await firstSave;

  assert.deepEqual(saveCalls, ["typing", "command result"]);
});

test("keeps the saved hash when the disk changes during a local follow-up edit", async () => {
  let disk = page("original", "h0");
  const hashes: string[] = [];
  const store = createEditorSessionStore({
    openPage: async () => disk,
    savePage: async (path, content, _modifiedAt, hash) => {
      hashes.push(hash);
      if (hash !== disk.contentHash) {
        return {
          status: "conflict", path,
          currentModifiedAt: disk.modifiedAt,
          currentContentHash: disk.contentHash,
          diskContent: disk.content,
        };
      }
      disk = page(content, "h1");
      const saved = { status: "saved" as const, ...disk };
      if (content === "A") {
        store.setContent("B");
        disk = page("C", "external");
      }
      return saved;
    },
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10000,
  });
  await store.open("Inbox.md");
  await store.save("A");
  await store.save();
  assert.deepEqual(hashes, ["h0", "h1"]);
  assert.equal(disk.content, "C");
  assert.equal(get(store).content, "B");
  assert.equal(get(store).conflict, true);
});

test("reloads the latest disk content after a conflict without saving the draft", async () => {
  let disk = page("original", "h0");
  let writes = 0;
  const reads: boolean[] = [];
  const store = createEditorSessionStore({
    openPage: async (_path, readOnly = false) => {
      reads.push(readOnly);
      return disk;
    },
    savePage: async (path) => {
      writes++;
      return {
        status: "conflict", path,
        currentModifiedAt: "m1",
        currentContentHash: "h1",
        diskContent: "first external change",
      };
    },
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10000,
  });
  await store.open("Inbox.md");
  await store.save("draft");
  assert.equal(await store.open("Other.md"), false);
  disk = page("latest external change", "h2");
  const beforeReload = get(store).reloadToken;
  await store.reloadFromDisk();
  assert.equal(get(store).reloadToken, beforeReload + 1);
  assert.deepEqual(reads, [false, true]);
  assert.equal(writes, 1);
  assert.equal(get(store).content, disk.content);
  assert.equal(get(store).contentHash, "h2");
  assert.equal(get(store).dirty, false);
  assert.equal(get(store).conflict, false);
  assert.equal(get(store).diskContent, null);
});

test("keeps the draft and conflict actions when disk reload fails", async () => {
  const store = createEditorSessionStore({
    openPage: async (_path, readOnly) => {
      if (readOnly) throw new Error("file unavailable");
      return page("original", "h0");
    },
    savePage: async (path) => ({
      status: "conflict", path,
      currentModifiedAt: "m1",
      currentContentHash: "h1",
      diskContent: "external",
    }),
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10000,
  });
  await store.open("Inbox.md");
  await store.save("draft");
  const beforeReload = get(store).reloadToken;
  await store.reloadFromDisk();
  assert.equal(get(store).reloadToken, beforeReload);
  assert.equal(get(store).error, "file unavailable");
  assert.equal(get(store).loading, false);
  assert.equal(get(store).content, "draft");
  assert.equal(get(store).conflict, true);
  assert.equal(get(store).dirty, true);
  store.clearError();
  store.showConflict();
  assert.match(get(store).error ?? "", /Reload from disk/);
});

test("checks the last conflict hash on overwrite and keeps a newer disk change", async () => {
  const hashes: string[] = [];
  const store = savingStore(async (path, _content, _modifiedAt, hash) => {
    hashes.push(hash);
    return {
      status: "conflict", path,
      currentModifiedAt: "m1",
      currentContentHash: hash === "h0" ? "h1" : "h2",
      diskContent: hash === "h0" ? "external" : "newer",
    };
  });
  await store.open("Inbox.md");
  await store.save("draft");
  await store.overwriteDisk();
  assert.deepEqual(hashes, ["h0", "h1"]);
  assert.equal(get(store).diskContent, "newer");
  assert.equal(get(store).content, "draft");
  assert.equal(get(store).conflict, true);
});

test("reports a save conflict as unsuccessful", async () => {
  const store = savingStore(async () => ({
    status: "conflict",
    path: "Inbox.md",
    currentModifiedAt: "m-external",
    currentContentHash: "h-external",
    diskContent: "external change",
  }));

  await store.open("Inbox.md");
  store.setContent("local change");
  const saved = await store.save();

  assert.equal(saved, false);
  assert.equal(get(store).conflict, true);
  assert.equal(get(store).dirty, true);
  assert.equal(get(store).diskContent, "external change");
  assert.equal(get(store).error, "File changed on disk. Reload from disk or overwrite disk.");
});

test("reports a rejected save as unsuccessful", async () => {
  const store = savingStore(async () => {
    throw new Error("disk unavailable");
  });

  await store.open("Inbox.md");
  store.setContent("local change");
  const saved = await store.save();

  assert.equal(saved, false);
  assert.equal(get(store).dirty, true);
  assert.equal(get(store).conflict, false);
  assert.equal(get(store).error, "disk unavailable");
});

test("records a requested source line when opening from a backlink", async () => {
  const store = createEditorSessionStore({
    openPage: async () => page("source", "h0"),
    savePage: async () => ({
      status: "saved",
      path: "Inbox.md",
      modifiedAt: "m1",
      contentHash: "h1",
    }),
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10,
  });

  await store.open("Inbox.md", { line: 12 });
  const state = get(store);

  assert.equal(state.revealLine, 12);
  assert.equal(state.revealToken, 1);
});

test("saves dirty content before opening another editor page", async () => {
  const openedPaths: string[] = [];
  const savedContents: string[] = [];
  const store = createEditorSessionStore({
    openPage: async (path) => {
      openedPaths.push(path);
      return {
        path,
        content: `${path} content`,
        modifiedAt: "m0",
        contentHash: "h0",
      };
    },
    savePage: async (_path, content) => {
      savedContents.push(content);
      return {
        status: "saved",
        path: "Inbox.md",
        modifiedAt: "m1",
        contentHash: "h1",
      };
    },
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10,
  });

  await store.open("Inbox.md");
  store.setContent("unsaved edit");
  await store.open("Projects.md");

  assert.deepEqual(savedContents, ["unsaved edit"]);
  assert.deepEqual(openedPaths, ["Inbox.md", "Projects.md"]);
  assert.equal(get(store).path, "Projects.md");
  assert.equal(get(store).dirty, false);
});

test("reveals a line in the current editor page without reloading dirty content", async () => {
  let openCalls = 0;
  const store = createEditorSessionStore({
    openPage: async () => {
      openCalls += 1;
      return page("source", "h0");
    },
    savePage: async () => ({
      status: "saved",
      path: "Inbox.md",
      modifiedAt: "m1",
      contentHash: "h1",
    }),
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10,
  });

  await store.open("Inbox.md");
  store.setContent("local edit");
  await store.open("Inbox.md", { line: 7 });
  const state = get(store);

  assert.equal(openCalls, 1);
  assert.equal(state.content, "local edit");
  assert.equal(state.dirty, true);
  assert.equal(state.revealLine, 7);
  assert.equal(state.revealToken, 1);
});

test("refreshes a rewritten source and saves against the new hash without adding history", async () => {
  let disk = page("[[B]]", "h0");
  const reads: (boolean | undefined)[] = [];
  const store = createEditorSessionStore({
    openPage: async (path, readOnly) => {
      reads.push(readOnly);
      return { ...disk, path };
    },
    savePage: async (path, content, _modifiedAt, hash) => {
      assert.equal(hash, "h1");
      assert.equal(content, "[[C]] edited");
      return { status: "saved", path, contentHash: "h2", modifiedAt: "m2" };
    },
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10000,
  });
  await store.open("A.md");
  disk = { ...page("[[C]]", "h1"), modifiedAt: "m1" };
  await store.mapPaths((path) => path === "B.md" ? "C.md" : path, ["A.md"]);
  assert.deepEqual(reads, [undefined, true]);
  assert.equal(get(store).content, "[[C]]");
  assert.equal(get(store).modifiedAt, "m1");
  assert.equal(get(store).canGoBack, false);
  assert.equal(await store.save("[[C]] edited"), true);
  await store.open("B.md");
  await store.mapPaths((path) => path === "B.md" ? "C.md" : path);
  assert.equal(get(store).path, "C.md");
  await store.goBack();
  assert.equal(get(store).path, "A.md");
  await store.goForward();
  assert.equal(get(store).path, "C.md");
});

test("keeps conflict actions after a rewrite reload and overwrite both fail", async () => {
  const store = createEditorSessionStore({
    openPage: async (_path, readOnly) => {
      if (readOnly) throw new Error("read failed");
      return page("[[B]]", "h0");
    },
    savePage: async () => { throw new Error("write failed"); },
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10000,
  });
  await store.open("Inbox.md");
  await store.mapPaths((path) => path, ["Inbox.md"]);
  await store.overwriteDisk();
  assert.equal(get(store).conflict, true);
  assert.equal(get(store).content, "[[B]]");
  assert.equal(get(store).error, "write failed");
  assert.equal(await store.flush(), false);
});

test("keeps a new draft when a link rewrite is reloaded during typing", async () => {
  let finish!: (value: PageContent) => void;
  const reading = new Promise<PageContent>((resolve) => { finish = resolve; });
  const store = createEditorSessionStore({
    openPage: async (_path, readOnly) => readOnly ? reading : page("[[B]]", "h0"),
    savePage: async () => { throw new Error("unexpected save"); },
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10000,
  });
  await store.open("Inbox.md");
  const pending = store.mapPaths((path) => path, ["Inbox.md"]);
  store.setContent("draft [[B]]");
  finish(page("[[C]]", "h1"));
  await pending;
  assert.equal(get(store).content, "draft [[B]]");
  assert.equal(get(store).diskContent, "[[C]]");
  assert.equal(get(store).conflict, true);
  assert.equal(await store.flush(), false);
  store.clear();
});

test("tracks editor back and forward history", async () => {
  const store = createEditorSessionStore({
    openPage: async (path) => ({
      path,
      content: `${path} content`,
      modifiedAt: "m0",
      contentHash: path,
    }),
    savePage: async (_path, _content) => ({
      status: "saved",
      path: "unused.md",
      modifiedAt: "m1",
      contentHash: "h1",
    }),
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10,
  });

  await store.open("A.md");
  await store.open("B.md");
  await store.open("C.md");

  assert.equal(get(store).path, "C.md");
  assert.equal(get(store).canGoBack, true);
  assert.equal(get(store).canGoForward, false);

  await store.goBack();
  assert.equal(get(store).path, "B.md");
  assert.equal(get(store).canGoBack, true);
  assert.equal(get(store).canGoForward, true);

  await store.goForward();
  assert.equal(get(store).path, "C.md");
  assert.equal(get(store).canGoBack, true);
  assert.equal(get(store).canGoForward, false);
});

test("does not duplicate current-page reveals in editor history", async () => {
  const store = createEditorSessionStore({
    openPage: async (path) => ({
      path,
      content: `${path} content`,
      modifiedAt: "m0",
      contentHash: path,
    }),
    savePage: async (_path, _content) => ({
      status: "saved",
      path: "unused.md",
      modifiedAt: "m1",
      contentHash: "h1",
    }),
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10,
  });

  await store.open("A.md");
  await store.open("B.md");
  await store.open("B.md", { line: 12 });
  await store.goBack();

  assert.equal(get(store).path, "A.md");
  assert.equal(get(store).canGoBack, false);
  assert.equal(get(store).canGoForward, true);
});

test("clears editor forward history after new navigation", async () => {
  const store = createEditorSessionStore({
    openPage: async (path) => ({
      path,
      content: `${path} content`,
      modifiedAt: "m0",
      contentHash: path,
    }),
    savePage: async (_path, _content) => ({
      status: "saved",
      path: "unused.md",
      modifiedAt: "m1",
      contentHash: "h1",
    }),
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10,
  });

  await store.open("A.md");
  await store.open("B.md");
  await store.open("C.md");
  await store.goBack();
  await store.open("D.md");

  assert.equal(get(store).path, "D.md");
  assert.equal(get(store).canGoBack, true);
  assert.equal(get(store).canGoForward, false);
});

test("keeps editor history unchanged when back navigation fails", async () => {
  const failingPaths = new Set<string>();
  const store = createEditorSessionStore({
    openPage: async (path) => {
      if (failingPaths.has(path)) {
        throw new Error(`cannot open ${path}`);
      }
      return {
        path,
        content: `${path} content`,
        modifiedAt: "m0",
        contentHash: path,
      };
    },
    savePage: async () => ({
      status: "saved",
      path: "unused.md",
      modifiedAt: "m1",
      contentHash: "h1",
    }),
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10,
  });

  await store.open("A.md");
  await store.open("B.md");
  failingPaths.add("A.md");
  await store.goBack();

  assert.equal(get(store).path, "B.md");
  assert.equal(get(store).canGoBack, true);
  assert.equal(get(store).canGoForward, false);
  assert.equal(get(store).error, "cannot open A.md");

  failingPaths.clear();
  await store.goBack();
  assert.equal(get(store).path, "A.md");
  assert.equal(get(store).canGoBack, false);
  assert.equal(get(store).canGoForward, true);
});

test("updates task status lines in editor content", async () => {
  const store = createEditorSessionStore({
    openPage: async () => page("- TODO First\r\n  - WAITING Second\r\n", "h0"),
    savePage: async () => ({
      status: "saved",
      path: "Inbox.md",
      modifiedAt: "m1",
      contentHash: "h1",
    }),
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10,
  });

  await store.open("Inbox.md");
  const changed = store.setTaskStatusLine(2, "WAITING", "DONE", [
    "TODO",
    "WAITING",
    "DONE",
  ], "2026-09-16T12:32:18Z");

  assert.equal(changed.changed, true);
  assert.equal(
    get(store).content,
    "- TODO First\r\n  - DONE Second\r\n    - status-changed-at:: 2026-09-16T12:32:18Z\r\n",
  );
  assert.equal(get(store).dirty, true);
});

test("updates task priority lines in editor content", async () => {
  const store = createEditorSessionStore({
    openPage: async () => page("- TODO First\r\n- DONE [#A] Second\r\n", "h0"),
    savePage: async () => ({
      status: "saved",
      path: "Inbox.md",
      modifiedAt: "m1",
      contentHash: "h1",
    }),
    refreshRightPane: async () => {},
    autoSaveDelayMs: 10,
  });

  await store.open("Inbox.md");
  const added = store.setTaskPriorityLine(1, "B", ["TODO", "DONE"]);
  const removed = store.setTaskPriorityLine(2, null, ["TODO", "DONE"]);

  assert.equal(added, true);
  assert.equal(removed, true);
  assert.equal(get(store).content, "- TODO [#B] First\r\n- DONE Second\r\n");
  assert.equal(get(store).dirty, true);
});

test("records a page only after it opens successfully", async () => {
  const opened: string[] = [];
  const store = createEditorSessionStore({
    openPage: async (path) => {
      if (path === "missing.md") {
        throw new Error("missing");
      }
      return { ...page(`${path} content`, path), path };
    },
    savePage: async () => ({
      status: "saved",
      path: "unused.md",
      modifiedAt: "m1",
      contentHash: "h1",
    }),
    refreshRightPane: async () => {},
    recordPageOpened: (path) => opened.push(path),
    autoSaveDelayMs: 10,
  });

  await store.open("A.md");
  await store.open("missing.md");
  await store.open("A.md");

  assert.deepEqual(opened, ["A.md", "A.md"]);
});
