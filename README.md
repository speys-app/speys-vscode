# Speys Tools

Small tools for working across many repos in VS Code, with Claude Code alongside.

- **Speys panel:** a Speys icon in the activity bar with switches for Claude Code's look, your dev servers one click away and your shortcuts.
- **Repo switcher:** one key moves Source Control, the terminal and the Explorer to another project.
- **Add to Claude:** send files from the Explorer to the Claude Code message box.
- **Open in Browser:** open `.html` and `.pdf` files in your browser.
- **Claude tabs:** session tabs at the top of Claude Code's side panel.
- **Claude Code CSS:** your own CSS rules in the Claude Code panel, kept across its updates.

No account, no network, no dependencies. From the makers of [Speys Local](https://github.com/speys-app/speys-local).

## Install

It isn't on the Marketplace yet, so install it from this repo. You need Node and VS Code's `code` command.

```bash
git clone https://github.com/speys-app/speys-vscode.git
cd speys-vscode
npm run package
code --install-extension speys-tools.vsix
```

Then run **Developer: Reload Window**.

## Speys panel

The Speys icon in the activity bar opens three lists. Drag them to reorder or fold one away, like any VS Code view.

**Claude:** New session, Session history and Focus view, then a checkbox for the session tabs and one for each item of `speysTools.claudeCodeCss` (see Claude Code CSS below), then Reload Window, which a switch needs before it shows. The pencil at the top opens the CSS rules in `settings.json`.

**Terminals:** the dev servers you start often, from the `speysTools.terminals` setting. They run in the background, not in terminals, so VS Code's Terminal panel keeps only your own terminals. A click starts a server (its command, in its folder; `bun install` first when the folder has packages but no `node_modules`) and shows its output in **Output**; on a running one it just shows the output. The globe opens its site in your browser (`speysTools.browser`), starting the server first and waiting for its port when it isn't up. The square stops it, with everything it started; a server you started in a terminal of yours gets the square too, which stops what listens on its port. A green dot means something answers on its port; a spinning one means it's starting. When the port is already taken by a server you started in a terminal, a click doesn't start a second one. A server keeps running through a window reload, like a terminal would, until you stop it. **+** at the top adds a server, the pencil opens the list in `settings.json`.

In the Explorer, a server's folder (its `cwd`) shows ▶, ◌ while it starts and a green ● while it runs. The Explorer can't put buttons on its rows, so its right-click menu has **Start server**, **Open site** and **Stop server**; when two servers share a folder, you pick one.

```json
"speysTools.terminals": [
  { "label": "Web", "cwd": "~/code/web", "command": "bun run dev", "url": "http://localhost:3000" },
  { "label": "API", "cwd": "~/code/api", "command": "npm start" }
]
```

`url` is optional; only a site on this computer (`localhost`, `*.localhost`, `127.0.0.1`) gets its port checked.

**Output:** the output of the server you clicked last, with its terminal colors, following along as it's written. It's read from a log file in the extension's storage, a new one at each start, and only while the view is open.

**Shortcuts:** the same pinned commands as the Shortcuts tab of Cmd+E. A click runs one.

## Repo switcher

In a multi-root workspace, press **Cmd+E** (**Ctrl+Alt+E** on Windows and Linux) or the project name at the left of the status bar, and pick a project:

- Source Control's Changes view moves to that repo, and the Graph follows it if it's set to Auto.
- The status bar shows that repo and branch.
- The active terminal closes if it's empty and a new one opens in the project. A terminal you've used is left alone, and one that's already empty in that project is reused.
- With `speysTools.moveToBottom` on, the folder moves to the bottom of the workspace, so the one you're on is always last. The first folder stays put, because changing it makes VS Code restart every extension.
- The Explorer collapses everything else and opens that folder.

Picking a repo in the Repositories section updates the status bar too.

Set this in your user settings, or Source Control won't switch:

```json
"scm.repositories.selectionMode": "single"
```

**Submodules** appear right under their folder as their own rows (`app › games`). Picking one moves Source Control, the terminal and the Explorer to it. It needs VS Code's `git.detectSubmodules`, which is on by default.

**Nested repos** get a row the same way: a folder directly inside a workspace folder with its own `.git`, such as a private `data` repo the parent's `.gitignore` leaves out (`app › data`). VS Code doesn't find a repo inside an ignored folder by itself, so picking it opens it in Source Control first.

**Editing the workspace:** each row has ↑ ↓ to reorder and ✕ to remove the folder from the workspace; files aren't deleted. **Add folder…** at the bottom starts with the folders next to your workspace; the **›** button on a row opens it to show everything inside, **←** goes back, and your ticks are kept while you move around; **Choose another folder…** is the button at the top right of that list. After adding, it switches to the first folder you added. Changing the first folder restarts every extension, Claude Code's session included, so it asks first.

## Tabs and Claude sessions

The same **Cmd+E** list has two tabs, shown as two icons at the top right (the active one is filled and blue): **Repo Switcher** and **Shortcuts**. Press **Cmd+1/2** to jump (they open the list on that tab even when it's closed, so they replace VS Code's "focus editor group 1/2"; rebind `speysTools.tab` in Keyboard Shortcuts if you need those). **Cmd+E** opens on the tab you left it on. **Cmd+3** skips the list and opens Claude Code's own session history (the clock button in its panel). Claude Code has no command for that, so on activation the extension appends a few lines to Claude Code's `webview/index.js` (between `speys-tools:history` markers, again after each Claude Code update; reload the window once after the first time). Inside a Claude Code panel **Cmd+E** goes straight to the next session.


## Claude tabs

Claude Code's side panel shows one session at a time. Speys Tools puts a row of tabs at its top, like a browser's: every session you open in the panel gets a tab, a click switches to it, **×** or a middle click closes it, and **+** starts a new session. Titles are Claude Code's own (your name for a session, or the one it generated). A session that's archived or deleted loses its tab. Editor tabs don't get the row, since VS Code's own tabs are there. Turn it off with `speysTools.claudeTabs`.

Claude Code has no setting or command for this, so it's added to the start of its `webview/index.js` (between `speys-tools:tabs` markers), the same way as Cmd+3, again after each Claude Code update; reload the window once after. A tab click asks VS Code to open `vscode://speys.tools/open?id=…`, which Speys Tools handles by opening that session in the panel, so the extension adds itself to `extensions.confirmedUriHandlerExtensionIds` to skip VS Code's "Allow this extension to open the URI?" question. Because it depends on Claude Code's insides, an update of Claude Code can break it; then turn it off until Speys Tools catches up.

## Shortcuts

The second tab pins commands you use all the time (Reload Window, Toggle Terminal, Open Settings to start with); Enter runs one. **Add shortcut…** searches every command, and ↑ ↓ ✕ reorder and remove. The list is the `speysTools.shortcuts` setting, so you can edit it in `settings.json` too (`label`, `command`, optional `args`), and Settings Sync carries it to other machines.

## Add to Claude

Right-click files in the Explorer and choose **Add to Claude**. They go into the Claude Code message box as `@` references, without the Shift that dragging needs. Needs the Claude Code extension. Folders and files that aren't text, like images, are skipped.

## Open in Browser

Right-click an `.html` or `.pdf` file in the Explorer and choose **Open in Browser**, or use the globe button at the top right of an open file.

## Claude Code CSS

Claude Code's panel has no settings for its look. Put CSS rules in `speysTools.claudeCodeCss` and Speys Tools adds them to the panel's stylesheet (`webview/index.css` in the Claude Code extension) between two marker comments.

Claude Code's class names end in a hash that changes between versions (`pill_jamplw`), so a rule can name a class by the CSS module it's in: `{{pill+pillOn}}` is the `pill` class of the module that also has a `pillOn` class. The names come from the extension's `webview/index.js` each time. A placeholder that matches several modules repeats the rule for each; one that matches none leaves the rule out and says so.

```json
"speysTools.claudeCodeCss": [
  "{{inputContainer}}:focus-within{border-color:var(--app-input-border)!important}",
  "{{pill+pillOn}} span{display:none!important}",
  "button[title^=\"Claude will approve actions that pass a safety check\"]{display:none!important}"
]
```

An item can also be `{ "label", "css", "off" }`, with `css` one rule or a list of rules that belong together. The **Claude** list in the Speys panel shows each item with a checkbox, under its label (a plain rule shows its selector); unticking one writes `"off": true`.

```json
"speysTools.claudeCodeCss": [
  { "label": "Mode button as an icon", "css": ["{{pill+pillOn}}{padding:0!important}", "{{pill+pillOn}} span{display:none!important}"] },
  { "label": "Hide the auto mode button", "css": "button[title^=\"Claude will approve actions that pass a safety check\"]{display:none!important}", "off": true }
]
```

A Claude Code update installs a fresh stylesheet, so the rules are added again each time VS Code starts; then it asks you to reload the window. Emptying the setting removes them.

## Settings

| Setting | What it does | Default |
|---|---|---|
| `speysTools.addRoot` | Folder that **Add folder…** looks in | The folder the workspace file is in |
| `speysTools.moveToBottom` | Move the project you switch to to the bottom of the workspace | Off |
| `speysTools.browser` | macOS app name for **Open in Browser**; empty uses the file's default app. Other systems always use the default app. | `Google Chrome` |
| `speysTools.claudeCodeCss` | CSS rules added to Claude Code's panel: a rule or `{ label, css, off }` per item | empty |
| `speysTools.terminals` | Dev servers in the Terminals list: `label`, `cwd`, `command`, optional `url` | empty |

## Platforms

Built and tested on macOS with VS Code 1.100 or newer. It hasn't been tried on Windows or Linux yet, so expect rough edges there. The interface comes in English and Turkish, following VS Code's display language.

Switching Source Control relies on VS Code internals with no public API, so a VS Code update can break it.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Run the tests with `npm test`.

## License

[MIT](LICENSE)

## Credits

The tab icons are [Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft, licensed CC BY 4.0.
