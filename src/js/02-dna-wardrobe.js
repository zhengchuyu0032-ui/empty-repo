/* ============================================================================
 * [MODULE 02] 角色 DNA 档案库联动引擎 & 多章服装衣柜系统 (v2.10+ 核心模块)
 * ----------------------------------------------------------------------------
 * 【模块职责】
 * - 实时同步酒馆 st-chatu8-dna 扩展预设（同时兼容 V3 经典模式与 V4 17 槽位分部位模式）及同人库 (ranobe)。
 * - 从单章或连续多章小说正文增量提取本书独立角色 DNA 档案 (nr_<id>_dna.json)。
 * - 「多章服装衣柜」：支持 <outfit_wardrobe> 多套衣服解析、单章换装新旧套装双向自动入柜、
 *   以及在分镜生图前按【章节归属 + 正向关键词命中 - 脱衣负向语境】精准切换或并列下发多套服装。
 *
 * 【AI 维护铁律】
 * - V3/V4 双模对齐：涉及服装槽位的归档、清理、编辑、字段锁，必须统一引用 DNA_ALL_OUTFIT_FIELDS（7个槽位），
 *   绝不可只写 V4 的「上半身服装/下半身服装」而漏掉 V3 的「服装DNA/服装串」！
 * - 覆盖必清残槽：applyOutfitOverlay 覆盖某套服装时，必须先删除 baseRec 中所有未被该套装提供的服装字段，
 *   防止出现“中文写校服、英文留晚礼服”的新旧衣服串台缝合！
 * - 章节索引基准：内部存储的 chapters / _lastDnaChapters 统一为 0-based 整数索引；UI 展示与 LLM Prompt
 *   交互统一为 1-based 章节号，转换统一走 parseChapterSpecToZeroBased。
 * ============================================================================ */
function getDnaHostWin() {
  let w = window;
  try { while (w.parent && w.parent !== w) w = w.parent; } catch {}
  return w;
}

function getDnaRaw() {
  const w = getDnaHostWin();
  const ctx = w.SillyTavern?.getContext?.();
  const d = ctx?.extensionSettings?.['st-chatu8-dna'] || ctx?.extension_settings?.['st-chatu8-dna'];
  return (d && typeof d === 'object') ? d : null;
}

function openNativeDnaPanel() {
  try {
    window.parent.postMessage({ type: 'TH_NR_OPEN_DNA' }, '*');
  } catch (e) {
    showToast('无法打开 DNA 档案库：' + (e?.message || e), 3500);
  }
}

function dnaExtractBucketEntries(bag) {
  if (!bag || typeof bag !== 'object') return {};
  if (bag.entries && typeof bag.entries === 'object') return bag.entries;
  return bag;
}

function getDnaSummary() {
  const d = getDnaRaw();
  const w = getDnaHostWin();
  const hasLauncher = typeof w.__ST_CHATU8_DNA_OPEN__ === 'function';
  if (!d) return { installed: hasLauncher, scopes: [], totalChars: 0, ranobeCustomCount: 0, hasLauncher };
  const recs = d.records || {};
  const scopes = [];
  let totalChars = 0;
  for (const [k, bag] of Object.entries(recs)) {
    const ent = dnaExtractBucketEntries(bag);
    const cnt = Object.keys(ent).length;
    totalChars += cnt;
    const label = (bag && bag.card) || ((k === '__shared__' || k === '__global__') ? '全局共用库' : k);
    scopes.push({ key: k, label, count: cnt });
  }
  scopes.sort((a, b) => ((a.key === '__shared__' || a.key === '__global__') ? -1 : (b.key === '__shared__' || b.key === '__global__') ? 1 : b.count - a.count));
  const r = d.ranobe || {};
  const ranobeCustomCount = Object.keys(r.added || {}).length + Object.keys(r.edits || {}).length;
  return { installed: true, scopes, totalChars, ranobeCustomCount, hasLauncher };
}

function getEffectiveDnaPrefs(book) {
  const cfg = state.readerConfig || {};
  const bp = (book && book.dnaPrefs && typeof book.dnaPrefs === 'object') ? book.dnaPrefs : {};
  return {
    dnaEnabled: bp.dnaEnabled !== undefined ? Boolean(bp.dnaEnabled) : (cfg.dnaEnabled !== false),
    dnaPreset: bp.dnaPreset !== undefined ? String(bp.dnaPreset || 'follow') : String(cfg.dnaPreset || 'follow'),
    dnaScope: bp.dnaScope !== undefined ? bp.dnaScope : (cfg.dnaScope || 'all'),
    dnaUseRanobe: bp.dnaUseRanobe !== undefined ? Boolean(bp.dnaUseRanobe) : Boolean(cfg.dnaUseRanobe),
    dnaAutoExtract: bp.dnaAutoExtract !== undefined ? Boolean(bp.dnaAutoExtract) : (cfg.dnaAutoExtract !== false),
    dnaExtractEvery: Math.max(1, Math.min(20, Math.floor(Number(bp.dnaExtractEvery !== undefined ? bp.dnaExtractEvery : (cfg.dnaExtractEvery || 1)) || 1))),
    dnaOutfitWardrobe: bp.dnaOutfitWardrobe !== undefined ? Boolean(bp.dnaOutfitWardrobe) : (cfg.dnaOutfitWardrobe !== false),
  };
}

function getDnaPresetInfo(dnaS = null, book = null) {
  const d = dnaS || getDnaRaw();
  const prefs = getEffectiveDnaPrefs(book || state.currentBook);
  const presetsObj = (d && d.presets && typeof d.presets === 'object') ? d.presets : {};
  const allPresets = Object.keys(presetsObj).map((name) => ({
    name,
    entryCount: Array.isArray(presetsObj[name]?.entries) ? presetsObj[name].entries.length : 0,
  }));
  const cardKey = dnaCurrentCardKey(d);
  const byCardPreset = (cardKey && d?.presetNameByCard && Object.prototype.hasOwnProperty.call(d.presetNameByCard, cardKey))
    ? d.presetNameByCard[cardKey]
    : '';
  const resolvedPluginName = (byCardPreset && presetsObj[byCardPreset]) ? byCardPreset : d?.presetName;
  const pluginActiveName = (d?.presetEnabled !== false && resolvedPluginName && presetsObj[resolvedPluginName])
    ? resolvedPluginName
    : '';
  const selected = (prefs.dnaPreset && prefs.dnaPreset !== '__builtin__') ? prefs.dnaPreset : 'follow';
  let activeName = '未检测到插件预设';
  let entries = null;
  if (selected !== 'follow' && presetsObj[selected] && Array.isArray(presetsObj[selected].entries) && presetsObj[selected].entries.length > 0) {
    activeName = selected;
    entries = presetsObj[selected].entries;
  } else if (pluginActiveName && Array.isArray(presetsObj[pluginActiveName]?.entries) && presetsObj[pluginActiveName].entries.length > 0) {
    activeName = pluginActiveName;
    entries = presetsObj[pluginActiveName].entries;
  } else if (allPresets.length > 0 && Array.isArray(presetsObj[allPresets[0].name]?.entries)) {
    activeName = allPresets[0].name;
    entries = presetsObj[allPresets[0].name].entries;
  }
  return { selected, pluginActiveName: pluginActiveName || (allPresets[0]?.name || '未检测到插件预设'), activeName, entries, allPresets };
}

const DNA_DEFAULT_FIELDS_V3 = ['姓名', '别称', '同人标签', '物种', '性别/年龄', '外貌特征', '当前衣着/装扮', '核心DNA', '服装DNA', '本名', '外貌串', '服装串'];
const DNA_DEFAULT_FIELDS_V4 = ['姓名', '别称', '同人标签', '物种', '性别/年龄', '外貌特征', '当前衣着/装扮', '头部DNA', '上半身DNA', '下半身DNA', '上半身服装', '下半身服装', '本名', '上半身外貌串', '下半身外貌串', '上半身服装串', '下半身服装串'];
const DNA_DEFAULT_FIELDS = DNA_DEFAULT_FIELDS_V3;
const DNA_SEND_DEFAULT_OFF_V4 = new Set(['外貌特征', '当前衣着/装扮', '上半身外貌串', '下半身外貌串', '上半身服装串', '下半身服装串']);

// 衣柜系统与字段锁统一槽位常量（同时覆盖 V3 与 V4 分部位模式）
const DNA_OUTFIT_FIELDS_V3 = ['当前衣着/装扮', '服装DNA', '服装串'];
const DNA_OUTFIT_FIELDS_V4 = ['当前衣着/装扮', '上半身服装', '下半身服装', '上半身服装串', '下半身服装串'];
const DNA_ALL_OUTFIT_FIELDS = ['当前衣着/装扮', '上半身服装', '下半身服装', '服装DNA', '上半身服装串', '下半身服装串', '服装串'];
const DNA_ALL_APPEARANCE_LOCK_FIELDS = [
  '物种', '性别/年龄', '同人标签', '本名',
  '外貌特征', '核心DNA', '外貌串',
  '头部DNA', '上半身DNA', '下半身DNA', '上半身外貌串', '下半身外貌串',
];
const DNA_GENERIC_OUTFIT_STOPWORDS = new Set([
  '白色', '黑色', '红色', '蓝色', '粉色', '紫色', '黄色', '绿色', '灰色', '棕色', '金色', '银色', '深色', '浅色',
  '身穿', '穿着', '身着', '衣服', '服饰', '装扮', '衣着', '上衣', '下装', '日常', '普通', '整洁', '干净', '简单',
]);

function dnaParseMajorVer(ver) {
  const m = String(ver || '').match(/v?(\d+)/i);
  return m ? parseInt(m[1], 10) : 0;
}

function dnaIsV4SplitMode(dnaS = null, book = null) {
  const d = dnaS || getDnaRaw();
  if (!d || typeof d !== 'object') return false;
  if (dnaParseMajorVer(d.tplSeedVer) >= 4 || dnaParseMajorVer(d.seedPresetVer) >= 4) return true;
  const pInfo = getDnaPresetInfo(d, book || state.currentBook);
  if (/分部位/.test(String(pInfo?.activeName || ''))) return true;
  if (Array.isArray(pInfo?.entries) && pInfo.entries.some((e) => e && e.enabled !== false && /头部DNA/.test(String(e.content || '')))) return true;
  return false;
}

