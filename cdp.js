/** Zero-dependency CDP client built on Node's built-in fetch and WebSocket. */

export async function probeCdp(port = 9222, timeoutMs = 1500) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const info = await res.json();
    return {
      port,
      browser: info.Browser ?? null,
      protocolVersion: info['Protocol-Version'] ?? null,
      userAgent: info['User-Agent'] ?? null,
    };
  } catch {
    return null;
  }
}

export async function listTargets(port = 9222, timeoutMs = 3000) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`CDP /json/list HTTP ${res.status}`);
  const list = await res.json();
  return (Array.isArray(list) ? list : []).map((t) => ({
    id: t.id,
    type: t.type,
    title: t.title ?? '',
    url: t.url ?? '',
    wsUrl: t.webSocketDebuggerUrl ?? null,
    attached: !!t.attached,
  }));
}

/**
 * Pick the active <webview> target. Never falls back to the DSH shell page
 * (`type: "page"`) unless `allowPage: true` is explicitly passed.
 */
export async function pickTarget(port = 9222, hintUrl, options = {}) {
  const allowPage = options.allowPage === true;
  const targets = await listTargets(port);
  if (hintUrl) {
    const exact = targets.find((t) => t.url === hintUrl && t.wsUrl && (allowPage || t.type === 'webview'));
    if (exact) return exact;
  }
  const webviews = targets.filter((t) => t.type === 'webview' && t.wsUrl);
  if (webviews.length > 0) {
    const http = webviews.filter((t) => /^https?:/i.test(t.url));
    return http[http.length - 1] ?? webviews[webviews.length - 1];
  }
  if (!allowPage) return null;
  return targets.find((t) => t.type === 'page' && t.wsUrl) ?? null;
}

export class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.events = [];
    this.maxEvents = 300;
  }

  connect(timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error(`CDP 连接超时（${timeoutMs}ms）: ${this.wsUrl}`));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this);
      });
      ws.addEventListener('error', (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`CDP 连接失败: ${String(e?.message ?? 'websocket error')}`));
      });
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer: t } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(t);
          if (msg.error) rej(new Error(`CDP ${msg.error.message ?? 'error'}${msg.error.code ? ` (code ${msg.error.code})` : ''}`));
          else res(msg.result);
          return;
        }
        if (msg.method) {
          this.events.push({ method: msg.method, params: msg.params ?? null, sessionId: msg.sessionId ?? null, at: Date.now() });
          if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
        }
      });
      ws.addEventListener('close', () => {
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP 连接已关闭'));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = 30_000) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(new Error('CDP 未连接'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`CDP 发送失败: ${String(e?.message ?? e)}`));
      }
    });
  }

  takeEvents(filter) {
    const out = filter ? this.events.filter((e) => String(e.method).startsWith(filter)) : this.events.slice();
    this.events.length = 0;
    return out;
  }

  close() {
    try { this.ws?.close(); } catch {}
    this.ws = null;
  }
}

export async function withTarget(target, fn) {
  if (!target?.wsUrl) throw new Error('没有可用的 CDP target');
  const session = new CdpSession(target.wsUrl);
  await session.connect();
  try {
    return await fn(session);
  } finally {
    session.close();
  }
}
