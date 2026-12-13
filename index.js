/**
 * dsh-inner-browser-agent — Host half
 *
 * Drives the built-in right-sidebar browser of DeepSeek Harness Desktop over a
 * loopback HTTP long-poll bridge with a 3-tier execution policy:
 *   Tier 1: Direct JS / DOM (fastest, zero CDP overhead)
 *   Tier 2: Native CDP input (when JS is inapplicable and CDP is enabled)
 *   Tier 3: Official Computer Use handoff (returns exact window coordinates)
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { CdpSession, listTargets, pickTarget, probeCdp, withTarget } from './cdp.js';

export const name = 'dsh-inner-browser-agent';
export const inject = ['tools'];

const PLUGIN_VERSION = '0.1.0';
const BRIDGE_PORT = Number(process.env.DSH_INNER_BROWSER_PORT) || 8795;
const BRIDGE_TOKEN = 'dsh-inner-browser-agent-bridge-v1';
const BRIDGE_HEADER = 'x-dsh-inner-browser-agent';
const CDP_PORT = Number(process.env.DSH_CDP_PORT) || 9222;
const SHOT_DIR = path.join(os.tmpdir(), 'dsh-inner-browser-agent-shots');
const DEFAULT_TIMEOUT_MS = 60_000;
const POLL_WAIT_MS = 25_000;

const DISPLAY_MODES = new Set(['fast', 'standard', 'demo', 'background']);
const DRIVER_MODES = new Set(['auto', 'js', 'cdp', 'cua']);

function normalizeDisplayMode(raw) {
  const m = String(raw ?? '').trim().toLowerCase();
  if (m === 'visual') return 'standard';
  return DISPLAY_MODES.has(m) ? m : null;
}

function normalizeDriverMode(raw) {
  const m = String(raw ?? '').trim().toLowerCase();
  if (m === 'dom') return 'js';
  if (m === 'computer' || m === 'computer-use') return 'cua';
  return DRIVER_MODES.has(m) ? m : null;
}

const initialMode =
  normalizeDisplayMode(process.env.DSH_INNER_BROWSER_MODE) ||
  (process.env.DSH_INNER_BROWSER_VISUAL === '0' ? 'background' : 'standard');

const CFG = {
  bridgePort: BRIDGE_PORT,
  cdpPort: CDP_PORT,
  displayMode: initialMode,
  driverMode: normalizeDriverMode(process.env.DSH_INNER_BROWSER_DRIVER) || 'auto',
};

const PROMPT_SECTION = `## 内置浏览器（dsh-inner-browser-agent）

DSH 右侧侧边栏浏览器已可直接驱动。任务涉及网页交互时优先使用 \`browser_*\` 工具。

### 三级执行策略（默认 \`auto\`）

1. **Tier 1：JS 直接操作（默认首选，速度最快）**
   \`browser_click\` / \`browser_type\` / \`browser_scroll\` / \`browser_press\` 默认直接走页面 DOM/JS。
2. **Tier 2：CDP 原生操作（JS 不适用时自动升级）**
   遇到 \`isTrusted\`、\`<canvas>\`、DOM 写入被拒绝、自定义滚轮或 \`Tab\` 切焦点（或显式传 \`trusted:true\` / \`engine:"cdp"\`）时自动升级 CDP。
3. **Tier 3：官方 Computer Use（JS 与 CDP 均不适用时接力）**
   遇到系统文件选择框、跨域 iframe、复杂界面，或返回 \`escalateTo: "computer-use"\` 时，结合 \`target.windowPoint\` / \`target.webviewRect\` 调用官方 \`cua_run_code\` / \`cua\` 操作 DeepSeek Harness 窗口，完成后用 \`browser_read\` 验证。

### 展示与速度模式（默认 \`standard\`）

通过 \`browser_viewport {mode}\` 切换：\`fast\`（展开+无动画极速）| \`standard\`（展开+轻量光标，默认）| \`demo\`（完整轨迹+逐字输入演示）| \`background\`（后台极速不展开）。

### 常用流程

\`browser_status\` → \`browser_open\` → \`browser_read {mode:"ax"}\` → 按 \`ref\` 调用 \`browser_click\` / \`browser_type\` / \`browser_scroll\` / \`browser_press\` → 再次 \`browser_read\` 确认。

⚠️ 护栏：不要给 \`browser_cdp\` 传 \`allowShell:true\`（避免导航走 DSH 外壳页面）；不要裸发 \`Fetch.enable\`（会卡住页面请求）。`;

let bridge = null;
let cdpCache = { at: 0, info: undefined };

async function cdpInfo(force = false) {
  if (!force && Date.now() - cdpCache.at < 5000) return cdpCache.info;
  const info = await probeCdp(CDP_PORT);
  cdpCache = { at: Date.now(), info };
  return info;
}

async function currentCdpTarget(exec) {
  const info = await cdpInfo();
  if (!info) return null;
  const status = await bridge.send('status', {}, exec?.signal, 15_000).catch(() => null);
  return pickTarget(CDP_PORT, status?.url);
}

function detectComputerUse(ctx) {
  let provider = null;
  try {
    provider = ctx?.get?.('computerUse')?.providerName ?? ctx?.computerUse?.providerName ?? null;
  } catch {
    provider = null;
  }
  let tool = null;
  for (const candidate of ['cua_run_code', 'cua']) {
    try {
      if (ctx?.tools?.get?.(candidate)) {
        tool = candidate;
        break;
      }
    } catch {
      /* root 未就绪或测试桩未实现 get() */
    }
  }
  return { available: Boolean(provider || tool), provider: provider ? String(provider) : null, tool };
}

