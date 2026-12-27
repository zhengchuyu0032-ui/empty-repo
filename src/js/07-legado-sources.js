/* ============================================================================
 * [MODULE 07] Legado 3.0 兼容读源引擎与零信任沙箱 (07-legado-sources.js)
 * ----------------------------------------------------------------------------
 * 职责：书源存储、酒馆 /proxy 代理请求、CSS/JSONPath/Regex/@js 规则解析、聚合搜书与追更缓存。
 * 架构铁律（后续 AI 维护必读）：
 *   1. 零信任沙箱隔离：第三方书源的 `@js:` / `<js>` / `jsLib` 代码严禁在阅读器主窗口直接 `eval`
 *      或 `new Function`！必须统一经由 `evalLegadoJs` 投递至无 `allow-same-origin` 的隐藏沙箱
 *      `<iframe sandbox="allow-scripts">`（浏览器 C++ 层 opaque "null" 源隔离，彻底阻断访问
 *      `window.parent.SillyTavern`、`localStorage`、Cookie 与酒馆内部 `/api/*`）。
 *   2. 异步确定性重放替代同步 XHR：严禁在主线程使用已废弃的同步 `xhr.open(..., false)`。
 *      沙箱内 `java.ajax/get/post/connect` 遇未缓存请求时抛出 `NEED_HTTP`，由父窗口异步执行
 *      `legadoAsyncProxyRequest` 并固定 `Date.now` 与伪随机种子重放（最多 12 跳，单跳 15s 超时）。
 *   3. SSRF 防护与 POST 表单兼容：所有经 `/proxy/` 转发或 `startBrowser` 打开的 URL 必须通过
 *      `isSafeExternalHttpUrl` 校验（仅允许外部 http/https，拦截酒馆自身 origin）；非 JSON 的
 *      POST 请求体必须保持 `application/x-www-form-urlencoded` 原文发送，严禁强转 JSON 或对
 *      GBK 百分号编码盲目执行 `decodeURIComponent`。
 *   4. 在线目录移位联动：`refreshOnlineBookToc` 检测到 `shifted`（如作者前插章节/删章）时，
 *      必须同步调用 `remapBookDnaChapters` 迁移角色与衣柜的章节锚点、更新阅读滚动缓存并清理孤儿图片。
 * ============================================================================ */
const BOOK_SOURCES_FILE = 'nr_book_sources.json';
let _bookSourcesCache = null;
let _srcSearchAbort = null;
let _srcSearchResults = [];
let _srcDetailState = null;
let _srcEditTargetUrl = null;
let _srcDetailReverse = false;
const _chapterFetchInflight = new Map();

function normalizeBookSource(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = String(raw.bookSourceUrl || '').trim();
  const name = String(raw.bookSourceName || '').trim();
  if (!url || !name) return null;
  return {
    ...raw,
    bookSourceUrl: url,
    bookSourceName: name,
    bookSourceGroup: String(raw.bookSourceGroup || '').trim(),
    bookSourceType: Number(raw.bookSourceType || 0),
    enabled: raw.enabled !== false,
    searchUrl: String(raw.searchUrl || '').trim(),
    exploreUrl: String(raw.exploreUrl || '').trim(),
    ruleSearch: raw.ruleSearch && typeof raw.ruleSearch === 'object' ? raw.ruleSearch : {},
    ruleExplore: raw.ruleExplore && typeof raw.ruleExplore === 'object' ? raw.ruleExplore : {},
    ruleBookInfo: raw.ruleBookInfo && typeof raw.ruleBookInfo === 'object' ? raw.ruleBookInfo : {},
    ruleToc: raw.ruleToc && typeof raw.ruleToc === 'object' ? raw.ruleToc : {},
    ruleContent: raw.ruleContent && typeof raw.ruleContent === 'object' ? raw.ruleContent : {},
  };
}

async function loadBookSources(force = false) {
  if (_bookSourcesCache && !force) return _bookSourcesCache;
  const data = await _readJsonFile(BOOK_SOURCES_FILE, { sources: [] });
  const arr = Array.isArray(data) ? data : (Array.isArray(data?.sources) ? data.sources : []);
  _bookSourcesCache = arr.map(normalizeBookSource).filter(Boolean);
  return _bookSourcesCache;
}

async function saveBookSources(list) {
  const clean = (list || []).map(normalizeBookSource).filter(Boolean);
  _bookSourcesCache = clean;
  await _uploadJsonFile(BOOK_SOURCES_FILE, { sources: clean, updatedAt: new Date().toISOString() });
  return clean;
}

async function importBookSourcesFromJsonText(jsonText) {
  let parsed;
  try { parsed = JSON.parse(String(jsonText || '').trim()); } catch (e) {
    throw new Error('JSON 格式错误：' + e.message);
  }
  const incoming = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.sources) ? parsed.sources : [parsed]);
  const valid = incoming.map(normalizeBookSource).filter(Boolean);
  if (!valid.length) throw new Error('未识别到有效的 Legado 3.0 书源（需包含 bookSourceName 与 bookSourceUrl）');
  const existing = await loadBookSources();
  const map = new Map(existing.map((s) => [s.bookSourceUrl, s]));
  let added = 0, updated = 0;
  for (const s of valid) {
    if (map.has(s.bookSourceUrl)) {
      const old = map.get(s.bookSourceUrl);
      map.set(s.bookSourceUrl, { ...s, enabled: old.enabled });
      updated++;
    } else {
      map.set(s.bookSourceUrl, s);
      added++;
    }
  }
  await saveBookSources([...map.values()]);
  return { added, updated, total: map.size };
}

function getStFetch() {
  const topWin = _getStTop();
  return (topWin.fetch || fetch).bind(topWin);
}

async function checkStCorsProxyStatus() {
  const el = $('#src-proxy-status');
  if (!el) return false;
  el.innerHTML = '<span class="src-status-dot"></span>正在检测酒馆跨域代理...';
  try {
    const res = await getStFetch()('/proxy/' + encodeURIComponent('https://example.com'), { method: 'GET' });
    if (res.status === 404 || res.status === 403) {
      const txt = await res.text().catch(() => '');
      if (/CORS proxy is disabled/i.test(txt)) {
        el.innerHTML = '<span class="src-status-dot err"></span>代理未开启：请在 config.yaml 设 enableCorsProxy: true 并重启酒馆';
        return false;
      }
    }
    el.innerHTML = '<span class="src-status-dot ok"></span>酒馆跨域代理 (/proxy) 已就绪';
    return true;
  } catch (err) {
    el.innerHTML = '<span class="src-status-dot err"></span>代理检测失败：' + escapeHtml(err?.message || '网络错误');
    return false;
  }
}

function resolveAbsUrl(url, baseUrl) {
  const u = String(url || '').trim();
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith('//')) return 'https:' + u;
  try { return new URL(u, baseUrl).href; } catch { return u; }
}

/* ---- Legado @js / <js> / jsLib Runtime Shim ---- */
const _legadoSourceMemKV = new Map();
const _legadoExploreCache = new Map();

function _getLegadoLS() {
  try {
    const topWin = _getStTop();
    if (topWin && topWin.localStorage) return topWin.localStorage;
  } catch {}
  try { return localStorage; } catch { return null; }
}

function createLegadoSourceShim(rawSource) {
  const key = String(rawSource?.bookSourceUrl || 'default');
  const varKey = 'nr_legado_var_' + key;
  const loginHdrKey = 'nr_legado_lhdr_' + key;
  const loginInfoKey = 'nr_legado_linfo_' + key;
  if (!_legadoSourceMemKV.has(key)) _legadoSourceMemKV.set(key, new Map());
  const kv = _legadoSourceMemKV.get(key);
  const ls = _getLegadoLS();
  return {
    bookSourceUrl: key,
    bookSourceName: String(rawSource?.bookSourceName || ''),
    getKey: () => key,
    getVariable: () => { try { return (ls && ls.getItem(varKey)) || ''; } catch { return ''; } },
    setVariable: (v) => { try { if (ls) ls.setItem(varKey, v == null ? '' : String(v)); } catch {} },
    put: (k, v) => { kv.set(String(k), v == null ? '' : String(v)); return String(v ?? ''); },
    get: (k) => kv.get(String(k)) || '',
    getLoginHeader: () => { try { return (ls && ls.getItem(loginHdrKey)) || ''; } catch { return ''; } },
    putLoginHeader: (v) => { try { if (ls) ls.setItem(loginHdrKey, v == null ? '' : String(v)); } catch {} },
    getLoginInfoMap: () => { try { return JSON.parse((ls && ls.getItem(loginInfoKey)) || '{}'); } catch { return {}; } },
    putLoginInfo: (v) => { try { if (ls) ls.setItem(loginInfoKey, typeof v === 'string' ? v : JSON.stringify(v || {})); } catch {} },
    removeLoginHeader: () => { try { if (ls) ls.removeItem(loginHdrKey); } catch {} },
  };
}

function isSafeExternalHttpUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || !/^https?:\/\//i.test(s)) return false;
  let parsed;
  try { parsed = new URL(s); } catch { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  try {
    const topWin = _getStTop();
    const stOrigin = topWin?.location?.origin;
    if (stOrigin && stOrigin !== 'null' && parsed.origin === stOrigin) {
      return false;
    }
  } catch {}
  return true;
}

async function legadoAsyncProxyRequest(url, method = 'GET', body = null, headers = {}) {
  const abs = String(url || '').trim();
  if (!isSafeExternalHttpUrl(abs)) {
    console.warn('[Legado proxy blocked unsafe URL]', abs);
    return '';
  }
  try {
    const m = String(method || 'GET').toUpperCase();
    const cleanHeaders = {};
    let hasCT = false;
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        if (/^(user-agent|referer|origin|host|cookie|content-length)$/i.test(k)) continue;
        if (k.toLowerCase() === 'content-type') hasCT = true;
        cleanHeaders[k] = String(v);
      }
    }
    const fetchOpts = { method: m, headers: cleanHeaders };
    if (body != null && m !== 'GET' && m !== 'HEAD') {
      if (typeof body === 'string') {
        const trimmed = body.trim();
        if (!hasCT) {
          cleanHeaders['Content-Type'] = (trimmed.startsWith('{') || trimmed.startsWith('['))
            ? 'application/json;charset=UTF-8'
            : 'application/x-www-form-urlencoded;charset=UTF-8';
        }
        fetchOpts.body = body;
      } else {
        if (!hasCT) cleanHeaders['Content-Type'] = 'application/json;charset=UTF-8';
        fetchOpts.body = JSON.stringify(body);
      }
    }
    const res = await getStFetch()('/proxy/' + encodeURIComponent(abs), fetchOpts);
    const buf = await res.arrayBuffer();
    const ct = res.headers?.get?.('content-type') || '';
    return decodeHtmlBuffer(buf, ct, '');
  } catch (e) {
    console.warn('[Legado async ajax failed]', abs, e);
    return '';
  }
}

/* ---- Opaque-Origin Sandboxed Legado @js Runtime ---- */
let _legadoSandboxFrame = null;
let _legadoSandboxReadyPromise = null;
let _legadoJsSeq = 0;
const _legadoSandboxPending = new Map();

