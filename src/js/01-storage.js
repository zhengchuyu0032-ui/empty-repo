/* ============================================================================
 * [MODULE 01] 酒馆原生硬盘存储层 & TXT 分章/重分章引擎
 * ----------------------------------------------------------------------------
 * 【模块职责】
 * - 将书籍元数据 (nr_<id>_meta.json)、正文 (nr_<id>_content.json)、插图记录 (nr_<id>_art.json)、
 *   独立 DNA 档案 (nr_<id>_dna.json) 及图片文件全部持久化至 SillyTavern/data/<user>/user/ 目录。
 * - 提供按书籍维度的元数据/插图串行写入互斥队列，以及书架总索引 (nr_library_index.json) 防抖聚合写入。
 * - 提供 TXT 编码自动探测（UTF-8 / UTF-16LE / GB18030）、章节切分、超长章拆小章与插图/DNA 章节号重映射。
 *
 * 【AI 维护铁律】
 * - 任何修改 nr_<id>_meta.json 的操作必须通过 saveBookMeta 或 patchBookMeta 走 enqueueMetaSave 串行链，
 *   严禁绕过队列直接 _uploadJsonFile，否则后台生图与前台翻页/改设置会发生并发覆盖竞态！
 * - 任何改变章节索引结构的操作（如重新分章、超长章切分、在线目录位移）必须调用 remapBookDnaChapters
 *   同步重映射角色衣柜 _outfits[].chapters 与 _lastDnaChapters！
 * ============================================================================ */
