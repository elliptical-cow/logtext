import { get } from "svelte/store";
import { openPage, savePage } from "../api.js";
import { createEditorSessionStore } from "./createEditorSessionStore.js";
import { rightPaneStore } from "./rightPane.js";
import { workspaceStore } from "./workspace.js";
import { pageContentUpdateStore } from "./pageContentUpdates.js";

export const editorSessionStore = createEditorSessionStore({
  openPage: (path, readOnly) => openPage(path, readOnly, get(workspaceStore).root ?? undefined),
  savePage: (path, content, modifiedAt, hash) =>
    savePage(path, content, modifiedAt, hash, get(workspaceStore).root ?? undefined),
  refreshPages: () => workspaceStore.refreshPages(),
  refreshRightPane: () => rightPaneStore.refresh(),
  notifyPageChanged: (path) => pageContentUpdateStore.notify(path),
  recordPageOpened: (path) => void workspaceStore.recordPageOpened(path),
  autoSaveDelayMs: 1000,
});