function _legadoSandboxBootstrap() {
  function resolveAbs(url, baseUrl) {
    const u = String(url || '').trim();
    if (!u) return '';
    if (/^https?:\/\//i.test(u)) return u;
    if (u.startsWith('//')) return 'https:' + u;
    try { return new URL(u, baseUrl).href; } catch { return u; }
  }

  function parseSimpleUrl(rawTemplate, baseUrl) {
    let tpl = String(rawTemplate || '').trim();
    if (!tpl) return null;
    let opts = {};
    const commaIdx = tpl.indexOf(',{');
    if (commaIdx !== -1 && tpl.endsWith('}')) {
      const optStr = tpl.slice(commaIdx + 1).trim();
      tpl = tpl.slice(0, commaIdx).trim();
      try {
        opts = JSON.parse(optStr);
      } catch {
        try { opts = Function('"use strict";return (' + optStr + ')')(); } catch {}
      }
    }
    const finalUrl = resolveAbs(tpl, baseUrl);
    const method = String(opts.method || 'GET').toUpperCase();
    const headers = (opts.headers && typeof opts.headers === 'object') ? Object.assign({}, opts.headers) : {};
    const body = opts.body != null ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)) : null;
    return { url: finalUrl, method, headers, body };
  }

  function sbxEvalJsonPath(obj, expr) {
    if (obj == null) return [];
    let p = String(expr || '').trim();
    if (p.startsWith('@json:')) p = p.slice(6).trim();
    if (p === '$' || p === '$.') return [obj];
    if (p.startsWith('$.')) p = p.slice(2);
    else if (p.startsWith('$')) p = p.slice(1);
    const tokens = [];
    let i = 0;
    while (i < p.length) {
      if (p[i] === '.' && p[i + 1] === '.') {
        i += 2;
        let k = '';
        while (i < p.length && p[i] !== '.' && p[i] !== '[') k += p[i++];
        if (k) tokens.push({ type: 'deep', key: k });
      } else if (p[i] === '.') {
        i++;
      } else if (p[i] === '[') {
        const close = p.indexOf(']', i);
        if (close === -1) break;
        const inside = p.slice(i + 1, close).trim().replace(/^['"]|['"]$/g, '');
        tokens.push({ type: 'bracket', key: inside });
        i = close + 1;
      } else {
        let k = '';
        while (i < p.length && p[i] !== '.' && p[i] !== '[') k += p[i++];
        if (k) tokens.push({ type: 'prop', key: k });
      }
    }
    let cur = [obj];
    const collectDeep = (node, key, out) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const it of node) collectDeep(it, key, out); return; }
      if (Object.prototype.hasOwnProperty.call(node, key) && node[key] != null) out.push(node[key]);
      for (const v of Object.values(node)) collectDeep(v, key, out);
    };
    for (const tk of tokens) {
      const next = [];
      for (const item of cur) {
        if (item == null) continue;
        if (tk.type === 'deep') collectDeep(item, tk.key, next);
        else if (tk.type === 'bracket') {
          if (tk.key === '*') {
            if (Array.isArray(item)) next.push(...item);
            else if (typeof item === 'object') next.push(...Object.values(item));
          } else if (/^-?\d+$/.test(tk.key) && Array.isArray(item)) {
            const idx = Number(tk.key);
            const v = idx < 0 ? item[item.length + idx] : item[idx];
            if (v !== undefined) next.push(v);
          } else if (typeof item === 'object' && item[tk.key] !== undefined) next.push(item[tk.key]);
        } else {
          if (Array.isArray(item)) {
            for (const sub of item) if (sub && typeof sub === 'object' && sub[tk.key] !== undefined) next.push(sub[tk.key]);
          } else if (typeof item === 'object' && item[tk.key] !== undefined) next.push(item[tk.key]);
        }
      }
      cur = next;
      if (!cur.length) break;
    }
    return cur;
  }

  function sbxApplyRegex(val, regexParts) {
    let out = String(val ?? '');
    if (!regexParts || !regexParts.length) return out;
    const pattern = regexParts[0] || '';
    const repl = regexParts.length >= 2 ? regexParts[1] : '';
    if (!pattern) return out;
    try { out = out.replace(new RegExp(pattern, 'g'), repl); } catch {}
    return out;
  }

  function sbxSelectDomNodes(roots, seg) {
    let s = String(seg || '').trim();
    if (!s) return roots;
    if (s.startsWith('@css:')) s = s.slice(5).trim();
    let indexSpec = null;
    let css = s;
    const shortMatch = s.match(/^(class|id|tag|children)(?:\.([^!@]+))?$/i);
    if (shortMatch) {
      const kind = shortMatch[1].toLowerCase();
      let rest = shortMatch[2] || '';
      const idxMatch = rest.match(/\.(-?\d+(?::(?:-?\d+)?)?)$/);
      if (idxMatch) { indexSpec = idxMatch[1]; rest = rest.slice(0, -idxMatch[0].length); }
      if (kind === 'children') css = ':scope > *';
      else if (kind === 'class') css = '.' + rest.trim().split(/\s+/).filter(Boolean).join('.');
      else if (kind === 'id') css = '#' + rest.trim();
      else if (kind === 'tag') css = rest.trim();
    } else {
      const exclMatch = s.match(/^(.+)!(-?\d+(?:,-?\d+)*)$/);
      if (exclMatch) { css = exclMatch[1].trim(); indexSpec = '!' + exclMatch[2]; }
    }
    const out = [];
    for (const r of roots) {
      if (!r || typeof r.querySelectorAll !== 'function') continue;
      let found = [];
      try { found = Array.from(r.querySelectorAll(css)); } catch {}
      if (indexSpec) {
        if (indexSpec.startsWith('!')) {
          const exclude = new Set(indexSpec.slice(1).split(',').map((x) => { const n = Number(x); return n < 0 ? found.length + n : n; }));
          found = found.filter((_, idx) => !exclude.has(idx));
        } else if (indexSpec.includes(':')) {
          const [a, b] = indexSpec.split(':');
          found = found.slice(a === '' ? 0 : Number(a), b === '' ? found.length : Number(b));
        } else {
          const n = Number(indexSpec);
          const target = n < 0 ? found[found.length + n] : found[n];
          found = target ? [target] : [];
        }
      }
      out.push(...found);
    }
    return out;
  }

  function sbxExtractAttr(nodes, attrName) {
    const attr = String(attrName || 'text').trim().toLowerCase();
    const vals = [];
    for (const n of nodes) {
      if (!n) continue;
      if (attr === 'text') {
        const t = (n.textContent || '').replace(/\s+/g, ' ').trim();
        if (t) vals.push(t);
      } else if (attr === 'textnodes' || attr === 'owntext') {
        const parts = [];
        for (const c of n.childNodes || []) if (c.nodeType === 3) { const t = (c.nodeValue || '').trim(); if (t) parts.push(t); }
        if (parts.length) vals.push(parts.join('\n'));
      } else if (attr === 'html' || attr === 'all') {
        const h = n.innerHTML || '';
        if (h.trim()) vals.push(h);
      } else {
        const v = n.getAttribute ? (n.getAttribute(attrName) || n.getAttribute(attr) || '') : '';
        if (v) vals.push(v.trim());
      }
    }
    return vals;
  }

  function sbxTryJson(raw) {
    if (raw && typeof raw === 'object' && !(raw instanceof Node)) return raw;
    if (typeof raw === 'string') {
      const t = raw.trim();
      if (t.startsWith('{') || t.startsWith('[')) { try { return JSON.parse(t); } catch {} }
    }
    return null;
  }

  function sbxEvalSingle(ctx, ruleStr, baseUrl, wantList, runInlineJs) {
    let raw = String(ruleStr || '').trim();
    if (!raw) return wantList ? [] : '';
    let jsBlock = '';
    const jsMatch = raw.match(/(?:@js:|<js>)([\s\S]*)$/i);
    if (jsMatch) {
      jsBlock = jsMatch[1].replace(/<\/js>\s*$/i, '').trim();
      raw = raw.slice(0, jsMatch.index).trim();
    }
    if (!raw && jsBlock) {
      const srcVal = typeof ctx === 'string' ? ctx : (ctx && typeof ctx === 'object' && !(ctx instanceof Node) ? JSON.stringify(ctx) : (ctx?.outerHTML || ctx?.innerHTML || ''));
      const out = runInlineJs(jsBlock, srcVal, srcVal);
      if (wantList) return Array.isArray(out) ? out : (out ? [out] : []);
      return out == null ? '' : (typeof out === 'object' ? JSON.stringify(out) : String(out));
    }
    const hashParts = raw.split('##');
    const mainRule = hashParts[0].trim();
    const regexParts = hashParts.length > 1 ? hashParts.slice(1) : [];
    if (!wantList && mainRule.includes('{{') && mainRule.includes('}}')) {
      const rendered = mainRule.replace(/\{\{([\s\S]*?)\}\}/g, (_, inner) => String(sbxEvalRule(ctx, inner.trim(), baseUrl, runInlineJs) || ''));
      return sbxApplyRegex(rendered, regexParts).trim();
    }
    const jsonObj = sbxTryJson(ctx);
    if (jsonObj !== null && (mainRule.startsWith('$') || mainRule.startsWith('@json:') || (!mainRule.includes('@') && !mainRule.includes(' ') && !mainRule.startsWith('.')))) {
      const expr = mainRule.startsWith('$') || mainRule.startsWith('@json:') ? mainRule : ('$.' + mainRule);
      const hits = sbxEvalJsonPath(jsonObj, expr);
      if (wantList) return (hits.length === 1 && Array.isArray(hits[0])) ? hits[0] : hits;
      let str = hits.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x ?? ''))).join('\n').trim();
      str = sbxApplyRegex(str, regexParts).trim();
      if (jsBlock) {
        const out = runInlineJs(jsBlock, str, JSON.stringify(jsonObj));
        return out == null ? '' : String(out);
      }
      return str;
    }
    let rootNode = ctx;
    if (typeof ctx === 'string') rootNode = new DOMParser().parseFromString(ctx, 'text/html');
    if (!rootNode || typeof rootNode.querySelectorAll !== 'function') return wantList ? [] : '';
    const segs = mainRule.startsWith('@css:') ? [mainRule] : mainRule.split('@').map((s) => s.trim()).filter(Boolean);
    const ATTR_SET = new Set(['text', 'textnodes', 'owntext', 'html', 'all', 'href', 'src', 'data-src', 'data-original', 'title', 'alt', 'content', 'value']);
    let attr = null;
    let selectorSegs = segs;
    if (!wantList && segs.length > 0 && ATTR_SET.has(segs[segs.length - 1].toLowerCase())) {
      attr = segs[segs.length - 1];
      selectorSegs = segs.slice(0, -1);
    }
    let nodes = [rootNode];
    for (const seg of selectorSegs) { nodes = sbxSelectDomNodes(nodes, seg); if (!nodes.length) break; }
    if (wantList) return nodes;
    if (!nodes.length) return '';
    let joined = sbxExtractAttr(nodes, attr || 'text').join('\n').trim();
    joined = sbxApplyRegex(joined, regexParts).trim();
    if (baseUrl && (attr === 'href' || attr === 'src' || attr === 'data-src' || attr === 'data-original')) joined = resolveAbs(joined, baseUrl);
    if (jsBlock) {
      const out = runInlineJs(jsBlock, joined, typeof ctx === 'string' ? ctx : (rootNode?.innerHTML || ''));
      return out == null ? '' : String(out);
    }
    return joined;
  }

  function sbxEvalRule(ctx, ruleStr, baseUrl, runInlineJs) {
    const s = String(ruleStr || '').trim();
    if (!s) return '';
    const jsIdx = s.search(/@js:|<js>/i);
    if (jsIdx === 0) return sbxEvalSingle(ctx, s, baseUrl, false, runInlineJs);
    const prefix = jsIdx > 0 ? s.slice(0, jsIdx) : s;
    const suffix = jsIdx > 0 ? s.slice(jsIdx) : '';
    if (prefix.includes('||')) {
      let picked = '';
      for (const part of prefix.split('||')) { const v = sbxEvalRule(ctx, part.trim(), baseUrl, runInlineJs); if (v) { picked = v; break; } }
      if (suffix) {
        const clean = suffix.replace(/^@js:/i, '').replace(/^<js>/i, '').replace(/<\/js>\s*$/i, '').trim();
        const out = runInlineJs(clean, picked, typeof ctx === 'string' ? ctx : '');
        return out == null ? '' : String(out);
      }
      return picked;
    }
    if (prefix.includes('&&')) {
      const joined = prefix.split('&&').map((p) => sbxEvalRule(ctx, p.trim(), baseUrl, runInlineJs)).filter(Boolean).join('\n');
      if (suffix) {
        const clean = suffix.replace(/^@js:/i, '').replace(/^<js>/i, '').replace(/<\/js>\s*$/i, '').trim();
        const out = runInlineJs(clean, joined, typeof ctx === 'string' ? ctx : '');
        return out == null ? '' : String(out);
      }
      return joined;
    }
    return sbxEvalSingle(ctx, s, baseUrl, false, runInlineJs);
  }

  function sbxEvalList(ctx, ruleStr, baseUrl, runInlineJs) {
    const s = String(ruleStr || '').trim();
    if (!s) return [];
    const jsIdx = s.search(/@js:|<js>/i);
    if (jsIdx === 0) return sbxEvalSingle(ctx, s, baseUrl, true, runInlineJs);
    const prefix = jsIdx > 0 ? s.slice(0, jsIdx).trim() : s;
    const suffix = jsIdx > 0 ? s.slice(jsIdx) : '';
    if (prefix.includes('||')) {
      let picked = [];
      for (const part of prefix.split('||')) { const arr = sbxEvalList(ctx, part.trim(), baseUrl, runInlineJs); if (arr.length) { picked = arr; break; } }
      if (suffix) {
        const clean = suffix.replace(/^@js:/i, '').replace(/^<js>/i, '').replace(/<\/js>\s*$/i, '').trim();
        const out = runInlineJs(clean, picked, typeof ctx === 'string' ? ctx : '');
        return Array.isArray(out) ? out : (out ? [out] : []);
      }
      return picked;
    }
    if (prefix.includes('&&')) {
      const out = [];
      for (const part of prefix.split('&&')) out.push(...sbxEvalList(ctx, part.trim(), baseUrl, runInlineJs));
      if (suffix) {
        const clean = suffix.replace(/^@js:/i, '').replace(/^<js>/i, '').replace(/<\/js>\s*$/i, '').trim();
        const resOut = runInlineJs(clean, out, typeof ctx === 'string' ? ctx : '');
        return Array.isArray(resOut) ? resOut : (resOut ? [resOut] : []);
      }
      return out;
    }
    return sbxEvalSingle(ctx, s, baseUrl, true, runInlineJs);
  }

  function mulberry32(seed) {
    let a = (seed >>> 0) || 1;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function sanitizeClone(val, depth) {
    if (depth > 10 || val == null) return val ?? '';
    const t = typeof val;
    if (t === 'string' || t === 'number' || t === 'boolean') return val;
    if (t === 'function') return undefined;
    if (typeof Node !== 'undefined' && val instanceof Node) return val.outerHTML || val.textContent || '';
    if (Array.isArray(val)) return val.map((it) => sanitizeClone(it, depth + 1));
    if (t === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (typeof v !== 'function') out[k] = sanitizeClone(v, depth + 1);
      }
      return out;
    }
    return String(val);
  }

  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || msg.__nrLegadoExec !== true) return;
    const { reqId, jsLib, cleanCode, sourceState, ctx, httpReplay, fixedNow, fixedSeed, captchaCode } = msg;
    const origDateNow = Date.now;
    const origMathRandom = Math.random;
    const mutations = {
      kv: {},
      hasVar: false, variable: '',
      hasLoginHeader: false, loginHeader: '',
      hasLoginInfo: false, loginInfo: '',
      removeLoginHeader: false,
    };
    const toasts = [];
    const openUrls = [];
    const state = {
      bookSourceUrl: sourceState.bookSourceUrl || 'default',
      bookSourceName: sourceState.bookSourceName || '',
      variable: sourceState.variable || '',
      loginHeader: sourceState.loginHeader || '',
      loginInfoRaw: sourceState.loginInfoRaw || '{}',
      kv: Object.assign({}, sourceState.kv || {}),
    };
    const sourceShim = {
      bookSourceUrl: state.bookSourceUrl,
      bookSourceName: state.bookSourceName,
      getKey: () => state.bookSourceUrl,
      getVariable: () => state.variable,
      setVariable: (v) => { state.variable = v == null ? '' : String(v); mutations.hasVar = true; mutations.variable = state.variable; },
      put: (k, v) => { const s = v == null ? '' : String(v); state.kv[String(k)] = s; mutations.kv[String(k)] = s; return s; },
      get: (k) => state.kv[String(k)] || '',
      getLoginHeader: () => state.loginHeader,
      putLoginHeader: (v) => { state.loginHeader = v == null ? '' : String(v); mutations.hasLoginHeader = true; mutations.loginHeader = state.loginHeader; },
      getLoginInfo: () => state.loginInfoRaw,
      getLoginInfoMap: () => { try { return JSON.parse(state.loginInfoRaw || '{}'); } catch { return {}; } },
      putLoginInfo: (v) => { state.loginInfoRaw = typeof v === 'string' ? v : JSON.stringify(v || {}); mutations.hasLoginInfo = true; mutations.loginInfo = state.loginInfoRaw; },
      removeLoginHeader: () => { state.loginHeader = ''; mutations.removeLoginHeader = true; },
    };
    const cookieShim = { getCookie: () => '', setCookie: () => {}, removeCookie: () => {} };
    const cacheShim = { get: (k) => sourceShim.get('cache_' + k), put: (k, v) => sourceShim.put('cache_' + k, v) };
    const bookObj = Object.assign({}, ctx.book || {});
    const chapterObj = Object.assign({ index: 0, title: '' }, ctx.chapter || {});
    const baseUrl = ctx.baseUrl || state.bookSourceUrl || '';

    let pendingNeedHttp = null;
    let pendingCaptcha = null;

    const requestHttp = (url, method, body, headers) => {
      const abs = resolveAbs(url, baseUrl);
      if (!abs || !/^https?:\/\//i.test(abs)) return '';
      const m = String(method || 'GET').toUpperCase();
      const bStr = body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
      const hObj = (headers && typeof headers === 'object') ? headers : {};
      const reqKey = m + ' ' + abs + ' ' + bStr + ' ' + JSON.stringify(hObj);
      if (httpReplay && Object.prototype.hasOwnProperty.call(httpReplay, reqKey)) {
        return httpReplay[reqKey];
      }
      if (!pendingNeedHttp) {
        pendingNeedHttp = { reqKey, url: abs, method: m, body: body ?? null, headers: hObj };
      }
      throw { __nrNeedHttp: true, req: pendingNeedHttp };
    };

    let _curContent = ctx.src !== undefined ? ctx.src : '';
    const _javaKv = new Map();
    let _captchaVal = captchaCode || '';

    const runner = new Function(
      '__code', 'source', 'java', 'result', 'src', 'baseUrl', 'book', 'chapter', 'key', 'page', 'cookie', 'cache',
      'return eval(__code);'
    );

    const javaShim = {
      ajax: (url) => {
        const u = Array.isArray(url) ? url[0] : url;
        const p = parseSimpleUrl(String(u || ''), baseUrl);
        if (!p || !p.url) return '';
        return requestHttp(p.url, p.method || 'GET', p.body, p.headers || {});
      },
      connect: (url) => {
        const p = parseSimpleUrl(String(url || ''), baseUrl);
        const bodyStr = (p && p.url) ? requestHttp(p.url, p.method || 'GET', p.body, p.headers || {}) : '';
        return { body: () => bodyStr, raw: () => ({ code: () => (bodyStr ? 200 : 500) }) };
      },
      get: function (urlOrKey, headers) {
        if (arguments.length >= 2 || /^https?:\/\//i.test(String(urlOrKey || ''))) {
          const bodyStr = requestHttp(String(urlOrKey || ''), 'GET', null, headers || {});
          return { body: () => bodyStr, raw: () => ({ code: () => (bodyStr ? 200 : 500) }) };
        }
        return _javaKv.get(String(urlOrKey)) || '';
      },
      post: (url, body, headers) => {
        const bodyStr = requestHttp(String(url || ''), 'POST', body, headers || {});
        return { body: () => bodyStr, raw: () => ({ code: () => (bodyStr ? 200 : 500) }) };
      },
      getVerificationCode: (imgSrc) => {
        if (_captchaVal) { const c = _captchaVal; _captchaVal = ''; return c; }
        if (!pendingNeedHttp && !pendingCaptcha) pendingCaptcha = String(imgSrc || '');
        throw { __legadoCaptcha: true, imgSrc: String(imgSrc || '') };
      },
      startBrowser: (url) => {
        const u = String(url || '').trim();
        if (u) openUrls.push(u);
      },
      refreshExplore: () => {},
      setContent: (c) => { _curContent = c; },
      getString: (rule) => sbxEvalRule(_curContent, rule, baseUrl, runInlineJs),
      getElements: (rule) => sbxEvalList(_curContent, rule, baseUrl, runInlineJs),
      put: (k, v) => { _javaKv.set(String(k), v); return v; },
      toast: (msg) => { if (msg) toasts.push({ msg: String(msg), ms: 2800 }); },
      longToast: (msg) => { if (msg) toasts.push({ msg: String(msg), ms: 4200 }); },
      log: (m) => console.log('[Legado Sandbox JS]', m),
      base64Encode: (s) => { try { return btoa(unescape(encodeURIComponent(String(s || '')))); } catch { return ''; } },
      base64Decode: (s) => { try { return decodeURIComponent(escape(atob(String(s || '')))); } catch { return ''; } },
      encodeURI: (s) => encodeURIComponent(String(s || '')),
      timeFormat: (ts) => new Date(Number(ts) || fixedNow).toLocaleString(),
    };

    function runInlineJs(subCode, resVal, srcVal) {
      const fullSub = (jsLib ? (jsLib + '\n;\n') : '') + subCode;
      return runner(fullSub, sourceShim, javaShim, resVal, srcVal, baseUrl, bookObj, chapterObj, ctx.key ?? '', ctx.page ?? 1, cookieShim, cacheShim);
    }

    const rng = mulberry32(fixedSeed || 1);
    Date.now = () => fixedNow;
    Math.random = () => rng();
    try {
      const fullCode = (jsLib ? (jsLib + '\n;\n') : '') + cleanCode;
      const out = runner(
        fullCode,
        sourceShim,
        javaShim,
        ctx.result !== undefined ? ctx.result : '',
        ctx.src !== undefined ? ctx.src : '',
        baseUrl,
        bookObj,
        chapterObj,
        ctx.key !== undefined ? ctx.key : '',
        ctx.page !== undefined ? ctx.page : 1,
        cookieShim,
        cacheShim
      );
      if (pendingNeedHttp) {
        parent.postMessage({ __nrLegadoResp: true, reqId, status: 'need_http', req: pendingNeedHttp }, '*');
        return;
      }
      if (pendingCaptcha) {
        parent.postMessage({
          __nrLegadoResp: true,
          reqId,
          status: 'captcha',
          imgSrc: pendingCaptcha,
          mutations,
          toasts,
          openUrls,
        }, '*');
        return;
      }
      parent.postMessage({
        __nrLegadoResp: true,
        reqId,
        status: 'ok',
        value: sanitizeClone(out, 0),
        mutations,
        toasts,
        openUrls,
        bookPatch: sanitizeClone(bookObj, 0),
        chapterPatch: sanitizeClone(chapterObj, 0),
      }, '*');
    } catch (err) {
      if (pendingNeedHttp || (err && err.__nrNeedHttp)) {
        parent.postMessage({ __nrLegadoResp: true, reqId, status: 'need_http', req: pendingNeedHttp || err.req }, '*');
        return;
      }
      if (pendingCaptcha || (err && err.__legadoCaptcha)) {
        parent.postMessage({
          __nrLegadoResp: true,
          reqId,
          status: 'captcha',
          imgSrc: pendingCaptcha || err.imgSrc || '',
          mutations,
          toasts,
          openUrls,
        }, '*');
        return;
      }
      parent.postMessage({
        __nrLegadoResp: true,
        reqId,
        status: 'error',
        error: String(err && err.message ? err.message : err),
      }, '*');
    } finally {
      Date.now = origDateNow;
      Math.random = origMathRandom;
    }
  });

  parent.postMessage({ __nrLegadoSandboxReady: true }, '*');
}