function _getStTop() {
  let w = window;
  try { while (w.parent && w.parent !== w) w = w.parent; } catch {}
  return w;
}
function _stFetch(url, opts = {}) {
  const w = _getStTop();
  return (w.fetch || fetch).call(w, url, opts);
}
function _stHeaders() {
  const w = _getStTop();
  const ctx = w.SillyTavern?.getContext?.();
  return ctx?.getRequestHeaders ? { ...ctx.getRequestHeaders(), 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
}
function _strToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}
function _blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      resolve(s.includes(',') ? s.split(',')[1] : s);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function _uploadJsonFile(filename, obj) {
  const data = _strToBase64(JSON.stringify(obj));
  const res = await _stFetch('/api/files/upload', {
    method: 'POST',
    headers: _stHeaders(),
    body: JSON.stringify({ name: filename, data }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error('保存到酒馆硬盘失败 (' + res.status + '): ' + t.slice(0, 120));
  }
  return res.json();
}

async function _readJsonFile(filename, fallback = null) {
  try {
    const res = await _stFetch('/user/files/' + encodeURIComponent(filename) + '?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) return fallback;
    return await res.json();
  } catch {
    return fallback;
  }
}

async function _deleteUserFile(filename) {
  try {
    await _stFetch('/api/files/delete', {
      method: 'POST',
      headers: _stHeaders(),
      body: JSON.stringify({ path: 'user/files/' + filename }),
    });
  } catch {}
}

// 内存缓存，避免重复拉取大体积整本书正文
const _contentCache = new Map(); // bookId -> [{ index, title, paragraphs, charCount }]
const _artCache = new Map();     // bookId -> { [chapterIdx]: { illustrations, ledger, lastLlmRaw, updatedAt } }
const _metaCache = new Map();    // bookId -> meta

const CFG_KEY = 'st_novel_reader_config_v1';
const INDEX_FILE = 'nr_library_index.json';
const GLOBAL_STUDIO_BOOK_ID = '__studio__';

function getReaderConfig() {
  const defaults = {
    mode: 'follow',
    llmProfile: 'follow',
    contextProfile: 'follow',
    yushe: 'follow',
    worker: 'follow',
    historyDepth: '',
    maxFloorChars: 0,
    useStCharacters: false,
    theme: 'paper',
    fontFamily: 'system',
    fontSize: 18,
    lineHeight: 1.85,
    batchChapterCount: 1,
    llmConcurrency: 1,
    splitMode: 'auto',
    splitChars: 3000,
    dnaEnabled: true,
    dnaPreset: 'follow',
    dnaScope: 'all',
    dnaUseRanobe: false,
    dnaAutoExtract: true,
    customPolishPresetKey: 'st:单图润色_MOSS反推构图',
    customPolishPresets: {},
  };
  try {
    const raw = localStorage.getItem(CFG_KEY);
    return raw ? { ...defaults, ...JSON.parse(raw) } : defaults;
  } catch {
    return defaults;
  }
}

function saveReaderConfig(patch) {
  const next = { ...getReaderConfig(), ...patch };
  try { localStorage.setItem(CFG_KEY, JSON.stringify(next)); } catch {}
  return next;
}

const _metaSaveChains = new Map();
let _indexSaveChain = Promise.resolve();
const _pendingIndexMetas = new Map();
let _indexDebounceTimer = null;

function enqueueMetaSave(bookId, taskFn) {
  const key = String(bookId || '__global__');
  const prev = _metaSaveChains.get(key) || Promise.resolve();
  const next = prev.then(taskFn, taskFn);
  _metaSaveChains.set(key, next.then(() => {}, () => {}));
  return next;
}

function enqueueIndexSave(taskFn) {
  const next = _indexSaveChain.then(taskFn, taskFn);
  _indexSaveChain = next.then(() => {}, () => {});
  return next;
}

async function _saveLibraryIndex(booksArr) {
  await _uploadJsonFile(INDEX_FILE, { books: booksArr, updatedAt: new Date().toISOString() });
}

function _buildIndexSummaryFromMeta(meta) {
  const curIdx = meta.currentChapter || 0;
  return {
    id: meta.id,
    title: meta.title,
    chapterCount: meta.chapterCount,
    totalChars: meta.totalChars,
    currentChapter: curIdx,
    currentChapterTitle: meta.chapters?.[curIdx]?.title || '',
    characterCount: (meta.characters || []).length,
    totalIllustrations: (meta.chapters || []).reduce((sum, c) => sum + (c.illustrationCount || 0), 0),
    pinned: Boolean(meta.pinned),
    coverImageId: meta.coverImageId || '',
    sourceType: meta.sourceType || 'local',
    sourceName: meta.sourceName || '',
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

async function flushPendingIndexSaves() {
  if (_indexDebounceTimer) {
    clearTimeout(_indexDebounceTimer);
    _indexDebounceTimer = null;
  }
  if (_pendingIndexMetas.size === 0) {
    await _indexSaveChain;
    return;
  }
  const batch = Array.from(_pendingIndexMetas.values());
  _pendingIndexMetas.clear();
  return enqueueIndexSave(async () => {
    const idxData = (await _readJsonFile(INDEX_FILE, { books: [] })) || { books: [] };
    const list = Array.isArray(idxData.books) ? idxData.books : [];
    for (const meta of batch) {
      if (!meta || !meta.id) continue;
      const summary = _buildIndexSummaryFromMeta(meta);
      const pos = list.findIndex((b) => b && b.id === meta.id);
      if (pos !== -1) list[pos] = summary;
      else list.unshift(summary);
    }
    list.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    await _saveLibraryIndex(list);
  });
}

function _scheduleIndexUpsert(meta, immediate = false) {
  if (!meta || !meta.id) return Promise.resolve();
  _pendingIndexMetas.set(meta.id, JSON.parse(JSON.stringify(meta)));
  if (immediate) return flushPendingIndexSaves();
  if (!_indexDebounceTimer) {
    _indexDebounceTimer = setTimeout(() => {
      flushPendingIndexSaves().catch((e) => console.warn('[novel-reader] index flush failed:', e));
    }, 350);
  }
  return Promise.resolve();
}

window.addEventListener('pagehide', () => { flushPendingIndexSaves().catch(() => {}); });
window.addEventListener('beforeunload', () => { flushPendingIndexSaves().catch(() => {}); });

async function listBooks() {
  await flushPendingIndexSaves();
  const idxData = await _readJsonFile(INDEX_FILE, { books: [] });
  const books = Array.isArray(idxData?.books) ? idxData.books : [];
  books.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return books;
}

async function getBookMeta(bookId) {
  if (_metaCache.has(bookId)) return JSON.parse(JSON.stringify(_metaCache.get(bookId)));
  const meta = await _readJsonFile('nr_' + bookId + '_meta.json', null);
  if (!meta) throw new Error('未在酒馆硬盘找到该书籍数据');
  _metaCache.set(bookId, meta);
  return JSON.parse(JSON.stringify(meta));
}

async function saveBookMeta(meta, opts = {}) {
  if (!meta || !meta.id) throw new Error('saveBookMeta 缺少有效的书籍 ID');
  return enqueueMetaSave(meta.id, async () => {
    meta.updatedAt = new Date().toISOString();
    const cloned = JSON.parse(JSON.stringify(meta));
    _metaCache.set(meta.id, cloned);
    await _uploadJsonFile('nr_' + meta.id + '_meta.json', cloned);
    await _scheduleIndexUpsert(cloned, Boolean(opts.immediateIndex));
    return JSON.parse(JSON.stringify(cloned));
  });
}

async function patchBookMeta(bookId, mutatorFn, opts = {}) {
  if (!bookId || typeof mutatorFn !== 'function') return null;
  return enqueueMetaSave(bookId, async () => {
    let cur = _metaCache.get(bookId);
    if (!cur) {
      cur = await _readJsonFile('nr_' + bookId + '_meta.json', null);
      if (!cur) throw new Error('未在酒馆硬盘找到该书籍数据');
    }
    const working = JSON.parse(JSON.stringify(cur));
    await mutatorFn(working);
    working.updatedAt = new Date().toISOString();
    _metaCache.set(bookId, working);
    await _uploadJsonFile('nr_' + bookId + '_meta.json', working);
    await _scheduleIndexUpsert(working, Boolean(opts.immediateIndex));
    return JSON.parse(JSON.stringify(working));
  });
}

async function createBook({ title, chapters, author = '', coverImageId = '', sourceType = 'local', initialArt = null }) {
  const id = 'book_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  const now = new Date().toISOString();
  const artObj = (initialArt && typeof initialArt === 'object') ? initialArt : {};
  const chMetas = chapters.map((c) => {
    const cnt = (artObj[String(c.index)]?.illustrations || []).filter((x) => x && x.status !== 'error' && x.imageId).length;
    return { index: c.index, title: c.title, charCount: c.charCount, illustrationCount: cnt };
  });
  const meta = {
    id,
    title: title || '未命名小说',
    author: author || '',
    coverImageId: coverImageId || '',
    sourceType: sourceType || 'local',
    chapterCount: chapters.length,
    totalChars: chapters.reduce((s, c) => s + c.charCount, 0),
    totalIllustrations: chMetas.reduce((s, c) => s + (c.illustrationCount || 0), 0),
    currentChapter: 0,
    characters: [],
    outfits: [],
    chapters: chMetas,
    createdAt: now,
    updatedAt: now,
  };
  const contentList = chapters.map((c) => ({ index: c.index, title: c.title, paragraphs: c.paragraphs, charCount: c.charCount }));
  await _uploadJsonFile('nr_' + id + '_content.json', contentList);
  await _uploadJsonFile('nr_' + id + '_art.json', artObj);
  _contentCache.set(id, contentList);
  _artCache.set(id, artObj);
  await saveBookMeta(meta);
  return meta;
}

function collectIllImageIds(ill) {
  const ids = new Set();
  if (!ill) return [];
  if (ill.imageId) ids.add(ill.imageId);
  if (Array.isArray(ill.versions)) {
    for (const v of ill.versions) {
      if (v?.imageId) ids.add(v.imageId);
    }
  }
  return [...ids];
}

function ensureIllVersions(ill) {
  if (!ill) return [];
  if (!Array.isArray(ill.versions)) ill.versions = [];
  if (ill.versions.length === 0 && ill.imageId) {
    ill.versions.push({
      imageId: ill.imageId,
      genMeta: ill.genMeta || null,
      prompt: ill.flatPrompt || ill.basePrompt || '',
      flatPrompt: ill.flatPrompt || ill.basePrompt || '',
      basePrompt: ill.basePrompt || '',
      characters: Array.isArray(ill.characters) ? JSON.parse(JSON.stringify(ill.characters)) : [],
      createdAt: ill.createdAt || new Date().toISOString(),
    });
    ill.activeVersion = 0;
  }
  if (ill.versions.length > 0) {
    let idx = Number.isInteger(ill.activeVersion) ? ill.activeVersion : ill.versions.findIndex((v) => v?.imageId === ill.imageId);
    if (idx < 0 || idx >= ill.versions.length) idx = ill.versions.length - 1;
    ill.activeVersion = idx;
  } else {
    ill.activeVersion = 0;
  }
  return ill.versions;
}

function applyIllActiveVersion(ill, nextIdx) {
  const vers = ensureIllVersions(ill);
  if (!vers.length) return null;
  const idx = ((nextIdx % vers.length) + vers.length) % vers.length;
  ill.activeVersion = idx;
  const cur = vers[idx];
  ill.imageId = cur.imageId;
  if (cur.genMeta) ill.genMeta = cur.genMeta;
  if (cur.basePrompt !== undefined || Array.isArray(cur.characters)) {
    ill.basePrompt = cur.basePrompt || '';
    ill.characters = Array.isArray(cur.characters) ? JSON.parse(JSON.stringify(cur.characters)) : [];
    ill.flatPrompt = cur.flatPrompt || cur.prompt || cur.basePrompt || '';
  } else if (cur.prompt) {
    // 兼容旧版快照：仅存合并词时清空 characters，避免 NAI V4/V5 双倍注入角色标签
    ill.flatPrompt = cur.prompt;
    ill.basePrompt = cur.prompt;
    ill.characters = [];
  }
  return cur;
}

async function deleteBook(bookId) {
  try {
    if (typeof preloadMgr !== 'undefined' && preloadMgr.bookId === bookId) {
      stopClientPreload(false);
    }
  } catch {}
  // 删除书内所有已上传图片（含多版本历史图）
  const artMap = _artCache.get(bookId) || (await _readJsonFile('nr_' + bookId + '_art.json', {})) || {};
  for (const chArt of Object.values(artMap)) {
    for (const ill of chArt?.illustrations || []) {
      for (const imgId of collectIllImageIds(ill)) await deleteImageBlob(imgId);
    }
  }
  await _deleteUserFile('nr_' + bookId + '_meta.json');
  await _deleteUserFile('nr_' + bookId + '_content.json');
  await _deleteUserFile('nr_' + bookId + '_art.json');
  await _deleteUserFile('nr_' + bookId + '_dna.json');
  _metaCache.delete(bookId);
  _contentCache.delete(bookId);
  _artCache.delete(bookId);
  _dnaCache.delete(bookId);

  _pendingIndexMetas.delete(bookId);
  await enqueueIndexSave(async () => {
    const idxData = await _readJsonFile(INDEX_FILE, { books: [] });
    const next = (idxData?.books || []).filter((b) => b && b.id !== bookId);
    await _saveLibraryIndex(next);
  });
}

async function _loadBookContent(bookId) {
  if (_contentCache.has(bookId)) return _contentCache.get(bookId);
  const list = await _readJsonFile('nr_' + bookId + '_content.json', []);
  _contentCache.set(bookId, list || []);
  return list || [];
}

const _dnaCache = new Map();
async function loadBookDna(bookId) {
  if (!bookId) return { entries: {} };
  if (_dnaCache.has(bookId)) return _dnaCache.get(bookId);
  const raw = await _readJsonFile('nr_' + bookId + '_dna.json', { entries: {} });
  const data = (raw && typeof raw === 'object') ? raw : { entries: {} };
  if (!data.entries || typeof data.entries !== 'object') data.entries = {};
  _dnaCache.set(bookId, data);
  return data;
}
async function saveBookDna(bookId, data) {
  if (!bookId) return;
  const clean = { entries: (data && data.entries && typeof data.entries === 'object') ? data.entries : {}, updatedAt: new Date().toISOString() };
  _dnaCache.set(bookId, clean);
  await _uploadJsonFile('nr_' + bookId + '_dna.json', clean);
}

async function _loadBookArt(bookId) {
  if (_artCache.has(bookId)) return _artCache.get(bookId);
  const map = (await _readJsonFile('nr_' + bookId + '_art.json', {})) || {};
  _artCache.set(bookId, map);
  return map;
}

async function getChapter(bookId, idx, opts = {}) {
  const n = Number(idx);
  const list = await _loadBookContent(bookId);
  const base = list[n];
  if (!base) throw new Error('章节 #' + n + ' 不存在');
  if (opts.autoFetch !== false && base.sourceUrl && (!Array.isArray(base.paragraphs) || base.paragraphs.length === 0)) {
    await fetchAndCacheSourceChapter(bookId, n);
  }
  const artMap = await _loadBookArt(bookId);
  const art = artMap[String(n)] || {};
  return {
    index: n,
    title: base.title,
    sourceUrl: base.sourceUrl || '',
    paragraphs: base.paragraphs || [],
    charCount: base.charCount || 0,
    illustrations: Array.isArray(art.illustrations) ? JSON.parse(JSON.stringify(art.illustrations)) : [],
    plannedFloors: Array.isArray(art.plannedFloors) ? [...art.plannedFloors] : [],
    ledger: art.ledger || '',
    lastLlmRaw: art.lastLlmRaw || '',
    dnaExtracted: !!art.dnaExtracted,
    updatedAt: art.updatedAt || null,
  };
}

const _artSaveChains = new Map();
function enqueueArtSave(bookId, taskFn) {
  const prev = _artSaveChains.get(bookId) || Promise.resolve();
  const next = prev.then(taskFn, taskFn);
  _artSaveChains.set(bookId, next.then(() => {}, () => {}));
  return next;
}

async function saveChapter(bookId, idx, chapterData) {
  return enqueueArtSave(bookId, async () => {
    const n = Number(idx);
    const artMap = await _loadBookArt(bookId);
    artMap[String(n)] = {
      illustrations: chapterData.illustrations || [],
      plannedFloors: Array.isArray(chapterData.plannedFloors) ? chapterData.plannedFloors : (Array.isArray(artMap[String(n)]?.plannedFloors) ? artMap[String(n)].plannedFloors : []),
      ledger: chapterData.ledger || '',
      lastLlmRaw: chapterData.lastLlmRaw || '',
      dnaExtracted: Boolean(chapterData.dnaExtracted || artMap[String(n)]?.dnaExtracted),
      updatedAt: new Date().toISOString(),
    };
    _artCache.set(bookId, artMap);
    await _uploadJsonFile('nr_' + bookId + '_art.json', artMap);
    if (bookId === GLOBAL_STUDIO_BOOK_ID) return;

    await patchBookMeta(bookId, (meta) => {
      const entry = meta.chapters?.find((c) => c.index === n);
      if (entry) {
        entry.illustrationCount = (chapterData.illustrations || []).filter((x) => x && x.imageId && x.status !== 'error').length;
      }
      meta.totalIllustrations = (meta.chapters || []).reduce((s, c) => s + (c.illustrationCount || 0), 0);
    });
    return chapterData;
  });
}

async function remapBookDnaChapters(bookId, oldToNew) {
  if (!bookId || !(oldToNew instanceof Map) || oldToNew.size === 0) return;
  try {
    const bookDna = await loadBookDna(bookId);
    const entries = bookDna?.entries;
    if (!entries || typeof entries !== 'object') return;
    const remapIdxList = (arr) => {
      if (!Array.isArray(arr) || !arr.length) return arr;
      const out = new Set();
      for (const oldC of arr) {
        const n = Number(oldC);
        if (!Number.isFinite(n)) continue;
        const mapped = oldToNew.get(n);
        if (Array.isArray(mapped) && mapped.length) mapped.forEach((m) => out.add(m));
        else if (typeof mapped === 'number' && Number.isFinite(mapped)) out.add(mapped);
        else out.add(n);
      }
      return [...out].sort((a, b) => a - b);
    };
    let dnaChanged = false;
    for (const rec of Object.values(entries)) {
      if (!rec || typeof rec !== 'object') continue;
      if (Array.isArray(rec._lastDnaChapters) && rec._lastDnaChapters.length) {
        rec._lastDnaChapters = remapIdxList(rec._lastDnaChapters);
        dnaChanged = true;
      }
      if (Array.isArray(rec._outfits) && rec._outfits.length) {
        for (const ofItem of rec._outfits) {
          if (ofItem && Array.isArray(ofItem.chapters) && ofItem.chapters.length) {
            ofItem.chapters = remapIdxList(ofItem.chapters);
            dnaChanged = true;
          }
        }
      }
    }
    if (dnaChanged) await saveBookDna(bookId, bookDna);
  } catch (e) {
    console.warn('[novel-reader] remap book DNA chapters failed:', e);
  }
}

async function resplitBookChaptersIdb(bookId, newChapters) {
  const meta = await getBookMeta(bookId);
  const oldContent = await _loadBookContent(bookId);
  const oldArt = await _loadBookArt(bookId);
  const oldCount = Number(meta?.chapterCount || 0);
  let inheritDnaExtracted = false;
  if (oldCount > 0) {
    let allOldDone = true;
    for (let i = 0; i < oldCount; i++) {
      if (!oldArt?.[String(i)]?.dnaExtracted) { allOldDone = false; break; }
    }
    if (allOldDone) inheritDnaExtracted = true;
  }
  if (!inheritDnaExtracted && oldCount <= 1) {
    try {
      const oldDna = await loadBookDna(bookId);
      if (Object.keys(oldDna?.entries || {}).length > 0) inheritDnaExtracted = true;
    } catch {}
  }

  // Collect all old illustrations with their original paragraph text & proportional book offset
  const oldIllItems = [];
  let totalOldChars = 0;
  const oldChOffsets = [];
  for (let ci = 0; ci < oldContent.length; ci++) {
    const paras = Array.isArray(oldContent[ci]?.paragraphs) ? oldContent[ci].paragraphs : [];
    const pOffsets = [];
    for (let pi = 0; pi < paras.length; pi++) {
      pOffsets.push(totalOldChars);
      totalOldChars += String(paras[pi] || '').length;
    }
    oldChOffsets.push({ paras, pOffsets });
  }
  const safeOldTotal = Math.max(1, totalOldChars);
  for (const k of Object.keys(oldArt || {}).sort((a, b) => Number(a) - Number(b))) {
    const ci = Number(k);
    const chArt = oldArt[k];
    const chInfo = oldChOffsets[ci] || { paras: [], pOffsets: [] };
    for (const ill of chArt?.illustrations || []) {
      if (!ill) continue;
      const pi = Math.max(0, Math.min(Math.max(0, chInfo.paras.length - 1), Number(ill.paragraphIndex ?? 0)));
      const anchorText = String(chInfo.paras[pi] || '').trim();
      const charPos = chInfo.pOffsets[pi] || 0;
      oldIllItems.push({ ill: JSON.parse(JSON.stringify(ill)), anchorText, ratio: charPos / safeOldTotal });
    }
  }

  // Build paragraph lookup for newChapters
  const newParaFlat = [];
  const newParaByText = new Map();
  let totalNewChars = 0;
  for (let nci = 0; nci < newChapters.length; nci++) {
    const paras = Array.isArray(newChapters[nci]?.paragraphs) ? newChapters[nci].paragraphs : [];
    for (let npi = 0; npi < paras.length; npi++) {
      const t = String(paras[npi] || '').trim();
      const rec = { chIdx: nci, paraIdx: npi, charPos: totalNewChars, text: t };
      newParaFlat.push(rec);
      if (t) {
        if (!newParaByText.has(t)) newParaByText.set(t, []);
        newParaByText.get(t).push(rec);
      }
      totalNewChars += t.length;
    }
  }
  const safeNewTotal = Math.max(1, totalNewChars);

  const now = new Date().toISOString();
  const nextArt = {};
  for (const c of newChapters) {
    if (inheritDnaExtracted) {
      nextArt[String(c.index)] = { illustrations: [], ledger: '', lastLlmRaw: '', dnaExtracted: true, updatedAt: now };
    }
  }

  // Migrate every old illustration to its exact matching paragraph (or nearest proportional paragraph)
  for (const item of oldIllItems) {
    const targetCharPos = item.ratio * safeNewTotal;
    let best = null;
    const exactList = item.anchorText ? newParaByText.get(item.anchorText) : null;
    if (exactList && exactList.length) {
      best = exactList.reduce((a, b) => Math.abs(b.charPos - targetCharPos) < Math.abs(a.charPos - targetCharPos) ? b : a);
    } else if (newParaFlat.length) {
      best = newParaFlat.reduce((a, b) => Math.abs(b.charPos - targetCharPos) < Math.abs(a.charPos - targetCharPos) ? b : a);
    }
    const tCh = best ? best.chIdx : 0;
    const tPara = best ? best.paraIdx : 0;
    const key = String(tCh);
    if (!nextArt[key]) nextArt[key] = { illustrations: [], ledger: '', lastLlmRaw: '', dnaExtracted: inheritDnaExtracted, updatedAt: now };
    item.ill.paragraphIndex = tPara;
    nextArt[key].illustrations.push(item.ill);
  }

  // Build old chapter -> new chapters index map for DNA/wardrobe & reading progress migration
  const oldToNew = new Map();
  const newChRanges = [];
  let accNew = 0;
  for (let nci = 0; nci < newChapters.length; nci++) {
    const cLen = (newChapters[nci]?.paragraphs || []).reduce((s, p) => s + String(p || '').trim().length, 0);
    newChRanges.push({ idx: nci, start: accNew, end: accNew + cLen });
    accNew += cLen;
  }
  for (let oci = 0; oci < oldChOffsets.length; oci++) {
    const chInfo = oldChOffsets[oci];
    const startOld = chInfo.pOffsets[0] || 0;
    const oldLen = chInfo.paras.reduce((s, p) => s + String(p || '').length, 0);
    const endOld = startOld + oldLen;
    const mappedStart = (startOld / safeOldTotal) * safeNewTotal;
    const mappedEnd = (Math.max(startOld, endOld - 1) / safeOldTotal) * safeNewTotal;
    const hits = newChRanges
      .filter((r) => r.end >= mappedStart && r.start <= mappedEnd)
      .map((r) => r.idx);
    if (hits.length) oldToNew.set(oci, hits);
    else if (newChapters.length) {
      const nearest = Math.max(0, Math.min(newChapters.length - 1, Math.floor((startOld / safeOldTotal) * newChapters.length)));
      oldToNew.set(oci, [nearest]);
    }
  }

  const contentList = newChapters.map((c) => ({ index: c.index, title: c.title, paragraphs: c.paragraphs, charCount: c.charCount }));
  await _uploadJsonFile('nr_' + bookId + '_content.json', contentList);
  await _uploadJsonFile('nr_' + bookId + '_art.json', nextArt);
  _contentCache.set(bookId, contentList);
  _artCache.set(bookId, nextArt);
  const prevCur = Math.max(0, Number(meta.currentChapter || 0));
  const mappedCur = oldToNew.get(prevCur);
  meta.chapterCount = newChapters.length;
  meta.totalChars = newChapters.reduce((s, c) => s + c.charCount, 0);
  meta.currentChapter = (mappedCur && mappedCur.length) ? mappedCur[0] : 0;
  meta.chapters = newChapters.map((c) => {
    const cnt = (nextArt[String(c.index)]?.illustrations || []).filter((x) => x && x.status !== 'error' && x.imageId).length;
    return { index: c.index, title: c.title, charCount: c.charCount, illustrationCount: cnt };
  });
  meta.totalIllustrations = meta.chapters.reduce((s, c) => s + (c.illustrationCount || 0), 0);
  const savedMeta = await saveBookMeta(meta);
  await remapBookDnaChapters(bookId, oldToNew);
  return savedMeta;
}

async function splitLongChaptersInBook(bookId, maxChars) {
  const limit = Math.floor(Number(maxChars) || 0);
  if (limit < 1000) throw new Error('拆楼字数至少需要 1000 字');
  const meta = await getBookMeta(bookId);
  if (!meta) throw new Error('未找到书籍元数据');
  const oldContent = await _loadBookContent(bookId);
  const oldArt = await _loadBookArt(bookId);
  const now = new Date().toISOString();

  const newContent = [];
  const nextArt = {};
  const oldToNew = new Map();
  let splitSourceCount = 0;
  let splitResultCount = 0;

  for (let oldIdx = 0; oldIdx < oldContent.length; oldIdx++) {
    const oldCh = oldContent[oldIdx] || {};
    const paras = Array.isArray(oldCh.paragraphs) ? oldCh.paragraphs : [];
    const chArt = oldArt?.[String(oldIdx)] || null;

    if (paras.length === 0) {
      const newIdx = newContent.length;
      const entry = {
        index: newIdx,
        title: oldCh.title || ('第 ' + (newIdx + 1) + ' 章'),
        paragraphs: [],
        charCount: 0,
      };
      if (oldCh.sourceUrl) entry.sourceUrl = oldCh.sourceUrl;
      newContent.push(entry);
      if (chArt) nextArt[String(newIdx)] = JSON.parse(JSON.stringify(chArt));
      oldToNew.set(oldIdx, [newIdx]);
      continue;
    }

    const floors = splitParagraphsIntoFloors(paras, limit);
    if (floors.length <= 1) {
      const newIdx = newContent.length;
      const charCount = paras.reduce((s, p) => s + String(p || '').length, 0);
      const entry = {
        index: newIdx,
        title: oldCh.title || ('第 ' + (newIdx + 1) + ' 章'),
        paragraphs: paras.slice(),
        charCount,
      };
      if (oldCh.sourceUrl) entry.sourceUrl = oldCh.sourceUrl;
      newContent.push(entry);
      if (chArt) nextArt[String(newIdx)] = JSON.parse(JSON.stringify(chArt));
      oldToNew.set(oldIdx, [newIdx]);
      continue;
    }

    splitSourceCount++;
    splitResultCount += floors.length;
    const baseTitle = String(oldCh.title || ('第 ' + (oldIdx + 1) + ' 章')).replace(/\s*\(\d+\/\d+\)\s*$/, '').trim();
    const oldIlls = Array.isArray(chArt?.illustrations) ? chArt.illustrations : [];
    const oldPlannedSet = new Set(Array.isArray(chArt?.plannedFloors) ? chArt.plannedFloors : []);
    const mappedIndices = [];

    for (let fi = 0; fi < floors.length; fi++) {
      const fl = floors[fi];
      const newIdx = newContent.length;
      mappedIndices.push(newIdx);
      const subParas = fl.paragraphs.slice();
      const subChars = subParas.reduce((s, p) => s + String(p || '').length, 0);
      newContent.push({
        index: newIdx,
        title: baseTitle + ' (' + (fi + 1) + '/' + floors.length + ')',
        paragraphs: subParas,
        charCount: subChars,
      });

      const subIlls = [];
      for (const ill of oldIlls) {
        if (!ill) continue;
        const rawPi = Number(ill.paragraphIndex ?? 0);
        const clampedPi = Math.max(0, Math.min(paras.length - 1, rawPi));
        if (clampedPi >= fl.startPara && clampedPi <= fl.endPara) {
          const cloned = JSON.parse(JSON.stringify(ill));
          cloned.paragraphIndex = Math.max(0, Math.min(subParas.length - 1, clampedPi - fl.startPara));
          subIlls.push(cloned);
        }
      }
      const hasPlanned = subIlls.length > 0 || oldPlannedSet.has(fi);
      const isLast = fi === floors.length - 1;
      const subLedger = isLast ? (chArt?.ledger || '') : '';
      const subDnaDone = Boolean(chArt?.dnaExtracted);
      if (subIlls.length > 0 || subDnaDone || subLedger || hasPlanned) {
        nextArt[String(newIdx)] = {
          illustrations: subIlls,
          plannedFloors: hasPlanned ? [0] : [],
          ledger: subLedger,
          lastLlmRaw: isLast ? (chArt?.lastLlmRaw || '') : '',
          dnaExtracted: subDnaDone,
          updatedAt: chArt?.updatedAt || now,
        };
      }
    }
    oldToNew.set(oldIdx, mappedIndices);
  }

  if (splitSourceCount === 0) {
    return { changed: false, splitSourceCount: 0, splitResultCount: 0, oldCount: oldContent.length, newCount: newContent.length, meta };
  }

  await _uploadJsonFile('nr_' + bookId + '_content.json', newContent);
  await _uploadJsonFile('nr_' + bookId + '_art.json', nextArt);
  _contentCache.set(bookId, newContent);
  _artCache.set(bookId, nextArt);

  const curOld = Math.max(0, Number(meta.currentChapter || 0));
  const curMapped = oldToNew.get(curOld);
  meta.currentChapter = curMapped && curMapped.length ? curMapped[0] : 0;
  meta.chapterCount = newContent.length;
  meta.totalChars = newContent.reduce((s, c) => s + (c.charCount || 0), 0);
  meta.chapters = newContent.map((c) => {
    const cnt = (nextArt[String(c.index)]?.illustrations || []).filter((x) => x && x.status !== 'error' && x.imageId).length;
    const item = { index: c.index, title: c.title, charCount: c.charCount, illustrationCount: cnt };
    if (c.sourceUrl) item.sourceUrl = c.sourceUrl;
    return item;
  });
  meta.totalIllustrations = meta.chapters.reduce((s, c) => s + (c.illustrationCount || 0), 0);
  const updatedMeta = await saveBookMeta(meta);

  // 同步重映射本书 DNA 档案里的章节号（衣柜 _outfits[].chapters 与 _lastDnaChapters）
  await remapBookDnaChapters(bookId, oldToNew);

  return { changed: true, splitSourceCount, splitResultCount, oldCount: oldContent.length, newCount: newContent.length, meta: updatedMeta };
}

// 图片直接上传保存到酒馆硬盘 user/images/novel_reader_<bookId>/<filename>.<ext>
async function saveImageBlob(bookId, blob) {
  const b64 = await _blobToBase64(blob);
  const mime = String(blob?.type || '').toLowerCase();
  const format = mime.includes('jpeg') || mime.includes('jpg')
    ? 'jpg'
    : (mime.includes('webp') ? 'webp' : (mime.includes('gif') ? 'gif' : 'png'));
  const filename = 'img_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  const res = await _stFetch('/api/images/upload', {
    method: 'POST',
    headers: _stHeaders(),
    body: JSON.stringify({
      image: b64,
      format,
      ch_name: 'novel_reader_' + bookId,
      filename,
    }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error('图片保存到酒馆硬盘失败 (' + res.status + '): ' + t.slice(0, 120));
  }
  const data = await res.json();
  // 返回相对路径，如 "user/images/novel_reader_xxx/img_xxx.png"
  return data.path;
}

async function deleteImageBlob(imagePath) {
  if (!imagePath || typeof imagePath !== 'string') return;
  try {
    await _stFetch('/api/images/delete', {
      method: 'POST',
      headers: _stHeaders(),
      body: JSON.stringify({ path: imagePath }),
    });
  } catch {}
}

function decodeTxtArrayBuffer(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gb18030').decode(bytes);
  }
}

/* ===== 零依赖浏览器端 EPUB 2/3 解析器（保留轻小说封面与原书插画） ===== */
function _normalizeZipPath(baseDir, relPath) {
  let clean = String(relPath || '').split('#')[0].split('?')[0].trim();
  try { clean = decodeURIComponent(clean); } catch {}
  clean = clean.replace(/\\/g, '/');
  const combined = (clean.startsWith('/') ? clean.slice(1) : (baseDir ? (baseDir.replace(/\/+$/, '') + '/' + clean) : clean));
  const out = [];
  for (const seg of combined.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

function _dirOfPath(p) {
  const idx = String(p || '').lastIndexOf('/');
  return idx >= 0 ? p.slice(0, idx) : '';
}

function _guessImageMimeByPath(p, bytes = null) {
  if (bytes && bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
    if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  }
  const low = String(p || '').toLowerCase();
  if (low.endsWith('.jpg') || low.endsWith('.jpeg')) return 'image/jpeg';
  if (low.endsWith('.png')) return 'image/png';
  if (low.endsWith('.webp')) return 'image/webp';
  if (low.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

async function _inflateRawBytes(u8) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持原生 ZIP 解压，请升级浏览器或在酒馆中启用 JSZip');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(u8);
  writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

async function unzipEpubArrayBuffer(arrayBuffer) {
  // 优先使用酒馆已挂载的 JSZip（速度最快、兼容各类 ZIP 变体）
  const JSZipCtor = (window.parent?.stChatu8JSZip || window.stChatu8JSZip) || (window.parent?.JSZip || window.JSZip);
  if (JSZipCtor && typeof JSZipCtor.loadAsync === 'function') {
    const zip = await JSZipCtor.loadAsync(arrayBuffer);
    const map = new Map();
    const lowMap = new Map();
    for (const [rawName, entry] of Object.entries(zip.files || {})) {
      if (!entry || entry.dir) continue;
      const norm = _normalizeZipPath('', rawName);
      const getter = () => entry.async('uint8array');
      map.set(norm, getter);
      lowMap.set(norm.toLowerCase(), norm);
    }
    return {
      listPaths: () => [...map.keys()],
      has: (p) => map.has(p) || lowMap.has(String(p || '').toLowerCase()),
      readBytes: async (p) => {
        const key = map.has(p) ? p : lowMap.get(String(p || '').toLowerCase());
        if (!key) return null;
        return map.get(key)();
      },
    };
  }

  // 零依赖纯浏览器 ZIP 解包器（支持 Store=0 & Deflate=8）
  const bytes = new Uint8Array(arrayBuffer);
  const dv = new DataView(arrayBuffer);
  let eocdPos = -1;
  const minPos = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocdPos = i; break; }
  }
  if (eocdPos < 0) throw new Error('无效的 EPUB/ZIP 文件结构');
  const cdCount = dv.getUint16(eocdPos + 10, true);
  const cdOffset = dv.getUint32(eocdPos + 16, true);
  const dec = new TextDecoder('utf-8');
  const entries = new Map();
  const lowMap = new Map();
  let off = cdOffset;
  for (let i = 0; i < cdCount && off + 46 <= bytes.length; i++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const compSize = dv.getUint32(off + 20, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const localOff = dv.getUint32(off + 42, true);
    const rawName = dec.decode(bytes.subarray(off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
    if (rawName.endsWith('/')) continue;
    const norm = _normalizeZipPath('', rawName);
    entries.set(norm, { method, compSize, localOff });
    lowMap.set(norm.toLowerCase(), norm);
  }
  return {
    listPaths: () => [...entries.keys()],
    has: (p) => entries.has(p) || lowMap.has(String(p || '').toLowerCase()),
    readBytes: async (p) => {
      const key = entries.has(p) ? p : lowMap.get(String(p || '').toLowerCase());
      if (!key) return null;
      const info = entries.get(key);
      if (dv.getUint32(info.localOff, true) !== 0x04034b50) throw new Error('ZIP 文件头损坏: ' + key);
      const lNameLen = dv.getUint16(info.localOff + 26, true);
      const lExtraLen = dv.getUint16(info.localOff + 28, true);
      const dataStart = info.localOff + 30 + lNameLen + lExtraLen;
      const slice = bytes.subarray(dataStart, dataStart + info.compSize);
      if (info.method === 0) return new Uint8Array(slice);
      if (info.method === 8) return _inflateRawBytes(slice);
      throw new Error('不支持的 ZIP 压缩方式 (' + info.method + '): ' + key);
    },
  };
}

function _parseXmlOrHtml(text, preferXml = true) {
  const parser = new DOMParser();
  if (preferXml) {
    const xmlDoc = parser.parseFromString(text, 'application/xml');
    if (xmlDoc && !xmlDoc.querySelector('parsererror')) return xmlDoc;
  }
  return parser.parseFromString(text, 'text/html');
}

function _extractEpubDocBlocks(doc, docDir, archive) {
  const root = doc.body || doc.documentElement;
  if (!root) return { paragraphs: [], images: [], heading: '' };

  // 移除脚本、样式与日语/轻小说注音假名 <rt>/<rp>
  root.querySelectorAll('script, style, head, noscript, rt, rp').forEach((el) => el.remove());

  const paragraphs = [];
  const images = [];
  let heading = '';
  const seenImgPaths = new Set();

  const pushPara = (raw) => {
    const cleaned = String(raw || '')
      .replace(/\r/g, '')
      .replace(/[\t\u00a0]+/g, ' ')
      .replace(/\n{2,}/g, '\n')
      .trim();
    if (!cleaned) return;
    for (const line of cleaned.split('\n')) {
      const t = line.trim();
      if (t) paragraphs.push(t);
    }
  };

  const pushImg = (rawSrc, altText = '') => {
    const s = String(rawSrc || '').trim();
    if (!s || s.startsWith('data:') || /^https?:\/\//i.test(s)) return;
    const zipPath = _normalizeZipPath(docDir, s);
    if (!zipPath || !archive.has(zipPath)) return;
    const low = zipPath.toLowerCase();
    if (low.endsWith('.svg')) return;
    const key = zipPath + '@' + paragraphs.length;
    if (seenImgPaths.has(key)) return;
    seenImgPaths.add(key);
    images.push({
      zipPath,
      paragraphIndex: paragraphs.length === 0 ? -1 : (paragraphs.length - 1),
      alt: String(altText || '').trim(),
    });
  };

  const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'li', 'pre', 'figcaption', 'dt', 'dd']);
  const CONTAINER_TAGS = new Set(['div', 'section', 'article', 'main', 'body', 'figure', 'aside', 'header', 'footer', 'table', 'tbody', 'tr', 'td', 'th', 'ul', 'ol', 'dl', 'nav']);

  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      const t = String(node.nodeValue || '').trim();
      if (t) pushPara(t);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = String(node.localName || node.tagName || '').toLowerCase();
    if (tag === 'img') {
      pushImg(node.getAttribute('src') || node.getAttribute('data-src'), node.getAttribute('alt') || node.getAttribute('title') || '');
      return;
    }
    if (tag === 'image') {
      const href = node.getAttribute('xlink:href') || node.getAttribute('href') || node.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href') || '';
      pushImg(href, node.getAttribute('alt') || '');
      return;
    }
    if (tag === 'svg') {
      node.querySelectorAll('image').forEach((im) => {
        const href = im.getAttribute('xlink:href') || im.getAttribute('href') || im.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href') || '';
        pushImg(href, '');
      });
      return;
    }
    if (BLOCK_TAGS.has(tag)) {
      // 块级元素内可能混排 <img> 与文字，按子节点顺序拆分
      let buf = '';
      const flushBuf = () => {
        if (buf.trim()) {
          if (!heading && /^h[1-6]$/.test(tag)) heading = buf.trim().slice(0, 60);
          pushPara(buf);
        }
        buf = '';
      };
      const collectInline = (n) => {
        if (!n) return;
        if (n.nodeType === 3) { buf += n.nodeValue || ''; return; }
        if (n.nodeType !== 1) return;
        const ct = String(n.localName || n.tagName || '').toLowerCase();
        if (ct === 'br') { buf += '\n'; return; }
        if (ct === 'img') {
          flushBuf();
          pushImg(n.getAttribute('src') || n.getAttribute('data-src'), n.getAttribute('alt') || n.getAttribute('title') || '');
          return;
        }
        if (ct === 'image' || ct === 'svg') {
          flushBuf();
          walk(n);
          return;
        }
        for (const ch of n.childNodes) collectInline(ch);
      };
      for (const ch of node.childNodes) collectInline(ch);
      flushBuf();
      return;
    }
    if (CONTAINER_TAGS.has(tag)) {
      // 若容器内没有块级子元素且包含纯文本，把连续内联文本合并为一段
      let inlineBuf = '';
      const flushInline = () => {
        if (inlineBuf.trim()) pushPara(inlineBuf);
        inlineBuf = '';
      };
      for (const ch of node.childNodes) {
        if (ch.nodeType === 3) {
          inlineBuf += ch.nodeValue || '';
        } else if (ch.nodeType === 1) {
          const ct = String(ch.localName || ch.tagName || '').toLowerCase();
          if (ct === 'br') {
            inlineBuf += '\n';
          } else if (BLOCK_TAGS.has(ct) || CONTAINER_TAGS.has(ct) || ct === 'img' || ct === 'svg' || ct === 'image') {
            flushInline();
            walk(ch);
          } else {
            // 内联标签可能嵌套 img
            if (ch.querySelector && ch.querySelector('img, svg, image')) {
              flushInline();
              walk(ch);
            } else {
              inlineBuf += ch.textContent || '';
            }
          }
        }
      }
      flushInline();
      return;
    }
    for (const ch of node.childNodes) walk(ch);
  };

  walk(root);
  return { paragraphs, images, heading };
}

async function parseEpubArrayBuffer(arrayBuffer, fallbackTitle = '未命名轻小说') {
  const archive = await unzipEpubArrayBuffer(arrayBuffer);
  const readText = async (p) => {
    const b = await archive.readBytes(p);
    return b ? decodeTxtArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)) : '';
  };

  // 1. 定位 OPF 文件
  let opfPath = '';
  const containerXml = await readText('META-INF/container.xml');
  if (containerXml) {
    const cDoc = _parseXmlOrHtml(containerXml, true);
    const rf = cDoc.querySelector('rootfile[full-path]') || cDoc.getElementsByTagName('rootfile')[0];
    if (rf) opfPath = _normalizeZipPath('', rf.getAttribute('full-path') || '');
  }
  if (!opfPath || !archive.has(opfPath)) {
    opfPath = archive.listPaths().find((p) => /\.opf$/i.test(p)) || '';
  }
  if (!opfPath) throw new Error('未在 EPUB 中找到 OPF 元数据文件');

  const opfDir = _dirOfPath(opfPath);
  const opfDoc = _parseXmlOrHtml(await readText(opfPath), true);

  const pickMetaText = (localNames) => {
    for (const ln of localNames) {
      const el = opfDoc.getElementsByTagName('dc:' + ln)[0] || opfDoc.getElementsByTagName(ln)[0];
      const v = String(el?.textContent || '').trim();
      if (v) return v;
    }
    return '';
  };
  const title = pickMetaText(['title']) || fallbackTitle;
  const author = pickMetaText(['creator']);

  // 2. 构建 manifest 映射
  const manifestById = new Map();
  let coverZipPath = '';
  let navZipPath = '';
  let ncxZipPath = '';
  let metaCoverId = '';
  for (const m of Array.from(opfDoc.getElementsByTagName('meta'))) {
    if (String(m.getAttribute('name') || '').toLowerCase() === 'cover') {
      metaCoverId = String(m.getAttribute('content') || '').trim();
    }
  }
  for (const item of Array.from(opfDoc.getElementsByTagName('item'))) {
    const id = String(item.getAttribute('id') || '').trim();
    const href = String(item.getAttribute('href') || '').trim();
    const mediaType = String(item.getAttribute('media-type') || '').toLowerCase();
    const props = String(item.getAttribute('properties') || '').toLowerCase();
    if (!id || !href) continue;
    const fullPath = _normalizeZipPath(opfDir, href);
    const rec = { id, href, fullPath, mediaType, props };
    manifestById.set(id, rec);
    if (props.split(/\s+/).includes('cover-image') && !coverZipPath) coverZipPath = fullPath;
    if (props.split(/\s+/).includes('nav') && !navZipPath) navZipPath = fullPath;
    if (mediaType === 'application/x-dtbncx+xml' && !ncxZipPath) ncxZipPath = fullPath;
  }
  if (!coverZipPath && metaCoverId && manifestById.has(metaCoverId)) {
    const cRec = manifestById.get(metaCoverId);
    if (cRec.mediaType.startsWith('image/')) coverZipPath = cRec.fullPath;
  }

  // 3. 解析目录标题（优先 EPUB 3 nav，回退 EPUB 2 NCX）
  const tocTitleByPath = new Map();
  if (navZipPath && archive.has(navZipPath)) {
    try {
      const navDoc = _parseXmlOrHtml(await readText(navZipPath), false);
      const navDir = _dirOfPath(navZipPath);
      const navEl = navDoc.querySelector('nav[epub\\:type*="toc"], nav[role="doc-toc"], nav') || navDoc;
      for (const a of Array.from(navEl.querySelectorAll('a[href]'))) {
        const p = _normalizeZipPath(navDir, a.getAttribute('href') || '');
        const t = String(a.textContent || '').replace(/\s+/g, ' ').trim();
        if (p && t && !tocTitleByPath.has(p)) tocTitleByPath.set(p, t);
      }
    } catch {}
  }
  if (ncxZipPath && archive.has(ncxZipPath)) {
    try {
      const ncxDoc = _parseXmlOrHtml(await readText(ncxZipPath), true);
      const ncxDir = _dirOfPath(ncxZipPath);
      for (const np of Array.from(ncxDoc.getElementsByTagName('navPoint'))) {
        const lbl = np.getElementsByTagName('text')[0];
        const cnt = np.getElementsByTagName('content')[0];
        const t = String(lbl?.textContent || '').replace(/\s+/g, ' ').trim();
        const p = _normalizeZipPath(ncxDir, cnt?.getAttribute('src') || '');
        if (p && t && !tocTitleByPath.has(p)) tocTitleByPath.set(p, t);
      }
    } catch {}
  }

  // 4. 遍历 spine 按阅读顺序解析正文与插画
  const spineEl = opfDoc.getElementsByTagName('spine')[0];
  const itemrefs = spineEl ? Array.from(spineEl.getElementsByTagName('itemref')) : [];
  const rawChapters = [];

  for (const ref of itemrefs) {
    const idref = String(ref.getAttribute('idref') || '').trim();
    const item = manifestById.get(idref);
    if (!item || !archive.has(item.fullPath)) continue;
    // 跳过纯导航页（但若里面带插图则保留）
    const isNavDoc = item.fullPath === navZipPath;
    const rawHtml = await readText(item.fullPath);
    if (!rawHtml.trim()) continue;
    const doc = _parseXmlOrHtml(rawHtml, false);
    const { paragraphs, images, heading } = _extractEpubDocBlocks(doc, _dirOfPath(item.fullPath), archive);
    if (isNavDoc && !images.length) continue;
    if (!paragraphs.length && !images.length) continue;

    // 若尚未找到封面，从疑似封面页中兜底提取
    const lowPath = item.fullPath.toLowerCase();
    const tocTitle = tocTitleByPath.get(item.fullPath) || '';
    const isCoverPage = /cover|封面/.test(lowPath) || /封面|cover/i.test(tocTitle);
    if (!coverZipPath && isCoverPage && images.length) {
      coverZipPath = images[0].zipPath;
    }

    // 合并连续的纯插画页（常见于轻小说卷首彩页）
    if (!paragraphs.length && images.length) {
      // 如果纯封面页且封面已单独提取，跳过冗余单图封面页（或归入卷首彩页）
      if (isCoverPage && images.length === 1 && images[0].zipPath === coverZipPath && rawChapters.length === 0) {
        continue;
      }
      const prev = rawChapters[rawChapters.length - 1];
      if (prev && prev._isFrontIllustGroup && !tocTitle) {
        for (const im of images) prev.images.push({ ...im, paragraphIndex: -1 });
        continue;
      }
      if (prev && !prev._isFrontIllustGroup && !tocTitle && prev.paragraphs.length > 0) {
        // 正文中间的独立整页插画文件：无缝挂在上一章末尾
        const endIdx = prev.paragraphs.length - 1;
        for (const im of images) prev.images.push({ ...im, paragraphIndex: endIdx });
        continue;
      }
      rawChapters.push({
        title: tocTitle || (rawChapters.length === 0 ? '🎨 卷首彩页与插画' : ('🖼️ 插画页 ' + (rawChapters.length + 1))),
        paragraphs: [],
        images: images.map((im) => ({ ...im, paragraphIndex: -1 })),
        _isFrontIllustGroup: rawChapters.length === 0 && !tocTitle,
      });
      continue;
    }

    const chTitle = tocTitle || heading || ('第 ' + (rawChapters.length + 1) + ' 章');
    rawChapters.push({
      title: chTitle,
      paragraphs,
      images,
      _isFrontIllustGroup: false,
    });
  }

  if (!rawChapters.length) {
    throw new Error('未能从 EPUB 中解析出有效正文或插画');
  }

  // 若全书无封面但有原书插画，默认取第一张原书插画作为封面
  if (!coverZipPath) {
    for (const c of rawChapters) {
      if (c.images.length) { coverZipPath = c.images[0].zipPath; break; }
    }
  }

  const chapters = rawChapters.map((c, idx) => ({
    index: idx,
    title: c.title,
    paragraphs: c.paragraphs,
    charCount: c.paragraphs.reduce((s, p) => s + p.length, 0),
    epubImages: c.images,
  }));

  return { title, author, coverZipPath, chapters, archive };
}

const CHAPTER_PATTERNS = [
  /^\s*(?:【|\[|\()?\s*(第\s*[零一二三四五六七八九十百千万两0-9０-９]{1,8}\s*[章节回卷集幕部篇](?:[\s　:：\-—·、.#【\[（(].*)?)$/,
  /^\s*((?:序章|序言|楔子|引子|前言|尾声|终章|番外|后记)(?:\s*[零一二三四五六七八九十0-9０-９]*)?(?:[\s　:：\-—·、.#].*)?)$/,
  /^\s*(Chapter\s+\d+(?:[\s:：\-—.#].*)?)$/i,
  /^\s*(Prologue|Epilogue)(?:[\s:：\-—.#].*)?$/i,
];

function isChapterHeading(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 160) return false;
  if (/^[“”"'「『《]/.test(trimmed)) return false;
  return CHAPTER_PATTERNS.some((re) => re.test(trimmed));
}

function splitParagraphs(text) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^[\s　]+|[\s　]+$/g, ''))
    .filter((line) => line.length > 0);
}
function parseNovelTxt(rawText, fallbackTitle = '未命名小说', options = {}) {
  const splitMode = options.splitMode || 'auto';
  const splitChars = Math.max(500, Number(options.splitChars || 3000));
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  if (splitMode === 'single') {
    const allParas = splitParagraphs(normalized);
    if (!allParas.length) return { title: fallbackTitle, chapters: [] };
    return {
      title: fallbackTitle,
      chapters: [{ index: 0, title: fallbackTitle || '全文', paragraphs: allParas, charCount: allParas.reduce((s, p) => s + p.length, 0) }],
    };
  }

  if (splitMode === 'byChars') {
    const allParas = splitParagraphs(normalized);
    const chapters = [];
    let buf = [];
    let chars = 0;
    for (const p of allParas) {
      buf.push(p);
      chars += p.length;
      if (chars >= splitChars) {
        chapters.push({ index: chapters.length, title: '第 ' + (chapters.length + 1) + ' 章', paragraphs: buf, charCount: chars });
        buf = [];
        chars = 0;
      }
    }
    if (buf.length > 0) {
      chapters.push({ index: chapters.length, title: '第 ' + (chapters.length + 1) + ' 章', paragraphs: buf, charCount: chars });
    }
    return { title: fallbackTitle, chapters };
  }

  const lines = normalized.split('\n');
  const chapters = [];
  let currentTitle = null;
  let currentLines = [];
  const flush = () => {
    const paras = splitParagraphs(currentLines.join('\n'));
    if (paras.length === 0) return;
    const title = currentTitle || (chapters.length === 0 ? (fallbackTitle || '全文') : ('第 ' + (chapters.length + 1) + ' 节'));
    const charCount = paras.reduce((sum, p) => sum + p.length, 0);
    chapters.push({ index: chapters.length, title, paragraphs: paras, charCount });
  };
  for (const line of lines) {
    if (isChapterHeading(line)) {
      flush();
      currentTitle = line.trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  flush();
  return { title: fallbackTitle, chapters };
}
function splitParagraphsIntoFloors(paragraphs, maxFloorChars = 0) {
  if (!maxFloorChars || maxFloorChars < 1000) {
    return [{ startPara: 0, endPara: paragraphs.length - 1, paragraphs }];
  }
  const total = paragraphs.reduce((s, p) => s + p.length, 0);
  if (total <= maxFloorChars) {
    return [{ startPara: 0, endPara: paragraphs.length - 1, paragraphs }];
  }
  const floors = [];
  let start = 0;
  let acc = 0;
  for (let i = 0; i < paragraphs.length; i++) {
    acc += paragraphs[i].length;
    if (acc >= maxFloorChars && i < paragraphs.length - 1) {
      floors.push({ startPara: start, endPara: i, paragraphs: paragraphs.slice(start, i + 1) });
      start = i + 1;
      acc = 0;
    }
  }
  if (start < paragraphs.length) {
    floors.push({ startPara: start, endPara: paragraphs.length - 1, paragraphs: paragraphs.slice(start) });
  }
  return floors;
}


