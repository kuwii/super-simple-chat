/*
 * app.js — App 模块：内存状态与操作（send / stop / 会话管理 / 模型管理），程序入口与启动。
 *
 * Schema：
 * - 会话与消息持久化到 IndexedDB（SSC.DB）；会话内消息为树：
 *   每会话一个 placeholder 根节点（role:'root'），节点双向指针（parentId + children），
 *   会话记录持有 rootId / leafId（leafId = 当前分支末端）
 * - 特殊消息 role 'summary'：上下文压缩记录。请求输入预估超出上下文窗口一定比例（缺省 80%）时，
 *   先调用 LLM 把旧对话压缩为摘要，插入 summary 节点并以其内容为上下文继续对话；
 *   请求体只含最后一个「完整」压缩记录（包装成 system 消息）及其之后的消息；
 *   不完整的压缩记录（内容为空 / 被中断 / 出错，可能只留半截摘要）不作为截断点，
 *   自动回退到上一条完整摘要（或完整历史）继续生成，避免静默丢失早期上下文
 * - 模型配置持久化到 IndexedDB（models 表）；活动模型指针存 localStorage
 * - 流式生成：内存累积 + 节流 checkpoint（message-cache 存储）；
 *   定稿（完成/停止/出错）单事务写入 messages 并删除 checkpoint
 * - 启动时对账 message-cache 残留 → 物化为 interrupted 的助手消息（保留进度，不续流）
 * - 主题偏好、界面语言偏好与活动会话指针存 localStorage
 */