function dnaFormInfo(name) {
  const raw = String(name == null ? '' : name).trim();
  let tag = '';
  let body = raw;
  const m = raw.match(/\[(当前|非当前|永久封印)\]\s*$/);
  if (m) {
    tag = m[1];
    body = raw.slice(0, raw.length - m[0].length).trim();
  }
  const parts = body.split('·');
  let base = (parts[0] || '').trim() || raw;
  let form = parts.slice(1).join('·').trim();
  if (!form) {
    const bm = body.match(/^(.+?)\s*[（(【\[]\s*(.+?)\s*[）)】\]]$/);
    if (bm) {
      const inner = String(bm[2] || '').trim();
      if (inner && /^(当前|非当前|永久封印)$/.test(inner)) {
        tag = inner;
        body = String(bm[1] || '').trim() || body;
        base = body || base;
      } else if (inner) {
        base = String(bm[1] || '').trim() || base;
        form = inner.replace(/形态$/, '').trim();
      }
    }
  }
  return { raw, base, form, tag, isCurrent: tag === '当前', isSealed: tag === '永久封印' };
}

function dnaAliasSplit(val, allowSingle = false) {
  const minLen = allowSingle ? 1 : 2;
  return String(val || '').split(/[、,，/;；\r\n]+/).map((s) => s.trim()).filter((s) => s.length >= minLen);
}

function dnaCurrentCardKey(dnaS) {
  try {
    const w = getDnaHostWin();
    const ctx = w.SillyTavern?.getContext?.() || {};
    const mode = ['global', 'card', 'chat'].includes(dnaS?.followMode)
      ? dnaS.followMode
      : (dnaS?.followChar === false ? 'global' : 'chat');
    if (mode === 'global') return '__shared__';
    let base = '__no_card__';
    if (ctx.groupId) {
      const g = (ctx.groups || []).find((x) => x.id === ctx.groupId);
      base = 'group:' + (g?.name || ctx.groupId);
    } else {
      const ch = (ctx.characters || [])[ctx.characterId];
      if (ch?.avatar) base = ch.avatar;
      else if (ch?.name) base = 'char:' + ch.name;
    }
    if (mode !== 'chat') return base;
    let chat = ctx.chatId || ctx.getCurrentChatId?.() || ctx.chat_metadata?.chat_id || '';
    if (!chat && ctx.groupId) chat = (ctx.groups || []).find((x) => x.id === ctx.groupId)?.chat_id || '';
    if (!chat) chat = (ctx.characters || [])[ctx.characterId]?.chat || '';
    return chat ? (base + '::' + String(chat)) : base;
  } catch { return ''; }
}

function dnaGetFields(dnaS) {
  const tplMap = dnaS?.dnaTemplates || {};
  const byCard = dnaS?.dnaTemplatesByCard || {};
  const cardKey = dnaCurrentCardKey(dnaS);
  const tplName = (cardKey && Object.prototype.hasOwnProperty.call(byCard, cardKey))
    ? byCard[cardKey]
    : dnaS?.dnaTemplate;
  const custom = tplName && tplMap[tplName];
  if (Array.isArray(custom) && custom.length) return custom.filter(Boolean);
  if (custom && Array.isArray(custom.fields) && custom.fields.length) return custom.fields.filter(Boolean);
  return dnaIsV4SplitMode(dnaS) ? DNA_DEFAULT_FIELDS_V4 : DNA_DEFAULT_FIELDS_V3;
}

const DNA_ALIAS_BAN_DEFAULT = [
  '爸爸','父亲','爸','老爸','妈妈','母亲','妈','老妈',
  '哥哥','哥','弟弟','弟','姐姐','姐','妹妹','妹',
  '老公','老婆','丈夫','妻子','儿子','女儿',
  '爷爷','奶奶','外公','外婆','叔叔','阿姨','舅舅','姑姑',
  '老师','教师','教授','学生','同学','校长','主任','班长',
  '老板','老板娘','店长','店员','经理','主管','秘书','助理','总裁','社长','会长','队长',
  '医生','护士','警察','警官','侦探','律师','士兵','保安','服务员','司机','厨师',
  '主人','仆人','管家','女仆','佣人','侍从','护卫','保镖',
  '前辈','后辈','学长','学姐','师父','师傅','徒弟',
  '先生','小姐','女士','大人','殿下','陛下','阁下','少爷','公主','王子',
  '客人','路人','陌生人','邻居','男子','女子','男人','女人','少年','少女','孩子','小孩','老人'
];

function getPluginAliasBanList(dnaS = null) {
  const d = dnaS || getDnaRaw();
  if (d && Array.isArray(d.aliasBan)) {
    return [...new Set(d.aliasBan.map((w) => String(w || '').trim()).filter(Boolean))];
  }
  return DNA_ALIAS_BAN_DEFAULT.slice();
}

function getBookExtraAliasBanList(book) {
  const bp = book?.dnaPrefs || {};
  if (Array.isArray(bp.aliasBanExtra)) {
    return [...new Set(bp.aliasBanExtra.map((w) => String(w || '').trim()).filter(Boolean))];
  }
  return [];
}

function getBookDnaAliasBanSet(book) {
  const baseList = getPluginAliasBanList(getDnaRaw());
  const extraList = getBookExtraAliasBanList(book);
  return new Set([...baseList, ...extraList]);
}

function dnaFilterAliases(list, book) {
  const ban = getBookDnaAliasBanSet(book);
  return [...new Set((list || []).map((w) => String(w || '').trim()).filter((w) => w && !ban.has(w)))];
}

function getBookFieldLocks(book) {
  const bp = book?.dnaPrefs || {};
  return (bp.fieldLocks && typeof bp.fieldLocks === 'object') ? bp.fieldLocks : {};
}

function getBookSendFields(book, dnaS) {
  const bp = book?.dnaPrefs || {};
  if (bp.sendFields && typeof bp.sendFields === 'object') return bp.sendFields;
  return dnaS?.sendFields || {};
}

function dnaIsSendFieldEnabled(fieldName, sendFields, dnaS) {
  if (sendFields && Object.prototype.hasOwnProperty.call(sendFields, fieldName)) {
    return sendFields[fieldName] !== false;
  }
  if (fieldName === '姓名') return true;
  if (dnaIsV4SplitMode(dnaS) && DNA_SEND_DEFAULT_OFF_V4.has(fieldName)) return false;
  return true;
}

function dnaBuildContent(profile, dnaS, book = null, opts = null) {
  if (!profile || typeof profile !== 'object') return '';
  const forExtract = Boolean(opts && opts.forExtract);
  const sendFields = getBookSendFields(book || state.currentBook, dnaS);
  const fields = dnaGetFields(dnaS);
  const out = [];
  const used = new Set();
  for (const k of fields) {
    used.add(k);
    if (!forExtract && !dnaIsSendFieldEnabled(k, sendFields, dnaS)) continue;
    const v = String(profile[k] == null ? '' : profile[k]).trim();
    if (!v) continue;
    out.push(k + '：' + v);
  }
  // 兜底保留未在模板中列出但非空的可读字段
  for (const [k, rawV] of Object.entries(profile)) {
    if (used.has(k) || k.startsWith('_')) continue;
    if (!forExtract && !dnaIsSendFieldEnabled(k, sendFields, dnaS)) continue;
    if (typeof rawV !== 'string' && typeof rawV !== 'number') continue;
    const v = String(rawV).trim();
    if (v) out.push(k + '：' + v);
  }
  return out.join('\n');
}

function dnaCollectEntries(dnaS, scope, bookDnaEntries = null) {
  const merged = {};
  const recs = dnaS?.records || {};
  const putBucket = (key, onlyGlobal = false) => {
    const ent = dnaExtractBucketEntries(recs[key]);
    for (const [name, rec] of Object.entries(ent)) {
      if (!rec || typeof rec !== 'object') continue;
      if (onlyGlobal && !rec._global) continue;
      merged[name] = rec;
    }
  };
  if (scope !== 'book_only') {
    if (scope && scope !== 'all') {
      putBucket(scope);
    } else {
      // 遵循 DNA 档案库 followMode（全局 / 角色卡 / 当前存档）分库隔离，避免串入其他存档私人角色
      const mode = ['global', 'card', 'chat'].includes(dnaS?.followMode)
        ? dnaS.followMode
        : (dnaS?.followChar === false ? 'global' : 'chat');
      const currentKey = dnaCurrentCardKey(dnaS);
      if (mode === 'global') {
        putBucket('__shared__');
        putBucket('__global__');
      } else {
        if (currentKey) putBucket(currentKey);
        putBucket('__shared__', true);
        if (currentKey !== '__global__') putBucket('__global__', true);
      }
    }
  }
  // 本书独立 DNA 档案优先级最高，覆盖外部同名角色
  if (bookDnaEntries && typeof bookDnaEntries === 'object') {
    for (const [name, rec] of Object.entries(bookDnaEntries)) {
      if (rec && typeof rec === 'object') merged[name] = rec;
    }
  }
  return merged;
}

/* 解析 AI 返回的角色 DNA JSON 数组 */
function dnaJsonTryAny(s) {
  try {
    const o = JSON.parse(s);
    return (o && typeof o === 'object') ? o : null;
  } catch {
    return null;
  }
}

function dnaLooksLikeProfile(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
  const norm = (k) => String(k).replace(/[\s_\-\/·、]/g, '').toLowerCase();
  const keys = Object.keys(o).map(norm);
  const hitSet = new Set([
    '姓名', 'name', '名字', '角色名', '角色',
    '别称', '别名', 'alias', 'aliases',
    '核心dna', 'coredna', '头部dna', '上半身dna', '下半身dna',
    '外貌特征', 'appearance', '性别年龄', 'genderage',
    '服装dna', 'clothingdna', '上半身服装', '下半身服装',
    '外貌串', '服装串', '上半身外貌串', '下半身外貌串', '上半身服装串', '下半身服装串'
  ]);
  return keys.some((k) => hitSet.has(k));
}

function dnaJsonRepair(s) {
  let t = String(s || '').trim();
  if (/&quot;|&#34;/i.test(t) && !/"\s*:/.test(t)) {
    t = t
      .replace(/&quot;|&#34;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&amp;/gi, '&');
  }
  t = t
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/,\s*([}\]])/g, '$1')
    .trim();
  let depthArr = 0, depthObj = 0, inStr = false, esc = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '[') depthArr++;
    else if (c === ']') depthArr--;
    else if (c === '{') depthObj++;
    else if (c === '}') depthObj--;
  }
  if (inStr) t += '"';
  t = t.replace(/,\s*$/, '');
  while (depthObj-- > 0) t += '}';
  while (depthArr-- > 0) t += ']';
  return t;
}

