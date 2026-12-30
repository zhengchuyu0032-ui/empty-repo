/* ============================================================================
 * 智绘小说阅读器 · 酒馆助手 (JS-Slash-Runner) 宿主桥接脚本 v{{HOST_VERSION}} (内置内核 v{{APP_VERSION}})
 * ----------------------------------------------------------------------------
 * 【模块职责】
 * 1. 在酒馆顶层窗口 (hostWin) 的魔法棒菜单 (#extensionsMenu) 挂载「智绘小说阅读器」入口。
 * 2. 管理全屏阅读器 <iframe id="th-novel-reader-frame"> 的创建、显隐与热更新替换。
 * 3. 打开酒馆时后台静默检查云端 version.json（多节点 jsDelivr CDN 自动切换 + SHA-256 校验），
 *    自动下载最新内核存入 IndexedDB 缓存；未打开阅读器时直接无感生效，正在阅读时顶部弹出轻量重载条。
 * 4. 处理内嵌阅读器发来的 postMessage：
 *    - TH_NR_CLOSE    : 隐藏阅读器返回酒馆聊天界面
 *    - TH_NR_OPEN_DNA : 呼出原版 st-chatu8-dna 独立弹窗，并安全借调/归还已绑定事件的 #dna-tab
 * 5. 监听宿主智绘姬配置变更事件并通知内嵌阅读器实时刷新 (TH_NR_SYNC_ST)。
 *
 * 【AI 维护铁律】
 * - 热重载幂等性：脚本重跑或版本升级时必须先调用 hostWin.__TH_NR_CLEANUP__() 清理旧监听与旧版 iframe。
 * - DOM 借调必归还：借调 #dna-tab 到弹窗时，必须同时监听弹窗 class/style 变化与 body childList 卸载，
 *   确保弹窗无论通过隐藏还是 remove() 关闭，原版 #dna-tab 都能 100% 归还回 #st-chatu8-tab-dna。
 * ============================================================================ */
