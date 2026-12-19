// Speys Tools: small tools for working across many repos.
// Repo switcher: picking a project from the status bar button
//   - moves Source Control's Changes view to that repo (the Graph follows it on "Auto"),
//   - makes VS Code's status bar repo/branch follow the focused repo,
//   - closes the active terminal if empty and opens one in that folder, otherwise opens one beside it,
//   - moves the folder to the bottom of the workspace when `moveToBottom` is on (except the first folder),
//   - collapses the others in the Explorer and opens that folder.
// Cmd+E opens one list with two tabs: Repo Switcher and Shortcuts (pinned commands).
//   The two icons at the top right and Cmd+1/2 jump.
// Each row has ↑ ↓ (reorder) and ✕ (remove from workspace) buttons, with "Add folder…" at the bottom.
// A folder's git submodules and nested repos get their own rows under it: picking one switches to that repo.
// Open in Browser: right click or the 🌐 in the editor title, for .html / .pdf.
// Speys panel: the Speys icon in the activity bar holds two lists: Terminals (dev servers run in
//   the background: a click starts one and shows its output in the Output view, 🌐 opens its site) and Shortcuts.
//   In the Explorer a server's folder shows ▶ (● when it runs) and its right click starts or stops it.
// Reload Window (panel row, shortcut, prompts) first tidies extensions.json, so an extension update
//   VS Code recorded twice stops showing "Restart Required" after the reload.
// Everything for Claude Code's panel (tabs, history, looks) is its own extension: Essentials for Claude Code.
const { execFile, spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const fs = require('fs');
const net = require('net');
const os = require('os');
const vscode = require('vscode');
const path = require('path');

const t = vscode.l10n.t;
const config = () => vscode.workspace.getConfiguration('speysTools');

// Hidden command VS Code registers per repo for the Repositories menu (ends in "scm<N>").
const TOGGLE = 'workbench.scm.action.toggleRepositoryVisibility.';
const STATE_KEY = 'speysTools.current';
const TAB_KEY = 'speysTools.tab';

let item;
let context;
let currentUri; // uri of the selected workspace folder (string)
const ranCommand = new WeakSet(); // terminals that have run a command

function activate(ctx) {
  context = ctx;
  item = vscode.window.createStatusBarItem('speysTools', vscode.StatusBarAlignment.Left, 10001);
  item.name = 'Speys Tools';
  item.command = 'speysTools.pick';

  ctx.subscriptions.push(
    item,
    vscode.commands.registerCommand('speysTools.pick', () => pick()),
    vscode.commands.registerCommand('speysTools.tab', (n) => TABS[n - 1] && (openPick ? openPick.show(TABS[n - 1]) : pick(TABS[n - 1]))),
    vscode.commands.registerCommand('speysTools.openInBrowser', openInBrowser),
    vscode.commands.registerCommand('speysTools.runTerminal', runTerminal),
    vscode.commands.registerCommand('speysTools.openSite', openSite),
    vscode.commands.registerCommand('speysTools.stopTerminal', stopTerminal),
    vscode.commands.registerCommand('speysTools.addTerminal', addTerminal),
    vscode.commands.registerCommand('speysTools.removeTerminal', removeTerminal),
    vscode.commands.registerCommand('speysTools.editTerminals', () => editSetting('terminals')),
    vscode.commands.registerCommand('speysTools.addShortcut', addShortcut),
    vscode.commands.registerCommand('speysTools.removeShortcut', removeShortcut),
    vscode.commands.registerCommand('speysTools.reloadWindow', reloadWindow),
    vscode.window.onDidStartTerminalShellExecution((e) => ranCommand.add(e.terminal)),
    vscode.workspace.onDidChangeWorkspaceFolders(render),
  );

  createPanel(ctx);

  currentUri = ctx.workspaceState.get(STATE_KEY);
  render();
  watchScmSelection();
}

// ---- extension updates ----
// Two VS Code instances on one extensions folder (a second one with its own --user-data-dir, say)
// can each record the same update in extensions.json. An extension listed there twice keeps
// "Restart Required" in the Extensions view, and reloading does not clear it. Before a reload, keep
// the newest copy of each and put the others in `.obsolete`: VS Code deletes those folders on start.

const RELOAD = 'workbench.action.reloadWindow';
const viaTidy = (command) => (command === RELOAD ? 'speysTools.reloadWindow' : command);

// 1.10.2 vs 1.9.0 → positive. Pre-release tags are ignored.
function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

// extensions.json entries → { keep, drop }: one entry per extension (and platform), the newest.
function dedupeExtensions(list) {
  const newest = new Map();
  for (const e of list) {
    const key = `${String(e?.identifier?.id ?? '').toLowerCase()}|${e?.metadata?.targetPlatform ?? e?.targetPlatform ?? ''}`;
    const seen = newest.get(key);
    if (!seen || compareVersions(e.version, seen.version) > 0) newest.set(key, e);
  }
  const winners = new Set(newest.values());
  return { keep: list.filter((e) => winners.has(e)), drop: list.filter((e) => !winners.has(e)) };
}

async function tidyExtensions() {
  const dir = path.dirname(context.extension.extensionPath);
  const file = path.join(dir, 'extensions.json');
  try {
    const list = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    if (!Array.isArray(list)) return;
    const { keep, drop } = dedupeExtensions(list);
    if (!drop.length) return;
    const obsoleteFile = path.join(dir, '.obsolete');
    let obsolete = {};
    try {
      obsolete = JSON.parse(await fs.promises.readFile(obsoleteFile, 'utf8')) ?? {};
    } catch {}
    for (const e of drop) if (e.relativeLocation) obsolete[e.relativeLocation] = true;
    await fs.promises.writeFile(obsoleteFile, JSON.stringify(obsolete));
    await fs.promises.writeFile(file, JSON.stringify(keep));
  } catch {} // no extensions.json here (F5 run) or unreadable: reload anyway
}

async function reloadWindow() {
  await tidyExtensions();
  return vscode.commands.executeCommand(RELOAD);
}

// ---- status bar ----

function folders() {
  return vscode.workspace.workspaceFolders ?? [];
}

function currentFolder() {
  const all = folders();
  return (
    all.find((f) => f.uri.toString() === currentUri) ??
    (vscode.window.activeTextEditor && vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri)) ??
    all[0]
  );
}

