/**
 * dsh-inner-browser-agent — Client half (renderer process)
 *
 * Locates the right-sidebar browser <webview>, executes commands polled from
 * the host bridge, and returns page/window coordinates for Computer Use handoff.
 */

window.__ModuleLoader__.load({
  id: 'dsh-inner-browser-agent',
  factory: () => {
    const exports = {};
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const BRIDGE_PORT = Number(window.DSH_INNER_BROWSER_PORT) || 8795;
    const BRIDGE_TOKEN = 'dsh-inner-browser-agent-bridge-v1';
    const BRIDGE_HEADER = 'x-dsh-inner-browser-agent';
    const BASE = `http://127.0.0.1:${BRIDGE_PORT}`;
    const CLIENT_ID = `renderer-${Math.random().toString(36).slice(2, 10)}`;
    const CLIENT_VERSION = '0.1.0';
    const FRAME_SELECTOR = 'webview[data-sidebar-browser-frame="webview"]';
    const NO_PAGE = '当前没有可驱动的浏览器页面，请先用 browser_open 打开一个 URL。';

    const inject = ['sidebarRight'];
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function safe(fn) {
      try { return fn(); } catch { return null; }
    }

    function resolveDisplayMode(args) {
      const raw = String(args?.displayMode ?? '').trim().toLowerCase();
      const mode = raw === 'visual' ? 'standard' : ['fast', 'standard', 'demo', 'background'].includes(raw) ? raw : 'standard';
      if (args?.visual === false) return 'background';
      if (args?.visual === true && mode === 'background') return 'standard';
      return mode;
    }

    function isVisible(el) {
      try {
        const r = el.getBoundingClientRect?.();
        return !r || (r.width > 0 && r.height > 0 && el.checkVisibility?.({ visibilityProperty: true }) !== false);
      } catch {
        return false;
      }
    }

    function findAllWebviews() {
      const out = [];
      const push = (el) => { if (el && el.isConnected && !out.includes(el)) out.push(el); };
      const walk = (root) => {
        const hits = root?.querySelectorAll?.(FRAME_SELECTOR);
        if (hits) for (const el of hits) push(el);
        for (const el of root?.querySelectorAll?.('*') ?? []) {
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      const direct = document.querySelectorAll?.(FRAME_SELECTOR);
      if (direct) for (const el of direct) push(el);
      if (out.length === 0) walk(document);
      if (out.length === 0) push(document.querySelector?.(FRAME_SELECTOR));
      return out;
    }

    function findWebview() {
      const all = findAllWebviews();
      if (all.length === 0) return null;
      const visible = all.filter(isVisible);
      return visible.length > 0 ? visible[visible.length - 1] : all[all.length - 1];
    }

    function targetGeo(wv, pageAt) {
      const rect = safe(() => wv.getBoundingClientRect());
      const zoom = Number(safe(() => wv.getZoomFactor?.()) || 1);
      const dpr = Number(typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1);
      const visibleRect = rect && rect.width > 0 && rect.height > 0;
      const webviewRect = visibleRect ? [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)] : null;
      let windowPoint = null;
      let windowRatio = null;
      if (visibleRect && Array.isArray(pageAt) && pageAt.length === 2) {
        const wx = Math.round(rect.left + pageAt[0] * zoom);
        const wy = Math.round(rect.top + pageAt[1] * zoom);
        windowPoint = [wx, wy];
        const iw = Number(typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 0);
        const ih = Number(typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 0);
        if (iw > 0 && ih > 0) windowRatio = [Number((wx / iw).toFixed(4)), Number((wy / ih).toFixed(4))];
      }
      return { windowTitle: safe(() => document.title) || null, webviewRect, windowPoint, windowRatio, zoom, dpr };
    }

    async function reveal(ctx, op, mode = 'standard') {
      const bar = ctx.sidebarRight;
      if (!bar?.mounted) return false;
      const session = bar.mounted.getSnapshot();
      if (!session) throw new Error('请先切回 DSH 会话，再操作浏览器');
      const tabs = bar.openTabs.getSnapshot().filter((t) => t.sessionId === session && t.kind === 'browser');
      const active = bar.active();
      const target = tabs.find((t) => t.tabId === active?.id) ?? tabs.at(-1);
      if (!target) {
        if (op === 'open') return true;
        throw new Error('当前会话没有可操作的浏览器标签，请先用 browser_open 打开网页');
      }
      const alreadyExpanded = bar.isExpanded();
      const alreadyActive = active?.id === target.tabId;
      const currentWv = findWebview();
      if (alreadyExpanded && alreadyActive && currentWv && isVisible(currentWv)) return false;

      if (!alreadyExpanded) bar.toggleExpanded();
      if (!alreadyActive) bar.focus(target.tabId);
      await sleep(mode === 'demo' ? 350 : 120);
      if (bar.mounted.getSnapshot() !== session || bar.active()?.id !== target.tabId) throw new Error('浏览器标签已切换，停止操作');
      for (let i = 0; i < 30; i++) {
        if (bar.mounted.getSnapshot() !== session || bar.active()?.id !== target.tabId) throw new Error('浏览器标签已切换，停止操作');
        const wv = findWebview();
        if (wv && isVisible(wv)) return false;
        await sleep(80);
      }
      if (op === 'open') return true;
      throw new Error('浏览器仍不可见，请展开侧栏或切换到 background 模式');
    }

    async function waitForWebview(timeoutMs = 20_000, previous = []) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() <= deadline) {
        const wv = findWebview();
        if (wv && !previous.includes(wv)) return wv;
        await sleep(150);
      }
      return null;
    }

    function waitForLoad(wv, timeoutMs = 30_000) {
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          wv.removeEventListener('did-stop-loading', finish);
          wv.removeEventListener('did-fail-load', finish);
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        wv.addEventListener('did-stop-loading', finish, { once: true });
        wv.addEventListener('did-fail-load', finish, { once: true });
        const poll = setInterval(() => {
          try { if (!wv.isLoading()) finish(); } catch { finish(); }
        }, 250);
      });
    }

    async function runInPage(wv, body, timeoutMs = 30_000) {
      let timer;
      try {
        return await Promise.race([
          wv.executeJavaScript(`(async () => { ${body} })()`, true),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('page evaluation timed out')), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    const HELPERS = `
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const byText = (text) => {
        const all = Array.from(document.querySelectorAll('a,button,[role=button],input[type=submit],label,li,span,div,p,h1,h2,h3'));
        const label = (el) => (el.innerText || el.value || el.textContent || '').trim().toLowerCase();
        const q = text.toLowerCase();
        const rank = (el) => (label(el) === q ? 0 : 2) + (el.matches('a,button,[role=button],input[type=submit]') ? 0 : 1);
        return all.filter((el) => vis(el) && label(el).includes(q)).sort((a, b) => rank(a) - rank(b));
      };
      const pick = (args) => {
        if (args?.ref) {
          const r = String(args.ref).replace(/[^\\w-]/g, '');
          const el = document.querySelector('[data-dsh-ref="' + r + '"]');
          if (!el) throw new Error('ref ' + r + ' 已失效，请重新调用 browser_read mode=ax');
          return el;
        }
        if (args?.selector) return Array.from(document.querySelectorAll(args.selector))[args.index || 0] || null;
        if (args?.text) return byText(args.text)[args.index || 0] || null;
        return null;
      };
      const setValue = (el, value, final = true) => {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
                    : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
                    : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc?.set) desc.set.call(el, value); else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        if (final) el.dispatchEvent(new Event('change', { bubbles: true }));
      };
    `;

    const CURSOR = `
      const dwell = (ms) => new Promise((r) => setTimeout(r, ms));
      const showCursor = async (el, kind, style = 'light') => {
        if (style === 'none') return el;
        try {
          const full = style === 'full';
          let cur = document.getElementById('__dsh_cursor');
          if (!cur) {
            cur = document.createElement('div');
            cur.id = '__dsh_cursor';
            cur.setAttribute('aria-hidden', 'true');
            cur.style.cssText = 'position:fixed;left:0;top:0;width:30px;height:30px;z-index:2147483647;pointer-events:none;will-change:transform;transition:transform .14s cubic-bezier(.22,.61,.36,1);filter:drop-shadow(0 2px 5px rgba(0,0,0,.6))';
            cur.innerHTML = '<svg width="30" height="30" viewBox="0 0 24 24"><path d="M4.5 1.6 L4.5 19.4 L9.3 14.7 L12.4 21.8 L15.6 20.3 L12.4 13.3 L19.1 13.3 Z" fill="#fff" stroke="#111827" stroke-width="1.6" stroke-linejoin="round"/></svg>';
            document.documentElement.appendChild(cur);
          }
          let ring = document.getElementById('__dsh_cursor_ring');
          if (!ring) {
            ring = document.createElement('div');
            ring.id = '__dsh_cursor_ring';
            ring.setAttribute('aria-hidden', 'true');
            ring.style.cssText = 'position:fixed;left:0;top:0;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;pointer-events:none;z-index:2147483646;border:2.5px solid rgba(37,99,235,.95);box-shadow:0 0 0 2px rgba(255,255,255,.9),0 0 12px rgba(37,99,235,.55);background:radial-gradient(circle,rgba(37,99,235,.22) 0%,rgba(37,99,235,0) 70%);transition:transform .14s cubic-bezier(.22,.61,.36,1)';
            document.documentElement.appendChild(ring);
          }
          const r = el.getBoundingClientRect();
          const cx = Math.round(r.left + r.width / 2);
          const cy = Math.round(r.top + r.height / 2);
          clearTimeout(cur.hideTimer);
          cur.style.opacity = ring.style.opacity = '1';
          cur.style.transitionDuration = ring.style.transitionDuration = full ? '.55s' : '.14s';
          if (full) {
            const start = cur.getBoundingClientRect();
            for (let i = 1; i <= 10; i++) {
              const dot = document.createElement('div');
              dot.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483645;background:#2563eb;width:7px;height:7px;border-radius:50%;left:' + (start.x + (cx - start.x) * i / 10) + 'px;top:' + (start.y + (cy - start.y) * i / 10) + 'px';
              document.documentElement.appendChild(dot);
              dot.animate([{ opacity: 0 }, { opacity: .75, offset: .15 }, { opacity: 0 }], { delay: i * 32, duration: 460, fill: 'both' });
              setTimeout(() => dot.remove(), 860);
            }
          }
          cur.hideTimer = setTimeout(() => { cur.style.opacity = ring.style.opacity = '0'; }, full ? 2500 : 1200);
          cur.style.transform = 'translate(' + (cx - 4) + 'px,' + (cy - 3) + 'px)';
          ring.style.transform = 'translate(' + cx + 'px,' + cy + 'px)';
          await dwell(full ? 550 : 140);

          const rip = document.createElement('div');
          rip.style.cssText = 'position:fixed;left:' + cx + 'px;top:' + cy + 'px;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:rgba(37,99,235,.38);border:2px solid rgba(37,99,235,.95);z-index:2147483647;pointer-events:none;transition:transform ' + (full ? '.6s' : '.32s') + ' ease-out,opacity ' + (full ? '.6s' : '.32s') + ' ease-out';
          document.documentElement.appendChild(rip);
          requestAnimationFrame(() => { rip.style.transform = full ? 'scale(4.5)' : 'scale(3.2)'; rip.style.opacity = '0'; });
          setTimeout(() => rip.remove(), full ? 680 : 380);

          const prevOutline = el.style.outline;
          const prevOffset = el.style.outlineOffset;
          el.style.outline = kind === 'type' ? '2.5px solid rgba(37,99,235,.95)' : '2px solid rgba(37,99,235,.8)';
          el.style.outlineOffset = '2px';
          setTimeout(() => { el.style.outline = prevOutline; el.style.outlineOffset = prevOffset; }, full ? 1400 : 650);
          return el;
        } catch { return el; }
      };
      const firePointer = (el, opts) => {
        const r = el.getBoundingClientRect();
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height / 2);
        const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y, button: 0 };
        const send = (type, extra) => {
          try {
            const isPtr = type.startsWith('pointer');
            const Ctor = isPtr && typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
            el.dispatchEvent(new Ctor(type, Object.assign({}, base, extra, isPtr ? { pointerId: 1, pointerType: 'mouse', isPrimary: true } : {})));
            return true;
          } catch { return false; }
        };
        let fired = 0;
        for (const t of ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointermove', 'mousemove']) if (send(t, { buttons: 0 })) fired++;
        if (opts?.hoverOnly) return { hovered: true, events: fired, at: [x, y] };
        for (const [t, b] of [['pointerdown', 1], ['mousedown', 1], ['pointerup', 0], ['mouseup', 0]]) if (send(t, { buttons: b })) fired++;
        return { events: fired, at: [x, y] };
      };
    `;

    const AX_BUILDER = `
      const __roleOf = (el) => {
        const explicit = el.getAttribute?.('role') || '';
        if (explicit) return explicit;
        const t = el.tagName.toLowerCase();
        const type = (el.getAttribute?.('type') || '').toLowerCase();
        const map = {
          a: el.hasAttribute?.('href') ? 'link' : 'generic',
          button: 'button', select: 'combobox', textarea: 'textbox', option: 'option',
          h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
          img: 'img', nav: 'navigation', main: 'main', header: 'banner', footer: 'contentinfo',
          form: 'form', table: 'table', ul: 'list', ol: 'list', li: 'listitem', label: 'label',
          input: type === 'checkbox' ? 'checkbox' : type === 'radio' ? 'radio' : (type === 'submit' || type === 'button') ? 'button' : type === 'search' ? 'searchbox' : type === 'range' ? 'slider' : 'textbox'
        };
        return map[t] || 'generic';
      };
      const __nameOf = (el) => {
        const a = (k) => el.getAttribute?.(k) || '';
        for (const c of [a('aria-label'), a('alt'), a('placeholder'), a('title'), a('name'), el.tagName === 'INPUT' && el.value ? el.value : '', el.innerText || el.textContent || '']) {
          const s = String(c).replace(/\\s+/g, ' ').trim();
          if (s) return s.slice(0, 120);
        }
        return '';
      };
      const buildAx = (max) => {
        const HOT = new Set(['link', 'button', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'option', 'slider', 'menuitem', 'tab', 'switch']);
        const SEM = new Set(['heading', 'img', 'list', 'listitem', 'table', 'form', 'navigation', 'main', 'banner', 'contentinfo', 'label']);
        const nodes = [];
        let i = 0;
        const walk = (el) => {
          if (nodes.length >= max || !el?.tagName) return;
          const tag = el.tagName.toLowerCase();
          if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return;
          if (!vis(el)) return;
          const role = __roleOf(el);
          const name = __nameOf(el);
          const hot = HOT.has(role);
          const leaf = role === 'generic' && name && (!el.children || el.children.length === 0);
          if (hot || SEM.has(role) || leaf) {
            const ref = 'e' + (++i);
            try { el.setAttribute('data-dsh-ref', ref); } catch {}
            const r = el.getBoundingClientRect();
            const node = { ref, role, tag, name, box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] };
            if (hot) node.interactive = true;
            if (el.value && (role === 'textbox' || role === 'searchbox' || role === 'combobox')) node.value = String(el.value).slice(0, 200);
            if (role === 'heading') node.level = Number(tag[1]) || null;
            nodes.push(node);
          }
          for (const c of Array.from(el.children || [])) walk(c);
        };
        walk(document.body || document.documentElement);
        return nodes;
      };
      const axToText = (nodes) => nodes.map((n) => '[' + n.ref + '] ' + n.role + (n.level ? ' h' + n.level : '') + ' "' + n.name + '"' + (n.value ? ' value="' + n.value + '"' : '') + ' @' + n.box[0] + ',' + n.box[1] + ' ' + n.box[2] + 'x' + n.box[3]).join('\\n');
    `;

    const OPS = {
      async status(ctx) {
        const all = findAllWebviews();
        const wv = findWebview();
        if (!wv) return { present: false, webviewCount: 0 };
        return {
          present: true,
          expanded: ctx.sidebarRight?.isExpanded?.(),
          activeKind: ctx.sidebarRight?.active?.()?.kind,
          visible: isVisible(wv),
          webviewCount: all.length,
          url: safe(() => wv.getURL()),
          title: safe(() => wv.getTitle()),
          loading: safe(() => wv.isLoading()),
          canGoBack: safe(() => wv.canGoBack()),
          canGoForward: safe(() => wv.canGoForward()),
        };
      },

      async open(ctx, args, create = false) {
        let wv = create ? null : findWebview();
        if (!wv) {
          const previous = findAllWebviews();
          const url = String(args.url);
          await ctx.sidebarRight.openTab('browser', { params: { url } });
          wv = await waitForWebview(20_000, previous);
          if (!wv) throw new Error('未能打开侧边栏浏览器标签页（找不到 <webview>）');
          const deadline = Date.now() + 20_000;
          while (!/^https?:\/\//i.test(safe(() => wv.getURL()) || '')) {
            if (!wv.isConnected || Date.now() >= deadline) throw new Error('侧栏浏览器未完成首次 HTTP(S) 导航');
            await sleep(100);
          }
          await waitForLoad(wv, 30_000);
        } else {
          if (safe(() => wv.getURL()) !== String(args.url)) {
            await wv.loadURL(String(args.url));
            await waitForLoad(wv, 30_000);
          }
        }
        return { url: safe(() => wv.getURL()), title: safe(() => wv.getTitle()) };
      },

      async ax(ctx, args) {
        const wv = findWebview();
        if (!wv) throw new Error(NO_PAGE);
        const max = Math.max(20, Math.min(Number(args?.max || 150), 400));
        return runInPage(wv, `${HELPERS}${AX_BUILDER} const nodes = buildAx(${max}); return { ok: true, url: location.href, title: document.title, count: nodes.length, text: axToText(nodes), nodes };`, 40_000);
      },

      async read(ctx, args) {
        const wv = findWebview();
        if (!wv) throw new Error(NO_PAGE);
        const mode = String(args?.mode || 'text');
        const selector = args?.selector ? JSON.stringify(String(args.selector)) : 'null';
        const maxChars = Math.max(1000, Math.min(Number(args?.maxChars || 20_000), 500_000));
        const body = `
          ${HELPERS}
          const sel = ${selector};
          const root = sel ? document.querySelector(sel) : document.body;
          if (!root) return { ok: false, error: 'selector not found: ' + sel };
          const mode = ${JSON.stringify(mode)};
          if (mode === 'html') return { ok: true, mode, html: root.innerHTML.slice(0, ${maxChars}) };
          if (mode === 'links') {
            const links = Array.from(root.querySelectorAll('a[href]')).slice(0, 300).map((a) => ({ text: (a.innerText || '').trim().slice(0, 120), href: a.href }));
            return { ok: true, mode, count: links.length, links };
          }
          if (mode === 'dom') {
            const nodes = Array.from(root.querySelectorAll('a,button,input,textarea,select,[role=button],[contenteditable=true]')).filter(vis).slice(0, 400).map((el) => ({
              tag: el.tagName.toLowerCase(),
              text: (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || '').trim().slice(0, 120),
              id: el.id || undefined,
              name: el.getAttribute('name') || undefined,
              type: el.getAttribute('type') || undefined,
              href: el.href || undefined,
            }));
            return { ok: true, mode, count: nodes.length, nodes };
          }
          const text = (root.innerText || root.textContent || '').replace(/\\n{3,}/g, '\\n\\n').trim();
          return { ok: true, mode: 'text', truncated: text.length > ${maxChars}, text: text.slice(0, ${maxChars}) };
        `;
        return runInPage(wv, body);
      },

      async highlight(ctx, args) {
        const wv = findWebview();
        if (!wv) throw new Error(NO_PAGE);
        const mode = resolveDisplayMode(args);
        const cursorStyle = mode === 'demo' ? 'full' : mode === 'standard' ? 'light' : 'none';
        const body = `
          ${HELPERS}${CURSOR}
          const args = ${JSON.stringify(args ?? {})};
          const cursorStyle = ${JSON.stringify(cursorStyle)};
          const el = pick(args);
          if (!el) return { ok: false, error: 'element not found' };
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          if (args.focus) { try { el.focus(); } catch {} }
          if (cursorStyle !== 'none') {
            await showCursor(el, args.focus ? 'type' : 'click', cursorStyle);
            if (cursorStyle === 'full') await dwell(300);
          }
          const r = el.getBoundingClientRect();
          return {
            ok: true,
            tag: el.tagName.toLowerCase(),
            inputType: el.tagName === 'INPUT' ? String(el.type || 'text').toLowerCase() : null,
            text: (el.innerText || el.value || '').trim().slice(0, 160),
            href: el.href || null,
            at: [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)],
            box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
            viewport: [innerWidth, innerHeight],
            focused: document.activeElement === el,
          };
        `;
        const res = await runInPage(wv, body, 30_000);
        return res?.ok ? { ...res, ...targetGeo(wv, res.at) } : res;
      },

      async click(ctx, args) {
        const wv = findWebview();
        if (!wv) throw new Error(NO_PAGE);
        const mode = resolveDisplayMode(args);
        const cursorStyle = mode === 'demo' ? 'full' : mode === 'standard' ? 'light' : 'none';
        const body = `
          ${HELPERS}${CURSOR}
          const args = ${JSON.stringify(args ?? {})};
          const cursorStyle = ${JSON.stringify(cursorStyle)};
          const displayMode = ${JSON.stringify(mode)};
          const el = pick(args);
          if (!el) return { ok: false, inapplicable: true, reason: 'element-not-found', error: 'element not found' };
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          const at = [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
          const box = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
          const tag = el.tagName.toLowerCase();
          const inputType = tag === 'input' ? String(el.type || 'text').toLowerCase() : null;
          const info = { tag, text: (el.innerText || el.value || '').trim().slice(0, 160), href: el.href || undefined };

          if (tag === 'input' && inputType === 'file') return { ok: false, inapplicable: true, needsComputerUse: true, reason: 'native-file-dialog', tag, inputType, text: info.text, at, box };
          if (tag === 'canvas' || tag === 'embed' || tag === 'object') return { ok: false, inapplicable: true, reason: 'canvas-or-embedded', tag, text: info.text, at, box };
          if (tag === 'iframe') return { ok: false, inapplicable: true, reason: 'iframe-element', tag, text: info.text, at, box };

          if (cursorStyle !== 'none') {
            await showCursor(el, 'click', cursorStyle);
            if (cursorStyle === 'full') await dwell(350);
          }
          el.focus?.();
          const fired = firePointer(el, { hoverOnly: !!args.hoverOnly });
          if (!args.hoverOnly) el.click();
          return { ok: true, clicked: info, pointerEvents: fired.events, hoverOnly: !!args.hoverOnly, visual: cursorStyle !== 'none', displayMode, at, box };
        `;
        const res = await runInPage(wv, body);
        return res && Array.isArray(res.at) ? { ...res, ...targetGeo(wv, res.at) } : res;
      },

      async type(ctx, args) {
        const wv = findWebview();
        if (!wv) throw new Error(NO_PAGE);
        const mode = resolveDisplayMode(args);
        const cursorStyle = mode === 'demo' ? 'full' : mode === 'standard' ? 'light' : 'none';
        const charByChar = mode === 'demo';
        const body = `
          ${HELPERS}${CURSOR}
          const args = ${JSON.stringify(args ?? {})};
          const cursorStyle = ${JSON.stringify(cursorStyle)};
          const displayMode = ${JSON.stringify(mode)};
          const charByChar = ${JSON.stringify(charByChar)};
          const el = pick(args);
          if (!el) return { ok: false, inapplicable: true, reason: 'element-not-found', error: 'input element not found' };
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          const at = [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
          const box = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
          const tag = el.tagName.toLowerCase();
          const inputType = tag === 'input' ? String(el.type || 'text').toLowerCase() : null;
          if (tag === 'input' && inputType === 'file') return { ok: false, inapplicable: true, needsComputerUse: true, reason: 'native-file-dialog', tag, inputType, at, box };
          const isField = tag === 'input' || tag === 'textarea' || tag === 'select';
          const isContentEditable = !!el.isContentEditable;
          if (!isField && !isContentEditable) return { ok: false, inapplicable: true, reason: 'non-editable-element', tag, at, box };

          if (cursorStyle !== 'none') {
            await showCursor(el, 'type', cursorStyle);
            if (cursorStyle === 'full') await dwell(250);
          }
          el.focus?.();
          const text = String(args.text ?? '');
          let actualValue = '';
          if (isContentEditable && !isField) {
            if (args.clear !== false) {
              const sel = window.getSelection?.();
              if (sel) {
                const range = document.createRange();
                range.selectNodeContents(el);
                sel.removeAllRanges();
                sel.addRange(range);
              }
              try { document.execCommand('delete', false); } catch {}
              if (el.textContent) el.textContent = '';
            }
            let inserted = false;
            try { inserted = document.execCommand('insertText', false, text); } catch {}
            if (!inserted) {
              el.textContent = (args.clear === false ? (el.textContent || '') : '') + text;
              el.dispatchEvent(new Event('input', { bubbles: true }));
            }
            actualValue = String(el.innerText || el.textContent || '');
          } else {
            const prefix = args.clear === false ? String(el.value ?? '') : '';
            if (charByChar && text && text.length <= 100 && /^(text|search|email|tel|url|textarea)$/.test(el.type)) {
              let typed = prefix;
              for (const ch of text) {
                if (!el.isConnected) throw new Error('输入框已被替换，请重新定位');
                typed += ch;
                setValue(el, typed, typed === prefix + text);
                await dwell(85);
              }
            } else {
              setValue(el, prefix + text);
            }
            actualValue = String(el.value ?? '');
          }
          if (text && inputType !== 'password' && !actualValue.includes(text)) {
            return { ok: false, inapplicable: true, reason: 'dom-value-rejected', tag, value: actualValue.slice(0, 200), at, box };
          }
          if (args.submit) {
            const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
            el.dispatchEvent(new KeyboardEvent('keydown', opts));
            el.dispatchEvent(new KeyboardEvent('keypress', opts));
            el.dispatchEvent(new KeyboardEvent('keyup', opts));
            const form = el.form || el.closest('form');
            if (form && typeof form.requestSubmit === 'function') { try { form.requestSubmit(); } catch {} }
          }
          return { ok: true, tag, value: actualValue.slice(0, 200), displayMode, at, box };
        `;
        const res = await runInPage(wv, body);
        return res && Array.isArray(res.at) ? { ...res, ...targetGeo(wv, res.at) } : res;
      },

      async scroll(ctx, args) {
        const wv = findWebview();
        if (!wv) throw new Error(NO_PAGE);
        const dx = Number(args?.dx || 0);
        const dy = Number(args?.dy || 600);
        const body = `
          const dx = ${dx}, dy = ${dy};
          const before = { y: Math.round(window.scrollY), x: Math.round(window.scrollX) };
          const docEl = document.scrollingElement || document.documentElement;
          const maxY = Math.max(0, docEl.scrollHeight - innerHeight);
          const maxX = Math.max(0, docEl.scrollWidth - innerWidth);
          window.scrollBy(dx, dy);
          await new Promise((r) => setTimeout(r, 80));
          let after = { y: Math.round(window.scrollY), x: Math.round(window.scrollX) };
          let moved = after.y !== before.y || after.x !== before.x;
          let target = 'window';
          let atBoundary = (dy > 0 && before.y >= maxY - 2) || (dy < 0 && before.y <= 2) || (dx > 0 && before.x >= maxX - 2) || (dx < 0 && before.x <= 2);
          if (!moved && (dx !== 0 || dy !== 0)) {
            let cur = document.elementFromPoint(Math.round(innerWidth / 2), Math.round(innerHeight / 2));
            while (cur && cur !== document.body && cur !== document.documentElement) {
              const st = getComputedStyle(cur);
              const canY = /(auto|scroll)/.test(st.overflowY) && cur.scrollHeight > cur.clientHeight + 2;
              const canX = /(auto|scroll)/.test(st.overflowX) && cur.scrollWidth > cur.clientWidth + 2;
              if ((dy !== 0 && canY) || (dx !== 0 && canX)) {
                const cBefore = { y: Math.round(cur.scrollTop), x: Math.round(cur.scrollLeft) };
                cur.scrollBy(dx, dy);
                await new Promise((r) => setTimeout(r, 60));
                const cAfter = { y: Math.round(cur.scrollTop), x: Math.round(cur.scrollLeft) };
                if (cAfter.y !== cBefore.y || cAfter.x !== cBefore.x) {
                  moved = true;
                  target = cur.tagName.toLowerCase() + (cur.id ? '#' + cur.id : '');
                  after = cAfter;
                  break;
                }
                const cMaxY = Math.max(0, cur.scrollHeight - cur.clientHeight);
                const cMaxX = Math.max(0, cur.scrollWidth - cur.clientWidth);
                atBoundary = (dy > 0 && cBefore.y >= cMaxY - 2) || (dy < 0 && cBefore.y <= 2) || (dx > 0 && cBefore.x >= cMaxX - 2) || (dx < 0 && cBefore.x <= 2);
                break;
              }
              cur = cur.parentElement;
            }
          }
          return { ok: true, target, moved, atBoundary, from: before, to: after, docH: docEl.scrollHeight, vh: innerHeight };
        `;
        return runInPage(wv, body, 20_000);
      },

      async press(ctx, args) {
        const wv = findWebview();
        if (!wv) throw new Error(NO_PAGE);
        const key = String(args?.key ?? '');
        const code = args?.code ?? null;
        const keyCode = Number(args?.keyCode || 0);
        const times = Math.max(1, Math.min(Number(args?.times || 1), 20));
        const body = `
          ${HELPERS}
          const key = ${JSON.stringify(key)}, code = ${JSON.stringify(code)}, keyCode = ${keyCode}, times = ${times};
          const el = document.activeElement && document.activeElement !== document.body ? document.activeElement : (document.body || document.documentElement);
          if (key === 'Tab') return { ok: false, inapplicable: true, reason: 'tab-focus-navigation', tag: el?.tagName?.toLowerCase?.() || null };
          const isField = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
          if ((key === 'Backspace' || key === 'Delete') && !isField) return { ok: false, inapplicable: true, reason: 'native-editing-key', tag: el?.tagName?.toLowerCase?.() || null };
          for (let i = 0; i < times; i++) {
            const opts = { key, code: code || undefined, keyCode, which: keyCode, bubbles: true, cancelable: true };
            const ok = el.dispatchEvent(new KeyboardEvent('keydown', opts));
            if (key.length === 1 || key === 'Enter' || key === ' ') el.dispatchEvent(new KeyboardEvent('keypress', opts));
            if (ok && isField) {
              const s = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
              const e = typeof el.selectionEnd === 'number' ? el.selectionEnd : el.value.length;
              if (key === 'Backspace') setValue(el, s !== e ? el.value.slice(0, s) + el.value.slice(e) : (s > 0 ? el.value.slice(0, s - 1) + el.value.slice(e) : el.value));
              else if (key === 'Delete') setValue(el, s !== e ? el.value.slice(0, s) + el.value.slice(e) : el.value.slice(0, s) + el.value.slice(e + 1));
            }
            if (ok && key === 'Enter') {
              const form = el.form || el.closest?.('form');
              if (form && typeof form.requestSubmit === 'function') { try { form.requestSubmit(); } catch {} }
            }
            el.dispatchEvent(new KeyboardEvent('keyup', opts));
          }
          return { ok: true, tag: el?.tagName?.toLowerCase?.() || null, key, times };
        `;
        return runInPage(wv, body, 20_000);
      },

      async history(ctx, args) {
        const wv = findWebview();
        if (!wv) throw new Error(NO_PAGE);
        const action = String(args?.action || 'reload');
        if (action === 'back' && wv.canGoBack()) wv.goBack();
        else if (action === 'forward' && wv.canGoForward()) wv.goForward();
        else wv.reload();
        await waitForLoad(wv, 25_000);
        return { url: safe(() => wv.getURL()), title: safe(() => wv.getTitle()), action };
      },

      async tabs(ctx, args) {
        const action = String(args?.action || 'list');
        const collect = () => {
          const out = [];
          for (const list of Array.from(document.querySelectorAll('[role="tablist"]'))) {
            for (const t of Array.from(list.querySelectorAll('[role="tab"]'))) {
              if (t.querySelector('button[aria-label="关闭"]')) out.push(t);
            }
          }
          return out;
        };
        const snap = (list) => list.map((t, i) => ({
          index: i,
          title: String(t.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 90),
          active: t.getAttribute('aria-selected') === 'true',
        }));
        const list = collect();
        if (action === 'list') return { ok: true, action, count: list.length, tabs: snap(list) };
        if (action === 'close' || action === 'activate') {
          const idx = Number(args?.index);
          if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) throw new Error(`标签序号不存在：${args?.index}（共 ${list.length} 个）`);
          if (action === 'close') {
            const btn = list[idx].querySelector('button[aria-label="关闭"]');
            if (!btn) throw new Error('该标签没有关闭按钮');
            btn.click();
          } else {
            list[idx].click();
          }
          await sleep(250);
          const after = collect();
          return { ok: true, action, count: after.length, tabs: snap(after) };
        }
        throw new Error(`未知 action：${action}`);
      },

      async viewport(ctx, args) {
        const wv = findWebview();
        if (!wv) throw new Error(NO_PAGE);
        if (args?.reset) { try { wv.setZoomFactor(1); } catch {} }
        if (typeof args?.zoom === 'number' && Number.isFinite(args.zoom) && args.zoom > 0) {
          wv.setZoomFactor(args.zoom);
        }
        return { ok: true, zoom: safe(() => wv.getZoomFactor?.()) ?? 1 };
      },

      async eval(ctx, args) {
        const wv = findWebview();
        if (!wv) throw new Error(NO_PAGE);
        const code = String(args?.code ?? '');
        const body = `const __r = await (async () => { ${code} })(); let out = __r; try { JSON.stringify(out); } catch { out = String(out); } return { ok: true, result: out === undefined ? null : out };`;
        return runInPage(wv, body, 50_000);
      },

      async screenshot(ctx, args) {
        const wv = findWebview();
        if (!wv) throw new Error(NO_PAGE);
        const selector = args?.selector ? JSON.stringify(String(args.selector)) : 'null';
        const body = `
          const scope = ${selector};
          const root = scope ? document.querySelector(scope) : document.documentElement;
          if (!root) return { ok: false, reason: 'selector-not-found' };
          const rect = root.getBoundingClientRect ? root.getBoundingClientRect() : null;
          const w = Math.max(1, Math.round(rect?.width || document.documentElement.clientWidth || window.innerWidth));
          const h = Math.max(1, Math.round(rect?.height || document.documentElement.clientHeight || window.innerHeight));
          let css = '';
          for (const sheet of Array.from(document.styleSheets)) {
            try { for (const rule of Array.from(sheet.cssRules)) css += rule.cssText + '\\n'; } catch {}
          }
          const toDataUrl = async (u) => {
            try {
              if (!u || u.startsWith('data:')) return null;
              const abs = new URL(u, location.href).href;
              if (abs.startsWith('data:')) return null;
              const res = await fetch(abs, { mode: 'cors', credentials: 'omit' });
              if (!res.ok) return null;
              const blob = await res.blob();
              if (blob.size > 4 * 1024 * 1024) return null;
              return await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.onerror = () => r(null); fr.readAsDataURL(blob); });
            } catch { return null; }
          };
          const clone = root.cloneNode(true);
          for (const s of Array.from(clone.querySelectorAll?.('script') ?? [])) s.remove();
          const imgs = Array.from(clone.querySelectorAll?.('img') ?? []).slice(0, 60);
          await Promise.all(imgs.map(async (im) => {
            const d = await toDataUrl(im.getAttribute?.('src'));
            if (d) im.setAttribute('src', d);
            try { im.removeAttribute('srcset'); } catch {}
          }));
          if (clone.querySelector?.('head')) {
            const st = document.createElement('style');
            st.textContent = css;
            clone.querySelector('head').appendChild(st);
          }
          const xml = new XMLSerializer().serializeToString(clone);
          const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '"><foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml" style="width:' + w + 'px;height:' + h + 'px">' + xml + '</div></foreignObject></svg>';
          const img = new Image();
          img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
          try { await img.decode(); } catch (e) { return { ok: false, reason: 'decode-failed', message: String(e?.message || e) }; }
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          const g = canvas.getContext('2d');
          g.fillStyle = '#ffffff'; g.fillRect(0, 0, w, h); g.drawImage(img, 0, 0, w, h);
          try {
            const url = canvas.toDataURL('image/png');
            return { ok: true, engine: 'svg-foreignobject', base64: String(url).split(',')[1] || '', width: w, height: h };
          } catch (e) {
            return { ok: false, reason: 'tainted-canvas', message: String(e?.message || e) };
          }
        `;
        const r = await runInPage(wv, body, 60_000);
        if (!r?.ok) {
          throw new Error(`SVG 截图失败（${r?.reason || 'unknown'}）：建议开启 --remote-debugging-port 使用 CDP 原生截图，或用官方 Computer Use 截屏。`);
        }
        return { base64: r.base64, width: r.width, height: r.height, engine: r.engine, url: safe(() => wv.getURL()), title: safe(() => wv.getTitle()) };
      },
    };

    const HEADERS = { 'content-type': 'application/json', [BRIDGE_HEADER]: BRIDGE_TOKEN };
    const post = async (p, payload) => {
      const res = await fetch(BASE + p, { method: 'POST', headers: HEADERS, body: JSON.stringify(payload), cache: 'no-store' });
      return res.ok ? res.json().catch(() => ({})) : null;
    };

    let running = false;
    let pollAbort = null;
    async function loop(ctx) {
      try { await post('/hello', { clientId: CLIENT_ID, clientVersion: CLIENT_VERSION }); } catch {}
      const MAX_FAILURES = 6;
      let failures = 0;
      const backoff = () => {
        failures += 1;
        if (failures >= MAX_FAILURES) running = false;
        return sleep(Math.min(1000 * 2 ** Math.min(failures, 5), 30_000));
      };
      while (running) {
        try {
          pollAbort = new AbortController();
          const res = await fetch(`${BASE}/poll?wait=25000`, { headers: HEADERS, cache: 'no-store', signal: pollAbort.signal });
          if (res.status === 204) { failures = 0; continue; }
          if (!res.ok) { if (!running) break; await backoff(); continue; }
          failures = 0;
          const cmd = await res.json();
          if (!cmd?.id) continue;
          let ok = true, data = null, error = null;
          try {
            const op = OPS[cmd.op];
            if (typeof op !== 'function') throw new Error(`unknown op: ${cmd.op}`);
            const mode = resolveDisplayMode(cmd.args);
            const shouldReveal = mode !== 'background' && ['open', 'click', 'type', 'press', 'highlight', 'scroll', 'history', 'read', 'ax'].includes(cmd.op);
            const create = shouldReveal && await reveal(ctx, cmd.op, mode);
            data = await op(ctx, cmd.args ?? {}, create);
            if (mode === 'demo' && !['read', 'ax', 'highlight'].includes(cmd.op)) await sleep(650);
          } catch (e) {
            ok = false;
            error = String(e?.message ?? e);
          }
          try { await post('/result', { id: cmd.id, ok, data, error }); } catch {}
        } catch {
          if (!running) break;
          await backoff();
        }
      }
    }

    function apply(ctx) {
      running = true;
      loop(ctx).catch(() => { running = false; });
      try {
        ctx.effect?.(() => () => {
          running = false;
          try { pollAbort?.abort(); } catch {}
        });
      } catch {}
    }

    exports.apply = apply;
    exports.inject = inject;
    return exports;
  },
});
