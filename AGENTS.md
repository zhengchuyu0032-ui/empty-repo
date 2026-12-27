# AGENTS.md — 智绘小说阅读器（衣柜分支）架构规范与老师模型维护教案

> **致后续接手维护本项目的 AI 工程师**：
> 本项目是一个运行在 **SillyTavern（酒馆）TavernHelper / JS-Slash-Runner** 环境下的大型全栈级前端应用（约 15,000 行源码），集成了本地 TXT/在线 Legado 3.0 书源阅读、LLM 角色 DNA 提取与「多套服装衣柜」动态追踪、跨章视觉连续性账本（`<ledger>`）、多后端 AI 配图（Chatu8 / NovelAI V3~V4.5 / SD WebUI / ComfyUI / OpenAI 图像 API）以及零依赖 EPUB 3/2 打包导出。
>
> 前任 AI 在单文件近 14,000 行 Base64 内联代码中迭代时，因上下文丢失与缺乏工程约束引入了 16 处严重 Bug 与架构隐患（已在 `v2.10.1` 全部根治并拆分为模块化工程）。**在修改任何一行代码之前，请务必完整阅读本教案。**

---

## 一、黄金工作流（Golden Workflow — 必读第一准则）

1. **严禁手改构建产物**：
   - 外层目录的 `../智绘小说阅读器_衣柜分支_v*.json` 与 `dist/preview_inner.html` 均为 `build.py` 自动编译生成。**绝对禁止**直接去解码或手改 `.json` 中的 `HTML_B64` 字符串。
2. **单一版本号数据源**：
   - 版本号统一维护在 `manifest.json` 的 `"version"` 字段（外层宿主协议变更时同步递增 `"hostScriptVersion"`）。请勿在 HTML 或 JS 中硬编码版本号，构建器会自动替换 `{{APP_VERSION}}` 与 `{{HOST_VERSION}}`。
3. **标准修改与自检闭环**：
   ```powershell
   # 第 1 步：阅读目标模块顶部的 [MODULE 0X] 架构铁律注释，编辑 src/ 下源码
   # 第 2 步：执行 6 项自动化静态门禁检查（Node 语法 + DOM ID 双向对齐 + 视图类名 + 属性名 + z-index 层级 + 宏替换）
   python build.py --check

   # 第 3 步：静态检查 0 报错后，编译生成酒馆助手可导入的 JSON 包
   python build.py
   ```
   > **铁律**：只要 `python build.py --check` 返回非 0 退出码，说明你引入了语法错误、悬空 DOM ID 或违反了架构不变量，**必须先修复再交付给用户**。

---

