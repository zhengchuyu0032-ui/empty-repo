/* ============================================================================
 * [MODULE 04] 阅读器核心状态、书架/正文渲染、画廊/灯箱、角色与衣柜编辑 UI
 * ----------------------------------------------------------------------------
 * 【模块职责】
 * - 维护前端运行时状态 (state)，负责排版字体/主题同步、书架卡片渲染、章节正文与插图卡片局部刷新。
 * - 驱动当前章节双轨配图流程（DNA 自动提取 -> 楼层分镜 LLM -> 异步串行生图队列）。
 * - 管理全书插图画廊（全部/分章相册/生图队列）、多版本对比重绘灯箱、全书角色改名与 DNA/衣柜可视化编辑。
 *
 * 【AI 维护铁律】
 * - 视图切换：#view-shelf 与 #view-reader 仅通过 .view.active 控制显隐（切勿检查 .hidden）！
 * - 段落锚点：段落容器统一使用 data-para-idx="<0起序号>"，插图卡片使用 data-ill-id="<id>"。
 * - 多版本快照：任何重绘推入 versions 数组时，必须完整保存 basePrompt 与 characters 数组，
 *   否则 applyIllActiveVersion 会降级清空 characters，破坏 NovelAI V4/V5 多角色分区坐标！
 * ============================================================================ */
const state = {
  readerConfig: getReaderConfig(),
  books: [],
  currentBook: null,
  currentChapter: null,
  currentChapterIdx: 0,
  genAbort: null,
  lightboxIll: null,
  editingChars: [],
  editingOutfits: [],
};

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

let toastTimer = null;
function showToast(msg, ms = 2600) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function resolveImageUrl(imageId) {
  if (!imageId) return '';
  return imageId.startsWith('/') || imageId.startsWith('http') ? imageId : ('/' + imageId);
}

async function getBlobUrl(imageId) {
  return resolveImageUrl(imageId);
}

