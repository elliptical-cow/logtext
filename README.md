# Logtext

<p align="center">
  <img src="assets/branding/logtext-wordmark.png" alt="Logtext — Write logs. Build context." width="720" />
</p>

Logtext is a personal work journal for people who lead projects. Capture
decisions and follow-ups as you take meeting notes. Before the next conversation,
find the open tasks by person and jump back to what was discussed. Your journal,
notes, and tasks live in local Markdown files.

[Download Logtext](https://github.com/elliptical-cow/logtext/releases/latest) ·
[Try the Gate 4 case](#try-the-gate-4-case)

## Who takes over Gate 4?

Helen Stein leads the DockFlow Hamburg project. She's about to meet Anna Vogt
again. What did Anna agree to check about the shift handover, and why did it
matter?

Helen opens Task Overview and finds the follow-up under Anna's name. She clicks
it to read the original journal note on the right, where she can see what
happened during the handover. The task already has Anna and DockFlow Hamburg as
context because it sits under the same meeting block in the journal.

## Main Features

- local workspaces made of ordinary folders and Markdown files
- `[[wiki links]]` and `#tags` to reference people, projects, or any other entity
- daily journal pages stored as `YYYY-MM-DD.md`
- backlinks with parent and child block context
- configurable task states, colors, and priorities
- filtered and grouped task overview
- inheritable block attributes for task context, filtering, and grouping
- keyboard navigation with Quick Open, a command palette, and collapsible panes
- slash commands for dates, time, tasks, checkboxes, and Markdown blocks
- formatted text copy and HTML-to-Markdown paste
- images/screenshots and media cleanup
- workspace health diagnostics for broken links, page-name collisions, missing
  or unreferenced media, and unlinked pages, with explicit page creation for
  missing wiki-link targets
- LaTeX rendering in Markdown views and editor live preview
- Mermaid diagrams


## Installation

Download the current release from
[GitHub Releases](https://github.com/elliptical-cow/logtext/releases/latest).

| Platform | Asset | Notes |
| --- | --- | --- |
| Windows | `Logtext-v<version>-windows-x86_64-setup.exe` | NSIS installer |
| Windows | `Logtext-v<version>-windows-x86_64-portable.exe` | portable executable |
| macOS | `Logtext-v<version>-macos-universal-app.zip` | universal Intel and Apple Silicon app |
| Debian/Ubuntu | `Logtext-v<version>-linux-x86_64.deb` | installs through the package manager |
| Arch Linux / Omarchy | `logtext-<version>-1-x86_64.pkg.tar.zst` | native pacman package |
| Linux | `Logtext-v<version>-linux-x86_64.AppImage` | portable fallback |
| Linux | `Logtext-v<version>-linux-x86_64-thin.tar.gz` | small archive; requires compatible GTK 3 and WebKitGTK 4.1 system libraries |

Basic installation:

- **Windows:** run the setup executable, or start the portable executable
  directly.
- **macOS:** extract the archive and move `Logtext.app` to `Applications`.
- **Debian/Ubuntu:** install the downloaded package with
  `sudo apt install ./Logtext-v<version>-linux-x86_64.deb`.
- **AppImage:** make it executable with `chmod +x` and run it.
- **Arch Linux / Omarchy:** install the downloaded package with
  `sudo pacman -U ./logtext-<version>-1-x86_64.pkg.tar.zst`. This installs
  dependencies and adds Logtext to the application launcher. Download and
  install a newer package the same way to update; this is not an AUR package.
- **Thin Linux archive:** extract it and read the included `README.txt` before
  running `Logtext`.

Logtext is in early development. Keep backups of important workspaces,
especially when testing file operations.

See the [manual](docs/manual.md#installation) for more detail.

## Try the Gate 4 case

On GitHub, choose **Code > Download ZIP** and extract it, or use your local
checkout. In Logtext, choose **File > Open Workspace Folder...** and select the
included [`docs/example_workspace`](docs/example_workspace) folder.

The [Start Here](docs/example_workspace/Start%20Here.md) guide opens on the
right and today's journal opens in the middle. Follow the short walkthrough to
find Anna's promise and read the original note. Then try adding a follow-up of
your own.

For your own notes, open a folder of Markdown files or an empty folder. Logtext
opens or creates today's journal in `journal/`.

## Markdown Syntax

```md
# Page title

- Link to [[projects/DockFlow Hamburg]]
- TODO [#A] Confirm who takes over Gate 4 at shift change.
- [ ] Plain checkbox

Inline formula: $E = mc^2$

![Screenshot](media/example.png)
```

Wiki links, task states, and configuration are described in the
[manual](docs/manual.md).

## Import A Logseq Markdown Graph

Logtext includes an initial command-line importer for classic, file-based
Logseq Markdown graphs. The `0.9.1` release workflow builds standalone binaries
for Linux x86_64, Windows x86_64, and universal macOS. The importer always
creates a new Logtext workspace and never modifies the source graph. Run a dry run from the
source tree before writing the destination:

```bash
cargo run --manifest-path src-tauri/Cargo.toml --bin logtext-import-logseq -- \
  --dry-run /path/to/logseq-graph /path/to/new-logtext-workspace
```

Remove `--dry-run` to create the workspace. See the
[Logseq import guide](docs/logseq-import.md) for supported conversions, safety
behavior, and known limitations.

## Build From Source

Requirements:

- Node.js 22 and npm
- stable Rust toolchain
- [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/)

```bash
npm ci
npm run tauri dev
```

Run the frontend without the desktop shell:

```bash
npm run dev
```

Build a local desktop release:

```bash
npm run tauri build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for checks, branch conventions, and the
release workflow.

## Documentation

- [User manual](docs/manual.md)
- [Logseq import guide](docs/logseq-import.md)
- [Example workspace](docs/example_workspace)
- [Changelog for 0.9.1](CHANGELOG.md#091)
- [Contributing](CONTRIBUTING.md)
- [Developer notes](docs/dev-notes.md)
- [Performance baselines](docs/performance-baselines.md)
- [Security policy](SECURITY.md)

## License

Logtext is licensed under the GNU Affero General Public License v3.0. See
[LICENSE](LICENSE).