// Repos inside a folder: its cloned git submodules (`.gitmodules` → path), then repos of their
// own one level down (a nested repo the folder's git ignores, like a private data folder).
function submodules(folder) {
  const root = folder.uri.fsPath;
  let text = '';
  try {
    text = fs.readFileSync(path.join(root, '.gitmodules'), 'utf8');
  } catch {}
  const declared = [...text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map((m) => path.join(root, m[1]));
  return [...new Set([...declared, ...subdirs(root)])]
    .filter(isGit)
    .map((dir) => ({ name: path.basename(dir), uri: vscode.Uri.file(dir), folder, sub: true }));
}

// Everywhere you can switch to: workspace folders, each followed by its submodules.
function targets() {
  return folders().flatMap((f) => [{ name: f.name, uri: f.uri, folder: f }, ...submodules(f)]);
}

function currentTarget() {
  const found = targets().find((t) => t.uri.toString() === currentUri);
  if (found) return found;
  const f = currentFolder();
  return { name: f.name, uri: f.uri, folder: f };
}

function render() {
  const all = folders();
  // Shown with a single folder too: "Add folder…" lives here.
  if (all.length < 1) return item.hide();
  const target = currentTarget();
  item.text = target.sub ? `$(repo) ${target.folder.name} › ${target.name}` : `$(repo) ${target.name}`;
  item.tooltip = t('Switch project · reorder · add / remove');
  item.show();
}

function setCurrent(target) {
  currentUri = target.uri.toString();
  context.workspaceState.update(STATE_KEY, currentUri);
  render();
}

let openPick; // the list that is open now: Cmd+E again switches its tab

const TABS = ['repos', 'shortcuts'];
const TAB_NAMES = { repos: () => t('Repo Switcher'), shortcuts: () => t('Shortcuts') };

// The tab buttons at the top right. A button can only hold an icon, so the active tab's
// icon is filled and blue; its own SVGs because a ThemeIcon's color isn't used on a button.
function tabButtons(active) {
  return TABS.map((name) => {
    const icon = (theme) => vscode.Uri.file(path.join(__dirname, 'images', `tab-${name}-${name === active ? 'on' : 'off'}-${theme}.svg`));
    return { id: name, iconPath: { dark: icon('dark'), light: icon('light') }, tooltip: `${TAB_NAMES[name]()} (⌘${TABS.indexOf(name) + 1})` };
  });
}

// ---- shortcuts: commands pinned in the `shortcuts` setting ----

function shortcutList() {
  const list = config().get('shortcuts');
  return Array.isArray(list) ? list.filter((s) => s && typeof s.label === 'string' && typeof s.command === 'string') : [];
}

const saveShortcuts = (list) => config().update('shortcuts', list, vscode.ConfigurationTarget.Global);

// Titles of the commands extensions contribute. Built-in commands have none: they show their id.
function commandTitles() {
  const titles = new Map();
  for (const ext of vscode.extensions.all ?? []) {
    for (const c of ext.packageJSON?.contributes?.commands ?? []) {
      if (typeof c.title !== 'string' || c.title.startsWith('%')) continue;
      titles.set(c.command, typeof c.category === 'string' && !c.category.startsWith('%') ? `${c.category}: ${c.title}` : c.title);
    }
  }
  return titles;
}

// workbench.action.reloadWindow → Reload Window
const prettyCommand = (id) =>
  (id.split('.').pop() ?? id).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

async function addShortcut() {
  const titles = commandTitles();
  const ids = (await vscode.commands.getCommands(true)).filter((id) => !id.startsWith('_')).sort();
  const picked = await vscode.window.showQuickPick(
    ids.map((id) => ({ label: titles.get(id) ?? id, description: titles.has(id) ? id : undefined, id })),
    { placeHolder: t('Command to pin'), matchOnDescription: true },
  );
  if (!picked) return;
  const label = await vscode.window.showInputBox({ prompt: t('Name'), value: titles.get(picked.id) ?? prettyCommand(picked.id) });
  if (!label) return;
  await saveShortcuts([...shortcutList(), { label, command: picked.id }]);
}

// One list, two tabs. It stays open, so you can still pick after reordering or removing.
async function pick(wanted) {
  // Without a tab asked for, it opens on the one you left it on.
  const saved = context.workspaceState.get(TAB_KEY);
  const tab = wanted ?? (TABS.includes(saved) ? saved : 'repos');
  if (openPick) {
    if (wanted) return openPick.show(wanted);
    return; // Cmd+E again with the list open: nothing
  }
  const BUTTONS = {
    up: { id: 'up', iconPath: new vscode.ThemeIcon('arrow-up'), tooltip: t('Move up') },
    down: { id: 'down', iconPath: new vscode.ThemeIcon('arrow-down'), tooltip: t('Move down') },
    remove: { id: 'remove', iconPath: new vscode.ThemeIcon('close'), tooltip: t("Remove from workspace (files aren't deleted)") },
  };
  const qp = vscode.window.createQuickPick();
  let focusUri;

  const refreshRepos = () => {
    const current = currentTarget().uri.toString();
    const all = folders();
    const items = [];
    // QuickPick has no right-aligned text on a row; a separator's label is drawn on the right
    // of the row below it. Left of the row there is little room (`speys › confinaid`).
    const mark = (uri) => {
      if (uri.toString() === current) items.push({ label: t('current'), kind: vscode.QuickPickItemKind.Separator });
    };
    all.forEach((f, i) => {
      mark(f.uri);
      items.push({
        label: `$(repo) ${f.name}`,
        folder: f,
        target: { name: f.name, uri: f.uri, folder: f },
        buttons: [i > 0 && BUTTONS.up, i < all.length - 1 && BUTTONS.down, BUTTONS.remove].filter(Boolean),
      });
      // Submodules sit under their folder; order and removal follow the folder.
      for (const s of submodules(f)) {
        mark(s.uri);
        items.push({
          label: `$(repo) ${f.name} › ${s.name}`,
          target: s,
        });
      }
    });
    items.push(
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      { label: `$(add) ${t('Add folder…')}`, action: addFolders, alwaysShow: true },
    );
    qp.items = items;
    // After a button: the row it was on. Otherwise the current project.
    const focus =
      items.find((it) => it.folder && it.folder.uri.toString() === focusUri) ??
      items.find((it) => it.target?.uri.toString() === current);
    if (focus) qp.activeItems = [focus];
  };

  const refreshShortcuts = () => {
    const list = shortcutList();
    const REMOVE = { id: 'remove', iconPath: new vscode.ThemeIcon('close'), tooltip: t('Remove shortcut') };
    const items = list.map((s, i) => ({
      label: `$(zap) ${s.label}`,
      description: s.command,
      shortcutIndex: i,
      shortcut: s,
      buttons: [i > 0 && BUTTONS.up, i < list.length - 1 && BUTTONS.down, REMOVE].filter(Boolean),
    }));
    items.push(
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      { label: `$(add) ${t('Add shortcut…')}`, action: () => addShortcut().then(() => pick('shortcuts')), alwaysShow: true },
    );
    qp.items = items;
  };

  const show = async (next) => {
    api.tab = next;
    context.workspaceState.update(TAB_KEY, next);
    qp.title = `Speys VSCode · ${TAB_NAMES[next]()}`;
    qp.placeholder = { repos: t('Which project?  ↑ ↓ reorder · ✕ remove'), shortcuts: t('Run a shortcut') }[next];
    qp.buttons = tabButtons(next);
    qp.value = '';
    if (next === 'repos') return refreshRepos();
    refreshShortcuts();
  };
  const api = { tab, show };
  openPick = api;

  const sub = vscode.workspace.onDidChangeWorkspaceFolders(() => api.tab === 'repos' && refreshRepos());
  qp.onDidTriggerButton((button) => show(button.id));
  const changes = vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('speysTools.shortcuts') && api.tab === 'shortcuts' && refreshShortcuts());
  qp.onDidTriggerItemButton(async ({ item, button }) => {
    if (item.shortcut) {
      const list = shortcutList();
      const i = item.shortcutIndex;
      if (button.id === 'remove') list.splice(i, 1);
      else {
        const j = button.id === 'up' ? i - 1 : i + 1;
        [list[i], list[j]] = [list[j], list[i]];
      }
      return saveShortcuts(list);
    }
    if (!item.folder) return;
    focusUri = item.folder.uri.toString();
    if (button.id === 'up') await move(item.folder, -1);
    if (button.id === 'down') await move(item.folder, 1);
    if (button.id === 'remove') await remove(item.folder);
  });
  qp.onDidAccept(() => {
    const [choice] = qp.selectedItems;
    qp.hide();
    if (choice?.target) switchTo(choice.target);
    else if (choice?.shortcut) vscode.commands.executeCommand(viaTidy(choice.shortcut.command), ...(choice.shortcut.args ?? []));
    else if (choice?.action) choice.action();
  });
  qp.onDidHide(() => {
    openPick = undefined;
    sub.dispose();
    changes.dispose();
    qp.dispose();
  });
  qp.show();
  show(tab);
}