(() => {
  const BUNDLED_VERSION = '{{APP_VERSION}}';
  const OTA_REPO = '{{OTA_REPO}}';
  const OTA_BRANCH = '{{OTA_BRANCH}}';
  const hostWin = (() => {
    let cur = window;
    try {
      while (cur.parent && cur.parent !== cur) cur = cur.parent;
    } catch {}
    return cur;
  })();
  const hostDoc = hostWin.document;
  const FRAME_ID = 'th-novel-reader-frame';
  const MENU_BTN_ID = 'th-novel-reader-wand-btn';
  const OTA_BAR_ID = 'th-nr-ota-bar';
  const OTA_DB_NAME = 'th_novel_reader_ota_v1';
  const OTA_STORE_NAME = 'bundle';
  const OTA_KEY = 'wardrobe_latest';
  const HTML_B64 = '{{HTML_B64}}';

  // 若先前已有实例运行（如酒馆助手开关热重载或版本升级），先彻底清理旧实例
  try {
    if (typeof hostWin.__TH_NR_CLEANUP__ === 'function') {
      hostWin.__TH_NR_CLEANUP__();
    }
  } catch {}

  let disposed = false;
  let bundledHtmlCache = null;
  let activeVersion = HTML_B64 ? BUNDLED_VERSION : '0.0.0';
  let activeHtml = null;

  function decodeBundledHtml() {
    if (!HTML_B64) return '';
    if (bundledHtmlCache) return bundledHtmlCache;
    const bin = atob(HTML_B64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    bundledHtmlCache = new TextDecoder('utf-8').decode(bytes);
    return bundledHtmlCache;
  }

  function cmpVer(a, b) {
    const pa = String(a || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
    const pb = String(b || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const da = pa[i] || 0;
      const db = pb[i] || 0;
      if (da !== db) return da > db ? 1 : -1;
    }
    return 0;
  }

  function openOtaDb() {
    return new Promise((resolve, reject) => {
      try {
        if (!hostWin.indexedDB) return reject(new Error('no indexedDB'));
        const req = hostWin.indexedDB.open(OTA_DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(OTA_STORE_NAME)) {
            db.createObjectStore(OTA_STORE_NAME);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('idb open error'));
      } catch (e) {
        reject(e);
      }
    });
  }

  async function readOtaCache() {
    try {
      const db = await openOtaDb();
      return await new Promise((resolve) => {
        const tx = db.transaction(OTA_STORE_NAME, 'readonly');
        const req = tx.objectStore(OTA_STORE_NAME).get(OTA_KEY);
        req.onsuccess = () => { db.close(); resolve(req.result || null); };
        req.onerror = () => { db.close(); resolve(null); };
      });
    } catch {
      return null;
    }
  }

  async function writeOtaCache(record) {
    try {
      const db = await openOtaDb();
      await new Promise((resolve) => {
        const tx = db.transaction(OTA_STORE_NAME, 'readwrite');
        tx.objectStore(OTA_STORE_NAME).put(record, OTA_KEY);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); resolve(); };
      });
    } catch {}
  }

  async function sha256Hex(str) {
    try {
      const subtle = hostWin.crypto?.subtle || window.crypto?.subtle;
      if (!subtle) return '';
      const bytes = new TextEncoder().encode(str);
      const buf = await subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      return '';
    }
  }

  function buildMirrorUrls(relPath, bustCache = false) {
    if (!OTA_REPO) return [];
    const cleanPath = String(relPath || '').replace(/^\/+/, '');
    const qs = bustCache ? ('?t=' + Date.now()) : '';
    const br = OTA_BRANCH || 'main';
    return [
      'https://cdn.jsdelivr.net/gh/' + OTA_REPO + '@' + br + '/' + cleanPath + qs,
      'https://fastly.jsdelivr.net/gh/' + OTA_REPO + '@' + br + '/' + cleanPath + qs,
      'https://gcore.jsdelivr.net/gh/' + OTA_REPO + '@' + br + '/' + cleanPath + qs,
      'https://raw.githubusercontent.com/' + OTA_REPO + '/' + br + '/' + cleanPath + qs,
    ];
  }

  async function fetchFirstOk(urls, timeoutMs = 10000) {
    for (const url of urls) {
      if (disposed) return null;
      const ctrl = new AbortController();
      const timer = hostWin.setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await hostWin.fetch(url, { cache: 'no-store', signal: ctrl.signal });
        hostWin.clearTimeout(timer);
        if (res && res.ok) return await res.text();
      } catch {
        hostWin.clearTimeout(timer);
      }
    }
    return null;
  }

  function updateWandTitle() {
    const btn = hostDoc.getElementById(MENU_BTN_ID);
    if (btn) btn.title = '打开智绘小说阅读器 (v' + (activeVersion !== '0.0.0' ? activeVersion : BUNDLED_VERSION) + ')';
  }

  function removeOtaBar() {
    hostDoc.getElementById(OTA_BAR_ID)?.remove();
  }

  function showOtaReloadBar(newVer, changelog) {
    if (disposed || !hostDoc.body) return;
    removeOtaBar();
    const bar = hostDoc.createElement('div');
    bar.id = OTA_BAR_ID;
    bar.style.cssText = 'position:fixed!important;top:12px!important;left:50%!important;transform:translateX(-50%)!important;z-index:50002!important;display:flex!important;align-items:center!important;gap:10px!important;max-width:min(92vw,560px)!important;padding:10px 14px!important;border-radius:12px!important;background:#1e293b!important;color:#f8fafc!important;font-size:13px!important;box-shadow:0 8px 24px rgba(0,0,0,.35)!important;border:1px solid rgba(148,163,184,.35)!important;';
    const tip = changelog ? ('（' + String(changelog).slice(0, 42) + '）') : '';
    bar.innerHTML =
      '<span style="flex:1;line-height:1.4;">✨ 阅读器已后台更新至 <b>v' + newVer + '</b>' + tip + '</span>' +
      '<button type="button" data-ota-act="reload" style="flex-shrink:0;padding:5px 10px;border:none;border-radius:8px;background:#3b82f6;color:#fff;cursor:pointer;font-size:12px;font-weight:600;">立即重载</button>' +
      '<button type="button" data-ota-act="close" style="flex-shrink:0;padding:5px 8px;border:none;border-radius:8px;background:rgba(255,255,255,.12);color:#cbd5e1;cursor:pointer;font-size:12px;">稍后</button>';
    bar.addEventListener('click', (ev) => {
      const act = ev?.target?.getAttribute?.('data-ota-act');
      if (act === 'close') {
        removeOtaBar();
      } else if (act === 'reload') {
        removeOtaBar();
        const oldFrame = hostDoc.getElementById(FRAME_ID);
        if (oldFrame) oldFrame.remove();
        openReader();
      }
    });
    hostDoc.body.appendChild(bar);
  }

  let cacheInitPromise = null;
  let otaCheckPromise = null;

  function initCacheOnce() {
    if (cacheInitPromise) return cacheInitPromise;
    cacheInitPromise = (async () => {
      const cached = await readOtaCache();
      if (cached && typeof cached.html === 'string' && cached.html.length > 50000 && cached.version) {
        if (!HTML_B64 || cmpVer(cached.version, BUNDLED_VERSION) >= 0) {
          activeVersion = cached.version;
          activeHtml = cached.html;
          updateWandTitle();
          return;
        }
      }
      if (HTML_B64) {
        activeVersion = BUNDLED_VERSION;
        activeHtml = decodeBundledHtml();
        updateWandTitle();
      }
    })();
    return cacheInitPromise;
  }

  function checkAndAutoUpdate() {
    if (otaCheckPromise) return otaCheckPromise;
    otaCheckPromise = (async () => {
      await initCacheOnce();
      if (disposed || !OTA_REPO) return false;
      const verUrls = buildMirrorUrls('release/version.json', true);
      const verSettled = await Promise.allSettled(verUrls.map(async (u) => {
        const ctrl = new AbortController();
        const timer = hostWin.setTimeout(() => ctrl.abort(), 6000);
        try {
          const res = await hostWin.fetch(u, { cache: 'no-store', signal: ctrl.signal });
          hostWin.clearTimeout(timer);
          if (!res || !res.ok) return null;
          const obj = JSON.parse(await res.text());
          return (obj && obj.version && obj.file) ? obj : null;
        } catch {
          hostWin.clearTimeout(timer);
          return null;
        }
      }));
      if (disposed) return false;
      let remote = null;
      for (const s of verSettled) {
        if (s.status === 'fulfilled' && s.value) {
          if (!remote || cmpVer(s.value.version, remote.version) > 0) remote = s.value;
        }
      }
      if (!remote) return false;
      const remoteVer = String(remote?.version || '').trim();
      const remoteFile = String(remote?.file || '').trim();
      if (!remoteVer || !remoteFile) return false;
      if (activeHtml && cmpVer(remoteVer, activeVersion) <= 0) return false;

      const htmlText = await fetchFirstOk(buildMirrorUrls('release/' + remoteFile, false), 22000);
      if (!htmlText || disposed) return false;
      if (htmlText.length < 50000 || !/<html[\s>]/i.test(htmlText) || !/<\/html>/i.test(htmlText)) {
        return false;
      }
      if (remote.sha256) {
        const digest = await sha256Hex(htmlText);
        if (digest && digest.toLowerCase() !== String(remote.sha256).toLowerCase()) {
          console.warn('[智绘小说阅读器] 云端更新包 SHA-256 校验未通过，已跳过本次更新');
          return false;
        }
      }

      await writeOtaCache({
        version: remoteVer,
        html: htmlText,
        sha256: remote.sha256 || '',
        changelog: remote.changelog || '',
        cachedAt: Date.now(),
      });
      activeVersion = remoteVer;
      activeHtml = htmlText;
      updateWandTitle();

      const frame = hostDoc.getElementById(FRAME_ID);
      const isVisible = Boolean(frame && frame.style.display !== 'none');
      if (!frame) {
        hostWin.toastr?.success?.('智绘小说阅读器已自动更新至 v' + remoteVer);
      } else if (!isVisible) {
        // 阅读器当前处于隐藏状态，静默卸载旧 iframe，下次点开直接秒进新版
        frame.remove();
        hostWin.toastr?.success?.('智绘小说阅读器已自动更新至 v' + remoteVer);
      } else if (frame.dataset.nrVersion !== remoteVer) {
        // 正在阅读中，不强行打断，顶部弹出轻量一键重载条
        showOtaReloadBar(remoteVer, remote.changelog || '');
      }
      return true;
    })().catch(() => false);
    return otaCheckPromise;
  }

  async function openReader() {
    if (!hostDoc.body || disposed) return;
    // 打开阅读器时自动收起魔法棒菜单
    const menu = hostDoc.getElementById('extensionsMenu');
    if (menu && menu.style.display !== 'none') {
      menu.style.display = 'none';
    }
    await initCacheOnce();
    if (!activeHtml) {
      hostWin.toastr?.info?.('正在首次拉取智绘小说阅读器云端内核，请稍候...');
      await checkAndAutoUpdate();
    }
    if (!activeHtml) {
      hostWin.toastr?.error?.('未能获取阅读器内核，请检查网络或导入离线完整版 JSON');
      return;
    }

    let frame = hostDoc.getElementById(FRAME_ID);
    // 若残留了旧版本的 iframe，移除后按最新内核重建
    if (frame && frame.dataset.nrVersion !== activeVersion) {
      frame.remove();
      frame = null;
    }
    if (!frame) {
      removeOtaBar();
      frame = hostDoc.createElement('iframe');
      frame.id = FRAME_ID;
      frame.allow = 'clipboard-read; clipboard-write';
      frame.dataset.nrVersion = activeVersion;
      let initBg = '#f7f3eb';
      try {
        const cfgRaw = hostWin.localStorage?.getItem('st_novel_reader_config_v1');
        const t = cfgRaw ? JSON.parse(cfgRaw)?.theme : '';
        if (t === 'night') initBg = '#141518';
        else if (t === 'sepia') initBg = '#efe4cf';
        else if (t === 'sage') initBg = '#e4ede4';
      } catch {}
      frame.style.cssText = 'position:fixed!important;inset:0!important;width:100vw!important;height:100dvh!important;border:none!important;z-index:50000!important;background:' + initBg + '!important;display:block!important;';
      frame.srcdoc = activeHtml;
      hostDoc.body.appendChild(frame);
    } else {
      frame.style.setProperty('display', 'block', 'important');
      notifyStConfigSync();
      hostWin.setTimeout(notifyStConfigSync, 150);
    }
  }

  function closeReader() {
    const frame = hostDoc.getElementById(FRAME_ID);
    if (frame) frame.style.setProperty('display', 'none', 'important');
    removeOtaBar();
  }

  function mountWandMenuButton() {
    const menu = hostDoc.getElementById('extensionsMenu');
    if (!menu) return false;
    const existing = hostDoc.getElementById(MENU_BTN_ID);
    if (existing) existing.remove();
    const item = hostDoc.createElement('div');
    item.id = MENU_BTN_ID;
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.title = '打开智绘小说阅读器 (v' + (activeVersion !== '0.0.0' ? activeVersion : BUNDLED_VERSION) + ')';
    item.innerHTML = '<div class="fa-fw fa-solid fa-book-open extensionsMenuExtensionButton"></div><span>智绘小说阅读器</span>';
    item.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openReader();
    });
    menu.appendChild(item);
    return true;
  }

  let retryTimer = null;
  let retries = 0;
  function ensureWandButton() {
    if (mountWandMenuButton()) return;
    retryTimer = hostWin.setInterval(() => {
      retries++;
      if (mountWandMenuButton() || retries >= 30) {
        hostWin.clearInterval(retryTimer);
        retryTimer = null;
      }
    }, 500);
  }

  function disconnectDnaObservers() {
    try {
      if (hostWin.__TH_NR_DNA_MO__) {
        hostWin.__TH_NR_DNA_MO__.disconnect();
        hostWin.__TH_NR_DNA_MO__ = null;
      }
      if (hostWin.__TH_NR_DNA_BODY_MO__) {
        hostWin.__TH_NR_DNA_BODY_MO__.disconnect();
        hostWin.__TH_NR_DNA_BODY_MO__ = null;
      }
    } catch {}
  }

  function onMsg(ev) {
    if (ev?.data?.type === 'TH_NR_CLOSE') closeReader();
    if (ev?.data?.type === 'TH_NR_OPEN_DNA') {
      if (typeof hostWin.__ST_CHATU8_DNA_OPEN__ === 'function') {
        // 先检查智绘姬里是否已有绑定好事件的原版 #dna-tab（避免独立弹窗生成重复 ID 导致按钮点不动）
        const stTabHolder = hostDoc.getElementById('st-chatu8-tab-dna');
        const liveDnaTab = stTabHolder ? stTabHolder.querySelector('#dna-tab') : null;

        hostWin.__ST_CHATU8_DNA_OPEN__();

        const fixDnaModalLayout = () => {
          const mask = hostDoc.querySelector('.dna-standalone-mask');
          if (!mask) return;
          mask.style.setProperty('position', 'fixed', 'important');
          mask.style.setProperty('inset', '0', 'important');
          mask.style.setProperty('width', '100vw', 'important');
          mask.style.setProperty('height', '100dvh', 'important');
          mask.style.setProperty('display', 'flex', 'important');
          mask.style.setProperty('align-items', 'center', 'important');
          mask.style.setProperty('justify-content', 'center', 'important');
          mask.style.setProperty('padding', '10px', 'important');
          mask.style.setProperty('box-sizing', 'border-box', 'important');
          mask.style.setProperty('z-index', '100000', 'important');
          const box = mask.querySelector('.dna-standalone-box');
          if (box) {
            box.style.setProperty('position', 'relative', 'important');
            box.style.setProperty('display', 'flex', 'important');
            box.style.setProperty('flex-direction', 'column', 'important');
            box.style.setProperty('width', 'min(960px, 100%)', 'important');
            box.style.setProperty('height', '92dvh', 'important');
            box.style.setProperty('max-height', '92dvh', 'important');
            box.style.setProperty('overflow', 'hidden', 'important');
            box.style.setProperty('margin', '0', 'important');
          }
          const head = mask.querySelector('.dna-standalone-head');
          if (head) {
            head.style.setProperty('position', 'relative', 'important');
            head.style.setProperty('z-index', '5', 'important');
            head.style.setProperty('flex', '0 0 auto', 'important');
            head.style.setProperty('display', 'flex', 'important');
            head.style.setProperty('align-items', 'center', 'important');
            head.style.setProperty('justify-content', 'space-between', 'important');
          }
          const closeBtn = mask.querySelector('.dna-standalone-close');
          if (closeBtn) {
            closeBtn.textContent = '关闭 ×';
            closeBtn.style.setProperty('width', 'auto', 'important');
            closeBtn.style.setProperty('height', '32px', 'important');
            closeBtn.style.setProperty('padding', '0 12px', 'important');
            closeBtn.style.setProperty('font-size', '13px', 'important');
            closeBtn.style.setProperty('flex-shrink', '0', 'important');
          }
          const body = mask.querySelector('.dna-standalone-body');
          if (body) {
            body.style.setProperty('position', 'static', 'important');
            body.style.setProperty('inset', 'auto', 'important');
            body.style.setProperty('transform', 'none', 'important');
            body.style.setProperty('width', '100%', 'important');
            body.style.setProperty('height', 'auto', 'important');
            body.style.setProperty('max-height', 'none', 'important');
            body.style.setProperty('flex', '1 1 auto', 'important');
            body.style.setProperty('min-height', '0', 'important');
            body.style.setProperty('overflow-y', 'auto', 'important');
            body.style.setProperty('-webkit-overflow-scrolling', 'touch', 'important');
            body.style.setProperty('box-sizing', 'border-box', 'important');

            // 把已绑定好所有点击事件的原版 #dna-tab 借调进弹窗，替换掉未绑定事件的副本
            if (liveDnaTab && !body.contains(liveDnaTab)) {
              const dup = body.querySelector('#dna-tab');
              if (dup && dup !== liveDnaTab) dup.remove();
              body.appendChild(liveDnaTab);
              liveDnaTab.style.setProperty('display', 'block', 'important');
              const restoreTab = () => {
                const holder = hostDoc.getElementById('st-chatu8-tab-dna');
                const tabNow = body.querySelector('#dna-tab') || (liveDnaTab.parentElement !== holder ? liveDnaTab : null);
                if (holder && tabNow && !holder.contains(tabNow)) {
                  holder.appendChild(tabNow);
                }
                disconnectDnaObservers();
              };
              hostWin.__TH_NR_RESTORE_DNA_TAB__ = restoreTab;
              if (!mask.dataset.nrRestoreBound) {
                mask.dataset.nrRestoreBound = '1';
                if (closeBtn) closeBtn.addEventListener('click', restoreTab);
                mask.addEventListener('click', (me) => { if (me.target === mask) restoreTab(); });
              }
              try {
                disconnectDnaObservers();
                const mo = new hostWin.MutationObserver(() => {
                  if (!mask.isConnected || !mask.classList.contains('is-open') || mask.style.display === 'none') {
                    restoreTab();
                  }
                });
                mo.observe(mask, { attributes: true, attributeFilter: ['class', 'style'] });
                hostWin.__TH_NR_DNA_MO__ = mo;

                // 额外监听 body 子节点卸载，防止原扩展直接 mask.remove() 导致借调节点丢失
                if (hostDoc.body) {
                  const bodyMo = new hostWin.MutationObserver(() => {
                    if (!hostDoc.body.contains(mask)) restoreTab();
                  });
                  bodyMo.observe(hostDoc.body, { childList: true });
                  hostWin.__TH_NR_DNA_BODY_MO__ = bodyMo;
                }
              } catch {}
            }
          }
        };
        fixDnaModalLayout();
        hostWin.setTimeout(fixDnaModalLayout, 60);
      } else {
        hostWin.toastr?.warning?.('未检测到「角色 DNA 档案库 (st-chatu8-dna)」扩展，请先在酒馆扩展中启用');
      }
    }
  }

  function notifyStConfigSync() {
    try {
      const f = hostDoc.getElementById(FRAME_ID);
      if (f && f.contentWindow) f.contentWindow.postMessage({ type: 'TH_NR_SYNC_ST' }, '*');
    } catch {}
  }
  const onChatu8CfgUpdated = () => {
    notifyStConfigSync();
    hostWin.setTimeout(notifyStConfigSync, 200);
  };
  const onChatu8DomChange = (ev) => {
    try {
      if (ev?.target?.closest?.('#ch-settings-modal, #st-chatu8-settings')) {
        hostWin.setTimeout(notifyStConfigSync, 80);
        hostWin.setTimeout(notifyStConfigSync, 350);
      }
    } catch {}
  };
  hostDoc.addEventListener('st-chatu8-config-updated', onChatu8CfgUpdated);
  hostDoc.addEventListener('change', onChatu8DomChange, true);
  hostWin.addEventListener('message', onMsg);
  ensureWandButton();

  // 打开酒馆后立即在后台静默初始化缓存并检查云端自动更新
  initCacheOnce();
  const otaBootTimer = hostWin.setTimeout(() => { checkAndAutoUpdate(); }, 1500);

  const cleanup = () => {
    disposed = true;
    try {
      hostWin.clearTimeout(otaBootTimer);
      removeOtaBar();
      disconnectDnaObservers();
      if (typeof hostWin.__TH_NR_RESTORE_DNA_TAB__ === 'function') {
        hostWin.__TH_NR_RESTORE_DNA_TAB__();
        hostWin.__TH_NR_RESTORE_DNA_TAB__ = null;
      }
    } catch {}
    if (retryTimer) {
      hostWin.clearInterval(retryTimer);
      retryTimer = null;
    }
    hostWin.removeEventListener('message', onMsg);
    hostDoc.removeEventListener('st-chatu8-config-updated', onChatu8CfgUpdated);
    hostDoc.removeEventListener('change', onChatu8DomChange, true);
    hostDoc.getElementById(MENU_BTN_ID)?.remove();
    hostDoc.getElementById(FRAME_ID)?.remove();
    if (hostWin.__TH_NR_CLEANUP__ === cleanup) {
      hostWin.__TH_NR_CLEANUP__ = null;
    }
  };
  hostWin.__TH_NR_CLEANUP__ = cleanup;
  window.addEventListener('pagehide', cleanup);
  window.addEventListener('beforeunload', cleanup);
})();