const READER_FONT_PRESETS = {
  system: { css: 'system-ui, -apple-system, BlinkMacSystemFont, "MiSans", "HarmonyOS Sans SC", "OPPO Sans", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif' },
  serif: { css: '"Noto Serif CJK SC", "Songti SC", "STSong", "SimSun", Georgia, serif' },
  kaiti: { css: '"LXGW WenKai TC", "Kaiti SC", "STKaiti", "KaiTi", "BiauKai", serif', webUrl: 'https://fonts.googleapis.com/css2?family=LXGW+WenKai+TC:wght@400;700&display=swap' },
  fangsong: { css: '"FangSong", "STFangsong", "FangSong_GB2312", "Noto Serif SC", serif', webUrl: 'https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400;600&display=swap' },
  'noto-serif': { css: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", serif', webUrl: 'https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400;600&display=swap' },
  'noto-sans': { css: '"Noto Sans SC", "Source Han Sans SC", "PingFang SC", sans-serif', webUrl: 'https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;600&display=swap' },
  'lxgw-wenkai': { css: '"LXGW WenKai TC", "Kaiti SC", "STKaiti", serif', webUrl: 'https://fonts.googleapis.com/css2?family=LXGW+WenKai+TC:wght@400;700&display=swap' },
  'zcool-xiaowei': { css: '"ZCOOL XiaoWei", "Songti SC", serif', webUrl: 'https://fonts.googleapis.com/css2?family=ZCOOL+XiaoWei&display=swap' },
  mono: { css: 'ui-monospace, "SFMono-Regular", "JetBrains Mono", "Cascadia Mono", Consolas, monospace' },
};
const _loadedWebFonts = new Set();
function ensureWebFontLoaded(key) {
  const preset = READER_FONT_PRESETS[key];
  if (!preset?.webUrl || _loadedWebFonts.has(preset.webUrl)) return;
  _loadedWebFonts.add(preset.webUrl);
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = preset.webUrl;
  document.head.appendChild(link);
}

function applyTypography() {
  const cfg = state.readerConfig;
  document.documentElement.setAttribute('data-theme', cfg.theme || 'paper');
  const fs = Number(cfg.fontSize || 18);
  const lh = Number(cfg.lineHeight || 1.85);
  const fontKey = READER_FONT_PRESETS[cfg.fontFamily] ? cfg.fontFamily : 'system';
  ensureWebFontLoaded(fontKey);
  const fontCss = READER_FONT_PRESETS[fontKey].css;
  document.documentElement.style.setProperty('--reader-font-size', fs + 'px');
  document.documentElement.style.setProperty('--reader-line-height', String(lh));
  document.documentElement.style.setProperty('--reader-font-family', fontCss);
  $('#val-fontsize').textContent = fs;
  $('#val-lineheight').textContent = lh.toFixed(2);
  if ($('#cfg-fontFamily')) $('#cfg-fontFamily').value = fontKey;
  if ($('#font-preview-box')) $('#font-preview-box').style.fontFamily = fontCss;
  $$('.swatch').forEach((b) => b.classList.toggle('active', b.dataset.themePick === (cfg.theme || 'paper')));
}

function patchReaderConfig(patch) {
  state.readerConfig = saveReaderConfig(patch);
  applyTypography();
  renderStSyncUI();
}

function populateSelect(sel, options, currentVal, followLabel) {
  sel.innerHTML = '';
  const opt0 = document.createElement('option');
  opt0.value = 'follow';
  opt0.textContent = followLabel;
  sel.appendChild(opt0);
  for (const o of options) {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    sel.appendChild(opt);
  }
  sel.value = currentVal || 'follow';
}

function renderStSyncUI() {
  const pill = $('#st-sync-pill');
  const pillText = $('#st-sync-text');
  const card = $('#st-live-card');
  const cfg = state.readerConfig;

  let summary = null, errMsg = '';
  try { summary = getPublicStSummary(); } catch (e) { errMsg = e.message; }

  if (!summary) {
    pill.className = 'sync-pill err';
    pillText.textContent = errMsg || '未检测到智绘姬';
    card.innerHTML = '<div style="color:var(--danger)">' + escapeHtml(errMsg) + '</div>';
    return;
  }

  const a = summary.active;
  const opts = summary.options;
  const effMode = cfg.mode && cfg.mode !== 'follow' ? cfg.mode : a.mode;
  const modeLabel = effMode === 'comfyui'
    ? ('ComfyUI · ' + (cfg.worker !== 'follow' ? cfg.worker : a.workerid))
    : ('NovelAI · ' + a.novelaimode);

  pill.className = 'sync-pill ok';
  pillText.textContent = '已直连智绘姬 · ' + modeLabel;

  card.innerHTML =
    '<div class="kv"><span class="k">酒馆当前渠道</span><span class="v">' + escapeHtml(({ comfyui: 'ComfyUI', novelai: 'NovelAI', sd: 'SD', runninghub: 'RunningHub', banana: 'Banana/Grok' })[a.mode] || a.mode || 'NovelAI') + '</span></div>' +
    '<div class="kv"><span class="k">NAI 模型 / 站点</span><span class="v">' + escapeHtml(a.novelaimode + ' (' + a.novelaisite + ')') + '</span></div>' +
    '<div class="kv"><span class="k">ComfyUI 工作流</span><span class="v">' + escapeHtml(a.workerid) + '</span></div>' +
    '<div class="kv"><span class="k">正文生图预设</span><span class="v">' + escapeHtml(a.context_profile) + '</span></div>' +
    '<div class="kv"><span class="k">角色/服装预设</span><span class="v">' + escapeHtml(a.char_design_context_profile) + '</span></div>' +
    '<div class="kv"><span class="k">DNA 提取预设</span><span class="v">' + escapeHtml(getDnaPresetInfo(getDnaRaw(), state.currentBook).activeName) + '</span></div>' +
    '<div class="kv"><span class="k">LLM 档案</span><span class="v">' + escapeHtml(a.llm_profile) + '</span></div>' +
    '<div class="kv"><span class="k">历史前文深度</span><span class="v">' + escapeHtml(a.llm_history_depth) + ' 章（全文不截断）</span></div>';

  $('#cfg-mode').value = cfg.mode || 'follow';
  populateSelect($('#cfg-contextProfile'), opts.contextProfiles.map((x) => ({ value: x.name, label: x.name + ' (' + x.entryCount + '条)' })), cfg.contextProfile, '跟随酒馆 (' + a.context_profile + ')');
  populateSelect($('#cfg-llmProfile'), opts.llmProfiles.map((x) => ({ value: x.name, label: x.name + ' · ' + x.model })), cfg.llmProfile, '跟随酒馆 (' + a.llm_profile + ')');
  populateSelect($('#cfg-yushe'), opts.yusheList.map((n) => ({ value: n, label: n })), cfg.yushe, '跟随酒馆 (' + (a.mode === 'comfyui' ? a.yusheid_comfyui : a.yusheid_novelai) + ')');
  populateSelect($('#cfg-worker'), opts.workerList.map((n) => ({ value: n, label: n })), cfg.worker, '跟随酒馆 (' + a.workerid + ')');
  $('#cfg-historyDepth').value = cfg.historyDepth === '' || cfg.historyDepth == null ? '' : cfg.historyDepth;
  $('#cfg-historyDepth').placeholder = '留空跟随酒馆（当前 ' + a.llm_history_depth + ' 章）';
  $('#cfg-maxFloorChars').value = String(cfg.maxFloorChars || 0);
  $('#cfg-useStCharacters').checked = Boolean(cfg.useStCharacters);
  // 同步角色 DNA 档案库状态（按书独立记忆 + 外部档案库）
  try {
    const dnaInfo = getDnaSummary();
    const effDna = getEffectiveDnaPrefs(state.currentBook);
    const statusEl = $('#dna-sync-status');
    const scopeSel = $('#cfg-dnaScope');
    if (statusEl) {
      if (!dnaInfo.installed) {
        statusEl.textContent = '未检测到 st-chatu8-dna 扩展（本书独立 DNA 档案仍可正常提取与使用）';
        statusEl.style.color = 'var(--ink-muted)';
      } else {
        const extTxt = '外部 ' + dnaInfo.scopes.length + ' 个库共 ' + dnaInfo.totalChars + ' 人' + (dnaInfo.ranobeCustomCount ? ' · 同人自定义 ' + dnaInfo.ranobeCustomCount + ' 条' : '');
        const bookIdForStatus = state.currentBook?.id;
        if (bookIdForStatus) {
          const cachedCnt = _dnaCache.has(bookIdForStatus) ? Object.keys(_dnaCache.get(bookIdForStatus)?.entries || {}).length : null;
          statusEl.textContent = '已检测到角色 DNA 档案库 · 本书 ' + (cachedCnt !== null ? cachedCnt : '…') + ' 人 · ' + extTxt;
          loadBookDna(bookIdForStatus).then((bd) => {
            const cnt = Object.keys(bd?.entries || {}).length;
            if (state.currentBook?.id === bookIdForStatus && statusEl) {
              statusEl.textContent = '已检测到角色 DNA 档案库 · 本书 ' + cnt + ' 人 · ' + extTxt;
            }
          }).catch(() => {});
        } else {
          statusEl.textContent = '已检测到角色 DNA 档案库 · ' + extTxt;
        }
        statusEl.style.color = 'var(--ok)';
      }
    }
    const presetSel = $('#cfg-dnaPreset');
    if (presetSel) {
      const pInfo = getDnaPresetInfo(getDnaRaw(), state.currentBook);
      const curPreset = effDna.dnaPreset || 'follow';
      presetSel.innerHTML =
        '<option value="follow">跟随 DNA 插件 (' + escapeHtml(pInfo.pluginActiveName) + ')</option>' +
        pInfo.allPresets.map((p) => '<option value="' + escapeHtml(p.name) + '">' + escapeHtml(p.name) + ' (' + p.entryCount + '条)</option>').join('');
      presetSel.value = [...presetSel.options].some((o) => o.value === curPreset) ? curPreset : 'follow';
    }
    if (scopeSel) {
      const curVal = effDna.dnaScope || 'all';
      scopeSel.innerHTML =
        '<option value="book_only">仅使用本书独立 DNA 档案（推荐）</option>' +
        '<option value="all">本书档案 + 合并全部外部 DNA 库（外部 ' + dnaInfo.totalChars + ' 人）</option>' +
        dnaInfo.scopes.map((s) => '<option value="' + escapeHtml(s.key) + '">本书档案 + ' + escapeHtml(s.label) + '（' + s.count + ' 人）</option>').join('');
      scopeSel.value = [...scopeSel.options].some((o) => o.value === curVal) ? curVal : 'all';
    }
    if ($('#cfg-dnaEnabled')) $('#cfg-dnaEnabled').checked = effDna.dnaEnabled;
    if ($('#cfg-dnaAutoExtract')) $('#cfg-dnaAutoExtract').checked = effDna.dnaAutoExtract;
    if ($('#cfg-dnaOutfitWardrobe')) $('#cfg-dnaOutfitWardrobe').checked = effDna.dnaOutfitWardrobe !== false;
    if ($('#cfg-dnaUseRanobe')) $('#cfg-dnaUseRanobe').checked = effDna.dnaUseRanobe;
    const everyN = effDna.dnaExtractEvery || 1;
    if ($('#cfg-dnaExtractEvery')) $('#cfg-dnaExtractEvery').value = String(everyN);
    if ($('#cfg-dnaExtractEvery-val')) {
      $('#cfg-dnaExtractEvery-val').textContent = everyN <= 1
        ? '每次 1 章（逐章提取）'
        : ('每次合并 ' + everyN + ' 章（如第 1–' + everyN + '、' + (1 + everyN) + '–' + (everyN * 2) + ' 章，不漏章）');
    }
    if ($('#wrap-dnaExtractEvery')) $('#wrap-dnaExtractEvery').style.opacity = '1';
  } catch {}


  $('#cfg-splitMode').value = cfg.splitMode || 'auto';
  $('#cfg-splitChars').value = String(cfg.splitChars || 3000);
  $('#wrap-splitChars').classList.toggle('hidden', (cfg.splitMode || 'auto') !== 'byChars');
}

const BOOK_COVER_PALETTES = [
  'linear-gradient(145deg, #6d2e2a 0%, #3d1816 100%)',
  'linear-gradient(145deg, #274359 0%, #162636 100%)',
  'linear-gradient(145deg, #2e5240 0%, #193025 100%)',
  'linear-gradient(145deg, #523b63 0%, #2c1e38 100%)',
  'linear-gradient(145deg, #6b4b2a 0%, #3b2714 100%)',
  'linear-gradient(145deg, #2d343d 0%, #171a20 100%)',
];
const _bookAutoCoverCache = new Map();

function hashBookTitle(str) {
  let h = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

async function resolveBookCoverUrl(b) {
  if (b.coverImageId) {
    if (/^https?:\/\//i.test(b.coverImageId)) return '/proxy/' + encodeURIComponent(b.coverImageId);
    return getBlobUrl(b.coverImageId);
  }
  if (_bookAutoCoverCache.has(b.id)) return _bookAutoCoverCache.get(b.id);
  if ((b.totalIllustrations || 0) > 0) {
    try {
      const artMap = await _loadBookArt(b.id);
      const keys = Object.keys(artMap || {}).sort((a, c) => Number(a) - Number(c));
      for (const k of keys) {
        const hit = (artMap[k]?.illustrations || []).find((x) => x?.imageId && x.status !== 'error');
        if (hit?.imageId) {
          const url = await getBlobUrl(hit.imageId);
          _bookAutoCoverCache.set(b.id, url);
          return url;
        }
      }
    } catch {}
  }
  return '';
}

function buildCoverHtml(b, coverUrl, pct, compact = false) {
  const palette = BOOK_COVER_PALETTES[hashBookTitle(b.title) % BOOK_COVER_PALETTES.length];
  const srcLabel = b.sourceType === 'legado' ? (b.sourceName || '书源') : 'TXT';
  const tlBadge = b.pinned ? '<span class="cover-badge-tl">置顶</span>' : (!compact ? ('<span class="cover-badge-tl">' + escapeHtml(srcLabel) + '</span>') : '');
  const trBadge = (!compact && (b.totalIllustrations || 0) > 0) ? ('<span class="cover-badge-tr">🎨 ' + b.totalIllustrations + '</span>') : '';
  const inner = coverUrl
    ? ('<img src="' + escapeHtml(coverUrl) + '" alt="' + escapeHtml(b.title) + '" loading="lazy" />')
    : ('<div class="book-cover-art" style="background:' + palette + ';"><div class="cover-art-title">' + escapeHtml(b.title) + '</div><div class="cover-art-foot">' + (b.chapterCount || 0) + ' 章</div></div>');
  return '<div class="book-cover-box">' + inner + tlBadge + trBadge +
    '<div class="cover-prog-track"><div class="cover-prog-fill" style="width:' + pct + '%"></div></div></div>';
}

function switchShelfTab(tab) {
  if (tab === 'studio') {
    openStandaloneStudioGallery();
    return;
  }
  const active = tab || 'books';
  $('#shelf-tab-books')?.classList.toggle('hidden', active !== 'books');
  $('#shelf-tab-discover')?.classList.toggle('hidden', active !== 'discover');
  $('#shelf-tab-sources')?.classList.toggle('hidden', active !== 'sources');
  $$('.shelf-tab-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.shelfTab === active));
  if (active === 'sources') { loadBookSources().then(() => renderSourceManager()); checkStCorsProxyStatus(); }
  if (active === 'discover') { loadBookSources().then(() => renderExploreSourcesList()); }
}

async function renderShelfBooks() {
  const books = state.books || [];
  const grid = $('#book-grid');
  const hero = $('#shelf-hero');
  const toolbar = $('#shelf-toolbar');
  const empty = $('#shelf-empty');
  if (!books.length) {
    grid.innerHTML = '';
    hero?.classList.add('hidden');
    toolbar?.classList.add('hidden');
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');
  toolbar?.classList.remove('hidden');

  const kw = String($('#shelf-search')?.value || '').trim().toLowerCase();
  const sortBy = $('#shelf-sort')?.value || state.readerConfig?.shelfSort || 'recent';
  const viewMode = state.readerConfig?.shelfViewMode || 'grid';
  grid.classList.toggle('list-mode', viewMode === 'list');
  if ($('#btn-shelf-view-mode')) {
    $('#btn-shelf-view-mode').textContent = viewMode === 'list' ? '⊞' : '☰';
    $('#btn-shelf-view-mode').title = viewMode === 'list' ? '切换到封面墙' : '切换到列表视图';
  }

  const coverEntries = await Promise.all(books.map(async (b) => [b.id, await resolveBookCoverUrl(b)]));
  const coverMap = new Map(coverEntries);

  // Hero: most recently read book (hidden while searching)
  if (hero) {
    if (kw) {
      hero.classList.add('hidden');
    } else {
      const latest = [...books].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
      if (latest) {
        const pct = latest.chapterCount > 0 ? Math.min(100, Math.round(((latest.currentChapter + 1) / latest.chapterCount) * 100)) : 0;
        const charsK = latest.totalChars >= 10000 ? ((latest.totalChars / 10000).toFixed(1) + ' 万字') : (latest.totalChars + ' 字');
        const chLabel = latest.currentChapterTitle || ('第 ' + (latest.currentChapter + 1) + ' 章');
        const srcText = latest.sourceType === 'legado' ? (latest.sourceName || '在线书源') : '本地 TXT';
        hero.dataset.openBook = latest.id;
        hero.innerHTML =
          '<div class="shelf-hero-cover">' + buildCoverHtml(latest, coverMap.get(latest.id) || '', pct, true) + '</div>' +
          '<div class="shelf-hero-body">' +
            '<div class="shelf-hero-top"><span class="hero-badge">继续阅读</span><span class="hero-src-tag">' + escapeHtml(srcText) + '</span></div>' +
            '<h2 class="shelf-hero-title">' + escapeHtml(latest.title) + '</h2>' +
            '<div class="shelf-hero-ch">' + escapeHtml(chLabel) + '</div>' +
            '<div class="shelf-hero-foot">' +
              '<div class="shelf-hero-prog">' +
                '<div class="progress-bar"><div class="progress-fill" style="width:' + pct + '%"></div></div>' +
                '<div class="shelf-hero-meta"><span>' + (latest.currentChapter + 1) + '/' + latest.chapterCount + ' 章 (' + pct + '%)</span><span>· ' + charsK + '</span>' + ((latest.totalIllustrations || 0) > 0 ? ('<span>· 🎨 ' + latest.totalIllustrations + '</span>') : '') + '</div>' +
              '</div>' +
              '<span class="shelf-hero-go">继续 →</span>' +
            '</div>' +
          '</div>';
        hero.classList.remove('hidden');
      }
    }
  }

  let filtered = books.filter((b) => !kw || String(b.title || '').toLowerCase().includes(kw));
  filtered.sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    if (sortBy === 'ills') return (b.totalIllustrations || 0) - (a.totalIllustrations || 0);
    if (sortBy === 'chars') return (b.totalChars || 0) - (a.totalChars || 0);
    if (sortBy === 'created') return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  if (!filtered.length) {
    grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;padding:30px 10px;"><p>未找到匹配「' + escapeHtml(kw) + '」的小说</p></div>';
    return;
  }

  if (viewMode === 'list') {
    grid.innerHTML = filtered.map((b) => {
      const pct = b.chapterCount > 0 ? Math.min(100, Math.round(((b.currentChapter + 1) / b.chapterCount) * 100)) : 0;
      const charsK = b.totalChars >= 10000 ? ((b.totalChars / 10000).toFixed(1) + ' 万字') : (b.totalChars + ' 字');
      return '<div class="book-row" data-open-book="' + escapeHtml(b.id) + '">' +
        '<div class="book-row-cover">' + buildCoverHtml(b, coverMap.get(b.id) || '', pct, true) + '</div>' +
        '<div class="book-row-body">' +
          '<div class="book-row-head"><h3 class="book-row-title">' + (b.pinned ? '📌 ' : '') + escapeHtml(b.title) + '</h3>' +
          '<button class="book-more-btn" data-book-menu="' + escapeHtml(b.id) + '" title="管理">⋯</button></div>' +
          '<div class="book-stats"><span class="stat-chip">' + b.chapterCount + ' 章 · ' + charsK + '</span>' +
          '<span class="stat-chip accent">插图 ' + (b.totalIllustrations || 0) + '</span>' +
          (b.characterCount ? '<span class="stat-chip">角色 ' + b.characterCount + '</span>' : '') + '</div>' +
          '<div class="progress-bar"><div class="progress-fill" style="width:' + pct + '%"></div></div>' +
          '<div class="book-stats"><span>读至第 ' + (b.currentChapter + 1) + ' / ' + b.chapterCount + ' 章 (' + pct + '%)</span></div>' +
        '</div></div>';
    }).join('');
    return;
  }

  grid.innerHTML = filtered.map((b) => {
    const pct = b.chapterCount > 0 ? Math.min(100, Math.round(((b.currentChapter + 1) / b.chapterCount) * 100)) : 0;
    return '<div class="book-tile" data-open-book="' + escapeHtml(b.id) + '">' +
      buildCoverHtml(b, coverMap.get(b.id) || '', pct, false) +
      '<div class="book-tile-info">' +
        '<div class="book-tile-title-row"><h3 class="book-tile-title">' + escapeHtml(b.title) + '</h3>' +
        '<button class="book-more-btn" data-book-menu="' + escapeHtml(b.id) + '" title="管理">⋯</button></div>' +
        '<div class="book-tile-sub">第 ' + (b.currentChapter + 1) + '/' + b.chapterCount + ' 章 · ' + pct + '%</div>' +
      '</div></div>';
  }).join('');
}

let _sheetBookId = null;
function openBookActionSheet(bookId) {
  const b = (state.books || []).find((x) => x.id === bookId);
  if (!b) return;
  _sheetBookId = bookId;
  $('#book-sheet-title').textContent = b.title || '管理书籍';
  $('#btn-sheet-pin').textContent = b.pinned ? '📌 取消置顶' : '📌 置顶到书架最前';
  $('#modal-book-sheet').classList.remove('hidden');
}

async function loadBooks() {
  state.books = await listBooks();
  await renderShelfBooks();
}

async function importNovelFile(file) {
  if (!file) return;
  if (/\.epub$/i.test(file.name) || String(file.type || '').toLowerCase() === 'application/epub+zip') {
    return importEpubFile(file);
  }
  return importTxtFile(file);
}

async function importEpubFile(file) {
  if (!file) return;
  showToast('正在解包 EPUB「' + file.name + '」...', 8000);
  try {
    const ab = await file.arrayBuffer();
    const fallbackTitle = file.name.replace(/\.epub$/i, '').trim() || '未命名轻小说';
    const parsed = await parseEpubArrayBuffer(ab, fallbackTitle);

    // 收集去重后的全部图片路径（封面 + 各章原书插画）
    const uniqueZipPaths = [];
    const seenPath = new Set();
    const addPath = (p) => {
      if (p && !seenPath.has(p)) { seenPath.add(p); uniqueZipPaths.push(p); }
    };
    addPath(parsed.coverZipPath);
    for (const ch of parsed.chapters) {
      for (const im of ch.epubImages || []) addPath(im.zipPath);
    }

    // 先创建空艺术映射的书籍拿到稳定 bookId，用于落盘保存原书插画到酒馆硬盘
    const meta = await createBook({
      title: parsed.title,
      author: parsed.author,
      sourceType: 'epub',
      chapters: parsed.chapters,
    });

    const uploadedByZipPath = new Map();
    const now = new Date().toISOString();
    const totalImgs = uniqueZipPaths.length;

    if (totalImgs > 0) {
      let doneImgs = 0;
      const CONC = 3;
      const worker = async (zipPath) => {
        try {
          const bytes = await parsed.archive.readBytes(zipPath);
          if (!bytes || bytes.length < 128) return;
          const mime = _guessImageMimeByPath(zipPath, bytes);
          const blob = new Blob([bytes], { type: mime });
          const imageId = await saveImageBlob(meta.id, blob);
          uploadedByZipPath.set(zipPath, imageId);
        } catch (e) {
          console.warn('[EPUB导入] 插画保存跳过:', zipPath, e);
        } finally {
          doneImgs++;
          if (doneImgs === totalImgs || doneImgs % 3 === 0) {
            showToast('正在保存原书插画 (' + doneImgs + '/' + totalImgs + ')...', 6000);
          }
        }
      };
      for (let i = 0; i < uniqueZipPaths.length; i += CONC) {
        await Promise.all(uniqueZipPaths.slice(i, i + CONC).map(worker));
      }
    }

    // 组装各章原书插画记录并持久化
    const artObj = {};
    let savedIllCount = 0;
    for (const ch of parsed.chapters) {
      const ills = [];
      let chSeq = 0;
      for (const im of ch.epubImages || []) {
        const imageId = uploadedByZipPath.get(im.zipPath);
        if (!imageId) continue;
        chSeq++;
        savedIllCount++;
        ills.push({
          id: 'epub_ill_' + ch.index + '_' + chSeq + '_' + Math.random().toString(36).slice(2, 6),
          paragraphIndex: Number.isInteger(im.paragraphIndex) ? im.paragraphIndex : -1,
          title: im.alt || ('原书插画 ' + chSeq),
          status: 'done',
          source: 'epub',
          imageId,
          genMeta: { backend: 'epub' },
          versions: [{
            imageId,
            genMeta: { backend: 'epub' },
            prompt: '',
            createdAt: now,
          }],
          activeVersion: 0,
          createdAt: now,
        });
      }
      if (ills.length) {
        artObj[String(ch.index)] = {
          illustrations: ills,
          ledger: '',
          lastLlmRaw: '',
          updatedAt: now,
        };
      }
    }

    if (savedIllCount > 0 || (parsed.coverZipPath && uploadedByZipPath.has(parsed.coverZipPath))) {
      await _uploadJsonFile('nr_' + meta.id + '_art.json', artObj);
      _artCache.set(meta.id, artObj);
      meta.coverImageId = (parsed.coverZipPath && uploadedByZipPath.get(parsed.coverZipPath)) || '';
      meta.chapters = (meta.chapters || []).map((c) => {
        const cnt = (artObj[String(c.index)]?.illustrations || []).length;
        return { ...c, illustrationCount: cnt };
      });
      meta.totalIllustrations = savedIllCount;
      await saveBookMeta(meta);
    }

    showToast('EPUB 导入成功：共 ' + meta.chapterCount + ' 章，保留原书插画 ' + savedIllCount + ' 张', 3600);
    await loadBooks();
    await openBook(meta.id);
  } catch (err) {
    showToast('EPUB 导入失败: ' + (err?.message || err), 4500);
  }
}

async function importTxtFile(file) {
  if (!file) return;
  showToast('正在解析「' + file.name + '」...', 6000);
  try {
    const text = decodeTxtArrayBuffer(await file.arrayBuffer());
    if (!text.trim()) throw new Error('文本内容为空');
    const title = file.name.replace(/\.txt$/i, '').trim() || '未命名小说';
    const cfg = state.readerConfig || {};
    const meta = await createBook(parseNovelTxt(text, title, { splitMode: cfg.splitMode, splitChars: cfg.splitChars }));
    showToast('导入成功：共识别 ' + meta.chapterCount + ' 章');
    await loadBooks();
    await openBook(meta.id);
  } catch (err) {
    showToast('导入失败: ' + err.message, 4000);
  }
}

function switchView(id) {
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === id));
}

async function openBook(bookId) {
  state.currentBook = await getBookMeta(bookId);
  $('#reader-book-title').textContent = state.currentBook.title;
  $('#toc-source-actions')?.classList.toggle('hidden', state.currentBook?.sourceType !== 'legado');
  switchView('view-reader');
  renderToc();
  await openChapter(state.currentBook.currentChapter || 0);
}

async function openChapter(idx) {
  const book = state.currentBook;
  if (!book) return;
  const clamped = Math.max(0, Math.min(book.chapterCount - 1, idx));
  if (book.sourceType === 'legado') {
    const list = await _loadBookContent(book.id);
    if (list[clamped]?.sourceUrl && (!list[clamped].paragraphs || !list[clamped].paragraphs.length)) {
      $('#chapter-title').textContent = list[clamped].title || ('第 ' + (clamped + 1) + ' 章');
      $('#chapter-body').innerHTML = '<div class="ill-placeholder" style="margin:30px 0;"><span class="spinner"></span><span>正在从书源拉取本章正文...</span></div>';
    }
  }
  let ch;
  try {
    ch = await getChapter(book.id, clamped);
  } catch (err) {
    $('#chapter-body').innerHTML = '<div class="ill-placeholder error" style="margin:30px 0;"><div>拉取章节失败</div><div class="ill-err-msg">' + escapeHtml(err?.message || '未知错误') + '</div><button class="primary-btn compact" onclick="openChapter(' + clamped + ')">重试拉取</button></div>';
    showToast('拉取章节失败：' + (err?.message || err), 4000);
    return;
  }
  let sanitizedStale = false;
  for (const ill of ch.illustrations || []) {
    if (!ill || (ill.status !== 'generating' && ill.status !== 'queued')) continue;
    const eff = resolveLiveOrSanitizedIllStatus(book.id, clamped, ill);
    if (eff !== 'generating' && eff !== 'queued') {
      ill.status = eff;
      sanitizedStale = true;
    }
  }
  if (sanitizedStale) {
    saveChapter(book.id, clamped, ch).catch(() => {});
  }
  state.currentChapter = ch;
  state.currentChapterIdx = clamped;
  if (typeof _tocCacheRunning !== 'undefined' && !_tocCacheRunning) {
    $('#toc-cache-panel')?.classList.add('hidden');
    if (typeof syncTocCacheRangeInputs === 'function') syncTocCacheRangeInputs('default');
  }
  book.currentChapter = clamped;
  patchBookMeta(book.id, (m) => { m.currentChapter = clamped; }).catch(() => {});

  $('#reader-ch-subtitle').textContent = '第 ' + (clamped + 1) + ' / ' + book.chapterCount + ' 章 · ' + ch.title;
  $('#chapter-title').textContent = ch.title;
  $('#chapter-ledger-badge').classList.toggle('hidden', !ch.ledger);

  const atStart = clamped <= 0;
  const atEnd = clamped >= book.chapterCount - 1;
  $('#btn-prev-ch').disabled = atStart;
  $('#btn-end-prev').disabled = atStart;
  $('#btn-next-ch').disabled = atEnd;
  $('#btn-end-next').disabled = atEnd;

  await renderChapterBody();
  let restoredPara = false;
  try {
    const savedRaw = localStorage.getItem('st_nr_scroll_' + book.id);
    if (savedRaw) {
      const sp = JSON.parse(savedRaw);
      if (sp && Number(sp.chIdx) === clamped && Number(sp.paraIdx) > 0) {
        const targetEl = $('#chapter-body .para-wrap[data-para-idx="' + Number(sp.paraIdx) + '"]');
        if (targetEl) {
          targetEl.scrollIntoView({ block: 'start', behavior: 'instant' });
          restoredPara = true;
        }
      }
    }
  } catch {}
  if (!restoredPara) window.scrollTo({ top: 0, behavior: 'instant' });
  renderToc($('#toc-search').value);

}

function getPendingIllustrationsInChapter(ch) {
  const curBookId = state.currentBook?.id || '';
  const curChIdx = state.currentChapterIdx;
  return (ch?.illustrations || []).filter((ill) => {
    if (!ill) return false;
    const eff = resolveLiveOrSanitizedIllStatus(curBookId, curChIdx, ill);
    return (!ill.imageId || eff === 'error') && eff !== 'generating' && eff !== 'queued';
  });
}

function isCurrentChapterAutoDrawing() {
  const curBookId = state.currentBook?.id;
  const curChIdx = state.currentChapterIdx;
  if (!curBookId || curChIdx == null || curChIdx < 0) return false;
  if (state.genAbort && state.genTarget?.bookId === curBookId && state.genTarget?.chIdx === curChIdx) return true;
  if (preloadMgr.imgRunning && preloadMgr.bookId === curBookId &&
    (preloadMgr.currentImgChapter === curChIdx ||
      (preloadMgr.imgQueue || []).some((t) => t && t.bookId === curBookId && t.chapterIdx === curChIdx))) {
    return true;
  }
  return false;
}

function updateChapterPendingBar() {
  if (!state.genAbort && !$('#btn-extract-ch-dna')?.disabled) {
    $('#gen-banner')?.classList.add('hidden');
  }
  const bar = $('#chapter-pending-bar');
  const txt = $('#chapter-pending-text');
  const btn = $('#btn-retry-all-pending');
  if (!bar || !txt || !btn) return;
  const ch = state.currentChapter;
  if (!ch || !(ch.illustrations || []).length) {
    bar.classList.add('hidden');
    return;
  }
  const pending = getPendingIllustrationsInChapter(ch);
  const errored = pending.filter((ill) => ill.status === 'error');
  const curBookId = state.currentBook?.id || '';
  const curChIdx = state.currentChapterIdx;
  const active = (ch.illustrations || []).filter((ill) => {
    if (!ill) return false;
    const eff = resolveLiveOrSanitizedIllStatus(curBookId, curChIdx, ill);
    return eff === 'generating' || eff === 'queued';
  });
  const autoDrawing = isCurrentChapterAutoDrawing();
  if (autoDrawing) {
    if (errored.length > 0) {
      bar.classList.remove('hidden');
      txt.textContent = '⚠️ 本章有 ' + errored.length + ' 张插图生成失败（其余仍在自动绘制中）';
      btn.disabled = false;
      btn.textContent = '一键补画失败 (' + errored.length + ')';
    } else {
      bar.classList.add('hidden');
    }
    return;
  }
  if (pending.length > 0) {
    bar.classList.remove('hidden');
    txt.textContent = '🎨 本章还有 ' + pending.length + ' 张插图未生成' + (active.length ? ('（' + active.length + ' 张绘制/排队中）') : '');
    btn.disabled = false;
    btn.textContent = '一键补画全部 (' + pending.length + ')';
  } else if (active.length > 0) {
    bar.classList.remove('hidden');
    txt.textContent = '⏳ 本章插图正在按队列绘制中（剩余 ' + active.length + ' 张）...';
    btn.disabled = true;
    btn.textContent = '绘制中...';
  } else {
    bar.classList.add('hidden');
  }
}

async function retryAllPendingIllustrations() {
  const ch = state.currentChapter;
  if (!ch || !state.currentBook) return;
  const allPending = getPendingIllustrationsInChapter(ch);
  const targets = isCurrentChapterAutoDrawing()
    ? allPending.filter((ill) => ill.status === 'error')
    : allPending;
  if (!targets.length) {
    showToast('本章没有需要补画的插图', 2200);
    return;
  }
  showToast('已将本章 ' + targets.length + ' 张未生成插图加入串行队列，将依次绘制', 2800);
  for (const ill of targets) {
    retrySingleIllustration(ill.id);
  }
}

function getReaderScrollEl() {
  const rv = $('#view-reader');
  if (rv && rv.scrollHeight > rv.clientHeight + 2) return rv;
  return document.scrollingElement || document.documentElement;
}

function captureReaderScrollAnchor() {
  const body = $('#chapter-body');
  if (!body || !body.children.length) return null;
  const scrollEl = getReaderScrollEl();
  const topBound = 64;
  const nodes = body.querySelectorAll('.para-wrap[data-para-idx], figure.ill-card[data-ill-id]');
  let best = null;
  for (const el of nodes) {
    const r = el.getBoundingClientRect();
    if (r.bottom >= topBound) {
      best = el;
      break;
    }
  }
  if (!best) return { scrollEl, scrollTop: scrollEl.scrollTop, type: 'raw' };
  const isPara = best.classList.contains('para-wrap');
  return {
    scrollEl,
    scrollTop: scrollEl.scrollTop,
    type: isPara ? 'para' : 'ill',
    key: isPara ? best.dataset.paraIdx : best.dataset.illId,
    top: best.getBoundingClientRect().top,
  };
}

function restoreReaderScrollAnchor(anchor) {
  if (!anchor) return;
  const body = $('#chapter-body');
  const scrollEl = anchor.scrollEl || getReaderScrollEl();
  if (anchor.type === 'para' && body) {
    const el = body.querySelector('.para-wrap[data-para-idx="' + anchor.key + '"]');
    if (el) {
      const delta = el.getBoundingClientRect().top - anchor.top;
      if (Math.abs(delta) > 1) scrollEl.scrollTop += delta;
      return;
    }
  } else if (anchor.type === 'ill' && body) {
    const el = body.querySelector('figure.ill-card[data-ill-id="' + CSS.escape(anchor.key) + '"]');
    if (el) {
      const delta = el.getBoundingClientRect().top - anchor.top;
      if (Math.abs(delta) > 1) scrollEl.scrollTop += delta;
      return;
    }
  }
  scrollEl.scrollTop = anchor.scrollTop;
}

function renderSingleIllCardHtml(ill) {
  const vers = ensureIllVersions(ill);
  const activeIdx = vers.length ? Math.min(Math.max(0, ill.activeVersion || 0), vers.length - 1) : 0;
  const url = resolveImageUrl(ill.imageId);
  const curBookId = state.currentBook?.id || '';
  const curChIdx = state.currentChapterIdx;
  const effStatus = resolveLiveOrSanitizedIllStatus(curBookId, curChIdx, ill);

  const hasImg = Boolean(url) && effStatus !== 'error';
  const isRedrawing = Boolean(url) && (effStatus === 'generating' || effStatus === 'queued');
  const isEpubOrig = ill.source === 'epub' || ill.genMeta?.backend === 'epub';
  const w = ill.genMeta?.width || ill.size?.width || 0;
  const h = ill.genMeta?.height || ill.size?.height || 0;
  const ratioStyle = (w > 0 && h > 0) ? (' style="aspect-ratio:' + w + '/' + h + ';"') : '';
  const tag = isEpubOrig
    ? (w && h ? ('原书插画 · ' + w + '×' + h) : '原书插画')
    : (ill.genMeta?.backend === 'comfyui'
      ? ('ComfyUI · ' + ill.genMeta.width + '×' + ill.genMeta.height)
      : (ill.genMeta?.width ? ('NovelAI · ' + ill.genMeta.width + '×' + ill.genMeta.height) : ''));
  let mediaHtml = '';
  if (isRedrawing) {
    const ovTxt = effStatus === 'queued' ? '排队等待重画...' : '正在重画新版本...';
    mediaHtml = '<div class="ill-media-wrap"><img src="' + escapeHtml(url) + '" alt="' + escapeHtml(ill.title) + '"' + ratioStyle + ' loading="lazy" /><div class="ill-redraw-overlay"><span class="spinner"></span><span>' + ovTxt + '</span></div></div>';
  } else if (hasImg) {
    mediaHtml = '<img src="' + escapeHtml(url) + '" alt="' + escapeHtml(ill.title) + '"' + ratioStyle + ' loading="lazy" data-open-lb="' + escapeHtml(ill.id) + '" />';
  } else if (effStatus === 'queued') {
    mediaHtml = '<div class="ill-placeholder"><span class="spinner"></span><span>已加入生图队列，等待上一张完成...</span></div>';
  } else if (effStatus === 'generating') {
    mediaHtml = '<div class="ill-placeholder"><span class="spinner"></span><span>正在绘制「' + escapeHtml(ill.title || '插图') + '」...</span></div>';
  } else if (effStatus === 'error') {
    mediaHtml = '<div class="ill-placeholder error"><div>生成失败</div><div class="ill-err-msg">' + escapeHtml(ill.error || '未知错误') + '</div><button class="primary-btn compact" data-retry-ill="' + escapeHtml(ill.id) + '">点击重试</button></div>';
  } else {
    mediaHtml = '<div class="ill-placeholder"><span>待生成「' + escapeHtml(ill.title || '插图') + '」</span><button class="outline-btn" data-retry-ill="' + escapeHtml(ill.id) + '">立即生成</button></div>';
  }
  const verNavHtml = vers.length > 1
    ? ('<span class="ill-ver-nav"><button class="ill-ver-btn" data-ill-ver-prev="' + escapeHtml(ill.id) + '" title="上一版">‹</button><span class="ill-ver-count">' + (activeIdx + 1) + '/' + vers.length + '</span><button class="ill-ver-btn" data-ill-ver-next="' + escapeHtml(ill.id) + '" title="下一版">›</button></span>')
    : '';
  return '<figure class="ill-card" data-ill-id="' + escapeHtml(ill.id) + '">' +
    mediaHtml +
    '<figcaption class="ill-caption"><span class="ill-caption-title">' + escapeHtml(ill.title || '章节插图') + '</span>' +
    '<span class="ill-cap-actions">' +
    verNavHtml +
    (tag ? '<span class="ill-caption-tag">' + escapeHtml(tag) + '</span>' : '') +
    (isEpubOrig ? '' : ('<button class="ill-retry-btn" data-retry-ill="' + escapeHtml(ill.id) + '" ' + ((effStatus === 'generating' || effStatus === 'queued') ? 'disabled' : '') + '>' + (isRedrawing ? (effStatus === 'queued' ? '排队中...' : '重画中...') : (hasImg ? '重画' : (effStatus === 'queued' ? '排队中...' : (effStatus === 'generating' ? '绘图中...' : '重试')))) + '</button>')) +
    '</span></figcaption></figure>';
}

async function patchIllCardInDom(ill) {
  if (!ill || !ill.id) return false;
  const body = $('#chapter-body');
  if (!body) return false;
  const existing = body.querySelector('figure.ill-card[data-ill-id="' + CSS.escape(ill.id) + '"]');
  if (!existing) return false;
  if (ill.imageId) await getBlobUrl(ill.imageId);
  const anchor = captureReaderScrollAnchor();
  const tpl = document.createElement('template');
  tpl.innerHTML = renderSingleIllCardHtml(ill).trim();
  const nextEl = tpl.content.firstElementChild;
  if (nextEl) existing.replaceWith(nextEl);
  restoreReaderScrollAnchor(anchor);
  updateChapterPendingBar();
  return true;
}

async function renderChapterBody() {
  const ch = state.currentChapter;
  const body = $('#chapter-body');
  if (!ch || !body) return;
  updateChapterPendingBar();

  const curChKey = (state.currentBook?.id || '') + ':' + String(state.currentChapterIdx);
  const isSameChapter = body.dataset.renderedChKey === curChKey;
  const anchor = isSameChapter ? captureReaderScrollAnchor() : null;

  const topIlls = [];
  const illsByPara = new Map();
  const paras = ch.paragraphs || [];
  for (const ill of ch.illustrations || []) {
    const rawIdx = Number(ill.paragraphIndex ?? 0);
    if (rawIdx < 0 || paras.length === 0) {
      topIlls.push(ill);
    } else {
      const pIdx = Math.max(0, Math.min(paras.length - 1, rawIdx));
      if (!illsByPara.has(pIdx)) illsByPara.set(pIdx, []);
      illsByPara.get(pIdx).push(ill);
    }
    if (ill.imageId) await getBlobUrl(ill.imageId);
  }

  const topHtml = topIlls.map((ill) => renderSingleIllCardHtml(ill)).join('');
  const paraHtml = paras.map((p, idx) => {
    const attached = illsByPara.get(idx) || [];
    const illHtml = attached.map((ill) => renderSingleIllCardHtml(ill)).join('');
    return '<div class="para-wrap" data-para-idx="' + idx + '"><p class="para-text">' + escapeHtml(p) + '</p></div>' + illHtml;
  }).join('');
  body.innerHTML = topHtml + paraHtml;
  body.dataset.renderedChKey = curChKey;

  if (anchor) restoreReaderScrollAnchor(anchor);
  $('#chapter-meta-info').textContent = '约 ' + ch.charCount + ' 字 · 已有 ' + (ch.illustrations || []).length + ' 张插图';
}

function renderToc(filter = '') {
  const book = state.currentBook;
  if (!book) return;
  const kw = filter.trim().toLowerCase();
  const items = (book.chapters || []).filter((c) => !kw || c.title.toLowerCase().includes(kw));
  $('#toc-list').innerHTML = items.map((c) =>
    '<button class="toc-item ' + (c.index === state.currentChapterIdx ? 'active' : '') + '" data-jump-ch="' + c.index + '">' +
    '<span>' + escapeHtml(c.title) + '</span>' +
    (c.illustrationCount ? '<span class="toc-ill-badge">插图 ' + c.illustrationCount + '</span>' : '') + '</button>'
  ).join('');
}

async function buildPreviousChaptersContext(bookId, chapterIndex, depth) {
  if (depth <= 0 || chapterIndex <= 0) return { historyText: '', prevLedger: '', prevPrevLedger: '' };
  const start = Math.max(0, chapterIndex - depth);
  const parts = [];
  let prevLedger = '', prevPrevLedger = '';
  for (let i = start; i < chapterIndex; i++) {
    try {
      const ch = await getChapter(bookId, i);
      parts.push('【' + ch.title + '】\n' + (ch.paragraphs || []).join('\n'));
      if (i === chapterIndex - 1 && ch.ledger) prevLedger = ch.ledger;
      if (i === chapterIndex - 2 && ch.ledger) prevPrevLedger = ch.ledger;
    } catch {}
  }
  return { historyText: parts.join('\n\n'), prevLedger, prevPrevLedger };
}

function switchDblTab(tab) {
  $('#tab-ill-mode').classList.toggle('active', tab === 'illustrate');
  $('#tab-design-mode').classList.toggle('active', tab === 'design');
  $('#panel-dbl-illustrate').classList.toggle('hidden', tab !== 'illustrate');
  $('#panel-dbl-design').classList.toggle('hidden', tab !== 'design');
}

function openIllustrateModal() {
  if (!state.currentBook || !state.currentChapter) return;
  let summary = null;
  try { summary = getPublicStSummary(); } catch {}
  const a = summary?.active;
  const cfg = state.readerConfig;
  const mode = cfg.mode && cfg.mode !== 'follow' ? cfg.mode : a?.mode || 'novelai';
  const preset = cfg.contextProfile && cfg.contextProfile !== 'follow' ? cfg.contextProfile : a?.context_profile || '默认';
  const designPreset = a?.char_design_context_profile || '';
  if ($('#ill-chapter-count')) $('#ill-chapter-count').value = String(Math.max(1, Math.min(999, Math.floor(Number(cfg.batchChapterCount) || 1))));
  if ($('#ill-llm-concurrency')) $('#ill-llm-concurrency').value = String(Math.max(1, Math.min(5, Math.floor(Number(cfg.llmConcurrency) || 1))));
  $('#design-result-box').classList.add('hidden');
  $('#design-result-box').innerHTML = '';
  switchDblTab('illustrate');
  $('#modal-illustrate').classList.remove('hidden');
}

async function startChapterIllustration() {
  const book = state.currentBook;
  const chIdx = state.currentChapterIdx;
  const ch = state.currentChapter;
  const syncLiveChapterUI = async (targetRec = null) => {
    if (state.currentBook?.id === book.id && state.currentChapterIdx === chIdx) {
      state.currentChapter = ch;
      if (targetRec && await patchIllCardInDom(targetRec)) return;
      await renderChapterBody();
    }
  };
  const userDemand = $('#ill-user-demand').value.trim();
  const clearExisting = $('#ill-clear-existing').checked;
  const batchChapterCount = Math.max(1, Math.min(999, Math.floor(Number($('#ill-chapter-count')?.value) || 1)));
  const llmConcurrency = Math.max(1, Math.min(5, Math.floor(Number($('#ill-llm-concurrency')?.value) || state.readerConfig?.llmConcurrency || 1)));
  patchReaderConfig({ batchChapterCount, llmConcurrency });
  $('#modal-illustrate').classList.add('hidden');

  if (preloadMgr.bookId && preloadMgr.bookId !== book.id) {
    stopClientPreload(false);
  } else {
    preloadMgr.llmQueue = (preloadMgr.llmQueue || []).filter((t) => !(t && t.bookId === book.id && t.chapterIdx === chIdx));
    preloadMgr.imgQueue = (preloadMgr.imgQueue || []).filter((t) => !(t && t.bookId === book.id && t.chapterIdx === chIdx));
    if (clearExisting && preloadMgr.bookId === book.id && (preloadMgr.currentLlmChapter === chIdx || preloadMgr.currentImgChapter === chIdx)) {
      stopClientPreload(false);
    }
  }
  if (state.genAbort) state.genAbort.abort();
  const myAbort = new AbortController();
  state.genAbort = myAbort;
  state.genTarget = { bookId: book.id, chIdx };

  const banner = $('#gen-banner');
  const bannerText = $('#gen-banner-text');
  const fill = $('#gen-progress-fill');
  banner.classList.remove('hidden');
  bannerText.textContent = '正在准备智绘姬分镜管线...';
  fill.style.width = '12%';

  const chImgQueue = [];
  let followupTimer = null;

  try {
    const effective = resolveEffectiveConfig(state.readerConfig);
    const { historyText, prevLedger, prevPrevLedger } = await buildPreviousChaptersContext(book.id, chIdx, effective.historyDepth);
    const floors = splitParagraphsIntoFloors(ch.paragraphs || [], effective.maxFloorChars);
    const maxFloorLen = floors.reduce((mx, f) => Math.max(mx, (f.paragraphs || []).reduce((s, p) => s + p.length, 0)), 0);
    if (!effective.maxFloorChars && maxFloorLen > 25000) {
      const okLong = window.confirm('本章当前未开启自动拆楼，单次发送给 LLM 的正文约 ' + maxFloorLen + ' 字，可能超长报错或消耗大量 Token。\n\n建议在设置中开启「超长章自动拆楼阈值」，是否仍要直接发送？');
      if (!okLong) {
        $('#gen-banner')?.classList.add('hidden');
        return;
      }
    }

    const preservedEpubIlls = (ch.illustrations || []).filter((x) => x && (x.source === 'epub' || x.genMeta?.backend === 'epub'));
    let currentIlls = clearExisting ? [...preservedEpubIlls] : [...(ch.illustrations || [])];
    if (clearExisting) {
      const diskCh = await getChapter(book.id, chIdx);
      const oldImgIdSet = new Set();
      for (const old of [...(ch.illustrations || []), ...(diskCh?.illustrations || [])]) {
        if (old && (old.source === 'epub' || old.genMeta?.backend === 'epub')) continue;
        for (const imgId of collectIllImageIds(old)) oldImgIdSet.add(imgId);
      }
      const oldImgIds = Array.from(oldImgIdSet);
      const DEL_BATCH = 6;
      for (let i = 0; i < oldImgIds.length; i += DEL_BATCH) {
        await Promise.all(oldImgIds.slice(i, i + DEL_BATCH).map(async (imgId) => {
          try { await deleteImageBlob(imgId); } catch {}
        }));
      }
      ch.illustrations = [...preservedEpubIlls];
      ch.plannedFloors = [];
      ch.ledger = '';
      ch.lastLlmRaw = '';
      await saveChapter(book.id, chIdx, ch);
      await syncLiveChapterUI();
      if (state.currentBook?.id === book.id) {
        state.currentBook = await getBookMeta(book.id);
        renderToc($('#toc-search')?.value || '');
      }
    }

    let latestLedger = clearExisting ? prevLedger : (ch.ledger || prevLedger);
    let rollingHistory = historyText;

    const dnaPrefs = getEffectiveDnaPrefs(book);
    let _dnaAlreadyDone = Boolean(ch.dnaExtracted);
    if (!_dnaAlreadyDone && dnaPrefs.dnaEnabled && dnaPrefs.dnaAutoExtract) {
      const _artNow = await _loadBookArt(book.id);
      if (_artNow?.[String(chIdx)]?.dnaExtracted) {
        _dnaAlreadyDone = true;
        ch.dnaExtracted = true;
      } else if ((book.chapterCount || 1) <= 1) {
        const _curDna = await loadBookDna(book.id);
        if (Object.keys(_curDna?.entries || {}).length > 0) {
          _dnaAlreadyDone = true;
          ch.dnaExtracted = true;
          await markChaptersDnaExtracted(book.id, [chIdx]);
        }
      }
    }
    if (_dnaAlreadyDone && dnaPrefs.dnaEnabled && dnaPrefs.dnaAutoExtract && dnaPrefs.dnaScope !== 'global') {
      const _curDnaCheck = await loadBookDna(book.id);
      if (Object.keys(_curDnaCheck?.entries || {}).length === 0) {
        _dnaAlreadyDone = false;
        ch.dnaExtracted = false;
      }
    }
    if (dnaPrefs.dnaEnabled && dnaPrefs.dnaAutoExtract && !_dnaAlreadyDone) {
      try {
        bannerText.textContent = '🧬 正在准备提取第 ' + (chIdx + 1) + ' 章起角色 DNA 档案...';
        const batchChs = await buildDnaBatchForChapter(book, chIdx, dnaPrefs.dnaExtractEvery || 1);
        const rangeLabel = batchChs.length > 1
          ? ('第 ' + (batchChs[0].index + 1) + '–' + (batchChs[batchChs.length - 1].index + 1) + ' 章')
          : ('第 ' + (chIdx + 1) + ' 章');
        const dnaPresetTag = getDnaPresetInfo(getDnaRaw(), book).activeName;
        bannerText.textContent = '🧬 正在合并提取 ' + rangeLabel + ' 角色 DNA 档案 [' + dnaPresetTag + ']...';
        const dnaRes = await extractChapterDna({ book, chapter: ch, chapters: batchChs, effectiveConfig: effective, signal: myAbort.signal });
        if (!dnaRes || !dnaRes.parsedCount) {
          showToast(dnaRes?.truncated ? (rangeLabel + ' DNA 回复被截断（已整次拒收），已暂停生图') : (rangeLabel + ' DNA 未能解析出角色（LLM回复 ' + (dnaRes?.rawLen || 0) + ' 字），已暂停生图'), 4500);
          return;
        }
        const doneIdxs = (dnaRes.coveredIndices && dnaRes.coveredIndices.length) ? dnaRes.coveredIndices : [chIdx];
        await markChaptersDnaExtracted(book.id, doneIdxs);
        if (doneIdxs.includes(chIdx)) ch.dnaExtracted = true;
        if (dnaRes.added || dnaRes.updated) {
          showToast(rangeLabel + ' DNA 已更新：新增 ' + dnaRes.added + ' · 更新 ' + dnaRes.updated + '（共 ' + dnaRes.total + ' 人）', 3000);
        }
      } catch (dnaErr) {
        if (dnaErr?.name === 'AbortError') throw dnaErr;
        showToast('本章 DNA 提取失败，已暂停生图：' + (dnaErr?.message || dnaErr), 4500);
        return;
      }
    }

    // 锁定本章 DNA 快照，避免后台提前提取后续批次 DNA 时中途覆盖本章多楼层的服装
    let chapterDnaSnapshot = null;
    if (dnaPrefs.dnaEnabled) {
      try {
        const snapDna = await loadBookDna(book.id);
        chapterDnaSnapshot = JSON.parse(JSON.stringify(snapDna?.entries || {}));
      } catch {}
    }

    let followupScheduled = false;
    const scheduleFollowupOnce = (delayMs = 3000) => {
      if (followupScheduled || batchChapterCount <= 1 || myAbort.signal.aborted) return;
      followupScheduled = true;
      const runFollow = () => {
        followupTimer = null;
        if (myAbort.signal.aborted) return;
        startBatchFollowupChapters(book, chIdx, batchChapterCount - 1, userDemand);
      };
      if (delayMs > 0) followupTimer = setTimeout(runFollow, delayMs);
      else runFollow();
    };
    myAbort.signal.addEventListener('abort', () => {
      if (followupTimer) { clearTimeout(followupTimer); followupTimer = null; }
    }, { once: true });
    // 开启多章 LLM 并发时，本批 DNA 提取完成并锁好快照后立即拉起后续章节并发分镜
    if (llmConcurrency > 1 && batchChapterCount > 1) {
      scheduleFollowupOnce(300);
    }

    // 异步双轨管线：分镜 LLM 连续规划所有楼层并立刻拉起后续章节 LLM，生图队列并行串行绘制、互不阻塞
    let chImgDoneCount = 0;
    let chImgTotalPlanned = 0;
    let chLlmPlanningDone = false;
    let chImgWorkerPromise = null;

    const pumpChapterImages = () => {
      if (chImgWorkerPromise) return chImgWorkerPromise;
      chImgWorkerPromise = (async () => {
        while (chImgQueue.length > 0 && !myAbort.signal.aborted) {
          const rec = chImgQueue.shift();
          if (!rec) continue;
          const preCheckCh = await getChapter(book.id, chIdx);
          const preCheckRec = (preCheckCh?.illustrations || []).find((x) => x.id === rec.id);
          if (preCheckRec && preCheckRec.imageId && preCheckRec.status === 'done') {
            Object.assign(rec, preCheckRec);
            chImgDoneCount++;
            continue;
          }
          const idxNum = chImgDoneCount + 1;
          rec.status = getImageGenPendingCount() > 0 ? 'queued' : 'generating';
          rec.error = '';
          setLiveImgStatus(book.id, chIdx, rec.id, rec.status);
          await syncLiveChapterUI(rec);
          if (chLlmPlanningDone) {
            fill.style.width = (30 + Math.round(((chImgDoneCount + 0.5) / Math.max(1, chImgTotalPlanned)) * 65)) + '%';
            bannerText.textContent = (rec.status === 'queued' ? '排队等待 (' : '正在绘制 (') + idxNum + '/' + chImgTotalPlanned + ')：' + rec.title;
          }
          try {
            const liveEffective = resolveEffectiveConfig(state.readerConfig);
            const gen = await generateImage(liveEffective, rec, myAbort.signal, async () => {
              rec.status = 'generating';
              setLiveImgStatus(book.id, chIdx, rec.id, 'generating');
              if (chLlmPlanningDone) {
                bannerText.textContent = '正在绘制 (' + idxNum + '/' + chImgTotalPlanned + ')：' + rec.title;
              }
              await syncLiveChapterUI(rec);
            });
            const imageId = await saveImageBlob(book.id, gen.blob);
            const freshCh = await getChapter(book.id, chIdx);
            const freshRec = (freshCh?.illustrations || []).find((x) => x.id === rec.id);
            if (freshRec) {
              freshRec.imageId = imageId;
              freshRec.size = freshRec.size || { width: gen.meta.width, height: gen.meta.height };
              freshRec.genMeta = gen.meta;
              freshRec.status = 'done';
              freshRec.error = '';
              Object.assign(rec, freshRec);
              ch.illustrations = freshCh.illustrations;
              await saveChapter(book.id, chIdx, freshCh);
            } else {
              rec.imageId = imageId;
              rec.size = rec.size || { width: gen.meta.width, height: gen.meta.height };
              rec.genMeta = gen.meta;
              rec.status = 'done';
              rec.error = '';
              ch.illustrations = currentIlls;
              await saveChapter(book.id, chIdx, ch);
            }
            setLiveImgStatus(book.id, chIdx, rec.id, '');
            chImgDoneCount++;
            await syncLiveChapterUI(rec);
          } catch (imgErr) {
            setLiveImgStatus(book.id, chIdx, rec.id, '');
            if (imgErr?.name === 'AbortError' || myAbort.signal.aborted) break;
            const freshCh = await getChapter(book.id, chIdx);
            const freshRec = (freshCh?.illustrations || []).find((x) => x.id === rec.id);
            if (freshRec) {
              freshRec.status = 'error';
              freshRec.error = imgErr.message || '生图失败';
              Object.assign(rec, freshRec);
              ch.illustrations = freshCh.illustrations;
              await saveChapter(book.id, chIdx, freshCh);
            } else {
              rec.status = 'error';
              rec.error = imgErr.message || '生图失败';
              ch.illustrations = currentIlls;
              await saveChapter(book.id, chIdx, ch);
            }
            chImgDoneCount++;
            await syncLiveChapterUI();
            showToast('「' + rec.title + '」生图失败，可点击卡片重试', 3500);
          }
        }
        chImgWorkerPromise = null;
        if (chImgQueue.length > 0 && !myAbort.signal.aborted) {
          return pumpChapterImages();
        }
      })();
      return chImgWorkerPromise;
    };

    const plannedFloorSet = new Set(Array.isArray(ch.plannedFloors) ? ch.plannedFloors : []);
    let skippedFloorCount = 0;
    const pendingFloorTasks = [];
    for (let fIdx = 0; fIdx < floors.length; fIdx++) {
      if (myAbort.signal.aborted) break;
      const floor = floors[fIdx];
      const floorEndPara = floor.startPara + Math.max(0, (floor.paragraphs?.length || 1) - 1);
      const floorKey = floor.startPara + ':' + floorEndPara;
      const floorText = '【' + ch.title + '】\n' + floor.paragraphs.join('\n');

      // 断点续跑：未勾选「清空已有插图」时，仅当该段实际存在插图卡片时才跳过（避免失败/0图残留 plannedFloors 导致无法重跑）
      if (!clearExisting) {
        const floorIlls = (currentIlls || []).filter((x) => {
          if (!x || x.source === 'epub' || x.genMeta?.backend === 'epub') return false;
          const p = Number(x?.paragraphIndex);
          return Number.isFinite(p) && p >= floor.startPara && p <= floorEndPara;
        });
        if (floorIlls.length > 0) {
          plannedFloorSet.add(floorKey);
          skippedFloorCount++;
          // 若已规划楼层里还有未画完/失败的卡片，顺手加入生图队列补画（绝不重跑 LLM）
          const unfinished = floorIlls.filter((x) => x && (!x.imageId || x.status === 'error') && x.status !== 'generating' && x.status !== 'queued');
          if (unfinished.length > 0) {
            for (const u of unfinished) {
              u.status = 'queued';
              setLiveImgStatus(book.id, chIdx, u.id, 'queued');
            }
            chImgTotalPlanned += unfinished.length;
            chImgQueue.push(...unfinished);
            chImgQueue.sort((a, b) => (Number(a?.paragraphIndex) || 0) - (Number(b?.paragraphIndex) || 0));
            await syncLiveChapterUI();
            pumpChapterImages();
          }
          rollingHistory = rollingHistory ? (rollingHistory + '\n\n' + floorText) : floorText;
          continue;
        } else if (plannedFloorSet.has(floorKey)) {
          plannedFloorSet.delete(floorKey);
        }
      }

      pendingFloorTasks.push({
        fIdx,
        floor,
        floorKey,
        floorText,
        historySnapshot: trimHistoryText(rollingHistory),
      });
      rollingHistory = rollingHistory ? (rollingHistory + '\n\n' + floorText) : floorText;
    }

    if (skippedFloorCount > 0 && pendingFloorTasks.length > 0) {
      showToast('已跳过已规划的 ' + skippedFloorCount + ' 段，从第 ' + (pendingFloorTasks[0].fIdx + 1) + '/' + floors.length + ' 段断点续跑', 3200);
    }

    const useFloorConcurrency = llmConcurrency > 1 && pendingFloorTasks.length > 1;
    let completedFloorCount = 0;
    let chFloorSaveChain = Promise.resolve();
    const enqueueFloorSave = (fn) => {
      const p = chFloorSaveChain.then(fn, fn);
      chFloorSaveChain = p.then(() => {}, () => {});
      return p;
    };

    const runOneFloorTask = async (task) => {
      if (myAbort.signal.aborted) return;
      const { fIdx, floor, floorKey, floorText, historySnapshot } = task;
      const floorTag = floors.length > 1 ? ('（第 ' + (fIdx + 1) + '/' + floors.length + ' 段）') : '';
      if (useFloorConcurrency) {
        bannerText.textContent = '正在并发分镜 (' + completedFloorCount + '/' + pendingFloorTasks.length + ' 段完成 · ' + llmConcurrency + '路) [' + effective.contextProfileName + ']...';
      } else {
        bannerText.textContent = '正在调用分镜 LLM' + floorTag + ' [' + effective.contextProfileName + ']...';
      }

      const planned = await enqueueLlmPlanSlot(() => planFloorIllustrations({
        book,
        effectiveConfig: effective,
        floorText,
        historyText: historySnapshot,
        bookCharacters: book.characters || [],
        bookOutfits: book.outfits || [],
        userDemand,
        prevLedger: latestLedger,
        prevPrevLedger,
        chapterIdx: chIdx,
        dnaSnapshot: chapterDnaSnapshot,
        signal: myAbort.signal,
      }), myAbort.signal);

      if (myAbort.signal.aborted) return;
      const anchored = matchAnchorsToParagraphs(planned.items, floor.paragraphs, floor.startPara);
      completedFloorCount++;
      fill.style.width = Math.min(30, 12 + Math.round(((skippedFloorCount + completedFloorCount) / Math.max(1, floors.length)) * 18)) + '%';
      if (useFloorConcurrency) {
        bannerText.textContent = '正在并发分镜 (' + completedFloorCount + '/' + pendingFloorTasks.length + ' 段完成 · ' + llmConcurrency + '路) [' + effective.contextProfileName + ']...';
      }
      if (!useFloorConcurrency && planned.dnaMatched?.length) {
        showToast('已自动注入角色 DNA（' + planned.dnaMatched.length + '）：' + planned.dnaMatched.slice(0, 5).join('、'), 3200);
      }

      const batchRecs = anchored.map((item) => ({
        id: item.id,
        paragraphIndex: item.paragraphIndex,
        anchorRegex: item.anchorRegex,
        title: item.title,
        size: item.size || null,
        basePrompt: item.basePrompt,
        characters: item.characters,
        flatPrompt: item.flatPrompt,
        imageId: '',
        status: 'pending',
        error: '',
        genMeta: null,
        createdAt: new Date().toISOString(),
      }));
      if (batchRecs.length === 0) {
        showToast('第 ' + (fIdx + 1) + '/' + floors.length + ' 段分镜未解析出有效插图，未标记为已完成，可直接重试', 4000);
        return;
      }

      await enqueueFloorSave(async () => {
        if (myAbort.signal.aborted) return;
        if (planned.ledger) latestLedger = planned.ledger;
        ch.ledger = latestLedger;
        ch.lastLlmRaw = planned.rawOutput;
        plannedFloorSet.add(floorKey);
        ch.plannedFloors = Array.from(plannedFloorSet);
        const freshBeforePush = await getChapter(book.id, chIdx);
        const mergedIlls = [...(freshBeforePush?.illustrations || currentIlls), ...batchRecs];
        mergedIlls.sort((a, b) => (Number(a?.paragraphIndex) || 0) - (Number(b?.paragraphIndex) || 0));
        currentIlls = mergedIlls;
        ch.illustrations = mergedIlls;
        await saveChapter(book.id, chIdx, ch);
        for (const r of batchRecs) {
          setLiveImgStatus(book.id, chIdx, r.id, 'queued');
        }
        await syncLiveChapterUI();
        chImgTotalPlanned += batchRecs.length;
        chImgQueue.push(...batchRecs);
        chImgQueue.sort((a, b) => (Number(a?.paragraphIndex) || 0) - (Number(b?.paragraphIndex) || 0));
        pumpChapterImages();
      });
    };

    if (useFloorConcurrency) {
      await Promise.all(pendingFloorTasks.map(async (task, idx) => {
        if (idx > 0) await new Promise((r) => setTimeout(r, Math.min(idx * 200, 1000)));
        if (myAbort.signal.aborted) return;
        await runOneFloorTask(task);
      }));
    } else {
      for (const task of pendingFloorTasks) {
        if (myAbort.signal.aborted) break;
        await runOneFloorTask(task);
      }
    }

    chLlmPlanningDone = true;
    if (skippedFloorCount > 0 && skippedFloorCount === floors.length) {
      showToast(chImgTotalPlanned > 0 ? ('本章 ' + floors.length + ' 段均已规划，已自动补画剩余 ' + chImgTotalPlanned + ' 张未生成插图') : ('本章 ' + floors.length + ' 段均已规划完成，如需重画请勾选「清空已有插图」'), 3500);
    }
    // 本章分镜 LLM 与 <ledger> 账本已完整落盘，无需等待本章图片画完，立即启动后续章节后台账本接力分镜
    scheduleFollowupOnce(0);
    if (chImgWorkerPromise) {
      bannerText.textContent = '分镜规划完成（共 ' + chImgTotalPlanned + ' 张），正在绘制插图...';
      await chImgWorkerPromise;
    }

    fill.style.width = '100%';
    if (state.currentBook?.id === book.id) {
      if (ch.ledger && state.currentChapterIdx === chIdx) $('#chapter-ledger-badge').classList.remove('hidden');
      state.currentBook = await getBookMeta(book.id);
      renderToc($('#toc-search').value);
    }
    showToast('本章配图完成，共 ' + currentIlls.length + ' 张插图');
  } catch (err) {
    if (followupTimer) { clearTimeout(followupTimer); followupTimer = null; }
    if (err.name !== 'AbortError') showToast('配图失败: ' + err.message, 6000);
    else showToast('已停止本章配图');
  } finally {
    if (followupTimer) { clearTimeout(followupTimer); followupTimer = null; }
    if (chImgQueue.length > 0) {
      for (const rem of chImgQueue) {
        if (rem && rem.id) setLiveImgStatus(book.id, chIdx, rem.id, '');
      }
      chImgQueue.length = 0;
    }
    if (state.genAbort === myAbort || !state.genAbort) {
      if (state.genAbort === myAbort) {
        state.genAbort = null;
        state.genTarget = null;
      }
      banner?.classList.add('hidden');
    }
    try { updateChapterPendingBar(); } catch {}
    if (preloadMgr.imgQueue.length > 0 && !preloadMgr.imgRunning && !preloadMgr.abort?.signal?.aborted) {
      runPreloadImgWorker();
    }
  }
}

async function startCharacterDesign() {
  const book = state.currentBook;
  const ch = state.currentChapter;
  if (!book || !ch) return;
  const btn = $('#btn-confirm-design');
  const box = $('#design-result-box');
  const userDemand = $('#design-user-demand').value.trim();

  btn.disabled = true;
  btn.textContent = '设计中...';
  box.classList.remove('hidden');
  box.innerHTML = '<div style="display:flex;align-items:center;gap:8px;"><span class="spinner"></span><span>正在调用智绘姬设计师预设分析本章角色与服装...</span></div>';

  try {
    const effective = resolveEffectiveConfig(state.readerConfig);
    const { historyText } = await buildPreviousChaptersContext(book.id, state.currentChapterIdx, effective.historyDepth);
    const floorText = '【' + ch.title + '】\n' + (ch.paragraphs || []).join('\n');

    const result = await runCharacterOutfitDesign({
      effectiveConfig: effective,
      floorText,
      historyText,
      bookCharacters: book.characters || [],
      userDemand,
    });

    if (!result.characters.length && !result.outfits.length) {
      throw new Error('未能解析出 <人物> 或 <服装> 内容，请重试或补充需求');
    }

    const chars = [...(book.characters || [])];
    for (const nc of result.characters) {
      const idx = chars.findIndex((x) => x.nameCN && nc.nameCN && x.nameCN === nc.nameCN);
      if (idx !== -1) chars[idx] = { ...chars[idx], ...nc, id: chars[idx].id };
      else chars.push(nc);
    }
    const outfits = [...(book.outfits || [])];
    for (const no of result.outfits) {
      const idx = outfits.findIndex((x) => x.nameCN && no.nameCN && x.nameCN === no.nameCN);
      if (idx !== -1) outfits[idx] = { ...outfits[idx], ...no, id: outfits[idx].id };
      else outfits.push(no);
    }
    book.characters = chars;
    book.outfits = outfits;
    await saveBookMeta(book);

    const cHtml = result.characters.map((c) => '<div class="design-result-item"><strong>角色：' + escapeHtml(c.nameCN) + ' (' + escapeHtml(c.nameEN) + ')</strong><br/><span style="color:var(--ink-muted)">' + escapeHtml(c.appearance) + '</span></div>').join('');
    const oHtml = result.outfits.map((o) => '<div class="design-result-item"><strong>服装：' + escapeHtml(o.nameCN) + ' (' + escapeHtml(o.owner || o.nameEN) + ')</strong><br/><span style="color:var(--ink-muted)">' + escapeHtml([o.upperBody, o.lowerBody].filter(Boolean).join(', ')) + '</span></div>').join('');
    box.innerHTML = '<div style="color:var(--ok);font-weight:600;margin-bottom:6px;">已存入本书角色库（' + result.characters.length + ' 角色 · ' + result.outfits.length + ' 服装）</div>' + cHtml + oHtml;
    showToast('设计完成：' + result.characters.length + ' 角色 · ' + result.outfits.length + ' 服装');
  } catch (err) {
    box.innerHTML = '<div style="color:var(--danger)">设计失败：' + escapeHtml(err.message) + '</div>';
    showToast('设计失败: ' + err.message, 4500);
  } finally {
    btn.disabled = false;
    btn.textContent = '开始设计';
  }
}


/* ===== 本书插图画廊预览 ===== */
let galleryItemsCache = [];
let galleryScope = 'all'; // 'all' | 'chapters'
let galleryChapterFilter = 'all'; // 'all' | String(chapterIdx)
let galleryActiveAlbumChIdx = null; // null = 分章卡片瀑布流总览, number = 点进某一章的瀑布流

const CUSTOM_GALLERY_CH_IDX = -1;
const CUSTOM_GALLERY_TITLE = '自定义画作';
let galleryStandaloneMode = false;

function getActiveGalleryBook() {
  if (galleryStandaloneMode) {
    return { id: GLOBAL_STUDIO_BOOK_ID, title: '独立画室', chapters: [], characters: [], isStandaloneStudio: true };
  }
  return state.currentBook;
}

function isCustomGalleryCh(chIdx) {
  return Number(chIdx) === CUSTOM_GALLERY_CH_IDX;
}

function formatGalleryChLabel(chIdx) {
  return isCustomGalleryCh(chIdx) ? CUSTOM_GALLERY_TITLE : ('第 ' + (Number(chIdx) + 1) + ' 章');
}

async function getGalleryBucket(bookId, chIdx) {
  if (isCustomGalleryCh(chIdx)) {
    const artMap = await _loadBookArt(bookId);
    const cur = artMap[String(CUSTOM_GALLERY_CH_IDX)] || {};
    return {
      index: CUSTOM_GALLERY_CH_IDX,
      title: CUSTOM_GALLERY_TITLE,
      illustrations: Array.isArray(cur.illustrations) ? cur.illustrations : [],
    };
  }
  return Number(chIdx) === Number(state.currentChapterIdx) ? state.currentChapter : await getChapter(bookId, chIdx);
}

function getCustomDrawDraft() {
  if (!state.customGenDraft) {
    state.customGenDraft = {
      title: '',
      idea: '',
      prompt: '',
      useDna: true,
      useChapterText: false,
      lang: resolveDefaultCustomPolishKey(),
      showPresetEditor: false,
      presetDraftText: '',
      refImageDataUrl: '',
      refImageName: '',
      refImageMeta: '',
      refImages: [],
      refMultiMode: 'batch',
      batchAutoDraw: true,
      batchConcurrency: 3,
      promptRefSig: '',
      backend: 'follow',
      sizePreset: '832x1216',
      width: 832,
      height: 1216,
      count: 1,
      seed: '',
    };
  }
  ensureDraftRefImages(state.customGenDraft);
  return state.customGenDraft;
}

function syncDraftLegacyRefFields(d) {
  if (!d) return;
  const first = Array.isArray(d.refImages) && d.refImages.length ? d.refImages[0] : null;
  d.refImageDataUrl = first ? first.dataUrl : '';
  d.refImageName = first ? first.name : '';
  d.refImageMeta = first ? first.meta : '';
}

function ensureDraftRefImages(d) {
  if (!d) return [];
  if (!Array.isArray(d.refImages)) d.refImages = [];
  if (!d.refImages.length && d.refImageDataUrl) {
    d.refImages.push({
      id: 'ref_' + Date.now().toString(36),
      dataUrl: d.refImageDataUrl,
      name: d.refImageName || '已上传参考图',
      meta: d.refImageMeta || '',
      prompt: '',
      title: '',
      status: 'idle',
      error: '',
    });
  }
  if (d.refMultiMode !== 'batch' && d.refMultiMode !== 'fusion') {
    d.refMultiMode = 'batch';
  }
  if (typeof d.batchAutoDraw !== 'boolean') {
    d.batchAutoDraw = true;
  }
  const bc = Number(d.batchConcurrency);
  if (!Number.isFinite(bc) || bc < 1 || bc > 4) {
    d.batchConcurrency = 3;
  }
  syncDraftLegacyRefFields(d);
  return d.refImages;
}

function saveCustomDrawDraftFromDom() {
  const d = getCustomDrawDraft();
  if (!$('#cg-title')) return d;
  d.title = $('#cg-title').value;
  d.idea = $('#cg-idea')?.value || '';
  d.prompt = $('#cg-prompt')?.value || '';
  d.useDna = Boolean($('#cg-use-dna')?.checked);
  if ($('#cg-use-chapter')) d.useChapterText = Boolean($('#cg-use-chapter').checked);
  if ($('#cg-batch-auto-draw')) d.batchAutoDraw = Boolean($('#cg-batch-auto-draw').checked);
  if ($('#cg-batch-concurrency')) d.batchConcurrency = Math.max(1, Math.min(4, Number($('#cg-batch-concurrency').value) || 3));
  d.lang = $('#cg-lang')?.value || resolveDefaultCustomPolishKey();
  if ($('#cg-preset-text')) d.presetDraftText = $('#cg-preset-text').value;
  d.backend = $('#cg-backend')?.value || 'follow';
  d.sizePreset = $('#cg-size-preset')?.value || 'custom';
  d.width = Number($('#cg-width')?.value) || 832;
  d.height = Number($('#cg-height')?.value) || 1216;
  d.count = Math.max(1, Math.min(4, Number($('#cg-count')?.value) || 1));
  d.seed = ($('#cg-seed')?.value || '').trim();
  return d;
}

function renderCustomDrawPanelHtml() {
  const d = getCustomDrawDraft();
  const dnaCount = Object.keys(state._galleryBookDnaEntries || {}).length;
  const legacyCharCount = state.currentBook?.characters?.length || 0;
  const totalBookCharCount = dnaCount > 0 ? dnaCount : legacyCharCount;
  const curChParas = Array.isArray(state.currentChapter?.paragraphs) ? state.currentChapter.paragraphs : [];
  const curChCharLen = curChParas.reduce((sum, p) => sum + String(p || '').length, 0);
  const busyAi = Boolean(state._cgAiBusy);
  const stProfiles = getAvailableStPolishProfiles();
  const savedOverrides = state.readerConfig?.customPolishPresets || {};
  const isStPreset = String(d.lang || '').startsWith('st:');

  let presetOptsHtml = '';
  if (stProfiles.length) {
    const sortedSt = [...stProfiles].sort((a, b) => {
      if (a.name === '单图润色_MOSS反推构图') return -1;
      if (b.name === '单图润色_MOSS反推构图') return 1;
      return 0;
    });
    presetOptsHtml = sortedSt.map((x) => {
      const val = 'st:' + x.name;
      return '<option value="' + escapeHtml(val) + '"' + (d.lang === val ? ' selected' : '') + '>' +
        escapeHtml('🏛️ ' + x.name + ' (' + x.entryCount + '条)') + '</option>';
    }).join('');
  } else {
    presetOptsHtml = '<option value="">未检测到酒馆智绘姬预设（请先同步）</option>';
  }

  let presetEditorHtml = '';
  if (d.showPresetEditor) {
    if (isStPreset) {
      const pName = d.lang.slice(3);
      let entrySummary = '未读取到酒馆条目详情';
      try {
        const raw = getChatu8Raw();
        const prof = raw?.test_context_profiles?.[pName];
        const ents = Array.isArray(prof?.entries) ? prof.entries : (Array.isArray(prof) ? prof : []);
        const enList = ents.filter((e) => e && e.enabled !== false);
        const names = enList.map((e, i) => (e.name || ('条目' + (i + 1)))).slice(0, 18);
        entrySummary = '共 ' + ents.length + ' 条（启用 ' + enList.length + ' 条）：' + names.join(' · ') + (enList.length > 18 ? ' ...' : '');
      } catch {}
      presetEditorHtml = '<div class="cg-preset-box">' +
        '<div class="cg-label-row"><span class="cg-label" style="font-size:12.5px;">🏛️ 当前挂载酒馆多条目预设：' + escapeHtml(pName) + '</span></div>' +
        '<div class="hint" style="margin:0;line-height:1.55;">' + escapeHtml(entrySummary) + '</div>' +
        '<div class="hint" style="margin:0;line-height:1.55;">运行时会完整加载该预设的所有启用条目（构图库、肢体库、正反例与 ToolCall 破限链）并自动提取 &lt;prompts&gt; 填入下方提示词框。如需逐条微调，直接在酒馆「智绘姬」预设管理里编辑即可。</div>' +
        '</div>';
    } else {
      const currentPresetText = d.presetDraftText !== '' ? d.presetDraftText : getCustomPolishPresetPrompt(d.lang);
      presetEditorHtml = '<div class="cg-preset-box">' +
        '<div class="cg-label-row">' +
        '<span class="hint" style="margin:0;">当前润色预设系统词（修改后点保存可持久化，不保存也会在本次生效）</span>' +
        '<div class="cg-actions-right">' +
        '<button type="button" id="btn-cg-preset-save" class="outline-btn" style="padding:3px 9px;font-size:12px;">💾 保存预设</button>' +
        '<button type="button" id="btn-cg-preset-reset" class="outline-btn" style="padding:3px 9px;font-size:12px;">↺ 恢复默认</button>' +
        '</div></div>' +
        '<textarea id="cg-preset-text" class="cg-textarea cg-preset-area">' + escapeHtml(currentPresetText) + '</textarea>' +
        '</div>';
    }
  }
  const refList = ensureDraftRefImages(d);
  const refCount = refList.length;
  const isMultiRef = refCount >= 2;
  const isBatchMode = isMultiRef && d.refMultiMode === 'batch';
  const batchDoneCount = refList.filter((x) => x.status === 'done' && String(x.prompt || '').trim()).length;
  const batchRunning = Boolean(state._cgBatchRunning);

  let refPreviewHtml = '';
  if (refCount === 1) {
    const r0 = refList[0];
    refPreviewHtml = '<div id="cg-ref-preview-box" class="cg-ref-preview" title="点击查看大图对比">' +
      '<img src="' + escapeHtml(r0.dataUrl) + '" alt="参考图" class="cg-ref-thumb" />' +
      '<div class="cg-ref-info">' +
      '<div class="cg-ref-name">' + escapeHtml(r0.name || '已上传参考图') + (r0.meta ? (' · ' + escapeHtml(r0.meta)) : '') + '</div>' +
      '<div class="hint" style="margin:0;font-size:11.5px;">点击缩略图可全屏放大对比；继续添加第 2 张可开启批量反推 / 多图融合</div>' +
      '</div>' +
      '<button type="button" id="btn-cg-remove-ref" class="outline-btn" style="padding:4px 9px;font-size:12px;flex:0 0 auto;">✕ 移除</button>' +
      '</div>';
  } else if (isMultiRef) {
    const tilesHtml = refList.map((it, idx) => {
      let statusLabel = it.name || ('图' + (idx + 1));
      let tileCls = '';
      if (isBatchMode) {
        if (it.status === 'running') { statusLabel = '⏳ 反推中'; tileCls = ' is-running'; }
        else if (it.status === 'done') { statusLabel = '✅ 点看词'; tileCls = ' is-done'; }
        else if (it.status === 'error') { statusLabel = '❌ 失败'; tileCls = ' is-error'; }
        else { statusLabel = it.meta || ('待反推'); }
      }
      return '<div class="cg-ref-tile' + tileCls + '" data-cg-ref-tile="' + idx + '" title="' + escapeHtml((it.name || ('图' + (idx + 1))) + (it.error ? (' · ' + it.error) : '')) + '">' +
        '<img src="' + escapeHtml(it.dataUrl) + '" alt="图' + (idx + 1) + '" class="cg-ref-tile-img" />' +
        '<span class="cg-ref-tile-idx">图' + (idx + 1) + '</span>' +
        '<button type="button" class="cg-ref-tile-del" data-cg-ref-del="' + idx + '" title="移除此图">×</button>' +
        '<div class="cg-ref-tile-meta">' + escapeHtml(statusLabel) + '</div>' +
        '</div>';
    }).join('');
    refPreviewHtml = '<div class="cg-ref-multi-box">' +
      '<div class="cg-ref-multi-head">' +
      '<span class="cg-label" style="font-size:12.5px;">🖼️ 已选 ' + refCount + ' 张参考图（最多 8 张）</span>' +
      '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
      '<div class="cg-ref-mode-switch">' +
      '<button type="button" class="cg-ref-mode-btn' + (isBatchMode ? ' active' : '') + '" data-cg-ref-mode="batch"' + (busyAi ? ' disabled' : '') + '>⚡ 逐张批量反推</button>' +
      '<button type="button" class="cg-ref-mode-btn' + (!isBatchMode ? ' active' : '') + '" data-cg-ref-mode="fusion"' + (busyAi ? ' disabled' : '') + '>🧩 多图融合合一词</button>' +
      '</div>' +
      '<button type="button" id="btn-cg-remove-ref" class="outline-btn" style="padding:3px 8px;font-size:11.5px;"' + (busyAi ? ' disabled' : '') + '>✕ 清空</button>' +
      '</div></div>' +
      '<div class="cg-ref-strip">' + tilesHtml + '</div>' +
      (isBatchMode
        ? ('<div class="cg-ref-batch-bar">' +
          '<label class="cg-check"><input type="checkbox" id="cg-batch-auto-draw" ' + (d.batchAutoDraw ? 'checked' : '') + ' /> 每张反推完成自动加入生图队列</label>' +
          '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
          '<label class="cg-check">LLM并发 <select id="cg-batch-concurrency" class="cg-select" style="padding:2px 6px;font-size:11.5px;"' + (busyAi ? ' disabled' : '') + '>' +
          '<option value="1"' + (d.batchConcurrency === 1 ? ' selected' : '') + '>1（串行）</option>' +
          '<option value="2"' + (d.batchConcurrency === 2 ? ' selected' : '') + '>2 并发</option>' +
          '<option value="3"' + (d.batchConcurrency === 3 ? ' selected' : '') + '>3 并发</option>' +
          '<option value="4"' + (d.batchConcurrency === 4 ? ' selected' : '') + '>4 并发</option>' +
          '</select></label>' +
          (batchDoneCount > 0 && !busyAi
            ? ('<button type="button" id="btn-cg-batch-draw-all" class="outline-btn" style="padding:4px 9px;font-size:11.5px;">🎨 全部反推结果开画 (' + batchDoneCount + ')</button>')
            : '') +
          '</div></div>' +
          '<div class="hint" style="margin:0;font-size:11.5px;">多图并发独立反推；反推完成后点击缩略图可把该图提示词填到下方查看/微调，未反推前点击可放大原图</div>')
        : ('<div class="hint" style="margin:0;font-size:11.5px;">将全部 ' + refCount + ' 张图一起发给 AI 融合为 1 条提示词（推荐 2～4 张；可在想法框写分工，如「图1角色 + 图2姿势 + 图3背景」）</div>')) +
      '</div>';
  }

  let aiBtnLabel = '✨ AI 生成 / 润色提示词';
  if (busyAi) {
    aiBtnLabel = state._cgAiBusyText || (isBatchMode ? '⏳ 批量反推中...' : '⏳ AI 反推中...');
  } else if (isBatchMode) {
    aiBtnLabel = d.batchAutoDraw ? ('⚡ 批量反推并开画 (' + refCount + '张)') : ('⚡ 批量逐张反推 (' + refCount + '张)');
  } else if (isMultiRef) {
    aiBtnLabel = '🧩 多图融合反推 (' + refCount + '张)';
  } else if (refCount === 1) {
    aiBtnLabel = '✨ AI 看图反推 / 润色';
  }

  return '<div class="cg-panel">' +
    '<div class="cg-section">' +
    '<div class="cg-label-row">' +
    '<span class="cg-label">💡 画面想法（可选，交给 AI 写成提示词）</span>' +
    (galleryStandaloneMode
      ? '<span class="hint" style="margin:0;font-size:11.5px;">独立画室（不绑定书籍）</span>'
      : ('<div class="cg-check-group">' +
        '<label class="cg-check"><input type="checkbox" id="cg-use-dna" ' + (d.useDna ? 'checked' : '') + ' /> 带入本书角色 DNA' + (totalBookCharCount > 0 ? (' (' + totalBookCharCount + ')') : '（当前无）') + '</label>' +
        '<label class="cg-check" title="勾选后将当前阅读章节的小说正文发送给 AI 参考"><input type="checkbox" id="cg-use-chapter" ' + (d.useChapterText ? 'checked' : '') + ' /> 看本章小说正文' + (curChCharLen > 0 ? (' (' + curChCharLen + '字)') : '（当前无）') + '</label>' +
        '</div>')) +
    '</div>' +
    '<div class="cg-preset-row">' +
    '<select id="cg-lang" class="cg-select cg-select-preset" title="AI 润色预设">' +
    presetOptsHtml +
    '</select>' +
    '<button type="button" id="btn-cg-preset-toggle" class="outline-btn cg-preset-btn" title="查看或编辑当前 AI 润色预设">' + (d.showPresetEditor ? '▲ 收起预设' : '⚙️ 预设') + '</button>' +
    '</div>' +
    presetEditorHtml +
    refPreviewHtml +
    '<input type="file" id="cg-ref-file" accept="image/*" multiple style="display:none;" />' +
    '<textarea id="cg-idea" rows="3" class="cg-textarea" placeholder="' + (isMultiRef && !isBatchMode ? '可选：指定多图融合分工（如：用图1的角色和服装，图2的动作构图，图3的光影场景），留空则由 AI 自动融合' : '说说你想画什么，或先点下方「🖼️ 上传图片反推」看图写词（支持一次多选多张图，留空纯反推也可写修改要求）') + '">' + escapeHtml(d.idea) + '</textarea>' +
    '<div class="cg-actions">' +
    '<span class="hint" style="margin:0;">生成后会先填入下方提示词框，你可以改完再画</span>' +
    '<div class="cg-actions-right">' +
    '<button type="button" id="btn-cg-web-gallery" class="outline-btn" style="padding:5px 10px;font-size:12.5px;"' + (busyAi ? ' disabled' : '') + '>🌐 图库选图</button>' +
    '<button type="button" id="btn-cg-upload-ref" class="outline-btn" style="padding:5px 10px;font-size:12.5px;"' + (busyAi ? ' disabled' : '') + '>' + (refCount > 0 ? '🖼️ 添加参考图' : '🖼️ 上传图片反推') + '</button>' +
    (batchRunning ? '<button type="button" id="btn-cg-batch-stop" class="outline-btn" style="padding:5px 10px;font-size:12.5px;color:#f87171;border-color:rgba(248,113,113,.5);">⏹ 停止</button>' : '') +
    '<button type="button" id="btn-cg-ai-prompt" class="outline-btn" style="padding:5px 12px;font-size:12.5px;"' + (busyAi ? ' disabled' : '') + '>' + aiBtnLabel + '</button>' +
    '</div></div></div>' +

    '<div class="cg-section">' +
    '<div class="cg-label-row">' +
    '<span class="cg-label">📝 生图提示词（可直接手写或修改）</span>' +
    '</div>' +
    '<div class="cg-title-row">' +
    '<input type="text" id="cg-title" class="cg-input cg-title-input" placeholder="画作标题（可选）" value="' + escapeHtml(d.title) + '" />' +
    '<button type="button" id="btn-cg-clear-prompt" class="outline-btn" style="padding:5px 10px;font-size:12px;flex:0 0 auto;white-space:nowrap;" title="仅清空画作标题与生图提示词">🗑️ 清空提示词</button>' +
    '</div>' +
    '<textarea id="cg-prompt" rows="5" class="cg-textarea cg-prompt-area" placeholder="在这里直接输入生图提示词，或点上方按钮让 AI 根据想法生成...">' + escapeHtml(d.prompt) + '</textarea>' +
    '</div>' +

    '<div class="cg-section">' +
    '<div class="cg-opts-row">' +
    '<label class="cg-check">后端 <select id="cg-backend" class="cg-select">' +
    '<option value="follow"' + (d.backend === 'follow' ? ' selected' : '') + '>跟随当前设置</option>' +
    '<option value="comfyui"' + (d.backend === 'comfyui' ? ' selected' : '') + '>ComfyUI</option>' +
    '<option value="novelai"' + (d.backend === 'novelai' ? ' selected' : '') + '>NovelAI</option>' +
    '</select></label>' +
    '<label class="cg-check">尺寸 <select id="cg-size-preset" class="cg-select">' +
    '<option value="832x1216"' + (d.sizePreset === '832x1216' ? ' selected' : '') + '>竖 832×1216</option>' +
    '<option value="1216x832"' + (d.sizePreset === '1216x832' ? ' selected' : '') + '>横 1216×832</option>' +
    '<option value="1024x1024"' + (d.sizePreset === '1024x1024' ? ' selected' : '') + '>方 1024×1024</option>' +
    '<option value="1024x1536"' + (d.sizePreset === '1024x1536' ? ' selected' : '') + '>大竖 1024×1536</option>' +
    '<option value="1536x1024"' + (d.sizePreset === '1536x1024' ? ' selected' : '') + '>大横 1536×1024</option>' +
    '<option value="custom"' + (d.sizePreset === 'custom' ? ' selected' : '') + '>自定义</option>' +
    '</select></label>' +
    '<input type="number" id="cg-width" class="cg-input cg-num" min="256" max="2048" step="64" value="' + escapeHtml(String(d.width)) + '" title="宽度" />' +
    '<span class="hint" style="margin:0;">×</span>' +
    '<input type="number" id="cg-height" class="cg-input cg-num" min="256" max="2048" step="64" value="' + escapeHtml(String(d.height)) + '" title="高度" />' +
    '<button type="button" id="btn-cg-swap-size" class="outline-btn" style="padding:4px 8px;font-size:12px;" title="互换宽高">⇄</button>' +
    '<label class="cg-check">张数 <select id="cg-count" class="cg-select">' +
    '<option value="1"' + (d.count === 1 ? ' selected' : '') + '>1 张</option>' +
    '<option value="2"' + (d.count === 2 ? ' selected' : '') + '>2 张</option>' +
    '<option value="3"' + (d.count === 3 ? ' selected' : '') + '>3 张</option>' +
    '<option value="4"' + (d.count === 4 ? ' selected' : '') + '>4 张</option>' +
    '</select></label>' +
    '<input type="text" id="cg-seed" class="cg-input" style="width:128px;" placeholder="Seed（留空随机）" value="' + escapeHtml(d.seed) + '" />' +
    '</div>' +
    '<div class="cg-actions">' +
    '<span class="hint" style="margin:0;">作品独立保存在「自定义画作」分组，不混入章节正文；多张会自动合并为同一卡片多版本</span>' +
    '<div class="cg-actions-right">' +
    '<button type="button" id="btn-cg-clear" class="outline-btn" style="padding:6px 12px;font-size:12.5px;">清空输入</button>' +
    '<button type="button" id="btn-cg-submit" class="primary-btn" style="padding:6px 16px;font-size:13px;">🎨 开始画图</button>' +
    '</div></div></div></div>';
}

function compressImageFileToDataUrl(file, maxSide = 1280, quality = 0.88) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const src = String(reader.result || '');
      const img = new Image();
      img.onerror = () => resolve({ dataUrl: src, width: 0, height: 0 });
      img.onload = () => {
        const ow = img.naturalWidth || img.width || 0;
        const oh = img.naturalHeight || img.height || 0;
        if (!ow || !oh) { resolve({ dataUrl: src, width: 0, height: 0 }); return; }
        const scale = Math.min(1, maxSide / Math.max(ow, oh));
        const tw = Math.max(1, Math.round(ow * scale));
        const th = Math.max(1, Math.round(oh * scale));
        try {
          const canvas = document.createElement('canvas');
          canvas.width = tw;
          canvas.height = th;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, tw, th);
          const outUrl = canvas.toDataURL('image/jpeg', quality);
          resolve({ dataUrl: outUrl, width: ow, height: oh });
        } catch {
          resolve({ dataUrl: src, width: ow, height: oh });
        }
      };
      img.src = src;
    };
    reader.readAsDataURL(file);
  });
}

