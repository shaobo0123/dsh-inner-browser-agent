import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const PORT = 8796;
process.env.DSH_INNER_BROWSER_PORT = String(PORT);
process.env.DSH_CDP_PORT = '9';

const BASE = `http://127.0.0.1:${PORT}`;
const HEADER = 'x-dsh-inner-browser-agent';
const TOKEN = 'dsh-inner-browser-agent-bridge-v1';
const HEADERS = { 'content-type': 'application/json', [HEADER]: TOKEN };
const here = path.dirname(fileURLToPath(import.meta.url));

const { apply, name, inject } = await import('./index.js');
const { pickTarget } = await import('./cdp.js');

// 1) Host startup & tool registration
const tools = new Map();
let disposeHost;
await apply({
  tools: {
    register: (d) => (tools.set(d.name, d), () => tools.delete(d.name)),
    get: (k) => (k === 'cua_run_code' ? { name: k } : undefined),
  },
  get: (k) => (k === 'computerUse' ? { providerName: 'cua-windows' } : undefined),
  effect: (fn) => { disposeHost = fn(); },
  logger: () => ({ info() {}, warn() {} }),
});

assert.equal(name, 'dsh-inner-browser-agent');
assert.deepEqual(inject, ['tools']);
assert.equal(tools.size, 13);

const guidance = tools.get('browser_status').guidance;
assert.equal(guidance.section, 'tools:dsh-inner-browser-agent');
assert.equal(guidance.order, 'TOOL_COMPUTER_USE');
for (const t of tools.values()) assert.equal(t.guidance, guidance);
for (const term of ['browser_read', 'mode:"ax"', 'Tier 1', 'Tier 2', 'Tier 3', 'Computer Use', 'allowShell', 'Fetch.enable']) {
  assert.ok(guidance.text.includes(term), `guidance missing: ${term}`);
}

// 2) Client sandbox with stubbed <webview> & sidebarRight
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const state = { url: 'about:blank', title: 'Example Domain', zoom: 1 };
const webview = {
  isConnected: true,
  dataset: { sidebarBrowserFrame: 'webview' },
  getURL: () => state.url,
  getTitle: () => state.title,
  isLoading: () => false,
  canGoBack: () => false,
  canGoForward: () => false,
  loadURL(u) { state.url = u; state.title = 'Loaded: ' + u; },
  reload() {},
  goBack() {},
  goForward() {},
  getBoundingClientRect: () => ({ left: 700, top: 80, width: 560, height: 700 }),
  setZoomFactor(z) { state.zoom = z; },
  getZoomFactor: () => state.zoom,
  addEventListener() {},
  removeEventListener() {},
  async executeJavaScript(code) {
    if (code.includes('tab-focus-navigation')) {
      const key = (code.match(/const key = "([^"]*)"/) ?? [])[1] ?? '';
      return key === 'Tab' ? { ok: false, inapplicable: true, reason: 'tab-focus-navigation', tag: 'input' } : { ok: true, tag: 'input', key, times: 1 };
    }
    if (code.includes('native-file-dialog') && code.includes('clicked:')) {
      if (code.includes('#file-in')) return { ok: false, inapplicable: true, needsComputerUse: true, reason: 'native-file-dialog', tag: 'input', inputType: 'file', at: [100, 120], box: [50, 100, 100, 40] };
      if (code.includes('#my-canvas')) return { ok: false, inapplicable: true, reason: 'canvas-or-embedded', tag: 'canvas', at: [200, 220], box: [100, 120, 200, 200] };
      return { ok: true, clicked: { tag: 'a', text: 'More', href: 'https://iana.org' }, pointerEvents: 10, hoverOnly: false, at: [60, 40], box: [10, 30, 100, 20] };
    }
    if (code.includes('dom-value-rejected')) {
      if (code.includes('#stubborn')) return { ok: false, inapplicable: true, reason: 'dom-value-rejected', tag: 'input', value: '', at: [80, 90], box: [20, 70, 120, 40] };
      return { ok: true, tag: 'input', value: 'hello world', at: [80, 90], box: [20, 70, 120, 40] };
    }
    if (code.includes('atBoundary') && code.includes('document.scrollingElement')) {
      return { ok: true, target: 'window', moved: true, atBoundary: false, from: { x: 0, y: 0 }, to: { x: 0, y: 400 }, docH: 2000, vh: 700 };
    }
    if (code.includes('viewport: [innerWidth, innerHeight]')) {
      return { ok: true, tag: 'button', text: 'Submit', href: null, at: [120, 160], box: [80, 140, 80, 40], viewport: [560, 700], focused: false };
    }
    if (code.includes('buildAx(')) {
      return { ok: true, url: state.url, title: state.title, count: 1, text: '[e1] link "More" @0,0 100x20', nodes: [{ ref: 'e1', role: 'link', tag: 'a', name: 'More', interactive: true, box: [0, 0, 100, 20] }] };
    }
    if (code.includes('foreignObject')) return { ok: true, engine: 'svg-foreignobject', base64: Buffer.from(PNG).toString('base64'), width: 560, height: 700 };
    if (code.includes('__r')) return { ok: true, result: state.title };
    const mode = (code.match(/const mode = "([a-z]+)"/) ?? [])[1] ?? 'text';
    if (mode === 'links') return { ok: true, mode: 'links', count: 1, links: [{ text: 'More', href: 'https://iana.org' }] };
    if (mode === 'html') return { ok: true, mode: 'html', html: '<body>Example</body>' };
    if (mode === 'dom') return { ok: true, mode: 'dom', count: 1, nodes: [{ tag: 'a', text: 'More' }] };
    return { ok: true, mode: 'text', truncated: false, text: 'Example Domain' };
  },
};