function resolveDriver(args) {
  if (args?.engine !== undefined) {
    const m = normalizeDriverMode(args.engine);
    if (!m) throw new Error(`无效的 engine：${args.engine}（可选：auto | js | cdp | cua）`);
    return m;
  }
  return CFG.driverMode;
}

async function cdpClick(args, exec) {
  const target = await currentCdpTarget(exec);
  if (!target) return null;
  const loc = await bridge.send('highlight', { ...args, focus: false }, exec?.signal, 30_000);
  if (!loc?.ok || !Array.isArray(loc.at)) return null;
  const [x, y] = loc.at;
  await withTarget(target, async (s) => {
    await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await new Promise((r) => setTimeout(r, 80));
    if (args.hoverOnly) return;
    await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  });
  return {
    ok: true,
    engine: 'cdp-input',
    trusted: true,
    clicked: { tag: loc.tag, text: loc.text, href: loc.href },
    at: loc.at,
    hoverOnly: !!args.hoverOnly,
  };
}

async function cdpType(args, exec) {
  const target = await currentCdpTarget(exec);
  if (!target) return null;
  const loc = await bridge.send('highlight', { ...args, focus: true }, exec?.signal, 30_000);
  if (!loc?.ok || !Array.isArray(loc.at)) return null;
  const [x, y] = loc.at;
  await withTarget(target, async (s) => {
    await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    if (args.clear !== false) {
      await s.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
    }
    const text = String(args.text ?? '');
    if (args.visual !== false && CFG.displayMode === 'demo' && text.length <= 100 && text) {
      for (const char of text) {
        exec?.signal?.throwIfAborted?.();
        await s.send('Input.insertText', { text: char });
        await new Promise((r) => setTimeout(r, 85));
      }
    } else {
      await s.send('Input.insertText', { text });
    }
    if (args.submit) {
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      await s.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter });
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
    }
  });
  const back = await bridge
    .send('eval', { code: 'const a = document.activeElement; return { tag: a?.tagName?.toLowerCase() ?? null, value: a?.value != null ? String(a.value) : (a?.isContentEditable ? String(a.textContent ?? "") : null) };' }, exec?.signal, 20_000)
    .catch(() => null);
  const got = back?.result?.value ?? null;
  const want = String(args.text ?? '');
  if (got === null || (want && !got.includes(want))) {
    throw new Error(`CDP 输入未生效（回读 ${JSON.stringify(got)}，可能缺少窗口焦点）`);
  }
  return { ok: true, engine: 'cdp-input', trusted: true, tag: back?.result?.tag ?? loc.tag, value: got, submitted: !!args.submit, at: loc.at };
}

async function buildCuaHandoff(ctx, opName, reason, args, exec, extra = {}) {
  let loc = extra.loc ?? null;
  if (!loc && (args?.ref || args?.selector || args?.text)) {
    loc = await bridge.send('highlight', { ...args, focus: false, visual: extra.revealForCua ? true : false }, exec?.signal, 20_000).catch(() => null);
  }
  const cua = detectComputerUse(ctx);
  const cdpUp = extra.cdpAvailable !== undefined ? Boolean(extra.cdpAvailable) : Boolean(await cdpInfo().catch(() => null));
  const target =
    loc && (loc.ok || loc.at || loc.windowPoint)
      ? {
          windowTitle: loc.windowTitle ?? null,
          webviewRect: loc.webviewRect ?? null,
          pagePoint: loc.at ?? null,
          windowPoint: loc.windowPoint ?? null,
          windowRatio: loc.windowRatio ?? null,
          dpr: loc.dpr ?? null,
          element: { tag: loc.tag ?? null, text: loc.text ?? null, href: loc.href ?? null, inputType: loc.inputType ?? null, box: loc.box ?? null },
        }
      : null;
  const nextStep = cua.available
    ? `JS 与 CDP 均不适用于当前 ${opName} 操作（${reason}）。请使用官方 Computer Use（${cua.tool || 'cua_run_code / cua'}）操作 DeepSeek Harness 窗口${target?.windowPoint ? `（窗口坐标约 ${JSON.stringify(target.windowPoint)}）` : ''}，完成后用 browser_read 验证。`
    : `JS 与 CDP 均不适用于当前 ${opName} 操作（${reason}），且未检测到已启用的官方 Computer Use 插件。请在 DSH 中启用 Computer use，或使用 --remote-debugging-port=${CDP_PORT} 启动 DSH。`;
  return {
    ok: false,
    tier: 3,
    engine: 'cua-handoff',
    escalateTo: 'computer-use',
    op: opName,
    reason,
    cdpAvailable: cdpUp,
    ...(extra.cdpError ? { cdpError: extra.cdpError } : {}),
    computerUse: cua,
    target,
    nextStep,
  };
}

