import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();
const markdownView = readFileSync(
  join(root, "src/lib/components/MarkdownView.svelte"),
  "utf8",
);
const rightPane = readFileSync(join(root, "src/lib/components/RightPane.svelte"), "utf8");
const journalFeed = readFileSync(
  join(root, "src/lib/components/JournalFeed.svelte"),
  "utf8",
);
const linkedReferences = readFileSync(join(root, "src/lib/components/LinkedReferences.svelte"), "utf8");
const editorPane = readFileSync(join(root, "src/lib/components/EditorPane.svelte"), "utf8");
const styles = readFileSync(join(root, "src/styles.css"), "utf8");

test("offers only opposite-pane navigation for rendered links", () => {
  const linkMenu = markdownView.slice(
    markdownView.indexOf("{#if linkContextMenu}"),
    markdownView.indexOf("{#if sourceLineContextMenu}"),
  );

  assert.match(linkMenu, /Follow link in <span class="menu-mnemonic">e<\/span>ditor/);
  assert.match(linkMenu, /on:click=\{openContextLinkInEditor\}/);
  assert.match(linkMenu, /<span class="menu-mnemonic">S<\/span>how line in editor/);
  assert.match(linkMenu, /on:click=\{showContextLinkSourceLineInEditor\}/);
  assert.ok(linkMenu.indexOf("Follow link in") < linkMenu.indexOf("how line in editor"));
  assert.equal(/Open (?:link )?in [\s\S]*?right pane/.test(linkMenu), false);
  assert.equal(/openContextLink\("right"\)/.test(linkMenu), false);
});

test("Ctrl or Cmd click follows right-pane wiki links in the editor", () => {
  const clickHandler = markdownView.slice(
    markdownView.indexOf("function handleClick("),
    markdownView.indexOf("function handleContextMenu("),
  );
  assert.match(clickHandler, /if \(!href\?\.startsWith\("logtext:"\)\) \{\s*return;/);
  assert.match(
    clickHandler,
    /if \(enableWikiLinkEditorShortcut && \(event\.ctrlKey \|\| event\.metaKey\)\) \{\s*onOpenWikiLink\(target, "editor"\);\s*\} else \{\s*onWikiLink\(target\)/,
  );
  for (const component of [rightPane, journalFeed]) {
    assert.match(component, /<MarkdownView\b(?:(?!\/>)[\s\S])*?\benableWikiLinkEditorShortcut\b/);
    assert.match(component, /<LinkedReferences\b(?:(?!\/>)[\s\S])*?\benableWikiLinkEditorShortcut\b/);
  }
  assert.match(linkedReferences, /<MarkdownView\b(?:(?!\/>)[\s\S])*?\{enableWikiLinkEditorShortcut\}/);
  assert.doesNotMatch(editorPane, /enableWikiLinkEditorShortcut/);
});

test("copies only a right-clicked rendered text selection", () => {
  assert.match(markdownView, /selectedRenderedTextAtPoint\(event\)/);
  assert.match(markdownView, /range\.getClientRects\(\)/);
  assert.match(markdownView, /writeText\(text\)/);
  assert.match(markdownView, /context-menu-shortcut[^>]*>Ctrl\+C<\/span>/);
  assert.match(rightPane, /enableTextCopyContextMenu/g);
  assert.match(journalFeed, /enableTextCopyContextMenu/g);
  assert.match(styles, /\.context-menu-shortcut\s*\{[^}]*color: var\(--text-faint\)/s);
});

test("keeps rendered task menus limited to status, priority, and editor navigation", () => {
  const taskMenu = markdownView.slice(markdownView.indexOf("{#if taskContextMenu}"));

  assert.match(taskMenu, /menu-mnemonic">S<\/span>tatus/);
  assert.match(taskMenu, /menu-mnemonic">P<\/span>riority/);
  assert.match(taskMenu, /Show line in <span class="menu-mnemonic">e<\/span>ditor/);
  assert.equal(/copyRenderedSelection|>Copy</.test(taskMenu), false);
  assert.match(markdownView, /on:click=\{showTaskSourceLineInEditor\}/);
  assert.match(rightPane, /onOpenSourceLineInEditor=\{openBacklinkLineInEditor\}/);
  assert.match(journalFeed, /onOpenSourceLineInEditor\(pageView\.page\.path, line\)/);
});