(function () {
  'use strict';

  window.SSC = window.SSC || {};

  var App = {};

  var ACTIVE_KEY = 'ssc.activeSession.v1';   /* 活动会话指针（UI 偏好；启动校验失效则回退） */
  var ACTIVE_MODEL_KEY = 'ssc.activeModel.v1'; /* 活动模型指针（UI 偏好；启动校验失效则回退到第一个模型） */
  var CHECK_INTERVAL_MS = 1500;   /* checkpoint 最小间隔 */
  var CHECK_MIN_GROWTH = 40;      /* checkpoint 最小新增字符数（正文+思考） */
  var MAX_CONTEXT_WINDOW = 999999999; /* 上下文窗口大小上限（9 位数字，与表单 maxLength 一致） */
  var COMPRESSION_THRESHOLD = 0.8; /* 上下文压缩触发阈值：待发送请求的预估输入超过上下文窗口的 80% 时先压缩 */
  var MIN_MEASURE_MS = 200; /* 解码速度最短可测时长（ms）：解码窗口短于此值（如极短回复）时速度不可靠，不显示 */
  var EST_IMAGE_TOKENS = 1000; /* 单张图片的粗略 token 开销（视觉 token 随编码器差异很大，仅用于上下文预估，非精确值） */
  var MIN_PASSWORD_LEN = 4; /* 会话加密密码最短长度（与 UI 字段 minLength 一致，此处为防御性复检） */

  /* 上下文压缩相关的提示词（摘要包装语与压缩指令）为发给 LLM 的自然语言文本，
     与其它界面文案一样按当前语言取自 SSC.I18n（键：summaryPrefix / summarySuffix / compressionPrompt），
     设计说明见 i18n.js 中对应键上方注释。 */

  /* 内存状态（streaming/abort 等为运行时字段，不落盘） */
  var state = {
    models: [],
    activeModelId: null,
    sessions: [],           // 元数据 [{id, title, createdAt, updatedAt, rootId, leafId}]
    activeSessionId: null,
    activeCache: null,      // Map<nodeId, node>：活跃会话全部节点（含 placeholder 根）
    streaming: false,
    stopRequested: false,
    abort: null,
    editingNode: null,    // 正在编辑的 user 节点 id（纯内存，不持久化）
    dbBroken: false         // IndexedDB 不可用：纯内存模式（不持久化）
  };

  /* 进行中的流：{ node, handle, buf:{content,thinking}, rec, lastCk, usage, onSettled,
     t0, firstTok, lastTok }（t0/firstTok/lastTok 为 performance.now() 计时：请求起点 / 首个增量 / 末个增量到达） */
  var stream = null;

  /* ---------- 入口 ---------- */

  /**
   * 程序启动入口：构建 UI、绑定全部事件处理器、初始化主题，
   * 注册 pagehide/visibilitychange 落盘与编辑态离开确认，最后执行启动流程 bootstrap。
   * @returns {void}
   */
  App.init = function () {
    SSC.UI.init(document.getElementById('app'));
    SSC.UI.setHandlers({
      onSave: App.saveConfig,
      onSend: App.send,
      onStop: App.stop,
      onStartEdit: App.startEdit,
      onCancelEdit: App.cancelEdit,
      onSwitchVersion: App.switchVersion,
      onNewSession: App.newSession,
      onSwitchSession: App.switchSession,
      onDeleteSession: App.deleteSession,
      onSessionLock: App.sessionLock,
      onSessionManage: App.sessionManage,
      onSessionReLock: App.relockSession,
      onExportSession: App.exportSession,
      onImportFile: App.importFile,
      onImportPasswordSubmit: App.importPasswordSubmit,
      onImportCancel: App.importCancel,
      onUnlockSubmit: App.unlockSubmit,
      onLockSubmit: App.lockModalSubmit,
      onRemoveLock: App.removeLock,
      onCloseLockModal: App.closeLockModal,
      onSelectModel: App.switchModel,
      onManageModels: App.openModelManager,
      onToggleTheme: App.toggleTheme,
      onToggleLanguage: App.toggleLanguage,
      onShowAddForm: App.showAddModelForm,
      onShowEditForm: App.showEditModelForm,
      onAddModel: App.addModel,
      onEditModel: App.editModel,
      onDeleteModel: App.deleteModel,
      onCloseModelManager: App.closeModelManager,
      onBackToModelList: App.backToModelList
    });

    App.initTheme();

    /* 页面隐藏/关闭时尽力把流式进度 checkpoint 落盘 */
    /* 页面隐藏/关闭时尽力把流式进度 checkpoint 落盘 */
    window.addEventListener('pagehide', function () {
      /* 页面隐藏/关闭：有进行中流则强制落盘 checkpoint */
      if (stream) doCheckpoint(true);
    });
    if (document.addEventListener) {
      document.addEventListener('visibilitychange', function () {
        /* 标签页切到后台：有进行中流则强制落盘 checkpoint */
        if (document.visibilityState === 'hidden' && stream) doCheckpoint(true);
      });
    }

    /* 关闭/刷新标签页：编辑态不落盘、输入框待发送图片为纯内存（刷新即丢失），均触发浏览器离开确认提示 */
    /* 关闭/刷新标签页：编辑态不落盘、输入框待发送图片为纯内存（刷新即丢失），均触发浏览器离开确认提示 */
    window.addEventListener('beforeunload', function (e) {
      /* 编辑中（修改未发送）或输入框有待发送图片时阻止静默离开，触发浏览器确认 */
      if (state.editingNode || SSC.UI.getPendingImages().length) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    bootstrap();
  };

  /* ---------- 启动 ---------- */

  /**
   * 启动流程：打开数据库 → 载入会话/模型 → 恢复活动会话指针 → 对账残留 checkpoint → 渲染主界面。
   * IndexedDB 不可用或读盘失败时降级：dbBroken=true，按纯内存（全新）模式继续。
   * @returns {Promise<void>}
   */
  async function bootstrap() {
    try {
      await SSC.DB.init();
    } catch (e) {
      state.dbBroken = true;
      console.warn('[ssc] IndexedDB 不可用，进入纯内存模式（数据不会持久化）：', e);
      SSC.UI.showWarning('warnNoDb');
      return;
    }
    try {
      state.sessions = await SSC.DB.listSessions();
      state.models = await SSC.DB.listModels();
      loadActiveModelId();

      /* activeSessionId：读 localStorage；命中现有会话才采用，否则取列表第一个（updatedAt 最新） */
      var savedActive = null;
      try { savedActive = window.localStorage.getItem(ACTIVE_KEY); } catch (e) { savedActive = null; }
      state.activeSessionId = null;
      for (var i = 0; i < state.sessions.length; i++) {
        if (state.sessions[i].id === savedActive) {
          state.activeSessionId = state.sessions[i].id;
          break;
        }
      }
      if (!state.activeSessionId && state.sessions.length) {
        state.activeSessionId = state.sessions[0].id;
      }
      saveActiveSession(); /* 规整陈旧指针 */

      await reconcilePending();

      if (state.models.length) {
        SSC.UI.showMain();
        SSC.UI.setModelOptions(state.models, state.activeModelId);
        SSC.UI.setSessions(state.sessions, state.activeSessionId);
        syncUnlockUI(); /* 启动时均无已解锁会话（内存密钥不持久化） */
        await loadActiveSession();
      }
      /* 无已存模型：保留设置引导页（会话已在 IDB 中持久化） */
    } catch (e) {
      console.warn('[ssc] 读取持久化数据失败，按全新状态启动：', e);
      state.dbBroken = true;
      state.sessions = [];
      state.activeSessionId = null;
      state.activeCache = null;
      state.editingNode = null;
      SSC.UI.showWarning('warnLoadFailed');
      if (state.models.length) {
        SSC.UI.showMain();
        SSC.UI.setModelOptions(state.models, state.activeModelId);
        SSC.UI.setSessions(state.sessions, state.activeSessionId);
      }
    }
    syncModelImageSupportUI(); /* 输入区图片提示依赖活动模型能力状态 */
  }

  /**
   * 对账 message-cache 残留（崩溃时未定稿的流）→ 物化为 interrupted 助手消息；
   * 所属会话已不存在的残留直接丢弃。
   * @returns {Promise<void>}
   */
  async function reconcilePending() {
    var pending = await SSC.DB.getAllPending();
    if (!pending.length) return;
    var known = {};
    state.sessions.forEach(function (s) { known[s.id] = true; });
    for (var i = 0; i < pending.length; i++) {
      var rec = pending[i];
      if (known[rec.sessionId]) await SSC.DB.materializeCheckpoint(rec);
      else await SSC.DB.dropCheckpoint(rec.sessionId, rec.messageId);
    }
  }

  /**
   * 载入活跃会话的全部节点到内存（state.activeCache，一次范围读），
   * 校验 leafId 合法性（缺失时回退到父节点或根并落盘）并渲染当前分支。
   * 会话加密而当前页面未解锁时不加载任何消息内容，改显示锁屏面板。
   * @returns {Promise<void>}
   */
  async function loadActiveSession() {
    var s = activeSession();
    state.activeCache = new Map();
    SSC.UI.clearMessages();
    if (!s) {
      SSC.UI.clearLock(); /* 无会话：恢复消息区 / 输入区 */
      refreshContextInfo();
      return;
    }
    /* 加密而未解锁：显示锁屏（不读盘，消息内容仅能经密码解封） */
    if (s.encrypted && !SSC.DB.isUnlocked(s.id)) {
      SSC.UI.setLock(sessionDisplayName(s));
      refreshContextInfo();
      return;
    }
    SSC.UI.clearLock();
    if (!state.dbBroken) {
      state.activeCache = await SSC.DB.loadSessionMessages(s.id);
    }
    /* 防御：leafId 指向缺失节点（事务保证下正常不会出现）→ 回退到其父或根 */
    if (s.leafId && !state.activeCache.has(s.leafId)) {
      var parent = null;
      state.activeCache.forEach(function (n) {
        if (!parent && n.children.indexOf(s.leafId) !== -1) parent = n;
      });
      s.leafId = parent ? parent.id : s.rootId;
      persistOp(SSC.DB.setLeaf(s));
    }
    renderBranch(s);
  }

  /* ---------- 设置 / 模型配置（models 表持久化；活动模型指针在 localStorage） ---------- */

  /**
   * 读取活动模型指针（localStorage）；指针失效/陈旧时回退到第一个模型，写入 state.activeModelId。
   * @returns {void}
   */
  function loadActiveModelId() {
    var saved = null;
    try { saved = window.localStorage.getItem(ACTIVE_MODEL_KEY); } catch (e) { saved = null; }
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].id === saved) { state.activeModelId = saved; return; }
    }
    state.activeModelId = state.models.length ? state.models[0].id : null;
  }

  /**
   * 持久化活动模型指针到 localStorage；无活动模型时移除指针（陈旧指针由启动回退自愈）。
   * @returns {void}
   */
  function saveActiveModelId() {
    try {
      if (state.activeModelId) window.localStorage.setItem(ACTIVE_MODEL_KEY, state.activeModelId);
      else window.localStorage.removeItem(ACTIVE_MODEL_KEY);
    } catch (e) {
      console.warn('[ssc] 保存活动模型指针失败：', e);
    }
  }

  /**
   * 持久化活动会话指针到 localStorage；无活动会话时移除指针（陈旧指针由启动回退自愈）。
   * @returns {void}
   */
  function saveActiveSession() {
    try {
      if (state.activeSessionId) window.localStorage.setItem(ACTIVE_KEY, state.activeSessionId);
      else window.localStorage.removeItem(ACTIVE_KEY);
    } catch (e) {
      console.warn('[ssc] 保存活动会话指针失败：', e);
    }
  }

  /**
   * 设置页「保存并开始」：校验 endpoint/model 后保存模型配置
   *（同一 endpoint+model 更新并复用原记录，否则新增），置为活动模型并切换到主界面。
   * endpoint 或 model 为空时静默返回。
   * @param {object} cfg 表单原始值 { endpoint: string, model: string, apiKey: string, label: string, contextWindow: string, supportsImages: string（'true' 或 ''）, thinkingIntensity: string }
   * @returns {void}
   */
  App.saveConfig = function (cfg) {
    var endpoint = trim(cfg.endpoint);
    var model = trim(cfg.model);
    if (!endpoint || !model) return;
    var apiKey = trim(cfg.apiKey);
    var label = trim(cfg.label);
    var contextWindow = parseContextWindow(cfg.contextWindow);
    var supportsImages = parseSupportsImages(cfg.supportsImages);
    var thinkingIntensity = parseThinkingIntensity(cfg.thinkingIntensity);

    /* 同一 endpoint + model 的配置：更新并复用；否则新增 */
    var existing = null;
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].endpoint === endpoint && state.models[i].model === model) {
        existing = state.models[i];
        break;
      }
    }
    var target;
    if (existing) {
      existing.label = label || existing.label;
      if (apiKey) existing.apiKey = apiKey;
      existing.contextWindow = contextWindow; /* 表单恒有值（留空时为缺省值），直接更新 */
      existing.supportsImages = supportsImages; /* 勾选态为权威，直接更新 */
      existing.thinkingIntensity = thinkingIntensity; /* 留空 = 不设置思考强度 */
      target = existing;
    } else {
      target = {
        id: SSC.DB.newId('m'),
        label: label || model,
        endpoint: endpoint,
        model: model,
        apiKey: apiKey,
        contextWindow: contextWindow,
        supportsImages: supportsImages,
        thinkingIntensity: thinkingIntensity,
        createdAt: Date.now()
      };
      state.models.push(target);
    }
    persistOp(SSC.DB.putModel(target));
    state.activeModelId = target.id;
    saveActiveModelId();
    SSC.UI.showMain();
    SSC.UI.setModelOptions(state.models, state.activeModelId);
    SSC.UI.setSessions(state.sessions, state.activeSessionId);
    syncModelImageSupportUI();
    renderBranch(activeSession());
  };

  /* ---------- 发送 / 停止 ---------- */

  /**
   * 发送当前输入：在分支末端创建 user 节点 + 占位 assistant 节点，单事务提交（含 checkpoint）后启动流式生成。
   * 编辑态下发送 = 对目标消息「编辑分叉」（文本或图片未改则视为取消编辑）。
   * 生成中 / 无可用模型 / 输入为空且无待发送图片时静默返回；
   * 当前模型未启用图片输入而请求（含历史消息）含图片时弹警告并拒绝发送（待发送图片保留在附件条）。
   * @returns {void}
   */
  App.send = function () {
    if (state.streaming) return;
    var model = activeModel();
    if (!model) return;

    var text = SSC.UI.getInputText();
    var imgs = SSC.UI.getPendingImages();
    if (!text && !imgs.length) return;

    /* 图片能力拦截：待发送图片或历史消息含图片（请求体携带完整历史，历史有图即多模态请求），
       而当前模型未启用图片输入 → 警告并拒绝发送（图片保留在附件条） */
    if (!model.supportsImages && requestContainsImages(imgs, activeSession() ? activeSession().leafId : null)) {
      SSC.UI.showWarning('warnNoImageSupport');
      return;
    }
    imgs = SSC.UI.takePendingImages(); /* 取走待发送图片（粘贴顺序），附件条随之清空 */

    /* 编辑态：发送 = 对目标消息分叉出新版本（父节点下新增子节点），随后正常生成回复 */
    if (state.editingNode) {
      var T = state.activeCache.get(state.editingNode);
      var isEdit = T && T.role === 'user' ? T : null;
      state.editingNode = null;
      SSC.UI.setEditing(null);
      if (isEdit && (text !== isEdit.content || imagesDiffer(isEdit.images, imgs))) {
        SSC.UI.clearInput();
        App.fork(isEdit.id, text, imgs);
        return;
      }
      if (isEdit) return; /* 文本与图片均未修改：视为取消编辑，不产生新版本 */
    }

    var session = activeSession() || createSessionRecord();

    /* 父节点 = 当前分支末端（空会话时为 placeholder 根，恒存在） */
    var parent = state.activeCache.get(session.leafId);
    if (!parent) {
      console.error('[ssc] leafId 指向缺失节点，无法发送：', session.leafId);
      return;
    }

    var now = Date.now();
    var aId = SSC.DB.newId('n');
    var uNode = {
      id: SSC.DB.newId('n'), sessionId: session.id,
      parentId: parent.id, children: [aId],
      role: 'user', content: text, images: imgs, thinking: '',
      error: null, interrupted: 0, createdAt: now, modelId: null,
      inputTokens: null, outputTokens: null, cachedTokens: null,
      ttftMs: null, decodeTps: null
    };
    var aNode = {
      id: aId, sessionId: session.id,
      parentId: uNode.id, children: [],
      role: 'assistant', content: '', thinking: '',
      error: null, interrupted: 0, createdAt: now, modelId: model.id,
      inputTokens: null, outputTokens: null, cachedTokens: null,
      ttftMs: null, decodeTps: null
    };

    parent.children.push(uNode.id);
    state.activeCache.set(uNode.id, uNode);
    state.activeCache.set(aNode.id, aNode);

    /* 阈值检查：含本条消息的预估请求输入超过上下文窗口的 COMPRESSION_THRESHOLD 时，
       先在本条消息前插入压缩记录，把旧上下文压缩后再基于压缩结果生成回复 */
    var summary = null;
    var est = estimateRequest(uNode.id, null);
    if (est.est > model.contextWindow * COMPRESSION_THRESHOLD) {
      summary = insertSummaryNode(parent);
    }

    session.leafId = aNode.id;
    session.updatedAt = now;
    /* 自动标题：取首条用户消息开头（纯图片消息用缺省图片标题占位） */
    if (!session.title) {
      var t0 = text || (imgs.length ? SSC.I18n.t('imageOnlyTitle') : '');
      session.title = t0.length > 20 ? t0.slice(0, 20) + '…' : t0;
    }

    var rec = summary ? makeCheckpointRec(summary, model.id) : makeCheckpointRec(aNode, model.id);
    if (summary) {
      persistOp(SSC.DB.commitFork([summary, uNode, aNode], parent, session, rec));
    } else {
      persistOp(SSC.DB.commitSend(uNode, parent, session, rec));
    }

    SSC.UI.setSessions(state.sessions, state.activeSessionId); /* 刷新侧边栏（标题/updatedAt） */
    var sumHandle = null;
    if (summary) {
      sumHandle = SSC.UI.addSummary(null, { id: summary.id, count: countCompressedMessages(summary.id) });
    }
    SSC.UI.addMessage('user', text, { id: uNode.id, images: imgs.length ? imgs : null });
    SSC.UI.clearInput();
    var handle = SSC.UI.addMessage('assistant', null);
    setStreaming(true);

    if (summary) {
      /* 压缩阶段：流式填充压缩记录；定稿后按（可能为空的）压缩结果继续回复流 */
      beginStream(summary, compressionMessages(summary.parentId), sumHandle, rec, {
        onSettled: function (stopped, errText) {
          if (stopped) {
            SSC.UI.showWarning('warnCompressionInterrupted');
            /* 占位 assistant 定稿为中断并落盘（重载后展示与现场一致）。
               错误文案按当时语言解析后随节点持久化（属历史记录，语言切换后保持原样） */
            var errStop = SSC.I18n.t('errCompressionInterrupted');
            aNode.interrupted = 1;
            aNode.error = errStop;
            persistOp(SSC.DB.commitFinalize(aNode, session));
            handle.finalize('', errStop, false, true);
            return;
          }
          if (errText) SSC.UI.showWarning('warnCompressionFailed');
          beginStream(aNode, buildRequestBody(uNode.id), handle, makeCheckpointRec(aNode, model.id));
        }
      });
    } else {
      beginStream(aNode, buildRequestBody(uNode.id), handle, rec);
    }
    refreshContextInfo(); /* 进行中请求通常尚未回报用量 → 一般按估算显示 */
  };

  /**
   * 停止生成：中止当前流（已接收内容保留，finalizeStream 按 stopped 收尾）。
   * @returns {void}
   */
  App.stop = function () {
    if (!state.streaming || !state.abort) return;
    state.stopRequested = true;
    state.abort.abort();
  };

  /* ---------- 会话管理 ---------- */

  /**
   * 新建会话并切换：创建会话记录（含 placeholder 根），清空消息区与输入框。
   * 生成中不执行；编辑态未发送修改时先弹确认。
   * @returns {void}
   */
  App.newSession = function () {
    if (state.streaming || importBusy) return;
    if (!confirmDiscardEditing()) return;
    createSessionRecord();
    SSC.UI.setSessions(state.sessions, state.activeSessionId);
    SSC.UI.clearMessages();
    SSC.UI.clearLock(); /* 新会话未加密：隐藏可能残留的锁屏面板 */
    SSC.UI.clearInput();
    refreshContextInfo(); /* 空会话无助手回复 → 隐藏上下文使用指示 */
    SSC.UI.focusInput();
  };

  /**
   * 切换到指定会话：更新活动指针（含 localStorage）并重新渲染。
   * 目标会话加密而未解锁时，loadActiveSession 显示锁屏（需输密码后才能真正载入）。
   * 生成中、目标即当前会话、或编辑态确认放弃时不执行。
   * @param {string} id 目标会话 id
   * @returns {void}
   */
  App.switchSession = function (id) {
    if (state.streaming || importBusy || id === state.activeSessionId) return;
    if (!confirmDiscardEditing()) return;
    state.activeSessionId = id;
    saveActiveSession();
    SSC.UI.setSessions(state.sessions, state.activeSessionId);
    loadActiveSession();
  };

  /**
   * 删除指定会话（含其全部消息与 checkpoint，单事务落盘）。
   * 删除后若会话列表为空则自动新建并置为活动；若删的是活动会话则切到最近更新者。
   * 生成中不执行；删除前弹确认（活动会话且有编辑态时额外提示修改丢失）。
   * @param {string} id 目标会话 id
   * @returns {void}
   */
  App.deleteSession = function (id) {
    if (state.streaming || importBusy) return;
    var idx = -1;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === id) { idx = i; break; }
    }
    if (idx === -1) return;
    var title = sessionDisplayName(state.sessions[idx]);
    var msg = SSC.I18n.t('confirmDeleteSession', [title]);
    if (state.activeSessionId === id && state.editingNode) {
      msg = SSC.I18n.t('confirmEditingPrefix') + msg;
    }
    if (!window.confirm(msg)) return;

    var wasActive = state.activeSessionId === id;
    if (wasActive && state.editingNode) {
      state.editingNode = null;
      SSC.UI.setEditing(null);
      SSC.UI.clearInput();
    }
    state.sessions.splice(idx, 1);
    var recreated = false;
    if (state.sessions.length === 0) {
      createSessionRecord(); /* 沿用现状：删空后自动新建并置为活动（指针在内部写 localStorage） */
      recreated = true;
    } else if (wasActive) {
      var best = 0;
      for (var j = 1; j < state.sessions.length; j++) {
        if (state.sessions[j].updatedAt > state.sessions[best].updatedAt) best = j;
      }
      state.activeSessionId = state.sessions[best].id;
      saveActiveSession();
    }
    persistOp(SSC.DB.deleteSession(id));
    SSC.UI.setSessions(state.sessions, state.activeSessionId);
    syncUnlockUI(); /* 被删会话若已解锁，其内存密钥已在 Store.deleteSession 中释放 */
    if (recreated) {
      SSC.UI.clearMessages();
      SSC.UI.clearLock(); /* 新建会话未加密：隐藏可能残留的锁屏面板 */
      SSC.UI.clearInput();
      refreshContextInfo(); /* 空会话 → 隐藏上下文使用指示 */
      SSC.UI.focusInput();
    } else if (wasActive) {
      loadActiveSession(); /* 内部重渲染时刷新上下文使用指示 */
    }
  };

  /**
   * 创建会话 + placeholder 根（内存 + 落盘），置为活动会话；不操作 UI。
   * @returns {object} 新建的会话记录（已写入 state.sessions / state.activeSessionId / state.activeCache）
   */
  function createSessionRecord() {
    var now = Date.now();
    var s = { id: SSC.DB.newId('s'), title: '', createdAt: now, updatedAt: now, rootId: null, leafId: null };
    var root = {
      id: SSC.DB.newId('r'), sessionId: s.id,
      parentId: null, children: [], role: 'root',
      content: '', thinking: '', error: null, interrupted: 0,
      createdAt: now, modelId: null,
      inputTokens: null, outputTokens: null, cachedTokens: null,
      ttftMs: null, decodeTps: null
    };
    s.rootId = root.id;
    s.leafId = root.id;
    var cache = new Map();
    cache.set(root.id, root);
    state.sessions.push(s);
    state.activeSessionId = s.id;
    state.activeCache = cache;
    persistOp(SSC.DB.createSession(s, root));
    saveActiveSession();
    return s;
  }

  /* ---------- 会话加密（逐条加密；密钥内存驻留，见 store.js 头部说明） ---------- */

  /**
   * 会话显示名：加密且已解锁 → 解密后的标题（无标题时回落暗号）；加密而锁定 → 暗号
   * （未设暗号时缺省「已加密会话」文案，锁定态不泄露标题）；未加密 → 标题（缺省「新会话」文案）。
   * 侧边栏与删除确认共用。
   * @param {object|null} s 会话记录
   * @returns {string} 显示名（永不为空）
   */
  function sessionDisplayName(s) {
    if (!s) return '';
    if (s.encrypted) {
      if (SSC.DB.isUnlocked(s.id) && s.title) return s.title;
      return s.encCode || SSC.I18n.t('encryptedSession');
    }
    return s.title || SSC.I18n.t('untitledSession');
  }

  /**
   * 把当前已解锁会话 id 集合同步给 UI（侧边栏锁图标三态依赖）；
   * 加密 / 解锁 / 换钥 / 移除密码 / 重新锁定 / 删会话 / 启动后调用。
   * @returns {void}
   */
  function syncUnlockUI() {
    var ids = [];
    state.sessions.forEach(function (s) {
      if (SSC.DB.isUnlocked(s.id)) ids.push(s.id);
    });
    SSC.UI.setUnlockedSessions(ids);
  }

  /**
   * 用 Store 返回的更新后会话记录替换 state.sessions 中的同 id 记录（加密 / 换钥 / 移除密码后）。
   * @param {object} updated 更新后的会话记录（含加密字段）
   * @returns {void} id 不存在时忽略
   */
  function replaceSessionRecord(updated) {
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === updated.id) {
        state.sessions[i] = updated;
        return;
      }
    }
  }

  /**
   * 重新锁定（恢复加密状态）指定会话：释放内存密钥即完成（解锁期间的写入均已封套落盘，
   * 盘上数据不变），会话回到解密前的「加密而未解锁」态；若是活动会话则主区显示锁屏、
   * 清空内存明文缓存（activeCache），内存会话记录的解密标题同步置空（与启动后记录规则一致）。
   * 侧边栏锁图标与菜单「恢复加密」共用。
   * 生成中不执行（避免释放密钥后流式 checkpoint 以明文落盘）；活动会话处于编辑态时先确认丢弃修改。
   * @param {string} id 目标会话 id
   * @returns {void} 会话不存在 / 非已解锁的加密会话 / 生成中 / 导入中时不执行
   */
  function relock(id) {
    if (state.dbBroken || importBusy) return;
    var s = null;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === id) { s = state.sessions[i]; break; }
    }
    if (!s || !s.encrypted || !SSC.DB.isUnlocked(id)) return;
    if (state.streaming) return;
    if (id === state.activeSessionId && !confirmDiscardEditing()) return;
    SSC.DB.lockSession(id); /* 仅释放内存密钥，盘上数据不变 */
    s.title = ''; /* 内存记录不留解密标题：与启动后加密锁定会话的 title 置空规则一致 */
    syncUnlockUI(); /* 先刷新已解锁集合，setSessions 渲染时锁图标即为新状态 */
    SSC.UI.setSessions(state.sessions, state.activeSessionId);
    if (id === state.activeSessionId) loadActiveSession(); /* 显示锁屏；activeCache 重置为空（内存明文释放） */
  }

  /**
   * 侧边栏锁图标入口，按会话加密状态分支：
   * - 未加密：必要时先切换活动会话（编辑态先确认），再弹「设密码」弹窗；
   * - 加密而未解锁：切换活动会话（主区出现锁屏，在锁屏输密码）；已是活动会话则锁屏已在显示；
   * - 加密且已解锁：重新锁定（释放内存密钥，恢复解密前的加密状态）。
   * 生成中不执行（加密 / 换钥 / 重新锁定与流式写入互斥）。
   * @param {string} id 目标会话 id
   * @returns {void}
   */
  App.sessionLock = function (id) {
    if (state.dbBroken || importBusy) return;
    var s = null;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === id) { s = state.sessions[i]; break; }
    }
    if (!s) return;

    if (s.encrypted && !SSC.DB.isUnlocked(id)) {
      if (id !== state.activeSessionId) App.switchSession(id); /* 切过去后 loadActiveSession 显示锁屏 */
      return;
    }
    if (state.streaming) return;

    if (s.encrypted) {
      relock(id); /* 已解锁：点击即重新锁定（恢复加密状态） */
      return;
    }
    if (!SSC.Crypto.supported()) {
      SSC.UI.showWarning('warnNoCrypto');
      return;
    }
    if (id !== state.activeSessionId) {
      /* 先切到目标会话再加密（编辑态未发送修改先确认丢弃） */
      if (!confirmDiscardEditing()) return;
      state.activeSessionId = id;
      saveActiveSession();
      SSC.UI.setSessions(state.sessions, state.activeSessionId);
      loadActiveSession();
    }
    SSC.UI.openLockModal('encrypt', s.encCode || '');
  };

  /**
   * 菜单「恢复加密」项入口：重新锁定（恢复加密状态）指定已解锁会话，
   * 行为与点击侧边栏锁图标一致。
   * @param {string} id 目标会话 id
   * @returns {void}
   */
  App.relockSession = function (id) {
    relock(id);
  };

  /**
   * 打开指定会话的「管理加密」弹窗（更换密码 / 暗号 / 移除密码）：菜单项入口，仅对已解锁的加密会话生效。
   * @param {string} id 目标会话 id
   * @returns {void} 会话不存在 / 非已解锁的加密会话 / 生成中 / 导入中时不执行
   */
  App.sessionManage = function (id) {
    if (state.dbBroken || importBusy) return;
    var s = null;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === id) { s = state.sessions[i]; break; }
    }
    if (!s || !s.encrypted || !SSC.DB.isUnlocked(id) || state.streaming) return;
    SSC.UI.openLockModal('manage', s.encCode);
  };

  /**
   * 锁屏面板提交密码解锁：密码正确则加载该会话（含对账其残留 checkpoint）并隐藏锁屏；
   * 错误时面板内联提示，不改变任何数据。密码保留原样（不 trim）。
   * @param {string} password 用户输入的密码（非空）
   * @returns {void} 活动会话不存在 / 未加密时静默返回
   */
  App.unlockSubmit = function (password) {
    var s = activeSession();
    if (!s || !s.encrypted || !password || state.dbBroken) return;
    SSC.DB.unlockSession(s.id, password)
      .then(function (ok) {
        if (ok) {
          SSC.UI.setLockError(null);
          /* 解锁成功后刷新会话记录（title 已开封；旧版本明文标题也已自动迁移），再渲染与载入 */
          return SSC.DB.getSession(s.id).then(function (fresh) {
            if (fresh) replaceSessionRecord(fresh);
            syncUnlockUI(); /* 先刷新已解锁集合，setSessions 渲染时锁图标即为新状态 */
            SSC.UI.setSessions(state.sessions, state.activeSessionId);
            /* 解锁后先对账（该会话残留的流式 checkpoint 现在可解封物化），再载入会话 */
            return reconcilePending().then(function () { return loadActiveSession(); });
          });
        }
        SSC.UI.setLockError('lockWrongPassword');
      })
      .catch(function (e) {
        console.warn('[ssc] 解锁失败：', e);
        SSC.UI.showWarning('warnLockFailed');
      });
  };

  /**
   * 加密弹窗提交：mode 'encrypt' 为未加密会话设密码（派生密钥 + 逐条加密，会话随即解锁）；
   * mode 'manage' 为已解锁会话换密码（重新加密）并更新暗号。
   * 密码太短 / 两次不一致 → 弹窗内联报错停留；成功后刷新侧边栏状态并关闭弹窗。
   * @param {string} mode 'encrypt' | 'manage'（UI 当前弹窗模式）
   * @param {object} data { password: string, confirm: string, code: string }（均已 trim，密码除外见下）
   * @returns {void} 无活动会话 / dbBroken 时静默返回
   */
  App.lockModalSubmit = function (mode, data) {
    var s = activeSession();
    if (!s || state.dbBroken) return;
    var pw = String(data.password == null ? '' : data.password);
    if (pw.length < MIN_PASSWORD_LEN) {
      SSC.UI.setLockModalError('pwTooShort');
      return;
    }
    if (pw !== data.confirm) {
      SSC.UI.setLockModalError('pwMismatch');
      return;
    }
    if (mode === 'manage' && !s.encrypted) return; /* 防御：管理模式只针对已加密会话 */
    var op = mode === 'encrypt' ? SSC.DB.encryptSession(s.id, pw, data.code)
      : SSC.DB.rekeySession(s.id, pw, data.code);
    op.then(function (updated) {
      replaceSessionRecord(updated);
      SSC.UI.closeLockModal();
      syncUnlockUI(); /* 先刷新已解锁集合，setSessions 渲染时锁图标即为新状态 */
      SSC.UI.setSessions(state.sessions, state.activeSessionId);
      /* 内存 activeCache 不变（仍为明文节点）：后续所有写入路径自动封套落盘，解锁态立即生效 */
    }).catch(function (e) {
      console.warn('[ssc] 加密操作失败：', e);
      SSC.UI.setLockModalError('warnLockFailed');
    });
  };

  /**
   * 移除活动会话的密码（弹确认后解密回明文）：成功则刷新侧边栏并关闭弹窗；失败弹警告。
   * 仅对已解锁的加密会话生效（未解锁无内存密钥，不能解密）。
   * @returns {void} 无活动加密会话 / 用户取消确认时不执行
   */
  App.removeLock = function () {
    var s = activeSession();
    if (!s || !s.encrypted || !SSC.DB.isUnlocked(s.id)) return;
    if (!window.confirm(SSC.I18n.t('confirmRemoveLock'))) return;
    SSC.DB.decryptSession(s.id)
      .then(function (updated) {
        replaceSessionRecord(updated);
        SSC.UI.closeLockModal();
        syncUnlockUI(); /* 先刷新已解锁集合，setSessions 渲染时锁图标即为新状态 */
        SSC.UI.setSessions(state.sessions, state.activeSessionId);
      })
      .catch(function (e) {
        console.warn('[ssc] 移除密码失败：', e);
        SSC.UI.showWarning('warnLockFailed');
      });
  };

  /**
   * 关闭会话加密弹窗（取消 / × / 点遮罩；数据未改动）。
   * @returns {void}
   */
  App.closeLockModal = function () {
    SSC.UI.closeLockModal();
  };

  /* ---------- 会话导入 / 导出（SSC.Transfer 负责文件打包与 ID 解耦；本层负责编排与落盘） ---------- */

  var importBusy = false;  /* 导入进行中（阻止重入与并发的会话结构操作） */
  var importCtx = null;    /* 导入上下文：{ queue: Array<object>, idx: number, imported: Array<string>, waiter: {resolve, reject}|null } */

  /**
   * 导出指定会话：原始读取（锁定态直接读密文，不解密）→ 打包 → 触发下载。
   * 失败（会话不存在 / 形态不一致等）弹警告；导出全程不改任何数据。
   * @param {string} id 目标会话 id
   * @param {string} name 文件名用的显示名（标题 / 暗号，UI 层已回退缺省文案）
   * @returns {void}
   */
  App.exportSession = function (id, name) {
    if (state.dbBroken) { SSC.UI.showWarning('warnNoDb'); return; }
    SSC.DB.exportSessionRaw(id).then(function (raw) {
      if (!raw) { SSC.UI.showWarning('exportFailed'); return; }
      var file = SSC.Transfer.buildExport(raw);
      var blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
      SSC.Transfer.download(blob, SSC.Transfer.makeFileName(name));
    }).catch(function (e) {
      console.warn('[ssc] 导出失败：', e);
      SSC.UI.showWarning('exportFailed');
    });
  };

  /**
   * 导入选中的导出文件：解析/校验 → 按文件顺序逐会话写入；明文会话直接落盘；
   * 加密会话逐个弹密码弹窗，解密校验通过后按新本地 ID 落盘（明文）
   * 再经既有 encryptSession 路径以新盐重新加密（导入后即解锁态）。
   * 密码错误停留弹窗可重试；取消 / 写失败 / 解析失败均停止导入（已成功导入的会话保留）。
   * 成功后活动指针切到第一个导入的会话并重渲染。
   * @param {File} file 用户选择的导出文件
   * @returns {void}
   */
  App.importFile = function (file) {
    if (!file || importBusy || state.streaming || state.dbBroken) return;
    SSC.Transfer.readText(file)
      .then(function (text) { return SSC.Transfer.parseFile(text); })
      .then(function (data) {
        importBusy = true;
        importCtx = { queue: data.sessions, idx: 0, imported: [], waiter: null };
        importNext();
      })
      .catch(function (e) {
        var key = e && e.code === 'unsupportedVersion' ? 'importUnsupportedVersion' : 'importBadFile';
        SSC.UI.showWarning(key);
      });
  };

  /**
   * 逐个导入：取当前 bundle，明文直接写，加密先等密码弹窗（importCtx.waiter 由
   * importPasswordSubmit / importCancel 决出）；完成或到队列末尾后收尾。
   * @returns {void} importCtx 为空（已中止）时直接返回
   */
  function importNext() {
    if (!importCtx) return;
    if (importCtx.idx >= importCtx.queue.length) { finishImport(); return; }
    var b = importCtx.queue[importCtx.idx];
    if (b.encrypted) {
      SSC.UI.openImportModal();
      new Promise(function (resolve, reject) {
        /* 等待弹窗提交/取消；密码错误时 waiter 保持，用户可重试 */
        importCtx.waiter = { resolve: resolve, reject: reject };
      }).then(function (r) {
        if (!importCtx) return; /* 弹窗期间导入已中止：忽略迟到的决出值 */
        if (r.aborted) { finishImport(); return; }
        importWrite(b, r.password, r.dec);
      }).catch(function () { /* 中止路径：不会 reject 到此处，防御性吞掉 */ });
    } else {
      importWrite(b, null, null);
    }
  }

  /**
   * 写入单个 bundle（明文或已解密的加密）：新本地 ID + 树指针重映射 → 单事务落盘
   * （加密会话随后再经 encryptSession 重新加密）；成功后推进队列，失败停止导入并警告。
   * @param {object} b parseFile 校验后的 bundle
   * @param {string|null} password 加密 bundle 的密码（明文为 null）
   * @param {object|null} dec 解密结果 { title, nodes }（明文 bundle 为 null）
   * @returns {void}
   */
  function importWrite(b, password, dec) {
    writeBundle(b, password, dec).then(function (rec) {
      if (!importCtx) return;
      importCtx.imported.push(rec.id);
      importCtx.idx += 1;
      importNext();
    }).catch(function (e) {
      console.warn('[ssc] 导入失败：', e);
      var imported = importCtx ? importCtx.imported.slice() : [];
      importCtx = null; /* 停止导入；已写入会话保留 */
      importBusy = false;
      SSC.UI.closeImportModal();
      SSC.UI.showWarning('importFailed');
      if (imported.length) activateFirstImported(imported[0]);
    });
  }

  /**
   * 导入收尾（全部成功或中止后调用）：有成功导入的会话时切活动指针到第一个导入的会话、
   * 刷新侧边栏与解锁状态并重渲染；随后复位 importBusy/importCtx 并关闭弹窗。
   * @returns {void}
   */
  function finishImport() {
    var imported = importCtx ? importCtx.imported.slice() : [];
    importCtx = null;
    importBusy = false;
    SSC.UI.closeImportModal();
    if (imported.length) activateFirstImported(imported[0]);
  }

  /**
   * 把活动指针切到指定会话并重渲染（导入成功收尾用）。
   * @param {string} id 目标会话 id（必在 state.sessions 中）
   * @returns {void}
   */
  function activateFirstImported(id) {
    state.activeSessionId = id;
    saveActiveSession();
    syncUnlockUI(); /* 先刷新已解锁集合（导入的加密会话已解锁），setSessions 渲染时即为新状态 */
    SSC.UI.setSessions(state.sessions, state.activeSessionId);
    loadActiveSession();
  }

  /**
   * 把单个 bundle 按新本地 ID 落盘（含 root 占位；modelId 一律置空——本地模型引用不跨实例），
   * 并把会话记录推进内存 state.sessions。
   * 加密包：解密结果 dec.nodes 与 b.messages 按下标一一对应，记录内嵌的导出源内部 ID 经
   * 「内部 ID → 文件临时 ID → 新本地 ID」两跳重映射树指针（一致性已在 decryptBundle 校验）；
   * 明文包：记录 ID 即文件临时 ID，一跳直达。
   * @param {object} b parseFile 校验后的 bundle
   * @param {string|null} password 加密 bundle 的密码（明文为 null）
   * @param {object|null} dec 解密结果 { title, nodes }（加密 bundle 非 null；明文 bundle 为 null）
   * @returns {Promise<object>} 推进内存的会话记录（加密会话为 encryptSession 返回的已开封记录）
   * @throws 写盘失败 / 加密失败时 reject
   */
  function writeBundle(b, password, dec) {
    var sid = SSC.DB.newId('s');
    var idMap = {};
    b.messages.forEach(function (m) { idMap[m.id] = SSC.DB.newId('n'); }); /* 新本地消息 id（临时 ID → 本地 ID） */
    /* 记录内出现过的 ID → 文件临时 ID（加密包：解密记录内部 ID → 对应条目临时 ID；明文包：恒等） */
    var ptrMap = {};
    if (dec) {
      dec.nodes.forEach(function (n, i) { ptrMap[n.id] = b.messages[i].id; });
    } else {
      b.messages.forEach(function (m) { ptrMap[m.id] = m.id; });
    }
    var src = dec ? dec.nodes : b.messages;
    var nodes = src.map(function (m, i) {
      return {
        sessionId: sid,
        id: idMap[b.messages[i].id],
        parentId: (m.parentId && ptrMap[m.parentId]) ? idMap[ptrMap[m.parentId]] : null,
        children: (Array.isArray(m.children) ? m.children : [])
          .filter(function (c) { return ptrMap[c]; })
          .map(function (c) { return idMap[ptrMap[c]]; }),
        role: m.role,
        content: String(m.content == null ? '' : m.content),
        images: (Array.isArray(m.images) ? m.images : [])
          .filter(function (x) { return typeof x === 'string' && x.indexOf('data:') === 0; }),
        thinking: m.role === 'assistant' ? String(m.thinking == null ? '' : m.thinking) : '',
        error: (m.error == null || m.error === '') ? null : String(m.error),
        interrupted: m.interrupted ? 1 : 0,
        createdAt: (typeof m.createdAt === 'number' && isFinite(m.createdAt)) ? m.createdAt : Date.now(),
        modelId: null,
        inputTokens: numOrNull(m.inputTokens),
        outputTokens: numOrNull(m.outputTokens),
        cachedTokens: numOrNull(m.cachedTokens),
        ttftMs: numOrNull(m.ttftMs),
        decodeTps: numOrNull(m.decodeTps)
      };
    });
    var session = {
      id: sid,
      title: dec ? dec.title : String(b.title == null ? '' : b.title),
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
      rootId: idMap[b.rootId],
      leafId: idMap[b.leafId]
    };
    return SSC.DB.importSession(session, nodes).then(function () {
      if (b.encrypted) {
        /* 明文写入完成后以新盐重新加密（复用既有加密路径；成功后会话即解锁态） */
        return SSC.DB.encryptSession(sid, password, b.encrypted.code).then(function (updated) {
          state.sessions.push(updated);
          return updated;
        });
      }
      state.sessions.push(session);
      return session;
    });
  }

  /**
   * 归一化为非负有限数字（token 计数 / 计时可空字段）。与 transfer.js 同规则。
   * @param {*} v 任意值
   * @returns {number|null}
   */
  function numOrNull(v) {
    return (typeof v === 'number' && isFinite(v) && v >= 0) ? v : null;
  }

  /**
   * 导入弹窗提交：用密码解密校验当前目标 bundle（哨兵 + 逐条）。
   * 成功：resolve 等待者并关弹窗（随后 importWrite 落盘）；
   * 密码错误：弹窗内联报错停留（waiter 保持，可重试）；
   * 其它失败（数据损坏 / 加密材料非法等）：停止导入并警告。
   * @param {string} password 用户输入的密码（原样，不 trim——与解锁路径同约定）
   * @returns {void} 无待决弹窗 / 无目标 bundle 时静默返回
   */
  App.importPasswordSubmit = function (password) {
    if (!importBusy || !importCtx || !importCtx.waiter) return;
    var b = importCtx.queue[importCtx.idx];
    if (!b || !b.encrypted) return;
    var waiter = importCtx.waiter;
    importCtx.waiter = null; /* 防重入：重试由下次 submit 重新驱动 */
    SSC.Transfer.decryptBundle(b, password).then(function (dec) {
      importCtx.waiter = null; /* 成功路径：等待者已决出 */
      SSC.UI.closeImportModal();
      waiter.resolve({ password: password, dec: dec });
    }).catch(function (e) {
      if (e && e.code === 'badPassword') {
        importCtx.waiter = { resolve: waiter.resolve, reject: waiter.reject }; /* 保持等待，可重试 */
        SSC.UI.setImportModalError('lockWrongPassword');
        return;
      }
      console.warn('[ssc] 解密导出文件失败：', e);
      importCtx = null;
      importBusy = false;
      SSC.UI.closeImportModal();
      SSC.UI.showWarning('importFailed');
    });
  };

  /**
   * 导入弹窗取消（取消按钮 / 「×」 / 点遮罩）：停止导入（已导入会话保留）。
   * @returns {void} 无待决弹窗时静默返回
   */
  App.importCancel = function () {
    if (!importBusy || !importCtx || !importCtx.waiter) return;
    var waiter = importCtx.waiter;
    importCtx.waiter = null;
    waiter.resolve({ aborted: true }); /* importNext 的 then 识别 aborted 后走 finishImport */
  };

  /* ---------- 分叉与分支切换（数据层入口，为分叉 UI 准备） ---------- */

  /**
   * 对目标节点分叉：在其父节点下创建新版本节点并从此处重新生成。
   * - 目标为 user 节点：editedText/editedImages 非空为“编辑分叉”，否则原样分叉；随后自动挂新 assistant 并开流。
   * - 目标为 assistant 节点：原样重新生成（新兄弟节点）。
   * 旧分支完整保留，可通过 switchBranch 切回。压缩记录（summary）不可作为分叉目标。
   * 新分支的预估请求输入超出上下文压缩阈值时，先在新节点前插入压缩记录压缩旧上下文再开流（同 send）。
   * 生成中 / 无会话 / 无模型 / 目标不存在或为 root/summary / 父节点缺失时静默返回；
   * 请求（含历史）含图片而当前模型未启用图片输入时弹警告并拒绝分叉（同 send 的拦截规则）。
   * @param {string} nodeId 分叉目标（不可为 root 或 summary）
   * @param {string|null} editedText 编辑后的文本（仅 user 节点有效；null = 继承原内容）
   * @param {Array<string>|null} editedImages 编辑后的图片列表（仅 user 节点有效；null = 继承原图片）
   * @returns {void}
   */
  App.fork = function (nodeId, editedText, editedImages) {
    if (state.streaming) return;
    var session = activeSession();
    var model = activeModel();
    if (!session || !model) return;
    var T = state.activeCache.get(nodeId);
    if (!T || T.role === 'root' || T.role === 'summary') return;
    var P = T.parentId ? state.activeCache.get(T.parentId) : null;
    if (!P) return;

    /* 图片能力拦截（同 send）：新分支请求 = 目标父节点为止的历史 + 目标自身图片
       （editedImages 非空取新图，否则继承原图）；含图片而未启用图片输入 → 拒绝 */
    var pendImgs = editedImages != null ? editedImages : (T.role === 'user' ? (T.images || []) : []);
    if (!model.supportsImages && requestContainsImages(pendImgs, T.parentId)) {
      SSC.UI.showWarning('warnNoImageSupport');
      return;
    }

    var now = Date.now();
    var N = {
      id: SSC.DB.newId('n'), sessionId: session.id,
      parentId: T.parentId, children: [],
      role: T.role,
      content: T.role === 'user' ? (editedText != null ? editedText : T.content) : '',
      images: T.role === 'user'
        ? (editedImages != null ? editedImages.slice() : (T.images || []).slice())
        : [],
      thinking: '', error: null, interrupted: 0,
      createdAt: now, modelId: null,
      inputTokens: null, outputTokens: null, cachedTokens: null,
      ttftMs: null, decodeTps: null
    };
    var A = null;
    var streamTarget;
    if (N.role === 'user') {
      A = {
        id: SSC.DB.newId('n'), sessionId: session.id,
        parentId: N.id, children: [],
        role: 'assistant', content: '', thinking: '',
        error: null, interrupted: 0, createdAt: now, modelId: model.id,
        inputTokens: null, outputTokens: null, cachedTokens: null,
        ttftMs: null, decodeTps: null
      };
      N.children.push(A.id);
      streamTarget = A;
    } else {
      streamTarget = N;
    }

    P.children.push(N.id);
    state.activeCache.set(N.id, N);
    if (A) state.activeCache.set(A.id, A);

    /* 阈值检查：同 send——新分支预估请求输入超阈时，在新节点前插入压缩记录 */
    var summary = null;
    var est = estimateRequest(streamTarget.id, null);
    if (est.est > model.contextWindow * COMPRESSION_THRESHOLD) {
      summary = insertSummaryNode(P);
    }

    session.leafId = streamTarget.id;
    session.updatedAt = now;

    var rec = summary ? makeCheckpointRec(summary, model.id) : makeCheckpointRec(streamTarget, model.id);
    var toPersist = [];
    if (summary) toPersist.push(summary);
    toPersist.push(N);
    if (A) toPersist.push(A);
    persistOp(SSC.DB.commitFork(toPersist, P, session, rec));

    SSC.UI.setSessions(state.sessions, state.activeSessionId);
    var rendered = renderBranch(session, streamTarget.id, summary ? summary.id : null);
    var targetHandle = rendered.byId[streamTarget.id];
    var sumHandle = summary ? rendered.byId[summary.id] : null;

    if (summary) {
      /* 压缩阶段：流式填充压缩记录；定稿后按（可能为空的）压缩结果继续回复流 */
      beginStream(summary, compressionMessages(summary.parentId), sumHandle, rec, {
        onSettled: function (stopped, errText) {
          if (stopped) {
            SSC.UI.showWarning('warnCompressionInterrupted');
            /* 占位气泡定稿为中断并落盘（重载后展示与现场一致）。
               错误文案按当时语言解析后随节点持久化（属历史记录，语言切换后保持原样） */
            var errStop = SSC.I18n.t('errCompressionInterrupted');
            streamTarget.interrupted = 1;
            streamTarget.error = errStop;
            persistOp(SSC.DB.commitFinalize(streamTarget, session));
            targetHandle.finalize('', errStop, false, true);
            return;
          }
          if (errText) SSC.UI.showWarning('warnCompressionFailed');
          beginStream(streamTarget, buildRequestBody(streamTarget.parentId), targetHandle,
            makeCheckpointRec(streamTarget, model.id));
        }
      });
    } else {
      beginStream(streamTarget, buildRequestBody(streamTarget.parentId), targetHandle, rec);
    }
  };

  /**
   * 切到以 nodeId 为末端的历史分支（任意节点可作分支头，含旧分支末端）：
   * 更新 leafId（含落盘）并重新渲染分支路径。
   * 生成中、目标为 root、或已是当前分支末端时不执行。
   * @param {string} nodeId 分支头节点 id
   * @returns {void}
   */
  App.switchBranch = function (nodeId) {
    if (state.streaming) return;
    var session = activeSession();
    if (!session) return;
    var n = state.activeCache.get(nodeId);
    if (!n || n.role === 'root' || nodeId === session.leafId) return;
    session.leafId = nodeId;
    persistOp(SSC.DB.setLeaf(session));
    renderBranch(session);
  };

  /* ---------- 编辑历史消息（纯内存状态，不持久化） ---------- */

  /**
   * 进入编辑某条用户消息的状态：高亮气泡 + 输入框预填原文 + 附件条预填原图片。
   * 仅 user 节点可编辑；已在编辑另一条且输入框有改动时先弹确认。
   * 生成中、无会话、目标不存在或重复编辑同一条时不执行。
   * @param {string} nodeId 要编辑的 user 消息节点 id
   * @returns {void}
   */
  App.startEdit = function (nodeId) {
    if (state.streaming) return;
    var session = activeSession();
    if (!session) return;
    var n = state.activeCache.get(nodeId);
    if (!n || n.role !== 'user' || state.editingNode === nodeId) return;

    /* 已在编辑另一条且输入框已有改动：先确认丢弃 */
    if (state.editingNode) {
      var old = state.activeCache.get(state.editingNode);
      if (old && (SSC.UI.getInputText() !== old.content ||
          imagesDiffer(old.images, SSC.UI.getPendingImages()))) {
        if (!window.confirm(SSC.I18n.t('confirmSwitchEdit'))) return;
      }
    }

    state.editingNode = nodeId;
    SSC.UI.setEditing(nodeId);
    SSC.UI.setInputText(n.content);
    SSC.UI.setPendingImages(n.images || []); /* 预填原消息图片（可在附件条删除/追加） */
    SSC.UI.focusInput();
  };

  /**
   * 取消编辑某条历史消息：退出编辑态并清空输入框（含待发送图片）。
   * 若输入内容相对原文已修改（文本或图片任一）则先弹确认，确认后丢弃修改并退出；内容未改动时直接退出。
   * 非编辑态时直接返回。
   * @returns {void}
   */
  App.cancelEdit = function () {
    if (!state.editingNode) return;
    var n = state.activeCache.get(state.editingNode);
    if (n && (SSC.UI.getInputText() !== n.content ||
        imagesDiffer(n.images, SSC.UI.getPendingImages()))) {
      if (!window.confirm(SSC.I18n.t('confirmCancelEdit'))) return;
    }
    clearEditing();
  };

  /**
   * 切换到某个版本（分叉节点）：跳到该版本子树中最新的末端分支（委托 switchBranch）。
   * @param {string} nodeId 分叉版本节点 id（不可为 root）
   * @returns {void}
   */
  App.switchVersion = function (nodeId) {
    if (state.streaming) return;
    var session = activeSession();
    if (!session) return;
    var n = state.activeCache.get(nodeId);
    if (!n || n.role === 'root') return;
    var leafId = latestLeafInSubtree(nodeId);
    if (!leafId) return;
    App.switchBranch(leafId);
  };

  /**
   * 子树中最新的末端节点 id（无子节点的节点中 createdAt 最大者；DFS 遍历 activeCache）。
   * @param {string} rootId 子树根节点 id
   * @returns {string|null} 末端节点 id；子树为空/不存在时返回 null
   */
  function latestLeafInSubtree(rootId) {
    var bestId = null;
    var bestAt = -1;
    var stack = [rootId];
    while (stack.length) {
      var id = stack.pop();
      var n = state.activeCache.get(id);
      if (!n) continue;
      if (n.children.length === 0 && n.createdAt > bestAt) {
        bestAt = n.createdAt;
        bestId = id;
      }
      for (var i = 0; i < n.children.length; i++) stack.push(n.children[i]);
    }
    return bestId;
  }

  /**
   * 清除编辑态：去掉高亮、清空输入框（像没点过编辑按钮一样）。非编辑态时直接返回。
   * @returns {void}
   */
  function clearEditing() {
    if (!state.editingNode) return;
    state.editingNode = null;
    SSC.UI.setEditing(null);
    SSC.UI.clearInput();
  }

  /**
   * 判断两个图片列表是否不同（长度不同或任一 data URL 不一致；null 按空列表处理）。
   * @param {Array<string>|null} a 原图片列表
   * @param {Array<string>|null} b 新图片列表
   * @returns {boolean} true = 不同
   */
  function imagesDiffer(a, b) {
    a = a || []; b = b || [];
    if (a.length !== b.length) return true;
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return true;
    }
    return false;
  }

  /**
   * 编辑态下执行会丢失修改的操作（新建/切换会话等）前的确认：
   * 非编辑态直接放行；编辑态弹确认，确认后清除编辑态。
   * @returns {boolean} 是否继续（true = 放行）
   */
  function confirmDiscardEditing() {
    if (!state.editingNode) return true;
    if (!window.confirm(SSC.I18n.t('confirmDiscardEditing'))) return false;
    clearEditing();
    return true;
  }

  /* ---------- 模型管理 ---------- */

  /**
   * 切换当前活动模型（不检查生成中）：更新指针（含 localStorage）并刷新头部下拉框。
   * @param {string} id 目标模型 id；不存在时静默返回
   * @returns {void}
   */
  App.switchModel = function (id) {
    var found = false;
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].id === id) { found = true; break; }
    }
    if (!found) return;
    state.activeModelId = id;
    saveActiveModelId();
    SSC.UI.setModelOptions(state.models, state.activeModelId);
    refreshContextInfo(); /* 上下文窗口大小随模型变化 */
    syncModelImageSupportUI(); /* 图片输入能力随模型变化 */
  };

  /**
   * 打开模型管理弹窗（生成中不打开）。
   * @returns {void}
   */
  App.openModelManager = function () {
    if (state.streaming) return;
    SSC.UI.openModelManager(state.models, state.activeModelId);
  };

  /**
   * 模型管理弹窗内显示「添加模型」表单。
   * @returns {void}
   */
  App.showAddModelForm = function () {
    SSC.UI.showModelForm(null);
  };

  /**
   * 模型管理弹窗内显示指定模型的编辑表单；id 不存在时静默返回。
   * @param {string} id 模型 id
   * @returns {void}
   */
  App.showEditModelForm = function (id) {
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].id === id) {
        SSC.UI.showModelForm(state.models[i]);
        return;
      }
    }
  };

  /**
   * 新增模型配置（模型管理弹窗表单提交）：落盘、置为活动模型并刷新弹窗列表。
   * @param {object} data 表单值 { label: string, endpoint: string, model: string, apiKey: string, contextWindow: string, supportsImages: string（'true' 或 ''）, thinkingIntensity: string }（已 trim；label 可为空串）
   * @returns {void}
   */
  App.addModel = function (data) {
    var m = {
      id: SSC.DB.newId('m'),
      label: data.label || data.model,
      endpoint: data.endpoint,
      model: data.model,
      apiKey: data.apiKey,
      contextWindow: parseContextWindow(data.contextWindow),
      supportsImages: parseSupportsImages(data.supportsImages),
      thinkingIntensity: parseThinkingIntensity(data.thinkingIntensity),
      createdAt: Date.now()
    };
    state.models.push(m);
    state.activeModelId = m.id;
    persistOp(SSC.DB.putModel(m));
    saveActiveModelId();
    SSC.UI.setModelOptions(state.models, state.activeModelId);
    SSC.UI.openModelManager(state.models, state.activeModelId);
    refreshContextInfo(); /* 活动模型/上下文窗口大小已变化 */
    syncModelImageSupportUI();
  };

  /**
   * 编辑模型配置（模型管理弹窗表单提交）：更新内存与持久化并刷新弹窗列表；id 不存在时静默返回。
   * @param {string} id 模型 id
   * @param {object} data 表单值 { label: string, endpoint: string, model: string, apiKey: string, contextWindow: string, supportsImages: string（'true' 或 ''）, thinkingIntensity: string }（已 trim）
   * @returns {void}
   */
  App.editModel = function (id, data) {
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].id === id) {
        state.models[i].label = data.label || data.model;
        state.models[i].endpoint = data.endpoint;
        state.models[i].model = data.model;
        state.models[i].apiKey = data.apiKey;
        state.models[i].contextWindow = parseContextWindow(data.contextWindow);
        state.models[i].supportsImages = parseSupportsImages(data.supportsImages);
        state.models[i].thinkingIntensity = parseThinkingIntensity(data.thinkingIntensity);
        persistOp(SSC.DB.putModel(state.models[i]));
        break;
      }
    }
    saveActiveModelId();
    SSC.UI.setModelOptions(state.models, state.activeModelId);
    SSC.UI.openModelManager(state.models, state.activeModelId);
    refreshContextInfo(); /* 上下文窗口大小可能已修改 */
    syncModelImageSupportUI();
  };

  /**
   * 删除模型配置（弹确认）：删除后若无剩余模型则关闭弹窗回设置页；
   * 删的是活动模型时活动指针回退到第一个模型。
   * @param {string} id 模型 id；不存在时静默返回
   * @returns {void}
   */
  App.deleteModel = function (id) {
    var idx = -1;
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].id === id) { idx = i; break; }
    }
    if (idx === -1) return;
    var m = state.models[idx];
    if (!window.confirm(SSC.I18n.t('confirmDeleteModel', [m.label || m.model]))) return;
    state.models.splice(idx, 1);
    persistOp(SSC.DB.deleteModel(id));
    if (state.models.length === 0) {
      state.activeModelId = null;
      saveActiveModelId();
      SSC.UI.closeModelManager();
      SSC.UI.showSettings();
    } else {
      if (state.activeModelId === id) {
        state.activeModelId = state.models[0].id;
      }
      saveActiveModelId();
      SSC.UI.setModelOptions(state.models, state.activeModelId);
      SSC.UI.openModelManager(state.models, state.activeModelId);
    }
    refreshContextInfo(); /* 活动模型可能已回退，上下文窗口大小随之变化 */
    syncModelImageSupportUI(); /* 活动模型可能已回退，图片输入能力随之变化 */
  };

  /**
   * 关闭模型管理弹窗。
   * @returns {void}
   */
  App.closeModelManager = function () {
    SSC.UI.closeModelManager();
  };

  /**
   * 模型管理弹窗内从表单返回模型列表。
   * @returns {void}
   */
  App.backToModelList = function () {
    SSC.UI.openModelManager(state.models, state.activeModelId);
  };

  /* ---------- 主题（亮色 / 暗色） ---------- */

  var THEME_KEY = 'ssc.theme';

  /**
   * 读取已保存的显式主题偏好（localStorage）。
   * @returns {string|null} 'light' 或 'dark'；未保存或读取失败返回 null（表示跟随系统）
   */
  function savedTheme() {
    try {
      var t = window.localStorage.getItem(THEME_KEY);
      return t === 'light' || t === 'dark' ? t : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 应用主题到 <html>：'dark' 时设置 data-theme="dark"，否则移除（按亮色渲染）。
   * @param {string} theme 'dark' 或其他（按亮色处理）
   * @returns {void}
   */
  function applyTheme(theme) {
    if (theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
  }

  /**
   * 当前生效主题 = 已保存显式偏好；未保存时为系统/浏览器偏好（无 matchMedia 时默认亮色）。
   * @returns {string} 'light' 或 'dark'
   */
  function effectiveTheme() {
    var t = savedTheme();
    if (t) return t;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  /**
   * 注册系统主题变化监听：未显式保存偏好时跟随系统切换（初始应用由 index.html 内联脚本完成）。
   * @returns {void}
   */
  App.initTheme = function () {
    var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    if (!mq) return;
    var onChange = function (e) {
      if (!savedTheme()) applyTheme(e.matches ? 'dark' : 'light');
    };
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onChange); /* 旧浏览器 */
  };

  /**
   * 切换主题（切到当前生效主题的相反）并持久化显式偏好。
   * @returns {void}
   */
  App.toggleTheme = function () {
    var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try {
      window.localStorage.setItem(THEME_KEY, next);
    } catch (e) { /* 隐私模式等：localStorage 不可用，仅本次生效 */ }
  };

  /* ---------- 界面语言（中文 / English） ---------- */

  /**
   * 切换界面语言（中文 ↔ 英文，由 I18n 持久化到 localStorage）并原地重渲染界面文案。
   * 不重建 DOM，因此进行中的流式生成、编辑态与滚动位置均不受影响。
   * @returns {void}
   */
  App.toggleLanguage = function () {
    SSC.I18n.toggle();
    SSC.UI.applyLanguage();
  };

  /* ---------- 内部 ---------- */

  /**
   * 当前分支路径：leafId 沿 parentId 回溯（不含 placeholder 根）；遇到悬空指针即停止（防御）。
   * @param {string} leafId 分支末端节点 id
   * @returns {Array<object>} 消息节点数组，顺序 [旧 → 新]
   */
  function branchPath(leafId) {
    var path = [];
    var cur = leafId;
    while (cur && state.activeCache) {
      var n = state.activeCache.get(cur);
      if (!n) break;                    /* 防御：悬空指针 */
      if (n.parentId === null) break;   /* placeholder 根，不包含 */
      path.unshift(n);
      cur = n.parentId;
    }
    return path;
  }

  /**
   * 判断节点是否为「可作为上下文截断点」的完整压缩记录：role 为 summary、内容非空、且既未中断也未出错。
   * 中断/失败的压缩会保留已收到的半截摘要（见 finalizeStream），而半截摘要不足以代表被它压缩掉的历史，
   * 若仍当作截断点就会静默丢掉全部更早的上下文，故一律跳过，回退到上一条完整摘要（或完整历史）。
   * @param {object|null|undefined} n 消息节点
   * @returns {boolean} true 表示该压缩记录完整、可作为截断点
   */
  function isUsableSummary(n) {
    return !!n && n.role === 'summary' && !!n.content && !n.interrupted && !n.error;
  }

  /**
   * 把摘要正文包装成注入请求的 system 消息内容（前后加当前语言的包装语，
   * 声明摘要为「资料而非指令」，见 i18n.js 中 summaryPrefix 键上方的设计说明）。
   * @param {string} text 摘要正文（非空）
   * @returns {string} 包装后的完整内容
   */
  function wrapSummary(text) {
    return SSC.I18n.t('summaryPrefix') + text + SSC.I18n.t('summarySuffix');
  }

  /**
   * 构造请求体（有效历史）：按分支上最后一个完整的压缩记录（见 isUsableSummary）截断——
   * 存在时，请求只包含【其压缩摘要（包装为 system 消息）】+ 其后的消息
   *（user 全收、assistant 仅收非空 content）；无完整压缩记录时包含整条分支历史（同一纳入规则）。
   * 带图片的 user 消息按 OpenAI 多模态格式输出：content 为 parts 数组，
   * 先是 text 部分（文本非空时）、其后按粘贴顺序逐个 image_url 部分（base64 data URL）。
   * 不完整的压缩记录（内容为空 / 中断 / 出错）视同不存在，截断点取更早的完整记录，保证回退请求不丢旧摘要。
   * @param {string} headId 历史末端节点 id（请求包含 branchPath(headId)）
   * @returns {Array<{role: string, content: string|Array<object>}>} OpenAI 格式消息数组（[旧 → 新]）
   */
  function buildRequestBody(headId) {
    var path = branchPath(headId);
    var summary = null;
    var summaryIdx = -1;
    for (var i = 0; i < path.length; i++) {
      if (isUsableSummary(path[i])) { summary = path[i]; summaryIdx = i; }
    }
    var messages = [];
    if (summary) {
      messages.push({ role: 'system', content: wrapSummary(summary.content) });
    }
    var start = summary ? summaryIdx + 1 : 0;
    for (i = start; i < path.length; i++) {
      var m = path[i];
      if (m.role === 'user' || (m.role === 'assistant' && m.content)) {
        if (m.role === 'user' && m.images && m.images.length) {
          /* 多模态 user 消息：text 部分（如有）+ 按粘贴顺序的 image_url 部分 */
          var parts = [];
          if (m.content) parts.push({ type: 'text', text: m.content });
          m.images.forEach(function (url) {
            parts.push({ type: 'image_url', image_url: { url: url } });
          });
          messages.push({ role: 'user', content: parts });
        } else {
          messages.push({ role: m.role, content: m.content });
        }
      }
    }
    return messages;
  }

  /**
   * 估算以 headId 为历史末端（含压缩摘要截断）将发送的请求的输入 token 数，可附加一条额外 user 消息。
   * 锚点优化：有效历史（最后一个完整压缩记录之后）内存在「当前活动模型」回报过 inputTokens 的 assistant 时，
   * 取最近一个作基准（其请求历史是目标请求的前缀），只估算锚点之后新增的消息（含 extra）；
   * 无可用锚点则对整个请求体从头估算（基础 3 + 每条 4 + 内容估算）。
   * @param {string} headId 历史末端节点 id（请求包含 branchPath(headId) 的有效历史）
   * @param {string|null} extra 请求末尾追加的 user 消息文本；null = 不追加
   * @returns {{ est: number, basis: string }} est = 预估输入 token；basis = 'anchor'（锚点基准+增量）| 'full'（全文估算）
   */
  function estimateRequest(headId, extra) {
    var path = branchPath(headId);
    var sIdx = -1;
    /* 截断点 = 最后一个完整的压缩记录（与 buildRequestBody 一致） */
    for (var i = 0; i < path.length; i++) {
      if (isUsableSummary(path[i])) sIdx = i;
    }
    var anchorIdx = -1;
    /* 锚点还须出自当前活动模型：inputTokens 由各家分词器给出，跨模型混用会算错，
       也不能拿去与当前模型的上下文窗口比较（无活动模型时不设锚点，退回全文估算） */
    var am = activeModel();
    var anchorModelId = am ? am.id : null;
    /* 锚点必须位于最后一个压缩记录之后（否则其基准历史与有效历史不一致，不可用） */
    for (i = path.length - 1; i > sIdx; i--) {
      if (path[i].role === 'assistant' && path[i].inputTokens != null &&
          path[i].modelId === anchorModelId) { anchorIdx = i; break; }
    }
    var est;
    var basis;
    if (anchorIdx !== -1) {
      est = path[anchorIdx].inputTokens;
      basis = 'anchor';
      /* 锚点自身请求不含其正文：从锚点自身起累加增量，纳入规则与 buildRequestBody 一致 */
      for (i = anchorIdx; i < path.length; i++) {
        var m = path[i];
        if (m.role === 'user' || (m.role === 'assistant' && m.content)) {
          est += 4 + estimateTextTokens(m.content)
            + (m.images ? m.images.length * EST_IMAGE_TOKENS : 0);
        }
      }
    } else {
      est = estimateRequestTokens(buildRequestBody(headId));
      basis = 'full';
    }
    if (extra) est += 4 + estimateTextTokens(extra);
    return { est: est, basis: basis };
  }

  /**
   * 在 parent 与其最后一个子节点（待回复的新消息）之间插入一条上下文压缩记录节点：
   * 新节点成为 parent 的末位子节点，原末子改挂其下；两者均写入 activeCache（未落盘，由调用方提交）。
   * @param {object} parent 分支末端节点（压缩范围截止于此；其最后一个子节点须为待回复的新消息）
   * @returns {object|null} 创建的 summary 节点；parent 无子节点或无活动模型时返回 null
   */
  function insertSummaryNode(parent) {
    var model = activeModel();
    var lastChildId = parent.children[parent.children.length - 1];
    var lastChild = lastChildId ? state.activeCache.get(lastChildId) : null;
    if (!model || !lastChild) return null;
    var sNode = {
      id: SSC.DB.newId('n'), sessionId: lastChild.sessionId,
      parentId: parent.id, children: [lastChildId],
      role: 'summary', content: '', thinking: '',
      error: null, interrupted: 0, createdAt: Date.now(), modelId: model.id,
      inputTokens: null, outputTokens: null, cachedTokens: null,
      ttftMs: null, decodeTps: null
    };
    parent.children[parent.children.length - 1] = sNode.id;
    lastChild.parentId = sNode.id;
    state.activeCache.set(sNode.id, sNode);
    return sNode;
  }

  /**
   * 构造上下文压缩请求体：headId 为止的有效历史（含旧压缩记录包装）+ 末尾追加一条压缩指令 user 消息。
   * @param {string} headId 待压缩历史的末端节点 id
   * @returns {Array<{role: string, content: string|Array<object>}>} 压缩请求的消息数组（历史中多模态消息的 content 为 parts 数组）
   */
  function compressionMessages(headId) {
    return buildRequestBody(headId).concat([{ role: 'user', content: SSC.I18n.t('compressionPrompt') }]);
  }

  /**
   * 统计某压缩记录之前请求实际包含的消息条数（即该记录压缩掉的消息数，
   * 不含旧压缩记录本身或其摘要包装）。
   * @param {string} headId 分支路径末端节点 id（通常传压缩记录自身 id，即统计至其父节点为止）
   * @returns {number} 纳入的 user / 非空 assistant 消息条数
   */
  function countCompressedMessages(headId) {
    var path = branchPath(headId);
    path.pop(); /* 排除末端节点自身（统计其父节点为止的历史） */
    var cnt = 0;
    /* 逐节点累计；遇到完整的旧压缩记录则重新计数（其摘要已覆盖更早消息，与 buildRequestBody 截断规则一致） */
    path.forEach(function (n) {
      if (isUsableSummary(n)) { cnt = 0; return; }
      if (n.role === 'user' || (n.role === 'assistant' && n.content)) cnt += 1;
    });
    return cnt;
  }

  /**
   * 粗略估算单条文本的 token 数：CJK 字符（汉字、假名、谚文、中文标点、部首与全角形式）按每字 1 token，
   * 其余字符按约 4 字符 1 token（常见 BPE tokenizer 的经验值；混排文本误差有限，仅用于粗略估算）。
   * 仅覆盖 BMP：增补平面汉字（CJK 扩展 B 及以后，以代理对表示）落入「其余字符」，会略微低估。
   * @param {string} text 消息内容（null/undefined 按空串处理）
   * @returns {number} 估算 token 数（空串为 0）
   */
  function estimateTextTokens(text) {
    var s = String(text == null ? '' : text);
    if (!s.length) return 0;
    var m = s.match(/[\u2E80-\u2EFF\u2F00-\u2FDF\u3000-\u303F\u3040-\u30FF\u3130-\u318F\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g);
    var cjk = m ? m.length : 0; /* CJK 类字符：每字 1 token */
    return cjk + Math.ceil((s.length - cjk) / 4); /* 其余字符：约 4 字 1 token */
  }

  /**
   * 粗略估算 OpenAI Chat Completions 请求体的输入 token 数：
   * 基础 3（固定提示包装）+ 每条消息 4（role 与分隔符开销）+ 各消息内容估算（含图片）。
   * @param {Array<{role: string, content: string|Array<object>}>} messages 请求消息数组（buildRequestBody 的产物：
   *   system 摘要消息的 content 已含摘要包装语，按原样计入；多模态消息的 content 为 parts 数组）
   * @returns {number} 估算的输入 token 数
   */
  function estimateRequestTokens(messages) {
    var total = 3;
    /* 逐条累加每条消息的开销与内容估算（多模态 content 数组交给 estimateContentTokens） */
    messages.forEach(function (m) {
      total += 4 + estimateContentTokens(m.content);
    });
    return total;
  }

  /**
   * 估算单条消息内容的 token 数：字符串按文本估算（estimateTextTokens）；
   * 多模态 content parts 数组时累加各 text 部分 + 每张 image_url 按 EST_IMAGE_TOKENS 计。
   * @param {string|Array<object>|*} content 消息内容（OpenAI 格式：字符串或 content parts 数组）
   * @returns {number} 估算 token 数（空内容/非法输入为 0）
   */
  function estimateContentTokens(content) {
    if (typeof content === 'string') return estimateTextTokens(content);
    if (!Array.isArray(content)) return 0;
    var n = 0;
    content.forEach(function (p) {
      if (!p) return;
      /* 图片部分按固定粗略值计；文本部分按文本估算 */
      if (p.type === 'image_url') n += EST_IMAGE_TOKENS;
      else if (p.type === 'text' && typeof p.text === 'string') n += estimateTextTokens(p.text);
    });
    return n;
  }

  /**
   * 计算当前会话的上下文窗口使用量（基于当前分支最后一条助手回复）。
   * 「已用」口径 = 最后一轮的输入 token + 输出 token：输出是下一轮请求输入的一部分，
   * 故一轮结束后上下文占用应为两者之和（尚未计入下一轮将要发送的 user 消息）。
   * 取值优先级：
   * 1. 最后一个完整压缩记录出现在最后一条助手回复之后，即该压缩记录之后还没有助手回复
   *    （把分支头切到摘要节点、或切到摘要后面那条用户消息时才会出现，见 App.switchBranch）
   *    → 下一次请求将基于截断后的上下文，按之估算（estimated=true）；
   * 2. 最后一条回复由当前活动模型生成且有 API 回报的 inputTokens → 输入取回报值，
   *    输出优先取 outputTokens 回报值（精确，estimated=false）；outputTokens 缺失时按回复文本
   *    估算输出部分（estimated=true，basis='mixed'）；
   * 3. 否则以最后一条回复为历史末端估算下一次请求的输入（已含该轮输出）：按有效历史
   *    （最后一个完整压缩记录之后）内最近一条「当前模型」有用量回报的回复作锚点估算增量
   *    （见 estimateRequest）；无可用锚点则对整个请求体从头估算。
   * @returns {object|null} { percent: number 使用百分比（可超 100）, used: number 已用 token
   *   （最后一轮输入 + 输出）,
   *   window: number 上下文窗口大小, estimated: boolean 是否估算值,
   *   basis: 'anchor'|'full'|'mixed' 估算依据（仅 estimated=true 时有意义：anchor=锚点+增量，full=全文估算，
   *   mixed=输入为 API 回报 + 输出按文本估算）,
   *   hasSummary: boolean 当前分支是否包含可作为截断点的完整压缩记录 }；
   *   无活动模型或当前分支没有助手回复时返回 null
   */
  function contextUsageInfo() {
    var model = activeModel();
    var session = activeSession();
    if (!model || !session) return null;
    var path = branchPath(session.leafId);
    var lastIdx = -1;
    var sIdx = -1;
    for (var i = 0; i < path.length; i++) {
      if (isUsableSummary(path[i])) sIdx = i;
      if (path[i].role === 'assistant') lastIdx = i;
    }
    if (lastIdx === -1) return null;
    var last = path[lastIdx];
    var win = model.contextWindow;
    var hasSummary = sIdx !== -1;
    if (sIdx > lastIdx) {
      /* 压缩记录之后还没有助手回复：下一次请求按截断后的上下文估算 */
      var r = estimateRequest(session.leafId, null);
      return { percent: r.est / win * 100, used: r.est, window: win, estimated: true, basis: r.basis, hasSummary: true };
    }
    /* 回报值须出自当前活动模型：跨模型的分词器计数不可与当前模型的窗口相比，否则退回估算 */
    if (last.inputTokens != null && last.modelId === model.id) {
      /* 输出未回报时按回复文本估算（输入精确 + 输出估算 → estimated=true, basis='mixed'） */
      var used = last.inputTokens +
        (last.outputTokens != null ? last.outputTokens : estimateTextTokens(last.content));
      return { percent: used / win * 100, used: used, window: win,
        estimated: last.outputTokens == null,
        basis: last.outputTokens == null ? 'mixed' : undefined, hasSummary: hasSummary };
    }
    /* 以最后回复为历史末端估算下一次请求的输入（含该轮输出，见 estimateRequest） */
    var r2 = estimateRequest(last.id, null);
    return { percent: r2.est / win * 100, used: r2.est, window: win, estimated: true, basis: r2.basis, hasSummary: hasSummary };
  }

  /**
   * 刷新输入区下方的上下文窗口使用指示（按当前会话 + 当前模型计算，结果为 null 时隐藏指示）。
   * @returns {void}
   */
  function refreshContextInfo() {
    SSC.UI.setContextUsage(contextUsageInfo());
  }

  /**
   * 计算某节点的分叉版本切换条选项：父节点有多个子节点（发生过分叉）时，
   * 返回版本列表（按创建时间升序，当前节点标记 active）；否则返回 null。
   * @param {object} n 消息节点
   * @returns {Array<{id: string, createdAt: number, active: boolean}>|null} 版本列表或 null
   */
  function versionsFor(n) {
    if (!n.parentId) return null;
    var p = state.activeCache.get(n.parentId);
    if (!p || p.children.length <= 1) return null;
    /* 父节点的全部子节点即各版本，按创建时间升序 */
    return p.children
      .map(function (cid) {
        var c = state.activeCache.get(cid);
        return { id: cid, createdAt: c ? c.createdAt : 0, active: cid === n.id };
      })
      .sort(function (a, b) { return a.createdAt - b.createdAt; });
  }

  /**
   * 把当前分支渲染到界面（启动 / 切会话 / 切分支 / 分叉后）；返回逐节点 UI 句柄。
   * 分叉节点（父有多个子）附带版本切换条；编辑态高亮随重渲染恢复。
   * @param {object|null} session 会话记录（取 leafId 定分支）；null 时仅清空消息区
   * @param {string|null} pendingLeafId 即将开流的助手节点 id：其空气泡不定稿（不显示"未收到内容"占位），
   *   与正常新发送时"正文首字出现前气泡隐藏"的表现一致。
   * @param {string|null} pendingSummaryId 即将开流的压缩记录 id：以流式态渲染（"正在压缩上下文…"）。
   * @returns {{ handles: Array<object>, byId: object<string, object> }} handles 为逐节点 UI 句柄（顺序与分支路径一致），
   *   byId 按节点 id 索引同一批句柄
   */
  function renderBranch(session, pendingLeafId, pendingSummaryId) {
    var handles = [];
    var byId = {};
    SSC.UI.clearMessages();
    if (!session) {
      refreshContextInfo(); /* 无会话 → 隐藏上下文使用指示 */
      return { handles: handles, byId: byId };
    }
    /* 逐节点渲染分支：压缩记录 / 分叉版本条 + 思考区 + 定稿态 */
    branchPath(session.leafId).forEach(function (n) {
      if (n.role === 'summary') {
        /* 压缩记录：默认仅一行记录，点击展开压缩全文；待压缩的记录保持流式态 */
        var sumOpts = { id: n.id, count: countCompressedMessages(n.id), versions: versionsFor(n) };
        var sh = SSC.UI.addSummary(n.id === pendingSummaryId ? null : (n.content || null), sumOpts);
        if (n.id !== pendingSummaryId) {
          if (n.error) sh.finalize(n.content, n.error, false, false);
          else if (n.interrupted) sh.finalize(n.content, null, true, true); /* 中断（无错误）→「上下文压缩已中断」而非“失败” */
          else sh.finalize(n.content, null, false, false);
        }
        if (n.inputTokens != null || n.outputTokens != null || n.cachedTokens != null ||
            n.decodeTps != null || n.ttftMs != null) {
          sh.usage({
            inputTokens: n.inputTokens,
            outputTokens: n.outputTokens,
            cachedTokens: n.cachedTokens,
            decodeTps: n.decodeTps,
            ttftMs: n.ttftMs
          });
        }
        handles.push(sh);
        byId[n.id] = sh;
        return;
      }
      var opts = { id: n.id };
      var versions = versionsFor(n);
      if (versions) opts.versions = versions;
      if (n.images && n.images.length) opts.images = n.images; /* 带图片的 user 消息：气泡内文字下方渲染缩略图 */
      var handle = SSC.UI.addMessage(n.role, n.content || null, opts);
      if (n.role === 'assistant') {
        if (n.thinking) {
          handle.thinkUpdate(n.thinking);
          /* 正文已开始输出、或流正常结束 → 思考阶段完整；停止/出错中断且无正文 → 思考未完成 */
          handle.thinkDone(!!n.content || !n.interrupted);
        }
        if (!n.content && n.id !== pendingLeafId) {
          handle.finalize('', n.error || (n.interrupted ? SSC.I18n.t('errInterruptedNoContent') : null), false, !n.error);
        } else if (n.error) {
          handle.finalize(n.content, n.error);
        } else if (n.interrupted) {
          handle.finalize(n.content, SSC.I18n.t('errInterrupted'), false, true);
        }
        /* 显示本轮 token 用量与计时小字（无任何可用数据时隐藏） */
        if (n.inputTokens != null || n.outputTokens != null || n.cachedTokens != null ||
            n.decodeTps != null || n.ttftMs != null) {
          handle.usage({
            inputTokens: n.inputTokens,
            outputTokens: n.outputTokens,
            cachedTokens: n.cachedTokens,
            decodeTps: n.decodeTps,
            ttftMs: n.ttftMs
          });
        }
      }
      handles.push(handle);
      byId[n.id] = handle;
    });
    if (state.editingNode) SSC.UI.setEditing(state.editingNode); /* 编辑态高亮随重渲染恢复 */
    refreshContextInfo(); /* 上下文使用指示随分支/会话变化刷新 */
    return { handles: handles, byId: byId };
  }

  /**
   * 切换生成中状态（同步更新 UI：发送禁用/停止按钮显隐）。
   * @param {boolean} on true = 生成中
   * @returns {void}
   */
  function setStreaming(on) {
    state.streaming = on;
    SSC.UI.setStreaming(on);
    if (!on) SSC.UI.focusInput();
  }

  /**
   * 当前活动模型配置；activeModelId 失效时回退到第一个模型。
   * @returns {object|null} 模型配置 { id, label, endpoint, model, apiKey, contextWindow, supportsImages, thinkingIntensity, createdAt }；无模型时返回 null
   */
  function activeModel() {
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].id === state.activeModelId) return state.models[i];
    }
    return state.models[0] || null;
  }

  /**
   * 当前活动会话记录。
   * @returns {object|null} 会话记录 { id, title, createdAt, updatedAt, rootId, leafId }；不存在时返回 null
   */
  function activeSession() {
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === state.activeSessionId) return state.sessions[i];
    }
    return null;
  }

  /* ---------- 流式：增量处理 + checkpoint ---------- */

  /**
   * 构造节点的 checkpoint 记录（空缓冲，等待流式增量填充）。
   * @param {object} node 消息节点（assistant 或 summary；取 sessionId/id/parentId/role）
   * @param {string} modelId 生成内容的模型 id
   * @returns {object} checkpoint 记录 { sessionId, messageId, parentId, modelId, createdAt, content, thinking, role }
   */
  function makeCheckpointRec(node, modelId) {
    return {
      sessionId: node.sessionId, messageId: node.id, parentId: node.parentId,
      modelId: modelId, createdAt: Date.now(), content: '', thinking: '',
      role: node.role === 'summary' ? 'summary' : 'assistant'
    };
  }

  /**
   * 启动一次流式生成（send / fork / 上下文压缩共用）。
   * 同时把 checkpoint 记录写盘（幂等；前置事务未包含时由此补齐，如压缩阶段的回复流）。
   * 副作用：把 node.modelId 覆写为当前活动模型 id（分叉重新生成的节点建出时 modelId 为 null，
   * 而用量回报与上下文估算都需按模型区分——不同分词器的 token 数不可混用）。
   * @param {object} node 由流填充的节点（assistant 回复或 summary 压缩记录）
   * @param {Array<{role: string, content: string|Array<object>}>} messages 完整请求体（OpenAI 格式，调用方构造；
   *   含图片的 user 消息 content 为 parts 数组）
   * @param {object} handle 该节点的 UI 句柄（addMessage / addSummary 返回值）
   * @param {object} rec checkpoint 记录
   * @param {object|null} opts { onSettled: function(stopped: boolean, errText: string|null): void }
   *   定稿完成后的回调（压缩阶段用它衔接回复流；stopped/errText 语义同 finalizeStream）；可省略
   * @returns {void} 无可用模型时直接返回
   */
  function beginStream(node, messages, handle, rec, opts) {
    var model = activeModel();
    if (!model) return;
    node.modelId = model.id;
    stream = {
      node: node, handle: handle, buf: { content: '', thinking: '' },
      rec: rec, lastCk: 0, usage: null, /* 本轮用量（服务端在流末尾 chunk 返回） */
      t0: performance.now(), firstTok: null, lastTok: null, /* 计时：首字延迟与解码速度用（onStreamDelta 填充） */
      onSettled: opts && opts.onSettled ? opts.onSettled : null
    };
    var controller = new AbortController();
    state.abort = controller;
    setStreaming(true);

    persistOp(SSC.DB.checkpoint(rec)); /* 确保 checkpoint 在盘（幂等替换写） */

    SSC.Api.stream(
      { endpoint: model.endpoint, model: model.model, apiKey: model.apiKey, thinkingIntensity: model.thinkingIntensity },
      messages,
      {
        onThinking: function (t) { onStreamDelta(t, true); }, /* 思考增量 */
        onToken: function (t) { onStreamDelta(t, false); }, /* 正文增量 */
        onUsage: function (u) {
          if (stream) stream.usage = u; /* 记录本轮用量，定稿时写入节点 */
        },
        onDone: function () { finalizeStream(null); }, /* 正常结束（含用户停止） */
        onError: function (err) { finalizeStream(err && err.message ? err.message : String(err)); } /* 出错定稿 */
      },
      controller.signal
    );
  }

  /**
   * 处理流式增量：累加到缓冲、同步到节点与 UI，并触发节流 checkpoint；
   * 同时记录首个/最近增量到达时刻（firstTok / lastTok，供首字延迟与解码速度计算）。
   * @param {string} t 增量文本（空则忽略）
   * @param {boolean} isThinking true = 思考增量（写入 thinking），false = 正文增量（写入 content）
   * @returns {void} 无进行中流时直接返回
   */
  function onStreamDelta(t, isThinking) {
    var st = stream;
    if (!st || !t) return;
    var now = performance.now();
    if (st.firstTok == null) st.firstTok = now; /* 首个增量（思考或正文）→ 首字时刻 */
    st.lastTok = now; /* 持续刷新为最近增量时刻 */
    if (isThinking) st.buf.thinking += t; else st.buf.content += t;
    st.node.content = st.buf.content;
    st.node.thinking = st.buf.thinking;
    if (isThinking) st.handle.thinkUpdate(st.buf.thinking);
    else st.handle.update(st.buf.content);
    maybeCheckpoint();
  }

  /**
   * 自上次 checkpoint 后新增的字符数（正文 + 思考）。
   * @param {object} st 进行中的流状态 { buf: {content, thinking}, rec, lastCk }
   * @returns {number} 新增字符数
   */
  function checkpointGrowth(st) {
    return (st.buf.content.length - st.rec.content.length) +
      (st.buf.thinking.length - st.rec.thinking.length);
  }

  /**
   * 节流 checkpoint：满足最小增量（CHECK_MIN_GROWTH）与最小间隔（CHECK_INTERVAL_MS）时落盘。
   * @returns {void}
   */
  function maybeCheckpoint() {
    var st = stream;
    if (!st || state.dbBroken) return;
    if (checkpointGrowth(st) < CHECK_MIN_GROWTH) return;
    if (Date.now() - st.lastCk < CHECK_INTERVAL_MS) return;
    doCheckpoint(true);
  }

  /**
   * 把当前缓冲写入 message-cache（force=true 忽略节流条件，用于页面隐藏/关闭前尽力落盘）。
   * @param {boolean} force true = 忽略最小增量/间隔条件立即落盘
   * @returns {void}
   */
  function doCheckpoint(force) {
    var st = stream;
    if (!st || state.dbBroken) return;
    if (!force) {
      if (checkpointGrowth(st) < CHECK_MIN_GROWTH) return;
      if (Date.now() - st.lastCk < CHECK_INTERVAL_MS) return;
    }
    st.lastCk = Date.now();
    st.rec.content = st.buf.content;
    st.rec.thinking = st.buf.thinking;
    persistOp(SSC.DB.checkpoint(st.rec));
  }

  /**
   * 定稿：把完整助手消息写入 messages、删除 checkpoint、更新会话（单事务，fire-and-forget）。
   * 完成/停止/出错三种结局统一在此收尾：stopped 或出错时节点打 interrupted 标记；
   * 并按流内计时计算首字延迟（ttftMs）与解码速度（decodeTps）写入节点。
   * @param {string|null} errText 错误描述；null 表示正常完成（用户停止也走此入口传 null）
   * @returns {void} 无进行中流时直接返回
   */
  function finalizeStream(errText) {
    var st = stream;
    if (!st) return;
    stream = null;

    var stopped = state.stopRequested;
    state.streaming = false;
    state.abort = null;
    state.stopRequested = false;

    var node = st.node;
    node.content = st.buf.content;
    node.thinking = st.buf.thinking;
    node.error = errText || null;
    node.interrupted = (stopped || errText) ? 1 : 0;
    /* 写入本轮用量（API 未返回时为 null，可为空） */
    node.inputTokens = st.usage ? st.usage.inputTokens : null;
    node.outputTokens = st.usage ? st.usage.outputTokens : null;
    node.cachedTokens = st.usage ? st.usage.cachedTokens : null;
    /* 首字延迟（ms）：请求起点 → 首个增量（思考或正文）；未收到任何增量时为 null */
    node.ttftMs = st.firstTok != null ? st.firstTok - st.t0 : null;
    /* 解码速度（输出 token/秒）：服务端回报的输出 token ÷ 首字至定稿时长；
       解码窗口短于 MIN_MEASURE_MS（如极短回复）或服务端未回报 outputTokens 时不可靠，置 null */
    node.decodeTps = null;
    if (node.ttftMs != null && st.usage && st.usage.outputTokens != null && st.usage.outputTokens > 0) {
      var decodeDurMs = performance.now() - st.firstTok;
      if (decodeDurMs >= MIN_MEASURE_MS) node.decodeTps = st.usage.outputTokens / (decodeDurMs / 1000);
    }

    var session = activeSession();
    if (session) session.updatedAt = Date.now();

    st.handle.finalize(node.content, node.error, stopped);
    /* 气泡下方小字显示 token 用量与计时（无可用数据时保持隐藏） */
    st.handle.usage({
      inputTokens: node.inputTokens,
      outputTokens: node.outputTokens,
      cachedTokens: node.cachedTokens,
      decodeTps: node.decodeTps,
      ttftMs: node.ttftMs
    });
    setStreaming(false);
    if (session) SSC.UI.setSessions(state.sessions, state.activeSessionId); /* 刷新侧边栏 */
    refreshContextInfo(); /* 本轮用量已写入节点 → 刷新上下文使用指示 */

    persistOp(SSC.DB.commitFinalize(node, session || null));
    /* 压缩阶段结束：回调调用方续接（stopped/失败由回调自行处理，不启动回复流） */
    if (st.onSettled) st.onSettled(stopped, node.error);
  }

  /**
   * 持久化 fire-and-forget：失败仅告警，不阻断 UI（内存状态为权威来源）。
   * @param {Promise<void>|null} p 持久化操作 Promise；dbBroken 或 p 为 null 时跳过
   * @returns {void}
   */
  function persistOp(p) {
    if (state.dbBroken || !p) return;
    p.then(function () {}, function (e) {
      console.warn('[ssc] 持久化失败：', e);
    });
  }

  /**
   * 安全 trim：null/undefined 按空串处理。
   * @param {*} s 任意值
   * @returns {string} 去除首尾空白后的字符串
   */
  function trim(s) {
    return String(s == null ? '' : s).trim();
  }

  /**
   * 解析表单的上下文窗口大小：纯数字且 0 < 值 ≤ MAX_CONTEXT_WINDOW 才合法；
   * 为空或非法时回退缺省 131072（128K）。UI 层已过滤非数字，此处为防御性复检。
   * @param {*} v 表单原始值（string，可能为空）
   * @returns {number} 正整数上下文窗口大小
   */
  function parseContextWindow(v) {
    var s = String(v == null ? '' : v).trim();
    var n = Number(s);
    if (!/^\d+$/.test(s) || !Number.isFinite(n) || n <= 0 || n > MAX_CONTEXT_WINDOW) {
      return SSC.DB.DEFAULT_CONTEXT_WINDOW;
    }
    return n;
  }

  /**
   * 解析表单的「支持图片输入」勾选：仅 "true"（非空且等于 true）视为启用；空串/其它值一律禁用（默认不启用）。
   * @param {*} v 表单原始值（string，'true' 或 ''）
   * @returns {boolean} true = 该模型启用图片输入
   */
  function parseSupportsImages(v) {
    return String(v == null ? '' : v).trim() === 'true';
  }

  /**
   * 解析表单的「思考强度」：任意自定义字符串（不限制格式），去除首尾空白；
   * 为空时返回空串（表示不设置，请求体不带该字段）。
   * @param {*} v 表单原始值（string，可能为空）
   * @returns {string} 思考强度自定义值；未填写时为空串
   */
  function parseThinkingIntensity(v) {
    return trim(v);
  }

  /**
   * 判断即将发送的请求是否含图片：待发送图片（新 user 消息）非空，
   * 或分支历史中任一消息携带图片（请求体包含完整历史，历史有图即多模态请求）。
   * @param {Array<string>|null} pendingImages 新 user 消息携带的待发送图片（null = 无）
   * @param {string|null} headId 历史末端节点 id（请求包含 branchPath(headId) 的历史）；null/无会话 = 不看历史
   * @returns {boolean} true = 请求将包含图片
   */
  function requestContainsImages(pendingImages, headId) {
    if (pendingImages && pendingImages.length) return true;
    if (!headId) return false;
    var path = branchPath(headId);
    for (var i = 0; i < path.length; i++) {
      if (path[i].images && path[i].images.length) return true;
    }
    return false;
  }

  /**
   * 把「当前模型是否支持图片输入」状态同步给 UI（驱动输入区行内提示）；
   * 活动模型发生任何变化（保存/新增/编辑/删除/切换/启动）后调用。
   * @returns {void}
   */
  function syncModelImageSupportUI() {
    var m = activeModel();
    SSC.UI.setModelImageSupport(m ? m.supportsImages === true : false);
  }

  SSC.App = App;

  // 程序入口（script 位于 body 末尾，DOM 已就绪）
  SSC.App.init();
})();