function dnaExtractBalanced(str, openCh, closeCh, fromPos = 0) {
  const start = str.indexOf(openCh, fromPos);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < str.length; i++) {
    const c = str[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === openCh) depth++;
    else if (c === closeCh) {
      depth--;
      if (depth === 0) return { start, end: i + 1, text: str.slice(start, i + 1) };
    }
  }
  return { start, end: str.length, text: str.slice(start), unclosed: true };
}

function dnaAsProfileArray(x) {
  if (!Array.isArray(x)) return null;
  const objs = x.filter((v) => v && typeof v === 'object' && !Array.isArray(v) && dnaLooksLikeProfile(v));
  return objs.length ? objs : null;
}

function dnaParseObjects(t) {
  const out = [];
  let pos = 0;
  while (pos < t.length) {
    const seg = dnaExtractBalanced(t, '{', '}', pos);
    if (!seg) break;
    const o = dnaJsonTryAny(seg.text) || dnaJsonTryAny(dnaJsonRepair(seg.text));
    if (o && !Array.isArray(o) && dnaLooksLikeProfile(o)) {
      out.push(o);
      pos = seg.end;
    } else {
      pos = seg.start + 1;
    }
  }
  return out.length ? out : null;
}

function dnaExtractProfileListFromText(t) {
  const s = String(t || '').trim();
  if (!s) return null;

  // 1. 先检查所有代码块（不只是第一个）
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fm;
  while ((fm = fenceRe.exec(s)) !== null) {
    const inner = fm[1].trim();
    if (!inner || inner === s) continue;
    const got = dnaExtractProfileListFromText(inner);
    if (got && got.length) return got;
  }

  // 2. 尝试整段解析
  const whole = dnaJsonTryAny(s) || dnaJsonTryAny(dnaJsonRepair(s));
  if (whole) {
    if (Array.isArray(whole)) {
      const arr = dnaAsProfileArray(whole);
      if (arr) return arr;
    } else {
      for (const k of Object.keys(whole)) {
        const arr = dnaAsProfileArray(whole[k]);
        if (arr) return arr;
      }
      if (dnaLooksLikeProfile(whole)) return [whole];
    }
  }

  // 3. 逐个扫描平衡的 [...] 数组块（避开思考块里的 [当前] 等方括号）
  let pos = 0;
  while (pos < s.length) {
    const seg = dnaExtractBalanced(s, '[', ']', pos);
    if (!seg) break;
    const got = dnaJsonTryAny(seg.text) || dnaJsonTryAny(dnaJsonRepair(seg.text));
    if (Array.isArray(got)) {
      const arr = dnaAsProfileArray(got);
      if (arr) return arr;
    }
    pos = seg.unclosed ? seg.start + 1 : seg.end;
  }

  // 4. 逐个扫描平衡的 {...} 对象块兜底
  return dnaParseObjects(s);
}

function dnaNormalizeProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const norm = (k) => String(k).replace(/[\s_\-\/·、]/g, '').toLowerCase();
  const flat = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && v !== null && !String(k).startsWith('_')) {
      flat[norm(k)] = Array.isArray(v) ? v.join('、') : String(v).trim();
    }
  }
  const pick = (...keys) => {
    for (const k of keys) {
      const v = flat[norm(k)];
      if (v) return v;
    }
    return '';
  };
  const name = pick('姓名', 'name', '名字', '角色名', '角色');
  if (!name) return null;
  const ALIAS = {
    '别称': ['别称', '别名', '小名', '外号', '绰号', '花名', '昵称', 'alias', 'aliases', 'nickname', 'nicknames'],
    '同人标签': ['同人标签', 'fandom', 'fandom_tag'],
    '物种': ['物种', '种族', 'species', 'race'],
    '性别/年龄': ['性别/年龄', '性别年龄', '性别', '年龄', 'gender_age', 'gender', 'age'],
    '外貌特征': ['外貌特征', '外貌', '外观', '外貌描述', 'appearance', 'looks'],
    '当前衣着/装扮': ['当前衣着/装扮', '当前衣着', '当前装扮', '衣着', '装扮', '服装', 'current_outfit', 'outfit'],
    '核心DNA': ['核心DNA', '核心dna', 'core_dna', 'DNA', '核心基因'],
    '服装DNA': ['服装DNA', '服装dna', 'clothing_dna', '服饰DNA', '衣物DNA'],
    '本名': ['本名', '原名', '原始姓名', 'original_name', 'realname'],
    '外貌串': ['外貌串', '外貌提示词', '外貌prompt', 'appearance_prompt', 'appearanceprompt'],
    '服装串': ['服装串', '服装提示词', '服装prompt', 'outfit_prompt', 'outfitprompt'],
    '头部DNA': ['头部DNA', '头部dna', 'head_dna', 'headdna'],
    '上半身DNA': ['上半身DNA', '上半身dna', 'upper_dna', 'upperdna', 'upper_body_dna'],
    '下半身DNA': ['下半身DNA', '下半身dna', 'lower_dna', 'lowerdna', 'lower_body_dna'],
    '上半身服装': ['上半身服装', '上衣服装', 'upper_outfit', 'upperoutfit', 'upper_clothing'],
    '下半身服装': ['下半身服装', '下装服装', 'lower_outfit', 'loweroutfit', 'lower_clothing'],
    '上半身外貌串': ['上半身外貌串', 'upper_appearance_prompt', 'upperappearanceprompt'],
    '下半身外貌串': ['下半身外貌串', 'lower_appearance_prompt', 'lowerappearanceprompt'],
    '上半身服装串': ['上半身服装串', 'upper_outfit_prompt', 'upperoutfitprompt'],
    '下半身服装串': ['下半身服装串', 'lower_outfit_prompt', 'loweroutfitprompt'],
  };
  const out = { ...raw, '姓名': name };
  for (const [canon, keys] of Object.entries(ALIAS)) {
    const v = pick(...keys);
    if (v && !out[canon]) out[canon] = v;
  }
  return out;
}

let _lastDnaParseTruncated = false;

function parseDnaFramedBlocks(rawText, payloadTag = 'dna_archives') {
  _lastDnaParseTruncated = false;
  const text = String(rawText || '');
  const tagName = payloadTag || 'dna_archives';
  const openTag = '<' + tagName + '>';
  const closeTag = '</' + tagName + '>';
  let payloadFrom = 0;
  const planIdx = text.indexOf('<director_thinking>');
  let start = text.indexOf(openTag);
  if (planIdx >= 0 && (start < 0 || planIdx < start)) {
    const planEnd = text.indexOf('</director_thinking>', planIdx);
    if (planEnd < 0) { _lastDnaParseTruncated = true; return null; }
    payloadFrom = planEnd + '</director_thinking>'.length;
    start = text.indexOf(openTag, payloadFrom);
  }
  if (start < 0) {
    if (text.includes('<dna>')) {
      const closeDnaCnt = (text.match(/<\/dna>/gi) || []).length;
      const openDnaCnt = (text.match(/<dna\b[^>]*>/gi) || []).length;
      if (openDnaCnt > closeDnaCnt) { _lastDnaParseTruncated = true; return null; }
    } else {
      return null;
    }
  }
  let body = text;
  if (start >= 0) {
    const end = text.indexOf(closeTag, start + openTag.length);
    if (end < 0) {
      _lastDnaParseTruncated = true;
      return null;
    }
    body = text.slice(start + openTag.length, end);
  }
  if (!/<dna\b[^>]*>/i.test(body)) return null;
  const openCnt = (body.match(/<dna\b[^>]*>/gi) || []).length;
  const closeCnt = (body.match(/<\/dna>/gi) || []).length;
  if (openCnt !== closeCnt) {
    _lastDnaParseTruncated = true;
    return null;
  }
  const items = [];
  const reDna = /<dna\b[^>]*>([\s\S]*?)<\/dna>/gi;
  let m;
  while ((m = reDna.exec(body)) !== null) {
    const inner = String(m[1] || '').trim();
    if (!inner) continue;
    const obj = dnaJsonTryAny(inner) || dnaJsonTryAny(dnaJsonRepair(inner));
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      items.push(obj);
    } else {
      const extracted = dnaExtractProfileListFromText(inner);
      if (extracted && extracted.length) items.push(...extracted);
    }
  }
  return items;
}