// ---- workspace: reorder, remove, add ----

// VS Code restarts extensions when the first folder changes (Claude Code's session included).
async function confirmFirstChange() {
  const ok = t('Continue');
  const answer = await vscode.window.showWarningMessage(
    t("Changing the first folder makes VS Code restart every extension, Claude Code's session included. Continue?"),
    { modal: true },
    ok,
  );
  return answer === ok;
}

// Keep a folder's custom name; otherwise don't write "name" to the workspace file.
function spec(f) {
  return f.name === path.basename(f.uri.fsPath) ? { uri: f.uri } : { uri: f.uri, name: f.name };
}

// Swaps with a neighbor. `updateWorkspaceFolders` can't be called again until its change event
// arrives, so both folders are rewritten in one call.
async function move(folder, delta) {
  const all = folders();
  const i = folder.index;
  const j = i + delta;
  if (j < 0 || j >= all.length) return;
  const start = Math.min(i, j);
  if (start === 0 && !(await confirmFirstChange())) return;
  vscode.workspace.updateWorkspaceFolders(start, 2, spec(all[start + 1]), spec(all[start]));
}

async function remove(folder) {
  if (folder.index === 0 && !(await confirmFirstChange())) return;
  vscode.workspace.updateWorkspaceFolders(folder.index, 1);
}

// Root searched for folders to add: the setting, or the folder the workspace lives in
// (`Work/clients/clients.code-workspace` → `Work/clients`; without a workspace file, the
// folder above the first folder). Looking one level higher listed every other project too.
function addRoot() {
  const configured = config().get('addRoot');
  if (configured) return configured.replace(/^~(?=$|\/)/, require('os').homedir());
  const ws = vscode.workspace.workspaceFile;
  if (ws?.scheme === 'file') return path.dirname(ws.fsPath);
  const first = folders()[0];
  return first ? path.dirname(first.uri.fsPath) : undefined;
}

function subdirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
      .map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

const isGit = (dir) => fs.existsSync(path.join(dir, '.git'));

// Everything directly inside `dir` except folders already in the workspace: plain folders first
// (you open those to look inside), then git repos.
function listDir(dir) {
  const open = folders().map((f) => norm(f.uri.fsPath));
  return subdirs(dir)
    .filter((d) => !open.includes(norm(d)))
    .map((d) => ({ dir: d, git: isGit(d), inside: subdirs(d).length > 0 }))
    .sort((a, b) => a.git - b.git || a.dir.localeCompare(b.dir));
}