let _legadoMsgListenerBound = false;
let _legadoSandboxReadyResolve = null;

function _bindLegadoParentMessageListener() {
  if (_legadoMsgListenerBound) return;
  _legadoMsgListenerBound = true;
  window.addEventListener('message', (ev) => {
    if (!_legadoSandboxFrame || ev.source !== _legadoSandboxFrame.contentWindow) return;
    const data = ev.data;
    if (!data || typeof data !== 'object') return;
    if (data.__nrLegadoSandboxReady && _legadoSandboxReadyResolve) {
      const r = _legadoSandboxReadyResolve;
      _legadoSandboxReadyResolve = null;
      r();
      return;
    }
    if (data.__nrLegadoResp && data.reqId) {
      const entry = _legadoSandboxPending.get(data.reqId);
      if (entry) {
        clearTimeout(entry.timer);
        _legadoSandboxPending.delete(data.reqId);
        entry.resolve(data);
      }
    }
  });
}

function _destroyLegadoSandbox() {
  if (_legadoSandboxFrame) {
    try { _legadoSandboxFrame.remove(); } catch {}
    _legadoSandboxFrame = null;
  }
  _legadoSandboxReadyPromise = null;
  _legadoSandboxReadyResolve = null;
  for (const [, entry] of _legadoSandboxPending) {
    clearTimeout(entry.timer);
    entry.reject(new Error('Legado 沙箱已重置'));
  }
  _legadoSandboxPending.clear();
}

function _ensureLegadoSandbox() {
  _bindLegadoParentMessageListener();
  if (_legadoSandboxFrame && _legadoSandboxFrame.isConnected && _legadoSandboxReadyPromise) {
    return _legadoSandboxReadyPromise;
  }
  _destroyLegadoSandbox();
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'display:none!important;width:0;height:0;border:0;';
  _legadoSandboxReadyPromise = new Promise((resolve) => {
    const fallbackTimer = setTimeout(() => {
      _legadoSandboxReadyResolve = null;
      resolve();
    }, 1500);
    _legadoSandboxReadyResolve = () => {
      clearTimeout(fallbackTimer);
      resolve();
    };
  });
  frame.srcdoc = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><' + 'script>(' +
    _legadoSandboxBootstrap.toString() +
    ')();</scr' + 'ipt></body></html>';
  document.body.appendChild(frame);
  _legadoSandboxFrame = frame;
  return _legadoSandboxReadyPromise;
}

async function _execInLegadoSandbox(payload, timeoutMs = 15000) {
  await _ensureLegadoSandbox();
  const reqId = 'ljs_' + (++_legadoJsSeq);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      _legadoSandboxPending.delete(reqId);
      _destroyLegadoSandbox();
      reject(new Error('书源 @js 脚本执行超时（超过 ' + Math.round(timeoutMs / 1000) + ' 秒）'));
    }, timeoutMs);
    _legadoSandboxPending.set(reqId, { resolve, reject, timer });
    try {
      _legadoSandboxFrame.contentWindow.postMessage({ ...payload, __nrLegadoExec: true, reqId }, '*');
    } catch (err) {
      clearTimeout(timer);
      _legadoSandboxPending.delete(reqId);
      reject(err);
    }
  });
}

function sanitizeForSandboxClone(val, depth = 0) {
  if (depth > 8 || val == null) return val ?? '';
  const t = typeof val;
  if (t === 'string' || t === 'number' || t === 'boolean') return val;
  if (t === 'function') return undefined;
  if (typeof Node !== 'undefined' && val instanceof Node) return val.outerHTML || val.textContent || '';
  if (Array.isArray(val)) return val.map((it) => sanitizeForSandboxClone(it, depth + 1));
  if (t === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (typeof v !== 'function') out[k] = sanitizeForSandboxClone(v, depth + 1);
    }
    return out;
  }
  return String(val);
}

function _commitLegadoSandboxSideEffects(sourceShim, mutations, toasts, openUrls, ctxObj) {
  if (mutations && sourceShim) {
    if (mutations.removeLoginHeader) sourceShim.removeLoginHeader();
    if (mutations.hasVar) sourceShim.setVariable(mutations.variable);
    if (mutations.hasLoginHeader) sourceShim.putLoginHeader(mutations.loginHeader);
    if (mutations.hasLoginInfo) sourceShim.putLoginInfo(mutations.loginInfo);
    if (mutations.kv && typeof mutations.kv === 'object') {
      for (const [k, v] of Object.entries(mutations.kv)) sourceShim.put(k, v);
    }
  }
  if (Array.isArray(toasts)) {
    for (const t of toasts) {
      if (t?.msg) {
        if (ctxObj._onToast) ctxObj._onToast(String(t.msg));
        showToast(String(t.msg), t.ms || 2800);
      }
    }
  }
  if (Array.isArray(openUrls)) {
    for (const u of openUrls) {
      if (!isSafeExternalHttpUrl(u)) continue;
      try { _getStTop().open(u, '_blank', 'noopener,noreferrer'); } catch {
        try { window.open(u, '_blank', 'noopener,noreferrer'); } catch {}
      }
    }
  }
}

async function evalLegadoJs(code, ctxObj = {}) {
  const cleanCode = String(code || '').replace(/^@js:/i, '').replace(/^<js>/i, '').replace(/<\/js>\s*$/i, '').trim();
  if (!cleanCode) return ctxObj.result ?? '';
  const sourceShim = ctxObj.sourceShim || createLegadoSourceShim(ctxObj.rawSource);
  const srcKey = String(ctxObj.rawSource?.bookSourceUrl || 'default');
  const kvMap = _legadoSourceMemKV.get(srcKey);
  const ls = _getLegadoLS();
  let loginInfoRaw = '{}';
  try { loginInfoRaw = (ls && ls.getItem('nr_legado_linfo_' + srcKey)) || '{}'; } catch {}
  const sourceState = {
    bookSourceUrl: srcKey,
    bookSourceName: String(ctxObj.rawSource?.bookSourceName || ''),
    variable: sourceShim.getVariable(),
    loginHeader: sourceShim.getLoginHeader(),
    loginInfoRaw,
    kv: kvMap ? Object.fromEntries(kvMap.entries()) : {},
  };
  const baseJsLib = String(ctxObj.rawSource?.jsLib || '').trim();
  const extraJsLib = String(ctxObj._extraJsLib || '').trim();
  const jsLib = [baseJsLib, extraJsLib].filter(Boolean).join('\n;\n');
  const replayInit = ctxObj._replayState || null;
  const httpReplay = replayInit?.httpReplay ? { ...replayInit.httpReplay } : {};
  const fixedNow = replayInit?.fixedNow || Date.now();
  const fixedSeed = replayInit?.fixedSeed || ((Math.random() * 0xFFFFFFFF) >>> 0) || 1;
  const safeCtx = {
    result: sanitizeForSandboxClone(ctxObj.result !== undefined ? ctxObj.result : ''),
    src: sanitizeForSandboxClone(ctxObj.src !== undefined ? ctxObj.src : ''),
    baseUrl: String(ctxObj.baseUrl || ctxObj.rawSource?.bookSourceUrl || ''),
    book: sanitizeForSandboxClone(ctxObj.book || {}),
    chapter: sanitizeForSandboxClone(ctxObj.chapter || { index: 0, title: '' }),
    key: String(ctxObj.key !== undefined ? ctxObj.key : ''),
    page: Number(ctxObj.page !== undefined ? ctxObj.page : 1) || 1,
  };

  const MAX_HTTP_HOPS = 12;
  for (let hop = 0; hop <= MAX_HTTP_HOPS; hop++) {
    let resp;
    try {
      resp = await _execInLegadoSandbox({
        jsLib,
        cleanCode,
        sourceState,
        ctx: safeCtx,
        httpReplay,
        fixedNow,
        fixedSeed,
        captchaCode: ctxObj._captchaCode || '',
      });
    } catch (err) {
      console.warn('[Legado @js sandbox failure]', err, cleanCode.slice(0, 160));
      if (ctxObj._throwOnError) throw err;
      return ctxObj.result !== undefined ? ctxObj.result : '';
    }

    if (resp.status === 'need_http' && resp.req) {
      if (hop === MAX_HTTP_HOPS) {
        console.warn('[Legado @js exceeded max HTTP hops]', cleanCode.slice(0, 120));
        return ctxObj.result !== undefined ? ctxObj.result : '';
      }
      const r = resp.req;
      const bodyText = await legadoAsyncProxyRequest(r.url, r.method || 'GET', r.body, r.headers || {});
      httpReplay[r.reqKey] = bodyText;
      continue;
    }

    if (resp.status === 'captcha') {
      _commitLegadoSandboxSideEffects(sourceShim, resp.mutations, resp.toasts, resp.openUrls, ctxObj);
      throw {
        __legadoCaptcha: true,
        imgSrc: resp.imgSrc || '',
        replayState: { httpReplay, fixedNow, fixedSeed },
      };
    }

    if (resp.status === 'ok') {
      _commitLegadoSandboxSideEffects(sourceShim, resp.mutations, resp.toasts, resp.openUrls, ctxObj);
      if (ctxObj.book && typeof ctxObj.book === 'object' && resp.bookPatch && typeof resp.bookPatch === 'object') {
        Object.assign(ctxObj.book, resp.bookPatch);
      }
      if (ctxObj.chapter && typeof ctxObj.chapter === 'object' && resp.chapterPatch && typeof resp.chapterPatch === 'object') {
        Object.assign(ctxObj.chapter, resp.chapterPatch);
      }
      return resp.value;
    }

    console.warn('[Legado @js error]', resp.error, cleanCode.slice(0, 160));
    if (ctxObj._throwOnError) throw new Error(resp.error || '脚本执行异常');
    return ctxObj.result !== undefined ? ctxObj.result : '';
  }
  return ctxObj.result !== undefined ? ctxObj.result : '';
}

async function parseLegadoUrl(rawTemplate, baseUrl, vars = {}, rawSource = null) {
  let tpl = String(rawTemplate || '').trim();
  if (!tpl) return null;
  let opts = {};
  const commaIdx = tpl.indexOf(',{');
  if (commaIdx !== -1 && tpl.endsWith('}')) {
    const optStr = tpl.slice(commaIdx + 1).trim();
    tpl = tpl.slice(0, commaIdx).trim();
    try {
      opts = JSON.parse(optStr);
    } catch {
      try { opts = Function('"use strict";return (' + optStr + ')')(); } catch {}
    }
  }
  const key = String(vars.key ?? '');
  const page = String(vars.page ?? 1);
  const encKey = encodeURIComponent(key);
  if (/^@js:|^<js>/i.test(tpl)) {
    const evaluated = await evalLegadoJs(tpl, { rawSource, baseUrl, key, page: Number(page) || 1 });
    tpl = String(evaluated || '').trim();
  }
  const sub = async (s, encodeKey = true) => {
    const input = String(s || '');
    const re = /\{\{([\s\S]*?)\}\}/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(input)) !== null) {
      out += input.slice(last, m.index);
      last = m.index + m[0].length;
      const expr = m[1].trim();
      if (/^key$/i.test(expr)) out += (encodeKey ? encKey : key);
      else if (/^page$/i.test(expr)) out += page;
      else if (rawSource) {
        const val = await evalLegadoJs(expr, { rawSource, baseUrl, key, page: Number(page) || 1 });
        out += (val == null ? '' : String(val));
      }
    }
    out += input.slice(last);
    return out
      .replace(/searchKey/g, encodeKey ? encKey : key)
      .replace(/searchPage/g, page);
  };

  const finalUrl = resolveAbsUrl(await sub(tpl, true), baseUrl);
  const method = String(opts.method || 'GET').toUpperCase();
  const charset = String(opts.charset || '').trim().toLowerCase();
  let headers = {};
  if (opts.headers && typeof opts.headers === 'object') headers = { ...opts.headers };
  let body = opts.body != null ? await sub(String(opts.body), false) : undefined;
  return { url: finalUrl, method, headers, body, charset };
}

