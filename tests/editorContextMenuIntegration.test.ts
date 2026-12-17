import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const editor = readFileSync(
  join(process.cwd(), "src/lib/components/CodeMirrorEditor.svelte"),
  "utf8",
);

test("keeps task state selection and the normal left-click link behavior intact", () => {
  assert.match(editor, /on:click=\{\(\) => setTaskStatus\(state\)\}/);
  assert.match(editor, /suppressWikiLinkClick = openWikiLinkFromPointerEvent\(event, "editor"\)/);
  assert.equal(/Open in editor/.test(editor), false);
  assert.match(editor, /Follow link in <span class="menu-mnemonic">r<\/span>ight pane/);

  const linkMenu = editor.slice(
    editor.indexOf('{#if editorContextMenu.kind === "link" && contextLink}'),
    editor.indexOf('{#if editorContextMenu.kind === "selection" && contextSelection}'),
  );
  assert.ok(linkMenu.indexOf("Follow link in") < linkMenu.indexOf("Copy "));
  assert.ok(linkMenu.indexOf("Copy ") < linkMenu.indexOf("how line in right pane"));
  assert.match(linkMenu, /on:click=\{openSourceLineInRightPane\}/);
});

test("routes Ctrl or Cmd clicks on editor wiki links to the right pane before CodeMirror selects text", () => {
  assert.match(editor, /on:mousedown\|capture=\{handleModifiedWikiLinkMouseDown\}/);
  assert.match(
    editor,
    /function handleModifiedWikiLinkMouseDown[\s\S]*?if \(event\.ctrlKey \|\| event\.metaKey\) \{\s*suppressWikiLinkClick = openWikiLinkFromPointerEvent\(event, "right"\)/,
  );
  assert.match(editor, /onOpenWikiLink\(resolved\.path, targetPane\)/);
});

test("checks that a modified click hits a link rather than snapping from nearby whitespace", () => {
  assert.match(editor, /targetPane === "right" && !pointerHitsWikiLink\(event, position, link\)/);
  assert.match(editor, /const adjacent = wikiLinkAtDocumentPosition\(view\.state, position \+ 1\)/);
  assert.match(editor, /adjacent\?\.from !== position \|\| !pointerHitsWikiLink\(event, position, adjacent\)/);
  assert.match(editor, /closest\("\.cm-live-wiki-link"\)/);
  assert.match(editor, /\[position - 1, position\]\.some/);
  assert.match(editor, /character < link\.from \|\| character >= link\.to/);
  assert.match(editor, /coordsForChar\(character\)/);
});

test("composes contextual actions with standard editor actions", () => {
  for (const label of ["Copy", "Paste"]) {
    assert.match(editor, new RegExp(label.replace(" ", "\\s+"), "i"));
  }
  assert.equal(/undoFromContextMenu|redoFromContextMenu/.test(editor), false);
  assert.match(editor, /copyContextSelection\(true\)/);
  assert.match(editor, /on:click=\{selectAllEditorText\}/);
  assert.match(
    editor,
    /<span><span class="menu-mnemonic">F<\/span>ormat<\/span>[\s\S]*?on:click=\{linkContextSelection\}/,
  );
  assert.match(editor, /on:click=\{openSourceLineInRightPane\}/);
  assert.match(editor, /Show line in <span class="menu-mnemonic">r<\/span>ight pane/);
  assert.match(editor, /runContextEditorCommand\(indentSelectedBlocks\)/);
  assert.match(editor, /runContextEditorCommand\(moveCurrentBlock\("up"\)\)/);
});

test("keeps editor task keyword menus limited to task and line actions", () => {
  assert.match(editor, /editorContextMenu\.kind !== "task"/);
  assert.match(
    editor,
    /blockIsList && editorContextMenu\.kind !== "link" && editorContextMenu\.kind !== "task"/,
  );
  assert.match(editor, /on:click=\{\(\) => setTaskStatus\(state\)\}/);
  assert.match(editor, /on:click=\{\(\) => setTaskPriority\(priority\)\}/);
  assert.match(editor, /on:click=\{openSourceLineInRightPane\}/);
});

test("shows subtle Windows shortcut hints only for equivalent editor actions", () => {
  for (const shortcut of ["Tab", "Shift+Tab", "Ctrl+↑", "Ctrl+↓", "Ctrl+Alt+→", "Ctrl+X", "Ctrl+C", "Ctrl+V", "Ctrl+A"]) {
    const shortcutMarkup = `>${shortcut}<`;
    const shortcutPosition = editor.indexOf(shortcutMarkup);
    const buttonStart = editor.lastIndexOf("<button", shortcutPosition);
    const buttonEnd = editor.indexOf("</button>", shortcutPosition);

    assert.ok(shortcutPosition >= 0, `missing ${shortcut} shortcut hint`);
    assert.match(editor.slice(buttonStart, buttonEnd), /class="context-menu-action"/);
  }
  assert.equal(/Cmd\/Ctrl/.test(editor), false);
  assert.equal((editor.match(/>Ctrl\+Alt\+→</g) ?? []).length, 2);
  assert.match(
    editor,
    /<button\s+type="button"\s+class="context-menu-action"\s+role="menuitem"\s+data-menu-key="r"\s+on:click=\{openSourceLineInRightPane\}/,
  );
});

test("supports keyboard context menus and restores editor focus", () => {
  assert.match(editor, /event\.key !== "ContextMenu"/);
  assert.match(editor, /event\.key === "F10" && event\.shiftKey/);
  assert.match(editor, /onClose=\{closeEditorContextMenuAndFocus\}/);
});