const YUANDIAN_GALLERY_API = 'https://uqililh--ai-gallery-serve.modal.run';

const WEB_GALLERY_SITE_CONFIG = {
  danbooru: {
    placeholder: '英文标签搜索（免费最多2个，如 genshin_impact maid）',
    defaultSort: 'hot',
    sorts: [
      { value: 'hot', label: '🔥 热门榜' },
      { value: 'fav', label: '⭐ 收藏榜' },
      { value: 'score', label: '👍 高分榜' },
      { value: 'latest', label: '🆕 最新' },
      { value: 'random', label: '🎲 随机' },
    ],
  },
  safebooru_d: {
    placeholder: '英文标签搜索（免费最多2个，如 1girl solo）',
    defaultSort: 'hot',
    sorts: [
      { value: 'hot', label: '🔥 热门榜' },
      { value: 'fav', label: '⭐ 收藏榜' },
      { value: 'score', label: '👍 高分榜' },
      { value: 'latest', label: '🆕 最新' },
      { value: 'random', label: '🎲 随机' },
    ],
  },
  civitai: {
    placeholder: '作者名或纯数字模型ID（留空看全站榜单）',
    defaultSort: 'reactions_week',
    sorts: [
      { value: 'reactions_week', label: '🔥 本周热赞' },
      { value: 'reactions_day', label: '⚡ 今日热赞' },
      { value: 'reactions_month', label: '🏆 本月热赞' },
      { value: 'reactions_all', label: '👑 历史热赞' },
      { value: 'newest', label: '🆕 最新发布' },
      { value: 'comments', label: '💬 最多热议' },
    ],
  },
  yuandian_ai: {
    placeholder: '提示词/标签搜索（支持中英文，如 1girl、少女）',
    defaultSort: 'all',
    sorts: [
      { value: 'all', label: '📦 全部软件' },
      { value: 'ComfyUI', label: '🧩 ComfyUI' },
      { value: 'NovelAI', label: '🎨 NovelAI' },
      { value: 'WebUI', label: '⚙️ WebUI' },
    ],
  },
  yuandian_tg: {
    placeholder: '标签关键词搜索（留空按软件筛选浏览）',
    defaultSort: 'all',
    sorts: [
      { value: 'all', label: '📦 全部软件' },
      { value: 'NovelAI', label: '🎨 NovelAI' },
      { value: 'ComfyUI', label: '🧩 ComfyUI' },
      { value: 'WebUI', label: '⚙️ WebUI' },
    ],
  },
  wallhaven: {
    placeholder: '英文关键词搜索（如 anime、cyberpunk，留空看二次元榜单）',
    defaultSort: 'toplist',
    sorts: [
      { value: 'toplist', label: '🔥 本月热榜' },
      { value: 'favorites', label: '⭐ 收藏榜' },
      { value: 'hot', label: '⚡ 近期热图' },
      { value: 'date_added', label: '🆕 最新' },
      { value: 'random', label: '🎲 随机' },
    ],
  },
  safebooru: {
    placeholder: '英文标签搜索（支持多标签，如 1girl solo）',
    defaultSort: 'hot',
    sorts: [
      { value: 'hot', label: '👍 高分榜' },
      { value: 'latest', label: '🆕 最新' },
      { value: 'random', label: '🎲 随机翻页' },
    ],
  },
};