function saveShot(base64) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const file = path.join(SHOT_DIR, `shot-${Date.now()}.png`);
  fs.writeFileSync(file, Buffer.from(String(base64), 'base64'));
  return file;
}

class Bridge {
  constructor() {
    this.queue = [];
    this.inflight = new Map();
    this.seq = 0;
    this.lastPollAt = 0;
    this.clientId = null;
    this.clientVersion = null;
    this.pollWaiters = new Set();
  }

  get clientOnline() {
    return this.lastPollAt !== 0 && Date.now() - this.lastPollAt < POLL_WAIT_MS * 2;
  }

  send(op, args, signal, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (!this.clientOnline) {
      return Promise.reject(new Error('浏览器客户端未连接：请确认 DSH 正在运行，且插件渲染进程已加载。'));
    }
    const id = `cmd-${++this.seq}`;
    return new Promise((resolve, reject) => {
      const entry = { id, op, args: { displayMode: CFG.displayMode, ...args }, resolve, reject, settled: false };
      const cleanup = () => {
        clearTimeout(entry.timer);
        this.inflight.delete(id);
        const i = this.queue.indexOf(entry);
        if (i >= 0) this.queue.splice(i, 1);
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
      };
      if (signal) {
        if (signal.aborted) return reject(new Error('browser tool call aborted'));
        entry.onAbort = () => {
          entry.settled = true;
          cleanup();
          reject(new Error('browser tool call aborted'));
        };
        entry.signal = signal;
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      entry.timer = setTimeout(() => {
        entry.settled = true;
        cleanup();
        reject(new Error(`browser tool timed out after ${timeoutMs}ms (op=${op})`));
      }, Math.min(timeoutMs, 2_147_483_647));
      this.inflight.set(id, entry);
      this.queue.push(entry);
      this.wake();
    });
  }

  wake() {
    for (const w of this.pollWaiters) {
      this.pollWaiters.delete(w);
      w(true);
      break;
    }
  }

  take() {
    return this.queue.shift() ?? null;
  }

  settle(id, ok, data, error) {
    const entry = this.inflight.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    this.inflight.delete(id);
    if (entry.settled) return true;
    entry.settled = true;
    if (ok) entry.resolve(data);
    else entry.reject(new Error(String(error ?? 'browser operation failed')));
    return true;
  }
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function startBridge(bridgeInstance, logger) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${BRIDGE_PORT}`);
    const origin = req.headers.origin;
    const allowedWeb = process.env.DSH_WEB_URL?.replace(/\/$/, '');
    if (origin && origin !== 'dsh-app://app' && origin !== allowedWeb) {
      res.writeHead(403).end();
      return;
    }
    const cors = {
      ...(origin ? { 'access-control-allow-origin': origin } : {}),
      vary: 'Origin',
      'access-control-allow-headers': `content-type, ${BRIDGE_HEADER}`,
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-max-age': '600',
    };
    const json = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...cors });
      res.end(Buffer.from(JSON.stringify(obj)));
    };
    const noContent = (code = 204) => {
      res.writeHead(code, cors);
      res.end();
    };

    if (req.method === 'OPTIONS') return noContent(204);

    const host = String(req.headers.host ?? '');
    const loopbackHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);

    if (url.pathname === '/health') {
      const cdp = await cdpInfo();
      return json(200, {
        ok: true,
        pluginVersion: PLUGIN_VERSION,
        bridgePort: BRIDGE_PORT,
        strategy: 'js -> cdp -> computer-use',
        displayMode: CFG.displayMode,
        driverMode: CFG.driverMode,
        clientOnline: bridgeInstance.clientOnline,
        clientId: bridgeInstance.clientId,
        clientVersion: bridgeInstance.clientVersion,
        queued: bridgeInstance.queue.length,
        inflight: bridgeInstance.inflight.size,
        cdp: cdp ? { available: true, port: cdp.port, browser: cdp.browser } : { available: false, port: CDP_PORT },
      });
    }

    if (req.headers[BRIDGE_HEADER] !== BRIDGE_TOKEN || !loopbackHost) {
      return json(403, { ok: false, error: 'forbidden' });
    }

    try {
      if (url.pathname === '/hello' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        bridgeInstance.clientId = body.clientId ?? 'unknown';
        bridgeInstance.clientVersion = body.clientVersion ?? null;
        bridgeInstance.lastPollAt = Date.now();
        logger?.info?.(`inner-browser-agent client connected: ${bridgeInstance.clientId}`);
        return json(200, { ok: true, port: BRIDGE_PORT, pluginVersion: PLUGIN_VERSION });
      }

      if (url.pathname === '/poll') {
        bridgeInstance.lastPollAt = Date.now();
        const immediate = bridgeInstance.take();
        if (immediate) return json(200, { id: immediate.id, op: immediate.op, args: immediate.args });
        const wait = Math.min(Number(url.searchParams.get('wait') ?? POLL_WAIT_MS) || POLL_WAIT_MS, POLL_WAIT_MS);
        const woke = await new Promise((resolve) => {
          const finish = (v) => {
            clearTimeout(timer);
            bridgeInstance.pollWaiters.delete(finish);
            resolve(v);
          };
          const timer = setTimeout(() => finish(false), wait);
          req.once('close', () => finish(false));
          bridgeInstance.pollWaiters.add(finish);
        });
        bridgeInstance.lastPollAt = Date.now();
        const next = woke ? bridgeInstance.take() : null;
        if (!next) return noContent(204);
        return json(200, { id: next.id, op: next.op, args: next.args });
      }

      if (url.pathname === '/result' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        bridgeInstance.lastPollAt = Date.now();
        const found = bridgeInstance.settle(body.id, body.ok !== false, body.data, body.error);
        return json(200, { ok: found });
      }

      return json(404, { ok: false, error: 'not found' });
    } catch (error) {
      return json(500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(BRIDGE_PORT, '127.0.0.1', () => resolve(server));
  });
}

const textRender = (text) => [{ type: 'text', text }];

function registerTools(ctx) {
  const disposers = [];
  const guidance = { section: 'tools:dsh-inner-browser-agent', order: 'TOOL_COMPUTER_USE', text: PROMPT_SECTION };
  const reg = (def) => disposers.push(ctx.tools.register({ ...def, guidance }));
  const jsonOut = { schema: { type: 'object' }, render: (_a, v) => textRender(JSON.stringify(v, null, 2)) };

  reg({
    name: 'browser_status',
    description: '检查内置浏览器连接状态、当前页面、展示模式、CDP 与官方 Computer Use 可用性。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: jsonOut,
    timeoutMs: 30_000,
    async execute(_args, exec) {
      const info = await cdpInfo();
      const cua = detectComputerUse(ctx);
      const local = {
        pluginVersion: PLUGIN_VERSION,
        bridgePort: BRIDGE_PORT,
        strategy: 'js -> cdp -> computer-use',
        clientOnline: bridge.clientOnline,
        clientId: bridge.clientId,
        config: { ...CFG },
        cdp: info
          ? { available: true, port: info.port, browser: info.browser }
          : { available: false, port: CDP_PORT, hint: `使用 --remote-debugging-port=${CDP_PORT} 启动 DSH 可开启 CDP` },
        computerUse: cua,
      };
      if (!bridge.clientOnline) return { ...local, page: null };
      const page = await bridge.send('status', {}, exec?.signal, 20_000);
      return { ...local, page };
    },
  });

  reg({
    name: 'browser_open',
    description: '在 DSH 右侧内置浏览器打开一个 HTTP(S) URL（复用已有标签页）。',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: '绝对 HTTP(S) URL。' } },
      required: ['url'],
    },
    output: jsonOut,
    timeoutMs: 90_000,
    async execute(args, exec) {
      return bridge.send('open', { url: args.url }, exec?.signal, 80_000);
    },
  });

  reg({
    name: 'browser_read',
    description: '读取当前页面。推荐 mode=ax（无障碍语义树与稳定 ref）；也支持 text / html / links / dom。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', description: 'ax（推荐）| text | html | links | dom' },
        selector: { type: 'string', description: '可选 CSS 选择器。' },
        maxChars: { type: 'number', description: 'ax 模式为节点上限（默认 150），其余模式为字符上限（默认 20000）。' },
      },
      required: [],
    },
    output: jsonOut,
    timeoutMs: 60_000,
    async execute(args, exec) {
      const a = args ?? {};
      if (String(a.mode || '').toLowerCase() === 'ax') {
        return bridge.send('ax', { max: a.maxChars }, exec?.signal, 50_000);
      }
      return bridge.send('read', a, exec?.signal, 50_000);
    },
  });

  reg({
    name: 'browser_click',
    description: '点击页面元素（推荐 ref，也支持 selector/text）。按 JS → CDP → 官方 Computer Use 三级策略执行。',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'browser_read mode=ax 返回的 ref，如 e12。' },
        selector: { type: 'string', description: 'CSS 选择器。' },
        text: { type: 'string', description: '可见文本匹配。' },
        index: { type: 'number', description: '多个匹配时的序号（从 0 开始）。' },
        hoverOnly: { type: 'boolean', description: '仅悬停不点击。' },
        trusted: { type: 'boolean', description: '要求浏览器原生 trusted 事件（跳过 JS）。' },
        engine: { type: 'string', enum: ['auto', 'js', 'cdp', 'cua'], description: '强制执行层。' },
        visual: { type: 'boolean', description: '单次覆盖可见动画（false 跳过展开与动画）。' },
      },
      required: [],
    },
    output: jsonOut,
    timeoutMs: 60_000,
    async execute(args, exec) {
      const a = args ?? {};
      const engine = resolveDriver(a);
      if (engine === 'cua') return buildCuaHandoff(ctx, 'click', 'explicit-cua-engine', a, exec, { revealForCua: true });
      if (engine === 'cdp') {
        const viaCdp = await cdpClick(a, exec);
        if (!viaCdp) throw new Error(`browser_click(engine=cdp) 需要 CDP；请用 --remote-debugging-port=${CDP_PORT} 启动 DSH。`);
        return { ...viaCdp, tier: 2 };
      }
      let jsResult = null;
      let reason = null;
      const skipJs = engine === 'auto' && a.trusted === true;
      if (!skipJs) {
        jsResult = await bridge.send('click', a, exec?.signal, 50_000);
        if (jsResult?.ok && !jsResult.inapplicable) return { ...jsResult, engine: 'renderer-dom', tier: 1 };
        reason = jsResult?.reason || jsResult?.error || 'js-click-inapplicable';
        if (engine === 'js') return { ...jsResult, engine: 'renderer-dom', tier: 1 };
      } else {
        reason = 'trusted-input-required';
      }
      if (jsResult?.needsComputerUse) return buildCuaHandoff(ctx, 'click', reason, a, exec, { loc: jsResult, revealForCua: true });
      let cdpError = null;
      try {
        const viaCdp = await cdpClick(a, exec);
        if (viaCdp) return { ...viaCdp, tier: 2, escalatedFrom: skipJs ? 'trusted-request' : 'renderer-dom', escalationReason: reason };
      } catch (e) {
        cdpError = String(e?.message ?? e);
      }
      return buildCuaHandoff(ctx, 'click', reason, a, exec, { loc: jsResult, cdpError, revealForCua: true });
    },
  });

  reg({
    name: 'browser_type',
    description: '向输入框/文本域/富文本输入文本（带回读校验，支持 submit 回车）。按 JS → CDP → 官方 Computer Use 三级策略执行。',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'browser_read mode=ax 返回的 ref。' },
        selector: { type: 'string', description: '目标输入元素的 CSS 选择器。' },
        text: { type: 'string', description: '要输入的文本。' },
        submit: { type: 'boolean', description: '输入后是否回车提交。' },
        clear: { type: 'boolean', description: '是否先清空原值（默认 true）。' },
        trusted: { type: 'boolean', description: '要求浏览器原生 trusted 输入（跳过 JS）。' },
        engine: { type: 'string', enum: ['auto', 'js', 'cdp', 'cua'], description: '强制执行层。' },
        visual: { type: 'boolean', description: '单次覆盖可见动画。' },
      },
      required: ['text'],
    },
    output: jsonOut,
    timeoutMs: 60_000,
    async execute(args, exec) {
      const a = args ?? {};
      const engine = resolveDriver(a);
      if (engine === 'cua') return buildCuaHandoff(ctx, 'type', 'explicit-cua-engine', a, exec, { revealForCua: true });
      if (engine === 'cdp') {
        const viaCdp = await cdpType(a, exec);
        if (!viaCdp) throw new Error(`browser_type(engine=cdp) 需要 CDP；请用 --remote-debugging-port=${CDP_PORT} 启动 DSH。`);
        return { ...viaCdp, tier: 2 };
      }
      let jsResult = null;
      let reason = null;
      const skipJs = engine === 'auto' && a.trusted === true;
      if (!skipJs) {
        jsResult = await bridge.send('type', a, exec?.signal, 50_000);
        if (jsResult?.ok && !jsResult.inapplicable) return { ...jsResult, engine: 'renderer-dom', tier: 1 };
        reason = jsResult?.reason || jsResult?.error || 'js-type-inapplicable';
        if (engine === 'js') return { ...jsResult, engine: 'renderer-dom', tier: 1 };
      } else {
        reason = 'trusted-input-required';
      }
      if (jsResult?.needsComputerUse) return buildCuaHandoff(ctx, 'type', reason, a, exec, { loc: jsResult, revealForCua: true });
      let cdpError = null;
      try {
        const viaCdp = await cdpType(a, exec);
        if (viaCdp) return { ...viaCdp, tier: 2, escalatedFrom: skipJs ? 'trusted-request' : 'renderer-dom', escalationReason: reason };
      } catch (e) {
        cdpError = String(e?.message ?? e);
      }
      return buildCuaHandoff(ctx, 'type', reason, a, exec, { loc: jsResult, cdpError, revealForCua: true });
    },
  });

  reg({
    name: 'browser_scroll',
    description: '滚动页面或滚动到指定元素。按 JS（支持内层可滚容器）→ CDP 滚轮 → 官方 Computer Use 三级策略执行。',
    parameters: {
      type: 'object',
      properties: {
        dy: { type: 'number', description: '纵向像素，正数向下（默认 600）。' },
        dx: { type: 'number', description: '横向像素，正数向右（默认 0）。' },
        selector: { type: 'string', description: '可选：滚动到该 CSS 选择器元素。' },
        ref: { type: 'string', description: '可选：滚动到该 ref 元素。' },
        trusted: { type: 'boolean', description: '要求真实滚轮事件。' },
        engine: { type: 'string', enum: ['auto', 'js', 'cdp', 'cua'], description: '强制执行层。' },
      },
      required: [],
    },
    output: jsonOut,
    timeoutMs: 40_000,
    async execute(args, exec) {
      const a = args ?? {};
      const engine = resolveDriver(a);
      if (engine === 'cua') return buildCuaHandoff(ctx, 'scroll', 'explicit-cua-engine', a, exec, { revealForCua: true });
      if (a.selector || a.ref) {
        const loc = await bridge.send('highlight', a, exec?.signal, 30_000);
        return { ok: true, tier: 1, engine: 'renderer-scrollIntoView', target: { tag: loc.tag, text: loc.text }, box: loc.box };
      }
      const dy = Number(a.dy ?? 600);
      const dx = Number(a.dx ?? 0);
      const runCdpScroll = async (escalationReason) => {
        const target = await currentCdpTarget(exec).catch(() => null);
        if (!target) return null;
        await withTarget(target, async (s) => {
          await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200, y: 300, button: 'none' });
          await s.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 200, y: 300, deltaX: dx, deltaY: dy });
        });
        await new Promise((r) => setTimeout(r, 250));
        return { ok: true, tier: 2, engine: 'cdp-mouseWheel', ...(escalationReason ? { escalatedFrom: 'renderer-scrollBy', escalationReason } : {}) };
      };
      if (engine === 'cdp') {
        const viaCdp = await runCdpScroll(null);
        if (!viaCdp) throw new Error(`browser_scroll(engine=cdp) 需要 CDP；请用 --remote-debugging-port=${CDP_PORT} 启动 DSH。`);
        return viaCdp;
      }
      if (!(engine === 'auto' && a.trusted === true)) {
        const fb = await bridge.send('scroll', { dx, dy }, exec?.signal, 30_000);
        if (!(engine === 'auto' && (dx !== 0 || dy !== 0) && fb?.moved === false && fb?.atBoundary === false)) {
          return { ...fb, tier: 1, engine: 'renderer-scrollBy' };
        }
        try {
          const viaCdp = await runCdpScroll('js-scroll-no-effect');
          if (viaCdp) return viaCdp;
        } catch (e) {
          return buildCuaHandoff(ctx, 'scroll', 'js-scroll-no-effect', a, exec, { cdpError: String(e?.message ?? e), revealForCua: true });
        }
        return { ...fb, tier: 1, engine: 'renderer-scrollBy', note: '页面未滚动且 CDP 不可用；如为自定义 Canvas 组件可用 engine:"cua"' };
      }
      try {
        const viaCdp = await runCdpScroll('trusted-input-required');
        if (viaCdp) return viaCdp;
      } catch (e) {
        return buildCuaHandoff(ctx, 'scroll', 'trusted-input-required', a, exec, { cdpError: String(e?.message ?? e), revealForCua: true });
      }
      return buildCuaHandoff(ctx, 'scroll', 'trusted-input-required', a, exec, { revealForCua: true });
    },
  });

  reg({
    name: 'browser_press',
    description: '发送按键。按 JS 键盘事件 → CDP 原生键盘 → 官方 Computer Use 三级策略执行。',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Enter / Tab / Escape / Backspace / Delete / Arrow* / PageUp / PageDown / Home / End / Space 或单字符。' },
        times: { type: 'number', description: '重复次数（默认 1，最大 20）。' },
        trusted: { type: 'boolean', description: '要求真实键盘事件。' },
        engine: { type: 'string', enum: ['auto', 'js', 'cdp', 'cua'], description: '强制执行层。' },
      },
      required: ['key'],
    },
    output: jsonOut,
    timeoutMs: 40_000,
    async execute(args, exec) {
      const a = args ?? {};
      const keyName = String(a.key ?? '').trim();
      if (!keyName) throw new Error('缺少 key');
      const times = Math.max(1, Math.min(Number(a.times || 1), 20));
      const engine = resolveDriver(a);
      if (engine === 'cua') return buildCuaHandoff(ctx, 'press', 'explicit-cua-engine', a, exec, { revealForCua: true });
      const KEYS = {
        Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
        Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
        Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
        Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
        Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
        ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
        ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
        ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
        ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
        PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
        PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
        Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
        End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
        Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
      };
      const def = KEYS[keyName] ?? { key: keyName, code: null, windowsVirtualKeyCode: keyName.length === 1 ? keyName.toUpperCase().charCodeAt(0) : 0 };
      const runCdpPress = async (escalationReason) => {
        const target = await currentCdpTarget(exec).catch(() => null);
        if (!target) return null;
        await withTarget(target, async (s) => {
          for (let i = 0; i < times; i += 1) {
            await s.send('Input.dispatchKeyEvent', { type: 'keyDown', ...def });
            await s.send('Input.dispatchKeyEvent', { type: 'keyUp', ...def });
            await new Promise((r) => setTimeout(r, 50));
          }
        });
        return { ok: true, tier: 2, engine: 'cdp-input', key: keyName, times, ...(escalationReason ? { escalatedFrom: 'renderer-key', escalationReason } : {}) };
      };
      if (engine === 'cdp') {
        const viaCdp = await runCdpPress(null);
        if (!viaCdp) throw new Error(`browser_press 需要 CDP；请用 --remote-debugging-port=${CDP_PORT} 启动 DSH。`);
        return viaCdp;
      }
      if (!(engine === 'auto' && a.trusted === true)) {
        const jsRes = await bridge.send('press', { key: def.key, code: def.code, keyCode: def.windowsVirtualKeyCode, times }, exec?.signal, 30_000);
        if (jsRes?.ok && !jsRes.inapplicable) return { ...jsRes, tier: 1, engine: 'renderer-key', key: keyName, times };
        if (engine === 'js') return { ...jsRes, tier: 1, engine: 'renderer-key', key: keyName, times };
        const reason = jsRes?.reason || 'js-key-inapplicable';
        try {
          const viaCdp = await runCdpPress(reason);
          if (viaCdp) return viaCdp;
        } catch (e) {
          return buildCuaHandoff(ctx, 'press', reason, a, exec, { cdpError: String(e?.message ?? e), revealForCua: true });
        }
        return buildCuaHandoff(ctx, 'press', reason, a, exec, { revealForCua: true });
      }
      try {
        const viaCdp = await runCdpPress('trusted-input-required');
        if (viaCdp) return viaCdp;
      } catch (e) {
        return buildCuaHandoff(ctx, 'press', 'trusted-input-required', a, exec, { cdpError: String(e?.message ?? e), revealForCua: true });
      }
      return buildCuaHandoff(ctx, 'press', 'trusted-input-required', a, exec, { revealForCua: true });
    },
  });

  reg({
    name: 'browser_history',
    description: '导航控制：back（后退）/ forward（前进）/ reload（刷新）。',
    parameters: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['back', 'forward', 'reload'] } },
      required: ['action'],
    },
    output: jsonOut,
    timeoutMs: 60_000,
    async execute(args, exec) {
      return bridge.send('history', { action: args.action }, exec?.signal, 50_000);
    },
  });

  reg({
    name: 'browser_tabs',
    description: '管理侧边栏浏览器标签页：list / activate / close。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'activate', 'close'], description: '默认 list。' },
        index: { type: 'number', description: 'activate / close 时的标签序号（从 0 开始）。' },
      },
      required: [],
    },
    output: jsonOut,
    timeoutMs: 30_000,
    async execute(args, exec) {
      return bridge.send('tabs', args ?? {}, exec?.signal, 20_000);
    },
  });

  reg({
    name: 'browser_viewport',
    description: '切换展示与速度模式（fast / standard / demo / background）、驱动策略（auto / js / cdp / cua）或页面缩放。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['fast', 'standard', 'demo', 'background', 'visual'] },
        driver: { type: 'string', enum: ['auto', 'js', 'cdp', 'cua'] },
        zoom: { type: 'number', description: '页面缩放倍数，如 0.8 / 1 / 1.25。' },
        reset: { type: 'boolean', description: '重置缩放为 1。' },
      },
      required: [],
    },
    output: jsonOut,
    timeoutMs: 30_000,
    async execute(args, exec) {
      const a = args ?? {};
      let cfgChanged = false;
      if (a.mode !== undefined) {
        const m = normalizeDisplayMode(a.mode);
        if (!m) throw new Error('无效的 mode（可选：fast | standard | demo | background）');
        CFG.displayMode = m;
        cfgChanged = true;
      }
      if (a.driver !== undefined) {
        const d = normalizeDriverMode(a.driver);
        if (!d) throw new Error('无效的 driver（可选：auto | js | cdp | cua）');
        CFG.driverMode = d;
        cfgChanged = true;
      }
      if (cfgChanged && a.zoom === undefined && a.reset === undefined) {
        return { ok: true, mode: CFG.displayMode, driver: CFG.driverMode, strategy: 'js -> cdp -> computer-use' };
      }
      const res = await bridge.send('viewport', a, exec?.signal, 20_000);
      return { ...res, mode: CFG.displayMode, driver: CFG.driverMode };
    },
  });

  reg({
    name: 'browser_screenshot',
    description: '对当前页面截图并落盘为 PNG。CDP 可用时优先原生截图（支持 full / clip），否则回退 SVG 截图。',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'SVG 回退路径可选：只截指定元素。' },
        full: { type: 'boolean', description: 'CDP 路径：整页截图。' },
        clip: { type: 'string', description: 'CDP 路径：裁剪区域 "x,y,width,height"。' },
      },
      required: [],
    },
    output: jsonOut,
    timeoutMs: 90_000,
    async execute(args, exec) {
      const status = await bridge.send('status', {}, exec?.signal, 15_000).catch(() => null);
      const info = await cdpInfo();
      if (info) {
        try {
          const target = await pickTarget(CDP_PORT, status?.url);
          if (target) {
            const params = { format: 'png', captureBeyondViewport: !!args?.full };
            if (args?.clip) {
              const [x, y, width, height] = String(args.clip).split(',').map(Number);
              if ([x, y, width, height].every(Number.isFinite)) {
                params.clip = { x, y, width, height, scale: 1 };
                params.captureBeyondViewport = true;
              }
            }
            const shot = await withTarget(target, (s) => s.send('Page.captureScreenshot', params, 8_000));
            if (shot?.data) {
              return {
                path: saveShot(shot.data),
                engine: 'cdp-page-captureScreenshot',
                mode: params.clip ? 'clip' : params.captureBeyondViewport ? 'full' : 'viewport',
                url: status?.url ?? target.url,
                title: status?.title ?? target.title,
              };
            }
          }
        } catch (error) {
          const data = await bridge.send('screenshot', args ?? {}, exec?.signal, 70_000).catch(() => null);
          if (data?.base64) {
            return { path: saveShot(data.base64), width: data.width, height: data.height, engine: data.engine, url: data.url, title: data.title, cdpError: String(error?.message ?? error) };
          }
          throw error;
        }
      }
      const data = await bridge.send('screenshot', args ?? {}, exec?.signal, 70_000);
      return { path: saveShot(data.base64), width: data.width, height: data.height, engine: data.engine, url: data.url, title: data.title };
    },
  });

  reg({
    name: 'browser_eval',
    description: '在当前页面内执行一段 JS（async 函数体，可 return 结果）。兜底工具。',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string', description: '要执行的 JS 代码。' } },
      required: ['code'],
    },
    output: jsonOut,
    timeoutMs: 90_000,
    async execute(args, exec) {
      return bridge.send('eval', args, exec?.signal, 80_000);
    },
  });

  reg({
    name: 'browser_cdp',
    description: '直连 Chrome DevTools Protocol（需 --remote-debugging-port 启动 DSH）。默认只作用于 webview target，受外壳护栏保护。',
    parameters: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'CDP 方法名，如 Network.getCookies、Emulation.setDeviceMetricsOverride。' },
        params: { type: 'object', description: 'CDP 参数对象。' },
        targetId: { type: 'string', description: '可选：指定 target id。' },
        listTargets: { type: 'boolean', description: '仅列出所有 target。' },
        eventsMs: { type: 'number', description: '可选：收集事件的等待毫秒数（上限 20000）。' },
        allowShell: { type: 'boolean', description: '危险：允许对 DSH 外壳页面执行破坏性导航方法，默认 false。' },
      },
      required: [],
    },
    output: jsonOut,
    timeoutMs: 120_000,
    async execute(args, exec) {
      const a = args ?? {};
      const info = await cdpInfo(true);
      if (!info) throw new Error(`CDP 不可用：127.0.0.1:${CDP_PORT} 无响应。请用 --remote-debugging-port=${CDP_PORT} 启动 DSH。`);
      const targets = await listTargets(CDP_PORT);
      if (a.listTargets) return { ok: true, cdp: info, count: targets.length, targets };
      if (!a.method) throw new Error('缺少 method（或传 listTargets:true）');

      let target = a.targetId ? targets.find((t) => t.id === a.targetId) ?? null : null;
      if (!target) {
        const status = await bridge.send('status', {}, exec?.signal, 15_000).catch(() => null);
        target = await pickTarget(CDP_PORT, status?.url);
        if (!target) throw new Error('没有可用的 webview target，请先用 browser_open 打开页面。');
      }

      const DESTRUCTIVE = new Set(['Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry', 'Page.close', 'Page.crash', 'Target.closeTarget']);
      if (target.type !== 'webview' && DESTRUCTIVE.has(String(a.method)) && a.allowShell !== true) {
        throw new Error(`拒绝在非 webview target（DSH 外壳页面，type=${target.type}）上执行 ${a.method}`);
      }

      const session = new CdpSession(target.wsUrl);
      await session.connect();
      try {
        const result = await session.send(String(a.method), a.params ?? {}, 30_000);
        let events = null;
        const eventsMs = Number(a.eventsMs ?? 0);
        if (eventsMs > 0) {
          await new Promise((r) => setTimeout(r, Math.min(eventsMs, 20_000)));
          const got = session.takeEvents();
          events = { count: got.length, sample: got.slice(0, 50) };
        }
        return { ok: true, method: a.method, target: { id: target.id, type: target.type, url: target.url }, result, events };
      } finally {
        session.close();
      }
    },
  });

  return disposers;
}

export async function apply(ctx) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-inner-browser-agent') : ctx.logger;
  bridge = new Bridge();
  let server = null;
  try {
    server = await startBridge(bridge, logger);
    logger?.info?.(`dsh-inner-browser-agent bridge listening on 127.0.0.1:${BRIDGE_PORT} (v${PLUGIN_VERSION})`);
  } catch (error) {
    logger?.warn?.(`dsh-inner-browser-agent bridge failed: ${String(error?.message ?? error)}`);
  }

  let disposers = [];
  ctx.effect(() => () => {
    for (const d of disposers) {
      try { d?.(); } catch {}
    }
    for (const w of bridge?.pollWaiters ?? []) w(false);
    try {
      server?.close();
      server?.closeAllConnections?.();
    } catch {}
  });
  disposers = registerTools(ctx);
}
