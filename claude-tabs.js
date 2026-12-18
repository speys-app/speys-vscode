// Session tabs at the top of Claude Code's side panel, like a browser's tabs.
// `claudeTabs` runs inside Claude Code's webview: its source is put at the start of the webview's
// `index.js` (see `withWebviewHooks` in extension.js), so it is plain browser code with no imports.
//
// - A session opened in the panel gets a tab; × or a middle click closes it, + starts a new one.
// - A new session is a tab too, until it's sent or closed: what's typed in it is kept (`speysNewDraft`)
//   and put back when you come back to it. Claude Code keeps only one draft and drops it on a switch.
// - The list is kept in the webview's own state (the one Claude Code keeps `sessionID` in), so it
//   stays across reloads. Titles come from Claude Code's own `list_sessions_request`.
// - The webview can't run VS Code commands. A tab click asks Claude Code to open
//   `<scheme>://speys.tools/open?id=…` through its `open_url` request; Speys Tools' URI handler
//   then opens that session in the panel, the same way Cmd+E does.

function claudeTabs(base) {
  const real = window.acquireVsCodeApi;
  // Only the side panel: an editor tab already has VS Code's tabs, the sessions list needs none.
  // Claude Code's page sets these before its script runs.
  if (!window.IS_SIDEBAR || window.IS_FULL_EDITOR || window.IS_SESSION_LIST_ONLY) return;
  if (typeof real !== 'function' || window.__speysTabs) return;
  window.__speysTabs = true;

  const KEY = 'speysTabs';
  const DRAFT = 'speysNewDraft';
  const NEW = 'New session';
  const FRESH = 'new'; // the new session's place in `tabs`: it has no id until its first message
  let inner; // the real API: acquireVsCodeApi can be called only once, so Claude Code gets a wrapper
  let api;
  let tabs = []; // session ids, in tab order
  let current; // the session the panel shows; undefined for a new one with no message yet
  const titles = new Map();
  let bar;
  let listTimer;
  let draft = ''; // what's typed in the new session
  let sent = false; // the new session's first message went out: the id that comes next is its own

  window.acquireVsCodeApi = () => {
    if (api) return api;
    inner = real();
    const saved = inner.getState() || {};
    tabs = Array.isArray(saved[KEY]) ? saved[KEY].filter((id) => typeof id === 'string') : [];
    tabs = tabs.filter((id, i) => tabs.indexOf(id) === i);
    draft = typeof saved[DRAFT] === 'string' ? saved[DRAFT] : '';
    current = saved.sessionID;
    const here = current || FRESH;
    if (!tabs.includes(here)) tabs.push(here);
    api = {
      postMessage: (m) => {
        if (m && m.type === 'io_message' && !current) sent = true;
        return inner.postMessage(m);
      },
      getState: () => inner.getState(),
      // Claude Code writes its whole state each time: keep the tab list in it.
      setState: (s) => {
        const out = inner.setState({ ...(s || {}), [KEY]: tabs, [DRAFT]: draft });
        if (s && s.sessionID !== current) changed(s.sessionID);
        return out;
      },
    };
    return api;
  };

  const save = () => inner && inner.setState({ ...(inner.getState() || {}), [KEY]: tabs, [DRAFT]: draft });

  function changed(id) {
    current = id;
    if (!id) {
      sent = false;
      if (!tabs.includes(FRESH)) tabs.push(FRESH);
    } else if (sent && tabs.includes(FRESH) && !tabs.includes(id)) {
      // The new session got its id: its tab becomes the session's, in the same place.
      tabs[tabs.indexOf(FRESH)] = id;
      draft = '';
      sent = false;
    } else if (!tabs.includes(id)) tabs.push(id);
    save();
    render();
    askTitles();
  }

  let seq = 0;
  function request(body) {
    if (!inner) return;
    inner.postMessage({ type: 'request', requestId: `speys-tabs-${Date.now()}-${seq++}`, request: body });
  }

  const composer = () => document.querySelector('[role="textbox"][aria-label="Message input"]');

  function keepDraft() {
    const box = composer();
    if (!box || sent || !tabs.includes(FRESH)) return;
    draft = box.innerText.replace(/\n$/, '');
    save();
  }

  // Typing in the new session: keep it, so a switch to another tab doesn't lose it.
  document.addEventListener(
    'input',
    (e) => {
      if (current || !e.target || !e.target.closest) return;
      if (e.target.closest('[role="textbox"][aria-label="Message input"]')) keepDraft();
    },
    true,
  );

  function open(id) {
    if (id === (current || FRESH)) return;
    if (!current) keepDraft();
    if (id === FRESH) startNew();
    else request({ type: 'open_url', url: `${base}/open?id=${encodeURIComponent(id)}` });
  }

  function startNew() {
    if (!current) return; // already in the new session
    const button = document.querySelector('[aria-label="New session"]');
    if (!button) return;
    button.click();
    if (draft) restore(Date.now());
  }

  // Put the kept text back once the new session's empty box is on screen.
  function restore(since) {
    const box = composer();
    if (!current && box && !box.innerText.trim()) {
      box.focus();
      document.execCommand('insertText', false, draft);
      return;
    }
    if (Date.now() - since < 3000) setTimeout(() => restore(since), 50);
  }

  function close(id) {
    const i = tabs.indexOf(id);
    if (i < 0) return;
    if (id === FRESH) draft = '';
    if (tabs.length === 1 && id === FRESH && !current) {
      // The only tab, and a new session: there's nothing to go to, just empty it.
      const box = composer();
      if (box && box.innerText.trim()) {
        box.focus();
        document.execCommand('selectAll');
        document.execCommand('delete');
      }
      save();
      return;
    }
    const wasOn = id === (current || FRESH);
    tabs.splice(i, 1);
    save();
    if (wasOn) {
      const next = tabs[i] || tabs[i - 1];
      if (next) open(next);
      else startNew();
    }
    render();
  }

  // Titles: Claude Code's session list, asked for now and then while the panel is visible.
  // Claude Code's own list answers count too.
  function askTitles() {
    clearTimeout(listTimer);
    listTimer = setTimeout(askTitles, 20000);
    if (document.visibilityState === 'visible' && tabs.length) request({ type: 'list_sessions_request' });
  }

  window.addEventListener('message', (e) => {
    const m = e.data && e.data.type === 'from-extension' && e.data.message;
    const sessions = m && m.type === 'response' && m.response && m.response.type === 'list_sessions_response' && m.response.sessions;
    if (!Array.isArray(sessions)) return;
    const known = new Set();
    for (const s of sessions) {
      known.add(s.id);
      const title = s.customTitle || s.summary;
      if (title) titles.set(s.id, String(title).replace(/\s+/g, ' ').trim());
    }
    // A session that is gone (deleted, or archived) loses its tab, unless it's the one on screen.
    const before = tabs.length;
    tabs = tabs.filter((id) => id === current || id === FRESH || (known.has(id) && !sessions.find((s) => s.id === id && s.archived)));
    if (tabs.length !== before) save();
    render();
  });

  // Like Speys Browser's strip, on the panel's own colour (a darker or lighter band was rejected): the
  // open tab is a tone lighter, rounded on top, its bottom corners curving out into a thin line of the
  // same tone under the strip. Others are plain text with a thin line between them and a rounded box
  // on hover.
  const CSS = `
body.speys-has-tabs{flex-direction:column}
body.speys-has-tabs>#root{min-height:0}
#speys-tabs{--panel:var(--vscode-sideBar-background,var(--vscode-editor-background));
  --strip:var(--panel);--on:color-mix(in srgb,var(--panel),var(--vscode-foreground) 8%);--line:color-mix(in srgb,var(--vscode-foreground) 12%,transparent);
  --hover:color-mix(in srgb,var(--vscode-foreground) 6%,var(--strip));
  display:flex;align-items:flex-end;flex:none;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;
  padding:6px 8px 0 10px;background:var(--strip);border-bottom:2px solid var(--on);font-size:12px;user-select:none}
#speys-tabs::-webkit-scrollbar{display:none}
#speys-tabs .tab{position:relative;isolation:isolate;display:flex;align-items:center;min-width:48px;width:180px;flex:0 1 180px;
  height:30px;padding:0 4px 0 12px;cursor:pointer;color:var(--vscode-descriptionForeground)}
#speys-tabs .tab:not(.on)::after{content:"";position:absolute;inset:1px 3px 4px;z-index:-1;border-radius:7px;
  background-color:transparent;transition:background-color .18s ease}
#speys-tabs .tab:not(.on):hover::after{background-color:var(--hover)}
#speys-tabs .tab.on{z-index:1;background:var(--on);color:var(--vscode-foreground);border-radius:9px 9px 0 0}
#speys-tabs .tab.on::before,#speys-tabs .tab.on::after{content:"";position:absolute;bottom:0;width:9px;height:9px;pointer-events:none}
#speys-tabs .tab.on::before{left:-9px;background:radial-gradient(circle at 0 0,transparent 8.5px,var(--on) 9px)}
#speys-tabs .tab.on::after{right:-9px;background:radial-gradient(circle at 100% 0,transparent 8.5px,var(--on) 9px)}
#speys-tabs .tab+.tab:not(.on)::before{content:"";position:absolute;left:0;top:9px;bottom:9px;width:1px;background:var(--line);
  transition:opacity .18s ease}
#speys-tabs .tab.on+.tab::before,#speys-tabs .tab:hover+.tab::before,#speys-tabs .tab:not(.on):hover::before{opacity:0}
#speys-tabs .name{flex:1 1 0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;min-width:0;padding-right:4px}
#speys-tabs .x,#speys-tabs .add{display:flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:5px;flex:none;
  border:0;background:none;color:var(--vscode-descriptionForeground);padding:0;cursor:pointer;font:inherit;font-size:15px;line-height:1}
#speys-tabs .x{opacity:0;transition:opacity .15s ease,background-color .15s ease}
#speys-tabs .tab.on .x,#speys-tabs .tab:hover .x{opacity:1}
#speys-tabs .x:hover{background:color-mix(in srgb,var(--vscode-foreground) 12%,transparent)}
#speys-tabs .add{align-self:center;width:26px;height:26px;border-radius:7px;font-size:18px;margin:0 0 0 12px;transition:background-color .15s ease}
#speys-tabs .add:hover{color:var(--vscode-foreground);background:var(--hover)}
`;

  function tab(id, title, on) {
    const el = document.createElement('div');
    el.className = on ? 'tab on' : 'tab';
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', String(on));
    el.title = title;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = title;
    el.append(name);
    {
      const x = document.createElement('button');
      x.className = 'x';
      x.textContent = '×';
      x.title = 'Close';
      x.addEventListener('click', (e) => {
        e.stopPropagation();
        close(id);
      });
      el.append(x);
      el.addEventListener('click', () => open(id));
      el.addEventListener('auxclick', (e) => e.button === 1 && close(id));
    }
    return el;
  }

  function render() {
    if (!bar) return;
    const here = current || FRESH;
    const name = (id) => (id === FRESH ? NEW : titles.get(id) || 'Session');
    const items = tabs.map((id) => tab(id, name(id), id === here));
    const add = document.createElement('button');
    add.className = 'add';
    add.textContent = '+';
    add.title = NEW;
    add.addEventListener('click', () => (tabs.includes(FRESH) ? open(FRESH) : startNew()));
    bar.replaceChildren(...items, add);
    const on = bar.querySelector('.tab.on');
    if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function mount() {
    if (bar) return;
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.append(style);
    bar = document.createElement('div');
    bar.id = 'speys-tabs';
    bar.setAttribute('role', 'tablist');
    document.body.prepend(bar);
    document.body.classList.add('speys-has-tabs');
    render();
    askTitles();
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && askTitles());
  }

  if (document.body) setTimeout(mount, 0);
  else document.addEventListener('DOMContentLoaded', mount);
}

module.exports = { claudeTabs };