function syncWebGalleryFilterUi(site = webGalleryState.site) {
  const cfg = WEB_GALLERY_SITE_CONFIG[site] || WEB_GALLERY_SITE_CONFIG.danbooru;
  const sortSel = $('#wg-sort');
  const validValues = cfg.sorts.map((o) => o.value);
  if (!validValues.includes(webGalleryState.sort)) {
    webGalleryState.sort = cfg.defaultSort;
  }
  if (sortSel) {
    sortSel.innerHTML = cfg.sorts.map((o) =>
      '<option value="' + escapeHtml(o.value) + '"' + (o.value === webGalleryState.sort ? ' selected' : '') + '>' + escapeHtml(o.label) + '</option>'
    ).join('');
    sortSel.value = webGalleryState.sort;
  }
  const qInput = $('#wg-query');
  if (qInput) qInput.placeholder = cfg.placeholder;
}

const webGalleryState = {
  site: 'danbooru',
  sort: 'hot',
  query: '',
  page: 1,
  cursors: [''],
  yuandianNav: null,
  yuandianContextKey: '',
  items: [],
  selectedItems: [],
  loading: false,
  picking: false,
};

function toStProxyUrl(rawUrl) {
  let origin = '';
  try {
    const topWin = _getStTop();
    if (topWin?.location?.origin && topWin.location.origin !== 'null') origin = topWin.location.origin;
  } catch {}
  return origin + '/proxy/' + encodeURIComponent(rawUrl);
}