function parseDnaJsonResponse(rawText, payloadTag = 'dna_archives', isFramed = false) {
  _lastDnaParseTruncated = false;
  const raw = String(rawText || '').replace(/\\u003c/gi, '<').replace(/\\u003e/gi, '>').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').trim();
  if (!raw) return [];

  // 0. 兼容 st-chatu8-dna v3.7.6+ 逐档 <dna_archives><dna>{...}</dna></dna_archives> 与截断整次拒收
  const framedList = parseDnaFramedBlocks(raw, payloadTag);
  if (_lastDnaParseTruncated) return [];
  if (Array.isArray(framedList) && framedList.length) {
    const normFramed = framedList.map(dnaNormalizeProfile).filter(Boolean);
    if (normFramed.length) return normFramed;
  }
  if (isFramed && raw.includes('<' + (payloadTag || 'dna_archives') + '>') && !raw.includes('</' + (payloadTag || 'dna_archives') + '>')) {
    _lastDnaParseTruncated = true;
    return [];
  }

  const candidates = [];
  const tags = [...new Set([payloadTag, 'dna_archives', 'payload_tag', 'DNA记录', 'task', 'archives'].filter(Boolean))];

  // 1. 优先提取 <dna_archives>...</dna_archives> 等标签内正文
  for (const tag of tags) {
    const escTag = tag.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
    const reClosed = new RegExp('<' + escTag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\s*\\/?\\s*' + escTag + '\\s*>', 'gi');
    let m;
    while ((m = reClosed.exec(raw)) !== null) {
      if (m[1] && m[1].trim()) candidates.push(m[1].trim());
    }
    const reOpen = new RegExp('<' + escTag + '(?:\\s[^>]*)?>([\\s\\S]+)$', 'i');
    const mo = raw.match(reOpen);
    if (mo && mo[1] && mo[1].trim()) {
      if (!isFramed) candidates.push(mo[1].trim());
    }
  }

  // 2. 去掉思考块与防截断免责声明块后的正文
  const stripped = raw
    .replace(/<(?:think|thinking|Tag_think|anima_tag_think|director_think|director_thinking|thought)[^>]*>[\s\S]*?<\/(?:think|thinking|Tag_think|anima_tag_think|director_think|director_thinking|thought)>/gi, '')
    .replace(/<disclaimer[^>]*>[\s\S]*?<\/disclaimer>/gi, '')
    .trim();
  if (stripped) candidates.push(stripped);
  candidates.push(raw);

  for (const cand of candidates) {
    const list = dnaExtractProfileListFromText(cand);
    if (list && list.length) {
      const normalized = list.map(dnaNormalizeProfile).filter(Boolean);
      if (normalized.length) return normalized;
    }
  }
  return [];
}

function parseChineseOrArabicInt(str) {
  const s = String(str ?? '').trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const map = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  const unit = { '十': 10, '百': 100, '千': 1000, '万': 10000 };
  let total = 0;
  let section = 0;
  let cur = 0;
  let matched = false;
  for (const ch of s) {
    if (Object.prototype.hasOwnProperty.call(map, ch)) {
      cur = map[ch];
      matched = true;
    } else if (Object.prototype.hasOwnProperty.call(unit, ch)) {
      matched = true;
      const u = unit[ch];
      if (u === 10000) {
        section = (section + cur) * u;
        total += section;
        section = 0;
      } else {
        section += (cur || 1) * u;
      }
      cur = 0;
    } else {
      return NaN;
    }
  }
  return matched ? (total + section + cur) : NaN;
}

/* 通用章节规格解析器：支持 [1, 2, "3-5"] 或 "1, 2-4, 第5~7章, 第三章"，输出 0-based 排重升序数组 */
function parseChapterSpecToZeroBased(rawCh, coveredIndices = null, batchChapters = null) {
  const parsedSet = new Set();
  const parseToken = (tok) => {
    const clean = String(tok ?? '').replace(/第|章|节|回/g, '').trim();
    if (!clean) return;
    const rangeRe = /(\d+)\s*[-~～–—到至]\s*(\d+)/g;
    let rm;
    let hadRange = false;
    while ((rm = rangeRe.exec(clean)) !== null) {
      hadRange = true;
      const a = Math.max(1, parseInt(rm[1], 10));
      const b = Math.max(1, parseInt(rm[2], 10));
      const lo = Math.min(a, b);
      const hi = Math.min(lo + 500, Math.max(a, b));
      for (let k = lo; k <= hi; k++) parsedSet.add(k - 1);
    }
    if (!hadRange) {
      const nums = clean.match(/\d+/g);
      if (nums && nums.length) {
        for (const ns of nums) {
          const n = parseInt(ns, 10);
          if (Number.isFinite(n) && n >= 1) parsedSet.add(n - 1);
        }
      } else {
        const cn = parseChineseOrArabicInt(clean);
        if (Number.isFinite(cn) && cn >= 1) parsedSet.add(cn - 1);
      }
    }
  };

  if (Array.isArray(rawCh)) {
    for (const item of rawCh) parseToken(item);
  } else if (typeof rawCh === 'number' && Number.isFinite(rawCh) && rawCh >= 1) {
    parsedSet.add(Math.floor(rawCh) - 1);
  } else if (typeof rawCh === 'string' && rawCh.trim()) {
    for (const part of rawCh.split(/[、,，;；/|\s]+/)) parseToken(part);
  }

  let chs = [...parsedSet].filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (!Array.isArray(coveredIndices) || !coveredIndices.length) {
    return chs;
  }

  // LLM 提取批次校准：防止提取第 6-10 章时 LLM 输出批次相对序号 [1,2] 或小说卷内章号导致污染前序章节
  const covSet = new Set(coveredIndices.map(Number));
  if (!chs.length) return coveredIndices.slice();
  if (chs.every((c) => covSet.has(c))) return chs;

  // 情形 1：LLM 输出了本批次内的相对序号（1..batchLen -> 0..batchLen-1）
  if (coveredIndices[0] > 0 && chs.every((c) => c >= 0 && c < coveredIndices.length)) {
    return [...new Set(chs.map((c) => coveredIndices[c]))].sort((a, b) => a - b);
  }

  // 情形 2：小说标题本身带“第X章/第三章”（如第二卷 第三章，实际全书第 125 章）
  if (Array.isArray(batchChapters) && batchChapters.length) {
    const titleMatched = new Set();
    for (const c0 of chs) {
      if (covSet.has(c0)) { titleMatched.add(c0); continue; }
      const targetNum = c0 + 1;
      const hitCh = batchChapters.find((bc) => {
        const titleStr = String(bc?.title || '');
        const matches = titleStr.matchAll(/第\s*([0-9零〇一二两三四五六七八九十百千万]+)\s*[章节回]/g);
        for (const m of matches) {
          if (parseChineseOrArabicInt(m[1]) === targetNum) return true;
        }
        return false;
      });
      if (hitCh && Number.isFinite(Number(hitCh.index))) titleMatched.add(Number(hitCh.index));
    }
    if (titleMatched.size > 0) return [...titleMatched].sort((a, b) => a - b);
  }

  const intersected = chs.filter((c) => covSet.has(c));
  return intersected.length ? intersected : coveredIndices.slice();
}

function normalizeWardrobeOutfitFields(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return {};
  const norm = (k) => String(k).replace(/[\s_\-\/·、]/g, '').toLowerCase();
  const flat = {};
  for (const [k, v] of Object.entries(rawObj)) {
    if (v !== undefined && v !== null && !String(k).startsWith('_')) {
      flat[norm(k)] = Array.isArray(v) ? v.join(', ') : String(v).trim();
    }
  }
  const OUTFIT_KEY_ALIASES = {
    '当前衣着/装扮': ['当前衣着/装扮', '当前衣着', '当前装扮', '衣着', '装扮', '服装', 'current_outfit', 'outfit'],
    '上半身服装': ['上半身服装', '上衣服装', '上装', 'upper_outfit', 'upperoutfit', 'upper_clothing'],
    '下半身服装': ['下半身服装', '下装服装', '下装', 'lower_outfit', 'loweroutfit', 'lower_clothing'],
    '服装DNA': ['服装DNA', '服装dna', 'clothing_dna', 'clothingdna', '服饰DNA', '衣物DNA'],
    '上半身服装串': ['上半身服装串', 'upper_outfit_prompt', 'upperoutfitprompt'],
    '下半身服装串': ['下半身服装串', 'lower_outfit_prompt', 'loweroutfitprompt'],
    '服装串': ['服装串', '服装提示词', '服装prompt', 'outfit_prompt', 'outfitprompt'],
  };
  const fields = {};
  for (const [canon, aliases] of Object.entries(OUTFIT_KEY_ALIASES)) {
    for (const ak of aliases) {
      const val = flat[norm(ak)];
      if (val && val !== '无') {
        fields[canon] = val;
        break;
      }
    }
  }
  return fields;
}

function extractAutoOutfitSummaryAndKeywords(recObj, fallbackTag = '常服') {
  const rawDesc = String(recObj?.['当前衣着/装扮'] || '').trim();
  const firstClause = rawDesc.split(/[；;。，,（(]/)[0].replace(/^(?:身穿|穿着|身着|换上了?|一袭|一身)/, '').trim();
  const label = (firstClause && firstClause.length >= 2)
    ? firstClause.slice(0, 16)
    : (fallbackTag + '服装');
  const segs = rawDesc
    .split(/[；;。，,、/（()）\s]+/)
    .map((s) => s.replace(/^(?:身穿|穿着|身着|换上了?|搭配|脚踩|脚穿|下穿|上穿)/, '').trim())
    .filter((s) => s.length >= 2 && s.length <= 12 && !DNA_GENERIC_OUTFIT_STOPWORDS.has(s));
  const keywords = [...new Set([label, ...segs.slice(0, 6)])].filter((s) => s.length >= 2);
  return { label, keywords };
}

/* 从当前小说章节正文提取并增量更新本书独立 DNA 档案 */
function parseOutfitWardrobeBlocks(rawText, fallbackChapters = [], batchChapters = null) {
  const text = String(rawText || '')
    .replace(/\\u003c/gi, '<')
    .replace(/\\u003e/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
  if (!/<outfit_wardrobe\b/i.test(text)) return [];

  const containers = [];
  const containerRe = /<outfit_wardrobe\b[^>]*>([\s\S]*?)<\/outfit_wardrobe>/gi;
  let cm;
  while ((cm = containerRe.exec(text)) !== null) {
    if (cm[1] && cm[1].trim()) containers.push(cm[1].trim());
  }
  // 容错：若尾部 </outfit_wardrobe> 被截断，仍抢救其中已闭合的 <outfit>{...}</outfit>
  if (!containers.length) {
    const openIdx = text.search(/<outfit_wardrobe\b[^>]*>/i);
    if (openIdx >= 0) {
      const tail = text.slice(openIdx).replace(/^<outfit_wardrobe\b[^>]*>/i, '').trim();
      if (tail) containers.push(tail);
    }
  }
  if (!containers.length) return [];

  const rawObjs = [];
  for (const inner of containers) {
    let foundTag = false;
    const blockRe = /<outfit\b[^>]*>([\s\S]*?)<\/outfit>/gi;
    let bm;
    while ((bm = blockRe.exec(inner)) !== null) {
      foundTag = true;
      const body = bm[1].trim();
      const obj = dnaJsonTryAny(body) || dnaJsonTryAny(dnaJsonRepair(body));
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) rawObjs.push(obj);
    }
    if (!foundTag) {
      const arr = dnaJsonTryAny(inner) || dnaJsonTryAny(dnaJsonRepair(inner));
      if (Array.isArray(arr)) {
        for (const o of arr) if (o && typeof o === 'object') rawObjs.push(o);
      } else if (arr && typeof arr === 'object') {
        rawObjs.push(arr);
      }
    }
  }

  const results = [];
  for (const o of rawObjs) {
    const name = String(o['姓名'] || o.name || o['角色'] || o['角色名'] || '').trim();
    const label = String(o['套装名'] || o['服装名'] || o['场景'] || o.label || o.outfit_name || '').trim();
    if (!name || !label) continue;
    const fields = normalizeWardrobeOutfitFields(o);
    if (!Object.keys(fields).length) continue;
    const rawCh = o['适用章节'] ?? o['章节'] ?? o.chapters;
    const chs = parseChapterSpecToZeroBased(rawCh, fallbackChapters, batchChapters);
    const rawKw = o['关键词'] ?? o.keywords ?? '';
    const keywords = (Array.isArray(rawKw)
      ? rawKw.map((s) => String(s || '').trim())
      : String(rawKw || '').split(/[、,，/;；\s]+/).map((s) => s.trim())
    ).filter((s) => s.length >= 2 && !DNA_GENERIC_OUTFIT_STOPWORDS.has(s));
    results.push({
      name,
      label,
      chapters: [...new Set(chs)].sort((a, b) => a - b),
      keywords: [...new Set([label, ...keywords])].filter((s) => s.length >= 2),
      fields,
      updatedAt: new Date().toISOString(),
    });
  }
  return results;
}

function mergeWardrobeOutfitIntoRec(rec, outfit) {
  if (!rec || !outfit || !outfit.label) return false;
  const cleanLabel = String(outfit.label).trim();
  const list = Array.isArray(rec._outfits) ? rec._outfits.slice() : [];
  const idx = list.findIndex((x) => x && String(x.label || '').trim() === cleanLabel);
  if (idx >= 0) {
    const prev = list[idx];
    list[idx] = {
      name: outfit.name || prev.name || rec['姓名'] || '',
      label: cleanLabel,
      chapters: [...new Set([...(prev.chapters || []), ...(outfit.chapters || [])])].sort((a, b) => a - b),
      keywords: [...new Set([...(prev.keywords || []), ...(outfit.keywords || [])])],
      fields: { ...(prev.fields || {}), ...(outfit.fields || {}) },
      updatedAt: outfit.updatedAt || new Date().toISOString(),
    };
  } else {
    list.push({
      ...outfit,
      name: outfit.name || rec['姓名'] || '',
      label: cleanLabel,
      updatedAt: outfit.updatedAt || new Date().toISOString(),
    });
  }
  rec._outfits = list.slice(-16);
  return true;
}

/* 检测关键词在正文中是否为正向穿着命中（排除“脱下/换下/褪去xxx”等负向脱离语境） */
function hasPositiveOutfitKeywordHit(text, kw) {
  if (!text || !kw || kw.length < 2) return false;
  let from = 0;
  const negPrefixRe = /(?:换下|脱下|脱去|褪下|褪去|换掉|收起|脱掉|不再穿|换走|洗去|扔掉)[^，。；！？\n]{0,6}$/;
  while (from < text.length) {
    const pos = text.indexOf(kw, from);
    if (pos < 0) return false;
    const prefix = text.slice(Math.max(0, pos - 10), pos);
    if (!negPrefixRe.test(prefix)) return true;
    from = pos + kw.length;
  }
  return false;
}

function buildDnaContentWithWardrobe(rec, dnaS, book, floorText, chapterIdx = null, wardrobeEnabled = true) {
  if (!rec || typeof rec !== 'object') return '';
  const outfits = Array.isArray(rec._outfits) ? rec._outfits.filter((x) => x && x.label && x.fields && Object.keys(x.fields).length) : [];
  if (!wardrobeEnabled || !outfits.length) {
    return dnaBuildContent(rec, dnaS, book);
  }
  const text = String(floorText || '');
  const scored = outfits.map((o) => {
    let kwScore = 0;
    const kws = Array.isArray(o.keywords) && o.keywords.length ? o.keywords : [o.label];
    for (const kw of kws) {
      if (!kw || kw.length < 2) continue;
      if (kw !== o.label && DNA_GENERIC_OUTFIT_STOPWORDS.has(kw)) continue;
      if (hasPositiveOutfitKeywordHit(text, kw)) {
        kwScore += (kw === o.label ? 18 : 10);
      }
    }
    const chMatch = (chapterIdx != null && Array.isArray(o.chapters) && o.chapters.includes(Number(chapterIdx)));
    return { outfit: o, kwScore, chMatch, total: kwScore + (chMatch ? 12 : 0) };
  }).sort((a, b) => (b.total - a.total) || (b.kwScore - a.kwScore));

  const HAIR_ACC_RE = /(?:簪|钗|冠|发带|发饰|头花|步摇|珠花|发夹|头纱|抹额|hairpin|ribbon|crown|tiara|hair\s*ornament|headband)/i;
  const outfitHasHairAcc = (o) => {
    if (!o) return false;
    const kwText = Array.isArray(o.keywords) ? o.keywords.join(' ') : '';
    const fText = Object.values(o.fields || {}).join(' ');
    return HAIR_ACC_RE.test(kwText) || HAIR_ACC_RE.test(fText);
  };
  const stripCrossOutfitHairAcc = (targetRec, chosenOutfit = null) => {
    const headDna = String(targetRec?.['头部DNA'] || '');
    const m = headDna.match(/发饰\{([^}]+)\}/);
    if (!m) return;
    const accVal = m[1].trim();
    if (!accVal || /^(?:none|无|n\/a)$/i.test(accVal)) return;
    // 仅当该发饰明显属于其他衣柜套装、而当前选中套装并未佩戴发饰时，才清除主档案头部DNA里的跨章发饰残留
    const chosenHasAcc = chosenOutfit ? outfitHasHairAcc(chosenOutfit) : false;
    if (chosenHasAcc) return;
    const otherHasAcc = outfits.some((o) => o !== chosenOutfit && outfitHasHairAcc(o));
    if (otherHasAcc) {
      targetRec['头部DNA'] = headDna.replace(/发饰\{[^}]+\}/, '发饰{none}');
    }
  };

  // 覆盖套装时清空 baseRec 中所有未被本套装提供的服装字段，严防 V3/V4 新旧服装标签残留混穿
  const applyOutfitOverlay = (baseRec, chosen) => {
    const patched = { ...baseRec };
    for (const staleKey of DNA_ALL_OUTFIT_FIELDS) {
      if (!(chosen.fields && chosen.fields[staleKey])) delete patched[staleKey];
    }
    stripCrossOutfitHairAcc(patched, chosen);
    return { ...patched, ...(chosen.fields || {}) };
  };

  const chCandidates = scored.filter((s) => s.chMatch);
  const baseCoversCurrentCh = chapterIdx != null && Array.isArray(rec._lastDnaChapters) && rec._lastDnaChapters.includes(Number(chapterIdx));

  // 情况 A：综合最高分且关键词命中（若非本章套装试图跨章覆盖本章已有记录，要求至少命中套装名或 >=2 个特征词，即 kwScore >= 18）
  const top = scored[0];
  const tieOnTop = scored.length > 1 && scored[1].total === top.total;
  const crossChStrongEnough = top.chMatch || (!chCandidates.length && !baseCoversCurrentCh) || top.kwScore >= 18;
  if (top.kwScore > 0 && !tieOnTop && crossChStrongEnough) {
    const chosen = top.outfit;
    const patched = applyOutfitOverlay(rec, chosen);
    const body = dnaBuildContent(patched, dnaS, book);
    return body ? ('（已自动匹配当前套装：' + chosen.label + '）\n' + body) : '';
  }

  // 情况 B：本章只有 1 套服装记录，直接精准替换
  if (chCandidates.length === 1) {
    const chosen = chCandidates[0].outfit;
    const patched = applyOutfitOverlay(rec, chosen);
    const body = dnaBuildContent(patched, dnaS, book);
    return body ? ('（已按章节匹配套装：' + chosen.label + '）\n' + body) : '';
  }

  // 情况 C：本章内存在 2~3 套换装且当前段关键词未唯一锁定 -> 外貌只发 1 份（剥离主档案服装槽位防后期衣服串台）+ 附带本章多套装衣柜供分镜 LLM 整套选用
  const multi = chCandidates.length > 1
    ? chCandidates.slice(0, 3)
    : (top.kwScore >= 18 ? scored.filter((s) => s.total === top.total).slice(0, 3) : []);
  if (multi.length > 1) {
    const appearanceOnlyRec = { ...rec };
    for (const staleKey of DNA_ALL_OUTFIT_FIELDS) delete appearanceOnlyRec[staleKey];
    stripCrossOutfitHairAcc(appearanceOnlyRec, null);
    const baseBody = dnaBuildContent(appearanceOnlyRec, dnaS, book);
    const sendFields = getBookSendFields(book || state.currentBook, dnaS);
    const wardrobeLines = multi.map((s, idx) => {
      const o = s.outfit;
      const parts = [];
      for (const [k, v] of Object.entries(o.fields || {})) {
        if (!v || !dnaIsSendFieldEnabled(k, sendFields, dnaS)) continue;
        parts.push('  ' + k + '：' + v);
      }
      if (!parts.length) {
        for (const [k, v] of Object.entries(o.fields || {})) {
          if (v) parts.push('  ' + k + '：' + v);
        }
      }
      return '• 套装' + String.fromCharCode(65 + idx) + '【' + o.label + '】\n' + parts.join('\n');
    });
    return baseBody + '\n【本章多套装衣柜（外貌固定不变，主档案服装已按章隔离，请严格按当前段正文与状态账本从下方整套选用对应套装槽位，禁止混穿或略写）】\n' + wardrobeLines.join('\n');
  }
  return dnaBuildContent(rec, dnaS, book);
}

