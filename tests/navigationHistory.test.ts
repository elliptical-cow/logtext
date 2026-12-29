import assert from "node:assert/strict";
import test from "node:test";

import { createNavigationHistory } from "../src/lib/stores/navigationHistory.js";

test("tracks back and forward navigation with derived availability", async () => {
  const history = createNavigationHistory();
  let currentPath = "A.md";

  history.record(currentPath, "B.md");
  currentPath = "B.md";
  history.record(currentPath, "C.md");
  currentPath = "C.md";

  assert.deepEqual(history.availability(), { canGoBack: true, canGoForward: false });

  assert.equal(
    await history.goBack(currentPath, async (targetPath) => {
      currentPath = targetPath;
      return true;
    }),
    true,
  );
  assert.equal(currentPath, "B.md");
  assert.deepEqual(history.availability(), { canGoBack: true, canGoForward: true });

  assert.equal(
    await history.goForward(currentPath, async (targetPath) => {
      currentPath = targetPath;
      return true;
    }),
    true,
  );
  assert.equal(currentPath, "C.md");
  assert.deepEqual(history.availability(), { canGoBack: true, canGoForward: false });
});

test("remaps both stacks, drops deleted paths and keeps failed targets retryable", async () => {
  const history = createNavigationHistory();
  history.record("A.md", "old/B.md");
  history.record("old/B.md", "C.md");
  history.record("C.md", "old/D.md");
  await history.goBack("old/D.md", async () => true);
  history.mapPaths((path) => path === "A.md" ? null : path.replace(/^old\//, "new/"));
  const visited: string[] = [];
  assert.equal(await history.goBack("C.md", async () => false), false);
  const navigate = async (target: string) => { visited.push(target); return true; };
  await history.goBack("C.md", navigate);
  await history.goForward("new/B.md", navigate);
  await history.goForward("C.md", navigate);
  assert.deepEqual(visited, ["new/B.md", "C.md", "new/D.md"]);
  history.mapPaths((path) => path === "C.md" ? null : path);
  await history.goBack(null, navigate);
  assert.equal(visited.at(-1), "new/B.md");
  assert.deepEqual(history.availability(), { canGoBack: false, canGoForward: false });
});

test("keeps history unchanged when navigation fails", async () => {
  const history = createNavigationHistory();
  history.record("A.md", "B.md");

  assert.equal(await history.goBack("B.md", async () => false), false);
  assert.deepEqual(history.availability(), { canGoBack: true, canGoForward: false });

  assert.equal(await history.goBack("B.md", async () => true), true);
  assert.deepEqual(history.availability(), { canGoBack: false, canGoForward: true });
});

test("new navigation clears forward history without recording duplicates", async () => {
  const history = createNavigationHistory();
  history.record(null, "A.md");
  history.record("A.md", "A.md");
  history.record("A.md", "B.md");
  await history.goBack("B.md", async () => true);

  assert.deepEqual(history.availability(), { canGoBack: false, canGoForward: true });

  history.record("A.md", "C.md");
  assert.deepEqual(history.availability(), { canGoBack: true, canGoForward: false });

  history.clear();
  assert.deepEqual(history.availability(), { canGoBack: false, canGoForward: false });
});
