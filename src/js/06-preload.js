/* ============================================================================
 * [MODULE 06] 后台双阶段流水线预生成（账本接力分镜 Worker + 串行生图队列）
 * ----------------------------------------------------------------------------
 * 【模块职责】
 * - 阶段 1 (runPreloadLlmWorker)：按章节顺序串行接力调用分镜 LLM（跑完第 N 章分镜并保存 <ledger> 后，
 *   无需等待第 N 章图片画完，立即携带最新 <ledger> 与最新 DNA/衣柜跑第 N+1 章分镜）。
 * - 阶段 2 (runPreloadImgWorker)：与阶段 1 并行推进，按队列依次调用生图后端稳步绘制插图并落盘。
 *
 * 【AI 维护铁律】
 * - 跨章账本连续性：MAX_CONCURRENT_LLM 默认必须保持为 1（串行接力分镜，与后台生图双轨并行）！
 *   因为单章 LLM 分镜仅需 ~10s，而单章 3 张图绘制需 ~60-120s，MAX_CONCURRENT_LLM = 1 已远快于生图消费速度，
 *   若盲目调大并发会导致后续章节在前章返回前就读取空的 prevLedger，彻底破坏分镜状态账本连续性！
 * ============================================================================ */
const preloadMgr = {
  llmRunning: false,
  imgRunning: false,
  bookId: null,
  currentLlmChapter: null,
  activeLlmChapters: new Set(),
  currentImgChapter: null,
  llmQueue: [],   // [{ bookId, chapterIdx }]
  imgQueue: [],   // [{ bookId, chapterIdx, illId }]
  llmStatus: '',
  imgStatus: '',
  abort: null,
};

function updatePreloadBanner() {
  if (!state.genAbort && !$('#btn-extract-ch-dna')?.disabled) {
    $('#gen-banner')?.classList.add('hidden');
  }
  const banner = $('#preload-banner');
  const textEl = $('#preload-banner-text');
  if (!banner || !textEl) return;
  if (!preloadMgr.llmRunning && !preloadMgr.imgRunning) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  const parts = [];
  if (preloadMgr.llmRunning && preloadMgr.llmStatus) parts.push(preloadMgr.llmStatus);
  if (preloadMgr.imgRunning && preloadMgr.imgStatus) parts.push(preloadMgr.imgStatus);
  textEl.textContent = parts.join(' ｜ ') || '后台流水线预画中...';
}

function stopClientPreload(notify = false) {
  for (const t of (preloadMgr.imgQueue || [])) {
    if (t) setLiveImgStatus(t.bookId, t.chapterIdx, t.illId, '');
  }
  preloadMgr.llmQueue = [];
  preloadMgr.imgQueue = [];
  if (preloadMgr.abort) {
    try { preloadMgr.abort.abort(); } catch {}
    preloadMgr.abort = null;
  }
  preloadMgr.llmRunning = false;
  preloadMgr.imgRunning = false;
  preloadMgr.currentLlmChapter = null;
  preloadMgr.currentImgChapter = null;
  preloadMgr.llmStatus = '';
  preloadMgr.imgStatus = '';
  updatePreloadBanner();
  if (notify) showToast('已停止后台连画队列');
}

async function startBatchFollowupChapters(book, fromChIdx, extraCount, userDemand = '') {
  if (!book || extraCount <= 0) return;
  if ((preloadMgr.llmRunning || preloadMgr.imgRunning) && preloadMgr.bookId && preloadMgr.bookId !== book.id) {
    stopClientPreload(false);
  }
  preloadMgr.bookId = book.id;
  if (!preloadMgr.abort || preloadMgr.abort.signal.aborted) {
    preloadMgr.abort = new AbortController();
  }

  const endIdx = Math.min(book.chapterCount - 1, fromChIdx + extraCount);
  const targets = [];
  for (let i = fromChIdx + 1; i <= endIdx; i++) {
    if (i < 0 || i >= book.chapterCount) continue;
    try {
      const ch = await getChapter(book.id, i);
      const hasDoneOrActive = (ch.illustrations || []).some((x) => x && (x.imageId || x.status === 'generating' || x.status === 'queued'));
      if (hasDoneOrActive) continue;
      if ((ch.charCount || 0) < 120) continue;
      const inLlm = preloadMgr.llmRunning && (preloadMgr.currentLlmChapter === i || preloadMgr.activeLlmChapters?.has(i));
      const inQueue = (preloadMgr.llmQueue || []).some((t) => t && t.bookId === book.id && t.chapterIdx === i);
      if (!inLlm && !inQueue) targets.push({ bookId: book.id, chapterIdx: i, userDemand: userDemand || '' });
    } catch {}
  }

  if (targets.length === 0) return;
  preloadMgr.llmQueue = [...(preloadMgr.llmQueue || []), ...targets];
  showToast('已加入后台连画队列：后续 ' + targets.length + ' 章', 2800);
  if (!preloadMgr.llmRunning) {
    runPreloadLlmWorker();
  }
}

