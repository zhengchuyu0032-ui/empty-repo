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

async function createBook({ title, chapters }) {
  const id = 'book_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  const now = new Date().toISOString();
  const meta = {
    id,
    title: title || '未命名小说',
    chapterCount: chapters.length,
    totalChars: chapters.reduce((s, c) => s + c.charCount, 0),
    currentChapter: 0,
    characters: [],
    outfits: [],
    chapters: chapters.map((c) => ({ index: c.index, title: c.title, charCount: c.charCount, illustrationCount: 0 })),
    createdAt: now,
    updatedAt: now,
  };
  const contentList = chapters.map((c) => ({ index: c.index, title: c.title, paragraphs: c.paragraphs, charCount: c.charCount }));
  await _uploadJsonFile('nr_' + id + '_content.json', contentList);
  await _uploadJsonFile('nr_' + id + '_art.json', {});
  _contentCache.set(id, contentList);
  _artCache.set(id, {});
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

// 图片直接上传保存到酒馆硬盘 user/images/novel_reader_<bookId>/<filename>.png
async function saveImageBlob(bookId, blob) {
  const b64 = await _blobToBase64(blob);
  const filename = 'img_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  const res = await _stFetch('/api/images/upload', {
    method: 'POST',
    headers: _stHeaders(),
    body: JSON.stringify({
      image: b64,
      format: 'png',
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