function decodeHtmlBuffer(buf, contentType = '', hintCharset = '') {
  const tryDec = (enc) => {
    try { return new TextDecoder(enc, { fatal: false }).decode(buf); } catch { return ''; }
  };
  let cs = String(hintCharset || '').toLowerCase();
  if (!cs) {
    const mCt = String(contentType || '').match(/charset=([^;\s]+)/i);
    if (mCt) cs = mCt[1].replace(/['"]/g, '').toLowerCase();
  }
  if (cs.includes('gb')) return tryDec('gb18030') || tryDec('utf-8');
  const utf8 = tryDec('utf-8');
  if (!cs) {
    const head = utf8.slice(0, 2048);
    const mMeta = head.match(/<meta[^>]+charset=["']?\s*([a-zA-Z0-9_-]+)/i);
    if (mMeta && /gb/i.test(mMeta[1])) {
      return tryDec('gb18030') || utf8;
    }
    const replCount = (utf8.slice(0, 4000).match(/\uFFFD/g) || []).length;
    if (replCount >= 3) return tryDec('gb18030') || utf8;
  }
  return utf8;
}

async function legadoFetch(rawUrl, source, vars = {}, signal = null) {
  const baseUrl = source?.bookSourceUrl || '';
  const parsed = typeof rawUrl === 'string'
    ? await parseLegadoUrl(rawUrl, baseUrl, vars, source)
    : rawUrl;
  if (!parsed?.url) throw new Error('无效的请求地址');
  if (!isSafeExternalHttpUrl(parsed.url)) {
    throw new Error('请求地址无效或受安全策略拦截（仅允许访问外部 http/https 站点）');
  }

  const headers = {};
  if (source?.header) {
    try {
      const sh = typeof source.header === 'string' ? JSON.parse(source.header) : source.header;
      if (sh && typeof sh === 'object') Object.assign(headers, sh);
    } catch {}
  }
  if (source) {
    try {
      const lhStr = createLegadoSourceShim(source).getLoginHeader();
      if (lhStr) {
        const lh = JSON.parse(lhStr);
        if (lh && typeof lh === 'object') Object.assign(headers, lh);
      }
    } catch {}
  }
  Object.assign(headers, parsed.headers || {});
  delete headers['User-Agent'];
  delete headers['user-agent'];

  const fetchOpts = { method: parsed.method || 'GET', headers, signal: signal || undefined };
  if (parsed.method === 'POST' && parsed.body !== undefined) {
    const rawBody = String(parsed.body);
    const trimmed = rawBody.trim();
    const hasExplicitCt = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      if (!hasExplicitCt) headers['Content-Type'] = 'application/json;charset=UTF-8';
      fetchOpts.body = trimmed;
    } else {
      if (!hasExplicitCt) headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      fetchOpts.body = rawBody;
    }
  }

  const proxyUrl = '/proxy/' + encodeURIComponent(parsed.url);
  const res = await getStFetch()(proxyUrl, fetchOpts);
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    if (/CORS proxy is disabled/i.test(errTxt)) {
      throw new Error('酒馆未开启跨域代理（请确认 config.yaml 中 enableCorsProxy: true 并已重启酒馆）');
    }
    let friendly = '';
    try {
      const ej = JSON.parse(errTxt);
      if (ej && typeof ej === 'object') {
        const msg = ej.error || ej.message || ej.msg || '';
        const code = ej.code || '';
        if (msg) friendly = msg + (code === 'GUEST_LOGIN_REQUIRED' ? '（该书源网站要求登录账号才能看后续章节）' : '');
      }
    } catch {}
    throw new Error('HTTP ' + res.status + (friendly ? ('：' + friendly) : (errTxt ? (': ' + errTxt.slice(0, 120)) : '')));
  }
  const buf = await res.arrayBuffer();
  const ct = res.headers?.get?.('content-type') || '';
  const text = decodeHtmlBuffer(buf, ct, parsed.charset);
  return { text, url: parsed.url, contentType: ct };
}

/* ---- Legado Rule Evaluator (CSS / Shorthand / JSONPath / Regex / || / &&) ---- */
function evalJsonPath(obj, expr) {
  if (obj == null) return [];
  let p = String(expr || '').trim();
  if (p.startsWith('@json:')) p = p.slice(6).trim();
  if (p === '$' || p === '$.') return [obj];
  if (p.startsWith('$.')) p = p.slice(2);
  else if (p.startsWith('$')) p = p.slice(1);

  const tokens = [];
  let i = 0;
  while (i < p.length) {
    if (p[i] === '.' && p[i + 1] === '.') {
      i += 2;
      let k = '';
      while (i < p.length && p[i] !== '.' && p[i] !== '[') k += p[i++];
      if (k) tokens.push({ type: 'deep', key: k });
    } else if (p[i] === '.') {
      i++;
    } else if (p[i] === '[') {
      const close = p.indexOf(']', i);
      if (close === -1) break;
      const inside = p.slice(i + 1, close).trim().replace(/^['"]|['"]$/g, '');
      tokens.push({ type: 'bracket', key: inside });
      i = close + 1;
    } else {
      let k = '';
      while (i < p.length && p[i] !== '.' && p[i] !== '[') k += p[i++];
      if (k) tokens.push({ type: 'prop', key: k });
    }
  }

  let cur = [obj];
  const collectDeep = (node, key, out) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const it of node) collectDeep(it, key, out);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(node, key) && node[key] != null) out.push(node[key]);
    for (const v of Object.values(node)) collectDeep(v, key, out);
  };

  for (const tk of tokens) {
    const next = [];
    for (const item of cur) {
      if (item == null) continue;
      if (tk.type === 'deep') {
        collectDeep(item, tk.key, next);
      } else if (tk.type === 'bracket') {
        if (tk.key === '*') {
          if (Array.isArray(item)) next.push(...item);
          else if (typeof item === 'object') next.push(...Object.values(item));
        } else if (/^-?\d+$/.test(tk.key) && Array.isArray(item)) {
          const idx = Number(tk.key);
          const v = idx < 0 ? item[item.length + idx] : item[idx];
          if (v !== undefined) next.push(v);
        } else if (typeof item === 'object' && item[tk.key] !== undefined) {
          next.push(item[tk.key]);
        }
      } else {
        if (Array.isArray(item)) {
          for (const sub of item) {
            if (sub && typeof sub === 'object' && sub[tk.key] !== undefined) next.push(sub[tk.key]);
          }
        } else if (typeof item === 'object' && item[tk.key] !== undefined) {
          next.push(item[tk.key]);
        }
      }
    }
    cur = next;
    if (!cur.length) break;
  }
  return cur;
}

function applyLegadoRegex(val, regexParts) {
  let out = String(val ?? '');
  if (!regexParts || !regexParts.length) return out;
  const pattern = regexParts[0] || '';
  const repl = regexParts.length >= 2 ? regexParts[1] : '';
  if (!pattern) return out;
  try {
    const re = new RegExp(pattern, 'g');
    out = out.replace(re, repl);
  } catch {}
  return out;
}

function selectDomNodes(roots, seg) {
  let s = String(seg || '').trim();
  if (!s) return roots;
  if (s.startsWith('@css:')) s = s.slice(5).trim();

  let indexSpec = null;
  let css = s;
  const shortMatch = s.match(/^(class|id|tag|children)(?:\.([^!@]+))?$/i);
  if (shortMatch) {
    const kind = shortMatch[1].toLowerCase();
    let rest = shortMatch[2] || '';
    const idxMatch = rest.match(/\.(-?\d+(?::(?:-?\d+)?)?)$/);
    if (idxMatch) {
      indexSpec = idxMatch[1];
      rest = rest.slice(0, -idxMatch[0].length);
    }
    if (kind === 'children') css = ':scope > *';
    else if (kind === 'class') css = '.' + rest.trim().split(/\s+/).filter(Boolean).join('.');
    else if (kind === 'id') css = '#' + rest.trim();
    else if (kind === 'tag') css = rest.trim();
  } else {
    const exclMatch = s.match(/^(.+)!(-?\d+(?:,-?\d+)*)$/);
    if (exclMatch) {
      css = exclMatch[1].trim();
      indexSpec = '!' + exclMatch[2];
    } else {
      const eqMatch = s.match(/^(.+):eq\((-?\d+)\)$/i);
      if (eqMatch) {
        css = eqMatch[1].trim();
        indexSpec = eqMatch[2];
      }
    }
  }

  const out = [];
  for (const r of roots) {
    if (!r || typeof r.querySelectorAll !== 'function') continue;
    let found = [];
    try {
      found = Array.from(r.querySelectorAll(css));
      if (!found.length && r.nodeType === 1 && typeof r.matches === 'function' && r.matches(css)) {
        found = [r];
      }
    } catch {}
    if (indexSpec) {
      if (indexSpec.startsWith('!')) {
        const exclude = new Set(indexSpec.slice(1).split(',').map((x) => {
          const n = Number(x);
          return n < 0 ? found.length + n : n;
        }));
        found = found.filter((_, idx) => !exclude.has(idx));
      } else if (indexSpec.includes(':')) {
        const [a, b] = indexSpec.split(':');
        const start = a === '' ? 0 : Number(a);
        const end = b === '' ? found.length : Number(b);
        found = found.slice(start, end);
      } else {
        const n = Number(indexSpec);
        const target = n < 0 ? found[found.length + n] : found[n];
        found = target ? [target] : [];
      }
    }
    out.push(...found);
  }
  return out;
}

function extractAttrFromNodes(nodes, attrName) {
  const attr = String(attrName || 'text').trim().toLowerCase();
  const vals = [];
  for (const n of nodes) {
    if (!n) continue;
    if (attr === 'text') {
      const t = (n.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) vals.push(t);
    } else if (attr === 'textnodes' || attr === 'owntext') {
      const parts = [];
      for (const c of n.childNodes || []) {
        if (c.nodeType === 3) {
          const t = (c.nodeValue || '').trim();
          if (t) parts.push(t);
        }
      }
      if (parts.length) vals.push(parts.join('\n'));
    } else if (attr === 'html' || attr === 'all') {
      const h = n.innerHTML || '';
      if (h.trim()) vals.push(h);
    } else {
      const v = n.getAttribute ? (n.getAttribute(attrName) || n.getAttribute(attr) || '') : '';
      if (v) vals.push(v.trim());
    }
  }
  return vals;
}

function parseHtmlToDoc(htmlStr) {
  return new DOMParser().parseFromString(String(htmlStr || ''), 'text/html');
}

function tryParseJsonContext(raw) {
  if (raw && typeof raw === 'object' && !(raw instanceof Node)) return raw;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try { return JSON.parse(t); } catch {}
    }
  }
  return null;
}

async function legadoEvalSingleRule(ctx, ruleStr, baseUrl = '', wantList = false, env = null) {
  let raw = String(ruleStr || '').trim();
  if (!raw) return wantList ? [] : '';
  const leadingJsMatch = raw.match(/^<js>([\s\S]*?)<\/js>([\s\S]*)$/i);
  if (leadingJsMatch) {
    const leadCode = leadingJsMatch[1].trim();
    const restRule = leadingJsMatch[2].trim();
    const srcVal = typeof ctx === 'string' ? ctx : (ctx && typeof ctx === 'object' && !(ctx instanceof Node) ? JSON.stringify(ctx) : (ctx?.outerHTML || ctx?.innerHTML || ''));
    const out = await evalLegadoJs(leadCode, { ...(env || {}), src: srcVal, result: srcVal, baseUrl });
    if (restRule) {
      return await (wantList
        ? legadoEvalList(out, restRule, baseUrl, env)
        : legadoEvalRule(out, restRule, baseUrl, env));
    }
    if (wantList) return Array.isArray(out) ? out : (out ? [out] : []);
    return out == null ? '' : (typeof out === 'object' ? JSON.stringify(out) : String(out));
  }
  let jsBlock = '';
  let tailRule = '';
  const jsMatch = raw.match(/(?:@js:|<js>)([\s\S]*)$/i);
  if (jsMatch) {
    if (/^<js>/i.test(jsMatch[0])) {
      const closeIdx = jsMatch[1].search(/<\/js>/i);
      if (closeIdx >= 0) {
        jsBlock = jsMatch[1].slice(0, closeIdx).trim();
        tailRule = jsMatch[1].slice(closeIdx + 5).trim();
      } else {
        jsBlock = jsMatch[1].trim();
      }
    } else {
      jsBlock = jsMatch[1].replace(/<\/js>\s*$/i, '').trim();
    }
    raw = raw.slice(0, jsMatch.index).trim();
  }
  if (!raw && jsBlock) {
    const srcVal = typeof ctx === 'string' ? ctx : (ctx && typeof ctx === 'object' && !(ctx instanceof Node) ? JSON.stringify(ctx) : (ctx?.outerHTML || ctx?.innerHTML || ''));
    const out = await evalLegadoJs(jsBlock, { ...(env || {}), src: srcVal, result: srcVal, baseUrl });
    if (tailRule) {
      return await (wantList
        ? legadoEvalList(out, tailRule, baseUrl, env)
        : legadoEvalRule(out, tailRule, baseUrl, env));
    }
    if (wantList) return Array.isArray(out) ? out : (out ? [out] : []);
    return out == null ? '' : (typeof out === 'object' ? JSON.stringify(out) : String(out));
  }

  const hashParts = raw.split('##');
  const mainRule = hashParts[0].trim();
  const regexParts = hashParts.length > 1 ? hashParts.slice(1) : [];

  if (!wantList && mainRule.includes('{{') && mainRule.includes('}}')) {
    const re = /\{\{([\s\S]*?)\}\}/g;
    let rendered = '';
    let last = 0;
    let m;
    while ((m = re.exec(mainRule)) !== null) {
      rendered += mainRule.slice(last, m.index);
      last = m.index + m[0].length;
      rendered += String((await legadoEvalRule(ctx, m[1].trim(), baseUrl, env)) || '');
    }
    rendered += mainRule.slice(last);
    return applyLegadoRegex(rendered, regexParts).trim();
  }

  const jsonObj = tryParseJsonContext(ctx);
  if (jsonObj !== null && (mainRule.startsWith('$') || mainRule.startsWith('@json:') || (!mainRule.includes('@') && !mainRule.includes(' ') && !mainRule.startsWith('.')))) {
    const expr = mainRule.startsWith('$') || mainRule.startsWith('@json:') ? mainRule : ('$.' + mainRule);
    const hits = evalJsonPath(jsonObj, expr);
    if (wantList) {
      if (hits.length === 1 && Array.isArray(hits[0])) return hits[0];
      return hits;
    }
    let str = hits.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x ?? ''))).join('\n').trim();
    str = applyLegadoRegex(str, regexParts).trim();
    if (jsBlock) {
      const out = await evalLegadoJs(jsBlock, { ...(env || {}), result: str, src: JSON.stringify(jsonObj), baseUrl });
      return out == null ? '' : String(out);
    }
    return str;
  }

  let rootNode = ctx;
  if (typeof ctx === 'string') rootNode = parseHtmlToDoc(ctx);
  if (!rootNode || typeof rootNode.querySelectorAll !== 'function') return wantList ? [] : '';

  const segs = mainRule.startsWith('@css:')
    ? [mainRule]
    : mainRule.split('@').map((s) => s.trim()).filter(Boolean);

  const ATTR_SET = new Set(['text', 'textnodes', 'owntext', 'html', 'all', 'href', 'src', 'data-src', 'data-original', 'title', 'alt', 'content', 'value']);
  let attr = null;
  let selectorSegs = segs;
  if (!wantList && segs.length > 0 && ATTR_SET.has(segs[segs.length - 1].toLowerCase())) {
    attr = segs[segs.length - 1];
    selectorSegs = segs.slice(0, -1);
  }

  let nodes = [rootNode];
  for (const seg of selectorSegs) {
    nodes = selectDomNodes(nodes, seg);
    if (!nodes.length) break;
  }

  if (wantList) return nodes;
  if (!nodes.length) return '';

  const vals = extractAttrFromNodes(nodes, attr || 'text');
  let joined = vals.join('\n').trim();
  joined = applyLegadoRegex(joined, regexParts).trim();
  if (baseUrl && (attr === 'href' || attr === 'src' || attr === 'data-src' || attr === 'data-original')) {
    joined = resolveAbsUrl(joined, baseUrl);
  }
  if (jsBlock) {
    const out = await evalLegadoJs(jsBlock, { ...(env || {}), result: joined, src: typeof ctx === 'string' ? ctx : (rootNode?.innerHTML || ''), baseUrl });
    if (tailRule) {
      return await (wantList
        ? legadoEvalList(out, tailRule, baseUrl, env)
        : legadoEvalRule(out, tailRule, baseUrl, env));
    }
    return out == null ? '' : String(out);
  }
  return joined;
}