// Multi-select list of folders. It starts at the root and shows its folders only: the › button on a
// row opens it, ← at the top goes back, and ticks are kept while you move around.
// "Choose another folder…" is a button at the top right, not a row.
async function addFolders() {
  const root = addRoot();
  const qp = vscode.window.createQuickPick();
  qp.canSelectMany = true;
  qp.placeholder = root ? t('Folders to add to the workspace (under {0})', path.basename(root)) : t('Folders to add to the workspace');
  const ENTER = { id: 'enter', iconPath: new vscode.ThemeIcon('chevron-right'), tooltip: t('Open folder') };
  const BACK = { id: 'back', iconPath: new vscode.ThemeIcon('arrow-left'), tooltip: t('Back') };
  const BROWSE = { id: 'browse', iconPath: new vscode.ThemeIcon('folder-opened'), tooltip: t('Choose another folder…') };

  const ticked = new Set(); // folders ticked anywhere
  const trail = []; // folders we came from
  let dir = root;
  let shown = [];
  let swapping = false;

  const show = () => {
    swapping = true; // replacing the rows clears their ticks: not the user's doing
    shown = (dir ? listDir(dir) : []).map(({ dir: d, git, inside }) => ({
      label: `${git ? '$(repo)' : '$(folder)'} ${path.basename(d)}`,
      dir: d,
      buttons: inside ? [ENTER] : [],
    }));
    qp.items = shown;
    qp.selectedItems = shown.filter((it) => ticked.has(it.dir));
    qp.title = dir && dir !== root ? path.relative(root, dir) : undefined;
    qp.buttons = trail.length ? [BACK, BROWSE] : [BROWSE];
    swapping = false;
  };

  // Ticked rows, plus folders chosen in the dialog.
  const uris = await new Promise((resolve) => {
    let done = false;
    let browsing = false; // the dialog opens while the list hides
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
      qp.dispose();
    };
    qp.onDidChangeSelection((picked) => {
      if (swapping) return;
      for (const it of shown) ticked.delete(it.dir);
      for (const it of picked) ticked.add(it.dir);
    });
    qp.onDidTriggerItemButton(({ item }) => {
      trail.push(dir);
      dir = item.dir;
      show();
    });
    qp.onDidAccept(() => finish([...ticked].map((d) => vscode.Uri.file(d))));
    qp.onDidHide(() => browsing || finish([]));
    qp.onDidTriggerButton(async (button) => {
      if (button.id === 'back') {
        dir = trail.pop();
        return show();
      }
      browsing = true;
      const chosen = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: true,
        defaultUri: root ? vscode.Uri.file(root) : undefined,
        openLabel: t('Add to workspace'),
      });
      finish([...ticked].map((d) => vscode.Uri.file(d)).concat(chosen ?? []));
    });
    show();
    qp.show();
  });
  if (!uris.length) return;
  // Added at the end: the first folder doesn't change, so extensions don't restart.
  const changed = folderChange();
  if (!vscode.workspace.updateWorkspaceFolders(folders().length, 0, ...uris.map((uri) => ({ uri })))) return;
  await changed;
  // Then switch to the first one added, so you don't have to pick it again.
  const added = folders().find((f) => norm(f.uri.fsPath) === norm(uris[0].fsPath));
  if (added) await switchTo({ name: added.name, uri: added.uri, folder: added });
}

// Resolves on the next workspace folder change (or after 2 s, if none comes).
function folderChange() {
  return new Promise((resolve) => {
    const sub = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      sub.dispose();
      resolve();
    });
    setTimeout(() => {
      sub.dispose();
      resolve();
    }, 2000);
  });
}

// With `moveToBottom` on, the picked folder moves to the bottom of the workspace: always last in the
// Explorer, expanded. The first folder doesn't move (extensions would restart). Folders after it are
// rewritten in one call; the Git extension doesn't close repos that stay in the workspace.
async function moveToBottom(folder) {
  if (!config().get('moveToBottom', false)) return;
  const all = folders();
  const i = folder.index;
  if (i === 0 || i === all.length - 1) return;
  const changed = folderChange();
  const rest = all.slice(i + 1).concat(folder);
  if (vscode.workspace.updateWorkspaceFolders(i, all.length - i, ...rest.map(spec))) await changed;
}

// The target is a workspace folder or a submodule in one: the workspace folder is what moves,
// while Source Control / terminal / Explorer go to the target itself.
async function switchTo(target) {
  setCurrent(target);
  await moveToBottom(target.folder).catch((err) => console.error('[speys-tools] move', err));
  await showInScm(target).catch((err) => console.error('[speys-tools] scm', err));
  await openTerminal(target);
  await showInExplorer(target).catch((err) => console.error('[speys-tools] explorer', err));
}

// ---- Explorer ----

// Collapses everything else in the Explorer, then selects and opens the root folder. Collapsing
// first matters: on an open folder `list.expand` moves the selection to its first child instead.
// `revealInExplorer` switches the sidebar to the Explorer and focuses the tree (for `list.expand`).
async function showInExplorer(folder) {
  await vscode.commands.executeCommand('workbench.view.explorer');
  await vscode.commands.executeCommand('workbench.files.action.collapseExplorerFolders');
  await vscode.commands.executeCommand('revealInExplorer', folder.uri);
  await vscode.commands.executeCommand('list.expand');
}

// ---- Source Control ----

// macOS can keep file names in NFD ("ü" as two characters), so normalize before comparing.
function norm(p) {
  return path.resolve(p).normalize('NFC');
}

function isInside(child, parent) {
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(p + path.sep);
}

async function gitModel() {
  const ext = vscode.extensions.getExtension('vscode.git');
  if (!ext) return undefined;
  const exports = ext.isActive ? ext.exports : await ext.activate();
  // The Git extension's internal model: this is where repo -> sourceControl.handle comes from.
  return exports?.model;
}

// The repo's vscode.SourceControl. Since VS Code 1.149 the Git extension wraps it, so
// `repo.sourceControl` is the wrapper and the SourceControl is one level down.
function scmOf(repo) {
  const sc = repo.sourceControl;
  return sc?.sourceControl ?? sc;
}

function repoRoot(repo) {
  return scmOf(repo)?.rootUri?.fsPath ?? repo.root;
}

// "Speys Tools" in the Output panel: why a switch left Source Control where it was.
let logChannel;
function log() {
  logChannel ??= vscode.window.createOutputChannel('Speys Tools', { log: true });
  return logChannel;
}

function scmId(repo) {
  return `scm${scmOf(repo)?.handle}`;
}

async function showInScm(folder) {
  const model = await gitModel();
  const find = () => {
    const repos = (model?.repositories ?? []).filter((r) => !scmOf(r)?.isHidden);
    return { repos, target: repos.find((r) => norm(repoRoot(r)) === norm(folder.uri.fsPath)) };
  };
  let { repos, target } = find();
  // Git doesn't find a repo inside a folder its parent ignores: open it, so it shows in
  // Source Control and its files aren't greyed out as the parent's ignored files.
  if (!target && folder.sub) {
    await vscode.commands.executeCommand('git.openRepository', folder.uri.fsPath);
    ({ repos, target } = find());
  }

  const mode = vscode.workspace.getConfiguration('scm').get('repositories.selectionMode');
  if (mode !== 'single') return log().info(`scm: selectionMode is "${mode}", not "single"; Source Control left as is`);
  if (!target) {
    const known = repos.map(repoRoot).join(', ') || 'none';
    return log().warn(`scm: no open git repo at ${folder.uri.fsPath} (repos: ${known})`);
  }

  // The commands are registered by the Source Control view once it has been created, which can
  // be a moment after it opens: wait for them instead of looking once.
  const id = TOGGLE + scmId(target);
  let commands = new Set(await vscode.commands.getCommands(true));
  if (!commands.has(id)) {
    await vscode.commands.executeCommand('workbench.view.scm');
    for (let i = 0; i < 20 && !commands.has(id); i++) {
      await new Promise((r) => setTimeout(r, 100));
      commands = new Set(await vscode.commands.getCommands(true));
    }
    if (!commands.has(id)) return log().warn(`scm: ${id} not registered for ${repoRoot(target)}`);
  }

  // The command is a toggle: it hides the target if already visible. The visible repo can't be
  // read, so we toggle another repo first and then the target; in "single" mode only the target
  // ends up visible, whatever the starting state.
  const other = repos.find((r) => r !== target && commands.has(TOGGLE + scmId(r)));
  if (other) await vscode.commands.executeCommand(TOGGLE + scmId(other));
  await vscode.commands.executeCommand(TOGGLE + scmId(target));
}

