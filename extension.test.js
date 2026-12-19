const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const read = (file) => readFileSync(join(__dirname, file), 'utf8');
const json = (file) => JSON.parse(read(file));
const pkg = json('package.json');

// Just enough of the `vscode` module to activate the extension without VS Code.
function loadWithStub(root = join(__dirname, 'app')) {
  const registered = [];
  const commands = {};
  const event = () => ({ dispose() {} });
  const statusBar = { show() {}, hide() {}, dispose() {} };
  const meter = { show() {}, hide() {}, dispose() {} };
  const warnings = [];
  const views = {};
  const executed = [];
  const settings = Object.fromEntries(
    Object.entries(pkg.contributes.configuration.properties).map(([k, v]) => [k.replace('speysTools.', ''), v.default]),
  );
  const updates = [];
  const folder = { name: 'app', index: 0, uri: { fsPath: root, toString: () => 'file:///app' } };
  const quickPick = {
    show() {},
    hide() {},
    dispose() {},
    onDidTriggerItemButton: event,
    onDidTriggerButton: event,
    onDidChangeSelection: event,
    onDidChangeValue: event,
    value: '',
    onDidAccept: event,
    onDidHide: event,
  };
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    StatusBarAlignment: { Left: 1 },
    QuickPickItemKind: { Separator: -1 },
    ThemeIcon: class {
      constructor(id, color) {
        this.id = id;
        this.color = color;
      }
    },
    EventEmitter: class {
      event = () => ({ dispose() {} });
      fire() {}
    },
    TreeItem: class {
      constructor(label) {
        this.label = label;
      }
    },
    TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
    ProgressLocation: { Window: 10 },
    ThemeColor: class {
      constructor(id) {
        this.id = id;
      }
    },
    Uri: { file: (fsPath) => ({ fsPath, toString: () => `file://${fsPath}` }) },
    l10n: { t: (text, ...args) => text.replace(/\{(\d+)\}/g, (m, i) => (i < args.length ? String(args[i]) : m)) },
    commands: {
      registerCommand: (id, run) => (registered.push(id), (commands[id] = run), { dispose() {} }),
      executeCommand: async (id) => executed.push(id),
    },
    extensions: { getExtension: () => undefined },
    window: {
      activeTextEditor: undefined,
      createStatusBarItem: (id) => (id === 'speysTools' ? statusBar : meter),
      showWarningMessage: async (message) => (warnings.push(message), undefined),
      createTreeView: (id, { treeDataProvider }) => (
        (views[id] = treeDataProvider), { dispose() {}, onDidChangeCheckboxState: event, onDidChangeVisibility: event }
      ),
      registerWebviewViewProvider: (id, provider) => ((views[id] = provider), { dispose() {} }),
      createQuickPick: () => quickPick,
      setStatusBarMessage() {},
      onDidStartTerminalShellExecution: event,
      onDidChangeWindowState: event,
      registerFileDecorationProvider: (provider) => ((views.decorations = provider), { dispose() {} }),
    },
    workspace: {
      workspaceFolders: [folder],
      onDidChangeWorkspaceFolders: event,
      onDidChangeConfiguration: event,
      getConfiguration: () => ({
        get: (key) => settings[key],
        update: async (key, value) => ((settings[key] = value), updates.push([key, value])),
      }),
    },
  };
  const load = Module._load;
  Module._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));
  delete require.cache[require.resolve('./extension.js')];
  try {
    return { extension: require('./extension.js'), registered, commands, statusBar, meter, quickPick, warnings, executed, views, updates, settings };
  } finally {
    Module._load = load;
  }
}

test('activates and registers every command in package.json', () => {
  const { extension, registered, statusBar } = loadWithStub();
  extension.activate({ subscriptions: [], workspaceState: { get() {}, update() {} } });
  assert.deepEqual(registered.sort(), pkg.contributes.commands.map((c) => c.command).sort());
  assert.equal(statusBar.text, '$(repo) app');
  assert.ok(statusBar.tooltip);
});