async function legadoEvalRule(ctx, ruleStr, baseUrl = '', env = null) {
  const s = String(ruleStr || '').trim();
  if (!s) return '';
  // Do not split || or && inside @js: / <js> blocks!
  const jsIdx = s.search(/@js:|<js>/i);
  if (jsIdx === 0) return await legadoEvalSingleRule(ctx, s, baseUrl, false, env);
  const prefix = jsIdx > 0 ? s.slice(0, jsIdx) : s;
  const suffix = jsIdx > 0 ? s.slice(jsIdx) : '';
  if (prefix.includes('||')) {
    let picked = '';
    for (const part of prefix.split('||')) {
      const v = await legadoEvalRule(ctx, part.trim(), baseUrl, env);
      if (v) { picked = v; break; }
    }
    if (suffix) {
      const srcVal = typeof ctx === 'string' ? ctx : (ctx && typeof ctx === 'object' && !(ctx instanceof Node) ? JSON.stringify(ctx) : '');
      const out = await evalLegadoJs(suffix, { ...(env || {}), result: picked, src: srcVal, baseUrl });
      return out == null ? '' : String(out);
    }
    return picked;
  }
  if (prefix.includes('&&')) {
    const parts = [];
    for (const p of prefix.split('&&')) {
      const v = await legadoEvalRule(ctx, p.trim(), baseUrl, env);
      if (v) parts.push(v);
    }
    const joined = parts.join('\n');
    if (suffix) {
      const srcVal = typeof ctx === 'string' ? ctx : (ctx && typeof ctx === 'object' && !(ctx instanceof Node) ? JSON.stringify(ctx) : '');
      const out = await evalLegadoJs(suffix, { ...(env || {}), result: joined, src: srcVal, baseUrl });
      return out == null ? '' : String(out);
    }
    return joined;
  }
  return await legadoEvalSingleRule(ctx, s, baseUrl, false, env);
}

async function legadoEvalList(ctx, ruleStr, baseUrl = '', env = null) {
  const s = String(ruleStr || '').trim();
  if (!s) return [];
  const jsIdx = s.search(/@js:|<js>/i);
  if (jsIdx === 0) return await legadoEvalSingleRule(ctx, s, baseUrl, true, env);
  const prefix = jsIdx > 0 ? s.slice(0, jsIdx).trim() : s;
  const suffix = jsIdx > 0 ? s.slice(jsIdx) : '';
  if (prefix.includes('||')) {
    let picked = [];
    for (const part of prefix.split('||')) {
      const arr = await legadoEvalList(ctx, part.trim(), baseUrl, env);
      if (arr.length) { picked = arr; break; }
    }
    if (suffix) {
      const srcVal = typeof ctx === 'string' ? ctx : (ctx && typeof ctx === 'object' && !(ctx instanceof Node) ? JSON.stringify(ctx) : '');
      const out = await evalLegadoJs(suffix, { ...(env || {}), result: picked, src: srcVal, baseUrl });
      return Array.isArray(out) ? out : (out ? [out] : []);
    }
    return picked;
  }
  if (prefix.includes('&&')) {
    const out = [];
    for (const part of prefix.split('&&')) {
      out.push(...(await legadoEvalList(ctx, part.trim(), baseUrl, env)));
    }
    if (suffix) {
      const srcVal = typeof ctx === 'string' ? ctx : (ctx && typeof ctx === 'object' && !(ctx instanceof Node) ? JSON.stringify(ctx) : '');
      const resOut = await evalLegadoJs(suffix, { ...(env || {}), result: out, src: srcVal, baseUrl });
      return Array.isArray(resOut) ? resOut : (resOut ? [resOut] : []);
    }
    return out;
  }
  return await legadoEvalSingleRule(ctx, s, baseUrl, true, env);
}

function cleanChapterHtmlToParagraphs(rawContent) {
  let s = String(rawContent || '');
  if (!s.trim()) return [];
  if (/<[a-z][\s\S]*>/i.test(s)) {
    const doc = parseHtmlToDoc('<div>' + s + '</div>');
    doc.querySelectorAll('script, style, ins, iframe, noscript').forEach((el) => el.remove());
    s = doc.body.innerHTML
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
      .replace(/<(p|div)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, '');
    const ta = document.createElement('textarea');
    ta.innerHTML = s;
    s = ta.value;
  }
  return s
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((line) => line.replace(/^[\s\u3000]+|[\s\u3000]+$/g, ''))
    .filter((line) => line.length > 0);
}

/* ---- High-Level Legado Operations: Search, BookInfo+TOC, ChapterContent ---- */
async function searchSingleBookSource(source, keyword, signal = null) {
  if (!source?.searchUrl) return [];
  const t0 = Date.now();
  const res = await legadoFetch(source.searchUrl, source, { key: keyword, page: 1 }, signal);
  const rs = source.ruleSearch || {};
  const listRule = rs.bookList || '';
  const env = { rawSource: source };
  const items = listRule ? await legadoEvalList(res.text, listRule, res.url, env) : [];
  const results = [];
  for (const item of items.slice(0, 30)) {
    const name = await legadoEvalRule(item, rs.name, res.url, env);
    const bookUrl = resolveAbsUrl(await legadoEvalRule(item, rs.bookUrl, res.url, env), res.url);
    if (!name || !bookUrl) continue;
    results.push({
      sourceUrl: source.bookSourceUrl,
      sourceName: source.bookSourceName,
      name: name.trim(),
      author: (await legadoEvalRule(item, rs.author, res.url, env)).replace(/^作者[：:]\s*/i, '').trim(),
      kind: (await legadoEvalRule(item, rs.kind, res.url, env)).trim(),
      wordCount: (await legadoEvalRule(item, rs.wordCount, res.url, env)).trim(),
      lastChapter: (await legadoEvalRule(item, rs.lastChapter, res.url, env)).trim(),
      intro: (await legadoEvalRule(item, rs.intro, res.url, env)).trim(),
      coverUrl: resolveAbsUrl(await legadoEvalRule(item, rs.coverUrl, res.url, env), res.url),
      bookUrl,
    });
  }
  source.lastCheckedAt = new Date().toISOString();
  source.lastLatencyMs = Date.now() - t0;
  source.lastStatus = results.length ? ('ok:' + results.length) : 'empty';
  return results;
}

async function fetchLegadoBookDetailAndToc(source, item, signal = null) {
  const bookRes = await legadoFetch(item.bookUrl, source, {}, signal);
  const bi = source.ruleBookInfo || {};
  const bookObj = { bookUrl: bookRes.url, tocUrl: '', name: item.name || '' };
  const env = { rawSource: source, book: bookObj };
  let infoSrc = bookRes.text;
  if (bi.init) {
    const inited = await legadoEvalRule(infoSrc, bi.init, bookRes.url, env);
    if (inited) infoSrc = inited;
  }
  const name = (await legadoEvalRule(infoSrc, bi.name, bookRes.url, env)) || item.name;
  const author = ((await legadoEvalRule(infoSrc, bi.author, bookRes.url, env)) || item.author || '').replace(/^作者[：:]\s*/i, '').trim();
  const intro = (await legadoEvalRule(infoSrc, bi.intro, bookRes.url, env)) || item.intro || '';
  const coverUrl = resolveAbsUrl((await legadoEvalRule(infoSrc, bi.coverUrl, bookRes.url, env)) || item.coverUrl || '', bookRes.url);
  const tocUrlRaw = (await legadoEvalRule(infoSrc, bi.tocUrl, bookRes.url, env)) || bookObj.tocUrl;
  const tocUrl = tocUrlRaw ? resolveAbsUrl(tocUrlRaw, bookRes.url) : bookRes.url;

  const rt = source.ruleToc || {};
  const chapters = [];
  const seenUrls = new Set();
  const visitedTocUrls = new Set();
  const tocQueue = [tocUrl];
  let firstTocRes = tocUrl === bookRes.url ? bookRes : null;
  let lastTocUrl = tocUrl;
  for (let tocPage = 0; tocPage < 30 && tocQueue.length; tocPage++) {
    const curTocUrl = tocQueue.shift();
    if (!curTocUrl || visitedTocUrls.has(curTocUrl)) continue;
    visitedTocUrls.add(curTocUrl);
    const tocRes = firstTocRes || await legadoFetch(curTocUrl, source, {}, signal);
    firstTocRes = null;
    lastTocUrl = tocRes.url;
    const chNodes = await legadoEvalList(tocRes.text, rt.chapterList, tocRes.url, env);
    for (const node of chNodes) {
      const chTitle = (await legadoEvalRule(node, rt.chapterName, tocRes.url, env)).trim();
      const chUrl = resolveAbsUrl(await legadoEvalRule(node, rt.chapterUrl, tocRes.url, env), tocRes.url);
      if (!chTitle || !chUrl || seenUrls.has(chUrl)) continue;
      seenUrls.add(chUrl);
      chapters.push({ index: chapters.length, title: chTitle, sourceUrl: chUrl });
    }
    if (rt.nextTocUrl) {
      const nextRaw = (await legadoEvalRule(tocRes.text, rt.nextTocUrl, tocRes.url, env)).trim();
      let nextCandidates = [];
      if (nextRaw.startsWith('[')) {
        try {
          const parsed = JSON.parse(nextRaw);
          if (Array.isArray(parsed)) nextCandidates = parsed.map((u) => String(u || '').trim()).filter(Boolean);
        } catch {}
      }
      if (!nextCandidates.length && nextRaw) {
        nextCandidates = nextRaw.split(/\r?\n/).map((u) => u.trim()).filter(Boolean);
      }
      for (const cand of nextCandidates) {
        const resolved = resolveAbsUrl(cand, tocRes.url);
        if (resolved && !visitedTocUrls.has(resolved) && !tocQueue.includes(resolved)) {
          tocQueue.push(resolved);
        }
      }
    }
  }
  return { name, author, intro, coverUrl, bookUrl: bookObj.bookUrl || bookRes.url, tocUrl: lastTocUrl, chapters };
}

async function fetchLegadoChapterParagraphs(source, chapterUrl, signal = null, chCtx = null) {
  const rc = source.ruleContent || {};
  const env = {
    rawSource: source,
    book: { durChapterIndex: chCtx?.durChapterIndex ?? chCtx?.index ?? 0, bookUrl: chCtx?.bookUrl || '' },
    chapter: { index: chCtx?.index ?? 0, title: chCtx?.title || '' },
  };
  let curUrl = chapterUrl;
  const allParas = [];
  const visited = new Set();
  for (let page = 0; page < 8 && curUrl && !visited.has(curUrl); page++) {
    visited.add(curUrl);
    const res = await legadoFetch(curUrl, source, {}, signal);
    let raw = await legadoEvalRule(res.text, rc.content, res.url, env);
    if (rc.replaceRegex) {
      for (const seg of String(rc.replaceRegex).split('\n')) {
        if (seg.includes('##')) raw = applyLegadoRegex(raw, seg.split('##').slice(1));
      }
    }
    const paras = cleanChapterHtmlToParagraphs(raw);
    allParas.push(...paras);
    if (rc.nextContentUrl) {
      const nextRaw = await legadoEvalRule(res.text, rc.nextContentUrl, res.url, env);
      const nextUrl = nextRaw ? resolveAbsUrl(nextRaw, res.url) : '';
      if (nextUrl && nextUrl !== curUrl && nextUrl.includes(new URL(chapterUrl).hostname)) {
        curUrl = nextUrl;
      } else {
        curUrl = '';
      }
    } else {
      curUrl = '';
    }
  }
  return allParas;
}

async function fetchAndCacheSourceChapter(bookId, idx, opts = {}) {
  const inflightKey = bookId + ':' + idx;
  if (_chapterFetchInflight.has(inflightKey)) return _chapterFetchInflight.get(inflightKey);
  const job = (async () => {
    const meta = opts.meta || await getBookMeta(bookId);
    const list = opts.list || await _loadBookContent(bookId);
    const item = list[idx];
    if (!item?.sourceUrl) return;
    const source = opts.source || (await loadBookSources()).find((s) => s.bookSourceUrl === meta.sourceUrl) || meta.sourceSnapshot;
    if (!source) throw new Error('未找到对应的书源（可能已被删除）');
    const paras = await fetchLegadoChapterParagraphs(source, item.sourceUrl, null, { index: idx, title: item.title, durChapterIndex: meta.currentChapter || idx, bookUrl: meta.bookUrl });
    if (!paras.length) throw new Error('书源正文规则未解析到内容');
    const charCount = paras.reduce((s, p) => s + p.length, 0);
    item.paragraphs = paras;
    item.charCount = charCount;
    _contentCache.set(bookId, list);
    const metaCh = (meta.chapters || []).find((c) => c.index === idx);
    if (metaCh) metaCh.charCount = charCount;
    if (!opts.skipFlush) {
      await _uploadJsonFile('nr_' + bookId + '_content.json', list);
      meta.totalChars = (meta.chapters || []).reduce((s, c) => s + (c.charCount || 0), 0);
      await saveBookMeta(meta);
      if (state.currentBook?.id === bookId) state.currentBook = meta;
    }
  })();
  _chapterFetchInflight.set(inflightKey, job);
  try { return await job; } finally { _chapterFetchInflight.delete(inflightKey); }
}

async function createSourceBook(source, detail) {
  const id = 'book_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  const now = new Date().toISOString();
  const chapters = (detail.chapters || []).map((c, idx) => ({
    index: idx,
    title: c.title,
    sourceUrl: c.sourceUrl,
    paragraphs: [],
    charCount: 0,
  }));
  const meta = {
    id,
    title: detail.name || '未命名在线小说',
    author: detail.author || '',
    intro: detail.intro || '',
    coverImageId: detail.coverUrl || '',
    sourceType: 'legado',
    sourceName: source.bookSourceName,
    sourceUrl: source.bookSourceUrl,
    bookUrl: detail.bookUrl,
    tocUrl: detail.tocUrl,
    sourceSnapshot: source,
    chapterCount: chapters.length,
    totalChars: 0,
    currentChapter: 0,
    characters: [],
    outfits: [],
    chapters: chapters.map((c) => ({ index: c.index, title: c.title, charCount: 0, illustrationCount: 0 })),
    createdAt: now,
    updatedAt: now,
  };
  await _uploadJsonFile('nr_' + id + '_content.json', chapters);
  await _uploadJsonFile('nr_' + id + '_art.json', {});
  _contentCache.set(id, chapters);
  _artCache.set(id, {});
  await saveBookMeta(meta);
  return meta;
}