async function extractChapterDna({ book, chapter, chapters = null, effectiveConfig, signal = null }) {
  const chList = Array.isArray(chapters) && chapters.length > 0 ? chapters : (chapter ? [chapter] : []);
  if (!book || !chList.length) return { added: 0, updated: 0, total: 0, rawLen: 0, coveredIndices: [] };
  const dnaS = getDnaRaw();
  const stRaw = effectiveConfig.raw;
  let llmProfile = effectiveConfig.llmProfile;
  if (dnaS?.llmProfile && stRaw?.llm_profiles?.[dnaS.llmProfile]) {
    llmProfile = stRaw.llm_profiles[dnaS.llmProfile];
  }
  if (!llmProfile) throw new Error('未找到可用的 LLM 档案');

  const bookDna = await loadBookDna(book.id);
  const existing = bookDna.entries || {};
  const MAX_DNA_BATCH_CHARS = 120000;
  const parts = [];
  const coveredIndices = [];
  let accLen = 0;
  for (const c of chList) {
    const chNum = (Number(c.index) || 0) + 1;
    const chTitleRaw = c.title || ('第 ' + chNum + ' 章');
    const seg = '【第 ' + chNum + ' 章 · ' + chTitleRaw + '】\n' + (c.paragraphs || []).join('\n');
    if (parts.length > 0 && accLen + seg.length > MAX_DNA_BATCH_CHARS) break;
    parts.push(seg);
    coveredIndices.push(Number(c.index));
    accLen += seg.length;
  }
  const floorText = parts.join('\n\n');

  const oldLines = [];
  const allOldNames = Object.keys(existing);
  const banSetOld = getBookDnaAliasBanSet(book);
  const hitOld = allOldNames.filter((n) => {
    const base = dnaFormInfo(n).base;
    if (base && floorText.indexOf(base) >= 0) return true;
    const manualSet = new Set(Array.isArray(existing[n]?._manualAliases) ? existing[n]._manualAliases : []);
    const aliases = dnaAliasSplit(existing[n]?.['别称']);
    return aliases.some((a) => a.length >= 2 && (manualSet.has(a) || !banSetOld.has(a)) && floorText.indexOf(a) >= 0);
  });
  const pickOld = [...new Set([...hitOld, ...allOldNames.slice(0, 15)])].slice(0, 20);
  for (const n of pickOld) {
    const c = dnaBuildContent(existing[n], dnaS, book, { forExtract: true });
    if (c) oldLines.push('▍' + n + '\n' + c);
  }
  const oldArchiveText = oldLines.length ? oldLines.join('\n\n') : '（暂无旧档案）';

  const rulesText = [
    '· 正文里出现具体名字的人物，全部收录，一个都不许漏。',
    '· 泛称、群体（士兵、路人、侍女、众人）一律不收录。',
    '· 只被顺口提一句、未真正出场的人物不收录。',
    '· 发现小名、外号、带姓氏称呼（如「王老师」「媚姨」）写入「别称」栏，多个用「、」隔开，只许追加不许删改；正文仅用称呼指代旧档案里已有角色时，请更新该旧角色并把称呼写入其「别称」栏，不要拆成重复人物。',
    '· 同人角色把「作品tag, 角色tag」写入「同人标签」栏，原创写「无」。',
  ].join('\n');
  const activeFields = dnaGetFields(dnaS);
  const fieldsText = activeFields.join('、');
  const sampleHints = {
    '姓名': '角色名',
    '别称': '小名、外号',
    '同人标签': '无',
    '物种': '人类',
    '本名': '角色名',
    '外貌串': 'girl, ...',
    '上半身外貌串': 'girl, ...',
  };
  const sampleObj = {};
  for (const f of activeFields) sampleObj[f] = sampleHints[f] || '…';
  const sampleJson = JSON.stringify(sampleObj);
  const formatText = '[\n  ' + sampleJson + '\n]';

  let messages = null;
  let payloadTag = 'dna_archives';
  const presetInfo = getDnaPresetInfo(dnaS, book);
  const presetEntries = presetInfo.entries;
  const isFramedPreset = Array.isArray(presetEntries) && presetEntries.some((en) => en && (en.id === 'dna_archive_framing_v1' || String(en.id || '').startsWith('dna_archive_framing_v1_')));
  const framedFormatText = '<dna_archives>\n<dna>' + sampleJson + '</dna>\n</dna_archives>';

  const wardrobeOn = getEffectiveDnaPrefs(book).dnaOutfitWardrobe !== false;
  const isV4Now = dnaIsV4SplitMode(dnaS, book);
  const outfitFieldsHint = isV4Now
    ? '"当前衣着/装扮":"中文简述","上半身服装":"按原预设11槽位英文六属性格式","下半身服装":"按原预设6槽位英文六属性格式"'
    : '"当前衣着/装扮":"中文简述","服装DNA":"按原预设英文格式"';
  const sampleChNums = coveredIndices.slice(0, 2).map((i) => i + 1);
  const chExampleStr = JSON.stringify(sampleChNums.length ? sampleChNums : [1]);
  const buildWardrobeRule = (tag) => wardrobeOn
    ? ('\n\n【可选扩展：多章服装衣柜（不改动主档案）】\n' +
      '1. ' + (tag ? ('<' + tag + '> 内的') : '') + '每个角色主档案必须 100% 遵守原预设字段规则，绝不增删额外键。\n' +
      '2. 仅当本次正文中某个角色先后穿过 2 套及以上明显不同的服装（换装/不同章节穿不同衣服）时，请在主档案输出结束后紧跟一个独立的 <outfit_wardrobe> 容器，每套衣服写一个 <outfit>{JSON}</outfit>（不要重复写外貌 DNA；随套装更换的发饰/头饰请记入该套装服装槽位而不要写死进主档案固定头部DNA；适用章节请填上方正文标题里的绝对章号）：\n' +
      '<outfit_wardrobe>\n<outfit>{"姓名":"角色名","套装名":"如酒会礼服/寝室睡衣","适用章节":' + chExampleStr + ',"关键词":"礼服、酒会、高跟鞋",' + outfitFieldsHint + '}</outfit>\n</outfit_wardrobe>\n' +
      '3. 若本批正文中角色未发生换装，则不要输出 <outfit_wardrobe>。')
    : '';

  const wr = getStWordReplacementProfile(stRaw);
  const sentFloorText = applyStWordReplacementRules(floorText, wr.textRules);
  const sentOldArchiveText = applyStWordReplacementRules(oldArchiveText, wr.textRules);

  if (presetEntries && presetEntries.length > 0) {
    const vars = {
      '正文': sentFloorText,
      '剧情正文': sentFloorText,
      'DNA_TEXT': sentFloorText,
      '旧档案': sentOldArchiveText,
      'DNA_OLDS': sentOldArchiveText,
      '角色卡设定': '当前小说：《' + book.title + '》',
      'DNA_ORIGINS': '当前小说：《' + book.title + '》',
      '世界书数据': '',
      'DNA_WORLDBOOK': '',
      '收录规则': rulesText,
      'DNA_RULES': rulesText,
      '字段规范': fieldsText,
      'DNA_FIELDS': fieldsText,
      '输出格式': isFramedPreset ? framedFormatText : formatText,
      'DNA_FORMAT': isFramedPreset ? framedFormatText : formatText,
    };
    const renderedObj = renderTemplateEntries(presetEntries, vars);
    if (renderedObj.vars?.payload_tag) payloadTag = String(renderedObj.vars.payload_tag).trim();
    if (renderedObj.messages.length > 0) {
      messages = renderedObj.messages.map((m) => ({
        role: m.role,
        content: String(m.content || '').replace(/\{\{roll\s+(\d+)\}\}/gi, (_, n) => String(Math.floor(Math.random() * Math.max(1, Number(n))) + 1)),
      }));
      messages.push({
        role: 'system',
        content: (isFramedPreset
          ? ('【输出格式硬性要求】\n每个角色独占一对 <dna>{单个合法JSON对象}</dna>，整体完整包裹在 <' + payloadTag + '> … </' + payloadTag + '> 之间，结束标签 </' + payloadTag + '> 不可省略。')
          : ('【输出格式硬性要求】\n档案 JSON 数组必须完整包裹在 <' + payloadTag + '> … </' + payloadTag + '> 之间，结束标签 </' + payloadTag + '> 不可省略。')) + buildWardrobeRule(payloadTag),
      });
    }
  }

  if (!messages) {
    messages = [
      {
        role: 'system',
        content: '你是专业的小说角色 DNA 档案记录员。请严格从本章小说正文中提取出场角色的外貌、服装、别称与生图标签，将角色 JSON 数组包裹在 <' + payloadTag + '> … </' + payloadTag + '> 之间输出（不要额外解释文字）。\n\n【收录规则】\n' + rulesText + '\n\n【字段列表】\n' + fieldsText + '\n\n【输出格式】\n<' + payloadTag + '>\n' + formatText + '\n</' + payloadTag + '>' + buildWardrobeRule(payloadTag),
      },
      {
        role: 'user',
        content: '【当前小说】《' + book.title + '》\n\n【已有旧档案（需保留并增量更新）】\n' + sentOldArchiveText + '\n\n【本章小说正文】\n' + sentFloorText,
      },
    ];
  }

  const { body: finalBody, toolFields } = transformToToolCallBody({ model: llmProfile.model, messages }, stRaw);
  const MAX_DNA_PARSE_RETRIES = 2;
  let rawOutput = '';
  let parsedList = [];
  for (let attempt = 0; attempt <= MAX_DNA_PARSE_RETRIES; attempt++) {
    const fetchedRaw = await callLlmOpenAI(llmProfile, finalBody, toolFields, signal);
    rawOutput = applyStReverseWordReplacementRules(applyStWordReplacementRules(fetchedRaw, wr.aiRules), wr.textRules);
    window._lastDnaRawOutput = rawOutput;
    parsedList = parseDnaJsonResponse(rawOutput, payloadTag, isFramedPreset);
    if (parsedList.length > 0) break;
    if (signal?.aborted || attempt >= MAX_DNA_PARSE_RETRIES) break;
    const delayMs = (attempt + 1) * 2000;
    const reason = _lastDnaParseTruncated ? 'DNA 回复被截断' : 'DNA 未解析出角色';
    console.warn('[智绘小说阅读器] ' + reason + '，准备自动重试 (' + (attempt + 1) + '/' + MAX_DNA_PARSE_RETRIES + ')，payloadTag=' + payloadTag + '，长度=' + String(rawOutput || '').length);
    showToast(reason + '，' + (delayMs / 1000) + ' 秒后自动重试 (' + (attempt + 1) + '/' + MAX_DNA_PARSE_RETRIES + ')', 3200);
    await sleepWithSignal(delayMs, signal);
  }
  if (!parsedList.length) {
    console.warn('[智绘小说阅读器] DNA提取未能解析出角色（已重试），payloadTag=' + payloadTag + '，truncated=' + _lastDnaParseTruncated + '，LLM返回长度=' + String(rawOutput || '').length + '，前400字：', String(rawOutput || '').slice(0, 400));
    return { added: 0, updated: 0, parsedCount: 0, truncated: _lastDnaParseTruncated, total: Object.keys(existing).length, rawLen: String(rawOutput || '').length, coveredIndices, presetName: presetInfo.activeName };
  }

  const fieldLocks = getBookFieldLocks(book);
  const chapterLabel = chList.length > 1
    ? ('第 ' + (chList[0].index + 1) + '–' + (chList[chList.length - 1].index + 1) + ' 章')
    : (chList[0]?.title || ('第 ' + ((chList[0]?.index || 0) + 1) + ' 章'));
  let added = 0;
  let updated = 0;
  function findExistingKeyForIncoming(inName, inItem) {
    if (existing[inName]) return inName;
    const inBase = dnaFormInfo(inName).base;
    const inAliases = dnaAliasSplit(inItem?.['别称']);
    const hits = [];
    for (const ek of Object.keys(existing)) {
      const eBase = dnaFormInfo(ek).base;
      const eAliases = dnaAliasSplit(existing[ek]?.['别称']);
      if ((inBase && inBase === eBase && !dnaFormInfo(inName).form) || eAliases.includes(inName) || (inBase && eAliases.includes(inBase)) || inAliases.includes(ek) || (eBase && inAliases.includes(eBase))) {
        hits.push(ek);
      }
    }
    return hits.length === 1 ? hits[0] : null;
  }

  // 先预解析本批 LLM 显式输出的 <outfit_wardrobe> 条目，避免与单章换装自动归档重复建卡
  const explicitWardrobeItems = wardrobeOn ? parseOutfitWardrobeBlocks(rawOutput, coveredIndices, chList) : [];
  const collectRecOutfitFields = (recObj) => {
    const f = {};
    for (const ok of DNA_ALL_OUTFIT_FIELDS) {
      const ov = String(recObj?.[ok] || '').trim();
      if (ov && ov !== '无') f[ok] = ov;
    }
    return f;
  };
  const isSamePrimaryOutfitSummary = (aRec, bRec) => {
    const aSum = extractAutoOutfitSummaryAndKeywords(aRec, '').label.replace(/服装$/, '').trim();
    const bSum = extractAutoOutfitSummaryAndKeywords(bRec, '').label.replace(/服装$/, '').trim();
    if (!aSum || !bSum) return false;
    return aSum === bSum;
  };

  for (const item of parsedList) {
    const rawName = String(item['姓名'] || item.name || '').trim();
    if (!rawName || rawName.length < 1) continue;
    const targetKey = findExistingKeyForIncoming(rawName, item) || rawName;
    const prev = existing[targetKey];
    if (prev && prev._locked) continue;

    if (!prev) {
      const cleanNew = { ...item, '姓名': rawName, _lastDnaChapters: coveredIndices.slice(), _updatedAt: new Date().toISOString() };
      if (cleanNew['别称']) {
        const filtered = dnaFilterAliases(dnaAliasSplit(cleanNew['别称']), book).filter((a) => a !== rawName);
        cleanNew['别称'] = filtered.join('、');
      }
      existing[rawName] = cleanNew;
      added++;
    } else {
      const mergedRec = { ...prev };
      let changed = false;
      let outfitFieldModified = false;
      const prevMaxCh = Array.isArray(prev._lastDnaChapters) && prev._lastDnaChapters.length
        ? Math.max(...prev._lastDnaChapters.filter((n) => Number.isFinite(n)))
        : -1;
      const incomingMaxCh = coveredIndices.length
        ? Math.max(...coveredIndices.filter((n) => Number.isFinite(n)))
        : -1;
      // 倒序补提旧章节 DNA 时：仅补空字段与合并别称，不覆盖后期章节已确立的主档案，旧章服装仅归档进衣柜
      const isBackfillOlderChapter = prevMaxCh >= 0 && incomingMaxCh >= 0 && incomingMaxCh < prevMaxCh;
      const extraAliases = rawName !== targetKey ? [rawName] : [];
      for (const [k, v] of Object.entries(item)) {
        if (k.startsWith('_') || k === '姓名') continue;
        if (fieldLocks[k] && mergedRec[k]) continue;
        const sv = String(v == null ? '' : v).trim();
        if (!sv || (sv === '无' && mergedRec[k] && mergedRec[k] !== '无')) continue;
        if (k === '别称') {
          const filteredIncoming = dnaFilterAliases([...dnaAliasSplit(sv), ...extraAliases], book);
          const union = [...new Set([...dnaAliasSplit(prev['别称'], true), ...filteredIncoming])].filter((a) => a !== targetKey);
          const nextAlias = union.join('、');
          if (nextAlias !== String(prev['别称'] || '')) {
            mergedRec['别称'] = nextAlias;
            changed = true;
          }
        } else if (isBackfillOlderChapter && String(mergedRec[k] || '').trim() && String(mergedRec[k] || '').trim() !== '无') {
          continue;
        } else if (sv !== String(mergedRec[k] || '')) {
          if (DNA_ALL_OUTFIT_FIELDS.includes(k) && String(prev[k] || '').trim()) outfitFieldModified = true;
          mergedRec[k] = sv;
          changed = true;
        }
      }
      if (isBackfillOlderChapter && wardrobeOn) {
        const backfillFields = collectRecOutfitFields(item);
        if (Object.keys(backfillFields).length > 0) {
          const bfTag = coveredIndices.length
            ? ('第' + (coveredIndices[0] + 1) + (coveredIndices.length > 1 ? ('-' + (coveredIndices[coveredIndices.length - 1] + 1)) : '') + '章')
            : '补提';
          const bfMeta = extractAutoOutfitSummaryAndKeywords(item, bfTag);
          mergeWardrobeOutfitIntoRec(mergedRec, {
            name: targetKey,
            label: bfMeta.label,
            chapters: coveredIndices.slice(),
            keywords: bfMeta.keywords,
            fields: backfillFields,
          });
        }
      }
      if (extraAliases.length && !item['别称']) {
        const filteredExtra = dnaFilterAliases(extraAliases, book);
        const union = [...new Set([...dnaAliasSplit(prev['别称'], true), ...filteredExtra])].filter((a) => a !== targetKey);
        const nextAlias = union.join('、');
        if (nextAlias !== String(prev['别称'] || '')) {
          mergedRec['别称'] = nextAlias;
          changed = true;
        }
      }

      if (outfitFieldModified && wardrobeOn) {
        const sameOutfitRefined = isSamePrimaryOutfitSummary(prev, mergedRec);
        if (sameOutfitRefined && Array.isArray(mergedRec._outfits) && mergedRec._outfits.length > 0) {
          // 同一套服装的英文 Tag 细化：直接同步更新衣柜中同名套装的槽位与适用章节，不拆重复套装
          const curMeta = extractAutoOutfitSummaryAndKeywords(mergedRec, '');
          const newFields = collectRecOutfitFields(mergedRec);
          if (curMeta.label && Object.keys(newFields).length > 0) {
            mergeWardrobeOutfitIntoRec(mergedRec, {
              name: targetKey,
              label: curMeta.label,
              chapters: coveredIndices.slice(),
              keywords: curMeta.keywords,
              fields: newFields,
            });
          }
        } else if (!sameOutfitRefined) {
          // 真实换装：1) 完整归档旧装全部 V3/V4 7 槽位；2) 若本批 LLM 未显式给出该角色 <outfit>，同步将新装也入柜参与竞分！
          const oldFields = collectRecOutfitFields(prev);
          if (Object.keys(oldFields).length > 0) {
            let oldChs = Array.isArray(prev._lastDnaChapters) && prev._lastDnaChapters.length
              ? prev._lastDnaChapters.slice()
              : [];
            if (!oldChs.length && coveredIndices.length && coveredIndices[0] > 0) {
              const step = Math.max(1, getEffectiveDnaPrefs(book).dnaExtractEvery || 1);
              const fromC = Math.max(0, coveredIndices[0] - step);
              for (let c = fromC; c < coveredIndices[0]; c++) oldChs.push(c);
            }
            const oldChTag = oldChs.length
              ? ('第' + (oldChs[0] + 1) + (oldChs.length > 1 ? ('-' + (oldChs[oldChs.length - 1] + 1)) : '') + '章')
              : '前序';
            const oldMeta = extractAutoOutfitSummaryAndKeywords(prev, oldChTag);
            mergeWardrobeOutfitIntoRec(mergedRec, {
              name: targetKey,
              label: oldMeta.label,
              chapters: oldChs,
              keywords: oldMeta.keywords,
              fields: oldFields,
            });
          }

          const hasExplicitForChar = explicitWardrobeItems.some((w) => {
            const wk = findExistingKeyForIncoming(w.name, { '姓名': w.name }) || w.name;
            return wk === targetKey || wk === rawName;
          });
          if (!hasExplicitForChar) {
            const newFields = collectRecOutfitFields(mergedRec);
            if (Object.keys(newFields).length > 0) {
              const newChTag = coveredIndices.length
                ? ('第' + (coveredIndices[0] + 1) + (coveredIndices.length > 1 ? ('-' + (coveredIndices[coveredIndices.length - 1] + 1)) : '') + '章')
                : '当前';
              const newMeta = extractAutoOutfitSummaryAndKeywords(mergedRec, newChTag);
              mergeWardrobeOutfitIntoRec(mergedRec, {
                name: targetKey,
                label: newMeta.label,
                chapters: coveredIndices.slice(),
                keywords: newMeta.keywords,
                fields: newFields,
              });
            }
          }
        }
      }

      if (changed) {
        const snap = {};
        for (const [sk, sv] of Object.entries(prev)) {
          if (!sk.startsWith('_')) snap[sk] = sv;
        }
        snap._savedAt = prev._updatedAt || new Date().toISOString();
        snap._label = '更新前（' + chapterLabel + '前）';
        const prevHist = Array.isArray(prev._history) ? prev._history.slice(-4) : [];
        mergedRec._history = [...prevHist, snap];
        mergedRec._lastDnaChapters = isBackfillOlderChapter
          ? [...new Set([...(Array.isArray(prev._lastDnaChapters) ? prev._lastDnaChapters : []), ...coveredIndices])].sort((a, b) => a - b)
          : coveredIndices.slice();
        mergedRec._updatedAt = new Date().toISOString();
        existing[targetKey] = mergedRec;
        updated++;
      } else if (coveredIndices.length) {
        mergedRec._lastDnaChapters = [...new Set([...(Array.isArray(prev._lastDnaChapters) ? prev._lastDnaChapters : []), ...coveredIndices])].sort((a, b) => a - b);
        if (Array.isArray(mergedRec._outfits) && mergedRec._outfits.length > 0) {
          const curMeta = extractAutoOutfitSummaryAndKeywords(mergedRec, '');
          const hitCur = mergedRec._outfits.find((o) => o && o.label === curMeta.label);
          if (hitCur) {
            hitCur.chapters = [...new Set([...(hitCur.chapters || []), ...coveredIndices])].sort((a, b) => a - b);
          }
        }
        existing[targetKey] = mergedRec;
      }
    }
  }

  let wardrobeSaved = 0;
  if (wardrobeOn && explicitWardrobeItems.length) {
    for (const wItem of explicitWardrobeItems) {
      const tKey = findExistingKeyForIncoming(wItem.name, { '姓名': wItem.name }) || (existing[wItem.name] ? wItem.name : null);
      if (tKey && existing[tKey]) {
        if (mergeWardrobeOutfitIntoRec(existing[tKey], wItem)) wardrobeSaved++;
      }
    }
  }

  bookDna.entries = existing;
  await saveBookDna(book.id, bookDna);
  return { added, updated, wardrobeSaved, parsedCount: parsedList.length, total: Object.keys(existing).length, rawLen: String(rawOutput || '').length, coveredIndices, presetName: presetInfo.activeName };
}