// When the user picks a repo in the Repositories section, update the button text too.
async function watchScmSelection() {
  const model = await gitModel().catch(() => undefined);
  if (!model) return;

  const watch = (repo) => {
    const sc = scmOf(repo);
    if (!sc?.onDidChangeSelection) return;
    context.subscriptions.push(
      sc.onDidChangeSelection((selected) => {
        if (!selected) return;
        const target = targets().find((t) => norm(t.uri.fsPath) === norm(repoRoot(repo)));
        if (target && target.uri.toString() !== currentUri) setCurrent(target);
      }),
    );
  };

  model.repositories.forEach(watch);
  if (model.onDidOpenRepository) context.subscriptions.push(model.onDidOpenRepository(watch));
}

// ---- Speys panel: the Speys icon in the activity bar ----

// Native tree views, flat lists. VS Code asks for the rows only while a view is shown, so nothing
// is built (and no port is checked) for a closed one.
class ListView {
  constructor(rows) {
    this.rows = rows;
    this.changed = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.changed.event;
  }
  refresh() {
    this.changed.fire();
  }
  getTreeItem(row) {
    return row;
  }
  getChildren(row) {
    return row ? [] : this.rows();
  }
}

const panel = {};

function createPanel(ctx) {
  panel.terminals = new ListView(terminalRows);
  panel.shortcuts = new ListView(shortcutRows);
  const terminalsView = vscode.window.createTreeView('speysTools.terminals', { treeDataProvider: panel.terminals });
  const refreshTerminals = refreshServers;
  output.label = ctx.workspaceState.get(OUTPUT_KEY);
  ctx.subscriptions.push(
    terminalsView,
    vscode.window.registerFileDecorationProvider(folderDecorations),
    // Back in the window: a server may have stopped or been started in a terminal meanwhile.
    vscode.window.onDidChangeWindowState((e) => e.focused && serverStates()),
    vscode.window.createTreeView('speysTools.shortcuts', { treeDataProvider: panel.shortcuts }),
    vscode.window.registerWebviewViewProvider('speysTools.output', { resolveWebviewView }, { webviewOptions: { retainContextWhenHidden: false } }),
    // A server can be started or stopped outside: look at the ports again when the list comes back.
    terminalsView.onDidChangeVisibility((e) => e.visible && refreshTerminals()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('speysTools.terminals')) refreshTerminals();
      if (e.affectsConfiguration('speysTools.shortcuts')) panel.shortcuts.refresh();
    }),
    { dispose: stopFollowing },
  );
  serverStates();
  // 0.7.1 moved VS Code's whole Terminal view into the Speys panel; servers no longer use terminals,
  // so it goes back to the bottom panel (its own container, also called `terminal`).
  if (ctx.globalState?.get('speysTools.terminalMoved')) {
    setTimeout(async () => {
      try {
        await vscode.commands.executeCommand('vscode.moveViews', { viewIds: ['terminal'], destinationId: 'terminal' });
      } catch (err) {
        log().warn(`terminal: could not move the Terminal view back: ${err?.message ?? err}`);
      }
      ctx.globalState.update('speysTools.terminalMoved', undefined);
    }, 1500);
  }
}

function shortcutRows() {
  return shortcutList().map((s, index) => {
    const row = new vscode.TreeItem(s.label);
    row.iconPath = new vscode.ThemeIcon('zap');
    row.tooltip = s.command;
    row.contextValue = 'shortcut';
    row.index = index;
    row.command = { title: s.label, command: viaTidy(s.command), arguments: s.args ?? [] };
    return row;
  });
}

function removeShortcut(row) {
  if (row?.index === undefined) return;
  return saveShortcuts(shortcutList().filter((_, i) => i !== row.index));
}

// Opens settings.json at one of our settings.
function editSetting(key) {
  return vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: `speysTools.${key}` } });
}

// ---- Speys panel: dev servers ----

// A server runs as a background process, not in a terminal, so the bottom panel keeps only your own
// terminals. Its output goes to a file, shown by the Output view of the Speys panel. The process is
// detached, so like a terminal it lives on through a window reload; ■ stops it.
const SERVERS_KEY = 'speysTools.servers'; // label → { pid, startedAt }
const OUTPUT_KEY = 'speysTools.output'; // the server the Output view shows

function terminalList() {
  const list = config().get('terminals');
  return Array.isArray(list) ? list.filter((e) => e && typeof e.label === 'string' && e.label && typeof e.cwd === 'string') : [];
}

const expandHome = (p) => p.replace(/^~(?=$|[\\/])/, os.homedir());

const servers = () => context?.globalState?.get(SERVERS_KEY) ?? {};

function saveServer(label, rec) {
  const all = { ...servers() };
  if (rec) all[label] = rec;
  else delete all[label];
  return context.globalState.update(SERVERS_KEY, all);
}

// The server's process, if it was started from here and still runs. A record from before the computer
// restarted is stale: its pid may belong to another program by now.
function serverProcess(entry) {
  const rec = servers()[entry.label];
  if (!rec?.pid || rec.startedAt < Date.now() - os.uptime() * 1000) return undefined;
  try {
    process.kill(rec.pid, 0);
    return rec;
  } catch {
    return undefined;
  }
}

const logFile = (label) => path.join(context.globalStorageUri.fsPath, 'servers', `${encodeURIComponent(label)}.log`);

// The port of a site on this computer; none for a site elsewhere.
function localPort(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)localhost$|^127\.0\.0\.1$|^\[::1\]$/.test(u.hostname)) return undefined;
    return Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  } catch {
    return undefined;
  }
}