let mounted = true, expanded = false, activeId = 'files', sidebarOpens = 0, loaded = null, disposeClient;
const sandbox = {
  window: {
    DSH_INNER_BROWSER_PORT: PORT,
    devicePixelRatio: 1,
    innerWidth: 1400,
    innerHeight: 900,
    __ModuleLoader__: { load(m) { loaded = m; loaded.exports = m.factory(); } },
  },
  document: {
    title: 'DeepSeek Harness',
    querySelector: (s) => (mounted && s === 'webview[data-sidebar-browser-frame="webview"]' ? webview : null),
    querySelectorAll: () => [],
  },
  fetch, AbortController, console, setTimeout, clearTimeout, setInterval, clearInterval,
  Math, JSON, Date, Promise, Object, Array, String, Number, Boolean, Error,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(here, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' });
assert.equal(loaded?.id, 'dsh-inner-browser-agent');

loaded.exports.apply({
  effect(fn) { disposeClient = fn(); },
  sidebarRight: {
    mounted: { getSnapshot: () => 'here' },
    active: () => ({ id: activeId, kind: activeId === 'local' ? 'browser' : 'files' }),
    focus: (id) => { activeId = id; },
    isExpanded: () => expanded,
    toggleExpanded: () => { expanded = !expanded; },
    openTab(_kind, opts) {
      sidebarOpens += 1;
      mounted = true;
      webview.loadURL('about:blank#lease');
      setTimeout(() => webview.loadURL(opts.params.url + 'redirected'), 30);
    },
    openTabs: { getSnapshot: () => (mounted ? [{ sessionId: 'here', tabId: 'local', kind: 'browser' }] : []) },
  },
});

for (let i = 0; i < 50; i++) {
  const h = await (await fetch(`${BASE}/health`)).json();
  if (h.clientOnline) break;
  await new Promise((r) => setTimeout(r, 50));
}

const call = (tool, args = {}) => tools.get(tool).execute(args, {});

// 3) Functional & 3-tier strategy checks
const st = await call('browser_status');
assert.equal(st.pluginVersion, '0.1.0');
assert.equal(st.strategy, 'js -> cdp -> computer-use');
assert.equal(st.config.displayMode, 'standard');
assert.equal(st.config.driverMode, 'auto');
assert.equal(st.computerUse.available, true);
assert.equal(st.page.present, true);

mounted = false;
const first = await call('browser_open', { url: 'https://example.com/' });
assert.equal(first.url, 'https://example.com/redirected');
assert.equal(sidebarOpens, 1);

const second = await call('browser_open', { url: 'https://example.com/' });
assert.equal(second.url, 'https://example.com/');
assert.equal(sidebarOpens, 1);
assert.equal(expanded, true);
assert.equal(activeId, 'local');

// Display modes
assert.equal((await call('browser_viewport', { mode: 'fast' })).mode, 'fast');
assert.equal((await call('browser_viewport', { mode: 'demo' })).mode, 'demo');
expanded = false;
await call('browser_viewport', { mode: 'background' });
await call('browser_read', { mode: 'text' });
assert.equal(expanded, false);
assert.equal((await call('browser_viewport', { mode: 'standard' })).mode, 'standard');
assert.equal((await call('browser_viewport', { zoom: 1.25 })).zoom, 1.25);
assert.equal((await call('browser_viewport', { reset: true })).zoom, 1);

// Read / eval / history / tabs / screenshot
assert.equal((await call('browser_read', { mode: 'ax' })).nodes[0].ref, 'e1');
assert.equal((await call('browser_read', { mode: 'links' })).count, 1);
assert.equal((await call('browser_eval', { code: 'return document.title' })).result, 'Loaded: https://example.com/');
assert.equal((await call('browser_history', { action: 'reload' })).action, 'reload');
assert.equal((await call('browser_tabs', { action: 'list' })).count, 0);
const shot = await call('browser_screenshot');
assert.ok(fs.existsSync(shot.path));
assert.equal(shot.engine, 'svg-foreignobject');
fs.rmSync(shot.path, { force: true });

// Tier 1 JS first
const ck = await call('browser_click', { ref: 'e1' });
assert.equal(ck.ok, true);
assert.equal(ck.tier, 1);
assert.equal(ck.engine, 'renderer-dom');

const ty = await call('browser_type', { selector: '#q', text: 'hello world' });
assert.equal(ty.ok, true);
assert.equal(ty.tier, 1);
assert.equal(ty.engine, 'renderer-dom');

const sc = await call('browser_scroll', { dy: 400 });
assert.equal(sc.ok, true);
assert.equal(sc.tier, 1);

const prEnter = await call('browser_press', { key: 'Enter' });
assert.equal(prEnter.ok, true);
assert.equal(prEnter.tier, 1);

// Tier 1 -> Tier 2 (unavailable) -> Tier 3 Computer Use handoff
const ckCanvas = await call('browser_click', { selector: '#my-canvas' });
assert.equal(ckCanvas.tier, 3);
assert.equal(ckCanvas.escalateTo, 'computer-use');
assert.deepEqual(ckCanvas.target.windowPoint, [900, 300]);

const ckFile = await call('browser_click', { selector: '#file-in' });
assert.equal(ckFile.tier, 3);
assert.equal(ckFile.reason, 'native-file-dialog');

const tyStubborn = await call('browser_type', { selector: '#stubborn', text: 'abc' });
assert.equal(tyStubborn.tier, 3);
assert.equal(tyStubborn.reason, 'dom-value-rejected');

const prTab = await call('browser_press', { key: 'Tab' });
assert.equal(prTab.tier, 3);
assert.equal(prTab.escalateTo, 'computer-use');

const ckCua = await call('browser_click', { ref: 'e1', engine: 'cua' });
assert.equal(ckCua.tier, 3);
assert.deepEqual(ckCua.target.windowPoint, [820, 240]);

await assert.rejects(() => call('browser_press', { key: 'Enter', engine: 'cdp' }), /需要 CDP/);
await assert.rejects(() => call('browser_cdp', { method: 'Browser.getVersion' }), /CDP 不可用/);

// 4) Bridge CORS & auth checks
const ORIGIN = 'dsh-app://app';
const pre = await fetch(`${BASE}/poll`, { method: 'OPTIONS', headers: { Origin: ORIGIN } });
assert.equal(pre.status, 204);
assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);

const badOrigin = await fetch(`${BASE}/poll`, { headers: { ...HEADERS, Origin: 'https://evil.example' } });
assert.equal(badOrigin.status, 403);

const badToken = await fetch(`${BASE}/poll`, { headers: { Origin: ORIGIN, [HEADER]: 'wrong' } });
assert.equal(badToken.status, 403);
assert.equal(badToken.headers.get('access-control-allow-origin'), ORIGIN);

const idle = await fetch(`${BASE}/poll?wait=80`, { headers: { Origin: ORIGIN, [HEADER]: TOKEN } });
assert.equal(idle.status, 204);
assert.equal(idle.headers.get('access-control-allow-origin'), ORIGIN);

// 5) CDP shell-target guard
const realFetch = globalThis.fetch;
const SHELL = { id: 'SHELL', type: 'page', title: 'DSH', url: 'dsh-app://app/', webSocketDebuggerUrl: 'ws://x/shell' };
const VIEW = { id: 'VIEW', type: 'webview', title: 'Example', url: 'https://example.com/', webSocketDebuggerUrl: 'ws://x/view' };
try {
  globalThis.fetch = async () => ({ ok: true, json: async () => [SHELL] });
  assert.equal(await pickTarget(9222), null);
  assert.equal((await pickTarget(9222, undefined, { allowPage: true })).id, 'SHELL');

  globalThis.fetch = async () => ({ ok: true, json: async () => [SHELL, VIEW] });
  assert.equal((await pickTarget(9222)).id, 'VIEW');
  assert.equal((await pickTarget(9222, 'dsh-app://app/')).id, 'VIEW');
} finally {
  globalThis.fetch = realFetch;
}

// 6) Clean disposal
disposeClient?.();
disposeHost?.();
assert.equal(tools.size, 0);
console.log('dsh-inner-browser-agent all checks passed (v0.1.0)');