async function buildDnaBatchForChapter(book, startIdx, everyN, skipExtracted = true) {
  const n = Math.max(1, Math.min(20, Math.floor(Number(everyN) || 1)));
  const endIdx = Math.min((book?.chapterCount || 1) - 1, startIdx + n - 1);
  const batch = [];
  for (let i = startIdx; i <= endIdx; i++) {
    try {
      const c = await getChapter(book.id, i);
      if (skipExtracted && i > startIdx && c.dnaExtracted) break;
      batch.push(c);
    } catch { break; }
  }
  return batch;
}

async function markChaptersDnaExtracted(bookId, indices) {
  if (!bookId || !Array.isArray(indices) || !indices.length) return;
  await enqueueArtSave(bookId, async () => {
    const artMap = await _loadBookArt(bookId);
    const now = new Date().toISOString();
    for (const idx of indices) {
      const k = String(Number(idx));
      if (!artMap[k]) artMap[k] = { illustrations: [], ledger: '', lastLlmRaw: '', updatedAt: now };
      artMap[k].dnaExtracted = true;
      artMap[k].updatedAt = now;
    }
    _artCache.set(bookId, artMap);
    if (state.currentBook?.id === bookId && state.currentChapter && indices.map(Number).includes(Number(state.currentChapterIdx))) {
      state.currentChapter.dnaExtracted = true;
    }
    await _uploadJsonFile('nr_' + bookId + '_art.json', artMap);
  });
}