// Whether something listens on the port. A TCP connection rather than a request: `my.localhost`
// doesn't resolve everywhere, and a dev server can take seconds to answer its first page.
function listening(port, timeout = 400) {
  if (!port) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.connect({ host: 'localhost', port, autoSelectFamily: true });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function waitForPort(port, ms = 120000, alive = () => true) {
  for (const end = Date.now() + ms; Date.now() < end && alive(); ) {
    if (await listening(port)) return true;
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
}

// Running: its port answers, or it has no port and its process lives. `proc`: started from here.
async function serverStates() {
  const list = terminalList();
  const up = await Promise.all(list.map((e) => listening(localPort(e.url))));
  const states = list.map((entry, index) => {
    const proc = serverProcess(entry);
    return { entry, index, proc, running: !!(up[index] || (!localPort(entry.url) && proc)) };
  });
  markFolders(states);
  return states;
}

function refreshServers() {
  panel.terminals?.refresh();
  serverStates();
}

// Green: it runs. Spinning: started, the port doesn't answer yet.
async function terminalRows() {
  return (await serverStates()).map(({ entry, index, proc, running }) => {
    const row = new vscode.TreeItem(entry.label);
    row.entry = entry;
    row.index = index;
    row.description = entry.url ? entry.url.replace(/^https?:\/\//, '').replace(/\/$/, '') : undefined;
    row.iconPath = running
      ? new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('testing.iconPassed'))
      : new vscode.ThemeIcon(proc ? 'loading~spin' : 'circle-outline');
    row.tooltip = [entry.command, entry.cwd].filter(Boolean).join('\n');
    row.contextValue = ['server', entry.url && 'site', (proc || running) && 'open'].filter(Boolean).join(' ');
    row.command = { title: t('Start'), command: 'speysTools.runTerminal', arguments: [row] };
    return row;
  });
}

// Shows the server's output, starting it first when it isn't running. When its port is already
// taken (started in a terminal of yours), nothing starts: a second dev server would fight the first.
async function runTerminal(arg) {
  const entry = await entryFor(arg, (s) => !s.running);
  if (!entry) return;
  if (serverProcess(entry)) return showOutput(entry.label);
  if (await listening(localPort(entry.url))) {
    return vscode.window.setStatusBarMessage(t('{0} is already running in another terminal', entry.label), 4000);
  }
  startServer(entry);
}

/**
 * PATH for a server's command. VS Code opened from the Dock doesn't always get the login shell's PATH, and the command
 * then fails with "bun: command not found": the usual places of bun and Homebrew are added after what is there.
 */
function toolPath(current = '') {
  const parts = current.split(path.delimiter).filter(Boolean);
  if (process.platform === 'win32') return parts.join(path.delimiter);
  const usual = [path.join(os.homedir(), '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  return [...parts, ...usual.filter((dir) => !parts.includes(dir))].join(path.delimiter);
}

function startServer(entry) {
  const cwd = expandHome(entry.cwd);
  if (!fs.existsSync(cwd) || !entry.command) {
    vscode.window.showWarningMessage(entry.command ? t('Folder not found: {0}', cwd) : t('{0} has no command', entry.label));
    return undefined;
  }
  const file = logFile(entry.label);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const out = fs.openSync(file, 'w'); // a new start, a fresh log
  const command = needsInstall(cwd) ? `bun install && ${entry.command}` : entry.command;
  let child;
  try {
    fs.writeSync(out, `$ ${command}\n`);
    // The output goes straight to the file, so it keeps being written after a window reload.
    // FORCE_COLOR: most tools drop their colors when the output isn't a terminal.
    child = spawn(command, {
      cwd,
      shell: true,
      detached: process.platform !== 'win32', // its own process group, stopped as a whole
      windowsHide: true,
      stdio: ['ignore', out, out],
      env: { ...process.env, PATH: toolPath(process.env.PATH), FORCE_COLOR: '1' },
    });
  } finally {
    fs.closeSync(out);
  }
  if (!child.pid) {
    vscode.window.showWarningMessage(t('Could not start {0}', entry.label));
    return undefined;
  }
  child.unref();
  child.on('exit', () => setTimeout(refreshServers, 300));
  const rec = { pid: child.pid, startedAt: Date.now() };
  saveServer(entry.label, rec);
  showOutput(entry.label);
  refreshServers();
  const port = localPort(entry.url);
  if (port) waitForPort(port, 120000, () => !!serverProcess(entry)).then(refreshServers);
  return rec;
}

// A project that was never installed: it has packages but no node_modules. A folder that only runs
// another one (`cd frontend && …`) lists no packages of its own and is left alone.
function needsInstall(cwd) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    return deps.length > 0 && !fs.existsSync(path.join(cwd, 'node_modules'));
  } catch {
    return false;
  }
}

// Opens the site, starting its server first when nothing listens on the port yet.
async function openSite(arg) {
  const entry = await entryFor(arg, (s) => !!s.entry.url);
  if (!entry?.url) return;
  const port = localPort(entry.url);
  if (port && !(await listening(port))) {
    if (!serverProcess(entry) && !startServer(entry)) return;
    const up = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: t('Waiting for {0}…', entry.label) },
      () => waitForPort(port, 120000, () => !!serverProcess(entry)),
    );
    if (!up) return vscode.window.showWarningMessage(t('{0} did not start on port {1}; see its output.', entry.label, port));
  }
  openUrl(entry.url);
}

function openUrl(url) {
  const browser = config().get('browser');
  if (process.platform === 'darwin' && browser) {
    execFile('open', ['-a', browser, url], (err) => {
      if (err) vscode.window.showErrorMessage(t('Could not open {0}: {1}', browser, err.message));
    });
  } else {
    vscode.env.openExternal(vscode.Uri.parse(url));
  }
}

// The whole process group (the shell, the dev server and what it started): politely, then for good.
function killServer(pid, signal) {
  try {
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
    else process.kill(-pid, signal);
  } catch {}
}

function killPid(pid, signal) {
  try {
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
    else process.kill(pid, signal);
  } catch {}
}

// The processes listening on a port of this computer.
function portPids(port) {
  if (!port) return Promise.resolve([]);
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('netstat', ['-ano', '-p', 'TCP'], (err, out) => {
        const pids = (out || '').split('\n').filter((l) => /LISTENING/.test(l) && l.includes(`:${port} `)).map((l) => Number(l.trim().split(/\s+/).pop()));
        resolve([...new Set(pids.filter(Boolean))]);
      });
    } else {
      execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], (err, out) => {
        resolve([...new Set((out || '').split('\n').map(Number).filter(Boolean))]);
      });
    }
  });
}