## 二、四层系统架构与跨窗口通信拓扑

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ Layer 1: 酒馆顶层宿主窗口 (src/host.js -> window.parent / SillyTavern)        │
│  - 注入顶栏书本图标 (#st-novel-reader-btn) 与全屏遮罩 (#st-novel-reader-overlay)│
│  - 将 HTML_B64 解码为 UTF-8 Blob URL 挂载至 #st-novel-reader-iframe          │
│  - 暴露 __TH_NR_CLEANUP__() 支持脚本热重载清理旧监听与旧版本号 iframe         │
│  - 监听 postMessage('TH_NR_OPEN_DNA')：临时借用 Chatu8 #dna-tab 并双观察器归还 │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │ window.parent / postMessage
                                       ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ Layer 2: 阅读器主应用 Iframe (template.html + styles.css + src/js/01..07.js) │
│  - 书架管理 / 阅读排版 / 角色 DNA 与衣柜可视化编辑 / 全书画廊与多版本重绘灯箱 │
│  - 双轨配图流水线：DNA+衣柜提取 -> 楼层分镜规划(<ledger>) -> 串行生图队列     │
│  - 后台静默预加载调度器 (06-preload.js)：LLM 单通道账本接力 + 生图后台并行     │
└───────────────┬──────────────────────────────────────────┬───────────────────┘
                │ _getStTop().fetch(...)                   │ postMessage (RPC)
                ▼                                          ▼
┌─────────────────────────────────────────┐  ┌─────────────────────────────────┐
│ Layer 3: 酒馆服务端存储与外部 AI 接口   │  │ Layer 4: 零信任书源 JS 沙箱     │
│  - /api/files/upload & /user/files/nr_* │  │ <iframe sandbox="allow-scripts">│
│  - Chatu8 IndexedDB 角色 DNA 库双向同步 │  │  - 无 allow-same-origin (null源)│
│  - /proxy/:url 跨域代理 (需开启配置)    │  │  - 物理隔绝酒馆 API/Cookie/LS   │
│  - LLM / NAI / SD / ComfyUI / OpenAI    │  │  - NEED_HTTP 异步确定性重放     │
└─────────────────────────────────────────┘  └─────────────────────────────────┘
```

---

## 三、模块化源码目录与职责边界

构建时，`build.py` 会将 `src/styles.css` 注入 `src/template.html` 的 `{{INLINE_STYLES}}`，并按 `manifest.json` 中声明的**固定顺序**拼接 `src/js/01..07.js` 注入 `{{INLINE_SCRIPTS}}`（所有模块共享同一个顶层作用域，因此函数命名需保持全局唯一）：

| 文件路径 | 行数规模 | 核心职责与关键入口 | 维护禁区 |
| :--- | :--- | :--- | :--- |
| `manifest.json` | ~30 行 | 脚本唯一 UUID (`9d7c3e41-...`)、版本号、JS 拼接顺序、输出文件名 | **切勿更改 `scriptMeta.id`**，否则酒馆导入会变成重复脚本而非覆盖升级 |
| `build.py` | ~200 行 | 模块组装、UTF-8 Base64 编码、6 项静态不变量门禁检查 | 新增动态创建的 DOM ID 若被 `$('#id')` 查询，需登记到 `DYNAMIC_IDS` |
| `src/host.js` | ~290 行 | 酒馆顶栏挂载、全屏容器切换、`#dna-tab` 跨插件借用与热重载清理 | 任何宿主事件必须登记在 `__TH_NR_CLEANUP__` 中以便重装时卸载 |
| `src/template.html` | ~880 行 | 全部静态视图 (`#view-shelf` / `#view-reader`)、抽屉与模态弹窗骨架 | 删除按钮/输入框前必须全局搜索其 `id`，防止 JS 引用悬空 |
| `src/styles.css` | ~1100 行 | CSS 变量主题（日间/羊皮纸/夜间/墨绿）、响应式布局、弹窗与卡片样式 | 新增弹窗 `z-index` 必须 `< 10000`（确保 `.toast` 永远在最顶层） |
| `src/js/01-storage.js` | ~920 行 | 酒馆 `/user/files/` JSON/PNG 读写、串行锁 (`enqueueMetaSave`/`enqueueArtSave`)、`patchBookMeta`、防抖书架索引、TXT 智能分章与 `remapBookDnaChapters` | **禁止**绕过 `enqueueMetaSave` / `patchBookMeta` 直接裸写 `meta.json` |
| `src/js/02-dna-wardrobe.js` | ~1270 行 | V3/V4 角色 DNA 解析合并、Chatu8 DNA 互通、衣柜解析 (`parseOutfitWardrobeBlocks`)、章节范围解析 (`parseChapterSpecToZeroBased`)、动态穿搭覆盖 (`buildDnaContentWithWardrobe`) | 涉及服装槽位必须统一引用 `DNA_ALL_OUTFIT_FIELDS`（7 槽位），禁止硬编码仅 V3 的 3 槽位 |
| `src/js/03-llm-imggen.js` | ~2030 行 | OpenAI/Claude 兼容 LLM 调用、自定义 Tool Call 提取、楼层分镜 Prompt 与 `<ledger>` 解析、NAI V3/V4 ZIP 解包、SD/ComfyUI/Chatu8 生图后端 | ComfyUI 取消任务必须走 `cancelComfyPromptSafely`（禁止盲发全局 `/interrupt`） |
| `src/js/04-reader-gallery.js` | ~2650 行 | 运行时 `state`、书架/阅读器渲染、段落插图挂载、单张重绘 (`retrySingleIllustration`)、画廊/灯箱、全书角色改名与 DNA/衣柜编辑 UI | `#view-reader` 与 `#view-shelf` 显隐判断**只能用** `.classList.contains('active')` |
| `src/js/05-epub-events.js` | ~1720 行 | 全局事件绑定 (`bindEvents`)、快捷键 (`Escape` 关顶层弹窗)、零依赖 CRC32/ZIP 与标准 EPUB 3+2 导出器（含图片魔数嗅探转码） | 导出 EPUB 图片必须经过 `fetchImageBytesForEpub` 魔数校验，禁止写入 `octet-stream` |
| `src/js/06-preload.js` | ~380 行 | 后续章节后台预加载队列（`MAX_CONCURRENT_LLM = 1` 串行账本接力 + 后台串行生图） | **严禁**将 `MAX_CONCURRENT_LLM` 改大，否则跨章 `<ledger>` 必然断链 |
| `src/js/07-legado-sources.js` | ~2650 行 | Legado 3.0 书源管理、`/proxy/` 异步请求、CSS/JSONPath/Regex 规则引擎、`@js` 隐藏沙箱 iframe 与确定性 HTTP 重放、在线追更缓存 | **严禁**把 `@js` 移回主窗口 `eval`；**严禁**恢复同步 XHR 或把 POST 表单强转 JSON |

---

## 四、核心持久化数据契约（Data Schema Contracts）

所有持久化文件均保存在酒馆当前用户目录 `/user/files/` 下（文件名前缀 `nr_`）：

1. **`nr_library_index.json`（书架轻量索引）**：
   - 结构：`{ version: 1, books: [ { id, title, author, coverImageId, sourceType, chapterCount, currentChapter, totalIllustrations, pinned, updatedAt, ... } ] }`
   - 写入机制：由 `01-storage.js` 的 `_scheduleIndexUpsert` 做 **350ms 内存合并防抖** + `enqueueIndexSave` 串行落盘；在 `listBooks()`、`deleteBook()`、`pagehide`、`beforeunload` 时通过 `flushPendingIndexSaves()` 强制刷盘。
2. **`nr_<bookId>_meta.json`（单书轻量元数据）**：
   - 核心字段：`currentChapter` (0-based 整数)、`dnaPrefs` (`{ dnaEnabled, dnaPreset, dnaScope, dnaUseRanobe, dnaAutoExtract, dnaExtractEvery, dnaOutfitWardrobe }`)、`chapters` (`[{ index, title, charCount, illustrationCount }]`)、`totalChars`、`sourceType` (`"txt"` | `"legado"`)。
3. **`nr_<bookId>_dna.json`（本书独立角色 DNA 与多章服装衣柜库）**：
   - 结构：`{ entries: { "<角色姓名>": { ...角色档案与 _outfits 衣柜数组 } } }`。与酒馆 `st-chatu8-dna` 扩展完全同构，兼容 V3 经典模式与 V4 17 槽位分部位模式：
     ```json
     {
       "entries": {
         "苏浅": {
           "姓名": "苏浅",
           "别称": "浅浅、苏学姐",
           "_manualAliases": ["学姐"],
           "外貌特征": "黑长直发，湛蓝眼眸",
           "外貌串": "1girl, long_black_hair, blue_eyes",
           "当前衣着/装扮": "深蓝水手服与百褶裙",
           "上半身服装": "白色水手领短袖衬衫",
           "下半身服装": "深蓝百褶裙与黑色过膝袜",
           "上半身服装串": "white_sailor_shirt, navy_collar",
           "下半身服装串": "navy_pleated_skirt, black_kneehighs",
           "_lastDnaChapters": [0, 1],
           "_outfits": [
             {
               "name": "苏浅",
               "label": "常服校服",
               "keywords": ["水手服", "百褶裙"],
               "chapters": [0, 1],
               "fields": {
                 "当前衣着/装扮": "深蓝水手服与百褶裙",
                 "上半身服装": "白色水手领短袖衬衫",
                 "下半身服装": "深蓝百褶裙与黑色过膝袜",
                 "上半身服装串": "white_sailor_shirt, navy_collar",
                 "下半身服装串": "navy_pleated_skirt, black_kneehighs"
               }
             }
           ]
         }
       }
     }
     ```
   - **重要约定**：`_lastDnaChapters` 与 `_outfits[].chapters` 存储的**全部是 0-based 章节数组下标**（UI 展示时 `+1`，用户输入或 LLM 输出经 `parseChapterSpecToZeroBased(rawSpec, coveredIndices, batchChapters)` 转回 0-based）。
4. **`nr_<bookId>_art.json`（分章插图与跨章视觉账本）**：
   - 以字符串章节下标 `"0"`, `"1"` 为键：
     ```json
     {
       "0": {
         "chapterIndex": 0,
         "ledger": "时间环境：傍晚教室...\n角色状态：苏浅穿深蓝水手服...",
         "illustrations": [
           {
             "id": "ill_...",
             "anchorParagraph": 12,
             "caption": "场景描述",
             "basePrompt": "1girl, classroom, sunset, ...",
             "flatPrompt": "1girl, solo, ...",
             "characters": [ { "name": "苏浅", "prompt": "1girl, ...", "x": 0.5, "y": 0.5 } ],
             "imageId": "img_...",
             "activeVer": 0,
             "versions": [
               { "imageId": "img_...", "flatPrompt": "...", "basePrompt": "...", "characters": [...], "createdAt": "..." }
             ]
           }
         ]
       }
     }
     ```

---

## 五、老师模型复盘教案：前任 AI 的 8 类典型失误与防复发铁律

以下是对前任 AI 在 `v2.10.0` 中留下的真实 Bug 的深度根因剖析。理解**“为什么前任 AI 会写错”**，能帮助你在后续迭代中彻底免疫同类失误：

### 教案 1：UI 状态约定混用（`.view.active` vs `.hidden`）与“幻觉选择器”
- **前任失误**：
  1. 本项目顶层视图（`#view-shelf`、`#view-reader`）通过 `.view { display: none; }` + `.view.active { display: block; }` 切换，从不使用 `.hidden`；而弹窗/抽屉使用 `.hidden` 控制显隐。前任 AI 在写滚动进度保存器与拖拽导入监听时，想当然地写了 `if ($('#view-reader').classList.contains('hidden')) return;`，导致条件恒为 `false`——**用户在书架页一滚动鼠标，阅读器当时的 `scrollTop=0` 就把阅读进度覆盖清零了**！
  2. 前任 AI 凭记忆编造了 `#reader-view`（真实 ID 是 `#view-reader`）、`data-pidx`（真实属性是 `data-para-idx`）、`.topbar`（真实类名是 `.shelf-header`），导致段落精准滚动恢复与移动端顶栏适配全部静默失效。
- **防复发铁律**：
  - 判断主视图是否激活，**唯一合法写法**是 `$('#view-reader')?.classList.contains('active')` 与 `$('#view-shelf')?.classList.contains('active')`（已写入 `build.py` 静态门禁第 3 条）。
  - 写任何 DOM ID 或 `data-*` 属性前，必须在 `src/template.html` 或对应渲染函数中核对真实命名，跑一遍 `python build.py --check` 验证 ID 100% 存在。

### 教案 2：新增 V4 分部位槽位时遗忘 V3 经典槽位，且衣柜覆盖未清空残留槽位
- **前任失误**：
  1. `st-chatu8-dna` 早期使用 V3 服装槽位（`当前衣着/装扮`、`服装DNA`、`服装串`），后期扩充了 V4 分部位槽位（`上半身服装`、`下半身服装`、`上半身服装串`、`下半身服装串`）。前任 AI 在实现“衣柜归档”和“可视化衣柜编辑弹窗”时只处理了部分字段，导致 V3 模式角色的 `服装DNA`/`服装串` 无法完整入柜，锁外貌与精简发送字段按钮也漏掉了新增的 V4 槽位。
  2. 更隐蔽的是：当角色基础档案 `rec` 里留着 V3 的 `服装串: "evening_gown"`，而第 5 章衣柜命中了一套 V4 分体泳装 `{ 上半身服装串: "white_bikini", 下半身服装串: "frilled_bikini_bottom" }`（不含 `服装串`）时，前任直接 `{ ...rec, ...chosen.fields }` 浅合并，没删除未被新套装提供的旧服装字段，最终发给分镜 LLM 的档案变成了**“中文写泳装、英文留晚礼服”的新旧服装串台缝合**！
- **防复发铁律**：
  - 凡涉及服装槽位的读取、归档、编辑、精简，统一使用 `02-dna-wardrobe.js` 的常量 `DNA_ALL_OUTFIT_FIELDS`（完整 7 个中英槽位：`当前衣着/装扮`、`上半身服装`、`下半身服装`、`服装DNA`、`上半身服装串`、`下半身服装串`、`服装串`）与 `DNA_ALL_APPEARANCE_LOCK_FIELDS`。
  - 衣柜套装覆盖基础档案时（`applyOutfitOverlay`），**必须先删除基础档案中所有未被命中套装提供的服装槽位**，再覆盖命中套装字段，彻底杜绝新旧衣服串台。

### 教案 3：单章换装“单向归档”陷阱 + 关键词匹配无视否定语境
- **前任失误**：
  1. 当角色在第 3 章换了新衣服时，`extractChapterDna` 把**旧衣服**归档进了 `rec._outfits`，并把**新衣服**写进了 `rec.content`，却**忘了把新衣服也同步登记进 `rec._outfits`**！结果第 3 章真正生图时，`buildDnaContentWithWardrobe` 看到 `rec._outfits` 非空（里面只有旧衣服），一旦正文出现“她把换下的旧校服叠好”触发了关键词，旧衣服立刻反向覆盖回 `rec.content`，把刚换上的新衣服吞掉了！
  2. 关键词匹配用简单的 `chapterText.includes(kw)`，遇到“脱下铠甲”“没穿校服”照样判定命中。
  3. LLM 输出的 `"1-3"`、`"第2~4章"` 或批次内相对章号 `"1"` 被 `parseInt("1-3", 10)` 粗暴截断成 `1` 再减 1 变成第 0 章，导致章节绑定全部错乱。
- **防复发铁律**：
  - 检测到服装变更时，必须执行**双向归档**：旧服装（带历史章节）与新服装（带当前章节）同时落入 `rec._outfits`。
  - 正文服装关键词匹配必须走 `hasPositiveOutfitKeywordHit`（排除“脱下/换下/褪去/未穿...”等否定前缀与泛词黑名单 `DNA_GENERIC_OUTFIT_STOPWORDS`），且章节锚点权重必须高于弱关键词权重。
  - 所有章节范围字符串解析必须统一调用 `parseChapterSpecToZeroBased`。

### 教案 4：新增数据实体却遗漏“全生命周期”联动（合并、改名、重分章、追更移位）
- **前任失误**：
  - 前任 AI 新增了 `rec._outfits` 和 `book.outfits`，但没去检查已有功能：
    - 手动合并两个重复角色时，`src._outfits` 直接被丢弃；
    - 全书角色改名时，`book.outfits[].characterName` 和 `_manualAliases` 没跟着改，导致衣柜与角色断联；
    - 用户点击“重新智能分章”或在线小说刷新目录发生前插章节移位（`shifted`）时，只迁移了插图或重置了章节，没迁移角色 `_chapters` 和衣柜 `chapters`，导致全书衣柜绑定章号全部错位。
- **防复发铁律**：
  - **实体生命周期检查法则**：每当你在 `meta` 或 `character` 上新增一个字段，必须全局检视该实体的 **CRUD + 派生操作**：① 创建/提取 ② 编辑保存 ③ 角色合并 (`#btn-dna-merge-exec`) ④ 角色全书改名 (`applyBookNameReplace`) ⑤ 重新分章/长章自动切分/在线目录移位 (`remapBookDnaChapters`) ⑥ 删除清理。

### 教案 5：多版本快照（`versions[]`）Schema 退化与 NAI V3/V4 分支错配
- **前任失误**：
  1. 初次生图时，`ill` 对象保存了完整的 `{ flatPrompt, basePrompt, characters }`（NovelAI V4 靠 `basePrompt` + `characters[].prompt/x/y` 实现多角色精准分区不串色）。但前任写单张重绘 `retrySingleIllustration` 时，往 `ill.versions.push(...)` 里只塞了 `{ imageId, flatPrompt }`，漏掉了 `basePrompt` 和 `characters`！紧接着 `applyIllActiveVersion` 发现新版本没有 `characters`，竟直接把 `ill.characters = []` 清空了——**用户只要点一次重绘，多角色分区数据就永久损毁**！
  2. 在 `generateImageNovelAI` 中，只要 `ill.characters.length > 0` 就传 `basePrompt`（不含角色外貌，只含场景），却在判断 `v4_prompt` 时写了 `if (!isNAI3 && chars.length > 0)`——导致用户选 **NovelAI V3** 模型时，既没有 `v4_prompt`，主 `input` 又用了不含角色的 `basePrompt`，画出来的图里**一个角色都没有**！
- **防复发铁律**：
  - 任何向 `ill.versions` 推入快照的入口，必须完整携带 `{ imageId, flatPrompt, basePrompt, characters }`。
  - NovelAI V3 与 V4 参数构建必须用同一个布尔开关 `const useV4Structured = !isNAI3 && chars.length > 0;`，V3 分支一律回退使用完整拼合了角色与场景的 `flatPrompt`。

### 教案 6：异步存储“读-改-写”无锁竞态与并发 LLM 打断跨章账本
- **前任失误**：
  1. `saveChapter`（后台生图每画完一张图都会调一次）内部先 `getBookMeta`、改完插图数再全量 `saveBookMeta`。如果在这几十毫秒内用户翻页调用了 `openChapter` 更新 `currentChapter`，后台 `saveChapter` 手里的旧 `meta` 就会把用户的翻页进度和刚改的 `dnaPrefs` 覆盖回旧值！
  2. `06-preload.js` 把 `MAX_CONCURRENT_LLM` 设为 `3`，同时并发跑后 3 章的分镜规划。而跨章视觉连续性账本 `<ledger>` 要求**第 N 章规划依赖第 N-1 章规划产出的 `<ledger>`**——3 章同时起跑时谁都拿不到前一章的账本，连续性彻底失效。
- **防复发铁律**：
  - 局部修改书籍元数据一律使用 `patchBookMeta(bookId, mutatorFn)`（内部走 `enqueueMetaSave(bookId, ...)` 单书串行队列）。
  - 预加载器必须保持 `MAX_CONCURRENT_LLM = 1`（LLM 分镜规划按章严格串行传递 `<ledger>`，产出的生图任务推入后台图片队列并行绘制，既不断账本又不浪费生图吞吐）。

### 教案 7：安全边界缺失、主线程同步 XHR 冻结与 POST 表单协议误改
- **前任失误**：
  1. 直接在拥有 `window.parent.SillyTavern` 完全访问权的主 iframe 里用 `new Function('return eval(__code)')` 跑第三方网文书源的 `@js:` 脚本，恶意书源一行代码即可窃取酒馆全部 API Key 或读写服务端文件。
  2. 在主线程用同步 `xhr.open(..., false)` 实现 `java.ajax`，遇到慢速书源直接冻死整个浏览器标签页；且对 `POST` 请求强行按 `&` 拆分、`decodeURIComponent`（遇 GBK 编码直接抛 `URIError` 崩溃）并改写为 `Content-Type: application/json`，导致绝大多数传统 PHP/ASP 小说站 POST 搜书全部报空结果。
- **防复发铁律**：
  - 第三方书源 JS 只能在 `<iframe sandbox="allow-scripts">`（无 `allow-same-origin`）沙箱中通过 `evalLegadoJs` 异步消息重放执行；所有代理请求与外链打开必须经 `isSafeExternalHttpUrl` 拦截酒馆自身 origin（防 SSRF）。
  - 非 JSON（不以 `{` 或 `[` 开头且未显式声明 JSON Content-Type）的 POST 请求体必须保持 `application/x-www-form-urlencoded;charset=UTF-8` 原样转发。

### 教案 8：流式 ZIP Data Descriptor 死循环、EPUB 图片伪 MIME 与层叠 `z-index` 倒挂
- **前任失误**：
  1. NovelAI 返回的流式 ZIP 常设置通用位标志 Bit 3（Local File Header 中 `compressedSize === 0`，真实大小在压缩流末尾的 Data Descriptor 中）。前任直接 `compData.subarray(0, 0)` 截出 0 字节喂给 `DecompressionStream`，引发解压报错。
  2. EPUB 导出把所有图片硬编码声明为 `media-type="image/png"`，甚至在失败时把 HTTP 错误文本作为 `application/octet-stream` 塞进 OPF 清单，导致 Apple Books / Calibre 校验报错拒开。
  3. `.toast` 的 `z-index: 100` 远低于模态框 `1000~1210`，用户在任何设置或画廊弹窗里点击按钮，成功/报错提示全部被弹窗挡在背后看不见。
- **防复发铁律**：
  - 解析 ZIP 遇到 `compSize === 0` 必须通过 `_findZipCentralDirCompSize` 从末尾 Central Directory 反查真实压缩长度，并容忍流尾冗余字节。
  - EPUB 嵌入图片必须以魔数嗅探（PNG / JPEG / GIF）为准，WebP 等格式自动经 Canvas 转码为 PNG。
  - 全局层级规范：普通正文 `< 100` < 抽屉/普通弹窗 `1000` < 灯箱 `1100` < 二级编辑弹窗 `1150~1210` < **全局 `.toast` `10000`**（已写入 `build.py` 静态门禁第 5 条）。

---

## 六、后续新功能扩展实战指南（Feature Extension Playbook）

如果用户要求你在本阅读器上继续增加新功能，请遵循以下模块化落位指南：

1. **新增阅读器配置项（如自动翻页速度、段落首行缩进开关、TTS 语速）**：
   - 在 `01-storage.js` 的 `DEFAULT_READER_CONFIG` 中补充默认值（确保老用户读取 `localStorage` 时向后兼容）；
   - 在 `src/template.html` 的对应设置抽屉（`#drawer-typography` 或 `#modal-settings`）中添加控件；
   - 在 `04-reader-gallery.js` 的 `applyTypography()` 或 `openSettingsModal()` 中双向绑定读写。
2. **新增生图后端（如 Flux / 硅基流动 / 本地 DrawThings）**：
   - 在 `src/template.html` 的 `#cfg-img-backend` `<select>` 中增加 `<option>` 及专属配置面板 `#img-panel-<name>`；
   - 在 `03-llm-imggen.js` 中编写 `async function generateImage<Name>(ill, imgCfg, signal)`（务必支持 `AbortSignal` 与 `FETCH_TIMEOUT_MS` 超时），并在 `generateIllustrationImage` 的 `switch (backend)` 中接入；
   - 在 `05-epub-events.js` 的设置保存逻辑中持久化该后端的配置字段。
3. **新增推荐高价值功能方向（供后续迭代参考）**：
   - **书内全文搜索**：遍历 `_loadBookContent(bookId)` 的 `paragraphs`，支持点击搜索结果调用 `openChapter(chIdx, { targetParaIdx })` 精准跳转高亮；
   - **TTS 听书与自动翻页**：基于浏览器 `speechSynthesis` 或酒馆/Edge TTS 接口逐段高亮朗读（利用现有的 `[data-para-idx]` 锚点），读完本章自动触发 `#btn-next-ch` 并联动 `06-preload.js` 提前备好下一章插图；
   - **书签、划线批注与名场面收藏夹**：在 `meta.json` 新增 `bookmarks: [{ id, chIdx, paraIdx, excerpt, note, createdAt }]`，注意在 `remapBookDnaChapters` 中同步迁移 `chIdx`！

---

## 七、AI 提交前必查清单（Pre-Commit Checklist）

每次完成需求准备向用户汇报前，请逐条自检：

- [ ] 我修改的是 `src/` 下的模块化源码，而**不是**手改了外层 `.json` 的 Base64？
- [ ] 如果需要升版本号，我是否已更新 `manifest.json` 中的 `"version"`？
- [ ] 新增或修改的 DOM `#id`、`data-close` 是否与 `src/template.html` 一一对应？
- [ ] 凡涉及 `meta.json` 的并发安全更新，是否使用了 `patchBookMeta` / `enqueueMetaSave`？
- [ ] 凡涉及章节索引或角色衣柜的改动，是否兼容 0-based `_chapters`、`DNA_ALL_OUTFIT_FIELDS`（7 槽位）与 `remapBookDnaChapters`？
- [ ] 凡涉及第三方书源 URL 或 JS，是否保持在 `<iframe sandbox="allow-scripts">` 沙箱内并通过了 `isSafeExternalHttpUrl`？
- [ ] 运行 `python build.py --check` 是否输出 **`✅ 全部 6 项静态语法、DOM 选择器、视图类名与层级校验通过！`**？
- [ ] 运行 `python build.py` 是否已成功生成最新的 `../智绘小说阅读器_衣柜分支_v*.json`？