async function refreshOnlineBookToc() {
  const book = state.currentBook;
  if (!book || book.sourceType !== 'legado') return;
  const btn = $('#btn-toc-refresh-src');
  if (btn) { btn.disabled = true; btn.textContent = '刷新中...'; }
  try {
    const sources = await loadBookSources();
    const source = sources.find((s) => s.bookSourceUrl === book.sourceUrl) || book.sourceSnapshot;
    if (!source) throw new Error('未找到对应书源');
    const detail = await fetchLegadoBookDetailAndToc(source, { name: book.title, author: book.author, bookUrl: book.bookUrl, intro: book.intro, coverUrl: book.coverImageId });
    const oldList = await _loadBookContent(book.id);
    const oldByUrl = new Map(oldList.map((c, i) => [c.sourceUrl, { ...c, _oldIdx: Number.isInteger(c.index) ? c.index : i }]));
    let addedCount = 0;
    let shifted = false;
    const oldToNew = new Map();
    const newToOld = new Map();
    const merged = detail.chapters.map((c, idx) => {
      const old = oldByUrl.get(c.sourceUrl);
      if (old) {
        oldToNew.set(old._oldIdx, idx);
        newToOld.set(idx, old._oldIdx);
        if (old._oldIdx !== idx) shifted = true;
        const { _oldIdx, ...cleanOld } = old;
        return { ...cleanOld, index: idx, title: c.title };
      }
      addedCount++;
      return { index: idx, title: c.title, sourceUrl: c.sourceUrl, paragraphs: [], charCount: 0 };
    });
    _contentCache.set(book.id, merged);
    await _uploadJsonFile('nr_' + book.id + '_content.json', merged);
    if (shifted) {
      const oldArtMap = await _loadBookArt(book.id);
      const nextArtMap = {};
      const orphanBlobIds = [];
      for (const [k, v] of Object.entries(oldArtMap)) {
        const oldIdx = Number(k);
        if (oldToNew.has(oldIdx)) {
          nextArtMap[String(oldToNew.get(oldIdx))] = v;
        } else {
          for (const ill of (v?.illustrations || [])) {
            for (const id of collectIllImageIds(ill)) orphanBlobIds.push(id);
          }
        }
      }
      await enqueueArtSave(book.id, async () => {
        _artCache.set(book.id, nextArtMap);
        await _uploadJsonFile('nr_' + book.id + '_art.json', nextArtMap);
      });
      for (const blobId of new Set(orphanBlobIds)) {
        await deleteImageBlob(blobId).catch(() => {});
      }
      await remapBookDnaChapters(book.id, oldToNew);
      if (oldToNew.has(Number(state.currentChapterIdx))) {
        state.currentChapterIdx = oldToNew.get(Number(state.currentChapterIdx));
      }
      try {
        const scrollRaw = localStorage.getItem('st_nr_scroll_' + book.id);
        if (scrollRaw) {
          const sp = JSON.parse(scrollRaw);
          if (sp && oldToNew.has(Number(sp.chIdx))) {
            sp.chIdx = oldToNew.get(Number(sp.chIdx));
            localStorage.setItem('st_nr_scroll_' + book.id, JSON.stringify(sp));
          }
        }
      } catch {}
    }
    const savedBook = await patchBookMeta(book.id, (m) => {
      const oldIllMap = new Map((m.chapters || []).map((c) => [c.index, c.illustrationCount || 0]));
      if (shifted && oldToNew.has(Number(m.currentChapter))) {
        m.currentChapter = oldToNew.get(Number(m.currentChapter));
      }
      m.chapterCount = merged.length;
      m.chapters = merged.map((c) => {
        const prevIdx = newToOld.has(c.index) ? newToOld.get(c.index) : null;
        return {
          index: c.index,
          title: c.title,
          charCount: c.charCount || 0,
          illustrationCount: prevIdx !== null ? (oldIllMap.get(prevIdx) || 0) : 0,
        };
      });
      m.totalChars = m.chapters.reduce((sum, c) => sum + (c.charCount || 0), 0);
    });
    state.currentBook = savedBook || book;
    renderToc($('#toc-search').value);
    showToast(addedCount > 0 ? ('目录已更新：新增 ' + addedCount + ' 章（共 ' + merged.length + ' 章）') : ('已是最新目录（共 ' + merged.length + ' 章）'), 3000);
  } catch (err) {
    showToast('刷新目录失败：' + (err?.message || err), 4000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔄 刷新最新目录'; }
  }
}

let _tocCacheRunning = false;
let _tocCacheAbort = false;

function syncTocCacheRangeInputs(preset = null) {
  const book = state.currentBook;
  if (!book || book.sourceType !== 'legado') return;
  const total = Math.max(1, Number(book.chapterCount) || 1);
  const cur1 = Math.min(total, Math.max(1, (Number(state.currentChapterIdx) || 0) + 1));
  const startEl = $('#toc-cache-start');
  const endEl = $('#toc-cache-end');
  const totalEl = $('#toc-cache-total');
  if (!startEl || !endEl) return;
  startEl.min = '1';
  startEl.max = String(total);
  endEl.min = '1';
  endEl.max = String(total);
  if (preset === 'all') {
    startEl.value = '1';
    endEl.value = String(total);
  } else if (typeof preset === 'number' && preset > 0) {
    startEl.value = String(cur1);
    endEl.value = String(Math.min(total, cur1 + preset - 1));
  } else if (preset === 'default') {
    startEl.value = String(cur1);
    endEl.value = String(Math.min(total, cur1 + 9));
  }
  const sVal = Math.max(1, Math.min(total, parseInt(startEl.value, 10) || cur1));
  const eVal = Math.max(1, Math.min(total, parseInt(endEl.value, 10) || sVal));
  const cnt = Math.abs(eVal - sVal) + 1;
  if (totalEl) totalEl.textContent = '选 ' + cnt + ' / 共 ' + total + ' 章';
}

function toggleTocCachePanel(forceShow = null) {
  const panel = $('#toc-cache-panel');
  if (!panel) return;
  const show = forceShow !== null ? !!forceShow : panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !show);
  if (show) {
    syncTocCacheRangeInputs('default');
    const stEl = $('#toc-cache-status');
    if (stEl && !_tocCacheRunning) stEl.textContent = '默认从当前章起，可自行修改起止章节';
  }
}

async function cacheOnlineChapterRange(startIdx0, endIdx0) {
  const book = state.currentBook;
  if (!book || book.sourceType !== 'legado') return;
  if (_tocCacheRunning) {
    _tocCacheAbort = true;
    const stEl = $('#toc-cache-status');
    if (stEl) stEl.textContent = '正在停止...';
    return;
  }
  const totalChapters = Math.max(1, Number(book.chapterCount) || 1);
  let s = Math.max(0, Math.min(totalChapters - 1, Number(startIdx0) || 0));
  let e = Math.max(0, Math.min(totalChapters - 1, Number(endIdx0) || s));
  if (s > e) { const t = s; s = e; e = t; }
  const totalTarget = e - s + 1;

  _tocCacheRunning = true;
  _tocCacheAbort = false;
  const toggleBtn = $('#btn-toc-cache-next');
  const runBtn = $('#btn-toc-cache-run');
  const stEl = $('#toc-cache-status');
  const startEl = $('#toc-cache-start');
  const endEl = $('#toc-cache-end');
  if (startEl) startEl.disabled = true;
  if (endEl) endEl.disabled = true;
  if (runBtn) runBtn.textContent = '⏹ 停止缓存';

  let ok = 0, skip = 0, fail = 0, dirtySinceFlush = 0;
  const meta = await getBookMeta(book.id);
  const list = await _loadBookContent(book.id);
  const sources = await loadBookSources();
  const source = sources.find((src) => src.bookSourceUrl === meta.sourceUrl) || meta.sourceSnapshot;
  const flushBatch = async () => {
    if (!dirtySinceFlush) return;
    dirtySinceFlush = 0;
    _contentCache.set(book.id, list);
    await _uploadJsonFile('nr_' + book.id + '_content.json', list);
    meta.totalChars = (meta.chapters || []).reduce((sum, c) => sum + (c.charCount || 0), 0);
    await saveBookMeta(meta);
    if (state.currentBook?.id === book.id) state.currentBook = meta;
  };
  try {
    const pendingIdxs = [];
    for (let i = s; i <= e; i++) {
      if (list[i]?.paragraphs?.length) skip++;
      else pendingIdxs.push(i);
    }
    let cursor = 0;
    let processed = skip;
    const CONCURRENCY = 3;
    const worker = async () => {
      while (cursor < pendingIdxs.length) {
        if (_tocCacheAbort || state.currentBook?.id !== book.id) break;
        const chIdx = pendingIdxs[cursor++];
        try {
          await fetchAndCacheSourceChapter(book.id, chIdx, { skipFlush: true, meta, list, source });
          ok++;
          dirtySinceFlush++;
        } catch {
          fail++;
        }
        processed++;
        if (toggleBtn) toggleBtn.textContent = '缓存中 ' + processed + '/' + totalTarget;
        if (stEl) stEl.textContent = '进度 ' + processed + '/' + totalTarget + '（新拉 ' + ok + ' · 已有 ' + skip + (fail ? ' · 失败 ' + fail : '') + '）';
        if (dirtySinceFlush >= 15) {
          await flushBatch();
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, pendingIdxs.length)) }, () => worker()));
    await flushBatch();
    const summary = (_tocCacheAbort ? '已停止：' : '缓存完成：')
      + '新拉取 ' + ok + ' 章'
      + (skip ? ('，跳过已有 ' + skip + ' 章') : '')
      + (fail ? ('，失败 ' + fail + ' 章') : '');
    if (stEl) stEl.textContent = summary;
    showToast(summary, 3500);
  } finally {
    try { await flushBatch(); } catch {}
    _tocCacheRunning = false;
    _tocCacheAbort = false;
    if (startEl) startEl.disabled = false;
    if (endEl) endEl.disabled = false;
    if (toggleBtn) toggleBtn.textContent = '📥 缓存章节';
    if (runBtn) runBtn.textContent = '开始缓存';
  }
}

/* ---- Book Source UI Rendering & Events ---- */
function renderSourceManager() {
  const list = _bookSourcesCache || [];
  const kw = String($('#src-mgr-filter')?.value || '').trim().toLowerCase();
  const enabledCnt = list.filter((s) => s.enabled).length;
  if ($('#src-count-badge')) $('#src-count-badge').textContent = list.length + ' 条书源 · 已启用 ' + enabledCnt;
  const box = $('#src-mgr-list');
  if (!box) return;
  const filtered = list.filter((s) => !kw || [s.bookSourceName, s.bookSourceGroup, s.bookSourceUrl].join(' ').toLowerCase().includes(kw));
  if (!filtered.length) {
    box.innerHTML = '<div class="empty-state" style="padding:36px 14px;"><p>' + (list.length ? '没有匹配的书源' : '还没有导入书源。点击上方「＋ 导入 JSON 文件」或「粘贴 JSON / 网址导入」添加开源阅读（Legado 3.0）书源。') + '</p></div>';
    return;
  }
  box.innerHTML = filtered.map((s) => {
    const st = s.lastStatus
      ? (s.lastStatus.startsWith('ok:') ? ('✅ ' + s.lastStatus.slice(3) + '条 · ' + (s.lastLatencyMs || 0) + 'ms')
        : (s.lastStatus === 'empty' ? ('⚠️ 0条 · ' + (s.lastLatencyMs || 0) + 'ms') : ('❌ ' + s.lastStatus)))
      : '';
    const hasLoginUi = !!(s.loginUi || s.loginUrl);
    const isLoggedIn = (() => {
      try {
        const h = createLegadoSourceShim(s).getLoginHeader();
        if (!h) return false;
        const j = JSON.parse(h);
        return !!(j && Object.values(j).some((v) => String(v || '').trim()));
      } catch { return false; }
    })();
    return '<div class="src-item-card" data-src-url="' + escapeHtml(s.bookSourceUrl) + '">' +
      '<div class="src-item-head">' +
        '<label style="display:flex;align-items:center;gap:8px;min-width:0;cursor:pointer;">' +
          '<input type="checkbox" data-src-toggle="' + escapeHtml(s.bookSourceUrl) + '" ' + (s.enabled ? 'checked' : '') + ' />' +
          '<span class="src-item-title">' + escapeHtml(s.bookSourceName) + '</span>' +
        '</label>' +
        '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">' +
          (isLoggedIn ? '<span class="src-login-badge">🔑 已登录</span>' : '') +
          (s.bookSourceGroup ? '<span class="stat-chip">' + escapeHtml(s.bookSourceGroup) + '</span>' : '') +
        '</div>' +
      '</div>' +
      '<div class="src-item-url">' + escapeHtml(s.bookSourceUrl) + (st ? (' · ' + escapeHtml(st)) : '') + '</div>' +
      '<div class="src-item-actions">' +
        (hasLoginUi ? '<button class="src-mini-btn" data-src-login="' + escapeHtml(s.bookSourceUrl) + '">🔑 登录/设置</button>' : '') +
        '<button class="src-mini-btn" data-src-test="' + escapeHtml(s.bookSourceUrl) + '">测速搜书</button>' +
        '<button class="src-mini-btn" data-src-edit="' + escapeHtml(s.bookSourceUrl) + '">编辑 JSON</button>' +
        '<button class="src-mini-btn danger" data-src-del="' + escapeHtml(s.bookSourceUrl) + '">删除</button>' +
      '</div></div>';
  }).join('');
}

let _srcLoginCurrent = null;
let _srcLoginPendingAction = '';
let _srcLoginReplayState = null;

function collectSourceLoginFormValues() {
  const form = {};
  document.querySelectorAll('#src-login-form [data-login-field]').forEach((inp) => {
    form[inp.dataset.loginField] = inp.value || '';
  });
  return form;
}

function appendSrcLoginLog(msg) {
  const box = $('#src-login-log');
  if (!box) return;
  box.textContent = String(msg || '');
  box.classList.remove('hidden');
}

async function runSourceLoginAction(actionCode, captchaCode = '') {
  if (!_srcLoginCurrent || !actionCode) return;
  const formVals = collectSourceLoginFormValues();
  try {
    const shim = createLegadoSourceShim(_srcLoginCurrent);
    const info = shim.getLoginInfoMap() || {};
    document.querySelectorAll('#src-login-form input[type="text"][data-login-field]').forEach((inp) => {
      if (inp.value) info[inp.dataset.loginField] = inp.value;
    });
    shim.putLoginInfo(JSON.stringify(info));
  } catch {}

  const rawLoginUrl = String(_srcLoginCurrent.loginUrl || '').trim();
  const loginJs = (rawLoginUrl && !/^https?:\/\//i.test(rawLoginUrl))
    ? rawLoginUrl.replace(/^@js:/i, '').replace(/^<js>/i, '').replace(/<\/js>\s*$/i, '').trim()
    : '';

  const ctx = {
    rawSource: _srcLoginCurrent,
    result: formVals,
    _extraJsLib: loginJs,
    _throwOnError: true,
    _onToast: appendSrcLoginLog,
    _captchaCode: captchaCode || '',
    _replayState: captchaCode ? _srcLoginReplayState : null,
  };
  try {
    await evalLegadoJs(actionCode, ctx);
    $('#src-login-captcha-box')?.classList.add('hidden');
    _srcLoginPendingAction = '';
    _srcLoginReplayState = null;
    renderSourceManager();
  } catch (e) {
    if (e && e.__legadoCaptcha) {
      _srcLoginPendingAction = actionCode;
      _srcLoginReplayState = e.replayState || null;
      const box = $('#src-login-captcha-box');
      const img = $('#src-login-captcha-img');
      const inp = $('#src-login-captcha-input');
      if (img) {
        const rawImg = String(e.imgSrc || '').trim();
        let resolvedSrc = '';
        if (rawImg && isSafeExternalHttpUrl(rawImg)) {
          resolvedSrc = '/proxy/' + encodeURIComponent(rawImg);
        } else if (rawImg.startsWith('data:image/')) {
          resolvedSrc = rawImg;
        } else if (/^[A-Za-z0-9+/=\s]{64,}$/.test(rawImg)) {
          resolvedSrc = 'data:image/png;base64,' + rawImg.replace(/\s+/g, '');
        }
        img.src = resolvedSrc;
      }
      if (inp) { inp.value = ''; setTimeout(() => inp.focus(), 50); }
      if (box) box.classList.remove('hidden');
      appendSrcLoginLog('已获取图片验证码，请输入后点击「确认提交」');
    } else {
      appendSrcLoginLog('执行失败：' + (e?.message || e));
    }
  }
}

function openSourceLoginModal(source) {
  if (!source) return;
  _srcLoginCurrent = source;
  _srcLoginPendingAction = '';
  _srcLoginReplayState = null;
  $('#src-login-title').textContent = '🔑 ' + (source.bookSourceName || '书源') + ' · 登录与设置';
  $('#src-login-captcha-box')?.classList.add('hidden');
  $('#src-login-log')?.classList.add('hidden');
  const formBox = $('#src-login-form');
  if (!formBox) return;

  let items = [];
  if (source.loginUi) {
    try {
      const parsed = typeof source.loginUi === 'string' ? JSON.parse(source.loginUi) : source.loginUi;
      if (Array.isArray(parsed)) items = parsed;
    } catch {}
  }

  const savedInfo = (() => {
    try { return createLegadoSourceShim(source).getLoginInfoMap() || {}; } catch { return {}; }
  })();

  if (!items.length) {
    formBox.innerHTML = '<div style="font-size:13px;color:var(--ink-muted);">该书源未定义 loginUi 表单。</div>';
  } else {
    formBox.innerHTML = items.map((it, i) => {
      const name = String(it.name || '');
      const type = String(it.type || 'button').toLowerCase();
      const action = String(it.action || '').trim();
      const basis = Number(it.style?.layout_flexBasisPercent);
      if (type === 'text' || type === 'password') {
        const val = type === 'text' ? (savedInfo[name] || '') : '';
        return '<div class="src-login-field">' +
          '<label>' + escapeHtml(name) + '</label>' +
          '<input type="' + type + '" data-login-field="' + escapeHtml(name) + '" value="' + escapeHtml(val) + '" placeholder="请输入' + escapeHtml(name) + '" />' +
        '</div>';
      }
      if (!action) {
        return '<div class="src-login-section-title">' + escapeHtml(name) + '</div>';
      }
      let flexStyle = 'flex: 1 1 46%;';
      if (basis >= 0.9) flexStyle = 'flex: 1 1 100%;';
      else if (basis > 0 && basis <= 0.25) flexStyle = 'flex: 1 1 28%;';
      else if (basis > 0 && basis <= 0.45) flexStyle = 'flex: 1 1 45%;';
      const isPrimary = /登录（|立即登录|^登录$/.test(name);
      return '<button type="button" class="src-login-btn' + (isPrimary ? ' primary' : '') + '" style="' + flexStyle + '" data-login-action-idx="' + i + '">' + escapeHtml(name) + '</button>';
    }).join('');

    formBox.querySelectorAll('[data-login-action-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = items[Number(btn.dataset.loginActionIdx)];
        if (item?.action) runSourceLoginAction(item.action);
      });
    });
  }

  $('#modal-src-login').classList.remove('hidden');
}

