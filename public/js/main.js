import { h, icon } from './dom.js';
import { store } from './store.js';
import { EditorView, showShortcuts } from './views/editor.js';
import { LayoutView } from './views/layout.js';
import { FilesView } from './views/files.js';
import { SettingsView } from './views/settings.js';
import { closeMenu } from './ui/menu.js';
import { errorToast } from './ui/dialogs.js';

const root = document.getElementById('app');
const nav = document.getElementById('nav');
let current = null;
let currentName = null;

const REPO_URL = 'https://github.com/orestes7272/rgb-commander-config-generator';

const VIEWS = {
  editor: () => new EditorView(),
  layout: () => new LayoutView(),
  files: () => new FilesView(),
  settings: () => new SettingsView(),
};

function renderNav(active) {
  const links = [
    ['editor', 'Editor', 'paint', `#/editor${store.project ? '/' + store.project.id : ''}`],
    ['layout', 'Panel layout', 'grid', '#/layout'],
    ['files', 'Files', 'folder', '#/files'],
    ['settings', 'Settings', 'settings', '#/settings'],
  ];
  const info = store.info;
  const blocked = info && (!info.outputWritable || !info.dataWritable);
  // replaceChildren() would print a null as text, so leave the warning out entirely when there's none.
  nav.replaceChildren(
    ...links.map(([id, label, ic, href]) => h('a.nav-link', { href, 'aria-current': id === active ? 'page' : null }, icon(ic, { size: 16 }), h('span', label))),
    ...(blocked
      ? [
          h(
            'a.nav-warn',
            { href: '#/settings', title: `The app (running as ${info.user}) can't write to ${!info.outputWritable ? info.outputDir : info.dataDir}. Open Settings for the fix.` },
            icon('alert', { size: 16 }),
            h('span', !info.outputWritable ? 'Output folder not writable' : 'Data folder not writable'),
          ),
        ]
      : []),
    h('button.btn.icon-only.ghost.nav-help', { type: 'button', title: 'Keyboard shortcuts (?)', 'aria-label': 'Keyboard shortcuts', onclick: () => showShortcuts() }, icon('keyboard')),
    h('a.btn.icon-only.ghost', { href: REPO_URL, target: '_blank', rel: 'noopener noreferrer', title: 'Source code and issues on GitHub', 'aria-label': 'GitHub repository' }, icon('github')),
  );
}

/** "#/editor/p_abc" -> ['editor', 'p_abc']. Anything unknown means the editor. */
function parseHash() {
  const [, name, arg] = (location.hash || '#/editor').split('/');
  let decoded = null;
  try {
    decoded = arg ? decodeURIComponent(arg) : null;
  } catch {
    // a mangled link: open the view without its argument
  }
  return [Object.hasOwn(VIEWS, name) ? name : 'editor', decoded];
}

let routeTurn = 0;

async function route() {
  const turn = ++routeTurn;
  closeMenu();
  const [viewName, arg] = parseHash();
  if (current && currentName === viewName && viewName === 'editor') {
    await current.open(arg);
    if (turn !== routeTurn) return;
    renderNav(viewName);
    document.body.dataset.view = viewName;
    return;
  }
  if (currentName === 'editor') await store.autoFlush().catch(() => {});
  // Clicked on to somewhere else while saving: that click's own call takes it from here.
  if (turn !== routeTurn) return;
  current?.unmount?.();
  current = VIEWS[viewName]();
  currentName = viewName;
  renderNav(viewName);
  await current.mount(root, arg);
  if (turn !== routeTurn) return;
  document.body.dataset.view = viewName;
  // Folder permissions can be fixed while the app is open, so re-check on navigation.
  store.refreshInfo().catch(() => {});
}

/** The desktop app quits once its window stops checking in. */
function startHeartbeat() {
  // Names this window, so closing it doesn't stop the app while another one is open.
  const id = Math.random().toString(36).slice(2);
  const ping = () => fetch(`api/desktop/ping?w=${id}`, { method: 'POST' }).catch(() => {});
  ping();
  setInterval(ping, 5000);
  window.addEventListener('pagehide', () => navigator.sendBeacon(`api/desktop/bye?w=${id}`));
}

async function boot() {
  root.replaceChildren(h('div.boot', h('div.boot-leds', [1, 2, 3].map(() => h('span'))), h('p', 'Loading…')));
  try {
    await store.boot();
  } catch (err) {
    root.replaceChildren(
      h(
        'div.boot.error',
        icon('alert', { size: 32 }),
        h('h2', 'Can’t load the app'),
        h('p', err.message),
        h('button.btn.primary', { type: 'button', onclick: () => boot() }, 'Try again'),
      ),
    );
    return;
  }
  window.addEventListener('hashchange', route);
  store.on('project', () => renderNav(currentName));
  store.on('info', () => renderNav(currentName));
  // Reported here because leaving the layout view saves it too.
  let layoutErrorAt = -Infinity;
  store.on('layout-error', () => {
    if (performance.now() - layoutErrorAt < 10000) return;
    layoutErrorAt = performance.now();
    errorToast(store.layoutError, 'The panel layout is not being saved');
  });
  if (store.info.desktop) startHeartbeat();
  await route();
}

window.addEventListener('beforeunload', (e) => {
  // Also after a failed save, when the edits only exist in this tab.
  if (store.unsaved || store.layoutUnsaved) {
    store.autoFlush();
    store.flushLayout();
    e.preventDefault();
    e.returnValue = '';
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  store.autoFlush().catch(() => {});
  store.flushLayout();
});

// Mouse clicks shouldn't leave buttons focused: Space/Enter would re-trigger them
// instead of reaching the editor shortcuts. Keyboard activation (detail 0) keeps focus.
document.addEventListener('click', (e) => {
  const control = e.target.closest?.('button, a.btn, .nav-link');
  if (control && e.detail > 0 && !control.closest('dialog')) setTimeout(() => control.blur(), 0);
});

document.addEventListener('keydown', (e) => {
  if (e.key === '?' && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && !document.querySelector('dialog[open]') && currentName !== 'editor') showShortcuts();
});

boot();