test('a submodule row shows its parent folder and the current row is active', async () => {
  const root = mkdtempSync(join(tmpdir(), 'speys-tools-'));
  try {
    writeFileSync(join(root, '.gitmodules'), '[submodule "games"]\n\tpath = games\n');
    mkdirSync(join(root, 'games', '.git'), { recursive: true });
    const { extension, commands, quickPick } = loadWithStub(root);
    const selected = `file://${join(root, 'games')}`;
    extension.activate({ subscriptions: [], workspaceState: { get: () => selected, update() {} } });
    await commands['speysTools.pick']();
    const i = quickPick.items.findIndex((it) => it.target?.sub);
    const row = quickPick.items[i];
    assert.equal(row.label, '$(repo) app › games');
    // "current" sits on the right: the label of the separator right above the row.
    assert.equal(quickPick.items[i - 1].label, 'current');
    assert.equal(quickPick.items[i - 1].kind, -1);
    assert.deepEqual(quickPick.activeItems, [row]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a nested repo one level down gets a row, plain folders and node_modules do not', async () => {
  const root = mkdtempSync(join(tmpdir(), 'speys-tools-'));
  try {
    mkdirSync(join(root, 'data', '.git'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'node_modules', 'pkg', '.git'), { recursive: true });
    mkdirSync(join(root, 'node_modules', '.git'), { recursive: true });
    const { extension, commands, quickPick } = loadWithStub(root);
    extension.activate({ subscriptions: [], workspaceState: { get() {}, update() {} } });
    await commands['speysTools.pick']();
    const rows = quickPick.items.filter((it) => it.target?.sub).map((it) => it.label);
    assert.deepEqual(rows, ['$(repo) app › data']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('settings the code reads exist in package.json', () => {
  const declared = Object.keys(pkg.contributes.configuration.properties);
  for (const [, key] of read('extension.js').matchAll(/config\(\)\.get\('(\w+)'\)/g)) {
    assert.ok(declared.includes(`speysTools.${key}`), key);
  }
});

test('every interface text has a Turkish translation', () => {
  const tr = json('l10n/bundle.l10n.tr.json');
  const used = [...read('extension.js').matchAll(/\bt\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g)].map((m) => m[2].replace(/\\(.)/g, '$1'));
  assert.ok(used.length > 0);
  for (const text of used) assert.ok(text in tr, text);
  for (const text of Object.keys(tr)) assert.ok(used.includes(text), `unused translation: ${text}`);
});

test('package.json placeholders are defined in both languages', () => {
  const keys = [...read('package.json').matchAll(/"%([\w.]+)%"/g)].map((m) => m[1]).sort();
  assert.deepEqual(Object.keys(json('package.nls.json')).sort(), keys);
  assert.deepEqual(Object.keys(json('package.nls.tr.json')).sort(), keys);
});

test('Cmd+E opens the Repo Switcher tab first, with two tab buttons', async () => {
  const { extension, commands, quickPick } = loadWithStub();
  extension.activate({ subscriptions: [], workspaceState: { get() {}, update() {} } });
  await commands['speysTools.pick']();
  assert.equal(quickPick.title, 'Speys VSCode · Repo Switcher');
  // Two tab buttons; the active tab's icon is the "on" one.
  assert.deepEqual(quickPick.buttons.map((b) => b.id), ['repos', 'shortcuts']);
  assert.match(quickPick.buttons[0].iconPath.dark.fsPath, /tab-repos-on-dark\.svg$/);
  assert.match(quickPick.buttons[1].iconPath.dark.fsPath, /tab-shortcuts-off-dark\.svg$/);
});

test('"Choose another folder…" is a button, not a row', async () => {
  const { extension, commands, quickPick } = loadWithStub();
  extension.activate({ subscriptions: [], workspaceState: { get() {}, update() {} } });
  await commands['speysTools.pick']();
  const add = quickPick.items.find((it) => it.action);
  add.action();
  assert.equal(quickPick.buttons.at(-1).tooltip, 'Choose another folder…');
  assert.ok(!quickPick.items.some((it) => /Choose another/.test(it.label)));
});

test('Add folder starts with the root\'s folders, each with a button to open it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'speys-tools-'));
  try {
    const app = join(root, 'app');
    mkdirSync(join(app, '.git'), { recursive: true });
    mkdirSync(join(root, 'customers', 'shop', '.git'), { recursive: true });
    mkdirSync(join(root, 'empty'));
    const { extension, commands, quickPick } = loadWithStub(app);
    extension.activate({ subscriptions: [], workspaceState: { get() {}, update() {} } });
    await commands['speysTools.pick']();
    quickPick.items.find((it) => it.action).action();
    // The workspace folder itself is left out; plain folders come first.
    assert.deepEqual(quickPick.items.map((it) => it.label), ['$(folder) customers', '$(folder) empty']);
    assert.equal(quickPick.items[0].buttons[0].tooltip, 'Open folder');
    assert.equal(quickPick.items[1].buttons.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('every tab icon exists in both states and themes', () => {
  for (const name of ['repos', 'shortcuts'])
    for (const state of ['on', 'off'])
      for (const theme of ['dark', 'light']) assert.ok(read(`images/tab-${name}-${state}-${theme}.svg`).startsWith('<svg'));
});

test('Cmd+E leaves Claude Code panels alone, and with the list open it does not switch tabs', async () => {
  // Inside a Claude panel the key is Essentials for Claude Code's: the next session.
  assert.match(pkg.contributes.keybindings.find((k) => k.command === 'speysTools.pick').when, /claudeVSCodePanel/);

  const { extension, commands, quickPick } = loadWithStub();
  extension.activate({ subscriptions: [], workspaceState: { get() {}, update() {} } });
  await commands['speysTools.pick']();
  const before = quickPick.buttons[0].iconPath.dark.fsPath;
  await commands['speysTools.pick'](); // Cmd+E again on the repos tab
  assert.equal(quickPick.buttons[0].iconPath.dark.fsPath, before);
});

test('the Shortcuts tab lists the pinned commands and runs one', async () => {
  const { extension, commands, quickPick } = loadWithStub();
  extension.activate({ subscriptions: [], workspaceState: { get() {}, update() {} } });
  await commands['speysTools.tab'](2); // nothing open yet: opens the list on that tab
  assert.match(quickPick.buttons[1].iconPath.dark.fsPath, /tab-shortcuts-on-dark\.svg$/);
  const rows = quickPick.items.filter((it) => it.shortcut);
  assert.deepEqual(rows.map((r) => r.shortcut.command), pkg.contributes.configuration.properties['speysTools.shortcuts'].default.map((s) => s.command));
  assert.deepEqual(rows[0].buttons.map((b) => b.id), ['down', 'remove']);
  assert.ok(quickPick.items.some((it) => it.action));
  await commands['speysTools.tab'](1); // open: switches
  assert.match(quickPick.buttons[0].iconPath.dark.fsPath, /tab-repos-on-dark\.svg$/);
});

const activated = (root) => {
  const stub = loadWithStub(root);
  stub.extension.activate({ subscriptions: [], workspaceState: { get() {}, update() {} } });
  return stub;
};

test('the Speys icon in the activity bar holds the Terminals, Output and Shortcuts views', () => {
  const { views } = activated();
  const [container] = pkg.contributes.viewsContainers.activitybar;
  assert.ok(read(container.icon).startsWith('<svg'));
  const ids = pkg.contributes.views[container.id].map((v) => v.id);
  assert.deepEqual(ids, ['speysTools.terminals', 'speysTools.output', 'speysTools.shortcuts']);
  for (const id of ids) assert.ok(views[id], id);
});

test('Terminals list: a row per server, with its address and what its buttons need', async () => {
  const { views, settings } = activated();
  settings.terminals = [
    { label: 'Web', cwd: '~/web', command: 'bun run dev', url: 'http://my.localhost:1/' },
    { label: 'Worker', cwd: '~/worker' },
    { label: 'broken' },
  ];
  const rows = await views['speysTools.terminals'].getChildren();
  assert.deepEqual(rows.map((r) => r.label), ['Web', 'Worker']);
  assert.equal(rows[0].description, 'my.localhost:1');
  assert.equal(rows[0].contextValue, 'server site');
  assert.equal(rows[1].contextValue, 'server');
  assert.equal(rows[0].command.command, 'speysTools.runTerminal');
});

test('a server folder gets ▶ in the Explorer and its right-click menu', async () => {
  const { views, settings, executed } = activated();
  settings.terminals = [{ label: 'Web', cwd: '~/web', command: 'bun run dev', url: 'http://localhost:1/' }];
  await views['speysTools.terminals'].getChildren();
  const web = join(require('node:os').homedir(), 'web');
  const mark = views.decorations.provideFileDecoration({ scheme: 'file', fsPath: web });
  assert.equal(mark.badge, '▶');
  assert.match(mark.tooltip, /Web/);
  assert.equal(views.decorations.provideFileDecoration({ scheme: 'file', fsPath: join(web, 'src') }), undefined);
  assert.ok(executed.includes('setContext'));
  const menu = pkg.contributes.menus['explorer/context'].map((m) => m.command);
  assert.ok(['speysTools.runTerminal', 'speysTools.openSite', 'speysTools.stopTerminal'].every((c) => menu.includes(c)));
});

test('only a site on this computer has a port to wait for', async () => {
  const { extension } = loadWithStub();
  assert.equal(extension.localPort('http://my.localhost:5000/app'), 5000);
  assert.equal(extension.localPort('http://127.0.0.1:8000'), 8000);
  assert.equal(extension.localPort('https://localhost'), 443);
  assert.equal(extension.localPort('https://speys.app'), undefined);
  assert.equal(extension.localPort('not a url'), undefined);
  assert.equal(await extension.listening(undefined), false);
});

test('the Output page turns terminal colors into theme colors and its script parses', () => {
  const { views } = activated();
  let html = '';
  const view = {
    webview: { set html(v) { html = v; }, options: {}, onDidReceiveMessage() {}, postMessage() {} },
    onDidChangeVisibility() {},
    onDidDispose() {},
    show() {},
  };
  views['speysTools.output'].resolveWebviewView(view);
  assert.match(html, /var\(--vscode-terminal-ansiRed\)/);
  const script = html.match(/<script nonce="\w+">([\s\S]*)<\/script>/)[1];
  new Function(script);
});

test('dedupeExtensions keeps the newest copy of an extension listed twice', () => {
  const { extension } = loadWithStub();
  const e = (id, version) => ({ identifier: { id }, version, relativeLocation: `${id}-${version}` });
  const list = [e('github.pr', '0.184.0'), e('github.pr', '0.188.0'), e('a.b', '1.0.0'), e('github.pr', '0.186.0')];
  const { keep, drop } = extension.dedupeExtensions(list);
  assert.deepEqual(keep.map((x) => x.relativeLocation), ['github.pr-0.188.0', 'a.b-1.0.0']);
  assert.deepEqual(drop.map((x) => x.relativeLocation).sort(), ['github.pr-0.184.0', 'github.pr-0.186.0']);
  assert.ok(extension.compareVersions('1.10.0', '1.9.9') > 0);
});