async function stopTerminal(arg) {
  const entry = await entryFor(arg, (s) => !!s.proc || s.running);
  if (!entry) return;
  const rec = serverProcess(entry);
  if (!rec) {
    // Started in a terminal of yours: stop whatever listens on its port.
    const pids = await portPids(localPort(entry.url));
    for (const pid of pids) killPid(pid, 'SIGTERM');
    setTimeout(async () => {
      for (const pid of await portPids(localPort(entry.url))) killPid(pid, 'SIGKILL');
      refreshServers();
    }, 2500);
    setTimeout(refreshServers, 800);
    return;
  }
  killServer(rec.pid, 'SIGTERM');
  setTimeout(() => {
    if (serverProcess(entry)) killServer(rec.pid, 'SIGKILL');
    saveServer(entry.label, undefined);
    refreshServers();
  }, 2500);
  setTimeout(refreshServers, 800);
}

// ---- Explorer: a server's folder ----

// The Explorer has no buttons on its rows, so a folder in the Terminals list gets a badge (▶ stopped,
// ◌ starting, ● running) and Start / Open site / Stop in its right-click menu.
const folderKey = (p) => path.resolve(expandHome(p));
const marks = new Map(); // folder path → states of its servers
const marksChanged = new vscode.EventEmitter();

function markFolders(states) {
  const before = [...marks.keys()];
  marks.clear();
  for (const s of states) {
    const key = folderKey(s.entry.cwd);
    marks.set(key, [...(marks.get(key) ?? []), s]);
  }
  const where = (test) => [...marks].filter(([, list]) => list.some(test)).map(([p]) => p);
  const set = (key, value) => vscode.commands.executeCommand('setContext', key, value);
  set('speysTools.serverFolders', [...marks.keys()]);
  set('speysTools.siteFolders', where((s) => s.entry.url));
  set('speysTools.openFolders', where((s) => s.proc || s.running));
  marksChanged.fire([...new Set([...before, ...marks.keys()])].map((p) => vscode.Uri.file(p)));
}

const folderDecorations = {
  onDidChangeFileDecorations: marksChanged.event,
  provideFileDecoration(uri) {
    const list = uri.scheme === 'file' ? marks.get(uri.fsPath) : undefined;
    if (!list) return undefined;
    const labels = list.map((s) => s.entry.label).join(', ');
    if (list.some((s) => s.running)) {
      return { badge: '●', color: new vscode.ThemeColor('testing.iconPassed'), tooltip: t('{0} is running', labels) };
    }
    if (list.some((s) => s.proc)) return { badge: '◌', tooltip: t('{0} is starting', labels) };
    return { badge: '▶', tooltip: t('{0}: right click to start', labels) };
  },
};

// A row of the Terminals list carries its server; a folder from the Explorer may have several
// (two sites from one repo), then the ones `fits` keeps are offered in a list.
async function entryFor(arg, fits) {
  if (arg?.entry) return arg.entry;
  if (!arg?.fsPath) return undefined;
  const list = (await serverStates()).filter((s) => folderKey(s.entry.cwd) === path.resolve(arg.fsPath));
  const choices = list.filter(fits).length ? list.filter(fits) : list;
  if (choices.length < 2) return choices[0]?.entry;
  const picked = await vscode.window.showQuickPick(
    choices.map((s) => ({ label: s.entry.label, description: s.entry.url ?? s.entry.command, entry: s.entry })),
  );
  return picked?.entry;
}

function removeTerminal(row) {
  if (row?.index === undefined) return;
  return config().update('terminals', terminalList().filter((_, i) => i !== row.index), vscode.ConfigurationTarget.Global);
}

async function addTerminal() {
  const picked = await vscode.window.showQuickPick(
    [
      ...folders().map((f) => ({ label: `$(repo) ${f.name}`, description: f.uri.fsPath, dir: f.uri.fsPath })),
      { label: `$(folder-opened) ${t('Choose another folder…')}` },
    ],
    { placeHolder: t('Folder the server runs in') },
  );
  if (!picked) return;
  let dir = picked.dir;
  if (!dir) {
    const root = addRoot();
    const chosen = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, defaultUri: root ? vscode.Uri.file(root) : undefined });
    if (!chosen?.[0]) return;
    dir = chosen[0].fsPath;
  }
  const label = await vscode.window.showInputBox({ prompt: t('Name'), value: path.basename(dir) });
  if (!label) return;
  const command = await vscode.window.showInputBox({ prompt: t('Command'), value: 'bun run dev' });
  if (!command) return;
  const url = await vscode.window.showInputBox({ prompt: t('Address of its site (optional)'), placeHolder: 'http://localhost:3000' });
  if (url === undefined) return;
  const home = os.homedir();
  const cwd = dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir;
  const entry = { label, cwd, command, ...(url.trim() && { url: url.trim() }) };
  await config().update('terminals', [...terminalList(), entry], vscode.ConfigurationTarget.Global);
}

// ---- Speys panel: the Output view ----

// A webview that shows the end of one server's log and follows it: the file is read again every
// half second, only while the view is visible.
const output = { view: undefined, label: undefined, offset: 0, timer: undefined, decoder: undefined };

function showOutput(label) {
  output.label = label;
  context.workspaceState.update(OUTPUT_KEY, label);
  if (output.view) {
    loadOutput();
    output.view.show(true);
  } else {
    vscode.commands.executeCommand('speysTools.output.focus').then(undefined, () => {});
  }
}

function resolveWebviewView(view) {
  output.view = view;
  view.webview.options = { enableScripts: true };
  view.webview.html = outputHtml();
  view.webview.onDidReceiveMessage((m) => m === 'ready' && loadOutput());
  view.onDidChangeVisibility(() => (view.visible ? loadOutput() : stopFollowing()));
  view.onDidDispose(() => {
    output.view = undefined;
    stopFollowing();
  });
}

function readRange(file, start, end) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function loadOutput() {
  stopFollowing();
  const view = output.view;
  if (!view) return;
  view.description = output.label;
  output.decoder = new StringDecoder('utf8');
  output.offset = 0;
  let text = '';
  if (output.label) {
    try {
      const size = fs.statSync(logFile(output.label)).size;
      text = output.decoder.write(readRange(logFile(output.label), Math.max(0, size - 200000), size));
      output.offset = size;
    } catch {}
  }
  const empty = output.label ? t('No output yet') : t('Pick a server in Terminals to see its output here.');
  view.webview.postMessage({ type: 'set', text, empty });
  if (output.label && view.visible) output.timer = setInterval(followOutput, 500);
}