let _preloadDnaLock = Promise.resolve();
async function runPreloadLlmWorker() {
  if (preloadMgr.llmRunning) return;
  preloadMgr.llmRunning = true;
  updatePreloadBanner();

  // 支持用户配置分镜 LLM 并发数（默认 1=串行账本接力；2~5=同批 DNA 提取后多章并发分镜，DNA 锁与章节快照保证跨批不串味）
  const MAX_CONCURRENT_LLM = Math.max(1, Math.min(5, Math.floor(Number(state.readerConfig?.llmConcurrency) || 1)));
  const STAGGER_MS = MAX_CONCURRENT_LLM > 1 ? 400 : 800;
  const activeChapters = preloadMgr.activeLlmChapters || new Set();
  activeChapters.clear();
  preloadMgr.activeLlmChapters = activeChapters;
  const inFlight = new Set();

  const refreshLlmBanner = () => {
    if (activeChapters.size === 0) return;
    const chLabels = Array.from(activeChapters).sort((a, b) => a - b).map((idx) => '第' + (idx + 1) + '章');
    const modeLabel = MAX_CONCURRENT_LLM > 1 ? ('并发分镜(' + MAX_CONCURRENT_LLM + '路)：') : '接力分镜中：';
    preloadMgr.llmStatus = modeLabel + chLabels.join('、') + (preloadMgr.llmQueue.length ? ('（队列余 ' + preloadMgr.llmQueue.length + ' 章）') : '');
    updatePreloadBanner();
  };

  const runOneChapter = async (task) => {
    const { bookId, chapterIdx, userDemand: taskUserDemand = '' } = task;
    const signal = preloadMgr.abort?.signal;
    if (signal?.aborted) return;

    activeChapters.add(chapterIdx);
    preloadMgr.currentLlmChapter = chapterIdx;
    refreshLlmBanner();
    try {
      const book = await getBookMeta(bookId);
      const ch = await getChapter(bookId, chapterIdx);
      const effective = resolveEffectiveConfig(state.readerConfig);
      const { historyText, prevLedger, prevPrevLedger } = await buildPreviousChaptersContext(bookId, chapterIdx, effective.historyDepth);
      const floors = splitParagraphsIntoFloors(ch.paragraphs || [], effective.maxFloorChars);
      const existingIlls = ch.illustrations || [];

      // 若所有楼层均已规划完成：有未画完的直接补画，否则跳过
      const plannedFloorSet = new Set(Array.isArray(ch.plannedFloors) ? ch.plannedFloors : []);
      const allFloorsHaveCards = floors.length > 0 && floors.every((fl) => {
        const fEnd = fl.startPara + Math.max(0, (fl.paragraphs?.length || 1) - 1);
        return existingIlls.some((x) => {
          const p = Number(x?.paragraphIndex);
          return Number.isFinite(p) && p >= fl.startPara && p <= fEnd;
        });
      });
      if (allFloorsHaveCards) {
        const retryCards = existingIlls.filter((x) => x && !x.imageId);
        if (retryCards.length > 0) {
          for (const r of retryCards) {
            const alreadyQueued = preloadMgr.imgQueue.some((q) => q && q.bookId === bookId && q.chapterIdx === chapterIdx && q.illId === r.id);
            if (!alreadyQueued) {
              preloadMgr.imgQueue.push({ bookId, chapterIdx, illId: r.id, paragraphIndex: Number(r.paragraphIndex) || 0 });
              setLiveImgStatus(bookId, chapterIdx, r.id, 'queued');
            }
          }
          preloadMgr.imgQueue.sort((a, b) => (a.chapterIdx - b.chapterIdx) || ((a.paragraphIndex || 0) - (b.paragraphIndex || 0)));
          if (!preloadMgr.imgRunning && preloadMgr.imgQueue.length > 0) runPreloadImgWorker();
        }
        return;
      }

      let latestLedger = ch.ledger || prevLedger;
      let rollingHistory = historyText;
      let totalPlannedInCh = 0;

      // 串行化 DNA 检查与提取，防止多章并行时重复提取同一批 DNA
      let dnaAborted = false;
      const dnaStep = _preloadDnaLock.then(async () => {
        if (signal?.aborted) { dnaAborted = true; return; }
        const dnaPrefsPre = getEffectiveDnaPrefs(book);
        let _dnaPreDone = Boolean(ch.dnaExtracted);
        if (!_dnaPreDone && dnaPrefsPre.dnaEnabled && dnaPrefsPre.dnaAutoExtract) {
          const _artPre = await _loadBookArt(bookId);
          if (_artPre?.[String(chapterIdx)]?.dnaExtracted) _dnaPreDone = true;
        }
        if (_dnaPreDone && dnaPrefsPre.dnaEnabled && dnaPrefsPre.dnaAutoExtract && dnaPrefsPre.dnaScope !== 'global') {
          const _curDnaPre = await loadBookDna(bookId);
          if (Object.keys(_curDnaPre?.entries || {}).length === 0) {
            _dnaPreDone = false;
            ch.dnaExtracted = false;
          }
        }
        if (dnaPrefsPre.dnaEnabled && dnaPrefsPre.dnaAutoExtract && !_dnaPreDone && !signal?.aborted) {
          try {
            preloadMgr.llmStatus = '🧬 准备提取第 ' + (chapterIdx + 1) + ' 章 DNA...';
            updatePreloadBanner();
            const batchChs = await buildDnaBatchForChapter(book, chapterIdx, dnaPrefsPre.dnaExtractEvery || 1);
            const rangeLabel = batchChs.length > 1
              ? ('第 ' + (batchChs[0].index + 1) + '–' + (batchChs[batchChs.length - 1].index + 1) + ' 章')
              : ('第 ' + (chapterIdx + 1) + ' 章');
            preloadMgr.llmStatus = '🧬 提取 DNA：' + rangeLabel + ' [' + getDnaPresetInfo(getDnaRaw(), book).activeName + ']...';
            updatePreloadBanner();
            const dnaResPre = await extractChapterDna({ book, chapter: ch, chapters: batchChs, effectiveConfig: effective, signal });
            if (!dnaResPre || !dnaResPre.parsedCount) {
              if (!signal?.aborted) {
                showToast(dnaResPre?.truncated ? ('后台第 ' + (chapterIdx + 1) + ' 章 DNA 回复被截断（已拒收），已暂停预画') : ('后台第 ' + (chapterIdx + 1) + ' 章 DNA 未解析出角色，已暂停预画'), 4500);
              }
              stopClientPreload(false);
              dnaAborted = true;
              return;
            }
            const doneIdxs = (dnaResPre.coveredIndices && dnaResPre.coveredIndices.length) ? dnaResPre.coveredIndices : [chapterIdx];
            await markChaptersDnaExtracted(bookId, doneIdxs);
            if (doneIdxs.includes(chapterIdx)) ch.dnaExtracted = true;
            if (dnaResPre && (dnaResPre.added > 0 || dnaResPre.updated > 0)) {
              showToast('后台已提取 ' + rangeLabel + ' DNA：新增 ' + dnaResPre.added + ' · 更新 ' + dnaResPre.updated + '（共 ' + dnaResPre.total + ' 人）', 3000);
            }
          } catch (dnaErr) {
            console.warn('[智绘小说阅读器] 后台预画提取第 ' + (chapterIdx + 1) + ' 章 DNA 失败:', dnaErr);
            if (!signal?.aborted) {
              showToast('后台第 ' + (chapterIdx + 1) + ' 章 DNA 提取失败，已暂停预画：' + (dnaErr?.message || dnaErr), 4500);
              stopClientPreload(false);
            }
            dnaAborted = true;
          }
        }
      });
      _preloadDnaLock = dnaStep.catch(() => {});
      await dnaStep;
      if (dnaAborted || signal?.aborted) return;

      // 锁定本章 DNA 快照，避免后台提取更后批次 DNA 时中途覆盖本章正在拆楼的服装
      let chDnaSnapshot = null;
      if (getEffectiveDnaPrefs(book).dnaEnabled) {
        try {
          const snapDna = await loadBookDna(bookId);
          chDnaSnapshot = JSON.parse(JSON.stringify(snapDna?.entries || {}));
        } catch {}
      }

      refreshLlmBanner();
      const pendingPreFloors = [];
      for (let fIdx = 0; fIdx < floors.length; fIdx++) {
        if (signal?.aborted) break;
        const floor = floors[fIdx];
        const floorEndPara = floor.startPara + Math.max(0, (floor.paragraphs?.length || 1) - 1);
        const floorKey = floor.startPara + ':' + floorEndPara;
        const floorText = '【' + ch.title + '】\n' + floor.paragraphs.join('\n');

        // 断点续跑：已规划过且已有卡片的楼层直接跳过 LLM，只把未画完的补进队列
        const curFloorIlls = existingIlls.filter((x) => {
          const p = Number(x?.paragraphIndex);
          return Number.isFinite(p) && p >= floor.startPara && p <= floorEndPara;
        });
        if (curFloorIlls.length > 0) {
          plannedFloorSet.add(floorKey);
          const unfinished = curFloorIlls.filter((x) => x && !x.imageId);
          for (const r of unfinished) {
            const alreadyQueued = preloadMgr.imgQueue.some((q) => q && q.bookId === bookId && q.chapterIdx === chapterIdx && q.illId === r.id);
            if (!alreadyQueued) {
              preloadMgr.imgQueue.push({ bookId, chapterIdx, illId: r.id, paragraphIndex: Number(r.paragraphIndex) || 0 });
              setLiveImgStatus(bookId, chapterIdx, r.id, 'queued');
            }
          }
          preloadMgr.imgQueue.sort((a, b) => (a.chapterIdx - b.chapterIdx) || ((a.paragraphIndex || 0) - (b.paragraphIndex || 0)));
          if (!preloadMgr.imgRunning && preloadMgr.imgQueue.length > 0) runPreloadImgWorker();
          rollingHistory = rollingHistory ? (rollingHistory + '\n\n' + floorText) : floorText;
          continue;
        }

        pendingPreFloors.push({
          fIdx,
          floor,
          floorKey,
          floorText,
          historySnapshot: trimHistoryText(rollingHistory),
        });
        rollingHistory = rollingHistory ? (rollingHistory + '\n\n' + floorText) : floorText;
      }

      const usePreFloorConc = MAX_CONCURRENT_LLM > 1 && pendingPreFloors.length > 1;
      let preFloorSaveChain = Promise.resolve();
      const enqueuePreFloorSave = (fn) => {
        const p = preFloorSaveChain.then(fn, fn);
        preFloorSaveChain = p.then(() => {}, () => {});
        return p;
      };

      const runOnePreFloor = async (fTask) => {
        if (signal?.aborted) return;
        const { fIdx, floor, floorKey, floorText, historySnapshot } = fTask;
        if (!usePreFloorConc && floors.length > 1) {
          preloadMgr.llmStatus = '分镜中：第 ' + (chapterIdx + 1) + ' 章（' + (fIdx + 1) + '/' + floors.length + ' 楼）';
          updatePreloadBanner();
        }
        const planned = await enqueueLlmPlanSlot(() => planFloorIllustrations({
          book,
          effectiveConfig: effective,
          floorText,
          historyText: historySnapshot,
          bookCharacters: book.characters || [],
          bookOutfits: book.outfits || [],
          userDemand: taskUserDemand || '',
          prevLedger: latestLedger,
          prevPrevLedger,
          chapterIdx,
          dnaSnapshot: chDnaSnapshot,
          signal,
        }), signal);

        if (signal?.aborted) return;
        const anchored = matchAnchorsToParagraphs(planned.items, floor.paragraphs, floor.startPara);
        const recs = anchored.map((item) => ({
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
        if (recs.length > 0) {
          await enqueuePreFloorSave(async () => {
            if (signal?.aborted) return;
            if (planned.ledger) latestLedger = planned.ledger;
            if (planned.rawOutput) ch.lastLlmRaw = planned.rawOutput;
            totalPlannedInCh += recs.length;
            plannedFloorSet.add(floorKey);
            // 每跑完 1 楼立刻落盘并推去画图，大章断线/刷新绝不丢进度
            const freshCh = await getChapter(bookId, chapterIdx);
            freshCh.illustrations = [...(freshCh.illustrations || []), ...recs];
            freshCh.illustrations.sort((a, b) => (Number(a?.paragraphIndex) || 0) - (Number(b?.paragraphIndex) || 0));
            freshCh.plannedFloors = [...new Set([...(freshCh.plannedFloors || []), ...Array.from(plannedFloorSet)])];
            freshCh.ledger = latestLedger;
            if (ch.lastLlmRaw) freshCh.lastLlmRaw = ch.lastLlmRaw;
            await saveChapter(bookId, chapterIdx, freshCh);

            if (state.currentBook && state.currentBook.id === bookId && state.currentChapterIdx === chapterIdx) {
              state.currentChapter = freshCh;
              await renderChapterBody();
              if (freshCh.ledger) $('#chapter-ledger-badge').classList.remove('hidden');
            }

            for (const r of recs) {
              preloadMgr.imgQueue.push({ bookId, chapterIdx, illId: r.id, paragraphIndex: Number(r.paragraphIndex) || 0 });
              setLiveImgStatus(bookId, chapterIdx, r.id, 'queued');
            }
            preloadMgr.imgQueue.sort((a, b) => (a.chapterIdx - b.chapterIdx) || ((a.paragraphIndex || 0) - (b.paragraphIndex || 0)));
            if (!preloadMgr.imgRunning && preloadMgr.imgQueue.length > 0) {
              runPreloadImgWorker();
            }
          });
        }
      };

      if (usePreFloorConc) {
        await Promise.all(pendingPreFloors.map(async (fTask, idx) => {
          if (idx > 0) await new Promise((r) => setTimeout(r, Math.min(idx * 200, 1000)));
          if (signal?.aborted) return;
          await runOnePreFloor(fTask);
        }));
      } else {
        for (const fTask of pendingPreFloors) {
          if (signal?.aborted) break;
          await runOnePreFloor(fTask);
        }
      }

      if (signal?.aborted) return;
      if (totalPlannedInCh === 0 && existingIlls.length === 0) {
        showToast('后台第 ' + (chapterIdx + 1) + ' 章未解析出有效插图，未标记为已完成，可重试', 4000);
        return;
      }
    } catch (err) {
      if (!signal?.aborted) {
        const msg = err?.message || '未知错误';
        showToast('后台第 ' + (chapterIdx + 1) + ' 章分镜失败：' + msg, 4500);
        if (/\b(?:HTTP\s*)?(?:401|402|403|429)\b|LLM 直连失败|too\s+many\s+requests|insufficient_quota|invalid_api_key|rate[\s_-]?limit|暂时受限/i.test(msg)) {
          preloadMgr.llmQueue = [];
        }
      }
    } finally {
      activeChapters.delete(chapterIdx);
      refreshLlmBanner();
    }
  };

  while ((preloadMgr.llmQueue.length > 0 || inFlight.size > 0) && !preloadMgr.abort?.signal?.aborted) {
    while (preloadMgr.llmQueue.length > 0 && inFlight.size < MAX_CONCURRENT_LLM && !preloadMgr.abort?.signal?.aborted) {
      const task = preloadMgr.llmQueue.shift();
      if (!task) continue;
      const p = runOneChapter(task).finally(() => inFlight.delete(p));
      inFlight.add(p);
      if (preloadMgr.llmQueue.length > 0 && inFlight.size < MAX_CONCURRENT_LLM && !preloadMgr.abort?.signal?.aborted) {
        await new Promise((r) => setTimeout(r, STAGGER_MS));
      }
    }
    if (inFlight.size > 0) {
      await Promise.race(inFlight);
    }
  }

  preloadMgr.llmRunning = false;
  preloadMgr.currentLlmChapter = null;
  preloadMgr.llmStatus = '';
  updatePreloadBanner();
}

async function runPreloadImgWorker() {
  if (preloadMgr.imgRunning) return;
  preloadMgr.imgRunning = true;
  updatePreloadBanner();

  while (preloadMgr.imgQueue.length > 0 && !preloadMgr.abort?.signal?.aborted) {
    const job = preloadMgr.imgQueue.shift();
    if (!job) continue;
    const { bookId, chapterIdx, illId } = job;
    const signal = preloadMgr.abort?.signal;
    if (signal?.aborted) break;

    preloadMgr.currentImgChapter = chapterIdx;
    try {
      const ch = await getChapter(bookId, chapterIdx);
      const rec = (ch.illustrations || []).find((x) => x.id === illId);
      if (!rec || (rec.imageId && rec.status === 'done')) continue;

      const left = preloadMgr.imgQueue.length + 1;
      const queuedAhead = getImageGenPendingCount() > 0;
      rec.status = queuedAhead ? 'queued' : 'generating';
      rec.error = '';
      setLiveImgStatus(bookId, chapterIdx, illId, rec.status);
      if (state.currentBook?.id === bookId && state.currentChapterIdx === chapterIdx) {
        state.currentChapter = ch;
        if (!(await patchIllCardInDom(rec))) await renderChapterBody();
      }

      preloadMgr.imgStatus = (queuedAhead ? '排队中：第 ' : '绘图中：第 ') + (chapterIdx + 1) + ' 章 · ' + (rec.title || '插图') + ' (队列余 ' + left + ' 张)';
      updatePreloadBanner();

      const effective = resolveEffectiveConfig(state.readerConfig);
      try {
        const gen = await generateImage(effective, rec, signal, async () => {
          rec.status = 'generating';
          setLiveImgStatus(bookId, chapterIdx, illId, 'generating');
          preloadMgr.imgStatus = '绘图中：第 ' + (chapterIdx + 1) + ' 章 · ' + (rec.title || '插图') + ' (队列余 ' + left + ' 张)';
          updatePreloadBanner();
          if (state.currentBook?.id === bookId && state.currentChapterIdx === chapterIdx) {
            const liveRec = (state.currentChapter?.illustrations || []).find((x) => x.id === illId);
            if (liveRec) liveRec.status = 'generating';
            if (!(await patchIllCardInDom(liveRec || rec))) await renderChapterBody();
          }
        });
        const imageId = await saveImageBlob(bookId, gen.blob);
        // 重新读一次章节防止覆盖同章其他并发保存
        const freshCh = await getChapter(bookId, chapterIdx);
        const freshRec = (freshCh.illustrations || []).find((x) => x.id === illId);
        if (freshRec) {
          freshRec.imageId = imageId;
          freshRec.size = freshRec.size || { width: gen.meta.width, height: gen.meta.height };
          freshRec.genMeta = gen.meta;
          freshRec.status = 'done';
          freshRec.error = '';
          await saveChapter(bookId, chapterIdx, freshCh);
          if (state.currentBook?.id === bookId) {
            state.currentBook = await getBookMeta(bookId);
            renderToc($('#toc-search').value);
            if (state.currentChapterIdx === chapterIdx) {
              state.currentChapter = freshCh;
              if (!(await patchIllCardInDom(freshRec))) await renderChapterBody();
            }
          }
        }
      } catch (imgErr) {
        if (signal?.aborted) break;
        const freshCh = await getChapter(bookId, chapterIdx);
        const freshRec = (freshCh.illustrations || []).find((x) => x.id === illId);
        if (freshRec) {
          freshRec.status = 'error';
          freshRec.error = imgErr.message || '生图失败';
          await saveChapter(bookId, chapterIdx, freshCh);
          if (state.currentBook?.id === bookId && state.currentChapterIdx === chapterIdx) {
            state.currentChapter = freshCh;
            await renderChapterBody();
          }
        }
      } finally {
        setLiveImgStatus(bookId, chapterIdx, illId, '');
      }
    } catch {
      setLiveImgStatus(bookId, chapterIdx, illId, '');
    }
  }

  preloadMgr.imgRunning = false;
  preloadMgr.currentImgChapter = null;
  preloadMgr.imgStatus = '';
  updatePreloadBanner();
}


