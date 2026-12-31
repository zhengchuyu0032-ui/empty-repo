/* ============================================================================
 * [MODULE 05] 零依赖 EPUB 3/2 导出器 & 全局 UI 事件绑定中心
 * ----------------------------------------------------------------------------
 * 【模块职责】
 * - 绑定书架、阅读器、目录抽屉、设置面板、角色/DNA/衣柜编辑弹窗、拖拽导入与滚动记忆事件。
 * - 内置纯浏览器零依赖 ZIP (Store + DeflateRaw + CRC32) 与标准 EPUB 3 + EPUB 2 (NCX) 打包导出器。
 *
 * 【AI 维护铁律】
 * - 任何新增弹窗必须使用 .modal-backdrop / .drawer-backdrop + .hidden 控制显隐，且 z-index 不得超过 .toast (10000)。
 * - 监听窗口滚动或拖拽时，判断主视图是否激活必须使用 $('#view-reader').classList.contains('active')
 *   或 $('#view-shelf').classList.contains('active')，严禁判断 .contains('hidden')！
 * ============================================================================ */
function bindEvents() {
  document.addEventListener('click', (e) => {
    const closeId = e.target.closest('[data-close]')?.dataset.close;
    if (closeId) {
      if (closeId === 'modal-gallery') stopGalleryAutoRefresh();
      if (closeId === 'modal-epub-export') cancelActiveEpubExport();
      $('#' + closeId)?.classList.add('hidden');
    }
    if (e.target.classList.contains('drawer-backdrop') || e.target.classList.contains('modal-backdrop')) {
      if (e.target.id === 'modal-gallery') stopGalleryAutoRefresh();
      if (e.target.id === 'modal-epub-export') cancelActiveEpubExport();
      e.target.classList.add('hidden');
    }
  });

  // 支持 Esc 键按视觉层级优先关闭最顶层打开的弹窗或抽屉
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const openOverlays = $$('.modal-backdrop:not(.hidden), .drawer-backdrop:not(.hidden)');
    if (!openOverlays.length) return;
    let topEl = openOverlays[0];
    let topZ = -1;
    for (const el of openOverlays) {
      const z = parseInt(window.getComputedStyle(el).zIndex, 10) || 60;
      if (z >= topZ) { topZ = z; topEl = el; }
    }
    if (topEl) {
      e.preventDefault();
      if (topEl.id === 'modal-gallery') stopGalleryAutoRefresh();
      if (topEl.id === 'modal-epub-export') cancelActiveEpubExport();
      topEl.classList.add('hidden');
    }
  });

  $('#btn-exit-st').addEventListener('click', () => window.parent?.postMessage?.({ type: 'TH_NR_CLOSE' }, '*'));
  $('#file-import-input').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    importNovelFile(f);
  });

  $('#shelf-hero')?.addEventListener('click', () => {
    const id = $('#shelf-hero')?.dataset.openBook;
    if (id) openBook(id);
  });
  $('#shelf-search')?.addEventListener('input', () => renderShelfBooks());
  $('#shelf-sort')?.addEventListener('change', (e) => {
    patchReaderConfig({ shelfSort: e.target.value || 'recent' });
    renderShelfBooks();
  });
  $('#btn-shelf-view-mode')?.addEventListener('click', () => {
    const next = (state.readerConfig?.shelfViewMode || 'grid') === 'grid' ? 'list' : 'grid';
    patchReaderConfig({ shelfViewMode: next });
    renderShelfBooks();
  });
  $$('[data-shelf-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchShelfTab(btn.dataset.shelfTab));
  });
  $('#book-grid').addEventListener('click', async (e) => {
    const menuId = e.target.closest('[data-book-menu]')?.dataset.bookMenu;
    if (menuId) {
      e.stopPropagation();
      openBookActionSheet(menuId);
      return;
    }
    const openId = e.target.closest('[data-open-book]')?.dataset.openBook;
    if (openId) openBook(openId);
  });
  $('#btn-sheet-pin')?.addEventListener('click', async () => {
    if (!_sheetBookId) return;
    const meta = await getBookMeta(_sheetBookId);
    meta.pinned = !meta.pinned;
    await saveBookMeta(meta);
    $('#modal-book-sheet').classList.add('hidden');
    showToast(meta.pinned ? '已置顶该书' : '已取消置顶');
    await loadBooks();
  });
  $('#btn-sheet-rename')?.addEventListener('click', async () => {
    if (!_sheetBookId) return;
    const meta = await getBookMeta(_sheetBookId);
    const nextTitle = window.prompt('输入新书名：', meta.title || '');
    if (!nextTitle || !nextTitle.trim()) return;
    meta.title = nextTitle.trim();
    await saveBookMeta(meta);
    $('#modal-book-sheet').classList.add('hidden');
    showToast('已更新书名');
    await loadBooks();
  });
  /* ===== 零依赖标准 EPUB 3 + EPUB 2 (NCX) 图文电子书导出器 ===== */
  let _epubCrcTable = null;
  function _crc32(bytes) {
    if (!_epubCrcTable) {
      _epubCrcTable = new Uint32Array(256);
      for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        _epubCrcTable[i] = c >>> 0;
      }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = _epubCrcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  async function _deflateRawBytes(rawBytes) {
    if (typeof CompressionStream === 'undefined') return null;
    try {
      const cs = new CompressionStream('deflate-raw');
      const writer = cs.writable.getWriter();
      writer.write(rawBytes);
      writer.close();
      const buf = await new Response(cs.readable).arrayBuffer();
      return new Uint8Array(buf);
    } catch { return null; }
  }

  async function buildZipStore(entries) {
    const enc = new TextEncoder();
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    const now = new Date();
    const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
    const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

    for (const ent of entries) {
      const nameBytes = enc.encode(ent.name);
      const rawBytes = ent.data instanceof Uint8Array ? ent.data : enc.encode(String(ent.data ?? ''));
      const crc = _crc32(rawBytes);
      const uncompLen = rawBytes.length;
      const shouldDeflate = ent.name !== 'mimetype' && /\.(?:xhtml|html|xml|opf|ncx|css|svg|txt)$/i.test(ent.name) && uncompLen > 128;
      let method = 0;
      let payloadBytes = rawBytes;
      if (shouldDeflate) {
        const comp = await _deflateRawBytes(rawBytes);
        if (comp && comp.length < uncompLen) {
          method = 8;
          payloadBytes = comp;
        }
      }
      const compLen = payloadBytes.length;

      const lh = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, method, true);
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, compLen, true);
      lv.setUint32(22, uncompLen, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);
      localParts.push(lh, payloadBytes);

      const ch = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, method, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, compLen, true);
      cv.setUint32(24, uncompLen, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);
      centralParts.push(ch);

      offset += lh.length + compLen;
    }

    let cdSize = 0;
    for (const p of centralParts) cdSize += p.length;
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, eocd], { type: 'application/epub+zip' });
  }

  function escapeXml(str) {
    return String(str ?? '')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function _sniffImageMimeAndExt(buf) {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { mediaType: 'image/png', ext: 'png', isCore: true };
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return { mediaType: 'image/jpeg', ext: 'jpg', isCore: true };
    }
    if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
      return { mediaType: 'image/gif', ext: 'gif', isCore: true };
    }
    return { mediaType: 'application/octet-stream', ext: 'bin', isCore: false };
  }

  async function fetchImageBytesForEpub(imageId, targetFormat = 'jpeg', signal = null) {
    if (!imageId) return null;
    const url = /^https?:\/\//i.test(imageId)
      ? ('/proxy/' + encodeURIComponent(imageId))
      : await getBlobUrl(imageId);
    if (!url) return null;
    const res = await _stFetch(url, signal ? { signal } : {});
    if (!res.ok) return null;
    const rawBlob = await res.blob();
    const rawBuf = new Uint8Array(await rawBlob.arrayBuffer());
    const sniffed = _sniffImageMimeAndExt(rawBuf);

    if (targetFormat === 'png' && sniffed.isCore) {
      return { bytes: rawBuf, mediaType: sniffed.mediaType, ext: sniffed.ext };
    }
    // Convert to standard EPUB core image (JPEG or PNG) via Canvas for universal reader compatibility
    const outMime = targetFormat === 'png' ? 'image/png' : 'image/jpeg';
    const outExt = targetFormat === 'png' ? 'png' : 'jpg';
    try {
      const bmpUrl = URL.createObjectURL(rawBlob);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = bmpUrl;
        });
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext('2d');
        if (outMime === 'image/jpeg') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        ctx.drawImage(img, 0, 0);
        const convBlob = await new Promise((resolve) => canvas.toBlob(resolve, outMime, outMime === 'image/jpeg' ? 0.90 : undefined));
        if (convBlob) {
          return { bytes: new Uint8Array(await convBlob.arrayBuffer()), mediaType: outMime, ext: outExt };
        }
      } finally {
        URL.revokeObjectURL(bmpUrl);
      }
    } catch {}
    if (sniffed.isCore) return { bytes: rawBuf, mediaType: sniffed.mediaType, ext: sniffed.ext };
    return null;
  }

  let _epubExportBookId = null;
  let _epubExportRunning = false;
  let _epubExportAbort = null;

  function cancelActiveEpubExport() {
    if (_epubExportAbort) {
      try { _epubExportAbort.abort(); } catch {}
      _epubExportAbort = null;
    }
  }

  async function openEpubExportModal(bookId) {
    if (!bookId) return;
    _epubExportBookId = bookId;
    const meta = await getBookMeta(bookId);
    const total = Math.max(1, Number(meta.chapterCount || 1));
    $('#modal-book-sheet')?.classList.add('hidden');
    $('#epub-modal-title').textContent = '📦 导出 EPUB · ' + (meta.title || '未命名小说');
    $('#epub-book-summary').textContent = '共 ' + total + ' 章 · 已生成插图 ' + (meta.totalIllustrations || 0) + ' 张（导出文件含封面、目录与段落内嵌插图）';
    const sEl = $('#epub-start-ch');
    const eEl = $('#epub-end-ch');
    if (sEl) { sEl.min = '1'; sEl.max = String(total); sEl.value = '1'; }
    if (eEl) { eEl.min = '1'; eEl.max = String(total); eEl.value = String(total); }
    $('#epub-progress-wrap')?.classList.add('hidden');
    if ($('#epub-progress-fill')) $('#epub-progress-fill').style.width = '0%';
    if ($('#btn-epub-do-export')) { $('#btn-epub-do-export').disabled = false; $('#btn-epub-do-export').textContent = '开始导出 .epub'; }
    $('#modal-epub-export').classList.remove('hidden');
  }

  async function exportBookAsEpub() {
    if (!_epubExportBookId || _epubExportRunning) return;
    _epubExportRunning = true;
    _epubExportAbort = new AbortController();
    const expSignal = _epubExportAbort.signal;
    const btn = $('#btn-epub-do-export');
    const pWrap = $('#epub-progress-wrap');
    const pFill = $('#epub-progress-fill');
    const pText = $('#epub-progress-text');
    if (btn) { btn.disabled = true; btn.textContent = '正在打包...'; }
    if (pWrap) pWrap.classList.remove('hidden');

    const setProg = (pct, msg) => {
      if (pFill) pFill.style.width = Math.max(0, Math.min(100, Math.round(pct))) + '%';
      if (pText) pText.textContent = msg;
    };

    try {
      const meta = await getBookMeta(_epubExportBookId);
      const totalCh = Math.max(1, Number(meta.chapterCount || 1));
      let s1 = Math.max(1, Math.min(totalCh, parseInt($('#epub-start-ch')?.value, 10) || 1));
      let e1 = Math.max(1, Math.min(totalCh, parseInt($('#epub-end-ch')?.value, 10) || totalCh));
      if (s1 > e1) { const t = s1; s1 = e1; e1 = t; }
      const imgFmt = $('#epub-img-format')?.value || 'jpeg';
      const showCap = Boolean($('#epub-include-caption')?.checked);

      const contentList = await _loadBookContent(meta.id);
      const artMap = await _loadBookArt(meta.id);

      const zipEntries = [];
      // 1. mimetype MUST be first & uncompressed per EPUB spec
      zipEntries.push({ name: 'mimetype', data: 'application/epub+zip' });
      // 2. META-INF/container.xml
      zipEntries.push({
        name: 'META-INF/container.xml',
        data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n' +
          '  <rootfiles>\n' +
          '    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>\n' +
          '  </rootfiles>\n' +
          '</container>',
      });
      // 3. OEBPS/style.css
      zipEntries.push({
        name: 'OEBPS/style.css',
        data: 'body { font-family: "Noto Serif SC", "Songti SC", serif; line-height: 1.8; margin: 1em; color: #222; }\n' +
          'h1.ch-title { font-size: 1.35em; line-height: 1.4; margin: 0 0 1em; text-align: left; }\n' +
          'p { text-indent: 2em; margin: 0.65em 0; }\n' +
          'figure.ill { margin: 1.1em 0; padding: 0; text-align: center; page-break-inside: avoid; }\n' +
          'figure.ill img { max-width: 100%; height: auto; display: block; margin: 0 auto; border-radius: 6px; }\n' +
          'figure.ill figcaption { font-size: 0.82em; color: #666; margin-top: 0.45em; text-indent: 0; }\n' +
          '.cover-wrap { text-align: center; margin: 0; padding: 0; }\n' +
          '.cover-wrap img { max-width: 100%; max-height: 95vh; height: auto; }\n',
      });

      const manifestItems = [
        '<item id="css" href="style.css" media-type="text/css"/>',
        '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
        '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
      ];
      const spineItems = [];
      const navPoints = [];
      const imgFileCache = new Map();
      let imgSeq = 0;

      // Resolve cover image (explicit coverImageId or first available illustration)
      setProg(4, '正在处理书籍封面...');
      let coverSourceId = meta.coverImageId || '';
      if (!coverSourceId) {
        for (let i = s1 - 1; i <= e1 - 1; i++) {
          const hit = (artMap[String(i)]?.illustrations || []).find((x) => x?.imageId && x.status !== 'error');
          if (hit) { coverSourceId = hit.imageId; break; }
        }
      }
      let coverMetaXml = '';
      if (coverSourceId) {
        try {
          const cImg = await fetchImageBytesForEpub(coverSourceId, imgFmt, expSignal);
          if (cImg) {
            const coverHref = 'images/cover.' + cImg.ext;
            zipEntries.push({ name: 'OEBPS/' + coverHref, data: cImg.bytes });
            manifestItems.push('<item id="cover-img" href="' + coverHref + '" media-type="' + cImg.mediaType + '" properties="cover-image"/>');
            manifestItems.push('<item id="cover-page" href="cover.xhtml" media-type="application/xhtml+xml"/>');
            spineItems.push('<itemref idref="cover-page"/>');
            imgFileCache.set(coverSourceId, coverHref);
            coverMetaXml = '    <meta name="cover" content="cover-img"/>\n';
            zipEntries.push({
              name: 'OEBPS/cover.xhtml',
              data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
                '<!DOCTYPE html>\n' +
                '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">\n' +
                '<head><title>封面</title><link rel="stylesheet" type="text/css" href="style.css"/></head>\n' +
                '<body><div class="cover-wrap"><img src="' + coverHref + '" alt="' + escapeXml(meta.title || '封面') + '"/></div></body>\n' +
                '</html>',
            });
          }
        } catch {}
      }

      // Build chapters & embed illustrations
      const chCountTarget = e1 - s1 + 1;
      let embeddedImgCount = 0;
      let skippedEmptyCh = 0;

      for (let idx = s1 - 1; idx <= e1 - 1; idx++) {
        if (expSignal.aborted || $('#modal-epub-export')?.classList.contains('hidden')) {
          const abortErr = new Error('已取消 EPUB 导出');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        const doneCh = idx - (s1 - 1) + 1;
        setProg(8 + (doneCh / Math.max(1, chCountTarget)) * 82, '正在打包第 ' + (idx + 1) + ' 章（' + doneCh + '/' + chCountTarget + '）· 已内嵌 ' + embeddedImgCount + ' 张插图...');
        const base = contentList[idx] || { index: idx, title: '第 ' + (idx + 1) + ' 章', paragraphs: [] };
        const paras = Array.isArray(base.paragraphs) ? base.paragraphs : [];
        const art = artMap[String(idx)] || {};
        const ills = (art.illustrations || []).filter((x) => x && x.imageId && x.status !== 'error');

        if (!paras.length && !ills.length) {
          skippedEmptyCh++;
          continue;
        }

        const illsByPara = new Map();
        for (const ill of ills) {
          const pIdx = Math.max(0, Math.min(Math.max(0, paras.length - 1), Number(ill.paragraphIndex ?? 0)));
          if (!illsByPara.has(pIdx)) illsByPara.set(pIdx, []);
          illsByPara.get(pIdx).push(ill);
        }

        const bodyParts = [];
        const chTitle = base.title || ('第 ' + (idx + 1) + ' 章');
        bodyParts.push('<h1 class="ch-title">' + escapeXml(chTitle) + '</h1>');

        const renderIllFigure = async (ill) => {
          if (expSignal.aborted) return '';
          let href = imgFileCache.get(ill.imageId);
          if (!href) {
            try {
              const imgObj = await fetchImageBytesForEpub(ill.imageId, imgFmt, expSignal);
              if (imgObj) {
                imgSeq++;
                href = 'images/img_' + String(imgSeq).padStart(4, '0') + '.' + imgObj.ext;
                zipEntries.push({ name: 'OEBPS/' + href, data: imgObj.bytes });
                manifestItems.push('<item id="img_' + imgSeq + '" href="' + href + '" media-type="' + imgObj.mediaType + '"/>');
                imgFileCache.set(ill.imageId, href);
                embeddedImgCount++;
              }
            } catch {}
          }
          if (!href) return '';
          const cap = showCap && ill.title ? ('<figcaption>' + escapeXml(ill.title) + '</figcaption>') : '';
          return '<figure class="ill"><img src="' + href + '" alt="' + escapeXml(ill.title || '插图') + '"/>' + cap + '</figure>';
        };

        if (paras.length) {
          for (let pi = 0; pi < paras.length; pi++) {
            const pText = String(paras[pi] || '').trim();
            if (pText) bodyParts.push('<p>' + escapeXml(pText) + '</p>');
            const attached = illsByPara.get(pi) || [];
            for (const ill of attached) {
              const fig = await renderIllFigure(ill);
              if (fig) bodyParts.push(fig);
            }
          }
        } else {
          for (const ill of ills) {
            const fig = await renderIllFigure(ill);
            if (fig) bodyParts.push(fig);
          }
        }

        const chFile = 'ch_' + String(idx + 1).padStart(4, '0') + '.xhtml';
        const chId = 'ch_' + (idx + 1);
        zipEntries.push({
          name: 'OEBPS/' + chFile,
          data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
            '<!DOCTYPE html>\n' +
            '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">\n' +
            '<head><title>' + escapeXml(chTitle) + '</title><link rel="stylesheet" type="text/css" href="style.css"/></head>\n' +
            '<body>\n' + bodyParts.join('\n') + '\n</body>\n' +
            '</html>',
        });
        manifestItems.push('<item id="' + chId + '" href="' + chFile + '" media-type="application/xhtml+xml"/>');
        spineItems.push('<itemref idref="' + chId + '"/>');
        navPoints.push({ id: chId, href: chFile, title: chTitle });
      }

      if (!navPoints.length) {
        throw new Error('所选章节均未缓存正文，请先阅读或缓存章节后再导出');
      }

      setProg(93, '正在生成 EPUB 目录与元数据...');
      const uid = 'urn:uuid:nr-' + String(meta.id || Date.now());
      const bookTitle = meta.title || '未命名小说';
      const bookAuthor = meta.author || '智绘小说阅读器';
      const modIso = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

      // OEBPS/nav.xhtml (EPUB 3)
      zipEntries.push({
        name: 'OEBPS/nav.xhtml',
        data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<!DOCTYPE html>\n' +
          '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">\n' +
          '<head><title>目录</title><link rel="stylesheet" type="text/css" href="style.css"/></head>\n' +
          '<body><nav epub:type="toc" id="toc"><h1>目录</h1><ol>\n' +
          navPoints.map((n) => '  <li><a href="' + n.href + '">' + escapeXml(n.title) + '</a></li>').join('\n') +
          '\n</ol></nav></body>\n</html>',
      });

      // OEBPS/toc.ncx (EPUB 2 backward-compat)
      zipEntries.push({
        name: 'OEBPS/toc.ncx',
        data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">\n' +
          '  <head><meta name="dtb:uid" content="' + escapeXml(uid) + '"/><meta name="dtb:depth" content="1"/></head>\n' +
          '  <docTitle><text>' + escapeXml(bookTitle) + '</text></docTitle>\n' +
          '  <navMap>\n' +
          navPoints.map((n, i) => '    <navPoint id="np_' + (i + 1) + '" playOrder="' + (i + 1) + '"><navLabel><text>' + escapeXml(n.title) + '</text></navLabel><content src="' + n.href + '"/></navPoint>').join('\n') +
          '\n  </navMap>\n</ncx>',
      });

      // OEBPS/content.opf
      zipEntries.push({
        name: 'OEBPS/content.opf',
        data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="BookId" xml:lang="zh-CN">\n' +
          '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n' +
          '    <dc:identifier id="BookId">' + escapeXml(uid) + '</dc:identifier>\n' +
          '    <dc:title>' + escapeXml(bookTitle) + '</dc:title>\n' +
          '    <dc:creator>' + escapeXml(bookAuthor) + '</dc:creator>\n' +
          '    <dc:language>zh-CN</dc:language>\n' +
          '    <meta property="dcterms:modified">' + modIso + '</meta>\n' +
          coverMetaXml +
          '  </metadata>\n' +
          '  <manifest>\n    ' + manifestItems.join('\n    ') + '\n  </manifest>\n' +
          '  <spine toc="ncx">\n    ' + spineItems.join('\n    ') + '\n  </spine>\n' +
          '</package>',
      });

      setProg(97, '正在封装 .epub 文件...');
      const epubBlob = await buildZipStore(zipEntries);
      const safeName = bookTitle.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'book';
      const rangeSuffix = (s1 === 1 && e1 === totalCh) ? '' : ('_第' + s1 + '-' + e1 + '章');
      const dlUrl = URL.createObjectURL(epubBlob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = safeName + rangeSuffix + '.epub';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(dlUrl), 10000);

      const sizeMb = (epubBlob.size / (1024 * 1024)).toFixed(2);
      setProg(100, '导出完成！共 ' + navPoints.length + ' 章 · ' + embeddedImgCount + ' 张插图（' + sizeMb + ' MB）');
      showToast('EPUB 导出成功：' + navPoints.length + ' 章 · ' + embeddedImgCount + ' 张图（' + sizeMb + ' MB）' + (skippedEmptyCh ? ('，跳过未缓存 ' + skippedEmptyCh + ' 章') : ''), 4200);
      setTimeout(() => $('#modal-epub-export')?.classList.add('hidden'), 900);
    } catch (err) {
      if (err?.name === 'AbortError') {
        setProg(0, '已取消导出');
        showToast('已取消 EPUB 导出', 2200);
      } else {
        setProg(0, '导出失败：' + (err?.message || err));
        showToast('导出 EPUB 失败：' + (err?.message || err), 4000);
      }
    } finally {
      _epubExportRunning = false;
      _epubExportAbort = null;
      if (btn) { btn.disabled = false; btn.textContent = '开始导出 .epub'; }
    }
  }

  $('#btn-sheet-epub')?.addEventListener('click', async () => {
    if (!_sheetBookId) return;
    await openEpubExportModal(_sheetBookId);
  });
  $('#btn-epub-do-export')?.addEventListener('click', exportBookAsEpub);

  let _coverPickerBookId = null;

  async function openBookCoverPicker(bookId) {
    if (!bookId) return;
    _coverPickerBookId = bookId;
    const meta = await getBookMeta(bookId);
    const artMap = await _loadBookArt(meta.id);
    const seen = new Set();
    const items = [];
    for (const k of Object.keys(artMap || {}).sort((a, c) => Number(a) - Number(c))) {
      const chNum = Number(k) + 1;
      for (const ill of artMap[k]?.illustrations || []) {
        if (!ill || ill.status === 'error') continue;
        const ids = collectIllImageIds(ill);
        for (let vi = 0; vi < ids.length; vi++) {
          const imgId = ids[vi];
          if (!imgId || seen.has(imgId)) continue;
          seen.add(imgId);
          items.push({
            imageId: imgId,
            caption: '第' + chNum + '章 · ' + (ill.title || '插图') + (ids.length > 1 ? (' (v' + (vi + 1) + ')') : ''),
          });
        }
      }
    }
    if (!items.length) {
      showToast('这本书还没有已生成的插图，先去画几张吧', 2500);
      return;
    }
    $('#modal-book-sheet')?.classList.add('hidden');
    $('#cover-picker-title').textContent = '选择封面 · ' + (meta.title || '') + '（共 ' + items.length + ' 张）';
    const grid = $('#cover-picker-grid');
    grid.innerHTML = '<div style="grid-column:1/-1;padding:24px;text-align:center;color:var(--ink-muted);">正在加载本书画廊...</div>';
    $('#modal-cover-picker').classList.remove('hidden');

    const resolved = await Promise.all(items.map(async (it) => ({
      ...it,
      url: await getBlobUrl(it.imageId),
    })));
    const curCover = meta.coverImageId || '';
    grid.innerHTML = resolved.map((it) => {
      const isActive = it.imageId === curCover;
      return '<button type="button" class="cover-pick-card' + (isActive ? ' active' : '') + '" data-pick-cover="' + escapeHtml(it.imageId) + '">' +
        (isActive ? '<span class="cover-pick-badge">当前封面</span>' : '') +
        '<img src="' + escapeHtml(it.url) + '" alt="' + escapeHtml(it.caption) + '" loading="lazy" />' +
        '<div class="cover-pick-cap">' + escapeHtml(it.caption) + '</div>' +
      '</button>';
    }).join('');
  }

  $('#cover-picker-grid')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-pick-cover]');
    if (!btn || !_coverPickerBookId) return;
    const imgId = btn.dataset.pickCover;
    const meta = await getBookMeta(_coverPickerBookId);
    meta.coverImageId = imgId;
    _bookAutoCoverCache.delete(meta.id);
    await saveBookMeta(meta);
    $('#modal-cover-picker').classList.add('hidden');
    showToast('已设为本书封面', 2200);
    await loadBooks();
  });

  $('#btn-cover-picker-reset')?.addEventListener('click', async () => {
    if (!_coverPickerBookId) return;
    const meta = await getBookMeta(_coverPickerBookId);
    meta.coverImageId = '';
    _bookAutoCoverCache.delete(meta.id);
    await saveBookMeta(meta);
    $('#modal-cover-picker').classList.add('hidden');
    showToast('已恢复默认封面', 2200);
    await loadBooks();
  });

  $('#btn-sheet-cover')?.addEventListener('click', async () => {
    if (!_sheetBookId) return;
    await openBookCoverPicker(_sheetBookId);
  });
  $('#btn-sheet-del')?.addEventListener('click', async () => {
    if (!_sheetBookId) return;
    if (!confirm('确定删除这本书及其所有插图吗？')) return;
    const targetId = _sheetBookId;
    $('#modal-book-sheet').classList.add('hidden');
    await deleteBook(targetId);
    _bookAutoCoverCache.delete(targetId);
    showToast('已删除书籍');
    await loadBooks();
  });

  $('#btn-back-shelf').addEventListener('click', () => { switchView('view-shelf'); loadBooks(); });
  $('#btn-prev-ch').addEventListener('click', () => openChapter(state.currentChapterIdx - 1));
  $('#btn-end-prev').addEventListener('click', () => openChapter(state.currentChapterIdx - 1));
  $('#btn-next-ch').addEventListener('click', () => openChapter(state.currentChapterIdx + 1));
  $('#btn-end-next').addEventListener('click', () => openChapter(state.currentChapterIdx + 1));

  $('#btn-open-toc').addEventListener('click', () => {
    renderToc($('#toc-search').value);
    $('#drawer-toc').classList.remove('hidden');
    requestAnimationFrame(() => {
      $('#toc-list .toc-item.active')?.scrollIntoView({ block: 'center' });
    });
  });
  $('#toc-search').addEventListener('input', (e) => renderToc(e.target.value));
  $('#toc-list').addEventListener('click', (e) => {
    const idx = e.target.closest('[data-jump-ch]')?.dataset.jumpCh;
    if (idx != null) {
      $('#drawer-toc').classList.add('hidden');
      if (typeof _tocCacheRunning !== 'undefined' && !_tocCacheRunning) {
        $('#toc-cache-panel')?.classList.add('hidden');
      }
      openChapter(Number(idx));
    }
  });

  $('#chapter-body').addEventListener('click', (e) => {
    const prevId = e.target.closest('[data-ill-ver-prev]')?.dataset.illVerPrev;
    if (prevId) {
      e.stopPropagation();
      switchIllVersion(prevId, -1);
      return;
    }
    const nextId = e.target.closest('[data-ill-ver-next]')?.dataset.illVerNext;
    if (nextId) {
      e.stopPropagation();
      switchIllVersion(nextId, 1);
      return;
    }
    const retryId = e.target.closest('[data-retry-ill]')?.dataset.retryIll;
    if (retryId) {
      e.stopPropagation();
      retrySingleIllustration(retryId);
      return;
    }
    const lbId = e.target.closest('[data-open-lb]')?.dataset.openLb;
    if (lbId) openLightbox(lbId);
  });

  let lastTap = 0, lx = 0, ly = 0;
  $('#reader-article').addEventListener('click', (e) => {
    if (e.target.closest('img, button, a, figure, input, textarea, select')) return;
    const now = Date.now();
    if (now - lastTap < 340 && Math.abs(e.clientX - lx) < 40 && Math.abs(e.clientY - ly) < 40) {
      lastTap = 0;
      window.getSelection?.()?.removeAllRanges?.();
      openIllustrateModal();
      return;
    }
    lastTap = now; lx = e.clientX; ly = e.clientY;
  });

  $$('[data-dbl-tab]').forEach((b) => b.addEventListener('click', () => switchDblTab(b.dataset.dblTab)));
  $('#btn-confirm-illustrate').addEventListener('click', startChapterIllustration);
  $('#btn-confirm-design').addEventListener('click', startCharacterDesign);
  $('#btn-goto-charlib').addEventListener('click', () => {
    $('#modal-illustrate').classList.add('hidden');
    openCharsModal();
  });
  $('#btn-cancel-gen').addEventListener('click', () => {
    const tgt = state.genTarget;
    state.genAbort?.abort();
    $('#gen-banner')?.classList.add('hidden');
    if (tgt && tgt.bookId != null && tgt.chIdx != null) {
      const prefix = tgt.bookId + ':' + tgt.chIdx + ':';
      for (const k of Array.from(_liveImgStatusMap.keys())) {
        if (k.startsWith(prefix)) _liveImgStatusMap.delete(k);
      }
      if (state.currentBook?.id === tgt.bookId && state.currentChapterIdx === tgt.chIdx) {
        renderChapterBody().catch(() => {});
      }
    }
    showToast('已停止本章配图', 2200);
  });

  const syncLbSizePresetFromInputs = () => {
    const sel = $('#lb-size-preset');
    const w = Number($('#lb-width-override')?.value);
    const h = Number($('#lb-height-override')?.value);
    if (!sel || !Number.isFinite(w) || !Number.isFinite(h)) return;
    const key = `${w}x${h}`;
    const hasOpt = Array.from(sel.options).some((o) => o.value === key);
    sel.value = hasOpt ? key : 'custom';
  };
  $('#lb-size-preset')?.addEventListener('change', (e) => {
    const val = String(e.target?.value || 'follow');
    if (val === 'follow') {
      const ill = state.lightboxIll;
      const m = ill?.genMeta || {};
      if ($('#lb-width-override')) $('#lb-width-override').value = Number(m.width || ill?.size?.width || 832);
      if ($('#lb-height-override')) $('#lb-height-override').value = Number(m.height || ill?.size?.height || 1216);
      return;
    }
    const mm = val.match(/^(\d+)x(\d+)$/);
    if (mm) {
      if ($('#lb-width-override')) $('#lb-width-override').value = Number(mm[1]);
      if ($('#lb-height-override')) $('#lb-height-override').value = Number(mm[2]);
    }
  });
  $('#lb-width-override')?.addEventListener('input', syncLbSizePresetFromInputs);
  $('#lb-height-override')?.addEventListener('input', syncLbSizePresetFromInputs);
  $('#btn-lb-size-swap')?.addEventListener('click', () => {
    const wEl = $('#lb-width-override');
    const hEl = $('#lb-height-override');
    if (!wEl || !hEl) return;
    const tmp = wEl.value;
    wEl.value = hEl.value;
    hEl.value = tmp;
    syncLbSizePresetFromInputs();
  });
  $('#btn-lb-regen').addEventListener('click', regenerateLightbox);
  $('#btn-lb-delete').addEventListener('click', deleteLightbox);

  const openSettings = () => { renderStSyncUI(); $('#drawer-settings').classList.remove('hidden'); };
  $('#btn-shelf-settings').addEventListener('click', openSettings);
  $('#btn-reader-settings').addEventListener('click', openSettings);
  $('#btn-refresh-st').addEventListener('click', () => { renderStSyncUI(); showToast('已刷新智绘姬配置'); });

  $$('.swatch').forEach((b) => b.addEventListener('click', () => patchReaderConfig({ theme: b.dataset.themePick })));
  $('#btn-font-dec').addEventListener('click', () => patchReaderConfig({ fontSize: Math.max(14, Number(state.readerConfig.fontSize || 18) - 1) }));
  $('#btn-font-inc').addEventListener('click', () => patchReaderConfig({ fontSize: Math.min(28, Number(state.readerConfig.fontSize || 18) + 1) }));
  $('#btn-lh-dec').addEventListener('click', () => patchReaderConfig({ lineHeight: Math.max(1.4, Number((Number(state.readerConfig.lineHeight || 1.85) - 0.1).toFixed(2))) }));
  $('#btn-lh-inc').addEventListener('click', () => patchReaderConfig({ lineHeight: Math.min(2.4, Number((Number(state.readerConfig.lineHeight || 1.85) + 0.1).toFixed(2))) }));
  $('#cfg-fontFamily')?.addEventListener('change', (e) => patchReaderConfig({ fontFamily: e.target.value || 'system' }));

  for (const id of ['mode', 'contextProfile', 'llmProfile', 'yushe', 'worker']) {
    $('#cfg-' + id).addEventListener('change', (e) => patchReaderConfig({ [id]: e.target.value }));
  }
  $('#cfg-maxFloorChars').addEventListener('change', (e) => {
    const raw = Math.max(0, Math.floor(Number(e.target.value) || 0));
    let val = raw;
    if (raw > 0 && raw < 1000) {
      val = 1000;
      showToast('拆楼字数最低为 1000 字（填 0 表示不拆楼）', 2200);
    }
    e.target.value = String(val);
    patchReaderConfig({ maxFloorChars: val });
  });
  $('#cfg-historyDepth').addEventListener('change', (e) => patchReaderConfig({ historyDepth: e.target.value === '' ? '' : Number(e.target.value) }));
  $('#cfg-useStCharacters').addEventListener('change', (e) => patchReaderConfig({ useStCharacters: e.target.checked }));
  async function updateBookDnaPref(patch) {
    patchReaderConfig(patch);
    if (state.currentBook) {
      state.currentBook.dnaPrefs = { ...(state.currentBook.dnaPrefs || {}), ...patch };
      try { await saveBookMeta(state.currentBook); } catch {}
    }
  }
  $('#cfg-dnaEnabled')?.addEventListener('change', (e) => updateBookDnaPref({ dnaEnabled: e.target.checked }));
  $('#cfg-dnaPreset')?.addEventListener('change', (e) => {
    updateBookDnaPref({ dnaPreset: e.target.value || 'follow' });
    try { renderStSyncUI(); } catch {}
  });
  $('#cfg-dnaAutoExtract')?.addEventListener('change', (e) => {
    updateBookDnaPref({ dnaAutoExtract: e.target.checked });
  });
  $('#cfg-dnaOutfitWardrobe')?.addEventListener('change', (e) => {
    updateBookDnaPref({ dnaOutfitWardrobe: e.target.checked });
  });
  $('#cfg-dnaExtractEvery')?.addEventListener('input', (e) => {
    const n = Math.max(1, Math.min(20, parseInt(e.target.value, 10) || 1));
    if ($('#cfg-dnaExtractEvery-val')) {
      $('#cfg-dnaExtractEvery-val').textContent = n <= 1
        ? '每次 1 章（逐章提取）'
        : ('每次合并 ' + n + ' 章（如第 1–' + n + '、' + (1 + n) + '–' + (n * 2) + ' 章，不漏章）');
    }
  });
  $('#cfg-dnaExtractEvery')?.addEventListener('change', (e) => {
    const n = Math.max(1, Math.min(20, parseInt(e.target.value, 10) || 1));
    updateBookDnaPref({ dnaExtractEvery: n });
    updateExtractDnaBtnLabel();
  });
  $('#cfg-dnaScope')?.addEventListener('change', (e) => updateBookDnaPref({ dnaScope: e.target.value || 'all' }));
  $('#cfg-dnaUseRanobe')?.addEventListener('change', (e) => updateBookDnaPref({ dnaUseRanobe: e.target.checked }));
  $('#btn-settings-open-dna')?.addEventListener('click', openNativeDnaPanel);
  $('#btn-open-dna-panel')?.addEventListener('click', openNativeDnaPanel);

  $('#btn-extract-ch-dna')?.addEventListener('click', async () => {
    const book = state.currentBook;
    const ch = state.currentChapter;
    const chIdx = state.currentChapterIdx;
    if (!book || !ch) { showToast('请先打开一章小说正文', 2500); return; }
    const btn = $('#btn-extract-ch-dna');
    const everyN = getEffectiveDnaPrefs(book).dnaExtractEvery || 1;
    btn.disabled = true;
    const useTopBanner = !state.genAbort;
    const banner = $('#gen-banner');
    const bannerText = $('#gen-banner-text');
    const fill = $('#gen-progress-fill');
    if (useTopBanner && banner && bannerText) {
      banner.classList.remove('hidden');
      bannerText.textContent = '🧬 正在准备提取第 ' + (chIdx + 1) + ' 章起角色 DNA 档案...';
      if (fill) fill.style.width = '20%';
    }
    try {
      const effective = resolveEffectiveConfig(state.readerConfig);
      const batchChs = await buildDnaBatchForChapter(book, chIdx, everyN, false);
      const rangeLabel = batchChs.length > 1
        ? ('第 ' + (batchChs[0].index + 1) + '–' + (batchChs[batchChs.length - 1].index + 1) + ' 章')
        : ('第 ' + (chIdx + 1) + ' 章');
      btn.textContent = '🧬 提取中 (' + rangeLabel + ')...';
      if (useTopBanner && bannerText) {
        const dnaPresetTag = getDnaPresetInfo(getDnaRaw(), book).activeName;
        bannerText.textContent = '🧬 正在提取 ' + rangeLabel + ' 角色 DNA 档案 [' + dnaPresetTag + ']...';
        if (fill) fill.style.width = '55%';
      }
      const res = await extractChapterDna({ book, chapter: ch, chapters: batchChs, effectiveConfig: effective });
      if (res.parsedCount > 0) {
        const doneIdxs = (res.coveredIndices && res.coveredIndices.length) ? res.coveredIndices : [chIdx];
        await markChaptersDnaExtracted(book.id, doneIdxs);
        if (doneIdxs.includes(chIdx)) ch.dnaExtracted = true;
      }
      await renderBookDnaList();
      showToast((res.added === 0 && res.updated === 0 && res.rawLen > 0)
        ? ('LLM 已回复（' + res.rawLen + '字）但未识别出新角色，可查看控制台原文')
        : (rangeLabel + ' DNA 提取完成：新增 ' + res.added + ' · 更新 ' + res.updated + '（共 ' + res.total + ' 人）'), 4000);
    } catch (err) {
      showToast('提取 DNA 失败：' + (err?.message || err), 4500);
    } finally {
      btn.disabled = false;
      updateExtractDnaBtnLabel(book);
      if (useTopBanner && !state.genAbort && banner) {
        if (fill) fill.style.width = '100%';
        setTimeout(() => { if (!state.genAbort) banner.classList.add('hidden'); }, 600);
      }
    }
  });

  $('#rename-char-pick')?.addEventListener('change', (e) => {
    const v = String(e.target.value || '').trim();
    if (v && $('#rename-from')) {
      $('#rename-from').value = v;
      updateRenamePreviewHint();
    }
  });
  let _renameHintTimer = null;
  $('#rename-from')?.addEventListener('input', () => {
    clearTimeout(_renameHintTimer);
    _renameHintTimer = setTimeout(updateRenamePreviewHint, 200);
  });
  $('#btn-apply-rename')?.addEventListener('click', async () => {
    const fromName = String($('#rename-from')?.value || '').trim();
    const toName = String($('#rename-to')?.value || '').trim();
    const syncDna = $('#rename-sync-dna') ? $('#rename-sync-dna').checked : true;
    const btn = $('#btn-apply-rename');
    btn.disabled = true;
    btn.textContent = '替换中...';
    try {
      const res = await applyBookNameReplace(fromName, toName, syncDna, false);
      if ($('#rename-from')) $('#rename-from').value = '';
      if ($('#rename-to')) $('#rename-to').value = '';
      if ($('#rename-char-pick')) $('#rename-char-pick').value = '';
      showToast('已将「' + fromName + '」替换为「' + toName + '」：共 ' + res.totalHits + ' 处（' + res.chHits + ' 章）', 4000);
    } catch (err) {
      showToast('替换失败：' + (err?.message || err), 4000);
    } finally {
      btn.disabled = false;
      btn.textContent = '全书替换';
    }
  });
  $('#btn-undo-rename')?.addEventListener('click', async () => {
    const hist = state.currentBook?.nameReplacements || [];
    if (!hist.length) return;
    const last = hist[hist.length - 1];
    const btn = $('#btn-undo-rename');
    btn.disabled = true;
    btn.textContent = '撤销中...';
    try {
      const res = await applyBookNameReplace(last.to, last.from, true, true);
      showToast('已撤销：恢复「' + last.from + '」（共 ' + res.totalHits + ' 处）', 3500);
    } catch (err) {
      showToast('撤销失败：' + (err?.message || err), 4000);
    } finally {
      btn.disabled = false;
    }
  });

  $('#btn-export-book-dna')?.addEventListener('click', async () => {
    const book = state.currentBook;
    if (!book) return;
    const dna = await loadBookDna(book.id);
    const entries = dna.entries || {};
    const cnt = Object.keys(entries).length;
    if (!cnt) { showToast('本书还没有 DNA 档案可导出', 2500); return; }
    const payload = { type: 'st-chatu8-dna', version: '3.4.6', card: book.title, entries };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (book.title || 'book') + '_DNA档案.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    showToast('已导出 ' + cnt + ' 条本书 DNA 档案（可直接导入原版 DNA 档案库）', 3500);
  });

  $('#book-dna-list')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-dna-act]');
    if (!btn || !state.currentBook) return;
    const act = btn.dataset.dnaAct;
    const name = btn.dataset.dnaName;
    const dna = await loadBookDna(state.currentBook.id);
    const rec = dna.entries?.[name];
    if (!rec) return;
    if (act === 'edit') {
      await openDnaEditModal(name);
    } else if (act === 'setcur') {
      await setBookDnaCurrentForm(state.currentBook.id, name);
      await renderBookDnaList();
      showToast('已将「' + name + '」设为当前形态', 2500);
    } else if (act === 'rollback') {
      const hist = Array.isArray(rec._history) ? rec._history : [];
      if (!hist.length) return;
      const snap = hist.pop();
      const restored = {
        ...snap,
        '姓名': name,
        _locked: rec._locked,
        _forceSend: rec._forceSend,
        _manualAliases: rec._manualAliases,
        _outfits: rec._outfits,
        _history: hist,
        _updatedAt: new Date().toISOString(),
      };
      delete restored._savedAt;
      delete restored._label;
      dna.entries[name] = restored;
      await saveBookDna(state.currentBook.id, dna);
      await renderBookDnaList();
      showToast('已回滚「' + name + '」到上一版本', 2500);
    } else if (act === 'outfit-edit') {
      const oi = parseInt(btn.dataset.outfitIdx, 10);
      if (Number.isFinite(oi)) await openWardrobeEditModal(name, oi);
    } else if (act === 'outfit-add') {
      await openWardrobeEditModal(name, -1);
    } else if (act === 'outfit-del') {
      const oi = parseInt(btn.dataset.outfitIdx, 10);
      if (Number.isFinite(oi) && Array.isArray(rec._outfits) && rec._outfits[oi]) {
        const removed = rec._outfits.splice(oi, 1)[0];
        await saveBookDna(state.currentBook.id, dna);
        await renderBookDnaList();
        showToast('已移除套装「' + (removed?.label || '') + '」', 2200);
      }
    } else if (act === 'lock') {
      rec._locked = !rec._locked;
      await saveBookDna(state.currentBook.id, dna);
      await renderBookDnaList();
    } else if (act === 'force') {
      rec._forceSend = !rec._forceSend;
      await saveBookDna(state.currentBook.id, dna);
      await renderBookDnaList();
    } else if (act === 'alias-del') {
      const targetAlias = btn.dataset.dnaAlias;
      const curList = dnaAliasSplit(rec['别称'], true).filter((a) => a !== targetAlias);
      rec['别称'] = curList.join('、');
      if (Array.isArray(rec._manualAliases)) {
        rec._manualAliases = rec._manualAliases.filter((a) => a !== targetAlias);
      }
      rec._updatedAt = new Date().toISOString();
      await saveBookDna(state.currentBook.id, dna);
      await renderBookDnaList();
      showToast('已移除别称：' + targetAlias, 1800);
    } else if (act === 'alias-allow') {
      const targetAlias = btn.dataset.dnaAlias;
      const nextManual = new Set(Array.isArray(rec._manualAliases) ? rec._manualAliases : []);
      nextManual.add(targetAlias);
      rec._manualAliases = [...nextManual];
      rec._updatedAt = new Date().toISOString();
      await saveBookDna(state.currentBook.id, dna);
      await renderBookDnaList();
      showToast('已为「' + name + '」放行别称：' + targetAlias, 2200);
    } else if (act === 'alias-add') {
      const parent = btn.parentElement;
      if (!parent) return;
      const existingBox = parent.querySelector('.dna-inline-alias-box');
      if (existingBox) { existingBox.querySelector('input')?.focus(); return; }
      const wrap = document.createElement('span');
      wrap.className = 'dna-inline-alias-box';
      wrap.style.cssText = 'display:inline-flex;align-items:center;gap:4px;margin:2px 0;vertical-align:middle;';
      wrap.innerHTML = '<input type="text" placeholder="输入别称(顿号/逗号分隔)" style="width:138px;padding:2px 6px;font-size:11.5px;border:1px solid var(--accent);border-radius:6px;background:var(--bg);color:var(--ink);" />' +
        '<button type="button" data-inline-ok="1" style="padding:2px 8px;font-size:11px;border-radius:6px;border:none;background:var(--accent);color:#fff;cursor:pointer;">添加</button>' +
        '<button type="button" data-inline-cancel="1" style="padding:2px 6px;font-size:11px;border-radius:6px;border:1px solid var(--border);background:transparent;color:var(--ink-muted);cursor:pointer;">取消</button>';
      btn.style.display = 'none';
      btn.insertAdjacentElement('afterend', wrap);
      const inp = wrap.querySelector('input');
      const okBtn = wrap.querySelector('[data-inline-ok]');
      const cancelBtn = wrap.querySelector('[data-inline-cancel]');
      const closeBox = () => { wrap.remove(); btn.style.display = 'inline-flex'; };
      const submit = async () => {
        const rawVal = String(inp?.value || '').trim();
        if (!rawVal) { showToast('请输入别称内容', 1800); inp?.focus(); return; }
        const allParsed = dnaAliasSplit(rawVal, true);
        const incoming = allParsed.filter((a) => a !== name);
        if (!incoming.length) {
          showToast(allParsed.length ? '别称不能与角色本名相同' : '未识别到有效别称', 2200);
          inp?.focus();
          return;
        }
        const freshDna = await loadBookDna(state.currentBook.id);
        const freshRec = freshDna.entries?.[name];
        if (!freshRec) { closeBox(); return; }
        const union = [...new Set([...dnaAliasSplit(freshRec['别称'], true), ...incoming])];
        const nextManual = new Set(Array.isArray(freshRec._manualAliases) ? freshRec._manualAliases : []);
        incoming.forEach((a) => nextManual.add(a));
        freshRec['别称'] = union.join('、');
        freshRec._manualAliases = [...nextManual];
        freshRec._updatedAt = new Date().toISOString();
        await saveBookDna(state.currentBook.id, freshDna);
        await renderBookDnaList();
        showToast('已添加并放行别称：' + incoming.join('、'), 2200);
      };
      okBtn?.addEventListener('click', (ev) => { ev.stopPropagation(); submit(); });
      cancelBtn?.addEventListener('click', (ev) => { ev.stopPropagation(); closeBox(); });
      inp?.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); submit(); }
        else if (ev.key === 'Escape') { ev.preventDefault(); closeBox(); }
      });
      inp?.focus();
    } else if (act === 'del') {
      delete dna.entries[name];
      await saveBookDna(state.currentBook.id, dna);
      await renderBookDnaList();
      await renderRenameSection();
      showToast('已删除 DNA 档案：' + name, 2000);
    }
  });

  $('#btn-dna-toggle-merge')?.addEventListener('click', () => {
    $('#dna-merge-bar')?.classList.toggle('hidden');
  });
  $('#btn-dna-merge-exec')?.addEventListener('click', async () => {
    if (!state.currentBook) return;
    const srcName = String($('#dna-merge-src')?.value || '').trim();
    const dstName = String($('#dna-merge-dst')?.value || '').trim();
    if (!srcName || !dstName || srcName === dstName) {
      showToast('请选择两个不同的角色进行合并', 2200);
      return;
    }
    const dna = await loadBookDna(state.currentBook.id);
    const entries = dna.entries || {};
    const src = entries[srcName];
    const dst = entries[dstName];
    if (!src || !dst) { showToast('未找到对应角色档案', 2200); return; }
    const snap = {};
    for (const [sk, sv] of Object.entries(dst)) {
      if (!sk.startsWith('_')) snap[sk] = sv;
    }
    snap._savedAt = dst._updatedAt || new Date().toISOString();
    snap._label = '合并「' + srcName + '」前';
    const prevHist = Array.isArray(dst._history) ? dst._history.slice(-4) : [];
    const merged = { ...dst };
    for (const [k, v] of Object.entries(src)) {
      if (k.startsWith('_') || k === '姓名' || k === '别称') continue;
      if (!String(merged[k] || '').trim() && String(v || '').trim()) {
        merged[k] = String(v).trim();
      }
    }
    const srcBase = dnaFormInfo(srcName).base;
    const aliasUnion = [...new Set([
      ...dnaAliasSplit(dst['别称'], true),
      ...dnaAliasSplit(src['别称'], true),
      srcName,
      ...(srcBase && srcBase !== srcName ? [srcBase] : []),
    ])].filter((a) => a && a.length >= 1 && a !== dstName);
    merged['别称'] = aliasUnion.join('、');
    merged._manualAliases = [...new Set([
      ...(Array.isArray(dst._manualAliases) ? dst._manualAliases : []),
      ...(Array.isArray(src._manualAliases) ? src._manualAliases : []),
      srcName,
    ])].filter((a) => a && a !== dstName);
    if (Array.isArray(src._lastDnaChapters) && src._lastDnaChapters.length) {
      merged._lastDnaChapters = [...new Set([...(Array.isArray(dst._lastDnaChapters) ? dst._lastDnaChapters : []), ...src._lastDnaChapters])].sort((a, b) => a - b);
    }
    if (Array.isArray(src._outfits) && src._outfits.length) {
      for (const srcOutfit of src._outfits) {
        if (srcOutfit && srcOutfit.label) {
          mergeWardrobeOutfitIntoRec(merged, { ...srcOutfit, name: dstName });
        }
      }
    }
    merged._history = [...prevHist, snap];
    merged._updatedAt = new Date().toISOString();
    entries[dstName] = merged;
    delete entries[srcName];
    dna.entries = entries;
    await saveBookDna(state.currentBook.id, dna);
    await renderBookDnaList();
    await renderRenameSection();
    showToast('已将「' + srcName + '」合并入「' + dstName + '」', 2600);
  });

  $('#dna-search-input')?.addEventListener('input', () => { renderBookDnaList(); });
  $('#btn-dna-new')?.addEventListener('click', () => { openDnaEditModal(null); });
  $('#btn-dna-toggle-tools')?.addEventListener('click', () => {
    $('#dna-advanced-tools')?.classList.toggle('hidden');
  });

  $('#btn-dna-import')?.addEventListener('click', () => {
    $('#input-dna-import-file')?.click();
  });
  $('#input-dna-import-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !state.currentBook) return;
    try {
      const text = await file.text();
      const raw = JSON.parse(text);
      const incoming = [];
      if (Array.isArray(raw)) {
        for (const it of raw) if (it && typeof it === 'object') incoming.push(it);
      } else if (raw && typeof raw === 'object') {
        const bag = (raw.entries && typeof raw.entries === 'object') ? raw.entries : raw;
        for (const [k, v] of Object.entries(bag)) {
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            incoming.push({ ...v, '姓名': v['姓名'] || v.name || k });
          }
        }
      }
      if (!incoming.length) throw new Error('JSON 里没有识别到有效的角色档案');
      const dna = await loadBookDna(state.currentBook.id);
      const entries = dna.entries || {};
      let cnt = 0;
      for (const rawItem of incoming) {
        const norm = dnaNormalizeProfile(rawItem);
        if (!norm || !norm['姓名']) continue;
        entries[norm['姓名']] = { ...(entries[norm['姓名']] || {}), ...norm, _updatedAt: new Date().toISOString() };
        cnt++;
      }
      dna.entries = entries;
      await saveBookDna(state.currentBook.id, dna);
      await renderBookDnaList();
      await renderRenameSection();
      showToast('已导入 ' + cnt + ' 条 DNA 档案到本书', 3000);
    } catch (err) {
      showToast('导入失败：' + (err?.message || err), 4000);
    }
  });

  // 字段锁事件
  $('#dna-field-locks-grid')?.addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-flock]');
    if (!cb || !state.currentBook) return;
    const locks = { ...getBookFieldLocks(state.currentBook), [cb.dataset.flock]: cb.checked };
    updateBookDnaPref({ fieldLocks: locks });
  });
  $('#btn-flock-appear')?.addEventListener('click', () => {
    const locks = {};
    for (const f of DNA_ALL_APPEARANCE_LOCK_FIELDS) locks[f] = true;
    for (const f of DNA_ALL_OUTFIT_FIELDS) locks[f] = false;
    updateBookDnaPref({ fieldLocks: locks });
    renderDnaAdvancedTools();
    showToast('已设：锁定全部外貌字段（含 V3/V4 分部位），放开换装槽位', 2600);
  });
  $('#btn-flock-clear')?.addEventListener('click', () => {
    updateBookDnaPref({ fieldLocks: {} });
    renderDnaAdvancedTools();
    showToast('已解锁全部字段', 2000);
  });

  // 发送字段事件
  $('#dna-send-fields-grid')?.addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-sfield]');
    if (!cb || !state.currentBook) return;
    const sends = { ...getBookSendFields(state.currentBook, getDnaRaw()), [cb.dataset.sfield]: cb.checked };
    updateBookDnaPref({ sendFields: sends });
  });
  $('#btn-sfield-compact')?.addEventListener('click', () => {
    const dnaS = getDnaRaw();
    const fields = dnaGetFields(dnaS);
    const isV4 = dnaIsV4SplitMode(dnaS, state.currentBook);
    const keep = isV4
      ? new Set(['姓名', '别称', '物种', '性别/年龄', '头部DNA', '上半身DNA', '下半身DNA', '上半身服装', '下半身服装'])
      : new Set(['姓名', '别称', '物种', '性别/年龄', '核心DNA', '服装DNA', '外貌串', '服装串']);
    const sends = {};
    for (const f of fields) sends[f] = keep.has(f);
    updateBookDnaPref({ sendFields: sends });
    renderDnaAdvancedTools();
    showToast(isV4 ? '已切为 V4 精简发送（保留分部位英文 DNA 与服装，省略冗余中文与串）' : '已切为精简发送（保留核心生图标签，省略冗长中文描述）', 2800);
  });
  $('#btn-sfield-all')?.addEventListener('click', () => {
    const fields = dnaGetFields(getDnaRaw());
    const sends = {};
    for (const f of fields) sends[f] = true;
    updateBookDnaPref({ sendFields: sends });
    renderDnaAdvancedTools();
    showToast('已恢复全字段发送', 2000);
  });

  // 别称禁词事件（本书追加，与插件禁词库同时生效）
  $('#btn-ban-save')?.addEventListener('click', async () => {
    const raw = String($('#dna-alias-ban-input')?.value || '');
    const list = [...new Set(raw.split(/[、,，;；\/|｜\r\n]+/).map((s) => s.trim()).filter(Boolean))];
    await updateBookDnaPref({ aliasBanExtra: list });
    renderDnaAdvancedTools();
    await renderBookDnaList();
    const pCnt = getPluginAliasBanList(getDnaRaw()).length;
    showToast('已保存本书追加禁词 ' + list.length + ' 词（与插件 ' + pCnt + ' 词同时生效）', 2600);
  });
  $('#btn-ban-reset')?.addEventListener('click', async () => {
    await updateBookDnaPref({ aliasBanExtra: [] });
    renderDnaAdvancedTools();
    await renderBookDnaList();
    showToast('已清空本书追加禁词（仅保留插件禁词库）', 2200);
  });

  // 编辑弹窗模式切换 + 历史快照恢复 + 保存（修复 $$ 选择器 Bug）
  $('#dna-edit-tab-fields')?.addEventListener('click', () => setDnaEditMode('fields'));
  $('#dna-edit-tab-raw')?.addEventListener('click', () => setDnaEditMode('raw'));

  $('#btn-dna-edit-restore')?.addEventListener('click', async () => {
    if (!state.currentBook || !_editingDnaOrigName) return;
    const idx = Number($('#dna-edit-history-sel')?.value);
    const dna = await loadBookDna(state.currentBook.id);
    const rec = dna.entries?.[_editingDnaOrigName];
    const snap = rec?._history?.[idx];
    if (!snap) return;
    $$('#dna-edit-fields-box [data-dna-edit-field]').forEach((el) => {
      const f = el.dataset.dnaEditField;
      if (f && snap[f] !== undefined) el.value = String(snap[f]);
    });
    if (_dnaEditMode === 'raw' && $('#dna-edit-raw-text')) {
      $('#dna-edit-raw-text').value = dnaValsToRawText(collectDnaEditFieldVals());
    }
    showToast('已载入该历史版本内容，点击「保存 DNA 档案」生效', 3000);
  });

  $('#btn-dna-edit-save')?.addEventListener('click', async () => {
    if (!state.currentBook) return;
    const vals = _dnaEditMode === 'raw'
      ? parseDnaRawTextToVals($('#dna-edit-raw-text')?.value || '')
      : collectDnaEditFieldVals();
    const newName = String(vals['姓名'] || '').trim();
    if (!newName) { showToast('请填写角色姓名', 2500); return; }
    const cleanAliases = vals['别称']
      ? [...new Set(dnaAliasSplit(vals['别称'], true))].filter((a) => a !== newName)
      : [];
    vals['别称'] = cleanAliases.join('、');

    const dna = await loadBookDna(state.currentBook.id);
    const entries = dna.entries || {};
    const prev = _editingDnaOrigName ? entries[_editingDnaOrigName] : entries[newName];
    if (_editingDnaOrigName && _editingDnaOrigName !== newName) {
      delete entries[_editingDnaOrigName];
    }
    let nextHist = Array.isArray(prev?._history) ? prev._history.slice(-4) : [];
    if (prev) {
      const snap = {};
      for (const [sk, sv] of Object.entries(prev)) {
        if (!sk.startsWith('_')) snap[sk] = sv;
      }
      snap._savedAt = prev._updatedAt || new Date().toISOString();
      snap._label = '手动编辑前';
      nextHist = [...nextHist, snap];
    }
    entries[newName] = {
      ...(prev || {}),
      ...vals,
      '姓名': newName,
      _manualAliases: cleanAliases,
      _history: nextHist,
      _updatedAt: new Date().toISOString(),
    };
    dna.entries = entries;
    await saveBookDna(state.currentBook.id, dna);
    $('#modal-dna-edit')?.classList.add('hidden');
    await renderBookDnaList();
    await renderRenameSection();
    showToast('已保存角色 DNA：' + newName, 2500);
  });

  $('#btn-wardrobe-edit-save')?.addEventListener('click', async () => {
    if (!state.currentBook || !_editingWardrobeTarget) return;
    const { name, outfitIdx } = _editingWardrobeTarget;
    const label = String($('#wardrobe-edit-label')?.value || '').trim();
    if (!label) { showToast('请填写套装名', 2200); return; }

    const chRaw = String($('#wardrobe-edit-chapters')?.value || '').trim();
    const chapters = parseChapterSpecToZeroBased(chRaw);

    const kwRaw = String($('#wardrobe-edit-keywords')?.value || '').trim();
    const keywords = [...new Set([label, ...kwRaw.split(/[、,，;；\n]+/).map((s) => s.trim()).filter(Boolean)])];

    const fields = {};
    for (const el of $$('#wardrobe-edit-fields-box [data-wardrobe-field]')) {
      const f = el.dataset.wardrobeField;
      const v = String(el.value || '').trim();
      if (f && v) fields[f] = v;
    }
    if (!Object.keys(fields).length) { showToast('请至少填写一项服装字段', 2200); return; }

    const dna = await loadBookDna(state.currentBook.id);
    const rec = dna.entries?.[name];
    if (!rec) return;
    if (!Array.isArray(rec._outfits)) rec._outfits = [];
    const nextItem = { name, label, chapters, keywords, fields, updatedAt: new Date().toISOString() };
    if (outfitIdx >= 0 && rec._outfits[outfitIdx]) {
      rec._outfits[outfitIdx] = nextItem;
    } else {
      rec._outfits.push(nextItem);
    }
    rec._updatedAt = new Date().toISOString();
    await saveBookDna(state.currentBook.id, dna);
    await renderBookDnaList();
    $('#modal-wardrobe-edit')?.classList.add('hidden');
    showToast('已保存「' + name + '」套装：' + label, 2400);
  });

  $('#btn-wardrobe-edit-del')?.addEventListener('click', async () => {
    if (!state.currentBook || !_editingWardrobeTarget) return;
    const { name, outfitIdx } = _editingWardrobeTarget;
    if (outfitIdx < 0) return;
    const dna = await loadBookDna(state.currentBook.id);
    const rec = dna.entries?.[name];
    if (!rec || !Array.isArray(rec._outfits) || !rec._outfits[outfitIdx]) return;
    const removed = rec._outfits.splice(outfitIdx, 1)[0];
    rec._updatedAt = new Date().toISOString();
    await saveBookDna(state.currentBook.id, dna);
    await renderBookDnaList();
    $('#modal-wardrobe-edit')?.classList.add('hidden');
    showToast('已移除套装「' + (removed?.label || '') + '」', 2200);
  });

  // 直接编辑小说正文弹窗
  function updateEditChapterStats() {
    const raw = String($('#edit-ch-body')?.value || '');
    const paras = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const chars = paras.reduce((sum, p) => sum + p.length, 0);
    const el = $('#edit-ch-stats');
    if (el) el.textContent = paras.length + ' 段 · ' + chars + ' 字';
  }
  const editChSearchState = { query: '', matches: [], idx: -1 };
  function computeEditChMatches(query) {
    const ta = $('#edit-ch-body');
    const q = String(query || '');
    editChSearchState.query = q;
    editChSearchState.matches = [];
    if (!ta || !q) {
      editChSearchState.idx = -1;
      return [];
    }
    const text = String(ta.value || '');
    const lowerText = text.toLowerCase();
    const lowerQ = q.toLowerCase();
    const step = Math.max(1, lowerQ.length);
    let pos = 0;
    while (pos <= lowerText.length - lowerQ.length) {
      const hit = lowerText.indexOf(lowerQ, pos);
      if (hit === -1) break;
      editChSearchState.matches.push({ start: hit, end: hit + q.length });
      pos = hit + step;
    }
    return editChSearchState.matches;
  }
  function updateEditChSearchCountUI() {
    const cntEl = $('#edit-ch-search-count');
    if (!cntEl) return;
    const { query, matches, idx } = editChSearchState;
    if (!query) {
      cntEl.textContent = '';
      cntEl.classList.remove('no-hit');
      return;
    }
    if (!matches.length) {
      cntEl.textContent = '无匹配';
      cntEl.classList.add('no-hit');
      return;
    }
    cntEl.classList.remove('no-hit');
    const ta = $('#edit-ch-body');
    const safeIdx = idx >= 0 && idx < matches.length ? idx : 0;
    const m = matches[safeIdx];
    const paraNum = ta ? String(ta.value || '').slice(0, m.start).split('\n').length : 1;
    cntEl.textContent = `${safeIdx + 1} / ${matches.length} · 第${paraNum}段`;
  }
  function scrollTextareaToOffset(ta, start, end, focusTextarea = true) {
    if (!ta) return;
    const text = String(ta.value || '');
    let targetTop = 0;
    try {
      const cs = window.getComputedStyle(ta);
      const mirror = document.createElement('div');
      mirror.style.position = 'fixed';
      mirror.style.visibility = 'hidden';
      mirror.style.pointerEvents = 'none';
      mirror.style.left = '-9999px';
      mirror.style.top = '0';
      mirror.style.boxSizing = cs.boxSizing;
      mirror.style.width = ta.clientWidth + 'px';
      mirror.style.padding = cs.padding;
      mirror.style.border = cs.border;
      mirror.style.fontFamily = cs.fontFamily;
      mirror.style.fontSize = cs.fontSize;
      mirror.style.fontWeight = cs.fontWeight;
      mirror.style.letterSpacing = cs.letterSpacing;
      mirror.style.lineHeight = cs.lineHeight;
      mirror.style.whiteSpace = 'pre-wrap';
      mirror.style.wordWrap = 'break-word';
      mirror.style.overflowWrap = 'break-word';
      mirror.textContent = text.slice(0, start);
      const marker = document.createElement('span');
      marker.textContent = text.slice(start, end) || '\u200b';
      mirror.appendChild(marker);
      document.body.appendChild(mirror);
      targetTop = Math.max(0, marker.offsetTop - Math.floor(ta.clientHeight * 0.35));
      document.body.removeChild(mirror);
    } catch {
      const ratio = text.length ? start / text.length : 0;
      targetTop = Math.max(0, Math.floor(ta.scrollHeight * ratio - ta.clientHeight * 0.35));
    }
    if (focusTextarea) {
      try { ta.focus({ preventScroll: true }); } catch { try { ta.focus(); } catch {} }
      try { ta.setSelectionRange(start, end); } catch {}
    }
    ta.scrollTop = targetTop;
    requestAnimationFrame(() => { ta.scrollTop = targetTop; });
  }
  function jumpEditChMatch(delta, focusTextarea = true) {
    const inputEl = $('#edit-ch-search');
    const ta = $('#edit-ch-body');
    const q = String(inputEl?.value || '');
    if (!q || !ta) {
      computeEditChMatches('');
      updateEditChSearchCountUI();
      return;
    }
    if (editChSearchState.query !== q || !editChSearchState.matches.length) {
      computeEditChMatches(q);
      editChSearchState.idx = -1;
    }
    const list = editChSearchState.matches;
    if (!list.length) {
      updateEditChSearchCountUI();
      showToast('未找到匹配关键字', 1600);
      return;
    }
    if (editChSearchState.idx < 0) {
      editChSearchState.idx = delta < 0 ? list.length - 1 : 0;
    } else {
      editChSearchState.idx = (editChSearchState.idx + delta + list.length) % list.length;
    }
    const m = list[editChSearchState.idx];
    updateEditChSearchCountUI();
    scrollTextareaToOffset(ta, m.start, m.end, focusTextarea);
  }
  $('#edit-ch-search')?.addEventListener('input', (e) => {
    const q = String(e.target?.value || '');
    computeEditChMatches(q);
    if (editChSearchState.matches.length) {
      editChSearchState.idx = 0;
      const m = editChSearchState.matches[0];
      updateEditChSearchCountUI();
      scrollTextareaToOffset($('#edit-ch-body'), m.start, m.end, false);
    } else {
      editChSearchState.idx = -1;
      updateEditChSearchCountUI();
    }
  });
  $('#edit-ch-search')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      jumpEditChMatch(e.shiftKey ? -1 : 1, true);
    }
  });
  $('#btn-edit-ch-prev')?.addEventListener('click', () => jumpEditChMatch(-1, true));
  $('#btn-edit-ch-next')?.addEventListener('click', () => jumpEditChMatch(1, true));

  $('#btn-edit-chapter-text')?.addEventListener('click', () => {
    const ch = state.currentChapter;
    if (!state.currentBook || !ch) { showToast('当前未打开章节', 2000); return; }
    if ($('#edit-ch-title')) $('#edit-ch-title').value = ch.title || '';
    if ($('#edit-ch-body')) $('#edit-ch-body').value = (ch.paragraphs || []).join('\n');
    if ($('#edit-ch-search')) $('#edit-ch-search').value = '';
    computeEditChMatches('');
    updateEditChSearchCountUI();
    updateEditChapterStats();
    $('#modal-edit-chapter')?.classList.remove('hidden');
  });
  $('#edit-ch-body')?.addEventListener('input', () => {
    updateEditChapterStats();
    const q = String($('#edit-ch-search')?.value || '');
    if (q) {
      computeEditChMatches(q);
      if (editChSearchState.idx >= editChSearchState.matches.length) {
        editChSearchState.idx = editChSearchState.matches.length ? 0 : -1;
      }
      updateEditChSearchCountUI();
    }
  });
  $('#btn-edit-ch-format')?.addEventListener('click', () => {
    const el = $('#edit-ch-body');
    if (!el) return;
    const paras = String(el.value || '')
      .split(/\r?\n/)
      .map((s) => s.replace(/^[\s\u3000]+|[\s\u3000]+$/g, ''))
      .filter(Boolean);
    el.value = paras.join('\n');
    updateEditChapterStats();
    const q = String($('#edit-ch-search')?.value || '');
    if (q) {
      computeEditChMatches(q);
      editChSearchState.idx = editChSearchState.matches.length ? 0 : -1;
      updateEditChSearchCountUI();
    }
    showToast('已整理空行与段首空格（共 ' + paras.length + ' 段）', 2000);
  });
  $('#btn-edit-ch-save')?.addEventListener('click', async () => {
    const book = state.currentBook;
    const ch = state.currentChapter;
    if (!book || !ch) return;
    const chIdx = Number(state.currentChapterIdx);
    const newTitle = String($('#edit-ch-title')?.value || '').trim() || ch.title || ('第 ' + (chIdx + 1) + ' 章');
    const paras = String($('#edit-ch-body')?.value || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!paras.length) { showToast('正文不能为空', 2200); return; }
    const charCount = paras.reduce((sum, p) => sum + p.length, 0);
    const list = await _loadBookContent(book.id);
    if (!list[chIdx]) { showToast('章节索引不存在', 2200); return; }
    list[chIdx] = { ...list[chIdx], title: newTitle, paragraphs: paras, charCount };
    _contentCache.set(book.id, list);
    await _uploadJsonFile('nr_' + book.id + '_content.json', list);

    ch.title = newTitle;
    ch.paragraphs = paras;
    ch.charCount = charCount;
    let clamped = false;
    if (Array.isArray(ch.illustrations) && ch.illustrations.length) {
      const maxIdx = Math.max(0, paras.length - 1);
      for (const ill of ch.illustrations) {
        if (typeof ill.paragraphIndex === 'number' && ill.paragraphIndex > maxIdx) {
          ill.paragraphIndex = maxIdx;
          clamped = true;
        }
      }
      if (clamped) { try { await saveChapter(book.id, chIdx, ch); } catch {} }
    }
    if (Array.isArray(book.chapters) && book.chapters[chIdx]) {
      book.chapters[chIdx] = { ...book.chapters[chIdx], title: newTitle, charCount };
      book.totalChars = book.chapters.reduce((sum, c) => sum + (Number(c?.charCount) || 0), 0);
      try { await saveBookMeta(book); } catch {}
    }
    if ($('#chapter-title')) $('#chapter-title').textContent = newTitle;
    if ($('#reader-ch-subtitle')) $('#reader-ch-subtitle').textContent = '第 ' + (chIdx + 1) + ' / ' + (book.chapterCount || list.length) + ' 章 · ' + newTitle;
    if ($('#chapter-meta-info')) $('#chapter-meta-info').textContent = '约 ' + charCount + ' 字 · 已有 ' + (ch.illustrations || []).length + ' 张插图';
    try { renderToc($('#toc-search')?.value || ''); } catch {}
    await renderChapterBody();
    $('#modal-edit-chapter')?.classList.add('hidden');
    showToast('已保存正文修改（' + paras.length + ' 段 · ' + charCount + ' 字）', 2600);
  });
  (() => {
    let scrollTimer = null;
    window.addEventListener('scroll', () => {
      if (scrollTimer) return;
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        if (!state.currentBook || !$('#view-reader')?.classList.contains('active')) return;
        const paras = $$('#chapter-body .para-wrap');
        if (!paras.length) return;
        let topIdx = 0;
        for (let i = 0; i < paras.length; i++) {
          if (paras[i].getBoundingClientRect().bottom >= 64) { topIdx = i; break; }
        }
        try {
          localStorage.setItem('st_nr_scroll_' + state.currentBook.id, JSON.stringify({ chIdx: state.currentChapterIdx, paraIdx: topIdx }));
        } catch {}
      }, 450);
    }, { passive: true });
  })();
  window.addEventListener('focus', () => { try { renderStSyncUI(); } catch {} });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { try { renderStSyncUI(); } catch {} } });
  window.addEventListener('message', (e) => {
    if (e?.data?.type === 'TH_NR_SYNC_ST') {
      try { renderStSyncUI(); } catch {}
    }
  });

  $('#cfg-splitMode').addEventListener('change', (e) => {
    const mode = e.target.value;
    $('#wrap-splitChars').classList.toggle('hidden', mode !== 'byChars');
    patchReaderConfig({ splitMode: mode });
  });
  $('#cfg-splitChars').addEventListener('change', (e) => {
    const val = Math.max(500, Number(e.target.value) || 3000);
    e.target.value = val;
    patchReaderConfig({ splitChars: val });
  });
  // 拖拽 TXT 导入绑定（修复 #drop-zone 漏绑事件）
  (() => {
    const dz = $('#drop-zone');
    if (!dz) return;
    let dragDepth = 0;
    const isShelfVisible = () => Boolean($('#view-shelf')?.classList.contains('active'));
    window.addEventListener('dragenter', (e) => {
      if (!isShelfVisible()) return;
      if (e.dataTransfer?.types && !Array.from(e.dataTransfer.types).includes('Files')) return;
      e.preventDefault();
      dragDepth++;
      dz.classList.remove('hidden');
    });
    window.addEventListener('dragover', (e) => {
      if (!isShelfVisible()) return;
      e.preventDefault();
    });
    window.addEventListener('dragleave', (e) => {
      if (!isShelfVisible()) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dz.classList.add('hidden');
    });
    window.addEventListener('drop', (e) => {
      dragDepth = 0;
      dz.classList.add('hidden');
      if (!isShelfVisible()) return;
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      e.preventDefault();
      if (!/\.(txt|epub)$/i.test(f.name)) { showToast('请拖入 .txt 或 .epub 格式小说文件', 2500); return; }
      importNovelFile(f);
    });
  })();

  $('#btn-split-long-chapters').addEventListener('click', async () => {
    if (!state.currentBook) { showToast('请先打开一本书再切分超长章'); return; }
    const rawVal = Math.max(0, Math.floor(Number($('#cfg-maxFloorChars').value) || 0));
    if (rawVal < 1000) {
      showToast('请先在上方填入至少 1000 的字数（例如 8000）', 2600);
      $('#cfg-maxFloorChars')?.focus();
      return;
    }
    patchReaderConfig({ maxFloorChars: rawVal });
    const btn = $('#btn-split-long-chapters');
    const origText = btn.textContent;
    try {
      const book = state.currentBook;
      const oldContent = await _loadBookContent(book.id);
      let overCount = 0;
      let nextTotal = 0;
      let uncachedCount = 0;
      for (const ch of oldContent) {
        const paras = Array.isArray(ch?.paragraphs) ? ch.paragraphs : [];
        if (paras.length === 0) {
          uncachedCount++;
          nextTotal += 1;
          continue;
        }
        const fls = splitParagraphsIntoFloors(paras, rawVal);
        if (fls.length > 1) overCount++;
        nextTotal += fls.length;
      }
      if (overCount === 0) {
        showToast('当前本书已缓存的章节均不超过 ' + rawVal + ' 字，无需切分', 2800);
        return;
      }
      const uncachedHint = uncachedCount > 0 ? ('\n• 另有 ' + uncachedCount + ' 个未缓存的在线章节会保持原样，缓存后再切分即可') : '';
      const ok = window.confirm(
        '将把本书 ' + overCount + ' 个超过 ' + rawVal + ' 字的章节，按每章约 ' + rawVal + ' 字切分为独立小章（总章数 ' + oldContent.length + ' → ' + nextTotal + ' 章）。\n\n' +
        '• 已有插图会按原段落自动迁移到对应小章\n' +
        '• 切分后每个小章可独立并发分镜，DNA 也可按小章数精准提取' +
        uncachedHint +
        '\n\n确定立即切分吗？'
      );
      if (!ok) return;

      stopClientPreload(false);
      if (state.genAbort) { try { state.genAbort.abort(); } catch {} state.genAbort = null; state.genTarget = null; $('#gen-banner')?.classList.add('hidden'); }
      btn.disabled = true;
      btn.textContent = '✂️ 正在切分超长章...';
      const res = await splitLongChaptersInBook(book.id, rawVal);
      if (!res.changed) {
        showToast('没有需要切分的超长章节', 2200);
        return;
      }
      state.currentBook = res.meta;
      $('#drawer-settings').classList.add('hidden');
      renderToc('');
      await openChapter(res.meta.currentChapter || 0);
      showToast('已将 ' + res.splitSourceCount + ' 个超长章切分为 ' + res.splitResultCount + ' 个小章（总章数 ' + res.oldCount + ' → ' + res.newCount + '，插图已保留）', 4200);
    } catch (err) {
      showToast('切分超长章失败: ' + err.message, 4000);
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  });

  $('#btn-resplit-book').addEventListener('click', async () => {
    if (!state.currentBook) { showToast('请先打开一本书再重新分章'); return; }
    if (state.currentBook.sourceType === 'legado') {
      showToast('在线书源书籍不支持重新分章，以免丢失原章节链接', 3200);
      return;
    }
    if (!confirm('将按当前分章规则重新切分本书章节（已有插图会自动按原段落位置迁移到新章节，角色库保留），确定继续吗？')) return;
    try {
      stopClientPreload(false);
      const book = state.currentBook;
      const allLines = [];
      for (let i = 0; i < book.chapterCount; i++) {
        try {
          const ch = await getChapter(book.id, i);
          if (ch.title && !/^第 \d+ [章节]$/.test(ch.title) && ch.title !== book.title) allLines.push(ch.title);
          allLines.push(...(ch.paragraphs || []));
        } catch {}
      }
      const mode = $('#cfg-splitMode').value;
      const chars = Math.max(500, Number($('#cfg-splitChars').value) || 3000);
      const parsed = parseNovelTxt(allLines.join('\n'), book.title, { splitMode: mode, splitChars: chars });
      const updated = await resplitBookChaptersIdb(book.id, parsed.chapters);
      state.currentBook = updated;
      $('#drawer-settings').classList.add('hidden');
      showToast('重新分章完成：共 ' + updated.chapterCount + ' 章');
      renderToc('');
      await openChapter(0);
    } catch (err) {
      showToast('重新分章失败: ' + err.message, 4000);
    }
  });
  $('#btn-stop-preload').addEventListener('click', () => {
    stopClientPreload(true);
  });

  $('#btn-open-gallery').addEventListener('click', openGalleryModal);
  $$('[data-gal-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if ($('#cg-prompt')) saveCustomDrawDraftFromDom();
      galleryScope = btn.dataset.galScope;
      if (galleryScope === 'chapters') galleryActiveAlbumChIdx = null;
      $('#gal-tab-all')?.classList.toggle('active', galleryScope === 'all');
      $('#gal-tab-chapters')?.classList.toggle('active', galleryScope === 'chapters');
      $('#gal-tab-queue')?.classList.toggle('active', galleryScope === 'queue');
      $('#gal-tab-custom')?.classList.toggle('active', galleryScope === 'custom');
      if (galleryScope === 'queue') { refreshGalleryData(true); } else { renderGalleryGrid(); }
    });
  });
  $('#gal-ch-filter')?.addEventListener('change', (e) => {
    galleryChapterFilter = e.target.value || 'all';
    renderGalleryGrid();
  });
  let _galLastColCount = getGalleryMasonryColCount();
  let _galResizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(_galResizeTimer);
    _galResizeTimer = setTimeout(() => {
      const nextCols = getGalleryMasonryColCount();
      if (nextCols !== _galLastColCount) {
        _galLastColCount = nextCols;
        if (!$('#modal-gallery')?.classList.contains('hidden') && galleryScope !== 'custom') renderGalleryGrid();
      }
    }, 180);
  });
  $('#gallery-grid').addEventListener('change', async (e) => {
    if (e.target.id === 'cg-ref-file') {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (!files.length) return;
      try {
        const d = saveCustomDrawDraftFromDom();
        const loaded = [];
        for (const file of files) {
          const { dataUrl, width, height } = await compressImageFileToDataUrl(file, 1280, 0.88);
          loaded.push({
            dataUrl,
            name: file.name || '参考图',
            meta: (width && height) ? (width + '×' + height) : '',
          });
        }
        const { added, clearedOldPrompt, truncated } = addRefImagesToDraft(d, loaded, { replace: false });
        renderGalleryGrid();
        const total = d.refImages.length;
        if (added === 0) {
          showToast(truncated ? '已达 8 张上限，请先移除部分参考图' : '所选图片已在参考图列表中', 2400);
        } else if (total >= 2) {
          showToast('已载入 ' + added + ' 张参考图（共 ' + total + ' 张' + (truncated ? '，超出8张上限已截断' : '') + '），可选批量反推或多图融合', 2800);
        } else {
          showToast(clearedOldPrompt ? '已换入新参考图（已自动清空旧图提示词）' : '已载入参考图，点「✨ AI 看图反推 / 润色」即可反推提示词', 2400);
        }
      } catch (err) {
        showToast('载入参考图失败：' + (err?.message || err), 3000);
      }
      return;
    }
    if (e.target.id === 'cg-batch-auto-draw') {
      saveCustomDrawDraftFromDom();
      renderGalleryGrid();
      return;
    }
    if (e.target.id === 'cg-size-preset') {
      const mm = String(e.target.value || '').match(/^(\d+)x(\d+)$/);
      if (mm) {
        if ($('#cg-width')) $('#cg-width').value = mm[1];
        if ($('#cg-height')) $('#cg-height').value = mm[2];
      }
      saveCustomDrawDraftFromDom();
    } else if (e.target.id === 'cg-lang') {
      const d = saveCustomDrawDraftFromDom();
      d.presetDraftText = String(d.lang).startsWith('st:') ? '' : getCustomPolishPresetPrompt(d.lang);
      state.readerConfig = saveReaderConfig({ customPolishPresetKey: d.lang });
      if (d.showPresetEditor) {
        renderGalleryGrid();
      }
    } else if (e.target.id?.startsWith('cg-')) {
      saveCustomDrawDraftFromDom();
    }
  });
  $('#gallery-grid').addEventListener('input', (e) => {
    if (e.target.id === 'cg-width' || e.target.id === 'cg-height') {
      const w = Number($('#cg-width')?.value);
      const h = Number($('#cg-height')?.value);
      const sel = $('#cg-size-preset');
      if (sel) {
        const key = w + 'x' + h;
        sel.value = Array.from(sel.options).some((o) => o.value === key) ? key : 'custom';
      }
      saveCustomDrawDraftFromDom();
    } else if (e.target.id?.startsWith('cg-')) {
      saveCustomDrawDraftFromDom();
    }
  });
  $('#gallery-grid').addEventListener('click', async (e) => {
    if (e.target.closest('#btn-cg-preset-toggle')) {
      const d = saveCustomDrawDraftFromDom();
      d.showPresetEditor = !d.showPresetEditor;
      if (d.showPresetEditor && !String(d.lang).startsWith('st:')) {
        d.presetDraftText = getCustomPolishPresetPrompt(d.lang);
      }
      renderGalleryGrid();
      return;
    }
    if (e.target.closest('#btn-cg-preset-save')) {
      const d = saveCustomDrawDraftFromDom();
      const text = String($('#cg-preset-text')?.value || '').trim();
      if (!text) {
        showToast('预设内容不能为空', 2000);
        return;
      }
      const nextMap = { ...(state.readerConfig?.customPolishPresets || {}), [d.lang]: text };
      state.readerConfig = saveReaderConfig({ customPolishPresets: nextMap, customPolishPresetKey: d.lang });
      d.presetDraftText = text;
      renderGalleryGrid();
      showToast('已保存当前润色预设', 2000);
      return;
    }
    if (e.target.closest('#btn-cg-preset-reset')) {
      const d = saveCustomDrawDraftFromDom();
      const nextMap = { ...(state.readerConfig?.customPolishPresets || {}) };
      delete nextMap[d.lang];
      state.readerConfig = saveReaderConfig({ customPolishPresets: nextMap });
      d.presetDraftText = getCustomPolishPresetPrompt(d.lang);
      renderGalleryGrid();
      showToast('已恢复默认润色预设', 2000);
      return;
    }
    if (e.target.closest('#btn-cg-web-gallery')) {
      openWebGalleryModal();
      return;
    }
    if (e.target.closest('#btn-cg-upload-ref')) {
      $('#cg-ref-file')?.click();
      return;
    }
    if (e.target.closest('#btn-cg-remove-ref')) {
      const d = saveCustomDrawDraftFromDom();
      clearAllRefImagesFromDraft(d);
      renderGalleryGrid();
      return;
    }
    const modeBtn = e.target.closest('[data-cg-ref-mode]');
    if (modeBtn) {
      const d = saveCustomDrawDraftFromDom();
      const nextMode = modeBtn.dataset.cgRefMode === 'fusion' ? 'fusion' : 'batch';
      if (d.refMultiMode !== nextMode) {
        d.refMultiMode = nextMode;
        renderGalleryGrid();
      }
      return;
    }
    const delTileBtn = e.target.closest('[data-cg-ref-del]');
    if (delTileBtn) {
      e.stopPropagation();
      const d = saveCustomDrawDraftFromDom();
      removeRefImageFromDraft(d, Number(delTileBtn.dataset.cgRefDel));
      renderGalleryGrid();
      return;
    }
    const refTile = e.target.closest('[data-cg-ref-tile]');
    if (refTile) {
      const d = getCustomDrawDraft();
      const idx = Number(refTile.dataset.cgRefTile);
      const it = ensureDraftRefImages(d)[idx];
      if (it) {
        if (d.refMultiMode === 'batch' && it.status === 'done' && String(it.prompt || '').trim() && String(d.prompt || '').trim() !== String(it.prompt || '').trim()) {
          d.prompt = it.prompt;
          d.title = it.title || '';
          d.promptRefSig = getRefImageSignature(it.dataUrl);
          if ($('#cg-prompt')) $('#cg-prompt').value = d.prompt;
          if ($('#cg-title')) $('#cg-title').value = d.title;
          showToast('已切换查看 图' + (idx + 1) + ' 的反推提示词（再次点击可放大原图）', 2200);
        } else {
          const title = '图' + (idx + 1) + ' · ' + (it.name || '参考图') + (it.meta ? (' · ' + it.meta) : '');
          openFullscreenImageUrl(it.dataUrl, title);
        }
      }
      return;
    }
    if (e.target.closest('#btn-cg-batch-stop')) {
      state._cgBatchCancel = true;
      try { state._cgBatchAbort?.abort(); } catch {}
      showToast('正在中止批量反推...', 2000);
      return;
    }
    if (e.target.closest('#btn-cg-batch-draw-all')) {
      await enqueueAllBatchDoneResults();
      return;
    }
    if (e.target.closest('#cg-ref-preview-box')) {
      const d = getCustomDrawDraft();
      if (d?.refImageDataUrl) {
        const title = (d.refImageName || '参考图') + (d.refImageMeta ? (' · ' + d.refImageMeta) : '');
        openFullscreenImageUrl(d.refImageDataUrl, title);
      }
      return;
    }
    if (e.target.closest('#btn-cg-ai-prompt')) {
      await handleCustomAiPrompt();
      return;
    }
    if (e.target.closest('#btn-cg-submit')) {
      await startCustomGalleryGeneration();
      return;
    }
    if (e.target.closest('#btn-cg-swap-size')) {
      const wEl = $('#cg-width');
      const hEl = $('#cg-height');
      if (wEl && hEl) {
        const tmp = wEl.value;
        wEl.value = hEl.value;
        hEl.value = tmp;
        const key = wEl.value + 'x' + hEl.value;
        const sel = $('#cg-size-preset');
        if (sel) sel.value = Array.from(sel.options).some((o) => o.value === key) ? key : 'custom';
        saveCustomDrawDraftFromDom();
      }
      return;
    }
    if (e.target.closest('#btn-cg-clear-prompt')) {
      const d = saveCustomDrawDraftFromDom();
      d.title = '';
      d.prompt = '';
      d.promptRefSig = '';
      if ($('#cg-title')) $('#cg-title').value = '';
      if ($('#cg-prompt')) $('#cg-prompt').value = '';
      showToast('已清空标题与提示词', 1500);
      return;
    }
    if (e.target.closest('#btn-cg-clear')) {
      state.customGenDraft = null;
      renderGalleryGrid();
      return;
    }
    if (e.target.closest('[data-gal-queue-clear]')) {
      const book = getActiveGalleryBook();
      if (!book) return;
      const targets = (galleryQueueCache || []).filter((x) => x && x.ill?.id);
      if (!targets.length) {
        showToast('当前队列已为空', 1500);
        return;
      }
      if (!confirm('确定要清空当前队列中的 ' + targets.length + ' 项任务吗？（不会删除已生成的图片）')) return;
      // 1) 停止正在跑的后台/当前生图任务并清空内存队列
      if (state.genAbort) {
        try { state.genAbort.abort(); } catch {}
      }
      if (typeof stopPreloadPipeline === 'function') stopPreloadPipeline(false);
      if (Array.isArray(preloadMgr.imgQueue)) {
        preloadMgr.imgQueue = preloadMgr.imgQueue.filter((q) => !q || q.bookId !== book.id);
      }
      const prefix = book.id + ':';
      for (const k of Array.from(_liveImgStatusMap.keys())) {
        if (k.startsWith(prefix)) _liveImgStatusMap.delete(k);
      }
      // 2) 按章节分组移除未完成的排队/待画/失败占位记录（保留已有版本图片的记录）
      const byCh = new Map();
      for (const t of targets) {
        const chIdx = Number(t.chapterIdx);
        if (!byCh.has(chIdx)) byCh.set(chIdx, new Set());
        byCh.get(chIdx).add(t.ill.id);
      }
      let removedCnt = 0;
      for (const [chIdx, idSet] of byCh.entries()) {
        const isLiveCur = state.currentChapter && Number(state.currentChapterIdx) === chIdx;
        const chData = isLiveCur ? state.currentChapter : await getGalleryBucket(book.id, chIdx);
        if (!chData || !Array.isArray(chData.illustrations)) continue;
        const nextIlls = [];
        for (const ill of chData.illustrations) {
          if (ill && idSet.has(ill.id)) {
            const hasImgs = Array.isArray(ill.versions) && ill.versions.some((v) => v && (v.imageData || v.imageUrl || v.fileName || v.idbKey));
            if (hasImgs) {
              ill.status = 'done';
              ill.error = '';
              nextIlls.push(ill);
            } else {
              removedCnt++;
            }
          } else {
            nextIlls.push(ill);
          }
        }
        chData.illustrations = nextIlls;
        await saveChapter(book.id, chIdx, chData);
      }
      if (typeof renderChapter === 'function' && state.currentChapter) renderChapter();
      updateChapterPendingBar();
      await refreshGalleryData(true);
      showToast('已清空队列（移除 ' + removedCnt + ' 项未完成任务）', 2200);
      return;
    }
    if (e.target.closest('[data-gal-queue-refresh]')) {
      await refreshGalleryData(true);
      showToast('队列状态已刷新', 1200);
      return;
    }
    if (e.target.closest('[data-gal-queue-stop]')) {
      if (state.genAbort) {
        try { state.genAbort.abort(); } catch {}
      }
      if (typeof stopPreloadPipeline === 'function') stopPreloadPipeline(false);
      const bid = getActiveGalleryBook()?.id;
      if (bid) {
        const prefix = bid + ':';
        for (const k of Array.from(_liveImgStatusMap.keys())) {
          if (k.startsWith(prefix)) _liveImgStatusMap.delete(k);
        }
      }
      updateChapterPendingBar();
      await refreshGalleryData(true);
      showToast('已停止当前及后台生图队列', 2200);
      return;
    }
    if (e.target.closest('[data-gal-queue-resume]')) {
      const book = getActiveGalleryBook();
      if (!book) return;
      const targets = (galleryQueueCache || []).filter((x) => x && (x.status === 'pending' || x.status === 'error'));
      if (!targets.length) {
        showToast('没有需要继续绘制的插图', 1800);
        return;
      }
      if (!preloadMgr.abort || preloadMgr.abort.signal.aborted) preloadMgr.abort = new AbortController();
      preloadMgr.bookId = book.id;
      let added = 0;
      for (const t of targets) {
        const dup = (preloadMgr.imgQueue || []).some((q) => q && q.bookId === book.id && q.chapterIdx === t.chapterIdx && q.illId === t.ill.id);
        if (!dup) {
          preloadMgr.imgQueue.push({ bookId: book.id, chapterIdx: t.chapterIdx, illId: t.ill.id });
          added++;
        }
      }
      if (typeof runPreloadImgWorker === 'function') runPreloadImgWorker();
      await refreshGalleryData(true);
      showToast('已将 ' + added + ' 张待画插图重新加入后台队列', 2600);
      return;
    }
    const jumpBtn = e.target.closest('[data-gal-jump-ch]');
    if (jumpBtn) {
      const targetCh = Number(jumpBtn.dataset.galJumpCh);
      stopGalleryAutoRefresh();
      $('#modal-gallery').classList.add('hidden');
      if (!Number.isNaN(targetCh)) await openChapter(targetCh);
      return;
    }
    if (e.target.closest('[data-gal-album-back]')) {
      galleryActiveAlbumChIdx = null;
      renderGalleryGrid();
      return;
    }
    const albumEl = e.target.closest('[data-gal-album-open]');
    if (albumEl) {
      galleryActiveAlbumChIdx = Number(albumEl.dataset.galAlbumOpen);
      renderGalleryGrid();
      return;
    }
    const key = e.target.closest('[data-gal-open]')?.dataset.galOpen;
    if (!key) return;
    const sep = key.indexOf(':');
    const chIdx = Number(key.slice(0, sep));
    const illId = key.slice(sep + 1);
    openLightboxFromGallery(chIdx, illId);
  });
  $('#btn-lb-ver-prev')?.addEventListener('click', (e) => { e.preventDefault(); switchLightboxVersion(-1); });
  $('#wg-site')?.addEventListener('change', (e) => {
    webGalleryState.site = String(e.target?.value || 'danbooru');
    syncWebGalleryFilterUi(webGalleryState.site);
    loadWebGalleryPage(1, true);
  });
  $('#wg-sort')?.addEventListener('change', (e) => {
    webGalleryState.sort = String(e.target?.value || '');
    loadWebGalleryPage(1, true);
  });
  $('#btn-wg-search')?.addEventListener('click', () => {
    webGalleryState.query = String($('#wg-query')?.value || '').trim();
    loadWebGalleryPage(1, true);
  });
  $('#wg-query')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      webGalleryState.query = String($('#wg-query')?.value || '').trim();
      loadWebGalleryPage(1, true);
    }
  });
  $('#btn-wg-prev')?.addEventListener('click', () => {
    if (webGalleryState.page > 1 && !webGalleryState.loading) loadWebGalleryPage(webGalleryState.page - 1);
  });
  $('#btn-wg-random')?.addEventListener('click', () => {
    if (webGalleryState.loading) return;
    if (webGalleryState.site === 'civitai') {
      const cOpts = ['reactions_day', 'reactions_week', 'reactions_month', 'reactions_all', 'newest', 'comments'];
      const nextP = webGalleryState.cursors[webGalleryState.page] ? (webGalleryState.page + 1) : 1;
      if (nextP === 1) {
        const others = cOpts.filter((v) => v !== webGalleryState.sort);
        webGalleryState.sort = others[Math.floor(Math.random() * others.length)];
        syncWebGalleryFilterUi('civitai');
      }
      loadWebGalleryPage(nextP, nextP === 1);
    } else if (webGalleryState.site === 'yuandian_ai' || webGalleryState.site === 'yuandian_tg') {
      const navKeys = Object.keys(webGalleryState.yuandianNav || {})
        .map((k) => Number(k))
        .filter((n) => Number.isInteger(n) && n > 0 && n !== webGalleryState.page);
      const targetP = navKeys.length
        ? navKeys[Math.floor(Math.random() * navKeys.length)]
        : (webGalleryState.page + 1);
      loadWebGalleryPage(targetP);
    } else {
      const randPage = Math.floor(Math.random() * 40) + 1;
      loadWebGalleryPage(randPage);
    }
  });
  $('#btn-wg-next')?.addEventListener('click', () => {
    if (!webGalleryState.loading) loadWebGalleryPage(webGalleryState.page + 1);
  });
  $('#btn-wg-load-url')?.addEventListener('click', () => {
    pickDirectImageUrl($('#wg-direct-url')?.value || '', false);
  });
  $('#btn-wg-multi-clear')?.addEventListener('click', () => {
    clearWebGallerySelection();
  });
  $('#btn-wg-multi-add')?.addEventListener('click', () => {
    applyWebGalleryMultiSelection('add');
  });
  $('#btn-wg-multi-fusion')?.addEventListener('click', () => {
    applyWebGalleryMultiSelection('fusion');
  });
  $('#btn-wg-multi-batch')?.addEventListener('click', () => {
    applyWebGalleryMultiSelection('batch');
  });
  $('#wg-grid')?.addEventListener('click', (e) => {
    const selEl = e.target.closest('[data-wg-toggle-sel]');
    if (selEl) {
      e.stopPropagation();
      toggleWebGallerySelection(Number(selEl.dataset.wgToggleSel));
      return;
    }
    const revEl = e.target.closest('[data-wg-reverse]');
    if (revEl) {
      pickWebGalleryItem(Number(revEl.dataset.wgReverse), true);
      return;
    }
    const pickEl = e.target.closest('[data-wg-pick]');
    if (pickEl) {
      pickWebGalleryItem(Number(pickEl.dataset.wgPick), false);
      return;
    }
    const prevEl = e.target.closest('[data-wg-preview]');
    if (prevEl) {
      const it = webGalleryState.items[Number(prevEl.dataset.wgPreview)];
      if (it) {
        const title = it.site + ' #' + it.id + (it.width && it.height ? (' · ' + it.width + '×' + it.height) : '');
        const viewUrl = toWebGalleryImgUrl(it.fullUrl || it.previewUrl, Boolean(it.direct));
        openFullscreenImageUrl(viewUrl, title);
      }
    }
  });
  $('#btn-lb-ver-next')?.addEventListener('click', (e) => { e.preventDefault(); switchLightboxVersion(1); });
  $('#btn-lb-ver-del')?.addEventListener('click', deleteCurrentLightboxVersion);
  $('#lb-img-wrap')?.addEventListener('click', () => openFullscreenViewer());
  $('#btn-fs-close')?.addEventListener('click', (e) => { e.stopPropagation(); closeFullscreenViewer(); });
  $('#btn-fs-prev')?.addEventListener('click', (e) => { e.stopPropagation(); switchLightboxVersion(-1); });
  $('#btn-fs-next')?.addEventListener('click', (e) => { e.stopPropagation(); switchLightboxVersion(1); });
  (() => {
    const fs = $('#modal-img-fullscreen');
    const fsImg = $('#fs-img');
    if (!fs || !fsImg) return;
    let scale = 1, tx = 0, ty = 0;
    let mode = 'none'; // 'swipe' | 'pan' | 'pinch'
    let sx = 0, sy = 0, startTx = 0, startTy = 0, swipeDx = 0;
    let pinchStartDist = 0, pinchStartScale = 1, pinchMidX = 0, pinchMidY = 0;
    let moved = false, lastTapTime = 0, tapTimer = null;

    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    function clampPan() {
      const maxX = Math.max(0, (window.innerWidth * (scale - 1)) * 0.6);
      const maxY = Math.max(0, (window.innerHeight * (scale - 1)) * 0.6);
      tx = clamp(tx, -maxX, maxX);
      ty = clamp(ty, -maxY, maxY);
    }
    function applyTransform(animate) {
      fsImg.style.transition = animate ? 'transform 0.18s ease-out' : 'none';
      fsImg.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
    }
    function resetZoom(animate = false) {
      scale = 1; tx = 0; ty = 0;
      applyTransform(animate);
    }
    window.__nrResetFsZoom = () => resetZoom(false);

    function touchDist(t0, t1) {
      return Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
    }

    fs.addEventListener('touchstart', (e) => {
      if (e.target.closest('button')) return;
      if (e.touches.length === 2) {
        mode = 'pinch';
        moved = true;
        if (tapTimer) { clearTimeout(tapTimer); tapTimer = null; }
        pinchStartDist = touchDist(e.touches[0], e.touches[1]) || 1;
        pinchStartScale = scale;
        pinchMidX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        pinchMidY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        startTx = tx;
        startTy = ty;
        fsImg.style.transition = 'none';
      } else if (e.touches.length === 1) {
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        startTx = tx;
        startTy = ty;
        swipeDx = 0;
        moved = false;
        mode = scale > 1.05 ? 'pan' : 'swipe';
        fsImg.style.transition = 'none';
      }
    }, { passive: true });

    fs.addEventListener('touchmove', (e) => {
      if (mode === 'pinch' && e.touches.length === 2) {
        e.preventDefault();
        const dist = touchDist(e.touches[0], e.touches[1]);
        scale = clamp(pinchStartScale * (dist / pinchStartDist), 1, 5);
        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        tx = startTx + (midX - pinchMidX);
        ty = startTy + (midY - pinchMidY);
        clampPan();
        applyTransform(false);
      } else if (mode === 'pan' && e.touches.length === 1) {
        e.preventDefault();
        const dx = e.touches[0].clientX - sx;
        const dy = e.touches[0].clientY - sy;
        if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true;
        tx = startTx + dx;
        ty = startTy + dy;
        clampPan();
        applyTransform(false);
      } else if (mode === 'swipe' && e.touches.length === 1) {
        if (fs.dataset.fsMode === 'single') return;
        const dx = e.touches[0].clientX - sx;
        const dy = e.touches[0].clientY - sy;
        if (Math.abs(dx) > 10 || Math.abs(dy) > 10) moved = true;
        if (Math.abs(dx) > Math.abs(dy)) {
          swipeDx = dx;
          fsImg.style.transform = `translate3d(${dx * 0.45}px, 0, 0) scale(1)`;
        }
      }
    }, { passive: false });

    fs.addEventListener('touchend', (e) => {
      if (mode === 'pinch') {
        if (e.touches.length === 0) {
          mode = 'none';
          if (scale < 1.06) resetZoom(true);
          else { clampPan(); applyTransform(true); }
        }
        return;
      }
      if (mode === 'pan') {
        mode = 'none';
        clampPan();
        applyTransform(true);
        return;
      }
      if (mode === 'swipe') {
        mode = 'none';
        if (fs.dataset.fsMode !== 'single' && Math.abs(swipeDx) > 45) {
          applyTransform(true);
          switchLightboxVersion(swipeDx < 0 ? 1 : -1);
          swipeDx = 0;
          return;
        }
        applyTransform(true);
      }
    });

    fs.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      if (moved) { moved = false; return; }
      const now = Date.now();
      if (now - lastTapTime < 280) {
        lastTapTime = 0;
        if (tapTimer) { clearTimeout(tapTimer); tapTimer = null; }
        if (scale > 1.05) {
          resetZoom(true);
        } else {
          scale = 2.4;
          tx = (window.innerWidth / 2 - e.clientX) * 0.9;
          ty = (window.innerHeight / 2 - e.clientY) * 0.9;
          clampPan();
          applyTransform(true);
        }
        return;
      }
      lastTapTime = now;
      if (scale <= 1.05) {
        tapTimer = setTimeout(() => {
          tapTimer = null;
          closeFullscreenViewer();
        }, 260);
      }
    });

    fs.addEventListener('wheel', (e) => {
      if (fs.classList.contains('hidden')) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 0.85;
      scale = clamp(scale * factor, 1, 5);
      if (scale <= 1.02) resetZoom(true);
      else { clampPan(); applyTransform(false); }
    }, { passive: false });

    window.addEventListener('keydown', (e) => {
      if (fs.classList.contains('hidden')) return;
      if (e.key === 'Escape') closeFullscreenViewer();
      else if (fs.dataset.fsMode !== 'single' && e.key === 'ArrowLeft') switchLightboxVersion(-1);
      else if (fs.dataset.fsMode !== 'single' && e.key === 'ArrowRight') switchLightboxVersion(1);
    });
  })();
  $('#btn-lb-jump').addEventListener('click', async () => {
    if (state.lightboxChapterIdx == null) return;
    $('#modal-lightbox').classList.add('hidden');
    $('#modal-gallery').classList.add('hidden');
    await openChapter(state.lightboxChapterIdx);
  });
  $('#btn-open-chars').addEventListener('click', openCharsModal);
  $('#btn-add-char').addEventListener('click', () => {
    state.editingChars.push({ id: 'char_' + Date.now(), nameCN: '', nameEN: '', appearance: '', outfit: '', enabled: true });
    renderCharList();
  });
  $('#char-list').addEventListener('input', (e) => {
    const card = e.target.closest('.char-card');
    if (!card || !e.target.dataset.cfield) return;
    state.editingChars[Number(card.dataset.cidx)][e.target.dataset.cfield] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  });
  $('#char-list').addEventListener('click', (e) => {
    const del = e.target.closest('[data-cdel]')?.dataset.cdel;
    if (del != null) { state.editingChars.splice(Number(del), 1); renderCharList(); }
  });
  $('#outfit-list').addEventListener('input', (e) => {
    const card = e.target.closest('.char-card');
    if (!card || !e.target.dataset.ofield) return;
    state.editingOutfits[Number(card.dataset.oidx)][e.target.dataset.ofield] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  });
  $('#outfit-list').addEventListener('click', (e) => {
    const del = e.target.closest('[data-odel]')?.dataset.odel;
    if (del != null) { state.editingOutfits.splice(Number(del), 1); renderOutfitList(); }
  });
  $('#btn-save-chars').addEventListener('click', async () => {
    state.currentBook.characters = state.editingChars;
    state.currentBook.outfits = state.editingOutfits;
    await saveBookMeta(state.currentBook);
    $('#modal-chars').classList.add('hidden');
    showToast('角色与服装库已保存');
  });
}