let _ranobeBuiltinCache = null;
async function loadRanobeBuiltinCache() {
  if (_ranobeBuiltinCache !== null) return _ranobeBuiltinCache;
  const list = [];
  try {
    const db = await new Promise((res, rej) => {
      const req = indexedDB.open('st-chatu8-dna-builtin', 1);
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    if (db.objectStoreNames.contains('kv')) {
      const getKey = (k) => new Promise((res) => {
        try {
          const tx = db.transaction('kv', 'readonly');
          const r = tx.objectStore('kv').get(k);
          r.onsuccess = () => res(r.result);
          r.onerror = () => res(null);
        } catch { res(null); }
      });
      const custom = await getKey('ranobe');
      const zip = await getKey('zipcache_v2');
      const pushFrom = (obj) => {
        if (!obj) return;
        const arr = Array.isArray(obj) ? obj : Array.isArray(obj.chars) ? obj.chars : Array.isArray(obj.items) ? obj.items : [];
        for (const it of arr) {
          if (it && typeof it === 'object') list.push(it);
        }
      };
      pushFrom(custom);
      if (list.length === 0) pushFrom(zip);
    }
    try { db.close(); } catch {}
  } catch {}
  _ranobeBuiltinCache = list;
  return list;
}

async function matchDnaForFloorText(floorText, book = null, chapterIdx = null, dnaSnapshot = null) {
  const prefs = getEffectiveDnaPrefs(book || state.currentBook);
  if (!prefs.dnaEnabled) return { block: '', matchedNames: [] };
  const dnaS = getDnaRaw();
  const bookId = (book || state.currentBook)?.id;
  const bookDna = dnaSnapshot ? { entries: dnaSnapshot } : (bookId ? await loadBookDna(bookId) : { entries: {} });
  const text = String(floorText || '');
  if (!text.trim()) return { block: '', matchedNames: [] };

  const entries = dnaCollectEntries(dnaS, prefs.dnaScope || 'all', bookDna.entries || {});
  const groups = new Map();
  for (const name of Object.keys(entries)) {
    const info = dnaFormInfo(name);
    if (!groups.has(info.base)) groups.set(info.base, []);
    groups.get(info.base).push({ name, info });
  }
  for (const list of groups.values()) {
    list.sort((a, b) => {
      if (a.info.isCurrent !== b.info.isCurrent) return a.info.isCurrent ? -1 : 1;
      if (!!a.info.form !== !!b.info.form) return a.info.form ? 1 : -1;
      return String(a.name).localeCompare(String(b.name), 'zh');
    });
  }

  // 计算多人共用别称，防止误触发
  const aliasCount = new Map();
  for (const [base, list] of groups) {
    const seen = new Set();
    for (const x of list) {
      for (const a of dnaAliasSplit(entries[x.name]?.['别称'], true)) seen.add(a);
    }
    for (const a of seen) aliasCount.set(a, (aliasCount.get(a) || 0) + 1);
  }

  const curBookObj = book || state.currentBook;
  const aliasBan = getBookDnaAliasBanSet(curBookObj);
  const picked = [];
  const matchedBases = new Set();
  for (const [base, list] of groups) {
    const forced = list.filter((x) => Boolean(entries[x.name]?._forceSend));
    let aliasMatched = false;
    for (const x of list) {
      const manualSet = new Set(Array.isArray(entries[x.name]?._manualAliases) ? entries[x.name]._manualAliases : []);
      for (const a of dnaAliasSplit(entries[x.name]?.['别称'], true)) {
        const isManual = manualSet.has(a);
        const allowed = isManual || !aliasBan.has(a);
        const lenOk = isManual ? a.length >= 1 : a.length >= 2;
        if (lenOk && allowed && (aliasCount.get(a) || 0) <= 1 && text.indexOf(a) >= 0) {
          aliasMatched = true;
          break;
        }
      }
      if (aliasMatched) break;
    }
    const baseHit = base.length >= 2 && text.indexOf(base) >= 0;
    if (!baseHit && !aliasMatched && !forced.length) {
      const formOnly = list.filter((x) => x.info.form && !x.info.isSealed && text.indexOf(x.info.form) >= 0);
      if (!formOnly.length) continue;
    }
    const mentioned = baseHit || aliasMatched || forced.length > 0;
    const formHits = list.filter((x) => x.info.form && !x.info.isSealed && text.indexOf(x.info.form) >= 0);
    if (!mentioned && !formHits.length) continue;

    let chosen;
    if (formHits.length) chosen = formHits;
    else {
      const cur = list.find((x) => x.info.isCurrent);
      if (cur) chosen = [cur];
      else {
        const plain = list.find((x) => !x.info.form);
        chosen = plain ? [plain] : list.slice(0, 1);
      }
    }
    for (const x of forced) {
      if (!chosen.includes(x)) chosen.push(x);
    }
    for (const x of chosen) {
      const content = buildDnaContentWithWardrobe(entries[x.name], dnaS, curBookObj, text, chapterIdx, prefs.dnaOutfitWardrobe !== false);
      if (content) {
        picked.push({ name: x.name, content });
        matchedBases.add(base);
      }
    }
  }

  // 可选：同时检索同人资料库 (ranobe + IndexedDB 内置库)
  if (prefs.dnaUseRanobe && dnaS) {
    const ranobe = dnaS.ranobe || {};
    const deletedSet = new Set(Array.isArray(ranobe.deleted) ? ranobe.deleted : []);
    const edits = ranobe.edits || {};
    const added = ranobe.added || {};
    const candidates = [];
    for (const [k, v] of Object.entries(added)) {
      if (v && typeof v === 'object' && !deletedSet.has(k)) candidates.push({ key: k, ...v });
    }
    const builtin = await loadRanobeBuiltinCache();
    for (const item of builtin) {
      const k = item.key || item.id || item.name || item['姓名'] || '';
      if (!k || deletedSet.has(k)) continue;
      const mergedItem = edits[k] ? { ...item, ...edits[k] } : item;
      candidates.push(mergedItem);
    }
    let ranobeHits = 0;
    for (const item of candidates) {
      if (ranobeHits >= 12) break;
      const cname = String(item.name || item['姓名'] || item.title || '').trim();
      if (cname.length < 2 || matchedBases.has(cname)) continue;
      const aliases = dnaAliasSplit(item.alias || item.aliases || item['别称'] || '');
      const hit = text.indexOf(cname) >= 0 || aliases.some((a) => text.indexOf(a) >= 0);
      if (!hit) continue;
      const descParts = [];
      if (item.ip || item.work || item.series) descParts.push('作品：' + (item.ip || item.work || item.series));
      if (item.tags || item['同人标签']) descParts.push('同人标签：' + (item.tags || item['同人标签']));
      if (item.appearance || item['外貌特征'] || item.prompt || item['外貌串']) {
        descParts.push('外貌特征：' + (item.appearance || item['外貌特征'] || item.prompt || item['外貌串']));
      }
      if (item.outfit || item['服装串'] || item['当前衣着/装扮']) {
        descParts.push('服装：' + (item.outfit || item['服装串'] || item['当前衣着/装扮']));
      }
      if (item.content && !descParts.length) descParts.push(String(item.content).trim());
      if (descParts.length) {
        picked.push({ name: cname + '（同人库）', content: descParts.join('\n') });
        matchedBases.add(cname);
        ranobeHits++;
      }
    }
  }

  if (!picked.length) return { block: '', matchedNames: [] };
  const block = '【以下角色已登记 DNA 档案，写这一段时必须严格照此设定，不得改写】\n\n' +
    picked.map((r) => '▍' + r.name + '\n' + r.content).join('\n\n') +
    '\n\n【DNA 档案到此为止】';
  return { block, matchedNames: picked.map((r) => r.name) };
}

function appendDnaBlockToMessages(messages, block) {
  if (!block || !Array.isArray(messages)) return;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== 'user') continue;
    if (typeof msg.content === 'string') msg.content = msg.content + '\n\n' + block;
    else if (Array.isArray(msg.content)) msg.content = msg.content.concat([{ type: 'text', text: block }]);
    else msg.content = block;
    return;
  }
  messages.push({ role: 'user', content: block });
}