function renderSrcSearchResults() {
  const filterSrc = $('#src-result-filter')?.value || 'all';
  const list = filterSrc === 'all' ? _srcSearchResults : _srcSearchResults.filter((r) => r.sourceUrl === filterSrc);
  const box = $('#src-search-results');
  if (!box) return;
  if (!list.length) {
    box.innerHTML = _srcSearchAbort
      ? '<div class="empty-state" style="padding:32px 10px;"><span class="spinner"></span><p style="margin-top:10px;">正在搜索各书源...</p></div>'
      : '<div class="empty-state" style="padding:32px 10px;"><p>暂无搜索结果</p></div>';
    return;
  }
  box.innerHTML = list.map((r, idx) => {
    const coverHtml = r.coverUrl
      ? ('<img src="/proxy/' + encodeURIComponent(r.coverUrl) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'" />')
      : ('<div class="book-cover-art" style="background:' + BOOK_COVER_PALETTES[hashBookTitle(r.name) % BOOK_COVER_PALETTES.length] + ';padding:6px;"><div class="cover-art-title" style="font-size:11px;">' + escapeHtml(r.name) + '</div></div>');
    return '<div class="src-book-card" data-src-res-idx="' + idx + '">' +
      '<div class="src-book-cover">' + coverHtml + '</div>' +
      '<div class="src-book-info">' +
        '<h4 class="src-book-title">' + escapeHtml(r.name) + '</h4>' +
        '<div class="src-book-meta">' +
          '<span class="stat-chip accent">' + escapeHtml(r.sourceName) + '</span>' +
          (r.author ? ('<span>' + escapeHtml(r.author) + '</span>') : '') +
          (r.kind ? ('<span>· ' + escapeHtml(r.kind) + '</span>') : '') +
          (r.wordCount ? ('<span>· ' + escapeHtml(r.wordCount) + '</span>') : '') +
        '</div>' +
        (r.lastChapter ? ('<div class="hint" style="margin:0;font-size:11px;">最新：' + escapeHtml(r.lastChapter) + '</div>') : '') +
        (r.intro ? ('<div class="src-book-intro">' + escapeHtml(r.intro) + '</div>') : '') +
      '</div></div>';
  }).join('');
}

async function runAggregateBookSearch() {
  const kw = String($('#src-search-input')?.value || '').trim();
  if (!kw) { showToast('请先输入书名或作者', 2000); return; }
  const sources = (await loadBookSources()).filter((s) => s.enabled && s.searchUrl);
  if (!sources.length) {
    showToast('请先在「书源」标签页导入并启用至少一条 Legado 书源', 3200);
    switchShelfTab('sources');
    return;
  }
  if (_srcSearchAbort) { try { _srcSearchAbort.abort(); } catch {} }
  _srcSearchAbort = new AbortController();
  const signal = _srcSearchAbort.signal;
  _srcSearchResults = [];
  $('#btn-src-stop')?.classList.remove('hidden');
  $('#src-result-filter').innerHTML = '<option value="all">全部书源</option>';
  renderSrcSearchResults();

  let done = 0, failed = 0;
  const hitSources = new Map();
  const updateStatus = () => {
    const el = $('#src-search-status')?.querySelector('span');
    if (el) el.textContent = '搜索「' + kw + '」：已完成 ' + done + '/' + sources.length + ' 源 · 找到 ' + _srcSearchResults.length + ' 条' + (failed ? ('（失败 ' + failed + '）') : '');
  };
  updateStatus();

  const queue = [...sources];
  const CONCURRENCY = 4;
  const worker = async () => {
    while (queue.length && !signal.aborted) {
      const src = queue.shift();
      try {
        const hits = await searchSingleBookSource(src, kw, signal);
        if (hits.length) {
          _srcSearchResults.push(...hits);
          hitSources.set(src.bookSourceUrl, src.bookSourceName + ' (' + hits.length + ')');
          const sel = $('#src-result-filter');
          if (sel) {
            const cur = sel.value;
            sel.innerHTML = '<option value="all">全部书源 (' + _srcSearchResults.length + ')</option>' +
              [...hitSources.entries()].map(([u, label]) => '<option value="' + escapeHtml(u) + '">' + escapeHtml(label) + '</option>').join('');
            sel.value = cur;
          }
          renderSrcSearchResults();
        }
      } catch (err) {
        if (!signal.aborted) {
          failed++;
          src.lastStatus = String(err?.message || '失败').slice(0, 40);
        }
      } finally {
        done++;
        updateStatus();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, sources.length) }, worker));
  _srcSearchAbort = null;
  $('#btn-src-stop')?.classList.add('hidden');
  renderSrcSearchResults();
  saveBookSources(_bookSourcesCache).catch(() => {});
}

async function openSourceBookDetailModal(item) {
  const sources = await loadBookSources();
  const source = sources.find((s) => s.bookSourceUrl === item.sourceUrl);
  if (!source) { showToast('未找到对应书源', 2500); return; }
  _srcDetailState = { source, item, detail: null };
  _srcDetailReverse = false;
  $('#src-book-modal-title').textContent = item.name || '书籍详情';
  $('#src-detail-name').textContent = item.name || '';
  $('#src-detail-meta').innerHTML = '<span class="stat-chip accent">' + escapeHtml(source.bookSourceName) + '</span>' +
    (item.author ? ('<span class="stat-chip">' + escapeHtml(item.author) + '</span>') : '');
  $('#src-detail-cover').innerHTML = item.coverUrl
    ? ('<img src="/proxy/' + encodeURIComponent(item.coverUrl) + '" alt="" />')
    : ('<div class="book-cover-art" style="background:' + BOOK_COVER_PALETTES[hashBookTitle(item.name) % BOOK_COVER_PALETTES.length] + ';"><div class="cover-art-title">' + escapeHtml(item.name) + '</div></div>');
  $('#src-detail-intro').textContent = item.intro || '正在加载书籍简介...';
  $('#src-detail-status').textContent = '正在拉取详情与目录...';
  $('#src-detail-toc-count').textContent = '目录（加载中...）';
  $('#src-detail-toc').innerHTML = '<div style="padding:16px;text-align:center;"><span class="spinner"></span></div>';
  $('#btn-src-add-shelf').disabled = true;
  $('#btn-src-add-shelf').textContent = '＋ 加入书架并阅读';
  $('#modal-src-book').classList.remove('hidden');

  try {
    const detail = await fetchLegadoBookDetailAndToc(source, item);
    _srcDetailState.detail = detail;
    $('#src-detail-name').textContent = detail.name || item.name;
    $('#src-detail-meta').innerHTML = '<span class="stat-chip accent">' + escapeHtml(source.bookSourceName) + '</span>' +
      (detail.author ? ('<span class="stat-chip">' + escapeHtml(detail.author) + '</span>') : '') +
      '<span class="stat-chip">共 ' + detail.chapters.length + ' 章</span>';
    if (detail.coverUrl) {
      $('#src-detail-cover').innerHTML = '<img src="/proxy/' + encodeURIComponent(detail.coverUrl) + '" alt="" />';
    }
    $('#src-detail-intro').textContent = detail.intro || '暂无简介';
    $('#src-detail-status').textContent = detail.chapters.length ? '目录解析成功，可一键加入书架' : '未解析到章节目录（该书源目录规则可能需要调整）';
    renderSourceDetailToc();
    $('#btn-src-add-shelf').disabled = !detail.chapters.length;
  } catch (err) {
    $('#src-detail-status').textContent = '加载失败：' + (err?.message || err);
    $('#src-detail-toc').innerHTML = '<div style="padding:14px;color:var(--danger);font-size:12px;">' + escapeHtml(err?.message || '加载失败') + '</div>';
  }
}

function renderSourceDetailToc() {
  const chs = _srcDetailState?.detail?.chapters || [];
  $('#src-detail-toc-count').textContent = '目录（共 ' + chs.length + ' 章）';
  $('#btn-src-toc-reverse').textContent = _srcDetailReverse ? '正序' : '倒序';
  const list = _srcDetailReverse ? [...chs].reverse() : chs;
  $('#src-detail-toc').innerHTML = list.slice(0, 200).map((c) =>
    '<div class="src-toc-row">' + (c.index + 1) + '. ' + escapeHtml(c.title) + '</div>'
  ).join('') + (list.length > 200 ? '<div class="src-toc-row" style="text-align:center;color:var(--ink-muted);">仅预览前 200 章，加入书架后可浏览全部 ' + list.length + ' 章</div>' : '');
}

/* ---- Legado Explore (发现分类快捷墙) ---- */
let _exploreOpenUrls = new Set();
let _exploreCurCtx = null; // { source, title, url, page, items }
let _exploreRenderSeq = 0;

async function parseLegadoExploreUrl(rawExploreUrl, source = null) {
  let s = String(rawExploreUrl || '').trim();
  if (!s) return [];
  if (/^@js:|^<js>/i.test(s)) {
    const cacheKey = source?.bookSourceUrl || s.slice(0, 64);
    if (_legadoExploreCache.has(cacheKey)) return _legadoExploreCache.get(cacheKey);
    const evaluated = await evalLegadoJs(s, { rawSource: source, baseUrl: source?.bookSourceUrl || '' });
    s = typeof evaluated === 'string' ? evaluated.trim() : JSON.stringify(evaluated || []);
    const parsed = await parseLegadoExploreUrl(s, null);
    _legadoExploreCache.set(cacheKey, parsed);
    return parsed;
  }

  // Format 1: Legado 3.0 JSON array
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) {
        return arr.map((it) => {
          if (!it || typeof it !== 'object') return null;
          const title = String(it.title || '').trim();
          const url = String(it.url || '').trim();
          if (!title) return null;
          const flex = Number(it.style?.layout_flexBasisPercent ?? (url ? 0.45 : 1));
          return { title, url, flex };
        }).filter(Boolean);
      }
    } catch {}
  }

  // Format 2: Classic "Title::URL" separated by newline or &&
  const items = [];
  const lines = s.split(/\r?\n|&&/);
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    const sep = t.indexOf('::');
    if (sep === -1) {
      items.push({ title: t, url: '', flex: 1 });
    } else {
      const title = t.slice(0, sep).trim();
      const url = t.slice(sep + 2).trim();
      if (title) items.push({ title, url, flex: url ? 0.45 : 1 });
    }
  }
  return items;
}

function getExplorePillWidthClass(item) {
  if (!item.url || item.flex >= 0.75) return 'w-100';
  if (item.flex > 0 && item.flex < 0.35) return 'w-33';
  return 'w-50';
}

function switchDiscoverMode(mode) {
  const m = mode === 'explore' ? 'explore' : 'search';
  $('#discover-search-pane')?.classList.toggle('hidden', m !== 'search');
  $('#discover-explore-pane')?.classList.toggle('hidden', m !== 'explore');
  $$('[data-discover-mode]').forEach((b) => b.classList.toggle('active', b.dataset.discoverMode === m));
  if (m === 'explore') loadBookSources().then(() => renderExploreSourcesList());
}

async function renderExploreSourcesList() {
  const box = $('#explore-acc-list');
  if (!box) return;
  const seq = ++_exploreRenderSeq;
  const kw = String($('#explore-filter-input')?.value || '').trim().toLowerCase();
  const sources = (_bookSourcesCache || []).filter((s) => s.enabled && s.exploreUrl && (!kw || [s.bookSourceName, s.bookSourceGroup, s.bookSourceUrl].join(' ').toLowerCase().includes(kw)));
  if (!sources.length) {
    box.innerHTML = '<div class="empty-state" style="padding:34px 14px;"><p>' +
      ((_bookSourcesCache || []).some((s) => s.exploreUrl) ? '没有匹配的发现源' : '当前已启用的书源里没有包含「发现（exploreUrl）」分类的源。可在「书源」页导入带发现规则的 Legado 3.0 书源。') +
      '</p></div>';
    return;
  }
  const cards = await Promise.all(sources.map(async (s) => {
    const isOpen = _exploreOpenUrls.has(s.bookSourceUrl);
    const isJsExp = /^@js:|^<js>/i.test(String(s.exploreUrl || '').trim());
    const pills = (!isJsExp || isOpen || _legadoExploreCache.has(s.bookSourceUrl))
      ? await parseLegadoExploreUrl(s.exploreUrl, s)
      : null;
    const pillsHtml = (pills || []).map((p, idx) => {
      const wCls = getExplorePillWidthClass(p);
      if (!p.url) {
        return '<div class="explore-pill header ' + wCls + '">' + escapeHtml(p.title) + '</div>';
      }
      return '<button class="explore-pill ' + wCls + '" data-exp-src="' + escapeHtml(s.bookSourceUrl) + '" data-exp-idx="' + idx + '">' + escapeHtml(p.title) + '</button>';
    }).join('');
    const countBadge = pills ? (pills.filter((p) => p.url).length + ' 项') : '点击展开';
    return '<div class="explore-acc-card ' + (isOpen ? 'open' : '') + '">' +
      '<button class="explore-acc-head" data-exp-toggle="' + escapeHtml(s.bookSourceUrl) + '">' +
        '<span class="explore-acc-title"><span>🧭 ' + escapeHtml(s.bookSourceName) + '</span><span class="stat-chip">' + countBadge + '</span></span>' +
        '<span class="explore-acc-chevron">›</span>' +
      '</button>' +
      '<div class="explore-pill-grid">' + pillsHtml + '</div></div>';
  }));
  if (seq !== _exploreRenderSeq) return;
  box.innerHTML = cards.join('');
}

async function fetchLegadoExplorePage(source, exploreUrl, page = 1) {
  const res = await legadoFetch(exploreUrl, source, { page }, null);
  const re = (source.ruleExplore && Object.keys(source.ruleExplore).length) ? source.ruleExplore : {};
  const rs = source.ruleSearch || {};
  const pickRule = (k) => re[k] || rs[k] || '';
  const listRule = pickRule('bookList');
  const env = { rawSource: source };
  const nodes = listRule ? await legadoEvalList(res.text, listRule, res.url, env) : [];
  const results = [];
  for (const node of nodes.slice(0, 40)) {
    const name = await legadoEvalRule(node, pickRule('name'), res.url, env);
    const bookUrl = resolveAbsUrl(await legadoEvalRule(node, pickRule('bookUrl'), res.url, env), res.url);
    if (!name || !bookUrl) continue;
    results.push({
      sourceUrl: source.bookSourceUrl,
      sourceName: source.bookSourceName,
      name: name.trim(),
      author: (await legadoEvalRule(node, pickRule('author'), res.url, env)).replace(/^作者[：:]\s*/i, '').trim(),
      kind: (await legadoEvalRule(node, pickRule('kind'), res.url, env)).trim(),
      wordCount: (await legadoEvalRule(node, pickRule('wordCount'), res.url, env)).trim(),
      lastChapter: (await legadoEvalRule(node, pickRule('lastChapter'), res.url, env)).trim(),
      intro: (await legadoEvalRule(node, pickRule('intro'), res.url, env)).trim(),
      coverUrl: resolveAbsUrl(await legadoEvalRule(node, pickRule('coverUrl'), res.url, env), res.url),
      bookUrl,
    });
  }
  return results;
}