function followOutput() {
  const file = logFile(output.label);
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    return;
  }
  if (size < output.offset) return loadOutput(); // started again: a fresh file
  if (size === output.offset) return;
  const text = output.decoder.write(readRange(file, output.offset, size));
  output.offset = size;
  output.view?.webview.postMessage({ type: 'append', text });
}

function stopFollowing() {
  clearInterval(output.timer);
  output.timer = undefined;
}

// Terminal colors come as ANSI codes; the page turns the common ones (SGR colors, bold, dim) into the
// theme's terminal colors and drops the rest. A lone \r or "erase line" starts the line over, as a
// progress line in a terminal does.
function outputHtml() {
  const nonce = Math.random().toString(36).slice(2);
  const names = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'];
  const colors = names
    .map((n) => `.fg-ansi${n}{color:var(--vscode-terminal-ansi${n})}.fg-ansiBright${n}{color:var(--vscode-terminal-ansiBright${n})}`)
    .join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
html,body{height:100%;margin:0;padding:0}
body{color:var(--vscode-terminal-foreground,var(--vscode-foreground));font-family:var(--vscode-editor-font-family);font-size:12px;line-height:1.4}
#log{padding:4px 12px 8px;white-space:pre-wrap;word-break:break-all}
#empty{padding:8px 12px;color:var(--vscode-descriptionForeground);font-family:var(--vscode-font-family)}
.b{font-weight:bold}.d{opacity:.6}${colors}
</style></head><body><div id="empty"></div><div id="log"></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const log = document.getElementById('log'), empty = document.getElementById('empty');
const names = ${JSON.stringify(names)};
let line, style = {}, restart = false;
const newLine = () => { line = document.createElement('div'); log.appendChild(line); if (log.childElementCount > 3000) log.firstChild.remove(); };
function sgr(codes) {
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i];
    if (c === 0) style = {};
    else if (c === 1) style.b = true;
    else if (c === 2) style.d = true;
    else if (c === 22) style.b = style.d = false;
    else if (c >= 30 && c <= 37) style.fg = 'ansi' + names[c - 30];
    else if (c >= 90 && c <= 97) style.fg = 'ansiBright' + names[c - 90];
    else if (c === 39) style.fg = undefined;
    else if (c === 38 || c === 48) i += codes[i + 1] === 5 ? 2 : 4;
  }
}
function put(text) {
  if (!text) return;
  if (restart) { line.textContent = ''; restart = false; }
  const span = document.createElement('span');
  span.className = [style.b && 'b', style.d && 'd', style.fg && 'fg-' + style.fg].filter(Boolean).join(' ');
  span.textContent = text;
  line.appendChild(span);
}
function write(text) {
  const atEnd = scrollY + innerHeight >= document.body.scrollHeight - 30;
  const re = /\\x1b\\[([?0-9;]*)([A-Za-z])|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|\\x1b.|\\r\\n|\\n|\\r/g;
  let at = 0, m;
  while ((m = re.exec(text))) {
    put(text.slice(at, m.index));
    at = re.lastIndex;
    const s = m[0];
    if (s === '\\n' || s === '\\r\\n') { newLine(); restart = false; }
    else if (s === '\\r') restart = true;
    else if (m[2] === 'm') sgr((m[1] || '0').split(';').map(Number));
    else if (m[2] === 'K') line.textContent = '';
  }
  put(text.slice(at));
  empty.style.display = log.textContent ? 'none' : '';
  if (atEnd) scrollTo(0, document.body.scrollHeight);
}
addEventListener('message', ({ data }) => {
  if (data.type === 'set') { log.textContent = ''; style = {}; restart = false; newLine(); empty.textContent = data.empty; write(data.text); scrollTo(0, document.body.scrollHeight); }
  else if (data.type === 'append') write(data.text);
});
vscode.postMessage('ready');
</script></body></html>`;
}

// ---- Open in Browser ----

// VS Code doesn't let extensions put a button on an Explorer row (only decorations: a letter and
// a color), hence the right click and editor title. `openExternal` uses the system's default app
// (PDF → Preview); we want the browser, so macOS uses `open -a`.
// From the editor title the uri can be missing (PDF in a custom editor): take it from the active tab.
async function openInBrowser(uri, uris) {
  const active = vscode.window.tabGroups.activeTabGroup.activeTab?.input?.uri;
  const list = uris?.length ? uris : [uri ?? active].filter(Boolean);
  const browser = config().get('browser');
  for (const u of list) {
    if (process.platform === 'darwin' && browser) {
      execFile('open', ['-a', browser, u.fsPath], (err) => {
        if (err) vscode.window.showErrorMessage(t('Could not open {0}: {1}', browser, err.message));
      });
    } else {
      await vscode.env.openExternal(u);
    }
  }
}

// ---- terminal ----

function terminalCwd(t) {
  const cwd = t.shellIntegration?.cwd ?? t.creationOptions?.cwd;
  if (!cwd) return undefined;
  return typeof cwd === 'string' ? cwd : cwd.fsPath;
}

// Empty: the user hasn't typed, no command has run, and it's not a task or extension terminal.
function isEmpty(t) {
  if (t.exitStatus) return false;
  if ('pty' in (t.creationOptions ?? {})) return false;
  if (/^Task\b/.test(t.name)) return false;
  return !t.state.isInteractedWith && !ranCommand.has(t);
}

async function openTerminal(folder) {
  const target = folder.uri.fsPath;

  // Reuse an empty terminal already in the target folder.
  const idle = vscode.window.terminals.find((t) => {
    const cwd = terminalCwd(t);
    return cwd && isInside(cwd, target) && isEmpty(t);
  });
  if (idle) return idle.show();

  const active = vscode.window.activeTerminal;
  if (active && isEmpty(active)) active.dispose();

  const terminal = vscode.window.createTerminal({
    name: folder.name,
    cwd: folder.uri,
    iconPath: new vscode.ThemeIcon('repo'),
  });
  terminal.show();
}

function deactivate() {}

module.exports = { activate, deactivate, dedupeExtensions, compareVersions, localPort, listening, outputHtml };
