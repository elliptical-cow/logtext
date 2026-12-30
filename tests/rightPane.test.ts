import assert from "node:assert/strict";
import test from "node:test";

import { get } from "svelte/store";
import { createRightPaneStore } from "../src/lib/stores/rightPane.js";
import type { PageView } from "../src/lib/types.js";

function pageView(path: string): PageView {
  const key = path.replace(/\.md$/, "").toLowerCase();
  return {
    sourceHash: "fixture",
    page: { exists: true, key, path, title: key, modifiedAt: 0 },
    content: `# ${key}`,
    backlinks: [],
    diagnostics: [],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

test("keeps path and view consistent across journal, regular page, and journal", async () => {
  const journalRequest = deferred<PageView>();
  const store = createRightPaneStore({
    getPageView: async (path) =>
      path === "journal/2026-09-06.md" ? journalRequest.promise : pageView(path),
  });

  await store.open("journal/2026-09-05.md");
  await store.open("Notes.md");
  const openingJournal = store.open("journal/2026-09-06.md");

  assert.equal(get(store).path, "Notes.md");
  assert.equal(get(store).pageView?.page.path, "Notes.md");
  assert.equal(get(store).pendingPath, "journal/2026-09-06.md");
  assert.equal(get(store).loading, true);

  journalRequest.resolve(pageView("journal/2026-09-06.md"));
  await openingJournal;

  assert.equal(get(store).path, "journal/2026-09-06.md");
  assert.equal(get(store).pageView?.page.path, "journal/2026-09-06.md");
  assert.equal(get(store).pendingPath, null);
  assert.equal(get(store).loading, false);
});

test("uses the resolved path for navigation and renaming after opening a wiki link", async () => {
  const store = createRightPaneStore({
    getPageView: async (path) => pageView(path === "notes.md" ? "Notes.md" : path),
  });
  await store.open("Notes.md");
  await store.open("notes.md");
  assert.equal(get(store).path, "Notes.md");
  assert.equal(get(store).canGoBack, false);
  store.mapPaths((path) => path === "Notes.md" ? "Archive.md" : path);
  await store.refresh();
  assert.equal(get(store).pageView?.page.path, "Archive.md");
});

test("preserves the loaded page when a pending right-pane navigation fails", async () => {
  const journalRequest = deferred<PageView>();
  const store = createRightPaneStore({
    getPageView: async (path) =>
      path === "journal/2026-09-06.md" ? journalRequest.promise : pageView(path),
  });

  await store.open("Notes.md");
  const openingJournal = store.open("journal/2026-09-06.md");
  journalRequest.reject(new Error("cannot load journal"));
  await openingJournal;

  assert.equal(get(store).path, "Notes.md");
  assert.equal(get(store).pageView?.page.path, "Notes.md");
  assert.equal(get(store).pendingPath, null);
  assert.equal(get(store).error, "cannot load journal");
});

test("tracks right-pane back and forward history", async () => {
  const store = createRightPaneStore({ getPageView: async (path) => pageView(path) });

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

test("renaming an active page updates the view and both navigation stacks", async () => {
  const store = createRightPaneStore({ getPageView: async (path) => pageView(path) });
  await store.open("A.md");
  await store.open("old/B.md");
  await store.open("old/C.md");
  await store.goBack();
  store.mapPaths((path) => path.replace(/^old\//, "new/"));
  await store.refresh();
  assert.equal(get(store).pageView?.page.path, "new/B.md");
  await store.goBack();
  assert.equal(get(store).path, "A.md");
  await store.goForward();
  assert.equal(get(store).path, "new/B.md");
  await store.goForward();
  assert.equal(get(store).path, "new/C.md");
});

test("deleting the active page preserves navigation to earlier pages", async () => {
  const store = createRightPaneStore({ getPageView: async (path) => pageView(path) });
  await store.open("A.md");
  await store.open("B.md");
  await store.open("C.md");
  store.mapPaths((path) => path === "A.md" ? path : null);
  assert.equal(get(store).pageView, null);
  assert.equal(get(store).canGoBack, true);
  await store.goBack();
  assert.equal(get(store).path, "A.md");
  assert.equal(get(store).canGoForward, false);
});

test("records a page only after it opens successfully", async () => {
  const opened: string[] = [];
  const store = createRightPaneStore({
    getPageView: async (path) => {
      if (path === "missing.md") {
        throw new Error("missing");
      }
      return pageView(path);
    },
    recordPageOpened: (path) => opened.push(path),
  });

  await store.open("A.md");
  await store.open("missing.md");
  await store.open("A.md");

  assert.deepEqual(opened, ["A.md", "A.md"]);
});

test("keeps the current page and history when right-pane back navigation fails", async () => {
  const failingPaths = new Set<string>();
  const store = createRightPaneStore({
    getPageView: async (path) => {
      if (failingPaths.has(path)) {
        throw new Error(`cannot open ${path}`);
      }
      return pageView(path);
    },
  });

  await store.open("A.md");
  await store.open("B.md");
  failingPaths.add("A.md");
  await store.goBack();

  assert.equal(get(store).path, "B.md");
  assert.equal(get(store).pageView?.page.path, "B.md");
  assert.equal(get(store).canGoBack, true);
  assert.equal(get(store).canGoForward, false);
  assert.equal(get(store).error, "cannot open A.md");

  failingPaths.clear();
  await store.goBack();
  assert.equal(get(store).path, "A.md");
  assert.equal(get(store).canGoBack, false);
  assert.equal(get(store).canGoForward, true);
});