function renderExploreBooksList() {
  const box = $('#explore-books-list');
  if (!box || !_exploreCurCtx) return;
  const list = _exploreCurCtx.items || [];
  $('#explore-books-title').textContent = _exploreCurCtx.source.bookSourceName + ' · ' + _exploreCurCtx.title;
  $('#explore-books-page').textContent = '第 ' + _exploreCurCtx.page + ' 页 · ' + list.length + ' 本';
  if (!list.length) {
    box.innerHTML = '<div class="empty-state" style="padding:32px 10px;"><p>该分类暂未解析到书籍</p></div>';
    return;
  }
  box.innerHTML = list.map((r, idx) => {
    const coverHtml = r.coverUrl
      ? ('<img src="/proxy/' + encodeURIComponent(r.coverUrl) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'" />')
      : ('<div class="book-cover-art" style="background:' + BOOK_COVER_PALETTES[hashBookTitle(r.name) % BOOK_COVER_PALETTES.length] + ';padding:6px;"><div class="cover-art-title" style="font-size:11px;">' + escapeHtml(r.name) + '</div></div>');
    return '<div class="src-book-card" data-exp-book-idx="' + idx + '">' +
      '<div class="src-book-cover">' + coverHtml + '</div>' +
      '<div class="src-book-info">' +
        '<h4 class="src-book-title">' + escapeHtml(r.name) + '</h4>' +
        '<div class="src-book-meta">' +
          (r.author ? ('<span>' + escapeHtml(r.author) + '</span>') : '') +
          (r.kind ? ('<span>· ' + escapeHtml(r.kind) + '</span>') : '') +
          (r.wordCount ? ('<span>· ' + escapeHtml(r.wordCount) + '</span>') : '') +
        '</div>' +
        (r.lastChapter ? ('<div class="hint" style="margin:0;font-size:11px;">最新：' + escapeHtml(r.lastChapter) + '</div>') : '') +
        (r.intro ? ('<div class="src-book-intro">' + escapeHtml(r.intro) + '</div>') : '') +
      '</div></div>';
  }).join('');
}

async function openExploreCategory(source, item) {
  _exploreCurCtx = { source, title: item.title, url: item.url, page: 1, items: [] };
  $('#explore-sources-view')?.classList.add('hidden');
  $('#explore-books-view')?.classList.remove('hidden');
  $('#explore-books-title').textContent = source.bookSourceName + ' · ' + item.title;
  $('#explore-books-page').textContent = '加载中...';
  $('#explore-books-list').innerHTML = '<div class="empty-state" style="padding:36px 10px;"><span class="spinner"></span><p style="margin-top:10px;">正在拉取「' + escapeHtml(item.title) + '」书单...</p></div>';
  $('#explore-more-wrap')?.classList.add('hidden');
  try {
    const hits = await fetchLegadoExplorePage(source, item.url, 1);
    _exploreCurCtx.items = hits;
    renderExploreBooksList();
    const hasPageVar = /\{\{\s*page\s*\}\}|searchPage/i.test(item.url);
    $('#explore-more-wrap')?.classList.toggle('hidden', !hasPageVar || !hits.length);
  } catch (err) {
    $('#explore-books-page').textContent = '加载失败';
    $('#explore-books-list').innerHTML = '<div class="empty-state" style="padding:30px 10px;"><p style="color:var(--danger);">' + escapeHtml(err?.message || '拉取失败') + '</p></div>';
  }
}

function bindBookSourceEvents() {
  $$('[data-discover-mode]').forEach((btn) => {
    btn.addEventListener('click', () => switchDiscoverMode(btn.dataset.discoverMode));
  });
  $('#explore-filter-input')?.addEventListener('input', renderExploreSourcesList);
  $('#explore-acc-list')?.addEventListener('click', async (e) => {
    const toggleUrl = e.target.closest('[data-exp-toggle]')?.dataset.expToggle;
    if (toggleUrl) {
      if (_exploreOpenUrls.has(toggleUrl)) _exploreOpenUrls.delete(toggleUrl);
      else _exploreOpenUrls.add(toggleUrl);
      await renderExploreSourcesList();
      return;
    }
    const pillBtn = e.target.closest('[data-exp-src]');
    if (pillBtn) {
      const srcUrl = pillBtn.dataset.expSrc;
      const idx = Number(pillBtn.dataset.expIdx);
      const src = (_bookSourcesCache || []).find((s) => s.bookSourceUrl === srcUrl);
      if (!src) return;
      const pills = await parseLegadoExploreUrl(src.exploreUrl, src);
      const item = pills[idx];
      if (item?.url) openExploreCategory(src, item);
    }
  });
  $('#btn-explore-back')?.addEventListener('click', () => {
    $('#explore-books-view')?.classList.add('hidden');
    $('#explore-sources-view')?.classList.remove('hidden');
  });
  $('#explore-books-list')?.addEventListener('click', (e) => {
    const idxStr = e.target.closest('[data-exp-book-idx]')?.dataset.expBookIdx;
    if (idxStr == null || !_exploreCurCtx) return;
    const item = _exploreCurCtx.items[Number(idxStr)];
    if (item) openSourceBookDetailModal(item);
  });
  $('#btn-explore-more')?.addEventListener('click', async () => {
    if (!_exploreCurCtx) return;
    const btn = $('#btn-explore-more');
    btn.disabled = true;
    btn.textContent = '加载中...';
    try {
      const nextPage = _exploreCurCtx.page + 1;
      const more = await fetchLegadoExplorePage(_exploreCurCtx.source, _exploreCurCtx.url, nextPage);
      const seen = new Set(_exploreCurCtx.items.map((x) => x.bookUrl));
      const fresh = more.filter((x) => !seen.has(x.bookUrl));
      if (!fresh.length) {
        $('#explore-more-wrap')?.classList.add('hidden');
        showToast('没有更多书籍了', 2000);
      } else {
        _exploreCurCtx.page = nextPage;
        _exploreCurCtx.items.push(...fresh);
        renderExploreBooksList();
      }
    } catch (err) {
      showToast('加载下一页失败：' + (err?.message || err), 3500);
    } finally {
      btn.disabled = false;
      btn.textContent = '加载下一页';
    }
  });
  $('#btn-src-check-proxy')?.addEventListener('click', checkStCorsProxyStatus);
  $('#btn-src-search')?.addEventListener('click', runAggregateBookSearch);
  $('#src-search-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') runAggregateBookSearch(); });
  $('#btn-src-stop')?.addEventListener('click', () => { if (_srcSearchAbort) _srcSearchAbort.abort(); });
  $('#src-result-filter')?.addEventListener('change', renderSrcSearchResults);
  $('#src-search-results')?.addEventListener('click', (e) => {
    const idxStr = e.target.closest('[data-src-res-idx]')?.dataset.srcResIdx;
    if (idxStr == null) return;
    const filterSrc = $('#src-result-filter')?.value || 'all';
    const list = filterSrc === 'all' ? _srcSearchResults : _srcSearchResults.filter((r) => r.sourceUrl === filterSrc);
    const item = list[Number(idxStr)];
    if (item) openSourceBookDetailModal(item);
  });

  $('#btn-src-toc-reverse')?.addEventListener('click', () => {
    _srcDetailReverse = !_srcDetailReverse;
    renderSourceDetailToc();
  });
  $('#btn-src-add-shelf')?.addEventListener('click', async () => {
    if (!_srcDetailState?.detail) return;
    const btn = $('#btn-src-add-shelf');
    btn.disabled = true;
    btn.textContent = '加入中...';
    try {
      const meta = await createSourceBook(_srcDetailState.source, _srcDetailState.detail);
      $('#modal-src-book').classList.add('hidden');
      showToast('已加入书架：' + meta.title + '（共 ' + meta.chapterCount + ' 章）');
      await loadBooks();
      switchShelfTab('books');
      await openBook(meta.id);
    } catch (err) {
      showToast('加入书架失败：' + (err?.message || err), 4000);
    } finally {
      btn.disabled = false;
      btn.textContent = '＋ 加入书架并阅读';
    }
  });

  $('#file-import-source')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      const txt = await f.text();
      const res = await importBookSourcesFromJsonText(txt);
      renderSourceManager();
      showToast('书源导入完成：新增 ' + res.added + ' · 更新 ' + res.updated + '（共 ' + res.total + ' 条）', 3500);
    } catch (err) {
      showToast('导入失败：' + (err?.message || err), 4500);
    }
  });

  $('#btn-src-import-paste')?.addEventListener('click', () => {
    $('#src-import-url').value = '';
    $('#src-import-text').value = '';
    $('#modal-src-import').classList.remove('hidden');
  });
  $('#btn-src-fetch-url')?.addEventListener('click', async () => {
    const u = String($('#src-import-url')?.value || '').trim();
    if (!u) { showToast('请输入书源 JSON 网址', 2000); return; }
    const btn = $('#btn-src-fetch-url');
    btn.disabled = true; btn.textContent = '拉取中...';
    try {
      const res = await legadoFetch(u, { bookSourceUrl: u });
      $('#src-import-text').value = res.text;
      showToast('拉取成功，请点「确认导入」', 2500);
    } catch (err) {
      showToast('拉取失败：' + (err?.message || err), 4000);
    } finally {
      btn.disabled = false; btn.textContent = '拉取';
    }
  });
  $('#btn-src-import-confirm')?.addEventListener('click', async () => {
    const txt = String($('#src-import-text')?.value || '').trim();
    if (!txt) { showToast('请先粘贴书源 JSON 或拉取网址', 2000); return; }
    try {
      const res = await importBookSourcesFromJsonText(txt);
      $('#modal-src-import').classList.add('hidden');
      renderSourceManager();
      showToast('书源导入完成：新增 ' + res.added + ' · 更新 ' + res.updated + '（共 ' + res.total + ' 条）', 3500);
    } catch (err) {
      showToast('导入失败：' + (err?.message || err), 4500);
    }
  });

  $('#btn-src-export')?.addEventListener('click', async () => {
    const list = await loadBookSources();
    if (!list.length) { showToast('当前没有可导出的书源', 2000); return; }
    const blob = new Blob([JSON.stringify(list, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'zhihuiji_legado_sources.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    showToast('已导出 ' + list.length + ' 条书源');
  });

  $('#src-mgr-filter')?.addEventListener('input', renderSourceManager);
  $('#btn-src-enable-all')?.addEventListener('click', async () => {
    const list = await loadBookSources();
    list.forEach((s) => { s.enabled = true; });
    await saveBookSources(list);
    renderSourceManager();
    showToast('已启用全部书源');
  });
  $('#btn-src-disable-all')?.addEventListener('click', async () => {
    const list = await loadBookSources();
    list.forEach((s) => { s.enabled = false; });
    await saveBookSources(list);
    renderSourceManager();
    showToast('已禁用全部书源');
  });
  $('#btn-src-clear-bad')?.addEventListener('click', async () => {
    const list = await loadBookSources();
    const kept = list.filter((s) => !s.lastStatus || s.lastStatus.startsWith('ok:'));
    const removed = list.length - kept.length;
    if (!removed) { showToast('没有标记为失效或空结果的书源', 2200); return; }
    if (!confirm('确定删除 ' + removed + ' 条上次测试失败或无结果的书源吗？')) return;
    await saveBookSources(kept);
    renderSourceManager();
    showToast('已清理 ' + removed + ' 条失效书源');
  });

  $('#src-mgr-list')?.addEventListener('change', async (e) => {
    const url = e.target.closest('[data-src-toggle]')?.dataset.srcToggle;
    if (!url) return;
    const list = await loadBookSources();
    const hit = list.find((s) => s.bookSourceUrl === url);
    if (hit) {
      hit.enabled = e.target.checked;
      await saveBookSources(list);
      renderSourceManager();
    }
  });

  $('#src-mgr-list')?.addEventListener('click', async (e) => {
    const testUrl = e.target.closest('[data-src-test]')?.dataset.srcTest;
    if (testUrl) {
      const list = await loadBookSources();
      const src = list.find((s) => s.bookSourceUrl === testUrl);
      if (!src) return;
      const kw = window.prompt('输入测试搜索关键词：', '斗破');
      if (!kw || !kw.trim()) return;
      const btn = e.target.closest('[data-src-test]');
      btn.disabled = true; btn.textContent = '测试中...';
      try {
        const hits = await searchSingleBookSource(src, kw.trim());
        await saveBookSources(list);
        renderSourceManager();
        showToast(src.bookSourceName + '：找到 ' + hits.length + ' 条（' + (src.lastLatencyMs || 0) + 'ms）', 3200);
      } catch (err) {
        src.lastStatus = String(err?.message || '失败').slice(0, 40);
        await saveBookSources(list);
        renderSourceManager();
        showToast('测试失败：' + (err?.message || err), 4000);
      }
      return;
    }
    const loginUrlKey = e.target.closest('[data-src-login]')?.dataset.srcLogin;
    if (loginUrlKey) {
      const list = await loadBookSources();
      const src = list.find((s) => s.bookSourceUrl === loginUrlKey);
      if (src) openSourceLoginModal(src);
      return;
    }
    const editUrl = e.target.closest('[data-src-edit]')?.dataset.srcEdit;
    if (editUrl) {
      const list = await loadBookSources();
      const src = list.find((s) => s.bookSourceUrl === editUrl);
      if (!src) return;
      _srcEditTargetUrl = editUrl;
      $('#src-edit-title').textContent = '编辑书源 · ' + src.bookSourceName;
      $('#src-edit-json').value = JSON.stringify(src, null, 2);
      $('#modal-src-edit').classList.remove('hidden');
      return;
    }
    const delUrl = e.target.closest('[data-src-del]')?.dataset.srcDel;
    if (delUrl) {
      if (!confirm('确定删除这条书源吗？')) return;
      const list = await loadBookSources();
      await saveBookSources(list.filter((s) => s.bookSourceUrl !== delUrl));
      renderSourceManager();
      showToast('已删除书源');
    }
  });

  $('#btn-src-edit-save')?.addEventListener('click', async () => {
    if (!_srcEditTargetUrl) return;
    try {
      const parsed = normalizeBookSource(JSON.parse($('#src-edit-json').value));
      if (!parsed) throw new Error('必须包含 bookSourceName 与 bookSourceUrl');
      const list = await loadBookSources();
      const idx = list.findIndex((s) => s.bookSourceUrl === _srcEditTargetUrl);
      if (idx !== -1) list[idx] = parsed;
      else list.unshift(parsed);
      await saveBookSources(list);
      $('#modal-src-edit').classList.add('hidden');
      renderSourceManager();
      showToast('书源已保存');
    } catch (err) {
      showToast('保存失败：' + (err?.message || err), 4000);
    }
  });

  $('#btn-src-login-captcha-submit')?.addEventListener('click', () => {
    const code = String($('#src-login-captcha-input')?.value || '').trim();
    if (!code) { showToast('请输入图片验证码'); return; }
    if (_srcLoginPendingAction) runSourceLoginAction(_srcLoginPendingAction, code);
  });
  $('#src-login-captcha-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#btn-src-login-captcha-submit')?.click();
  });
  $('#btn-src-login-captcha-refresh')?.addEventListener('click', () => {
    if (_srcLoginPendingAction) runSourceLoginAction(_srcLoginPendingAction, '');
  });
  $('#btn-retry-all-pending')?.addEventListener('click', retryAllPendingIllustrations);
  $('#btn-toc-refresh-src')?.addEventListener('click', refreshOnlineBookToc);
  $('#btn-toc-cache-next')?.addEventListener('click', () => toggleTocCachePanel());
  $('#toc-cache-start')?.addEventListener('input', () => syncTocCacheRangeInputs());
  $('#toc-cache-end')?.addEventListener('input', () => syncTocCacheRangeInputs());
  document.querySelectorAll('.toc-cache-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.cachePreset;
      syncTocCacheRangeInputs(p === 'all' ? 'all' : Number(p));
    });
  });
  $('#btn-toc-cache-run')?.addEventListener('click', () => {
    const book = state.currentBook;
    if (!book || book.sourceType !== 'legado') return;
    if (_tocCacheRunning) {
      cacheOnlineChapterRange(0, 0);
      return;
    }
    const total = Math.max(1, Number(book.chapterCount) || 1);
    const cur1 = Math.min(total, Math.max(1, (Number(state.currentChapterIdx) || 0) + 1));
    const s1 = Math.max(1, Math.min(total, parseInt($('#toc-cache-start')?.value, 10) || cur1));
    const e1 = Math.max(1, Math.min(total, parseInt($('#toc-cache-end')?.value, 10) || s1));
    if ($('#toc-cache-start')) $('#toc-cache-start').value = String(Math.min(s1, e1));
    if ($('#toc-cache-end')) $('#toc-cache-end').value = String(Math.max(s1, e1));
    syncTocCacheRangeInputs();
    cacheOnlineChapterRange(Math.min(s1, e1) - 1, Math.max(s1, e1) - 1);
  });
}

(async function init() {
  bindEvents();
  bindBookSourceEvents();
  applyTypography();
  renderStSyncUI();
  await loadBooks();
})();