function toWebGalleryImgUrl(rawUrl, preferDirect = false) {
  const u = String(rawUrl || '').trim();
  if (!u) return '';
  if (/^https?:\/\/cdn\.donmai\.us\//i.test(u)) {
    return 'https://i0.wp.com/' + u.replace(/^https?:\/\//i, '');
  }
  return preferDirect ? u : toStProxyUrl(u);
}

async function fetchWebGalleryResponse(url, preferDirect = false) {
  const tryDirect = async () => {
    const res = await fetch(url, { method: 'GET', mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res;
  };
  const tryProxy = async () => {
    const res = await _stFetch(toStProxyUrl(url), { method: 'GET', cache: 'no-store' });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      if (/CORS proxy is disabled/i.test(errTxt)) {
        throw new Error('酒馆未开启跨域代理（config.yaml 需设 enableCorsProxy: true）');
      }
      throw new Error('HTTP ' + res.status);
    }
    return res;
  };
  if (preferDirect) {
    try { return await tryDirect(); } catch (e1) {
      try { return await tryProxy(); } catch { throw e1; }
    }
  }
  try { return await tryProxy(); } catch (e1) {
    try { return await tryDirect(); } catch { throw e1; }
  }
}

async function loadRemoteImageAsRefDataUrl(imgUrl, maxSide = 1280, quality = 0.88, preferDirect = false) {
  const cleanUrl = String(imgUrl || '').trim();
  if (!/^https?:\/\//i.test(cleanUrl)) throw new Error('仅支持 http/https 图片链接');
  const fetchTarget = /^https?:\/\/cdn\.donmai\.us\//i.test(cleanUrl)
    ? ('https://i0.wp.com/' + cleanUrl.replace(/^https?:\/\//i, ''))
    : cleanUrl;
  const res = await fetchWebGalleryResponse(fetchTarget, preferDirect || fetchTarget !== cleanUrl);
  const blob = await res.blob();
  if (!blob || !blob.size) throw new Error('图片内容为空');
  const objUrl = URL.createObjectURL(blob);
  try {
    return await new Promise((resolve, reject) => {
      const img = new Image();
      img.onerror = () => reject(new Error('图片解码失败，可能不是有效图片直链'));
      img.onload = () => {
        const ow = img.naturalWidth || img.width || 0;
        const oh = img.naturalHeight || img.height || 0;
        if (!ow || !oh) { reject(new Error('无法读取图片尺寸')); return; }
        const scale = Math.min(1, maxSide / Math.max(ow, oh));
        const tw = Math.max(1, Math.round(ow * scale));
        const th = Math.max(1, Math.round(oh * scale));
        const canvas = document.createElement('canvas');
        canvas.width = tw;
        canvas.height = th;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, tw, th);
        resolve({ dataUrl: canvas.toDataURL('image/jpeg', quality), width: ow, height: oh });
      };
      img.src = objUrl;
    });
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

async function fetchYuandianGalleryItems({ collection = 'ai', software = 'all', query = '', page = 1 } = {}) {
  const cleanQ = String(query || '').trim();
  const cleanSw = (software && software !== 'all') ? String(software) : '';
  let context;
  if (collection === 'ai' && cleanQ) {
    context = { mode: 'search', collection: 'ai', q: cleanQ, type: 'all' };
  } else {
    context = { mode: 'images', collection };
    if (collection === 'tg' && cleanQ) context.tag_keyword = cleanQ;
    if (cleanSw) context.software = cleanSw;
  }
  const ctxKey = JSON.stringify(context);
  if (webGalleryState.yuandianContextKey !== ctxKey) {
    webGalleryState.yuandianContextKey = ctxKey;
    webGalleryState.yuandianNav = null;
  }
  const doPost = async (entry) => {
    const headers = { 'Content-Type': 'application/json' };
    if (entry?.header?.name && entry?.header?.value) {
      headers[entry.header.name] = entry.header.value;
    }
    const res = await fetch(YUANDIAN_GALLERY_API + '/api/browse' + (entry ? '' : '/start'), {
      method: 'POST',
      headers,
      credentials: 'omit',
      cache: 'no-store',
      body: JSON.stringify(entry ? { ticket: entry.ticket } : context),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(typeof data.detail === 'string' ? data.detail : ('HTTP ' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  };

  const entry = (page > 1 && webGalleryState.yuandianNav) ? webGalleryState.yuandianNav[String(page)] : null;
  let data;
  try {
    data = await doPost(entry);
  } catch (err) {
    if (!entry || err.status !== 403) throw err;
    webGalleryState.yuandianNav = null;
    data = await doPost(null);
  }
  webGalleryState.yuandianNav = data?.guard?.navigation || null;
  const rawList = Array.isArray(data?.items) ? data.items : [];
  const toAbs = (u) => (!u ? '' : (/^https?:\/\//i.test(u) ? u : (YUANDIAN_GALLERY_API + (u.startsWith('/') ? u : ('/' + u)))));
  const items = [];
  for (const p of rawList) {
    if (!p || typeof p !== 'object') continue;
    const previewUrl = toAbs(p.thumb_url || p.url || '');
    const fullUrl = toAbs(p.url || p.thumb_url || '');
    if (!previewUrl) continue;
    items.push({
      id: String(p.filename || items.length),
      site: collection === 'tg' ? 'yuandian_tg' : 'yuandian_ai',
      direct: true,
      previewUrl,
      fullUrl,
      width: Number(p.width || 0),
      height: Number(p.height || 0),
      score: 0,
      tags: [p.software, p.group_name, p.file_date].filter(Boolean).join(' · '),
    });
  }
  return {
    items,
    tagTruncated: false,
    nextCursor: '',
    actualPage: Number(data?.page || page),
    totalPages: Number(data?.total_pages || 0),
  };
}

async function fetchWebGalleryItems({ site = 'danbooru', sort = 'hot', query = '', page = 1, cursor = '' } = {}) {
  if (site === 'yuandian_ai' || site === 'yuandian_tg') {
    return fetchYuandianGalleryItems({
      collection: site === 'yuandian_tg' ? 'tg' : 'ai',
      software: sort,
      query,
      page,
    });
  }
  const tokens = String(query || '').trim().split(/\s+/).filter(Boolean);
  let apiUrl = '';
  let tagTruncated = false;
  let preferDirect = false;

  if (site === 'danbooru' || site === 'safebooru_d') {
    preferDirect = true;
    const host = site === 'safebooru_d' ? 'https://safebooru.donmai.us' : 'https://danbooru.donmai.us';
    const finalTags = tokens.slice(0, 2);
    if (tokens.length > 2) tagTruncated = true;
    if (finalTags.length < 2) {
      if (sort === 'hot') finalTags.push('order:rank');
      else if (sort === 'fav') finalTags.push('order:favcount');
      else if (sort === 'score') finalTags.push('order:score');
      else if (sort === 'random') finalTags.push('order:random');
    }
    const randSalt = sort === 'random' ? ('&_r=' + Date.now()) : '';
    apiUrl = host + '/posts.json?limit=24&page=' + Math.max(1, page) + (finalTags.length ? ('&tags=' + encodeURIComponent(finalTags.join(' '))) : '') + randSalt;
  } else if (site === 'civitai') {
    preferDirect = true;
    let cSort = 'Most Reactions';
    let cPeriod = 'Week';
    if (sort === 'reactions_day') { cSort = 'Most Reactions'; cPeriod = 'Day'; }
    else if (sort === 'reactions_month') { cSort = 'Most Reactions'; cPeriod = 'Month'; }
    else if (sort === 'reactions_all') { cSort = 'Most Reactions'; cPeriod = 'AllTime'; }
    else if (sort === 'newest') { cSort = 'Newest'; cPeriod = ''; }
    else if (sort === 'comments') { cSort = 'Most Comments'; cPeriod = 'Week'; }
    const cleanQ = String(query || '').trim();
    const extraFilter = cleanQ
      ? (/^\d+$/.test(cleanQ) ? ('&modelId=' + encodeURIComponent(cleanQ)) : ('&username=' + encodeURIComponent(cleanQ)))
      : '';
    apiUrl = 'https://civitai.com/api/v1/images?limit=24&sort=' + encodeURIComponent(cSort) +
      (cPeriod ? ('&period=' + encodeURIComponent(cPeriod)) : '') +
      extraFilter +
      (cursor ? ('&cursor=' + encodeURIComponent(cursor)) : '');
  } else if (site === 'wallhaven') {
    const cleanQ = String(query || '').trim();
    const wSort = ['toplist', 'favorites', 'hot', 'date_added', 'random'].includes(sort) ? sort : 'toplist';
    const seedPart = wSort === 'random' ? ('&seed=' + Math.random().toString(36).slice(2, 8)) : '';
    const rangePart = wSort === 'toplist' ? '&topRange=1M' : '';
    apiUrl = 'https://wallhaven.cc/api/v1/search?categories=010&purity=110&sorting=' + encodeURIComponent(wSort) +
      rangePart + seedPart + '&page=' + Math.max(1, page) +
      (cleanQ ? ('&q=' + encodeURIComponent(cleanQ)) : '');
  } else if (site === 'safebooru') {
    const finalTags = [...tokens];
    if (sort === 'hot' || sort === 'fav') finalTags.push('sort:score:desc');
    const effectivePid = sort === 'random' ? Math.floor(Math.random() * 80) : Math.max(0, page - 1);
    apiUrl = 'https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1&limit=24&pid=' + effectivePid + (finalTags.length ? ('&tags=' + encodeURIComponent(finalTags.join(' '))) : '');
  } else {
    throw new Error('未知图库站点: ' + site);
  }

  const res = await fetchWebGalleryResponse(apiUrl, preferDirect);
  const text = await res.text();
  let rawList = [];
  let nextCursor = '';
  if (text.trim()) {
    const parsed = JSON.parse(text);
    nextCursor = String(parsed?.metadata?.nextCursor || '');
    rawList = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed?.data) ? parsed.data : (Array.isArray(parsed?.post) ? parsed.post : [])));
  }
  const items = [];
  for (const p of rawList) {
    if (!p || typeof p !== 'object') continue;
    let previewUrl = '';
    let fullUrl = '';
    let width = 0;
    let height = 0;
    let score = 0;
    let tags = '';
    if (site === 'danbooru' || site === 'safebooru_d') {
      const ext = String(p.file_ext || '').toLowerCase();
      if (['mp4', 'webm', 'zip', 'swf'].includes(ext)) continue;
      previewUrl = p.preview_file_url || p.large_file_url || p.file_url || '';
      fullUrl = p.large_file_url || p.file_url || previewUrl;
      width = Number(p.image_width || 0);
      height = Number(p.image_height || 0);
      score = Number(p.score || 0);
      tags = String(p.tag_string || '');
    } else if (site === 'civitai') {
      const rawU = String(p.url || '');
      if (!rawU || /\.(mp4|webm)(\?|$)/i.test(rawU)) continue;
      previewUrl = rawU.includes('/original=true/') ? rawU.replace('/original=true/', '/width=450/') : rawU;
      fullUrl = rawU.includes('/original=true/') ? rawU.replace('/original=true/', '/width=1280/') : rawU;
      width = Number(p.width || 0);
      height = Number(p.height || 0);
      score = Number((p.stats?.likeCount || 0) + (p.stats?.heartCount || 0));
      tags = String(p.meta?.prompt || '');
    } else if (site === 'wallhaven') {
      previewUrl = p.thumbs?.large || p.thumbs?.original || p.path || '';
      fullUrl = p.path || previewUrl;
      width = Number(p.dimension_x || 0);
      height = Number(p.dimension_y || 0);
      score = Number(p.favorites || 0);
      tags = [p.resolution, p.category].filter(Boolean).join(' · ');
    } else if (site === 'safebooru') {
      previewUrl = p.preview_url || p.sample_url || p.file_url || '';
      fullUrl = p.sample_url || p.file_url || previewUrl;
      width = Number(p.width || 0);
      height = Number(p.height || 0);
      score = Number(p.score || 0);
      tags = String(p.tags || '');
    }
    if (!previewUrl || !/^https?:\/\//i.test(previewUrl)) continue;
    items.push({ id: String(p.id || items.length), site, direct: preferDirect, previewUrl, fullUrl, width, height, score, tags });
  }
  return { items, tagTruncated, nextCursor };
}

function getWebGalleryItemKey(it) {
  return String(it?.site || '') + ':' + String(it?.id || '');
}

function syncWebGalleryMultiBar() {
  const bar = $('#wg-multi-bar');
  const countEl = $('#wg-multi-count');
  if (!bar) return;
  const n = webGalleryState.selectedItems.length;
  bar.classList.toggle('hidden', n === 0);
  if (countEl) countEl.textContent = '已选 ' + n + ' 张（最多 8 张）';
  const fusionBtn = $('#btn-wg-multi-fusion');
  const batchBtn = $('#btn-wg-multi-batch');
  if (fusionBtn) fusionBtn.disabled = webGalleryState.picking || n < 1;
  if (batchBtn) batchBtn.disabled = webGalleryState.picking || n < 1;
  if ($('#btn-wg-multi-add')) $('#btn-wg-multi-add').disabled = webGalleryState.picking || n < 1;
}

function toggleWebGallerySelection(idx) {
  const it = webGalleryState.items[idx];
  if (!it) return;
  const key = getWebGalleryItemKey(it);
  const pos = webGalleryState.selectedItems.findIndex((x) => x.key === key);
  if (pos >= 0) {
    webGalleryState.selectedItems.splice(pos, 1);
  } else {
    if (webGalleryState.selectedItems.length >= 8) {
      showToast('单次最多多选 8 张图片', 2200);
      return;
    }
    webGalleryState.selectedItems.push({ ...it, key });
  }
  syncWebGalleryMultiBar();
  renderWebGalleryGrid();
}

function clearWebGallerySelection() {
  webGalleryState.selectedItems = [];
  syncWebGalleryMultiBar();
  renderWebGalleryGrid();
}

function renderWebGalleryGrid() {
  const grid = $('#wg-grid');
  if (!grid) return;
  syncWebGalleryMultiBar();
  if (webGalleryState.loading) {
    grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;padding:32px 10px;"><span class="spinner"></span><p style="margin-top:10px;">正在从图库加载图片...</p></div>';
    return;
  }
  if (!webGalleryState.items.length) {
    grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;padding:32px 10px;"><p>未找到图片，可尝试更换英文标签或切换图库站点</p></div>';
    return;
  }
  const selOrderMap = new Map();
  webGalleryState.selectedItems.forEach((s, i) => selOrderMap.set(s.key, i + 1));
  grid.innerHTML = webGalleryState.items.map((it, idx) => {
    const thumbSrc = toWebGalleryImgUrl(it.previewUrl, Boolean(it.direct));
    const meta = (it.width && it.height ? (it.width + '×' + it.height) : '') + (it.score ? (' · ♥' + it.score) : '');
    const selNum = selOrderMap.get(getWebGalleryItemKey(it)) || 0;
    return '<div class="wg-card' + (selNum ? ' is-selected' : '') + '">' +
      '<div class="wg-thumb-wrap" data-wg-preview="' + idx + '" title="点击查看大图">' +
      '<button type="button" class="wg-sel-btn' + (selNum ? ' selected' : '') + '" data-wg-toggle-sel="' + idx + '" title="' + (selNum ? '取消多选' : '勾选多选（可批量或融合反推）') + '">' + (selNum ? ('✓ ' + selNum) : '○') + '</button>' +
      '<img src="' + escapeHtml(thumbSrc) + '" alt="图库预览" class="wg-thumb" loading="lazy" referrerpolicy="no-referrer" />' +
      (meta ? ('<span class="wg-badge">' + escapeHtml(meta) + '</span>') : '') +
      '</div>' +
      '<div class="wg-card-actions">' +
      '<button type="button" class="outline-btn wg-btn" data-wg-pick="' + idx + '">📥 选图</button>' +
      '<button type="button" class="primary-btn wg-btn" data-wg-reverse="' + idx + '">✨ 选图反推</button>' +
      '</div>' +
      '</div>';
  }).join('');
}

async function loadWebGalleryPage(page = 1, resetCursors = false) {
  webGalleryState.page = Math.max(1, page);
  if (resetCursors || webGalleryState.page === 1) {
    webGalleryState.cursors = [''];
  }
  if (resetCursors) {
    webGalleryState.yuandianNav = null;
    webGalleryState.yuandianContextKey = '';
  }
  const cursor = webGalleryState.cursors[webGalleryState.page - 1] || '';
  webGalleryState.loading = true;
  const statusEl = $('#wg-status');
  const pageLabel = $('#wg-page-label');
  if (pageLabel) pageLabel.textContent = '第 ' + webGalleryState.page + ' 页';
  if ($('#btn-wg-prev')) $('#btn-wg-prev').disabled = webGalleryState.page <= 1;
  if (statusEl) statusEl.textContent = '正在拉取图库列表...';
  const bodyEl = $('#modal-web-gallery .wg-body');
  if (bodyEl) bodyEl.scrollTop = 0;
  renderWebGalleryGrid();
  try {
    const { items, tagTruncated, nextCursor, actualPage, totalPages } = await fetchWebGalleryItems({
      site: webGalleryState.site,
      sort: webGalleryState.sort,
      query: webGalleryState.query,
      page: webGalleryState.page,
      cursor,
    });
    if (actualPage && actualPage > 0) {
      webGalleryState.page = actualPage;
    }
    if (pageLabel) {
      pageLabel.textContent = totalPages ? ('第 ' + webGalleryState.page + ' / ' + totalPages + ' 页') : ('第 ' + webGalleryState.page + ' 页');
    }
    if ($('#btn-wg-prev')) $('#btn-wg-prev').disabled = webGalleryState.page <= 1;
    if (nextCursor) {
      webGalleryState.cursors[webGalleryState.page] = nextCursor;
    }
    webGalleryState.items = items;
    webGalleryState.loading = false;
    if (statusEl) {
      statusEl.textContent = '已加载 ' + items.length + ' 张（点击图片可放大预览；点「✨ 选图反推」一步到位）' +
        (tagTruncated ? ' · 注：Danbooru 免费接口最多支持 2 个标签，已自动截取前 2 个' : '');
    }
    renderWebGalleryGrid();
  } catch (err) {
    webGalleryState.items = [];
    webGalleryState.loading = false;
    if (statusEl) statusEl.textContent = '加载失败：' + err.message;
    renderWebGalleryGrid();
  }
}

function openWebGalleryModal() {
  const modal = $('#modal-web-gallery');
  if (!modal) return;
  if ($('#wg-site')) $('#wg-site').value = webGalleryState.site;
  syncWebGalleryFilterUi(webGalleryState.site);
  if ($('#wg-query')) $('#wg-query').value = webGalleryState.query;
  modal.classList.remove('hidden');
  if (!webGalleryState.items.length && !webGalleryState.loading) {
    loadWebGalleryPage(1);
  }
}

function getRefImageSignature(dataUrl) {
  const s = String(dataUrl || '');
  if (!s.startsWith('data:image/')) return '';
  return s.length + ':' + s.slice(0, 64) + ':' + s.slice(-64);
}

function getRefImagesSignature(refImages) {
  const arr = Array.isArray(refImages) ? refImages : [];
  return arr.map((x) => getRefImageSignature(x?.dataUrl)).filter(Boolean).join('|');
}

function addRefImagesToDraft(d, newItems = [], { replace = false, forceClearOldPrompt = false } = {}) {
  const list = ensureDraftRefImages(d);
  const prevSig = getRefImagesSignature(list);
  const incoming = (Array.isArray(newItems) ? newItems : [newItems])
    .filter((x) => x && String(x.dataUrl || '').startsWith('data:image/'));
  if (!incoming.length) return { added: 0, clearedOldPrompt: false, truncated: false };

  let nextList = replace ? [] : list.slice();
  const seenSigs = new Set(nextList.map((x) => getRefImageSignature(x.dataUrl)));
  let added = 0;
  let truncated = false;
  for (const item of incoming) {
    const sig = getRefImageSignature(item.dataUrl);
    if (!sig || seenSigs.has(sig)) continue;
    if (nextList.length >= 8) {
      truncated = true;
      break;
    }
    seenSigs.add(sig);
    nextList.push({
      id: 'ref_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      dataUrl: item.dataUrl,
      name: String(item.name || '参考图'),
      meta: String(item.meta || ''),
      prompt: '',
      title: '',
      status: 'idle',
      error: '',
    });
    added++;
  }
  d.refImages = nextList;
  syncDraftLegacyRefFields(d);

  const nextSig = getRefImagesSignature(nextList);
  const changedRef = Boolean(prevSig && nextSig && prevSig !== nextSig);
  const promptFromOldRef = Boolean(d.promptRefSig && nextSig && d.promptRefSig !== nextSig);
  let clearedOldPrompt = false;
  if ((forceClearOldPrompt || changedRef || promptFromOldRef) && (String(d.prompt || '').trim() || String(d.title || '').trim())) {
    d.prompt = '';
    d.title = '';
    d.promptRefSig = '';
    if ($('#cg-prompt')) $('#cg-prompt').value = '';
    if ($('#cg-title')) $('#cg-title').value = '';
    clearedOldPrompt = true;
  }
  return { added, clearedOldPrompt, truncated };
}

function removeRefImageFromDraft(d, idx) {
  const list = ensureDraftRefImages(d);
  if (idx < 0 || idx >= list.length) return;
  list.splice(idx, 1);
  syncDraftLegacyRefFields(d);
}

function clearAllRefImagesFromDraft(d) {
  d.refImages = [];
  syncDraftLegacyRefFields(d);
}

function applyNewRefImageToDraft(d, { dataUrl = '', name = '', meta = '', forceClearOldPrompt = false, replace = false } = {}) {
  const res = addRefImagesToDraft(d, [{ dataUrl, name, meta }], { replace, forceClearOldPrompt });
  return res.clearedOldPrompt;
}

async function applyWebGalleryMultiSelection(action = 'add') {
  if (webGalleryState.picking) return;
  const targets = webGalleryState.selectedItems.slice(0, 8);
  if (!targets.length) {
    showToast('请先点击图片左上角圆圈勾选图片', 2200);
    return;
  }
  webGalleryState.picking = true;
  syncWebGalleryMultiBar();
  showToast('正在批量拉取 ' + targets.length + ' 张图片...', 3000);
  const loaded = [];
  let failCount = 0;
  try {
    for (let i = 0; i < targets.length; i++) {
      const it = targets[i];
      try {
        const { dataUrl, width, height } = await loadRemoteImageAsRefDataUrl(it.fullUrl || it.previewUrl, 1280, 0.88, Boolean(it.direct));
        loaded.push({
          dataUrl,
          name: it.site + '_' + it.id + '.jpg',
          meta: (width && height) ? (width + '×' + height) : '',
        });
      } catch (e) {
        failCount++;
        console.warn('[图库多选] 拉取失败:', it.id, e);
      }
    }
    if (!loaded.length) {
      showToast('全部图片拉取失败，请换其他图片或站点重试', 3200);
      return;
    }
    const d = saveCustomDrawDraftFromDom();
    const shouldReplace = action === 'fusion' || action === 'batch';
    addRefImagesToDraft(d, loaded, { replace: shouldReplace, forceClearOldPrompt: shouldReplace });
    if (action === 'fusion' && d.refImages.length >= 2) {
      d.refMultiMode = 'fusion';
    } else if (action === 'batch' && d.refImages.length >= 2) {
      d.refMultiMode = 'batch';
    }
    webGalleryState.selectedItems = [];
    syncWebGalleryMultiBar();
    $('#modal-web-gallery')?.classList.add('hidden');
    renderGalleryGrid();
    if (action === 'fusion' || action === 'batch') {
      if (failCount > 0) {
        showToast('已拉取 ' + loaded.length + ' 张（' + failCount + ' 张失败），开始反推...', 2400);
      }
      await handleCustomAiPrompt();
    } else {
      showToast('已加入 ' + loaded.length + ' 张参考图' + (failCount ? ('（' + failCount + ' 张拉取失败）') : '') + '，可切换批量/融合模式后反推', 2800);
    }
  } finally {
    webGalleryState.picking = false;
    syncWebGalleryMultiBar();
  }
}

async function pickWebGalleryItem(idx, autoReverse = false) {
  if (webGalleryState.picking) return;
  const it = webGalleryState.items[idx];
  if (!it) return;
  webGalleryState.picking = true;
  showToast(autoReverse ? '正在拉取图片并准备反推...' : '正在拉取参考图...', 2400);
  try {
    const { dataUrl, width, height } = await loadRemoteImageAsRefDataUrl(it.fullUrl || it.previewUrl, 1280, 0.88, Boolean(it.direct));
    const d = saveCustomDrawDraftFromDom();
    const clearedOld = applyNewRefImageToDraft(d, {
      dataUrl,
      name: it.site + '_' + it.id + '.jpg',
      meta: (width && height) ? (width + '×' + height) : '',
      forceClearOldPrompt: Boolean(autoReverse),
      replace: Boolean(autoReverse),
    });
    $('#modal-web-gallery')?.classList.add('hidden');
    renderGalleryGrid();
    if (autoReverse) {
      await handleCustomAiPrompt();
    } else {
      showToast(clearedOld ? '已加入参考图（共 ' + d.refImages.length + ' 张，已清空旧图提示词）' : ('已加入参考图（共 ' + d.refImages.length + ' 张），可继续选图或点反推'), 2400);
    }
  } catch (err) {
    showToast('拉取失败: ' + err.message, 3600);
  } finally {
    webGalleryState.picking = false;
  }
}

async function pickDirectImageUrl(rawUrl, autoReverse = false) {
  const cleanUrl = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(cleanUrl)) {
    showToast('请输入以 http:// 或 https:// 开头的图片直链', 2400);
    return;
  }
  if (webGalleryState.picking) return;
  webGalleryState.picking = true;
  showToast('正在拉取直链图片...', 2400);
  try {
    const { dataUrl, width, height } = await loadRemoteImageAsRefDataUrl(cleanUrl, 1280, 0.88);
    const d = saveCustomDrawDraftFromDom();
    const baseName = cleanUrl.split('?')[0].split('/').pop() || 'web_ref.jpg';
    const clearedOld = applyNewRefImageToDraft(d, {
      dataUrl,
      name: baseName.slice(0, 48),
      meta: (width && height) ? (width + '×' + height) : '',
      forceClearOldPrompt: Boolean(autoReverse),
      replace: Boolean(autoReverse),
    });
    $('#modal-web-gallery')?.classList.add('hidden');
    renderGalleryGrid();
    if (autoReverse) {
      await handleCustomAiPrompt();
    } else {
      showToast(clearedOld ? '已加入参考图（共 ' + d.refImages.length + ' 张，已清空旧图提示词）' : ('已拉取参考图（共 ' + d.refImages.length + ' 张）'), 2400);
    }
  } catch (err) {
    showToast('拉取直链失败: ' + err.message, 3600);
  } finally {
    webGalleryState.picking = false;
  }
}

async function handleCustomBatchReverse() {
  const d = saveCustomDrawDraftFromDom();
  const refList = ensureDraftRefImages(d);
  if (!refList.length) return;
  const curCh = state.currentChapter;
  const chapterText = (!galleryStandaloneMode && d.useChapterText && curCh && Array.isArray(curCh.paragraphs) && curCh.paragraphs.length)
    ? ('【' + (curCh.title || ('第 ' + (state.currentChapterIdx + 1) + ' 章')) + '】\n' + curCh.paragraphs.join('\n')).trim()
    : '';
  const autoDraw = Boolean(d.batchAutoDraw);
  const book = autoDraw ? getActiveGalleryBook() : null;
  const concurrency = Math.max(1, Math.min(4, Number(d.batchConcurrency) || 3));
  const workerCount = Math.min(concurrency, refList.length);
  const abortCtrl = new AbortController();

  state._cgAiBusy = true;
  state._cgBatchRunning = true;
  state._cgBatchCancel = false;
  state._cgBatchAbort = abortCtrl;
  let okCount = 0;
  let errCount = 0;
  let queuedCount = 0;
  let finishedCount = 0;
  let activeCount = 0;
  let nextIdx = 0;

  for (const it of refList) {
    it.status = 'idle';
    it.error = '';
  }

  const refreshBatchProgress = () => {
    state._cgAiBusyText = workerCount > 1
      ? ('⏳ 并发反推 (' + finishedCount + '/' + refList.length + ' · 进行中' + activeCount + ')')
      : ('⏳ 批量反推 (' + Math.min(refList.length, finishedCount + 1) + '/' + refList.length + ')...');
    if (galleryScope === 'custom') renderGalleryGrid();
  };

  const runWorker = async () => {
    while (true) {
      if (state._cgBatchCancel || abortCtrl.signal.aborted) break;
      const i = nextIdx++;
      if (i >= refList.length) break;
      const item = refList[i];
      item.status = 'running';
      activeCount++;
      refreshBatchProgress();
      try {
        const res = await generateCustomPromptViaAI({
          idea: d.idea,
          bookCharacters: galleryStandaloneMode ? [] : (state.currentBook?.characters || []),
          useDna: galleryStandaloneMode ? false : d.useDna,
          chapterText,
          lang: d.lang,
          existingPrompt: '',
          refImageDataUrls: [item.dataUrl],
          customSystemPrompt: (d.showPresetEditor && !String(d.lang).startsWith('st:')) ? d.presetDraftText : '',
          signal: abortCtrl.signal,
          bypassPlanPool: workerCount > 1,
        });
        const out = typeof res === 'string' ? res : String(res?.prompt || '').trim();
        const outTitle = typeof res === 'object' ? String(res?.title || '').trim() : '';
        if (!out) throw new Error('AI 未返回有效提示词');
        item.prompt = out;
        item.title = outTitle || String(item.name || ('批量反推_' + (i + 1))).replace(/\.[^.]+$/, '').slice(0, 24);
        item.status = 'done';
        okCount++;
        d.prompt = out;
        d.title = item.title;
        d.promptRefSig = getRefImageSignature(item.dataUrl);
        if (autoDraw && book && !state._cgBatchCancel) {
          await enqueueCustomGalleryJob({
            book,
            prompt: out,
            title: item.title,
            d,
            switchTab: false,
            silentToast: true,
          });
          queuedCount++;
        }
      } catch (err) {
        if (err?.name === 'AbortError' || state._cgBatchCancel) {
          item.status = 'idle';
          item.error = '';
        } else {
          item.status = 'error';
          item.error = err?.message || String(err);
          errCount++;
        }
      } finally {
        activeCount = Math.max(0, activeCount - 1);
        finishedCount++;
        refreshBatchProgress();
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    const stopped = Boolean(state._cgBatchCancel);
    if (stopped) {
      showToast('⏹ 已停止批量反推（已完成 ' + okCount + ' 张' + (queuedCount ? ('，已入队画图 ' + queuedCount + ' 张') : '') + '）', 3200);
    } else if (queuedCount > 0) {
      showToast('⚡ 批量反推完成：成功 ' + okCount + ' 张' + (errCount ? ('，失败 ' + errCount + ' 张') : '') + '，已自动加入生图队列 ' + queuedCount + ' 组', 3600);
      if (errCount === 0) {
        galleryScope = 'queue';
        $('#gal-tab-all')?.classList.remove('active');
        $('#gal-tab-chapters')?.classList.remove('active');
        $('#gal-tab-custom')?.classList.remove('active');
        $('#gal-tab-queue')?.classList.add('active');
        await refreshGalleryData(true);
      }
    } else {
      showToast('⚡ 批量反推完成：成功 ' + okCount + ' 张' + (errCount ? ('，失败 ' + errCount + ' 张') : '') + '（点击缩略图可查看各图提示词）', 3400);
    }
  } finally {
    state._cgAiBusy = false;
    state._cgBatchRunning = false;
    state._cgBatchCancel = false;
    state._cgBatchAbort = null;
    state._cgAiBusyText = '';
    if (galleryScope === 'custom') renderGalleryGrid();
  }
}

async function enqueueAllBatchDoneResults() {
  const book = getActiveGalleryBook();
  if (!book) return;
  const d = saveCustomDrawDraftFromDom();
  const doneList = ensureDraftRefImages(d).filter((x) => x.status === 'done' && String(x.prompt || '').trim());
  if (!doneList.length) {
    showToast('当前没有已反推完成的图片', 2200);
    return;
  }
  for (let i = 0; i < doneList.length; i++) {
    const it = doneList[i];
    await enqueueCustomGalleryJob({
      book,
      prompt: it.prompt.trim(),
      title: it.title || String(it.name || ('批量反推_' + (i + 1))).replace(/\.[^.]+$/, '').slice(0, 24),
      d,
      switchTab: false,
      silentToast: true,
    });
  }
  galleryScope = 'queue';
  $('#gal-tab-all')?.classList.remove('active');
  $('#gal-tab-chapters')?.classList.remove('active');
  $('#gal-tab-custom')?.classList.remove('active');
  $('#gal-tab-queue')?.classList.add('active');
  await refreshGalleryData(true);
  showToast('已将全部 ' + doneList.length + ' 组反推结果加入生图队列', 2800);
}

async function handleCustomAiPrompt() {
  if (state._cgAiBusy) return;
  const d = saveCustomDrawDraftFromDom();
  const refList = ensureDraftRefImages(d);
  if (refList.length >= 2 && d.refMultiMode === 'batch') {
    await handleCustomBatchReverse();
    return;
  }
  const curCh = state.currentChapter;
  const chapterText = (!galleryStandaloneMode && d.useChapterText && curCh && Array.isArray(curCh.paragraphs) && curCh.paragraphs.length)
    ? ('【' + (curCh.title || ('第 ' + (state.currentChapterIdx + 1) + ' 章')) + '】\n' + curCh.paragraphs.join('\n')).trim()
    : '';
  if (!d.idea.trim() && !d.prompt.trim() && !refList.length && !chapterText) {
    showToast('请先上传参考图、勾选看本章正文，或输入画面想法 / 已有提示词', 2400);
    return;
  }
  const usedRefSig = getRefImagesSignature(refList);
  const effectiveExistingPrompt = (usedRefSig && d.promptRefSig && d.promptRefSig !== usedRefSig) ? '' : d.prompt;
  state._cgAiBusy = true;
  state._cgAiBusyText = refList.length >= 2
    ? ('⏳ 多图融合反推中 (' + refList.length + '张)...')
    : (refList.length === 1 ? '⏳ AI 反推中...' : '⏳ AI 编写中...');
  const btn = $('#btn-cg-ai-prompt');
  if (btn) { btn.disabled = true; btn.textContent = state._cgAiBusyText; }
  try {
    const res = await generateCustomPromptViaAI({
      idea: d.idea,
      bookCharacters: galleryStandaloneMode ? [] : (state.currentBook?.characters || []),
      useDna: galleryStandaloneMode ? false : d.useDna,
      chapterText,
      lang: d.lang,
      existingPrompt: effectiveExistingPrompt,
      refImageDataUrls: refList.map((x) => x.dataUrl),
      customSystemPrompt: (d.showPresetEditor && !String(d.lang).startsWith('st:')) ? d.presetDraftText : '',
    });
    const out = typeof res === 'string' ? res : String(res?.prompt || '').trim();
    const outTitle = typeof res === 'object' ? String(res?.title || '').trim() : '';
    const dnaNames = typeof res === 'object' && Array.isArray(res?.matchedDnaNames) ? res.matchedDnaNames : [];
    if (!out) throw new Error('AI 未返回有效提示词');
    d.prompt = out;
    d.promptRefSig = usedRefSig;
    if ($('#cg-prompt')) $('#cg-prompt').value = out;
    if (outTitle && (!d.title.trim() || !effectiveExistingPrompt)) {
      d.title = outTitle;
      if ($('#cg-title')) $('#cg-title').value = outTitle;
    }
    const tags = [];
    if (refList.length >= 2) tags.push('融合 ' + refList.length + ' 张图');
    if (chapterText) tags.push('本章正文');
    if (dnaNames.length) tags.push('DNA：' + dnaNames.join('、'));
    showToast(tags.length ? ('✨ 已生成提示词（已带入' + tags.join(' + ') + '）') : '✨ AI 已生成提示词，可直接修改后画图', 2800);
  } catch (err) {
    showToast('AI 写词失败: ' + err.message, 4000);
  } finally {
    state._cgAiBusy = false;
    state._cgAiBusyText = '';
    if (galleryScope === 'custom') renderGalleryGrid();
  }
}

async function enqueueCustomGalleryJob({ book, prompt, title = '', d = null, switchTab = false, silentToast = false } = {}) {
  if (!book || !String(prompt || '').trim()) return;
  const draft = d || getCustomDrawDraft();
  const cleanPrompt = String(prompt).trim();
  const snappedW = Math.max(256, Math.min(2048, Math.round((Number(draft.width) || 832) / 64) * 64));
  const snappedH = Math.max(256, Math.min(2048, Math.round((Number(draft.height) || 1216) / 64) * 64));
  const count = Math.max(1, Math.min(4, Number(draft.count) || 1));
  const rawSeed = String(draft.seed || '').trim();
  const fixedSeed = rawSeed && /^\d+$/.test(rawSeed) ? Number(rawSeed) : null;
  const titleBase = String(title || '').trim() || (draft.idea.trim() || cleanPrompt).slice(0, 18);
  const illId = 'custom_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);

  const rec = {
    id: illId,
    title: titleBase,
    basePrompt: cleanPrompt,
    flatPrompt: cleanPrompt,
    characters: [],
    size: { width: snappedW, height: snappedH },
    paragraphIndex: -1,
    status: getImageGenPendingCount() > 0 ? 'queued' : 'generating',
    isCustom: true,
    createdAt: new Date().toISOString(),
    versions: [],
    activeVersion: 0,
  };

  const bucket = await getGalleryBucket(book.id, CUSTOM_GALLERY_CH_IDX);
  bucket.illustrations.unshift(rec);
  await saveChapter(book.id, CUSTOM_GALLERY_CH_IDX, bucket);
  setLiveImgStatus(book.id, CUSTOM_GALLERY_CH_IDX, illId, rec.status);

  if (switchTab) {
    galleryScope = 'queue';
    $('#gal-tab-all')?.classList.remove('active');
    $('#gal-tab-chapters')?.classList.remove('active');
    $('#gal-tab-custom')?.classList.remove('active');
    $('#gal-tab-queue')?.classList.add('active');
    await refreshGalleryData(true);
  }
  if (!silentToast) {
    showToast('已加入生图队列（' + count + ' 张 · ' + snappedW + '×' + snappedH + '）', 2400);
  }

  const backendChoice = draft.backend || 'follow';
  // Run sequentially in background via shared image gen queue
  (async () => {
    try {
      const effective = resolveEffectiveConfig({
        ...state.readerConfig,
        ...(backendChoice !== 'follow' ? { mode: backendChoice } : {}),
      });
      for (let i = 0; i < count; i++) {
        const seedOverride = fixedSeed != null ? (fixedSeed + i) : undefined;
        const gen = await enqueueImageGenSlot(() => {
          const item = {
            ...rec,
            basePrompt: cleanPrompt,
            flatPrompt: cleanPrompt,
            characters: [],
            forceSize: { width: snappedW, height: snappedH },
            ...(seedOverride !== undefined ? { seed: seedOverride, forceSeed: seedOverride } : {}),
          };
          return effective.mode === 'comfyui'
            ? generateViaComfyUI(effective, item, null)
            : generateViaNovelAI(effective, item, null);
        }, null, () => {
          setLiveImgStatus(book.id, CUSTOM_GALLERY_CH_IDX, illId, 'generating');
          if (!$('#modal-gallery')?.classList.contains('hidden') && galleryScope === 'queue') {
            refreshGalleryData(true).catch(() => {});
          }
        });
        const newImgId = await saveImageBlob(book.id, gen.blob);
        const curBucket = await getGalleryBucket(book.id, CUSTOM_GALLERY_CH_IDX);
        const targetRec = (curBucket.illustrations || []).find((x) => x.id === illId);
        if (!targetRec) break;
        const vers = ensureIllVersions(targetRec);
        vers.push({
          imageId: newImgId,
          genMeta: gen.meta,
          prompt: cleanPrompt,
          flatPrompt: cleanPrompt,
          basePrompt: cleanPrompt,
          characters: [],
          createdAt: new Date().toISOString(),
        });
        applyIllActiveVersion(targetRec, vers.length - 1);
        targetRec.status = 'done';
        delete targetRec.error;
        await saveChapter(book.id, CUSTOM_GALLERY_CH_IDX, curBucket);
      }
      setLiveImgStatus(book.id, CUSTOM_GALLERY_CH_IDX, illId, '');
      await refreshGalleryData(true);
      showToast('自定义画作「' + titleBase + '」已完成（' + count + ' 版）', 3000);
    } catch (err) {
      setLiveImgStatus(book.id, CUSTOM_GALLERY_CH_IDX, illId, '');
      const curBucket = await getGalleryBucket(book.id, CUSTOM_GALLERY_CH_IDX);
      const targetRec = (curBucket.illustrations || []).find((x) => x.id === illId);
      if (targetRec && !targetRec.imageId) {
        targetRec.status = 'error';
        targetRec.error = err.message || String(err);
        await saveChapter(book.id, CUSTOM_GALLERY_CH_IDX, curBucket);
      }
      await refreshGalleryData(true);
      showToast('自定义画图失败: ' + (err.message || err), 4500);
    }
  })();
}

async function startCustomGalleryGeneration() {
  const book = getActiveGalleryBook();
  if (!book) return;
  const d = saveCustomDrawDraftFromDom();
  const prompt = d.prompt.trim();
  if (!prompt) {
    showToast('请先输入生图提示词（或点 AI 生成）', 2400);
    return;
  }
  await enqueueCustomGalleryJob({
    book,
    prompt,
    title: d.title,
    d,
    switchTab: true,
    silentToast: false,
  });
}

function getGalleryTargetClearChIdx() {
  if (galleryScope === 'custom') return CUSTOM_GALLERY_CH_IDX;
  if (galleryScope === 'chapters' && galleryActiveAlbumChIdx != null) return Number(galleryActiveAlbumChIdx);
  if (galleryScope === 'all' && galleryChapterFilter !== 'all') return Number(galleryChapterFilter);
  return state.currentChapterIdx >= 0 ? Number(state.currentChapterIdx) : null;
}

function updateGalleryClearChBtn() {
  const btn = $('#btn-clear-ch-imgs');
  if (!btn) return;
  const targetIdx = getGalleryTargetClearChIdx();
  if (targetIdx == null || targetIdx < CUSTOM_GALLERY_CH_IDX) {
    btn.classList.add('hidden');
    return;
  }
  btn.classList.remove('hidden');
  if (isCustomGalleryCh(targetIdx)) {
    btn.textContent = '🗑️ 清空自定义画作';
    return;
  }
  const isCur = targetIdx === Number(state.currentChapterIdx);
  btn.textContent = isCur ? '🗑️ 清空本章图片' : ('🗑️ 清空第 ' + (targetIdx + 1) + ' 章图片');
}

async function clearChapterIllustrations(targetChIdx = null) {
  const book = state.currentBook;
  if (!book) return;
  const chIdx = targetChIdx != null ? Number(targetChIdx) : getGalleryTargetClearChIdx();
  if (chIdx == null || Number.isNaN(chIdx) || chIdx < CUSTOM_GALLERY_CH_IDX) {
    showToast('当前未选中可清空的章节', 2200);
    return;
  }
  const artMap = await _loadBookArt(book.id);
  const k = String(chIdx);
  const ills = artMap?.[k]?.illustrations || [];
  const imgIds = [];
  for (const ill of ills) {
    for (const imgId of collectIllImageIds(ill)) imgIds.push(imgId);
  }
  const chTitle = isCustomGalleryCh(chIdx) ? CUSTOM_GALLERY_TITLE : ((book.chapters?.[chIdx]?.title) || ('第 ' + (chIdx + 1) + ' 章'));
  if (ills.length === 0 && imgIds.length === 0) {
    showToast('「' + chTitle + '」目前没有已生成的插图', 2200);
    return;
  }
  const ok = window.confirm('确定要清空「' + chTitle + '」共 ' + ills.length + ' 条插图记录（含 ' + imgIds.length + ' 张图片文件）吗？\n\n不会删除小说正文与本书 DNA 档案，此操作不可撤销。');
  if (!ok) return;

  if (state.genAbort && state.genTarget?.bookId === book.id && Number(state.genTarget?.chIdx) === chIdx) {
    try { state.genAbort.abort(); } catch {}
    state.genAbort = null;
    state.genTarget = null;
    $('#gen-banner')?.classList.add('hidden');
  }

  const btn = $('#btn-clear-ch-imgs');
  if (btn) { btn.disabled = true; btn.textContent = '清空中...'; }
  try {
    const BATCH = 6;
    for (let i = 0; i < imgIds.length; i += BATCH) {
      const slice = imgIds.slice(i, i + BATCH);
      await Promise.all(slice.map(async (imgId) => {
        await deleteImageBlob(imgId);
      }));
    }
    const now = new Date().toISOString();
    await enqueueArtSave(book.id, async () => {
      const freshArt = await _loadBookArt(book.id);
      if (freshArt[k]?.dnaExtracted) {
        freshArt[k] = { illustrations: [], plannedFloors: [], ledger: '', lastLlmRaw: '', dnaExtracted: true, updatedAt: now };
      } else {
        delete freshArt[k];
      }
      _artCache.set(book.id, freshArt);
      await _uploadJsonFile('nr_' + book.id + '_art.json', freshArt);
    });
    _bookAutoCoverCache.delete(book.id);
    if (book.coverImageId && imgIds.includes(book.coverImageId)) book.coverImageId = '';
    if (Array.isArray(book.chapters) && book.chapters[chIdx]) {
      book.chapters[chIdx] = { ...book.chapters[chIdx], illustrationCount: 0 };
    }
    book.totalIllustrations = (book.chapters || []).reduce((sum, c) => sum + (Number(c?.illustrationCount) || 0), 0);
    await saveBookMeta(book);
    state.currentBook = book;

    if (Number(state.currentChapterIdx) === chIdx) {
      state.currentChapter = await getChapter(book.id, chIdx);
      $('#chapter-ledger-badge')?.classList.add('hidden');
      await renderChapterBody();
    }
    if (galleryActiveAlbumChIdx === chIdx) galleryActiveAlbumChIdx = null;
    if (String(galleryChapterFilter) === String(chIdx)) galleryChapterFilter = 'all';
    renderToc($('#toc-search')?.value || '');
    await openGalleryModal();
    showToast('已清空「' + chTitle + '」共 ' + imgIds.length + ' 张插图', 3000);
  } catch (err) {
    showToast('清空本章失败：' + (err?.message || err), 4000);
  } finally {
    if (btn) btn.disabled = false;
    updateGalleryClearChBtn();
  }
}

async function clearAllBookIllustrations() {
  const book = getActiveGalleryBook();
  if (!book) return;
  const artMap = await _loadBookArt(book.id);
  const allImgIds = [];
  let totalCards = 0;
  for (const k of Object.keys(artMap || {})) {
    const ills = artMap[k]?.illustrations || [];
    totalCards += ills.length;
    for (const ill of ills) {
      for (const imgId of collectIllImageIds(ill)) allImgIds.push(imgId);
    }
  }
  if (totalCards === 0 && allImgIds.length === 0) {
    showToast('本书目前没有已生成的插图', 2200);
    return;
  }
  const ok = window.confirm('确定要清空《' + book.title + '》全书共 ' + totalCards + ' 条插图记录（含 ' + allImgIds.length + ' 张图片文件）吗？\n\n不会删除小说正文与本书 DNA 档案，此操作不可撤销。');
  if (!ok) return;

  stopClientPreload(false);
  if (state.genAbort) { try { state.genAbort.abort(); } catch {} state.genAbort = null; state.genTarget = null; $('#gen-banner')?.classList.add('hidden'); }

  const btn = $('#btn-clear-all-book-imgs');
  if (btn) { btn.disabled = true; btn.textContent = '清空中...'; }
  try {
    const BATCH = 6;
    for (let i = 0; i < allImgIds.length; i += BATCH) {
      const slice = allImgIds.slice(i, i + BATCH);
      await Promise.all(slice.map(async (imgId) => {
        await deleteImageBlob(imgId);
      }));
    }
    const now = new Date().toISOString();
    const cleanedArt = {};
    for (const k of Object.keys(artMap || {})) {
      if (artMap[k]?.dnaExtracted) {
        cleanedArt[k] = { illustrations: [], ledger: '', lastLlmRaw: '', dnaExtracted: true, updatedAt: now };
      }
    }
    await enqueueArtSave(book.id, async () => {
      _artCache.set(book.id, cleanedArt);
      await _uploadJsonFile('nr_' + book.id + '_art.json', cleanedArt);
    });
    if (book.isStandaloneStudio) {
      await refreshGalleryData(true);
      showToast('已清空独立画室全部 ' + allImgIds.length + ' 张图片', 3000);
    } else {
      _bookAutoCoverCache.delete(book.id);
      if (book.coverImageId && allImgIds.includes(book.coverImageId)) book.coverImageId = '';

      book.chapters = (book.chapters || []).map((c) => ({ ...c, illustrationCount: 0 }));
      book.totalIllustrations = 0;
      await saveBookMeta(book);
      state.currentBook = book;

      if (state.currentChapterIdx >= 0) {
        state.currentChapter = await getChapter(book.id, state.currentChapterIdx);
        $('#chapter-ledger-badge')?.classList.add('hidden');
        await renderChapterBody();
      }
      renderToc($('#toc-search')?.value || '');
      await openGalleryModal();
      showToast('已清空本书全部 ' + allImgIds.length + ' 张插图（正文与 DNA 档案已保留）', 3500);
    }
  } catch (err) {
    showToast('清空失败：' + (err?.message || err), 4000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = book.isStandaloneStudio ? '🗑️ 清空画室图片' : '🗑️ 清空本书所有图片'; }
  }
}

let galleryQueueCache = [];
let _galleryAutoRefreshTimer = null;
const _liveImgStatusMap = new Map(); // key: bookId:chapterIdx:illId -> 'generating' | 'queued'

function setLiveImgStatus(bookId, chapterIdx, illId, status) {
  if (!bookId || chapterIdx == null || !illId) return;
  const k = bookId + ':' + chapterIdx + ':' + illId;
  if (status) _liveImgStatusMap.set(k, status);
  else _liveImgStatusMap.delete(k);
}

function getLiveImgStatus(bookId, chapterIdx, illId) {
  if (!bookId || chapterIdx == null || !illId) return '';
  return _liveImgStatusMap.get(bookId + ':' + chapterIdx + ':' + illId) || '';
}

function resolveLiveOrSanitizedIllStatus(bookId, chIdx, ill) {
  if (!ill) return 'pending';
  const liveSt = (bookId && chIdx != null) ? (_liveImgStatusMap.get(bookId + ':' + chIdx + ':' + ill.id) || '') : '';
  if (liveSt) return liveSt;
  const inPreload = (preloadMgr.imgQueue || []).some((q) => q && q.bookId === bookId && q.chapterIdx === chIdx && q.illId === ill.id);
  if (inPreload) return 'queued';
  const rawSt = String(ill.status || '');
  if (rawSt === 'generating' || rawSt === 'queued') {
    return ill.imageId ? 'done' : 'pending';
  }
  return rawSt || (ill.imageId ? 'done' : 'pending');
}

function updateGalleryQueueTabBadge() {
  const tab = $('#gal-tab-queue');
  if (!tab) return;
  const n = galleryQueueCache.length;
  tab.textContent = n > 0 ? ('⏳ 生图队列 (' + n + ')') : '⏳ 生图队列';
}

async function refreshGalleryData(renderNow = true) {
  const book = getActiveGalleryBook();
  if (!book) return;
  const [artMap, bookDnaObj] = await Promise.all([
    _loadBookArt(book.id),
    (!book.isStandaloneStudio && typeof loadBookDna === 'function') ? loadBookDna(book.id).catch(() => ({ entries: {} })) : Promise.resolve({ entries: {} }),
  ]);
  state._galleryBookDnaEntries = book.isStandaloneStudio ? {} : (bookDnaObj?.entries || {});
  const items = [];
  const queue = [];
  const chKeySet = new Set(Object.keys(artMap || {}).map(Number).filter((n) => !Number.isNaN(n)));
  if (state.currentChapter && state.currentChapterIdx != null) chKeySet.add(Number(state.currentChapterIdx));
  const chKeys = Array.from(chKeySet).sort((a, b) => a - b);
  const preloadImgSet = new Set((preloadMgr.imgQueue || []).filter((t) => t && t.bookId === book.id).map((t) => t.chapterIdx + ':' + t.illId));

  for (const chIdx of chKeys) {
    const chMeta = (book.chapters || []).find((c) => c.index === chIdx);
    const chTitle = isCustomGalleryCh(chIdx) ? CUSTOM_GALLERY_TITLE : (chMeta?.title || ('第 ' + (chIdx + 1) + ' 章'));
    const isLiveCur = state.currentChapter && Number(state.currentChapterIdx) === chIdx;
    const ills = isLiveCur && Array.isArray(state.currentChapter.illustrations)
      ? state.currentChapter.illustrations
      : (artMap[String(chIdx)]?.illustrations || []);
    for (let i = 0; i < ills.length; i++) {
      const ill = ills[i];
      if (!ill) continue;
      const liveSt = _liveImgStatusMap.get(book.id + ':' + chIdx + ':' + ill.id) || '';
      const st = resolveLiveOrSanitizedIllStatus(book.id, chIdx, ill);
      const inQueue = Boolean(liveSt) || preloadImgSet.has(chIdx + ':' + ill.id) || !ill.imageId || st === 'generating' || st === 'queued' || st === 'pending' || st === 'error';
      if (ill.imageId && st !== 'generating') {
        const url = await getBlobUrl(ill.imageId);
        items.push({ chapterIdx: chIdx, chapterTitle: chTitle, ill, url });
      }
      if (inQueue) {
        let normStatus = st || 'pending';
        if (normStatus === 'pending' && preloadImgSet.has(chIdx + ':' + ill.id)) normStatus = 'queued';
        queue.push({ chapterIdx: chIdx, chapterTitle: chTitle, ill, order: i, status: normStatus });
      }
    }
  }
  const prio = { generating: 0, queued: 1, pending: 2, error: 3 };
  queue.sort((a, b) => {
    const pa = prio[a.status] ?? 9;
    const pb = prio[b.status] ?? 9;
    if (pa !== pb) return pa - pb;
    if (a.chapterIdx !== b.chapterIdx) return a.chapterIdx - b.chapterIdx;
    return a.order - b.order;
  });
  const prevDoneCount = galleryItemsCache.length;
  galleryItemsCache = items;
  galleryQueueCache = queue;
  updateGalleryQueueTabBadge();
  if (renderNow) {
    if (prevDoneCount !== items.length) populateGalleryChapterFilter();
    renderGalleryGrid();
  }
}

function stopGalleryAutoRefresh() {
  if (_galleryAutoRefreshTimer) {
    clearInterval(_galleryAutoRefreshTimer);
    _galleryAutoRefreshTimer = null;
  }
}

function startGalleryAutoRefresh() {
  stopGalleryAutoRefresh();
  _galleryAutoRefreshTimer = setInterval(() => {
    const modal = $('#modal-gallery');
    if (!modal || modal.classList.contains('hidden')) {
      stopGalleryAutoRefresh();
      return;
    }
    const shouldRender = galleryScope === 'queue' || galleryQueueCache.length > 0 || Boolean(state.genTarget) || preloadMgr.imgRunning || preloadMgr.llmRunning;
    if (shouldRender) {
      refreshGalleryData(galleryScope === 'queue').catch(() => {});
    }
  }, 2000);
}

async function openGalleryModal() {
  if (!state.currentBook) return;
  galleryStandaloneMode = false;
  galleryScope = 'all';
  galleryChapterFilter = 'all';
  galleryActiveAlbumChIdx = null;
  if ($('#gallery-modal-title')) $('#gallery-modal-title').textContent = '本书插图画廊';
  if ($('#gal-tab-all')) $('#gal-tab-all').textContent = '🖼️ 全部图片';
  $('#gal-tab-chapters')?.classList.remove('hidden');
  $('#gal-ch-filter')?.classList.remove('hidden');
  $('#btn-clear-ch-imgs')?.classList.remove('hidden');
  const clearChBtn = $('#btn-clear-ch-imgs');
  if (clearChBtn) clearChBtn.onclick = () => clearChapterIllustrations();
  const clearBtn = $('#btn-clear-all-book-imgs');
  if (clearBtn) {
    clearBtn.textContent = '🗑️ 清空本书所有图片';
    clearBtn.onclick = clearAllBookIllustrations;
  }
  $('#gal-tab-all')?.classList.add('active');
  $('#gal-tab-chapters')?.classList.remove('active');
  $('#gal-tab-queue')?.classList.remove('active');
  $('#gal-tab-custom')?.classList.remove('active');
  $('#modal-gallery').classList.remove('hidden');
  $('#gallery-grid').className = '';
  $('#gallery-grid').innerHTML = '<p class="hint" style="text-align:center;padding:24px 0;">正在加载全书插图...</p>';

  await refreshGalleryData(false);
  populateGalleryChapterFilter();
  renderGalleryGrid();
  startGalleryAutoRefresh();
}

async function openStandaloneStudioGallery() {
  galleryStandaloneMode = true;
  galleryScope = 'custom';
  galleryChapterFilter = 'all';
  galleryActiveAlbumChIdx = null;
  if ($('#gallery-modal-title')) $('#gallery-modal-title').textContent = '🎨 独立画室 · 自定义画图';
  if ($('#gal-tab-all')) $('#gal-tab-all').textContent = '🖼️ 全部画作';
  $('#gal-tab-chapters')?.classList.add('hidden');
  $('#gal-ch-filter')?.classList.add('hidden');
  $('#btn-clear-ch-imgs')?.classList.add('hidden');
  const clearBtn = $('#btn-clear-all-book-imgs');
  if (clearBtn) {
    clearBtn.textContent = '🗑️ 清空画室图片';
    clearBtn.onclick = clearAllBookIllustrations;
  }
  $('#gal-tab-all')?.classList.remove('active');
  $('#gal-tab-chapters')?.classList.remove('active');
  $('#gal-tab-queue')?.classList.remove('active');
  $('#gal-tab-custom')?.classList.add('active');
  $('#modal-gallery').classList.remove('hidden');
  await refreshGalleryData(false);
  renderGalleryGrid();
  startGalleryAutoRefresh();
}

function getGalleryChapterGroups() {
  const map = new Map();
  for (const item of galleryItemsCache) {
    if (!map.has(item.chapterIdx)) {
      map.set(item.chapterIdx, { chapterIdx: item.chapterIdx, chapterTitle: item.chapterTitle, items: [] });
    }
    map.get(item.chapterIdx).items.push(item);
  }
  return Array.from(map.values()).sort((a, b) => a.chapterIdx - b.chapterIdx);
}

function populateGalleryChapterFilter() {
  const sel = $('#gal-ch-filter');
  if (!sel) return;
  const groups = getGalleryChapterGroups();
  const opts = ['<option value="all">全部章节 (' + galleryItemsCache.length + ')</option>'];
  for (const g of groups) {
    const curMark = g.chapterIdx === state.currentChapterIdx ? ' · 当前' : '';
    const label = isCustomGalleryCh(g.chapterIdx) ? (CUSTOM_GALLERY_TITLE + ' (' + g.items.length + '张)') : ('第 ' + (g.chapterIdx + 1) + ' 章 (' + g.items.length + '张)' + curMark);
    opts.push('<option value="' + g.chapterIdx + '">' + escapeHtml(label) + '</option>');
  }
  sel.innerHTML = opts.join('');
  sel.value = galleryChapterFilter;
}

function getGalleryMasonryColCount() {
  const w = window.innerWidth || 400;
  if (w >= 860) return 4;
  if (w >= 560) return 3;
  return 2;
}

function renderMasonryHtml(cardHtmlList) {
  const colCount = getGalleryMasonryColCount();
  const cols = Array.from({ length: colCount }, () => []);
  // 严格按从左到右顺序分配（左、右、左下、右下...）
  for (let i = 0; i < cardHtmlList.length; i++) {
    cols[i % colCount].push(cardHtmlList[i]);
  }
  return '<div class="gallery-masonry">' +
    cols.map((c) => '<div class="gallery-masonry-col">' + c.join('') + '</div>').join('') +
    '</div>';
}

function renderGalleryCardHtml(item, idx) {
  return '<div class="gallery-item" data-gal-open="' + item.chapterIdx + ':' + escapeHtml(item.ill.id) + '">' +
    '<img src="' + escapeHtml(item.url) + '" alt="' + escapeHtml(item.ill.title || '插图') + '" loading="lazy" />' +
    '<div class="gallery-item-cap">' +
    '<div class="gallery-item-ch' + (isCustomGalleryCh(item.chapterIdx) ? ' is-custom' : '') + '">' + escapeHtml(formatGalleryChLabel(item.chapterIdx)) + '</div>' +
    '<div class="gallery-item-title">' + escapeHtml(item.ill.title || ('插图 #' + (idx + 1))) + '</div>' +
    '</div></div>';
}

function renderGalleryGrid() {
  updateGalleryClearChBtn();
  const grid = $('#gallery-grid');
  const filterSel = $('#gal-ch-filter');
  const groups = getGalleryChapterGroups();

  if (galleryScope === 'custom') {
    if (filterSel) filterSel.classList.add('hidden');
    const customItems = galleryItemsCache.filter((x) => isCustomGalleryCh(x.chapterIdx));
    $('#gallery-count-hint').textContent = '自定义画作 ' + customItems.length + ' 张';
    grid.className = '';
    grid.innerHTML = renderCustomDrawPanelHtml();
    return;
  }

  if (galleryScope === 'queue') {
    if (filterSel) filterSel.classList.add('hidden');
    const genCnt = galleryQueueCache.filter((x) => x.status === 'generating').length;
    const queuedCnt = galleryQueueCache.filter((x) => x.status === 'queued').length;
    const pendingCnt = galleryQueueCache.filter((x) => x.status === 'pending').length;
    const errCnt = galleryQueueCache.filter((x) => x.status === 'error').length;
    $('#gallery-count-hint').textContent = '队列共 ' + galleryQueueCache.length + ' 张（绘制中 ' + genCnt + ' · 排队/待画 ' + (queuedCnt + pendingCnt) + (errCnt ? (' · 失败 ' + errCnt) : '') + '）';
    grid.className = '';
    const liveBanner = [preloadMgr.llmRunning && preloadMgr.llmStatus, preloadMgr.imgRunning && preloadMgr.imgStatus].filter(Boolean).join(' ｜ ');
    const summaryHtml = '<div class="gal-queue-summary">' +
      '<div class="gal-queue-stats">' +
      '<span class="gal-queue-badge is-generating">🎨 绘制中 ' + genCnt + '</span>' +
      '<span class="gal-queue-badge is-queued">⏳ 排队中 ' + queuedCnt + '</span>' +
      '<span class="gal-queue-badge is-pending">🕒 待生图 ' + pendingCnt + '</span>' +
      (errCnt ? ('<span class="gal-queue-badge is-error">❌ 失败 ' + errCnt + '</span>') : '') +
      (liveBanner ? ('<span class="hint" style="margin:0;font-size:11.5px;">' + escapeHtml(liveBanner) + '</span>') : '') +
      '</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
      ((pendingCnt + errCnt) > 0 ? '<button type="button" class="primary-btn compact" data-gal-queue-resume="1" style="padding:3px 10px;font-size:12px;">🎨 全部继续画</button>' : '') +
      ((genCnt + queuedCnt > 0 || preloadMgr.imgRunning || state.genAbort) ? '<button type="button" class="outline-btn" data-gal-queue-stop="1" style="padding:3px 10px;font-size:12px;color:var(--danger,#ef4444);">⏹ 停止队列</button>' : '') +
      (galleryQueueCache.length > 0 ? '<button type="button" class="outline-btn" data-gal-queue-clear="1" style="padding:3px 10px;font-size:12px;color:var(--danger,#ef4444);">🗑️ 清空排队</button>' : '') +
      '<button type="button" class="outline-btn" data-gal-queue-refresh="1" style="padding:3px 10px;font-size:12px;">🔄 刷新状态</button>' +
      '</div>' +
      '</div>';
    if (!galleryQueueCache.length) {
      grid.innerHTML = summaryHtml + '<p class="hint" style="text-align:center;padding:32px 0;">当前没有正在绘制或排队中的插图。</p>';
      return;
    }
    const badgeMap = {
      generating: ['is-generating', '🎨 正在绘制'],
      queued: ['is-queued', '⏳ 排队等待'],
      pending: ['is-pending', '🕒 待生图'],
      error: ['is-error', '❌ 生图失败'],
    };
    const rowsHtml = galleryQueueCache.map((item) => {
      const [cls, label] = badgeMap[item.status] || ['is-pending', '🕒 待生图'];
      const errHtml = item.status === 'error' && item.ill?.error
        ? ('<div class="gal-queue-err">' + escapeHtml(item.ill.error) + '</div>')
        : '';
      return '<div class="gal-queue-row ' + cls + '">' +
        '<div class="gal-queue-main">' +
        '<div class="gal-queue-top">' +
        '<span class="gal-queue-badge ' + cls + '">' + label + '</span>' +
        '<span class="gallery-item-ch' + (isCustomGalleryCh(item.chapterIdx) ? ' is-custom' : '') + '">' + escapeHtml(formatGalleryChLabel(item.chapterIdx)) + '</span>' +
        '<span class="hint" style="margin:0;font-size:11px;">' + escapeHtml(item.chapterTitle) + '</span>' +
        '</div>' +
        '<div class="gal-queue-title">' + escapeHtml(item.ill?.title || ('插图 #' + (item.order + 1))) + '</div>' +
        errHtml +
        '</div>' +
        (isCustomGalleryCh(item.chapterIdx) ? '' : '<button type="button" class="outline-btn" data-gal-jump-ch="' + item.chapterIdx + '" style="padding:4px 10px;font-size:12px;white-space:nowrap;">跳转本章</button>') +
        '</div>';
    }).join('');
    grid.innerHTML = summaryHtml + '<div class="gal-queue-list">' + rowsHtml + '</div>';
    return;
  }

  if (galleryScope === 'chapters') {
    if (filterSel) filterSel.classList.add('hidden');
    if (!groups.length) {
      $('#gallery-count-hint').textContent = '共 0 章 · 0 张插图';
      grid.className = '';
      grid.innerHTML = '<p class="hint" style="text-align:center;padding:32px 0;">暂无已生成的插图。双击正文即可为章节配图。</p>';
      return;
    }

    // 视图 B：已点进某一章卡片 -> 展示该章瀑布流 + 返回/切章导航条
    if (galleryActiveAlbumChIdx != null) {
      const gIdx = groups.findIndex((g) => g.chapterIdx === galleryActiveAlbumChIdx);
      const activeGroup = gIdx >= 0 ? groups[gIdx] : null;
      if (activeGroup) {
        const prevG = gIdx > 0 ? groups[gIdx - 1] : null;
        const nextG = gIdx < groups.length - 1 ? groups[gIdx + 1] : null;
        $('#gallery-count-hint').textContent = formatGalleryChLabel(activeGroup.chapterIdx) + ' · ' + activeGroup.items.length + ' 张';
        grid.className = '';
        grid.innerHTML =
          '<div class="gallery-ch-nav">' +
          '<button type="button" class="outline-btn" style="padding:4px 10px;font-size:12px;" data-gal-album-back="1">← 返回分章卡片</button>' +
          '<span class="gallery-ch-nav-title">' + escapeHtml(activeGroup.chapterTitle) + '</span>' +
          '<span class="gallery-ch-nav-btns">' +
          '<button type="button" class="outline-btn" style="padding:4px 9px;font-size:12px;" ' + (prevG ? ('data-gal-album-open="' + prevG.chapterIdx + '"') : 'disabled') + '>上一章</button>' +
          '<button type="button" class="outline-btn" style="padding:4px 9px;font-size:12px;" ' + (nextG ? ('data-gal-album-open="' + nextG.chapterIdx + '"') : 'disabled') + '>下一章</button>' +
          '</span></div>' +
          renderMasonryHtml(activeGroup.items.map((item, idx) => renderGalleryCardHtml(item, idx)));
        return;
      }
      galleryActiveAlbumChIdx = null;
    }

    // 视图 A：分章相册卡片瀑布流（每章一张封面卡，4张以上自动2x2拼图封面，点击展开该章瀑布流）
    $('#gallery-count-hint').textContent = '共 ' + groups.length + ' 章 · ' + galleryItemsCache.length + ' 张插图';
    grid.className = 'gallery-album-grid';
    const albumCards = groups.map((g) => {
      const isCur = g.chapterIdx === state.currentChapterIdx;
      const coverHtml = g.items.length >= 4
        ? ('<div class="gallery-album-collage">' + g.items.slice(0, 4).map((it) => '<img src="' + escapeHtml(it.url) + '" alt="" loading="lazy" />').join('') + '</div>')
        : ('<img src="' + escapeHtml(g.items[0].url) + '" alt="" loading="lazy" />');
      return '<div class="gallery-album-card ' + (isCur ? 'is-current' : '') + '" data-gal-album-open="' + g.chapterIdx + '">' +
        '<div class="gallery-album-cover">' +
        coverHtml +
        '<div class="gallery-album-badges">' +
        (isCur ? '<span class="gallery-album-pill cur">当前章</span>' : '') +
        '<span class="gallery-album-pill">' + g.items.length + ' 张</span>' +
        '</div></div>' +
        '<div class="gallery-album-info">' +
        '<div class="gallery-album-ch-num">' + escapeHtml(formatGalleryChLabel(g.chapterIdx)) + '</div>' +
        '<div class="gallery-album-title">' + escapeHtml(g.chapterTitle) + '</div>' +
        '</div></div>';
    });
    grid.innerHTML = renderMasonryHtml(albumCards);
    return;
  }

  // 左边：全部图片瀑布流（支持右上角按任意章节筛选）
  if (filterSel) filterSel.classList.remove('hidden');
  grid.className = 'gallery-grid';
  const filtered = galleryChapterFilter === 'all'
    ? galleryItemsCache
    : galleryItemsCache.filter((x) => String(x.chapterIdx) === String(galleryChapterFilter));

  $('#gallery-count-hint').textContent = '共 ' + filtered.length + ' 张插图';
  if (!filtered.length) {
    grid.className = '';
    grid.innerHTML = '<p class="hint" style="text-align:center;padding:32px 0;">暂无已生成的插图。双击正文即可为章节配图。</p>';
    return;
  }
  grid.innerHTML = renderMasonryHtml(filtered.map((item, idx) => renderGalleryCardHtml(item, idx)));
}

function syncLightboxRegenButton(bookId, chIdx, illId) {
  const btn = $('#btn-lb-regen');
  if (!btn) return;
  const st = (bookId && chIdx != null && illId) ? getLiveImgStatus(bookId, chIdx, illId) : '';
  if (st === 'queued') {
    btn.disabled = true;
    btn.textContent = '排队等待中...';
  } else if (st === 'generating') {
    btn.disabled = true;
    btn.textContent = '重画中...';
  } else {
    btn.disabled = false;
    btn.textContent = '重画此图';
  }
}

async function renderLightboxContent(ill, chIdx, chapterTitle = '') {
  if (!ill) return;
  const vers = ensureIllVersions(ill);
  const url = await getBlobUrl(ill.imageId);
  $('#lb-title').textContent = chapterTitle ? (formatGalleryChLabel(chIdx) + ' · ' + (ill.title || '插图预览')) : (ill.title || '插图预览');
  $('#lb-img').src = url;
  $('#btn-lb-download').href = url;
  $('#btn-lb-download').download = ill.id + (vers.length > 1 ? ('_v' + (ill.activeVersion + 1)) : '') + '.png';
  $('#lb-prompt-edit').value = ill.flatPrompt || ill.basePrompt || '';
  $('#lb-backend-override').value = 'follow';
  const m = ill.genMeta || {};
  const initW = Number(m.width || ill.size?.width || 832);
  const initH = Number(m.height || ill.size?.height || 1216);
  if ($('#lb-size-preset')) $('#lb-size-preset').value = 'follow';
  if ($('#lb-width-override')) $('#lb-width-override').value = initW;
  if ($('#lb-height-override')) $('#lb-height-override').value = initH;
  $('#lb-meta').innerHTML =
    (chapterTitle ? '<span class="stat-chip">章节: ' + escapeHtml(chapterTitle) + '</span>' : '') +
    '<span class="stat-chip">后端: ' + escapeHtml(m.backend || '-') + '</span>' +
    '<span class="stat-chip">尺寸: ' + escapeHtml(m.width || '-') + '×' + escapeHtml(m.height || '-') + '</span>' +
    (m.yushe ? '<span class="stat-chip">画风: ' + escapeHtml(m.yushe) + '</span>' : '') +
    (m.seed ? '<span class="stat-chip">Seed: ' + escapeHtml(m.seed) + '</span>' : '');
  const verBar = $('#lb-ver-bar');
  if (verBar) {
    if (vers.length > 1) {
      verBar.classList.remove('hidden');
      $('#lb-ver-label').textContent = '第 ' + (ill.activeVersion + 1) + ' / ' + vers.length + ' 版';
    } else {
      verBar.classList.add('hidden');
    }
  }
  syncLightboxRegenButton(getActiveGalleryBook()?.id, chIdx, ill.id);
  syncFullscreenViewer(ill, url, vers);
}

function syncFullscreenViewer(ill, url, vers) {
  const fs = $('#modal-img-fullscreen');
  if (!fs || fs.classList.contains('hidden') || !ill) return;
  const vList = vers || ensureIllVersions(ill);
  const img = $('#fs-img');
  if (img && url) img.src = url;
  const label = $('#fs-ver-label');
  if (label) {
    label.textContent = vList.length > 1
      ? ('第 ' + ((ill.activeVersion || 0) + 1) + ' / ' + vList.length + ' 版')
      : (ill.title || '原图预览');
  }
  const hasMulti = vList.length > 1;
  $('#btn-fs-prev')?.classList.toggle('hidden', !hasMulti);
  $('#btn-fs-next')?.classList.toggle('hidden', !hasMulti);
  const hint = $('#fs-hint');
  if (hint) hint.textContent = hasMulti ? '双指/双击缩放 · 左右滑切版 · 单击退出' : '双指/双击缩放 · 单击退出';
  if (typeof window.__nrResetFsZoom === 'function') window.__nrResetFsZoom();
}

async function openFullscreenViewer() {
  const ill = state.lightboxIll;
  if (!ill) return;
  const vers = ensureIllVersions(ill);
  const url = await getBlobUrl(ill.imageId);
  const fs = $('#modal-img-fullscreen');
  if (!fs || !url) return;
  fs.dataset.fsMode = 'lightbox';
  fs.classList.remove('hidden');
  syncFullscreenViewer(ill, url, vers);
}

function openFullscreenImageUrl(url, title) {
  const fs = $('#modal-img-fullscreen');
  if (!fs || !url) return;
  fs.dataset.fsMode = 'single';
  const img = $('#fs-img');
  if (img) img.src = url;
  const label = $('#fs-ver-label');
  if (label) label.textContent = title || '参考图预览';
  $('#btn-fs-prev')?.classList.add('hidden');
  $('#btn-fs-next')?.classList.add('hidden');
  const hint = $('#fs-hint');
  if (hint) hint.textContent = '双指/双击缩放 · 单击退出';
  fs.classList.remove('hidden');
  if (typeof window.__nrResetFsZoom === 'function') window.__nrResetFsZoom();
}

function closeFullscreenViewer() {
  if (typeof window.__nrResetFsZoom === 'function') window.__nrResetFsZoom();
  const fs = $('#modal-img-fullscreen');
  if (fs) {
    delete fs.dataset.fsMode;
    fs.classList.add('hidden');
  }
}

async function updateIllCardVersionInPlace(rec) {
  if (!rec || !rec.id) return false;
  const url = rec.imageId ? await getBlobUrl(rec.imageId) : '';
  const body = $('#chapter-body');
  const card = body ? body.querySelector('figure.ill-card[data-ill-id="' + CSS.escape(rec.id) + '"]') : null;
  if (!card) return false;
  const vers = ensureIllVersions(rec);
  const imgEl = card.querySelector('img');
  if (imgEl && url) {
    // 原地锁高并替换 src，避免整章重绘导致滚动条跳屏
    const prevH = imgEl.getBoundingClientRect().height;
    if (prevH > 40) card.style.minHeight = card.getBoundingClientRect().height + 'px';
    imgEl.src = url;
    imgEl.onload = () => { card.style.minHeight = ''; };
    imgEl.onerror = () => { card.style.minHeight = ''; };
  }
  const countEl = card.querySelector('.ill-ver-count');
  if (countEl) countEl.textContent = ((rec.activeVersion || 0) + 1) + '/' + vers.length;
  return true;
}

async function openLightboxFromGallery(chIdx, illId) {
  const hit = galleryItemsCache.find((x) => x.chapterIdx === chIdx && x.ill.id === illId);
  if (!hit) return;
  state.lightboxIll = hit.ill;
  state.lightboxChapterIdx = chIdx;
  state.lightboxChapterTitle = hit.chapterTitle || '';
  await renderLightboxContent(hit.ill, chIdx, hit.chapterTitle || '');
  $('#btn-lb-jump').classList.toggle('hidden', isCustomGalleryCh(chIdx) || chIdx === state.currentChapterIdx);
  $('#modal-lightbox').classList.remove('hidden');
}

async function switchIllVersion(illId, delta) {
  const ch = state.currentChapter;
  const book = state.currentBook;
  if (!ch || !book) return;
  const rec = (ch.illustrations || []).find((x) => x.id === illId);
  if (!rec) return;
  const vers = ensureIllVersions(rec);
  if (vers.length <= 1) return;
  applyIllActiveVersion(rec, (rec.activeVersion || 0) + delta);
  const patched = await updateIllCardVersionInPlace(rec);
  if (!patched) await patchIllCardInDom(rec);
  saveChapter(book.id, state.currentChapterIdx, ch).catch(() => {});
}

async function switchLightboxVersion(delta) {
  const ill = state.lightboxIll;
  const book = getActiveGalleryBook();
  if (!ill || !book) return;
  const vers = ensureIllVersions(ill);
  if (vers.length <= 1) return;
  const lbBody = $('#modal-lightbox .modal-body');
  const savedScroll = lbBody ? lbBody.scrollTop : 0;
  applyIllActiveVersion(ill, (ill.activeVersion || 0) + delta);
  const targetChIdx = state.lightboxChapterIdx != null ? state.lightboxChapterIdx : state.currentChapterIdx;
  const targetCh = await getGalleryBucket(book.id, targetChIdx);
  const targetRec = (targetCh.illustrations || []).find((x) => x.id === ill.id);
  if (targetRec && targetRec !== ill) {
    targetRec.versions = ill.versions;
    targetRec.activeVersion = ill.activeVersion;
    applyIllActiveVersion(targetRec, ill.activeVersion);
  }
  await renderLightboxContent(ill, targetChIdx, state.lightboxChapterTitle || '');
  if (lbBody) lbBody.scrollTop = savedScroll;
  if (targetChIdx === state.currentChapterIdx) {
    const patched = await updateIllCardVersionInPlace(targetRec || ill);
    if (!patched) await patchIllCardInDom(targetRec || ill);
  }
  const hit = galleryItemsCache.find((x) => x.chapterIdx === targetChIdx && x.ill.id === ill.id);
  if (hit) {
    hit.url = await getBlobUrl(ill.imageId);
    if (!$('#modal-gallery').classList.contains('hidden')) renderGalleryGrid();
  }
  saveChapter(book.id, targetChIdx, targetCh).catch(() => {});
}

async function deleteCurrentLightboxVersion() {
  const ill = state.lightboxIll;
  const book = getActiveGalleryBook();
  if (!ill || !book) return;
  const vers = ensureIllVersions(ill);
  if (vers.length <= 1) return deleteLightbox();
  const removed = vers.splice(ill.activeVersion, 1)[0];
  applyIllActiveVersion(ill, Math.min(ill.activeVersion, vers.length - 1));
  const targetChIdx = state.lightboxChapterIdx != null ? state.lightboxChapterIdx : state.currentChapterIdx;
  const targetCh = await getGalleryBucket(book.id, targetChIdx);
  const targetRec = (targetCh.illustrations || []).find((x) => x.id === ill.id);
  if (targetRec && targetRec !== ill) {
    targetRec.versions = ill.versions;
    targetRec.activeVersion = ill.activeVersion;
    applyIllActiveVersion(targetRec, ill.activeVersion);
  }
  await saveChapter(book.id, targetChIdx, targetCh);
  if (removed?.imageId && !vers.some((v) => v?.imageId === removed.imageId)) {
    await deleteImageBlob(removed.imageId);
  }
  await renderLightboxContent(ill, targetChIdx, state.lightboxChapterTitle || '');
  if (targetChIdx === state.currentChapterIdx) {
    const patched = await patchIllCardInDom(targetRec || ill);
    if (!patched) await renderChapterBody();
  }
  const hit = galleryItemsCache.find((x) => x.chapterIdx === targetChIdx && x.ill.id === ill.id);
  if (hit) {
    hit.url = await getBlobUrl(ill.imageId);
    if (!$('#modal-gallery').classList.contains('hidden')) renderGalleryGrid();
  }
  showToast('已删除该版本，当前剩 ' + vers.length + ' 版', 2200);
}

async function retrySingleIllustration(illId) {
  const ch = state.currentChapter;
  const book = state.currentBook;
  if (!ch || !book) return;
  const targetBookId = book.id;
  const targetChIdx = state.currentChapterIdx;
  const rec = (ch.illustrations || []).find((x) => x.id === illId);
  if (!rec) return;
  const curEffSt = resolveLiveOrSanitizedIllStatus(targetBookId, targetChIdx, rec);
  if (curEffSt === 'generating' || curEffSt === 'queued') return;

  const hadImg = Boolean(rec.imageId);
  if (hadImg) ensureIllVersions(rec);
  const ahead = getImageGenPendingCount();
  rec.status = ahead > 0 ? 'queued' : 'generating';
  rec.error = '';
  setLiveImgStatus(targetBookId, targetChIdx, illId, rec.status);
  if (!(await patchIllCardInDom(rec))) await renderChapterBody();
  if (ahead > 0) {
    showToast('「' + (rec.title || '插图') + '」已加入生图队列（前方还有 ' + ahead + ' 张）', 2400);
  }

  try {
    const gen = await enqueueImageGenSlot(async () => {
      const effective = resolveEffectiveConfig(state.readerConfig);
      return effective.mode === 'comfyui'
        ? generateViaComfyUI(effective, rec, null)
        : generateViaNovelAI(effective, rec, null);
    }, null, async () => {
      rec.status = 'generating';
      setLiveImgStatus(targetBookId, targetChIdx, illId, 'generating');
      if (state.currentBook?.id === targetBookId && state.currentChapterIdx === targetChIdx) {
        const liveRec = (state.currentChapter?.illustrations || []).find((x) => x.id === illId);
        if (liveRec) liveRec.status = 'generating';
        if (!(await patchIllCardInDom(liveRec || rec))) await renderChapterBody();
      }
    });
    const newId = await saveImageBlob(targetBookId, gen.blob);
    const freshCh = (state.currentBook?.id === targetBookId && state.currentChapterIdx === targetChIdx)
      ? state.currentChapter
      : await getChapter(targetBookId, targetChIdx);
    const targetRec = (freshCh?.illustrations || []).find((x) => x.id === illId) || rec;
    const vers = ensureIllVersions(targetRec);
    const flatPromptNow = targetRec.flatPrompt || targetRec.basePrompt || '';
    vers.push({
      imageId: newId,
      genMeta: gen.meta,
      prompt: flatPromptNow,
      flatPrompt: flatPromptNow,
      basePrompt: targetRec.basePrompt !== undefined ? targetRec.basePrompt : flatPromptNow,
      characters: Array.isArray(targetRec.characters) ? JSON.parse(JSON.stringify(targetRec.characters)) : [],
      createdAt: new Date().toISOString(),
    });
    applyIllActiveVersion(targetRec, vers.length - 1);
    targetRec.size = targetRec.size || { width: gen.meta.width, height: gen.meta.height };
    targetRec.status = 'done';
    targetRec.error = '';
    setLiveImgStatus(targetBookId, targetChIdx, illId, '');
    if (freshCh) await saveChapter(targetBookId, targetChIdx, freshCh);
    if (state.currentBook?.id === targetBookId && state.currentChapterIdx === targetChIdx) {
      if (!(await patchIllCardInDom(targetRec))) await renderChapterBody();
    }
    showToast(vers.length > 1 ? ('「' + (targetRec.title || '插图') + '」重画完成（共 ' + vers.length + ' 版，可左右切换）') : ('「' + (targetRec.title || '插图') + '」生成完成'));
  } catch (err) {
    setLiveImgStatus(targetBookId, targetChIdx, illId, '');
    const freshCh = (state.currentBook?.id === targetBookId && state.currentChapterIdx === targetChIdx)
      ? state.currentChapter
      : await getChapter(targetBookId, targetChIdx);
    const targetRec = (freshCh?.illustrations || []).find((x) => x.id === illId) || rec;
    targetRec.status = hadImg ? 'done' : 'error';
    targetRec.error = hadImg ? '' : (err.message || '生图失败');
    if (freshCh) await saveChapter(targetBookId, targetChIdx, freshCh);
    if (state.currentBook?.id === targetBookId && state.currentChapterIdx === targetChIdx) {
      if (!(await patchIllCardInDom(targetRec))) await renderChapterBody();
    }
    showToast((hadImg ? '重画失败（已保留原图）: ' : '重试失败: ') + err.message, 4000);
  }
}

async function openLightbox(illId) {
  const ill = (state.currentChapter?.illustrations || []).find((x) => x.id === illId);
  if (!ill) return;
  state.lightboxIll = ill;
  state.lightboxChapterIdx = state.currentChapterIdx;
  state.lightboxChapterTitle = '';
  $('#btn-lb-jump')?.classList.add('hidden');
  await renderLightboxContent(ill, state.currentChapterIdx, '');
  $('#modal-lightbox').classList.remove('hidden');
}

async function regenerateLightbox() {
  const ill = state.lightboxIll;
  const activeBook = getActiveGalleryBook();
  if (!ill || !activeBook) return;
  const targetBookId = activeBook.id;
  const targetChIdx = state.lightboxChapterIdx != null ? state.lightboxChapterIdx : state.currentChapterIdx;
  const targetChTitle = state.lightboxChapterTitle || '';
  if (getLiveImgStatus(targetBookId, targetChIdx, ill.id)) return;

  const isShowingThisInLightbox = () => {
    const lb = $('#modal-lightbox');
    if (!lb || lb.classList.contains('hidden')) return false;
    const curLbCh = state.lightboxChapterIdx != null ? state.lightboxChapterIdx : state.currentChapterIdx;
    return getActiveGalleryBook()?.id === targetBookId && state.lightboxIll?.id === ill.id && curLbCh === targetChIdx;
  };
  const syncCurrentLightboxBtn = () => {
    const curLbCh = state.lightboxChapterIdx != null ? state.lightboxChapterIdx : state.currentChapterIdx;
    syncLightboxRegenButton(getActiveGalleryBook()?.id, curLbCh, state.lightboxIll?.id);
  };

  const lbQueued = getImageGenPendingCount() > 0;
  setLiveImgStatus(targetBookId, targetChIdx, ill.id, lbQueued ? 'queued' : 'generating');
  syncCurrentLightboxBtn();
  try {
    ensureIllVersions(ill);
    const newPrompt = $('#lb-prompt-edit').value.trim();
    const origFlat = String(ill.flatPrompt || ill.basePrompt || '').trim();
    const hasChars = Array.isArray(ill.characters) && ill.characters.length > 0;
    const keepStructured = hasChars && newPrompt === origFlat;
    const usedBasePrompt = keepStructured ? (ill.basePrompt || '') : newPrompt;
    const usedCharacters = keepStructured ? JSON.parse(JSON.stringify(ill.characters)) : [];
    const modeOv = $('#lb-backend-override').value;
    const sizePreset = $('#lb-size-preset')?.value || 'follow';
    const rawW = Number($('#lb-width-override')?.value);
    const rawH = Number($('#lb-height-override')?.value);
    const origW = Number(ill.genMeta?.width || ill.size?.width || 0);
    const origH = Number(ill.genMeta?.height || ill.size?.height || 0);
    let forceSize = null;
    if (Number.isFinite(rawW) && Number.isFinite(rawH) && rawW >= 256 && rawH >= 256) {
      const snappedW = Math.max(256, Math.min(2048, Math.round(rawW / 64) * 64));
      const snappedH = Math.max(256, Math.min(2048, Math.round(rawH / 64) * 64));
      if (sizePreset !== 'follow' || snappedW !== origW || snappedH !== origH) {
        forceSize = { width: snappedW, height: snappedH };
      }
    }
    const gen = await enqueueImageGenSlot(() => {
      const effective = resolveEffectiveConfig({ ...state.readerConfig, ...(modeOv !== 'follow' ? { mode: modeOv } : {}) });
      const item = { ...ill, basePrompt: usedBasePrompt, flatPrompt: newPrompt, characters: usedCharacters, ...(forceSize ? { forceSize } : {}) };
      return effective.mode === 'comfyui'
        ? generateViaComfyUI(effective, item, null)
        : generateViaNovelAI(effective, item, null);
    }, null, () => {
      setLiveImgStatus(targetBookId, targetChIdx, ill.id, 'generating');
      syncCurrentLightboxBtn();
    });
    const newId = await saveImageBlob(targetBookId, gen.blob);
    const vers = ensureIllVersions(ill);
    vers.push({
      imageId: newId,
      genMeta: gen.meta,
      prompt: newPrompt,
      flatPrompt: newPrompt,
      basePrompt: usedBasePrompt,
      characters: usedCharacters,
      createdAt: new Date().toISOString(),
    });
    applyIllActiveVersion(ill, vers.length - 1);
    const isSameCur = state.currentBook?.id === targetBookId && targetChIdx === state.currentChapterIdx;
    const targetCh = await getGalleryBucket(targetBookId, targetChIdx);
    const targetRec = (targetCh.illustrations || []).find((x) => x.id === ill.id);
    if (targetRec && targetRec !== ill) {
      targetRec.versions = ill.versions;
      targetRec.activeVersion = ill.activeVersion;
      applyIllActiveVersion(targetRec, ill.activeVersion);
    }
    ill.status = 'done';
    if (targetRec) targetRec.status = 'done';
    await saveChapter(targetBookId, targetChIdx, targetCh);
    // 先清掉 live 状态再刷新卡片，避免新图仍盖着「正在重画新版本...」遮罩
    setLiveImgStatus(targetBookId, targetChIdx, ill.id, '');
    if (state.currentBook?.id === targetBookId && targetChIdx === state.currentChapterIdx) {
      if (!(await patchIllCardInDom(targetRec || ill))) await renderChapterBody();
    }
    const hit = galleryItemsCache.find((x) => x.chapterIdx === targetChIdx && x.ill.id === ill.id);
    if (hit) {
      hit.url = await getBlobUrl(ill.imageId);
      if (!$('#modal-gallery').classList.contains('hidden')) renderGalleryGrid();
    }
    // 仅当灯箱仍打开且正停留在当前这张图时才刷新灯箱，绝不打断阅读或顶掉正在看的另一张图
    if (isShowingThisInLightbox()) {
      await renderLightboxContent(ill, targetChIdx, targetChTitle);
    }
    showToast((ill.title ? '「' + ill.title + '」' : '') + '重绘完成（共 ' + vers.length + ' 版）');
  } catch (err) {
    setLiveImgStatus(targetBookId, targetChIdx, ill.id, '');
    if (state.currentBook?.id === targetBookId && targetChIdx === state.currentChapterIdx) {
      const recNow = (state.currentChapter?.illustrations || []).find((x) => x.id === ill.id);
      if (recNow) await patchIllCardInDom(recNow);
    }
    showToast('重绘失败: ' + err.message, 4500);
  } finally {
    setLiveImgStatus(targetBookId, targetChIdx, ill.id, '');
    syncCurrentLightboxBtn();
  }
}

async function deleteLightbox() {
  const ill = state.lightboxIll;
  const activeBook = getActiveGalleryBook();
  if (!ill || !activeBook) return;
  const targetChIdx = state.lightboxChapterIdx != null ? state.lightboxChapterIdx : state.currentChapterIdx;
  const targetCh = await getGalleryBucket(activeBook.id, targetChIdx);
  targetCh.illustrations = (targetCh.illustrations || []).filter((x) => x.id !== ill.id);
  await saveChapter(activeBook.id, targetChIdx, targetCh);
  galleryItemsCache = galleryItemsCache.filter((x) => !(x.chapterIdx === targetChIdx && x.ill.id === ill.id));
  if (!$('#modal-gallery').classList.contains('hidden')) renderGalleryGrid();
  for (const imgId of collectIllImageIds(ill)) await deleteImageBlob(imgId);
  await renderChapterBody();
  $('#modal-lightbox').classList.add('hidden');
  showToast('已删除插图');
}

function openCharsModal() {
  if (!state.currentBook) return;
  state.editingChars = JSON.parse(JSON.stringify(state.currentBook.characters || []));
  state.editingOutfits = JSON.parse(JSON.stringify(state.currentBook.outfits || []));
  renderCharList();
  renderOutfitList();
  renderBookDnaList();
  renderRenameSection();
  $('#modal-chars').classList.remove('hidden');
}

async function renderRenameSection() {
  const book = state.currentBook;
  const pickEl = $('#rename-char-pick');
  const undoBtn = $('#btn-undo-rename');
  if (!book || !pickEl) return;

  const candidates = [];
  const seen = new Set();
  const pushName = (name, tag) => {
    const n = String(name || '').trim();
    if (!n || seen.has(n)) return;
    seen.add(n);
    candidates.push({ name: n, tag });
  };

  try {
    const dna = await loadBookDna(book.id);
    for (const [k, rec] of Object.entries(dna?.entries || {})) {
      const base = dnaFormInfo(k).base || k;
      pushName(base, 'DNA');
      for (const al of dnaAliasSplit(rec?.['别称'])) pushName(al, '别称');
    }
  } catch {}
  for (const c of state.editingChars || book.characters || []) {
    pushName(c?.nameCN, '角色表');
  }

  const prevVal = pickEl.value;
  pickEl.innerHTML =
    '<option value="">— 从本书已有角色中快速选择（也可下方手动输入）—</option>' +
    candidates.map((c) => '<option value="' + escapeHtml(c.name) + '">' + escapeHtml(c.name) + '（' + escapeHtml(c.tag) + '）</option>').join('');
  if (prevVal && seen.has(prevVal)) pickEl.value = prevVal;

  const hist = Array.isArray(book.nameReplacements) ? book.nameReplacements : [];
  if (undoBtn) {
    if (hist.length > 0) {
      const last = hist[hist.length - 1];
      undoBtn.classList.remove('hidden');
      undoBtn.textContent = '↩️ 撤销「' + last.from + ' → ' + last.to + '」';
    } else {
      undoBtn.classList.add('hidden');
    }
  }
  await updateRenamePreviewHint();
}

async function updateRenamePreviewHint() {
  const hint = $('#rename-preview-hint');
  const fromName = String($('#rename-from')?.value || '').trim();
  const book = state.currentBook;
  if (!hint || !book) return;
  if (!fromName) {
    hint.textContent = '输入原角色名后将自动统计全书出现次数。';
    return;
  }
  try {
    const chapters = await _loadBookContent(book.id);
    let totalHits = 0;
    let chHits = 0;
    for (const ch of chapters || []) {
      let cCount = 0;
      if (ch.title && ch.title.includes(fromName)) cCount += ch.title.split(fromName).length - 1;
      for (const p of ch.paragraphs || []) {
        if (p && p.includes(fromName)) cCount += p.split(fromName).length - 1;
      }
      if (cCount > 0) { totalHits += cCount; chHits++; }
    }
    hint.textContent = totalHits > 0
      ? ('全书共匹配到 ' + totalHits + ' 处（涉及 ' + chHits + ' 章）')
      : ('全书正文未找到「' + fromName + '」');
  } catch {
    hint.textContent = '统计出现次数失败';
  }
}

async function applyBookNameReplace(fromName, toName, syncDna = true, isUndo = false) {
  const book = state.currentBook;
  if (!book) throw new Error('当前未打开书籍');
  const oldStr = String(fromName || '').trim();
  const newStr = String(toName || '').trim();
  if (!oldStr || !newStr) throw new Error('请填写原角色名和替换后的名字');
  if (oldStr === newStr) throw new Error('原名字和新名字相同，无需替换');
  if (!isUndo && oldStr.length === 1) {
    const okSingle = window.confirm('原角色名「' + oldStr + '」仅有 1 个字，全书替换可能会误伤包含该字的普通词语。\n\n确定仍要执行全书替换吗？');
    if (!okSingle) throw new Error('已取消单字全书替换');
  }

  const chapters = await _loadBookContent(book.id);
  let totalHits = 0;
  let chHits = 0;
  const updatedChapters = (chapters || []).map((ch) => {
    let cCount = 0;
    let newTitle = String(ch.title || '');
    if (newTitle.includes(oldStr)) {
      const parts = newTitle.split(oldStr);
      cCount += parts.length - 1;
      newTitle = parts.join(newStr);
    }
    const newParas = (ch.paragraphs || []).map((p) => {
      const s = String(p || '');
      if (!s.includes(oldStr)) return s;
      const parts = s.split(oldStr);
      cCount += parts.length - 1;
      return parts.join(newStr);
    });
    if (cCount > 0) { totalHits += cCount; chHits++; }
    const charCount = newParas.reduce((acc, s) => acc + s.length, 0);
    return { ...ch, title: newTitle, paragraphs: newParas, charCount };
  });

  if (totalHits === 0 && !isUndo) {
    throw new Error('全书正文未找到「' + oldStr + '」');
  }

  _contentCache.set(book.id, updatedChapters);
  await _uploadJsonFile('nr_' + book.id + '_content.json', updatedChapters);

  // 同步更新目录标题和总字数
  book.chapters = (book.chapters || []).map((c, idx) => {
    const uc = updatedChapters[idx];
    return uc ? { ...c, title: uc.title, charCount: uc.charCount } : c;
  });
  book.totalChars = updatedChapters.reduce((acc, c) => acc + (c.charCount || 0), 0);

  if (syncDna) {
    // 1. 同步已有插图锚点与账本，避免替换后插图脱锚
    try {
      const artMap = await _loadBookArt(book.id);
      let artChanged = false;
      for (const k of Object.keys(artMap || {})) {
        const entry = artMap[k];
        if (!entry) continue;
        if (typeof entry.ledger === 'string' && entry.ledger.includes(oldStr)) {
          entry.ledger = entry.ledger.split(oldStr).join(newStr);
          artChanged = true;
        }
        if (Array.isArray(entry.illustrations)) {
          for (const ill of entry.illustrations) {
            if (typeof ill.anchorRegex === 'string' && ill.anchorRegex.includes(oldStr)) {
              ill.anchorRegex = ill.anchorRegex.split(oldStr).join(newStr);
              artChanged = true;
            }
          }
        }
      }
      if (artChanged) {
        await enqueueArtSave(book.id, async () => {
          _artCache.set(book.id, artMap);
          await _uploadJsonFile('nr_' + book.id + '_art.json', artMap);
        });
      }
    } catch {}

    // 2. 同步本书独立 DNA 档案（含手动别称、历史快照与多章服装衣柜 _outfits）
    try {
      const replaceInStr = (val) => (typeof val === 'string' && val.includes(oldStr) ? val.split(oldStr).join(newStr) : val);
      const dna = await loadBookDna(book.id);
      const entries = dna.entries || {};
      let dnaChanged = false;
      const newEntries = {};
      for (const [k, rec] of Object.entries(entries)) {
        if (!rec || typeof rec !== 'object') continue;
        const nk = replaceInStr(k);
        const nrec = { ...rec };
        if (nk !== k) dnaChanged = true;
        for (const [fk, fv] of Object.entries(nrec)) {
          if (fk.startsWith('_')) continue;
          if (typeof fv === 'string' && fv.includes(oldStr)) {
            nrec[fk] = replaceInStr(fv);
            dnaChanged = true;
          }
        }
        if (Array.isArray(nrec._manualAliases)) {
          const nextManual = nrec._manualAliases.map((a) => replaceInStr(a));
          if (nextManual.some((a, i) => a !== nrec._manualAliases[i])) {
            nrec._manualAliases = [...new Set(nextManual)];
            dnaChanged = true;
          }
        }
        if (Array.isArray(nrec._outfits)) {
          nrec._outfits = nrec._outfits.map((o) => {
            if (!o || typeof o !== 'object') return o;
            let oChanged = false;
            const nextO = { ...o };
            for (const ok of ['name', 'label']) {
              if (typeof nextO[ok] === 'string' && nextO[ok].includes(oldStr)) {
                nextO[ok] = replaceInStr(nextO[ok]);
                oChanged = true;
              }
            }
            if (Array.isArray(nextO.keywords)) {
              const nextKw = nextO.keywords.map((kw) => replaceInStr(kw));
              if (nextKw.some((kw, i) => kw !== nextO.keywords[i])) {
                nextO.keywords = [...new Set(nextKw)];
                oChanged = true;
              }
            }
            if (nextO.fields && typeof nextO.fields === 'object') {
              const nextF = { ...nextO.fields };
              for (const [fk, fv] of Object.entries(nextF)) {
                if (typeof fv === 'string' && fv.includes(oldStr)) {
                  nextF[fk] = replaceInStr(fv);
                  oChanged = true;
                }
              }
              nextO.fields = nextF;
            }
            if (oChanged) dnaChanged = true;
            return nextO;
          });
        }
        if (Array.isArray(nrec._history)) {
          nrec._history = nrec._history.map((h) => {
            if (!h || typeof h !== 'object') return h;
            const nextH = { ...h };
            for (const [hk, hv] of Object.entries(nextH)) {
              if (typeof hv === 'string' && hv.includes(oldStr)) {
                nextH[hk] = replaceInStr(hv);
                dnaChanged = true;
              }
            }
            return nextH;
          });
        }
        newEntries[nk] = nrec;
      }
      if (dnaChanged) {
        dna.entries = newEntries;
        await saveBookDna(book.id, dna);
      }
    } catch {}

    // 3. 同步本书角色表与已设计服装库归属人
    const updateArr = (arr) => (arr || []).map((c) => {
      if (c && typeof c.nameCN === 'string' && c.nameCN.includes(oldStr)) {
        return { ...c, nameCN: c.nameCN.split(oldStr).join(newStr) };
      }
      return c;
    });
    const updateOutfitArr = (arr) => (arr || []).map((o) => {
      if (!o || typeof o !== 'object') return o;
      let nextO = o;
      if (typeof o.owner === 'string' && o.owner.includes(oldStr)) {
        nextO = { ...nextO, owner: o.owner.split(oldStr).join(newStr) };
      }
      if (typeof o.nameCN === 'string' && o.nameCN.includes(oldStr)) {
        nextO = { ...nextO, nameCN: o.nameCN.split(oldStr).join(newStr) };
      }
      return nextO;
    });
    book.characters = updateArr(book.characters);
    state.editingChars = updateArr(state.editingChars);
    book.outfits = updateOutfitArr(book.outfits);
    state.editingOutfits = updateOutfitArr(state.editingOutfits);
  }

  if (!Array.isArray(book.nameReplacements)) book.nameReplacements = [];
  if (isUndo) {
    book.nameReplacements.pop();
  } else {
    book.nameReplacements.push({ from: oldStr, to: newStr, count: totalHits, chapters: chHits, at: new Date().toISOString() });
    if (book.nameReplacements.length > 20) book.nameReplacements = book.nameReplacements.slice(-20);
  }

  await saveBookMeta(book);
  state.currentBook = book;

  // 刷新当前阅读页与列表
  if (state.currentChapterIdx >= 0) {
    state.currentChapter = await getChapter(book.id, state.currentChapterIdx);
    if ($('#chapter-title')) $('#chapter-title').textContent = state.currentChapter.title || '';
    if ($('#reader-ch-subtitle')) {
      $('#reader-ch-subtitle').textContent = '第 ' + (state.currentChapterIdx + 1) + ' / ' + book.chapterCount + ' 章 · ' + (state.currentChapter.title || '');
    }
    try { renderToc($('#toc-search')?.value || ''); } catch {}
    await renderChapterBody();
  }
  renderCharList();
  renderOutfitList();
  await renderBookDnaList();
  await renderRenameSection();
  return { totalHits, chHits };
}

function renderDnaAdvancedTools() {
  const book = state.currentBook;
  if (!book) return;
  const dnaS = getDnaRaw();
  const fields = dnaGetFields(dnaS);
  const locks = getBookFieldLocks(book);
  const sends = getBookSendFields(book, dnaS);

  const lockGrid = $('#dna-field-locks-grid');
  if (lockGrid) {
    lockGrid.innerHTML = fields.filter((f) => f !== '姓名').map((f) =>
      '<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;padding:3px 7px;border:1px solid var(--border);border-radius:6px;cursor:pointer;">' +
      '<input type="checkbox" data-flock="' + escapeHtml(f) + '"' + (locks[f] ? ' checked' : '') + ' />' +
      '<span>' + escapeHtml(f) + '</span></label>'
    ).join('');
  }

  const sendGrid = $('#dna-send-fields-grid');
  if (sendGrid) {
    sendGrid.innerHTML = fields.map((f) =>
      '<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;padding:3px 7px;border:1px solid var(--border);border-radius:6px;cursor:pointer;">' +
      '<input type="checkbox" data-sfield="' + escapeHtml(f) + '"' + (dnaIsSendFieldEnabled(f, sends, dnaS) ? ' checked' : '') + ' />' +
      '<span>' + escapeHtml(f) + '</span></label>'
    ).join('');
  }

  const pluginBan = getPluginAliasBanList(dnaS);
  const extraBan = getBookExtraAliasBanList(book);
  const banTitle = $('#dna-ban-title');
  if (banTitle) {
    const srcLabel = (dnaS && Array.isArray(dnaS.aliasBan)) ? ('已同步插件 ' + pluginBan.length + ' 词') : ('兜底默认 ' + pluginBan.length + ' 词');
    banTitle.textContent = '🚫 别称泛称禁词（' + srcLabel + ' + 本书追加 ' + extraBan.length + ' 词）';
  }
  const banInp = $('#dna-alias-ban-input');
  if (banInp) {
    banInp.value = extraBan.join('、');
  }
}

let _editingDnaOrigName = null;
let _dnaEditMode = 'fields';

function collectDnaEditFieldVals() {
  const vals = {};
  $$('#dna-edit-fields-box [data-dna-edit-field]').forEach((el) => {
    const f = el.dataset.dnaEditField;
    if (f) vals[f] = String(el.value || '').trim();
  });
  return vals;
}

function dnaValsToRawText(vals) {
  return Object.entries(vals).map(([k, v]) => k + '：' + String(v || '')).join('\n');
}

function parseDnaRawTextToVals(rawText, fallbackKeys = []) {
  const txt = String(rawText || '').trim();
  const out = {};
  if (!txt) return out;
  const asJson = dnaJsonTryAny(txt) || dnaJsonTryAny(dnaJsonRepair(txt));
  if (asJson && !Array.isArray(asJson) && typeof asJson === 'object') {
    for (const [k, v] of Object.entries(asJson)) {
      if (!String(k).startsWith('_')) out[String(k).trim()] = String(v == null ? '' : v).trim();
    }
    return out;
  }
  let curKey = null;
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*([^：:]{1,24})\s*[：:]\s*(.*)$/);
    if (m) {
      curKey = m[1].trim();
      out[curKey] = m[2].trim();
    } else if (curKey) {
      out[curKey] = (out[curKey] ? (out[curKey] + '\n') : '') + line.trim();
    }
  }
  if (!Object.keys(out).length && fallbackKeys.length) out[fallbackKeys[0]] = txt;
  return out;
}

function setDnaEditMode(mode) {
  const fieldsBox = $('#dna-edit-fields-box');
  const rawBox = $('#dna-edit-raw-box');
  const rawEl = $('#dna-edit-raw-text');
  const tabF = $('#dna-edit-tab-fields');
  const tabR = $('#dna-edit-tab-raw');
  if (mode === 'raw' && _dnaEditMode !== 'raw') {
    if (rawEl) rawEl.value = dnaValsToRawText(collectDnaEditFieldVals());
  } else if (mode === 'fields' && _dnaEditMode === 'raw') {
    const parsed = parseDnaRawTextToVals(rawEl?.value || '');
    $$('#dna-edit-fields-box [data-dna-edit-field]').forEach((el) => {
      const f = el.dataset.dnaEditField;
      if (f && parsed[f] !== undefined) el.value = parsed[f];
    });
  }
  _dnaEditMode = mode;
  fieldsBox?.classList.toggle('hidden', mode !== 'fields');
  rawBox?.classList.toggle('hidden', mode !== 'raw');
  tabF?.classList.toggle('active', mode === 'fields');
  tabR?.classList.toggle('active', mode === 'raw');
}

async function openDnaEditModal(name = null) {
  const book = state.currentBook;
  if (!book) return;
  const dnaS = getDnaRaw();
  const baseFields = dnaGetFields(dnaS);
  const dna = await loadBookDna(book.id);
  const rec = name ? (dna.entries?.[name] || null) : null;
  const extraRecFields = rec
    ? Object.keys(rec).filter((k) => !k.startsWith('_') && (typeof rec[k] === 'string' || typeof rec[k] === 'number') && String(rec[k]).trim() !== '')
    : [];
  const fields = [...new Set(['姓名', '别称', ...baseFields, ...extraRecFields])];
  _editingDnaOrigName = rec ? name : null;
  _dnaEditMode = 'fields';

  const titleEl = $('#dna-edit-modal-title');
  if (titleEl) titleEl.textContent = rec ? ('✏️ 编辑角色 DNA：' + name) : '＋ 新建角色 DNA 档案';

  const histBar = $('#dna-edit-history-bar');
  const histSel = $('#dna-edit-history-sel');
  const hist = Array.isArray(rec?._history) ? rec._history : [];
  if (histBar && histSel) {
    if (hist.length > 0) {
      histBar.classList.remove('hidden');
      histSel.innerHTML = hist.map((h, i) =>
        '<option value="' + i + '">#' + (i + 1) + ' ' + escapeHtml(h._label || '历史快照') + '（' + escapeHtml(String(h._savedAt || '').slice(0, 16).replace('T', ' ')) + '）</option>'
      ).reverse().join('');
    } else {
      histBar.classList.add('hidden');
    }
  }

  const box = $('#dna-edit-fields-box');
  const isLongField = (f, val) => /DNA|外貌|服装|衣着|装扮|特征|描述|串|提示词|prompt/i.test(f) || String(val || '').length > 40;
  if (box) {
    box.innerHTML = fields.map((f) => {
      const val = f === '姓名' ? (rec ? (rec['姓名'] || name) : '') : (rec ? (rec[f] || '') : '');
      const ph = f === '别称' ? '多个称呼用顿号或逗号隔开，如：王老师、王姐、Miss Wang（手动填写自动放行泛称禁词）' : ('填写 ' + f);
      if (isLongField(f, val)) {
        return '<label class="field" style="margin:0;"><span style="font-size:12.5px;">' + escapeHtml(f) + '</span>' +
          '<textarea data-dna-edit-field="' + escapeHtml(f) + '" rows="2" placeholder="' + escapeHtml(ph) + '">' + escapeHtml(String(val)) + '</textarea></label>';
      }
      return '<label class="field" style="margin:0;"><span style="font-size:12.5px;">' + escapeHtml(f) + '</span>' +
        '<input type="text" data-dna-edit-field="' + escapeHtml(f) + '" value="' + escapeHtml(String(val)) + '" placeholder="' + escapeHtml(ph) + '" /></label>';
    }).join('');
  }
  $('#dna-edit-fields-box')?.classList.remove('hidden');
  $('#dna-edit-raw-box')?.classList.add('hidden');
  $('#dna-edit-tab-fields')?.classList.add('active');
  $('#dna-edit-tab-raw')?.classList.remove('active');
  $('#modal-dna-edit')?.classList.remove('hidden');
}

let _editingWardrobeTarget = null;
async function openWardrobeEditModal(name, outfitIdx = -1) {
  const book = state.currentBook;
  if (!book || !name) return;
  const dna = await loadBookDna(book.id);
  const rec = dna.entries?.[name];
  if (!rec) return;
  const outfits = Array.isArray(rec._outfits) ? rec._outfits : [];
  const existing = outfitIdx >= 0 && outfits[outfitIdx] ? outfits[outfitIdx] : null;
  _editingWardrobeTarget = { name, outfitIdx: existing ? outfitIdx : -1 };

  const titleEl = $('#wardrobe-edit-modal-title');
  if (titleEl) titleEl.textContent = existing ? ('👗 编辑衣柜：' + name + ' · ' + existing.label) : ('👗 新增衣柜套装：' + name);
  const labelEl = $('#wardrobe-edit-label');
  const chEl = $('#wardrobe-edit-chapters');
  const kwEl = $('#wardrobe-edit-keywords');
  if (labelEl) labelEl.value = existing?.label || '';
  if (chEl) chEl.value = Array.isArray(existing?.chapters) ? existing.chapters.map((c) => Number(c) + 1).join(', ') : '';
  if (kwEl) kwEl.value = Array.isArray(existing?.keywords) ? existing.keywords.join('、') : '';

  const isV4 = dnaIsV4SplitMode(getDnaRaw(), book);
  const defaultFields = isV4 ? DNA_OUTFIT_FIELDS_V4 : DNA_OUTFIT_FIELDS_V3;
  const existFields = existing?.fields && typeof existing.fields === 'object' ? existing.fields : {};
  const allFields = [...new Set([...defaultFields, ...Object.keys(existFields)])];
  const box = $('#wardrobe-edit-fields-box');
  if (box) {
    box.innerHTML = allFields.map((f) => {
      const val = existFields[f] != null ? String(existFields[f]) : '';
      return '<label class="field" style="margin:0;"><span style="font-size:12.5px;">' + escapeHtml(f) + '</span>' +
        '<textarea data-wardrobe-field="' + escapeHtml(f) + '" rows="2" placeholder="填写该套装的 ' + escapeHtml(f) + '（留空则不覆盖）">' + escapeHtml(val) + '</textarea></label>';
    }).join('');
  }
  $('#btn-wardrobe-edit-del')?.classList.toggle('hidden', !existing);
  $('#modal-wardrobe-edit')?.classList.remove('hidden');
}

async function setBookDnaCurrentForm(bookId, targetName) {
  const dna = await loadBookDna(bookId);
  const entries = dna.entries || {};
  if (!entries[targetName]) return;
  const targetInfo = dnaFormInfo(targetName);
  const base = targetInfo.base;
  const newEntries = {};
  for (const [k, rec] of Object.entries(entries)) {
    const info = dnaFormInfo(k);
    if (info.base !== base) {
      newEntries[k] = rec;
      continue;
    }
    const cleanKey = k.replace(/\s*\[(?:当前|非当前)\]\s*/g, '').trim();
    const isTarget = (k === targetName);
    const nextKey = isTarget ? (cleanKey + ' [当前]') : (info.form ? (cleanKey + ' [非当前]') : cleanKey);
    newEntries[nextKey] = { ...rec, '姓名': nextKey, _updatedAt: new Date().toISOString() };
  }
  dna.entries = newEntries;
  await saveBookDna(bookId, dna);
}

function updateExtractDnaBtnLabel(book = state.currentBook) {
  const btn = $('#btn-extract-ch-dna');
  if (!btn || btn.disabled) return;
  const n = getEffectiveDnaPrefs(book).dnaExtractEvery || 1;
  btn.textContent = n <= 1 ? '🧬 提取本章 DNA' : ('🧬 提取连续 ' + n + ' 章 DNA');
}

async function renderBookDnaList() {
  const box = $('#book-dna-list');
  const cntEl = $('#book-dna-count');
  if (!box || !state.currentBook) return;
  updateExtractDnaBtnLabel(state.currentBook);
  renderDnaAdvancedTools();
  const dna = await loadBookDna(state.currentBook.id);
  const entries = dna.entries || {};
  const allNames = Object.keys(entries);
  if (cntEl) cntEl.textContent = String(allNames.length);
  if (!allNames.length) {
    box.innerHTML = '<p class="hint" style="text-align:center;padding:12px 0;">本书暂无 DNA 档案。点击上方「🧬 提取本章 DNA」「＋ 新建 DNA」或开启自动提取即可沉淀。</p>';
    return;
  }

  const q = String($('#dna-search-input')?.value || '').trim().toLowerCase();
  const names = q
    ? allNames.filter((n) => {
        const rec = entries[n] || {};
        const hay = [n, rec['别称'], rec['同人标签'], rec['外貌特征'], rec['当前衣着/装扮']].join(' ').toLowerCase();
        return hay.includes(q);
      })
    : allNames;

  // 更新合并重复角色下拉框
  const mergeSrc = $('#dna-merge-src');
  const mergeDst = $('#dna-merge-dst');
  if (mergeSrc && mergeDst) {
    const optsHtml = allNames.map((n) => '<option value="' + escapeHtml(n) + '">' + escapeHtml(n) + '</option>').join('');
    const prevS = mergeSrc.value, prevD = mergeDst.value;
    mergeSrc.innerHTML = optsHtml;
    mergeDst.innerHTML = optsHtml;
    if (allNames.includes(prevS)) mergeSrc.value = prevS;
    if (allNames.includes(prevD)) mergeDst.value = prevD;
    else if (allNames.length >= 2) mergeDst.value = allNames[1];
  }

  // 统计同基础名的多形态数量 & 别称重名次数
  const baseCount = new Map();
  const aliasOwnerCount = new Map();
  for (const n of allNames) {
    const b = dnaFormInfo(n).base;
    baseCount.set(b, (baseCount.get(b) || 0) + 1);
    const seenA = new Set(dnaAliasSplit(entries[n]?.['别称'], true));
    for (const a of seenA) aliasOwnerCount.set(a, (aliasOwnerCount.get(a) || 0) + 1);
  }
  const banSet = getBookDnaAliasBanSet(state.currentBook);

  if (!names.length) {
    box.innerHTML = '<p class="hint" style="text-align:center;padding:12px 0;">没有匹配「' + escapeHtml(q) + '」的角色档案。</p>';
    return;
  }

  box.innerHTML = names.map((name) => {
    const rec = entries[name] || {};
    const info = dnaFormInfo(name);
    const multiForm = (baseCount.get(info.base) || 0) > 1;
    const aliases = dnaAliasSplit(rec['别称'], true);
    const manualSet = new Set(Array.isArray(rec._manualAliases) ? rec._manualAliases : []);
    const chipsHtml = aliases.map((a) => {
      const isBanned = banSet.has(a) && !manualSet.has(a);
      const isDup = (aliasOwnerCount.get(a) || 0) > 1;
      const chipStyle = isBanned
        ? 'display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:99px;border:1px dashed var(--danger);background:rgba(198,56,56,.08);font-size:11px;margin:2px 4px 2px 0;'
        : 'display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:99px;background:var(--accent-soft,rgba(128,128,128,.16));font-size:11px;margin:2px 4px 2px 0;';
      const allowBtn = isBanned
        ? '<button type="button" data-dna-act="alias-allow" data-dna-name="' + escapeHtml(name) + '" data-dna-alias="' + escapeHtml(a) + '" style="border:none;background:none;color:var(--danger);cursor:pointer;padding:0 2px;font-size:10.5px;" title="该称呼在泛称禁词表中，点击立即为本角色放行">🚫点此放行</button>'
        : '';
      const dupBadge = isDup ? '<span title="多个角色共用此别称，不会自动触发" style="color:#c47a16;font-size:10.5px;">⚠️重名</span>' : '';
      const delBtn = '<button type="button" data-dna-act="alias-del" data-dna-name="' + escapeHtml(name) + '" data-dna-alias="' + escapeHtml(a) + '" style="border:none;background:none;color:var(--ink-muted);cursor:pointer;padding:0 2px;font-size:12px;line-height:1;" title="移除此别称">×</button>';
      return '<span style="' + chipStyle + '">🏷️ ' + escapeHtml(a) + dupBadge + allowBtn + delBtn + '</span>';
    }).join('');
    const addBtn = '<button type="button" data-dna-act="alias-add" data-dna-name="' + escapeHtml(name) + '" style="display:inline-flex;align-items:center;padding:1px 7px;border-radius:99px;border:1px dashed var(--border);background:transparent;color:var(--ink-muted);font-size:11px;cursor:pointer;margin:2px 0;">＋别称</button>';
    const aliasBadges = (chipsHtml || '<span class="hint" style="font-size:11px;margin-right:6px;">（无别称）</span>') + addBtn;
    const fan = rec['同人标签'] && rec['同人标签'] !== '无' ? (' · ' + rec['同人标签']) : '';
    const histLen = Array.isArray(rec._history) ? rec._history.length : 0;
    const outfits = Array.isArray(rec._outfits)
      ? rec._outfits.map((o, idx) => ({ o, idx })).filter((x) => x.o && x.o.label)
      : [];
    const wardrobeAddBtn = '<button type="button" data-dna-act="outfit-add" data-dna-name="' + escapeHtml(name) + '" style="display:inline-flex;align-items:center;padding:1px 7px;border-radius:99px;border:1px dashed var(--border);background:transparent;color:var(--ink-muted);font-size:11px;cursor:pointer;">＋衣柜</button>';
    const wardrobeHtml = '<div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:4px;align-items:center;">' +
      (outfits.length
        ? ('<span class="hint" style="font-size:11px;margin:0;">👗衣柜(' + outfits.length + '):</span>' +
          outfits.map(({ o, idx: oi }) => {
            const chRange = Array.isArray(o.chapters) && o.chapters.length
              ? (' 第' + (o.chapters[0] + 1) + (o.chapters.length > 1 ? ('-' + (o.chapters[o.chapters.length - 1] + 1)) : '') + '章')
              : '';
            return '<span style="display:inline-flex;align-items:center;gap:2px;padding:1px 6px;border-radius:99px;background:rgba(120,160,255,.14);font-size:11px;">' +
              '<button type="button" data-dna-act="outfit-edit" data-dna-name="' + escapeHtml(name) + '" data-outfit-idx="' + oi + '" style="border:none;background:none;color:inherit;cursor:pointer;padding:0;font-size:11px;line-height:1.3;" title="点击查看/编辑该套装">' + escapeHtml(o.label + chRange) + '</button>' +
              '<button type="button" data-dna-act="outfit-del" data-dna-name="' + escapeHtml(name) + '" data-outfit-idx="' + oi + '" style="border:none;background:none;color:var(--ink-muted);cursor:pointer;padding:0 2px;font-size:12px;line-height:1;" title="移除该套装">×</button></span>';
          }).join(''))
        : '') +
      wardrobeAddBtn +
      '</div>';
    const preview = [rec['外貌特征'], rec['当前衣着/装扮'], rec['外貌串']].filter(Boolean).join(' | ').slice(0, 160);
    return '<div class="char-card">' +
      '<div class="char-card-top" style="justify-content:space-between;flex-wrap:wrap;gap:6px;">' +
      '<div><strong>' + escapeHtml(name) + '</strong>' + (fan ? '<span class="hint" style="font-size:12px;">' + escapeHtml(fan) + '</span>' : '') + '</div>' +
      '<div style="display:flex;gap:6px;margin-left:auto;flex-wrap:wrap;">' +
      '<button type="button" class="text-btn" data-dna-act="edit" data-dna-name="' + escapeHtml(name) + '">✏️编辑</button>' +
      (multiForm && !info.isCurrent ? '<button type="button" class="text-btn" data-dna-act="setcur" data-dna-name="' + escapeHtml(name) + '">⭐设为当前</button>' : '') +
      '<button type="button" class="text-btn" data-dna-act="lock" data-dna-name="' + escapeHtml(name) + '">' + (rec._locked ? '🔒已锁' : '🔓锁定') + '</button>' +
      '<button type="button" class="text-btn" data-dna-act="force" data-dna-name="' + escapeHtml(name) + '">' + (rec._forceSend ? '📌必发' : '📍按正文') + '</button>' +
      (histLen > 0 ? '<button type="button" class="text-btn" data-dna-act="rollback" data-dna-name="' + escapeHtml(name) + '">↩️回滚(' + histLen + ')</button>' : '') +
      '<button type="button" class="text-btn danger" data-dna-act="del" data-dna-name="' + escapeHtml(name) + '">删</button>' +
      '</div></div>' +
      '<div style="margin-top:4px;line-height:1.6;">' + aliasBadges + '</div>' +
      wardrobeHtml +
      '<div class="hint" style="font-size:12px;margin-top:4px;line-height:1.5;word-break:break-word;">' + escapeHtml(preview || '（暂无外貌描述）') + '</div>' +
      '</div>';
  }).join('');
}

function renderCharList() {
  const box = $('#char-list');
  if (!state.editingChars.length) {
    box.innerHTML = '<p class="hint" style="text-align:center;padding:24px 0;">本书暂无角色设定，可双击正文使用「角色/服装设计」或点击上方按钮提取。</p>';
    return;
  }
  box.innerHTML = state.editingChars.map((c, i) =>
    '<div class="char-card" data-cidx="' + i + '">' +
    '<div class="char-card-top">' +
    '<input type="checkbox" data-cfield="enabled" ' + (c.enabled !== false ? 'checked' : '') + ' />' +
    '<input type="text" data-cfield="nameCN" value="' + escapeHtml(c.nameCN || '') + '" placeholder="中文名" />' +
    '<input type="text" data-cfield="nameEN" value="' + escapeHtml(c.nameEN || '') + '" placeholder="英文名" />' +
    '<button class="text-btn danger" data-cdel="' + i + '">删除</button></div>' +
    '<textarea rows="2" data-cfield="appearance" placeholder="外貌英文标签">' + escapeHtml(c.appearance || '') + '</textarea>' +
    '<textarea rows="1" data-cfield="outfit" placeholder="常见服装标签">' + escapeHtml(c.outfit || '') + '</textarea></div>'
  ).join('');
}

function renderOutfitList() {
  const sec = $('#outfit-section');
  const box = $('#outfit-list');
  if (!state.editingOutfits.length) {
    sec.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  sec.classList.remove('hidden');
  box.innerHTML = state.editingOutfits.map((o, i) =>
    '<div class="char-card" data-oidx="' + i + '">' +
    '<div class="char-card-top">' +
    '<input type="checkbox" data-ofield="enabled" ' + (o.enabled !== false ? 'checked' : '') + ' />' +
    '<input type="text" data-ofield="nameCN" value="' + escapeHtml(o.nameCN || '') + '" placeholder="服装中文名" />' +
    '<input type="text" data-ofield="owner" value="' + escapeHtml(o.owner || '') + '" placeholder="归属人" />' +
    '<button class="text-btn danger" data-odel="' + i + '">删除</button></div>' +
    '<textarea rows="1" data-ofield="upperBody" placeholder="上装标签">' + escapeHtml(o.upperBody || '') + '</textarea>' +
    '<textarea rows="1" data-ofield="lowerBody" placeholder="下装标签">' + escapeHtml(o.lowerBody || '') + '</textarea></div>'
  ).join('');
}

