/*
 * app.js — App module: in-memory state and operations (send / stop / session management / model management), program
 * entry and startup.
 *
 * Schema:
 * - Sessions and messages are persisted in IndexedDB (SSC.DB); messages inside a session form a tree:
 *   each session has one placeholder root node (role:'root'), nodes hold bidirectional pointers (parentId + children),
 *   and the session record holds rootId / leafId (leafId = the end of the current branch)
 * - Special message role 'summary': context-compression record. When the estimated request input exceeds a certain
 *   fraction of the context window (80% by default), the old conversation is first compressed into a summary by
 *   calling the LLM, a summary node is inserted, and the conversation continues from its content;
 *   the request body contains only the last "complete" compression record (wrapped as a system message) and the
 *   messages after it; incomplete compression records (empty content / interrupted / failed, possibly only a half-written
 *   summary) are not used as a cut point, so generation automatically falls back to the previous complete summary (or the
 *   full history), avoiding silently losing early context
 * - Model configs are persisted in IndexedDB (models store); the active-model pointer lives in localStorage
 * - Streaming generation: accumulate in memory + throttled checkpoints (message-cache store);
 *   finalize (done/stopped/failed) writes into messages and deletes the checkpoint in a single transaction
 * - On startup, leftover message-cache records are reconciled → materialized as interrupted assistant messages
 *   (progress kept, no resume)
 * - Theme preference, UI language preference and the active-session pointer live in localStorage
 */
(function () {
  'use strict';

  window.SSC = window.SSC || {};

  var App = {};

  var ACTIVE_KEY = 'ssc.activeSession.v1';   /* active session pointer (a UI preference; falls back when invalid at startup) */
  var ACTIVE_MODEL_KEY = 'ssc.activeModel.v1'; /* active model pointer (a UI preference; falls back to the first model when invalid at startup) */
  var CHECK_INTERVAL_MS = 1500;   /* minimum checkpoint interval */
  var CHECK_MIN_GROWTH = 40;      /* minimum number of new characters for a checkpoint (body + reasoning) */
  var MAX_CONTEXT_WINDOW = 999999999; /* upper bound of the context window size (9 digits, matching the form maxLength) */
  var COMPRESSION_THRESHOLD = 0.8; /* context-compression trigger threshold: compress first when the estimated input of the pending request exceeds 80% of the context window */
  var MIN_MEASURE_MS = 200; /* shortest measurable decode window (ms): when the decode window is shorter than this (e.g. a very short reply) the speed is unreliable and not shown */
  var EST_IMAGE_TOKENS = 1000; /* rough token cost of a single image (vision tokens vary widely by encoder; used only for context estimates, not an exact value) */
  var MIN_PASSWORD_LEN = 4; /* minimum session encryption password length (matches the UI field minLength; this is a defensive re-check) */
  var VERSION_PREVIEW_LEN = 40; /* one-line content preview length in the version management panel (characters; longer previews get an ellipsis) */

  /* The context-compression prompts (summary wrapper text and compression instruction) are natural-language texts sent to
     the LLM; like other UI texts they come from SSC.I18n in the current language (keys: summaryPrefix / summarySuffix /
     compressionPrompt). The design notes are in the comments above the corresponding keys in i18n.js. */

  /* in-memory state (streaming/abort etc. are runtime fields, never persisted) */
  var state = {
    models: [],
    activeModelId: null,
    sessions: [],           // metadata [{id, title, createdAt, updatedAt, rootId, leafId}]
    activeSessionId: null,
    activeCache: null,      // Map<nodeId, node>: all nodes of the active session (including the placeholder root)
    streaming: false,
    stopRequested: false,
    abort: null,
    editingNode: null,    // id of the user node being edited (memory only, never persisted)
    dbBroken: false         // IndexedDB unavailable: in-memory-only mode (nothing is persisted)
  };

  /* In-flight stream: { node, handle, buf:{content,thinking}, rec, lastCk, usage, onSettled,
     t0, firstTok, lastTok } (t0/firstTok/lastTok are performance.now() timings: request start / first delta / last delta arrival) */
  var stream = null;

  /* ---------- Entry ---------- */

  /**
   * Program startup entry: build the UI, bind all event handlers, initialize the theme, register the pagehide/visibilitychange
   * persistence and the leave confirmation for edit mode, then run the startup flow bootstrap.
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
      onDeleteVersion: App.deleteVersion,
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

    /* best effort: persist streaming progress checkpoints when the page is hidden or closed */
    /* best effort: persist streaming progress checkpoints when the page is hidden or closed */
    window.addEventListener('pagehide', function () {
      /* page hidden/closed: force a checkpoint write when a stream is in flight */
      if (stream) doCheckpoint(true);
    });
    if (document.addEventListener) {
      document.addEventListener('visibilitychange', function () {
        /* tab moved to the background: force a checkpoint write when a stream is in flight */
        if (document.visibilityState === 'hidden' && stream) doCheckpoint(true);
      });
    }

    /* closing/refreshing the tab: edit mode is not persisted and pending input images are memory only (lost on refresh), so the browser leave confirmation is triggered */
    /* closing/refreshing the tab: edit mode is not persisted and pending input images are memory only (lost on refresh), so the browser leave confirmation is triggered */
    window.addEventListener('beforeunload', function (e) {
      /* editing (unsent changes) or pending input images: block a silent leave and trigger the browser confirmation */
      if (state.editingNode || SSC.UI.getPendingImages().length) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    bootstrap();
  };

  /* ---------- Startup ---------- */

  /**
   * Startup flow: open the database → load sessions/models → restore the active-session pointer → reconcile leftover checkpoints →
   * render the main view.
   * Degrades when IndexedDB is unavailable or reading fails: dbBroken=true and it continues in in-memory (fresh) mode.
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

      /* activeSessionId: read from localStorage; only used when it matches an existing session, otherwise the first (most recently updated) session is taken */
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
      saveActiveSession(); /* normalize a stale pointer */

      await reconcilePending();

      if (state.models.length) {
        SSC.UI.showMain();
        SSC.UI.setModelOptions(state.models, state.activeModelId);
        SSC.UI.setSessions(state.sessions, state.activeSessionId);
        syncUnlockUI(); /* nothing is unlocked at startup (memory keys are not persisted) */
        await loadActiveSession();
      }
      /* no saved model yet: keep the settings onboarding page (sessions are already persisted in IDB) */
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
    syncModelImageSupportUI(); /* the input-area image hint depends on the active model capability state */
  }

  /**
   * Reconcile leftover message-cache records (streams not finalized due to a crash) → materialize them as interrupted assistant
   * messages; leftovers whose session no longer exists are simply dropped.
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
   * Load all nodes of the active session into memory (state.activeCache, one range read), validate the leafId (falling back to the
   * parent node or the root and persisting that when missing) and render the current branch.
   * When the session is encrypted and the current page is locked, no message content is loaded and the lock screen panel is shown
   * instead.
   * @returns {Promise<void>}
   */
  async function loadActiveSession() {
    var s = activeSession();
    state.activeCache = new Map();
    SSC.UI.clearMessages();
    if (!s) {
      SSC.UI.clearLock(); /* no session: restore the message area / input area */
      refreshContextInfo();
      return;
    }
    /* encrypted and locked: show the lock screen (no disk read; message content can only be unsealed with the password) */
    if (s.encrypted && !SSC.DB.isUnlocked(s.id)) {
      SSC.UI.setLock(sessionDisplayName(s));
      refreshContextInfo();
      return;
    }
    SSC.UI.clearLock();
    if (!state.dbBroken) {
      state.activeCache = await SSC.DB.loadSessionMessages(s.id);
    }
    /* defensive: leafId points at a missing node (should not happen given the transaction guarantees) → fall back to its parent or the root */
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

  /* ---------- Settings / model config (persisted in the models store; the active-model pointer lives in localStorage) ---------- */

  /**
   * Read the active-model pointer (localStorage); when it is invalid/stale, fall back to the first model and write
   * state.activeModelId.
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
   * Persist the active-model pointer to localStorage; without an active model the pointer is removed (a stale pointer self-heals
   * through the startup fallback).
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
   * Persist the active-session pointer to localStorage; without an active session the pointer is removed (a stale pointer self-heals
   * through the startup fallback).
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
   * Settings page "save and start": after validating endpoint/model, save the model config
   * (an existing record with the same endpoint+model is updated and reused, otherwise a new one is added), make it the active
   * model and switch to the main view.
   * Returns silently when endpoint or model is empty.
   * @param {object} cfg raw form values { endpoint: string, model: string, apiKey: string, label: string, contextWindow: string, supportsImages: string ('true' or ''), thinkingIntensity: string }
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

    /* config with the same endpoint + model: update and reuse; otherwise add a new one */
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
      existing.contextWindow = contextWindow; /* the form always has a value (the default when left empty), so update directly */
      existing.supportsImages = supportsImages; /* the checkbox state is authoritative, so update directly */
      existing.thinkingIntensity = thinkingIntensity; /* empty = no thinking intensity set */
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

  /* ---------- Send / stop ---------- */

  /**
   * Send the current input: create a user node + placeholder assistant node at the end of the branch, commit them in a single
   * transaction (with a checkpoint) and then start streaming generation.
   * Sending while editing = "edit fork" of the target message (unchanged text and images count as cancelling the edit).
   * Returns silently while generating / without a usable model / when the input is empty and there are no pending images;
   * when the current model does not support image input but the request (including history messages) contains images, a warning is
   * shown and the send is refused (pending images stay in the attachment strip).
   * @returns {void}
   */
  App.send = function () {
    if (state.streaming) return;
    var model = activeModel();
    if (!model) return;

    var text = SSC.UI.getInputText();
    var imgs = SSC.UI.getPendingImages();
    if (!text && !imgs.length) return;

    /* Image capability guard: pending images or history messages containing images (the request carries the full history, so any
       image in the history makes it a multimodal request) while the current model does not support image input → warn and refuse
       the send (images stay in the attachment strip) */
    if (!model.supportsImages && requestContainsImages(imgs, activeSession() ? activeSession().leafId : null)) {
      SSC.UI.showWarning('warnNoImageSupport');
      return;
    }
    imgs = SSC.UI.takePendingImages(); /* take the pending images (paste order); the attachment strip is cleared with them */

    /* edit mode: sending = fork a new version of the target message (a new child under its parent), then generate the reply normally */
    if (state.editingNode) {
      var T = state.activeCache.get(state.editingNode);
      var isEdit = T && T.role === 'user' ? T : null;
      state.editingNode = null;
      SSC.UI.setEditing(null);
      if (isEdit && inputDiffersFrom(isEdit, imgs)) {
        SSC.UI.clearInput();
        App.fork(isEdit.id, text, imgs);
        return;
      }
      if (isEdit) return; /* neither text nor images changed: treat as cancelling the edit, no new version is created */
    }

    var session = activeSession() || createSessionRecord();

    /* parent node = the current end of the branch (the placeholder root on an empty session, always present) */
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

    /* Threshold check: when the estimated request input including this message exceeds COMPRESSION_THRESHOLD of the context
       window, insert a compression record before this message, compress the old context and then generate the reply from the
       compressed result */
    var summary = null;
    var est = estimateRequest(uNode.id, null);
    if (est.est > model.contextWindow * COMPRESSION_THRESHOLD) {
      summary = insertSummaryNode(parent);
    }

    session.leafId = aNode.id;
    session.updatedAt = now;
    /* automatic title: take the beginning of the first user message (image-only messages use the default image title placeholder) */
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

    SSC.UI.setSessions(state.sessions, state.activeSessionId); /* refresh the sidebar (title/updatedAt) */
    var sumHandle = null;
    if (summary) {
      sumHandle = SSC.UI.addSummary(null, { id: summary.id, count: countCompressedMessages(summary.id) });
    }
    SSC.UI.addMessage('user', text, { id: uNode.id, images: imgs.length ? imgs : null });
    SSC.UI.clearInput();
    var handle = SSC.UI.addMessage('assistant', null);
    setStreaming(true);

    if (summary) {
      /* compression phase: fill the compression record by streaming; once finalized, continue the reply stream with the (possibly empty) compressed result */
      beginStream(summary, compressionMessages(summary.parentId), sumHandle, rec, {
        onSettled: function (stopped, errText) {
          if (stopped) {
            SSC.UI.showWarning('warnCompressionInterrupted');
            /* Finalize the placeholder assistant as interrupted and persist it (so a reload shows the same state as the live view).
              The error text is resolved in the language of that moment and persisted with the node (it is historical record and stays
              as-is after a language switch) */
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
    refreshContextInfo(); /* the in-flight request has usually not reported usage yet → generally shown as an estimate */
  };

  /**
   * Stop generation: abort the current stream (content received so far is kept; finalizeStream wraps up as stopped).
   * @returns {void}
   */
  App.stop = function () {
    if (!state.streaming || !state.abort) return;
    state.stopRequested = true;
    state.abort.abort();
  };

  /* ---------- Session management ---------- */

  /**
   * Create and switch to a new session: create the session record (with a placeholder root) and clear the message area and input box.
   * Not executed while generating; when edit mode has unsent changes, a confirmation is shown first.
   * @returns {void}
   */
  App.newSession = function () {
    if (state.streaming || importBusy) return;
    if (!confirmDiscardEditing()) return;
    createSessionRecord();
    SSC.UI.setSessions(state.sessions, state.activeSessionId);
    SSC.UI.clearMessages();
    SSC.UI.clearLock(); /* a new session is not encrypted: hide any leftover lock screen panel */
    SSC.UI.clearInput();
    refreshContextInfo(); /* an empty session has no assistant reply → hide the context usage indicator */
    SSC.UI.focusInput();
  };

  /**
   * Switch to the given session: update the active pointer (including localStorage) and re-render.
   * When the target session is encrypted and locked, loadActiveSession shows the lock screen (it can only really be loaded after the
   * password is entered).
   * Not executed while generating, when the target is already the current session, or when edit-mode changes are explicitly discarded.
   * @param {string} id target session id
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
   * Delete the given session (including all its messages and checkpoints, persisted in a single transaction).
   * If the session list becomes empty afterwards, a new session is created and made active automatically; if the deleted session was
   * the active one, the most recently updated session is activated.
   * Not executed while generating; a confirmation is shown before deleting (with an extra note about losing changes when it is the
   * active session in edit mode).
   * @param {string} id target session id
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
      createSessionRecord(); /* same as before: after deleting everything, create a new session and make it active (the pointer is written to localStorage inside) */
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
    syncUnlockUI(); /* if the deleted session was unlocked, its memory key was already released in Store.deleteSession */
    if (recreated) {
      SSC.UI.clearMessages();
      SSC.UI.clearLock(); /* a new session is not encrypted: hide any leftover lock screen panel */
      SSC.UI.clearInput();
      refreshContextInfo(); /* empty session → hide the context usage indicator */
      SSC.UI.focusInput();
    } else if (wasActive) {
      loadActiveSession(); /* the context usage indicator refreshes with the internal re-render */
    }
  };

  /**
   * Create a session + placeholder root (memory and disk) and make it the active session; does not touch the UI.
   * @returns {object} the new session record (already written into state.sessions / state.activeSessionId / state.activeCache)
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

  /* ---------- Session encryption (per-record encryption; keys live in memory, see the header note in store.js) ---------- */

  /**
   * Session display name: encrypted and unlocked → the decrypted title (falling back to the passcode when there is no title);
   * encrypted and locked → the passcode (or the default "Encrypted session" text when no passcode is set, so the locked state never
   * leaks the title); not encrypted → the title (or the default "New session" text).
   * Shared by the sidebar and the delete confirmation.
   * @param {object|null} s session record
   * @returns {string} display name (never empty)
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
   * Sync the set of currently unlocked session ids to the UI (the sidebar's three-state lock icon depends on it);
   * called after encrypt / unlock / re-key / remove password / re-lock / delete session / startup.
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
   * Replace the record with the same id in state.sessions with the updated session record returned by Store (after encrypt / re-key /
   * remove password).
   * @param {object} updated updated session record (including the encryption fields)
   * @returns {void} ignored when the id does not exist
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
   * Re-lock (restore the encrypted state) the given session: releasing the memory key is all it takes (every write while unlocked was
   * already sealed to disk, so the on-disk data is unchanged) and the session returns to the "encrypted but locked" state from before
   * unlocking; if it is the active session, the main area shows the lock screen, the in-memory plaintext cache (activeCache) is
   * cleared, and the decrypted title of the in-memory session record is emptied as well (consistent with the record rules after
   * startup).
   * Shared by the sidebar lock icon and the menu item "restore encryption".
   * Not executed while generating (so that streaming checkpoints never reach disk as plaintext after the key is released); when the
   * active session is in edit mode, discarding the changes is confirmed first.
   * @param {string} id target session id
   * @returns {void} not executed when the session is missing / not an unlocked encrypted session / generating / importing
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
    SSC.DB.lockSession(id); /* only release the memory key; the on-disk data is unchanged */
    s.title = ''; /* the in-memory record keeps no decrypted title: consistent with the title-clearing rule for locked encrypted sessions after startup */
    syncUnlockUI(); /* refresh the unlocked set first so setSessions renders the new lock icon state */
    SSC.UI.setSessions(state.sessions, state.activeSessionId);
    if (id === state.activeSessionId) loadActiveSession(); /* show the lock screen; activeCache is reset to empty (in-memory plaintext released) */
  }

  /**
   * Sidebar lock icon entry point, branching on the session encryption state:
   * - not encrypted: switch the active session first if necessary (confirming in edit mode), then open the "set password" modal;
   * - encrypted and locked: switch the active session (the lock screen appears in the main area; enter the password there); if it
   *   already is the active session, the lock screen is already showing;
   * - encrypted and unlocked: re-lock (release the memory key, restoring the encrypted state from before unlocking).
   * Not executed while generating (encrypt / re-key / re-lock are mutually exclusive with streaming writes).
   * @param {string} id target session id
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
      if (id !== state.activeSessionId) App.switchSession(id); /* after switching, loadActiveSession shows the lock screen */
      return;
    }
    if (state.streaming) return;

    if (s.encrypted) {
      relock(id); /* already unlocked: a click re-locks it (restores the encrypted state) */
      return;
    }
    if (!SSC.Crypto.supported()) {
      SSC.UI.showWarning('warnNoCrypto');
      return;
    }
    if (id !== state.activeSessionId) {
      /* switch to the target session first, then encrypt (in edit mode, confirm discarding unsent changes first) */
      if (!confirmDiscardEditing()) return;
      state.activeSessionId = id;
      saveActiveSession();
      SSC.UI.setSessions(state.sessions, state.activeSessionId);
      loadActiveSession();
    }
    SSC.UI.openLockModal('encrypt', s.encCode || '');
  };

  /**
   * Menu item "restore encryption": re-lock (restore the encrypted state) the given unlocked session; behaves exactly like clicking the
   * sidebar lock icon.
   * @param {string} id target session id
   * @returns {void}
   */
  App.relockSession = function (id) {
    relock(id);
  };

  /**
   * Open the "manage encryption" modal (change password / passcode / remove password) for the given session: menu item entry, effective
   * only for unlocked encrypted sessions.
   * @param {string} id target session id
   * @returns {void} not executed when the session is missing / not an unlocked encrypted session / generating / importing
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
   * Lock screen password submission: when the password is correct, load the session (including reconciling its leftover checkpoints) and
   * hide the lock screen; on failure show an inline hint in the panel without changing any data. The password is kept verbatim (not
   * trimmed).
   * @param {string} password password entered by the user (non-empty)
   * @returns {void} returns silently when the active session is missing / not encrypted
   */
  App.unlockSubmit = function (password) {
    var s = activeSession();
    if (!s || !s.encrypted || !password || state.dbBroken) return;
    SSC.DB.unlockSession(s.id, password)
      .then(function (ok) {
        if (ok) {
          SSC.UI.setLockError(null);
          /* after a successful unlock, refresh the session record (the title is now opened; legacy plaintext titles are migrated automatically), then render and load */
          return SSC.DB.getSession(s.id).then(function (fresh) {
            if (fresh) replaceSessionRecord(fresh);
            syncUnlockUI(); /* refresh the unlocked set first so setSessions renders the new lock icon state */
            SSC.UI.setSessions(state.sessions, state.activeSessionId);
            /* after unlocking, reconcile first (the session's leftover streaming checkpoints can now be unsealed and materialized), then load the session */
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
   * Encryption modal submission: mode 'encrypt' sets a password for a plaintext session (derive key + encrypt record by record; the session
   * is unlocked right away); mode 'manage' changes the password of an unlocked session (re-encrypt) and updates the passcode.
   * Password too short / the two entries do not match → inline error in the modal and stay; on success refresh the sidebar state and close
   * the modal.
   * @param {string} mode 'encrypt' | 'manage' (the modal mode currently shown in the UI)
   * @param {object} data { password: string, confirm: string, code: string } (all trimmed, except the password — see below)
   * @returns {void} returns silently without an active session or when dbBroken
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
    if (mode === 'manage' && !s.encrypted) return; /* defensive: manage mode only applies to encrypted sessions */
    var op = mode === 'encrypt' ? SSC.DB.encryptSession(s.id, pw, data.code)
      : SSC.DB.rekeySession(s.id, pw, data.code);
    op.then(function (updated) {
      replaceSessionRecord(updated);
      SSC.UI.closeLockModal();
      syncUnlockUI(); /* refresh the unlocked set first so setSessions renders the new lock icon state */
      SSC.UI.setSessions(state.sessions, state.activeSessionId);
      /* the in-memory activeCache is unchanged (still plaintext nodes): every subsequent write path seals to disk automatically, so the unlocked state takes effect immediately */
    }).catch(function (e) {
      console.warn('[ssc] 加密操作失败：', e);
      SSC.UI.setLockModalError('warnLockFailed');
    });
  };

  /**
   * Remove the active session's password (decrypt back to plaintext after confirmation): on success refresh the sidebar and close the
   * modal; on failure show a warning.
   * Only effective for unlocked encrypted sessions (without the key nothing can be decrypted).
   * @returns {void} not executed when there is no active encrypted session / the user cancels the confirmation
   */
  App.removeLock = function () {
    var s = activeSession();
    if (!s || !s.encrypted || !SSC.DB.isUnlocked(s.id)) return;
    if (!window.confirm(SSC.I18n.t('confirmRemoveLock'))) return;
    SSC.DB.decryptSession(s.id)
      .then(function (updated) {
        replaceSessionRecord(updated);
        SSC.UI.closeLockModal();
        syncUnlockUI(); /* refresh the unlocked set first so setSessions renders the new lock icon state */
        SSC.UI.setSessions(state.sessions, state.activeSessionId);
      })
      .catch(function (e) {
        console.warn('[ssc] 移除密码失败：', e);
        SSC.UI.showWarning('warnLockFailed');
      });
  };

  /**
   * Close the session encryption modal (cancel / × / backdrop click; no data was changed).
   * @returns {void}
   */
  App.closeLockModal = function () {
    SSC.UI.closeLockModal();
  };

  /* ---------- Session import / export (SSC.Transfer handles file packaging and ID decoupling; this layer handles orchestration and persistence) ---------- */

  var importBusy = false;  /* import in progress (blocks re-entry and concurrent session-structure operations) */
  var importCtx = null;    /* import context: { queue: Array<object>, idx: number, imported: Array<string>, waiter: {resolve, reject}|null } */

  /**
   * Export the given session: raw read (read the ciphertext directly while locked, no decryption) → package → trigger download.
   * Failures (missing session / inconsistent shape etc.) show a warning; exporting never modifies any data.
   * @param {string} id target session id
   * @param {string} name display name used for the file name (title / passcode; the UI layer already falls back to the default text)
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
   * Import the chosen export file: parse/validate → write session by session in file order; plaintext sessions are written directly;
   * encrypted sessions get a password prompt one by one, and once decryption and validation succeed they are written (as plaintext)
   * under new local IDs and then re-encrypted with a new salt through the existing encryptSession path (so they are unlocked after
   * import).
   * A wrong password keeps the modal open for retries; cancel / write failure / parse failure all stop the import (sessions imported
   * successfully so far are kept).
   * On success the active pointer switches to the first imported session and the view is re-rendered.
   * While a message is being edited, unsent changes are confirmed first (they cannot survive the switch to the imported session).
   * @param {File} file export file chosen by the user
   * @returns {void}
   */
  App.importFile = function (file) {
    if (!file || importBusy || state.streaming || state.dbBroken) return;
    /* the imported sessions replace the current view (the active pointer moves to the first imported one), so unsent edits are lost:
       confirm before reading the file, same rule as switching sessions */
    if (!confirmDiscardEditing()) return;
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
   * Import one bundle at a time: take the current bundle, write plaintext bundles directly, and for encrypted ones wait for the password
   * modal (importCtx.waiter is settled by importPasswordSubmit / importCancel); wrap up when finished or at the end of the queue.
   * @returns {void} returns immediately when importCtx is empty (already aborted)
   */
  function importNext() {
    if (!importCtx) return;
    if (importCtx.idx >= importCtx.queue.length) { finishImport(); return; }
    var b = importCtx.queue[importCtx.idx];
    if (b.encrypted) {
      SSC.UI.openImportModal();
      new Promise(function (resolve, reject) {
        /* wait for the modal to submit or cancel; on a wrong password the waiter is kept so the user can retry */
        importCtx.waiter = { resolve: resolve, reject: reject };
      }).then(function (r) {
        if (!importCtx) return; /* the import was aborted while the modal was open: ignore the late settlement */
        if (r.aborted) { finishImport(); return; }
        importWrite(b, r.password, r.dec);
      }).catch(function () { /* abort path: it never rejects into here, swallow defensively */ });
    } else {
      importWrite(b, null, null);
    }
  }

  /**
   * Write a single bundle (plaintext or already decrypted): new local IDs + tree pointer remapping → persist in a single transaction
   * (encrypted sessions are then re-encrypted via encryptSession); on success advance the queue, on failure stop the import and warn.
   * @param {object} b bundle validated by parseFile
   * @param {string|null} password password of an encrypted bundle (null for plaintext)
   * @param {object|null} dec decryption result { title, nodes } (null for a plaintext bundle)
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
      importCtx = null; /* stop the import; sessions already written are kept */
      importBusy = false;
      SSC.UI.closeImportModal();
      SSC.UI.showWarning('importFailed');
      if (imported.length) activateFirstImported(imported[0]);
    });
  }

  /**
   * Wrap up the import (called after full success or an abort): when sessions were imported successfully, switch the active pointer to the
   * first imported session, refresh the sidebar and the unlocked state and re-render; then reset importBusy/importCtx and close the modal.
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
   * Switch the active pointer to the given session and re-render (used when wrapping up a successful import).
   * @param {string} id target session id (must be in state.sessions)
   * @returns {void}
   */
  function activateFirstImported(id) {
    state.activeSessionId = id;
    saveActiveSession();
    syncUnlockUI(); /* refresh the unlocked set first (imported encrypted sessions are already unlocked) so setSessions renders the new state */
    SSC.UI.setSessions(state.sessions, state.activeSessionId);
    loadActiveSession();
  }

  /**
   * Persist a single bundle under new local IDs (including the root placeholder; modelId is always emptied — local model references do not
   * cross instances), and advance the in-memory session list state.sessions.
   * Encrypted bundle: decryption result dec.nodes corresponds index-by-index to b.messages, and the internal IDs of the export source embedded
   * in the records are remapped through two hops "internal ID → file temporary ID → new local ID" for the tree pointers (consistency was
   * already validated in decryptBundle); plaintext bundle: the record ID is the file temporary ID, so one hop suffices.
   * @param {object} b bundle validated by parseFile
   * @param {string|null} password password of an encrypted bundle (null for plaintext)
   * @param {object|null} dec decryption result { title, nodes } (non-null for encrypted bundles; null for plaintext bundles)
   * @returns {Promise<object>} the session record advanced in memory (for encrypted sessions, the opened record returned by encryptSession)
   * @throws rejects on a disk write failure / encryption failure
   */
  function writeBundle(b, password, dec) {
    var sid = SSC.DB.newId('s');
    var idMap = {};
    b.messages.forEach(function (m) { idMap[m.id] = SSC.DB.newId('n'); }); /* new local message ids (temporary ID → local ID) */
    /* IDs that appear inside records → file temporary IDs (encrypted bundle: internal ID of the decrypted record → temporary ID of the corresponding entry; plaintext bundle: identity) */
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
        /* after the plaintext write, re-encrypt with a new salt (reusing the existing encryption path; the session is unlocked on success) */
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
   * Normalize to a non-negative finite number (nullable token count / timing fields). Same rules as transfer.js.
   * @param {*} v any value
   * @returns {number|null}
   */
  function numOrNull(v) {
    return (typeof v === 'number' && isFinite(v) && v >= 0) ? v : null;
  }

  /**
   * Import modal submission: decrypt and validate the current target bundle with the password (sentinel + record by record).
   * Success: resolve the waiter and close the modal (importWrite then persists);
   * wrong password: inline error in the modal and stay (the waiter is kept so it can be retried);
   * any other failure (corrupted data / invalid encryption material etc.): stop the import and warn.
   * @param {string} password password entered by the user (verbatim, not trimmed — same convention as the unlock path)
   * @returns {void} returns silently when there is no pending modal / no target bundle
   */
  App.importPasswordSubmit = function (password) {
    if (!importBusy || !importCtx || !importCtx.waiter) return;
    var b = importCtx.queue[importCtx.idx];
    if (!b || !b.encrypted) return;
    var waiter = importCtx.waiter;
    importCtx.waiter = null; /* re-entry guard: a retry is driven by the next submit */
    SSC.Transfer.decryptBundle(b, password).then(function (dec) {
      importCtx.waiter = null; /* success path: the waiter has been settled */
      SSC.UI.closeImportModal();
      waiter.resolve({ password: password, dec: dec });
    }).catch(function (e) {
      if (e && e.code === 'badPassword') {
        importCtx.waiter = { resolve: waiter.resolve, reject: waiter.reject }; /* keep waiting, so it can be retried */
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
   * Import modal cancel (cancel button / "×" / backdrop click): stop the import (sessions already imported are kept).
   * @returns {void} returns silently when there is no pending modal
   */
  App.importCancel = function () {
    if (!importBusy || !importCtx || !importCtx.waiter) return;
    var waiter = importCtx.waiter;
    importCtx.waiter = null;
    waiter.resolve({ aborted: true }); /* the then handler of importNext sees aborted and goes to finishImport */
  };

  /* ---------- Fork and branch switching (data-layer entry points, preparing the fork UI) ---------- */

  /**
   * Fork the target node: create a new version node under its parent and generate again from there.
   * - Target is a user node: non-empty editedText/editedImages means an "edit fork", otherwise fork as-is; then automatically attach a new
   *   assistant and start streaming.
   * - Target is an assistant node: regenerate as-is (a new sibling node).
   * The old branch is fully preserved and can be restored via switchBranch. Compression records (summary) cannot be fork targets.
   * If the estimated request input of the new branch exceeds the context-compression threshold, a compression record is inserted before
   * the new node to compress the old context before streaming (same as send).
   * Returns silently while generating / without a session / without a model / when the target is missing or is root/summary / when the
   * parent node is missing;
   * when the request (including history) contains images while the current model does not support image input, a warning is shown and the
   * fork is refused (same guard rules as send).
   * @param {string} nodeId fork target (must not be root or summary)
   * @param {string|null} editedText edited text (user nodes only; null = inherit the original content)
   * @param {Array<string>|null} editedImages edited image list (user nodes only; null = inherit the original images)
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

    /* Image capability guard (same as send): new-branch request = history up to the target's parent + the target's own images
       (non-empty editedImages takes the new images, otherwise the original ones are inherited); images present while image input is
       disabled → refuse */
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

    /* threshold check: same as send — when the estimated request input of the new branch exceeds the threshold, insert a compression record before the new node */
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
      /* compression phase: fill the compression record by streaming; once finalized, continue the reply stream with the (possibly empty) compressed result */
      beginStream(summary, compressionMessages(summary.parentId), sumHandle, rec, {
        onSettled: function (stopped, errText) {
          if (stopped) {
            SSC.UI.showWarning('warnCompressionInterrupted');
            /* Finalize the placeholder bubble as interrupted and persist it (so a reload shows the same state as the live view).
              The error text is resolved in the language of that moment and persisted with the node (it is historical record and stays
              as-is after a language switch) */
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
   * Switch to the history branch ending at nodeId (any node can head a branch, including the end of an old branch):
   * update leafId (and persist it) and re-render the branch path.
   * Edit mode: the message being edited must stay on the target branch — when it does not (the common case when switching to another
   * version, since the version switcher lives on the fork itself), unsent changes are confirmed first (confirmDiscardEditing wording) and
   * then edit mode is left, so the highlight, the veil and the input box can never keep pointing at a message that is no longer rendered;
   * when nothing was changed edit mode is left silently. Editing a message that stays on the target branch keeps edit mode untouched.
   * Not executed while generating, when the target is root, when it is already the end of the current branch, or when discarding the
   * pending edits was declined.
   * @param {string} nodeId branch head node id
   * @returns {void}
   */
  App.switchBranch = function (nodeId) {
    if (state.streaming) return;
    var session = activeSession();
    if (!session) return;
    var n = state.activeCache.get(nodeId);
    if (!n || n.role === 'root' || nodeId === session.leafId) return;
    /* the message being edited leaves the target branch → it can no longer be highlighted, so the edit state has to go with it */
    if (state.editingNode && !isOnBranchPath(state.editingNode, nodeId)) {
      if (editingChangesPending() && !window.confirm(SSC.I18n.t('confirmDiscardEditing'))) return;
      clearEditing();
    }
    session.leafId = nodeId;
    persistOp(SSC.DB.setLeaf(session));
    renderBranch(session);
  };

  /* ---------- Editing historical messages (in-memory state only, never persisted) ---------- */

  /**
   * Enter the edit state for a user message: highlight the bubble + pre-fill the input box with the original text + pre-fill the attachment
   * strip with the original images.
   * Only user nodes can be edited; when another message is already being edited and the input box has changes, a confirmation is shown
   * first.
   * Not executed while generating, without a session, when the target is missing, or when re-editing the same message.
   * @param {string} nodeId id of the user message node to edit
   * @returns {void}
   */
  App.startEdit = function (nodeId) {
    if (state.streaming) return;
    var session = activeSession();
    if (!session) return;
    var n = state.activeCache.get(nodeId);
    if (!n || n.role !== 'user' || state.editingNode === nodeId) return;

    /* another message is already being edited and the input box has changes: confirm discarding first */
    if (state.editingNode && inputDiffersFrom(state.activeCache.get(state.editingNode))) {
      if (!window.confirm(SSC.I18n.t('confirmSwitchEdit'))) return;
    }

    state.editingNode = nodeId;
    SSC.UI.setEditing(nodeId);
    SSC.UI.setInputText(n.content);
    SSC.UI.setPendingImages(n.images || []); /* pre-fill the original message images (can be deleted/added in the attachment strip) */
    SSC.UI.focusInput();
  };

  /**
   * Cancel editing a historical message: leave edit mode and clear the input box (including pending images).
   * If the input content differs from the original (either text or images), a confirmation is shown first; after confirming, the changes
   * are discarded and edit mode is left; when nothing changed it leaves directly.
   * Returns immediately when not in edit mode.
   * @returns {void}
   */
  App.cancelEdit = function () {
    if (!state.editingNode) return;
    if (inputDiffersFrom(state.activeCache.get(state.editingNode))) {
      if (!window.confirm(SSC.I18n.t('confirmCancelEdit'))) return;
    }
    clearEditing();
  };

  /**
   * Switch to a version (fork node): jump to the newest branch end in that version's subtree (delegates to switchBranch, which also
   * handles leaving edit mode when the edited message does not stay on the target branch).
   * @param {string} nodeId fork version node id (must not be root)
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
   * Id of the newest branch end in a subtree (among nodes without children, the one with the largest createdAt; DFS over activeCache).
   * @param {string} rootId root node id of the subtree
   * @returns {string|null} branch end node id; null when the subtree is empty or missing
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
   * Delete a fork version: remove the chosen version node and its whole subtree (that version's message plus every
   * message after it) in one atomic step, after a confirmation dialog (the deletion is irreversible). The currently
   * shown version is never deleted — it lies on the current branch path and deleting it would dangle the leafId
   * chain — so the session record and the visible branch never change; only the version bar is re-rendered.
   * Does nothing while generating (an in-flight stream may write into the subtree).
   * @param {string} nodeId id of the version node to delete (a sibling version under some fork point)
   * @returns {void}
   */
  App.deleteVersion = function (nodeId) {
    if (state.streaming) return;
    var session = activeSession();
    if (!session) return;
    var n = state.activeCache.get(nodeId);
    if (!n || n.role === 'root') return;
    var parent = state.activeCache.get(n.parentId);
    if (!parent) return;
    /* defensive: the currently shown version (on the current branch path) can never be deleted; the UI already hides
       its delete button */
    if (isOnBranchPath(nodeId, session.leafId)) return;
    if (!window.confirm(SSC.I18n.t('confirmDeleteVersion', [versionPreview(n)]))) return;

    var doomed = collectSubtree(nodeId);
    var idx = parent.children.indexOf(nodeId);
    if (idx !== -1) parent.children.splice(idx, 1);
    /* drop the deleted nodes from the in-memory cache (the editing target can never be inside the deleted subtree:
       it is always on the current branch path) */
    for (var i = 0; i < doomed.length; i++) state.activeCache.delete(doomed[i].id);

    persistOp(SSC.DB.deleteBranch(doomed, parent));
    renderBranch(session);
  };

  /**
   * Collect a subtree (the node itself plus every descendant) from the active session cache.
   * @param {string} rootId subtree root node id
   * @returns {Array<object>} array of nodes (subtree root first, DFS order)
   */
  function collectSubtree(rootId) {
    var out = [];
    var stack = [rootId];
    while (stack.length) {
      var id = stack.pop();
      var n = state.activeCache.get(id);
      if (!n) continue;
      out.push(n);
      for (var i = 0; i < n.children.length; i++) stack.push(n.children[i]);
    }
    return out;
  }

  /**
   * Clear edit mode: remove the highlight and clear the input box (as if the edit button had never been clicked). Returns immediately when
   * not in edit mode.
   * @returns {void}
   */
  function clearEditing() {
    if (!state.editingNode) return;
    state.editingNode = null;
    SSC.UI.setEditing(null);
    SSC.UI.clearInput();
  }

  /**
   * Whether two image lists differ (different lengths or any data URL differs; null is treated as an empty list).
   * @param {Array<string>|null} a original image list
   * @param {Array<string>|null} b new image list
   * @returns {boolean} true = they differ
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
   * Confirmation before an operation that would discard changes in edit mode (new session / switch session etc.):
   * not in edit mode → allowed directly; in edit mode → confirmation, after which edit mode is cleared.
   * @returns {boolean} whether to continue (true = proceed)
   */
  function confirmDiscardEditing() {
    if (!state.editingNode) return true;
    if (!window.confirm(SSC.I18n.t('confirmDiscardEditing'))) return false;
    clearEditing();
    return true;
  }

  /**
   * Whether the message being edited currently holds unsent changes (input text or pending images differ from that message).
   * @returns {boolean} true = there are changes that would be lost by leaving edit mode; false = not in edit mode, the target is
   *   missing (defensive) or nothing was changed
   */
  function editingChangesPending() {
    if (!state.editingNode) return false;
    return inputDiffersFrom(state.activeCache.get(state.editingNode));
  }

  /**
   * Whether the input box (text + pending images) differs from the given message, i.e. whether the unsent edits of that message would
   * be lost by leaving its edit mode. Single source of truth for that comparison (cancel edit / switch edit target / switch branch /
   * send-as-fork all use it); the text side is compared against the trimmed content, matching what App.send submits.
   * @param {object|null|undefined} n message node to compare with; a missing node means there is nothing to compare (never differs)
   * @param {Array<string>|undefined} pendingImages image list to compare; defaults to the current attachment strip (pass the list
   *   already taken by App.send, which has cleared the strip by then)
   * @returns {boolean} true = the input box holds something that differs from that message
   */
  function inputDiffersFrom(n, pendingImages) {
    if (!n) return false;
    var imgs = pendingImages === undefined ? SSC.UI.getPendingImages() : pendingImages;
    return SSC.UI.getInputText() !== trim(n.content) || imagesDiffer(n.images, imgs);
  }

  /* ---------- Model management ---------- */

  /**
   * Switch the current active model (without checking generation): update the pointer (including localStorage) and refresh the header
   * dropdown.
   * @param {string} id target model id; returns silently when it does not exist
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
    refreshContextInfo(); /* the context window size follows the model */
    syncModelImageSupportUI(); /* the image input capability follows the model */
  };

  /**
   * Open the model management modal (not opened while generating).
   * @returns {void}
   */
  App.openModelManager = function () {
    if (state.streaming) return;
    SSC.UI.openModelManager(state.models, state.activeModelId);
  };

  /**
   * Show the "add model" form inside the model management modal.
   * @returns {void}
   */
  App.showAddModelForm = function () {
    SSC.UI.showModelForm(null);
  };

  /**
   * Show the edit form of the given model inside the model management modal; returns silently when the id does not exist.
   * @param {string} id model id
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
   * Add a model config (model management modal form submit): persist it, make it the active model and refresh the modal list.
   * @param {object} data form values { label: string, endpoint: string, model: string, apiKey: string, contextWindow: string, supportsImages: string ('true' or ''), thinkingIntensity: string } (already trimmed; label may be an empty string)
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
    refreshContextInfo(); /* the active model / context window size has changed */
    syncModelImageSupportUI();
  };

  /**
   * Edit a model config (model management modal form submit): update memory and persistence and refresh the modal list; returns silently
   * when the id does not exist.
   * @param {string} id model id
   * @param {object} data form values { label: string, endpoint: string, model: string, apiKey: string, contextWindow: string, supportsImages: string ('true' or ''), thinkingIntensity: string } (already trimmed)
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
    refreshContextInfo(); /* the context window size may have changed */
    syncModelImageSupportUI();
  };

  /**
   * Delete a model config (with confirmation): when no models remain afterwards, close the modal and return to the settings page;
   * when the deleted model was the active one, the active pointer falls back to the first model.
   * @param {string} id model id; returns silently when it does not exist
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
    refreshContextInfo(); /* the active model may have fallen back, so the context window size changed with it */
    syncModelImageSupportUI(); /* the active model may have fallen back, so the image input capability changed with it */
  };

  /**
   * Close the model management modal.
   * @returns {void}
   */
  App.closeModelManager = function () {
    SSC.UI.closeModelManager();
  };

  /**
   * Return from the form to the model list inside the model management modal.
   * @returns {void}
   */
  App.backToModelList = function () {
    SSC.UI.openModelManager(state.models, state.activeModelId);
  };

  /* ---------- Theme (light / dark) ---------- */

  var THEME_KEY = 'ssc.theme';

  /**
   * Read the saved explicit theme preference (localStorage).
   * @returns {string|null} 'light' or 'dark'; null when not saved or reading fails (meaning follow the system)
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
   * Apply the theme to <html>: set data-theme="dark" for 'dark', remove it otherwise (rendered as light).
   * @param {string} theme 'dark' or anything else (handled as light)
   * @returns {void}
   */
  function applyTheme(theme) {
    if (theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
  }

  /**
   * The currently effective theme = the saved explicit preference; when not saved, the system/browser preference (light by default
   * without matchMedia).
   * @returns {string} 'light' or 'dark'
   */
  function effectiveTheme() {
    var t = savedTheme();
    if (t) return t;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  /**
   * Register the system theme change listener: without an explicitly saved preference, follow system changes (the initial application is
   * done by the inline script in index.html).
   * @returns {void}
   */
  App.initTheme = function () {
    var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    if (!mq) return;
    var onChange = function (e) {
      if (!savedTheme()) applyTheme(e.matches ? 'dark' : 'light');
    };
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onChange); /* legacy browsers */
  };

  /**
   * Toggle the theme (switch to the opposite of the currently effective theme) and persist the explicit preference.
   * @returns {void}
   */
  App.toggleTheme = function () {
    var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try {
      window.localStorage.setItem(THEME_KEY, next);
    } catch (e) { /* private mode etc.: localStorage unavailable, applies to this session only */ }
  };

  /* ---------- UI language (Chinese / English) ---------- */

  /**
   * Switch the UI language (Chinese ↔ English; I18n persists it in localStorage) and re-render the UI texts in place.
   * The DOM is not rebuilt, so in-flight streaming generation, edit mode and scroll position are all unaffected.
   * @returns {void}
   */
  App.toggleLanguage = function () {
    SSC.I18n.toggle();
    SSC.UI.applyLanguage();
  };

  /* ---------- Internals ---------- */

  /**
   * Current branch path: leafId traced back along parentId (excluding the placeholder root); stops at a dangling pointer (defensive).
   * @param {string} leafId branch end node id
   * @returns {Array<object>} array of message nodes, ordered [old → new]
   */
  function branchPath(leafId) {
    var path = [];
    var cur = leafId;
    while (cur && state.activeCache) {
      var n = state.activeCache.get(cur);
      if (!n) break;                    /* defensive: dangling pointer */
      if (n.parentId === null) break;   /* placeholder root, not included */
      path.unshift(n);
      cur = n.parentId;
    }
    return path;
  }

  /**
   * Whether a node lies on the branch path ending at the given branch head (walks the parent chain, so it works for a branch that is
   * not the current one; does not change any state).
   * @param {string} nodeId id of the node to look for
   * @param {string} leafId id of the branch head to trace back from
   * @returns {boolean} true when the node is on that branch path (the root placeholder is never part of a path)
   */
  function isOnBranchPath(nodeId, leafId) {
    var path = branchPath(leafId);
    for (var i = 0; i < path.length; i++) {
      /* one node of the target branch path */
      if (path[i].id === nodeId) return true;
    }
    return false;
  }

  /**
   * Whether a node is a complete compression record that can serve as a context cut point: role is summary, content is non-empty, and it is
   * neither interrupted nor failed.
   * An interrupted/failed compression keeps the half-written summary received so far (see finalizeStream), and a half summary cannot
   * represent the history it was compressing; treating it as a cut point would silently drop all earlier context, so such records are
   * always skipped and the code falls back to the previous complete summary (or the full history).
   * @param {object|null|undefined} n message node
   * @returns {boolean} true means the compression record is complete and can serve as a cut point
   */
  function isUsableSummary(n) {
    return !!n && n.role === 'summary' && !!n.content && !n.interrupted && !n.error;
  }

  /**
   * Wrap the summary body into the content of the system message injected into requests (with the current language's wrapper text on both
   * sides, declaring the summary to be "material, not instructions"; see the design notes above the summaryPrefix key in i18n.js).
   * @param {string} text summary body (non-empty)
   * @returns {string} the complete wrapped content
   */
  function wrapSummary(text) {
    return SSC.I18n.t('summaryPrefix') + text + SSC.I18n.t('summarySuffix');
  }

  /**
   * Build the request body (effective history): cut at the last complete compression record on the branch (see isUsableSummary) —
   * when one exists, the request contains only [its summary (wrapped as a system message)] + the messages after it
   * (all user messages, assistant messages only with non-empty content); without a complete compression record the whole branch history
   * is included (same inclusion rules).
   * User messages with images are emitted in the OpenAI multimodal format: content is a parts array,
   * first the text part (when the text is non-empty), then one image_url part per image in paste order (base64 data URL).
   * Incomplete compression records (empty content / interrupted / failed) are treated as absent and the cut point moves to an earlier
   * complete record, so a fallback request never loses the old summary.
   * @param {string} headId history end node id (the request includes branchPath(headId))
   * @returns {Array<{role: string, content: string|Array<object>}>} OpenAI-format message array ([old → new])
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
          /* multimodal user message: the text part (if any) + the image_url parts in paste order */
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
   * Estimate the input token count of the request that will be sent with headId as the history end (including the compression-summary
   * cut), optionally with one extra user message appended.
   * Anchor optimization: when the effective history (after the last complete compression record) contains an assistant message that
   * reported inputTokens for the "current active model", the most recent one is taken as the baseline (its request history is a prefix of
   * the target request) and only the messages added after the anchor (including extra) are estimated;
   * without a usable anchor the whole request body is estimated from scratch (base 3 + 4 per message + content estimates).
   * @param {string} headId history end node id (the request includes the effective history of branchPath(headId))
   * @param {string|null} extra user message text appended at the end of the request; null = nothing appended
   * @returns {{ est: number, basis: string }} est = estimated input tokens; basis = 'anchor' (anchor baseline + delta) | 'full' (full-text estimate)
   */
  function estimateRequest(headId, extra) {
    var path = branchPath(headId);
    var sIdx = -1;
    /* cut point = the last complete compression record (consistent with buildRequestBody) */
    for (var i = 0; i < path.length; i++) {
      if (isUsableSummary(path[i])) sIdx = i;
    }
    var anchorIdx = -1;
    /* the anchor must also come from the current active model: inputTokens is produced by each provider's tokenizer, mixing models
       computes wrong numbers and cannot be compared against the current model's context window either (without an active model no
       anchor is set and the estimate falls back to the full text) */
    var am = activeModel();
    var anchorModelId = am ? am.id : null;
    /* the anchor must lie after the last compression record (otherwise its baseline history differs from the effective history and it is unusable) */
    for (i = path.length - 1; i > sIdx; i--) {
      if (path[i].role === 'assistant' && path[i].inputTokens != null &&
          path[i].modelId === anchorModelId) { anchorIdx = i; break; }
    }
    var est;
    var basis;
    if (anchorIdx !== -1) {
      est = path[anchorIdx].inputTokens;
      basis = 'anchor';
      /* the anchor's own request does not include its body: accumulate the delta starting at the anchor itself, with the same inclusion rules as buildRequestBody */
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
   * Insert a context-compression record node between parent and its last child (the new message awaiting a reply):
   * the new node becomes parent's last child and the former last child is reparented under it; both are written into activeCache
   * (not persisted; the caller commits).
   * @param {object} parent branch end node (the compression range ends here; its last child must be the new message awaiting a reply)
   * @returns {object|null} the created summary node; null when parent has no children or there is no active model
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
   * Build the context-compression request body: the effective history up to headId (including the old compression record wrapper) plus
   * a compression-instruction user message appended at the end.
   * @param {string} headId end node id of the history to compress
   * @returns {Array<{role: string, content: string|Array<object>}>} message array of the compression request (multimodal messages in the
   *   history have a parts array as content)
   */
  function compressionMessages(headId) {
    return buildRequestBody(headId).concat([{ role: 'user', content: SSC.I18n.t('compressionPrompt') }]);
  }

  /**
   * Count how many messages the request actually included before a given compression record (i.e. how many messages that record compressed
   * away, excluding the old compression record itself and its summary wrapper).
   * @param {string} headId branch path end node id (usually the compression record's own id, i.e. counting up to its parent)
   * @returns {number} number of included user / non-empty assistant messages
   */
  function countCompressedMessages(headId) {
    var path = branchPath(headId);
    path.pop(); /* exclude the end node itself (count the history up to its parent) */
    var cnt = 0;
    /* accumulate node by node; a complete old compression record restarts the count (its summary already covers earlier messages, consistent with the buildRequestBody cut rules) */
    path.forEach(function (n) {
      if (isUsableSummary(n)) { cnt = 0; return; }
      if (n.role === 'user' || (n.role === 'assistant' && n.content)) cnt += 1;
    });
    return cnt;
  }

  /**
   * Roughly estimate the token count of a single text: CJK characters (Han, kana, hangul, Chinese punctuation, radicals and full-width
   * forms) count 1 token each, other characters about 1 token per 4 characters (an empirical value for common BPE tokenizers; the error on
   * mixed text is limited and it is only a rough estimate).
   * BMP only: supplementary-plane Han characters (CJK extension B and later, represented as surrogate pairs) fall into "other characters"
   * and are slightly underestimated.
   * @param {string} text message content (null/undefined is treated as an empty string)
   * @returns {number} estimated token count (0 for an empty string)
   */
  function estimateTextTokens(text) {
    var s = String(text == null ? '' : text);
    if (!s.length) return 0;
    var m = s.match(/[\u2E80-\u2EFF\u2F00-\u2FDF\u3000-\u303F\u3040-\u30FF\u3130-\u318F\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g);
    var cjk = m ? m.length : 0; /* CJK-like characters: 1 token each */
    return cjk + Math.ceil((s.length - cjk) / 4); /* other characters: about 1 token per 4 characters */
  }

  /**
   * Roughly estimate the input token count of an OpenAI Chat Completions request body:
   * base 3 (fixed prompt wrapper) + 4 per message (role and separator overhead) + content estimates per message (including images).
   * @param {Array<{role: string, content: string|Array<object>}>} messages request message array (output of buildRequestBody:
   *   the content of a system summary message already contains the summary wrapper text and is counted as-is; multimodal messages have
   *   a parts array as content)
   * @returns {number} estimated input token count
   */
  function estimateRequestTokens(messages) {
    var total = 3;
    /* accumulate each message's overhead and content estimate one by one (multimodal content arrays are handed to estimateContentTokens) */
    messages.forEach(function (m) {
      total += 4 + estimateContentTokens(m.content);
    });
    return total;
  }

  /**
   * Estimate the token count of a single message content: strings are estimated as text (estimateTextTokens);
   * for a multimodal content parts array, all text parts are summed and each image_url counts as EST_IMAGE_TOKENS.
   * @param {string|Array<object>|*} content message content (OpenAI format: a string or a content parts array)
   * @returns {number} estimated token count (0 for empty content / invalid input)
   */
  function estimateContentTokens(content) {
    if (typeof content === 'string') return estimateTextTokens(content);
    if (!Array.isArray(content)) return 0;
    var n = 0;
    content.forEach(function (p) {
      if (!p) return;
      /* image parts use a fixed rough value; text parts are estimated as text */
      if (p.type === 'image_url') n += EST_IMAGE_TOKENS;
      else if (p.type === 'text' && typeof p.text === 'string') n += estimateTextTokens(p.text);
    });
    return n;
  }

  /**
   * Compute the context window usage of the current session (based on the last assistant reply of the current branch).
   * "Used" = the input tokens + output tokens of the last round: the output is part of the next request's input,
   * so after a round the context occupancy should be their sum (the user message to be sent next is not counted yet).
   * Value priority:
   * 1. The last complete compression record appears after the last assistant reply, i.e. there is no assistant reply after that
   *    compression record (this only happens when the branch head is switched to the summary node or to the user message right
   *    after the summary, see App.switchBranch)
   *    → the next request is based on the truncated context, so it is estimated accordingly (estimated=true);
   * 2. The last reply was generated by the current active model and the API reported inputTokens → input takes the reported value,
   *    and output preferably takes the reported outputTokens (exact, estimated=false); when outputTokens is missing, the output part
   *    is estimated from the reply text (estimated=true, basis='mixed');
   * 3. Otherwise estimate the next request's input with the last reply as the history end (already including that round's output): use the
   *    most recent reply with usage reported by the "current model" within the effective history (after the last complete compression
   *    record) as the anchor for the delta (see estimateRequest); without a usable anchor, estimate the whole request body from scratch.
   * @returns {object|null} { percent: number usage percentage (may exceed 100), used: number used tokens
   *   (last round input + output),
   *   window: number context window size, estimated: boolean whether the value is an estimate,
   *   basis: 'anchor'|'full'|'mixed' estimation basis (only meaningful when estimated=true: anchor=anchor+delta, full=full-text estimate,
   *   mixed=input reported by the API + output estimated from text),
   *   hasSummary: boolean whether the current branch contains a complete compression record usable as a cut point };
   *   returns null without an active model or when the current branch has no assistant reply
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
      /* no assistant reply after the compression record yet: the next request is estimated from the truncated context */
      var r = estimateRequest(session.leafId, null);
      return { percent: r.est / win * 100, used: r.est, window: win, estimated: true, basis: r.basis, hasSummary: true };
    }
    /* the reported value must come from the current active model: tokenizer counts from another model cannot be compared with the current model's window, so fall back to an estimate */
    if (last.inputTokens != null && last.modelId === model.id) {
      /* when output was not reported, estimate it from the reply text (exact input + estimated output → estimated=true, basis='mixed') */
      var used = last.inputTokens +
        (last.outputTokens != null ? last.outputTokens : estimateTextTokens(last.content));
      return { percent: used / win * 100, used: used, window: win,
        estimated: last.outputTokens == null,
        basis: last.outputTokens == null ? 'mixed' : undefined, hasSummary: hasSummary };
    }
    /* estimate the next request's input with the last reply as the history end (including that round's output, see estimateRequest) */
    var r2 = estimateRequest(last.id, null);
    return { percent: r2.est / win * 100, used: r2.est, window: win, estimated: true, basis: r2.basis, hasSummary: hasSummary };
  }

  /**
   * Refresh the context window usage indicator below the input area (computed from the current session + current model; the indicator is
   * hidden when the result is null).
   * @returns {void}
   */
  function refreshContextInfo() {
    SSC.UI.setContextUsage(contextUsageInfo());
  }

  /**
   * Compute the fork version switcher options of a node: when the parent has more than one child (a fork happened),
   * return the version list (sorted by creation time ascending, the current node marked active); otherwise return null.
   * @param {object} n message node
   * @returns {Array<{id: string, createdAt: number, active: boolean, preview: string}>|null} version list or null
   */
  function versionsFor(n) {
    if (!n.parentId) return null;
    var p = state.activeCache.get(n.parentId);
    if (!p || p.children.length <= 1) return null;
    /* all children of the parent are the versions, sorted by creation time ascending */
    return p.children
      .map(function (cid) {
        var c = state.activeCache.get(cid);
        /* preview: one-line content snippet shown in the version management panel */
        return { id: cid, createdAt: c ? c.createdAt : 0, active: cid === n.id, preview: versionPreview(c) };
      })
      .sort(function (a, b) { return a.createdAt - b.createdAt; });
  }

  /**
   * Build a one-line content preview of a message node for the version management panel: whitespace collapsed, truncated
   * to VERSION_PREVIEW_LEN characters with an ellipsis; empty content falls back to a localized "(empty)" placeholder.
   * @param {object|null|undefined} n message node
   * @returns {string} preview text (never empty)
   */
  function versionPreview(n) {
    var text = n && typeof n.content === 'string' ? n.content.replace(/\s+/g, ' ').trim() : '';
    if (!text) return SSC.I18n.t('versionPreviewEmpty');
    return text.length > VERSION_PREVIEW_LEN ? text.slice(0, VERSION_PREVIEW_LEN) + '…' : text;
  }

  /**
   * Render the current branch into the UI (startup / session switch / branch switch / after forking); returns the per-node UI handles.
   * Fork nodes (a parent with several children) carry a version switcher; the edit highlight is restored after re-rendering.
   * @param {object|null} session session record (its leafId decides the branch); null only clears the message area
   * @param {string|null} pendingLeafId id of the assistant node about to stream: its empty bubble is not finalized (no "no content
   *   received" placeholder), matching how a normal new send hides the bubble until the first body character appears.
   * @param {string|null} pendingSummaryId id of the compression record about to stream: rendered in streaming state ("compressing
   *   context…").
   * @returns {{ handles: Array<object>, byId: object<string, object> }} handles are the per-node UI handles (in branch path order),
   *   byId indexes the same handles by node id
   */
  function renderBranch(session, pendingLeafId, pendingSummaryId) {
    var handles = [];
    var byId = {};
    SSC.UI.clearMessages();
    if (!session) {
      refreshContextInfo(); /* no session → hide the context usage indicator */
      return { handles: handles, byId: byId };
    }
    /* render the branch node by node: compression records / fork version bar + reasoning area + finalized state */
    branchPath(session.leafId).forEach(function (n) {
      if (n.role === 'summary') {
        /* compression record: a single row by default, clicking expands the full compressed text; records still being compressed stay in streaming state */
        var sumOpts = { id: n.id, count: countCompressedMessages(n.id), versions: versionsFor(n) };
        var sh = SSC.UI.addSummary(n.id === pendingSummaryId ? null : (n.content || null), sumOpts);
        if (n.id !== pendingSummaryId) {
          if (n.error) sh.finalize(n.content, n.error, false, false);
          else if (n.interrupted) sh.finalize(n.content, null, true, true); /* interrupted (no error) → "context compression interrupted" rather than "failed" */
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
      if (n.images && n.images.length) opts.images = n.images; /* user message with images: render thumbnails below the text inside the bubble */
      var handle = SSC.UI.addMessage(n.role, n.content || null, opts);
      if (n.role === 'assistant') {
        if (n.thinking) {
          handle.thinkUpdate(n.thinking);
          /* body text has started, or the stream ended normally → the reasoning phase is complete; stopped/failed with no body → reasoning incomplete */
          handle.thinkDone(!!n.content || !n.interrupted);
        }
        if (!n.content && n.id !== pendingLeafId) {
          handle.finalize('', n.error || (n.interrupted ? SSC.I18n.t('errInterruptedNoContent') : null), false, !n.error);
        } else if (n.error) {
          handle.finalize(n.content, n.error);
        } else if (n.interrupted) {
          handle.finalize(n.content, SSC.I18n.t('errInterrupted'), false, true);
        }
        /* show this round's token usage and timing in small print (hidden when no data is available) */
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
    if (state.editingNode) SSC.UI.setEditing(state.editingNode); /* the edit-mode highlight is restored after re-rendering */
    refreshContextInfo(); /* the context usage indicator refreshes with the branch/session */
    return { handles: handles, byId: byId };
  }

  /**
   * Toggle the generating state (also updates the UI: sending disabled / stop button shown or hidden).
   * @param {boolean} on true = generating
   * @returns {void}
   */
  function setStreaming(on) {
    state.streaming = on;
    SSC.UI.setStreaming(on);
    if (!on) SSC.UI.focusInput();
  }

  /**
   * Current active model config; falls back to the first model when activeModelId is invalid.
   * @returns {object|null} model config { id, label, endpoint, model, apiKey, contextWindow, supportsImages, thinkingIntensity, createdAt }; null when there is no model
   */
  function activeModel() {
    for (var i = 0; i < state.models.length; i++) {
      if (state.models[i].id === state.activeModelId) return state.models[i];
    }
    return state.models[0] || null;
  }

  /**
   * Current active session record.
   * @returns {object|null} session record { id, title, createdAt, updatedAt, rootId, leafId }; null when it does not exist
   */
  function activeSession() {
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === state.activeSessionId) return state.sessions[i];
    }
    return null;
  }

  /* ---------- Streaming: incremental processing + checkpoint ---------- */

  /**
   * Build a node's checkpoint record (empty buffer, waiting for streaming deltas).
   * @param {object} node message node (assistant or summary; sessionId/id/parentId/role are taken)
   * @param {string} modelId id of the model generating the content
   * @returns {object} checkpoint record { sessionId, messageId, parentId, modelId, createdAt, content, thinking, role }
   */
  function makeCheckpointRec(node, modelId) {
    return {
      sessionId: node.sessionId, messageId: node.id, parentId: node.parentId,
      modelId: modelId, createdAt: Date.now(), content: '', thinking: '',
      role: node.role === 'summary' ? 'summary' : 'assistant'
    };
  }

  /**
   * Start one streaming generation (shared by send / fork / context compression).
   * The checkpoint record is also written to disk at the same time (idempotent; filled in here when the preceding transaction did not
   * include it, e.g. the reply stream of the compression phase).
   * Side effect: node.modelId is overwritten with the current active model id (nodes re-generated by a fork are created with modelId null,
   * while usage reports and context estimates need to be model-specific — token counts from different tokenizers must not be mixed).
   * @param {object} node node filled by the stream (assistant reply or summary compression record)
   * @param {Array<{role: string, content: string|Array<object>}>} messages complete request body (OpenAI format, built by the caller;
   *   user messages with images have a parts array as content)
   * @param {object} handle UI handle of that node (return value of addMessage / addSummary)
   * @param {object} rec checkpoint record
   * @param {object|null} opts { onSettled: function(stopped: boolean, errText: string|null): void }
   *   callback after finalization completes (the compression phase uses it to chain the reply stream; stopped/errText mean the same as in
   *   finalizeStream); optional
   * @returns {void} returns immediately when there is no usable model
   */
  function beginStream(node, messages, handle, rec, opts) {
    var model = activeModel();
    if (!model) return;
    node.modelId = model.id;
    stream = {
      node: node, handle: handle, buf: { content: '', thinking: '' },
      rec: rec, lastCk: 0, usage: null, /* this round's usage (returned by the server in the last chunk) */
      t0: performance.now(), firstTok: null, lastTok: null, /* timings: used for time to first token and decode speed (filled by onStreamDelta) */
      onSettled: opts && opts.onSettled ? opts.onSettled : null
    };
    var controller = new AbortController();
    state.abort = controller;
    setStreaming(true);

    persistOp(SSC.DB.checkpoint(rec)); /* make sure the checkpoint is on disk (idempotent replacement write) */

    SSC.Api.stream(
      { endpoint: model.endpoint, model: model.model, apiKey: model.apiKey, thinkingIntensity: model.thinkingIntensity },
      messages,
      {
        onThinking: function (t) { onStreamDelta(t, true); }, /* reasoning delta */
        onToken: function (t) { onStreamDelta(t, false); }, /* body delta */
        onUsage: function (u) {
          if (stream) stream.usage = u; /* record this round's usage; written into the node on finalize */
        },
        onDone: function () { finalizeStream(null); }, /* normal finish (including a user stop) */
        onError: function (err) { finalizeStream(err && err.message ? err.message : String(err)); } /* finalize on error */
      },
      controller.signal
    );
  }

  /**
   * Handle a streaming delta: accumulate it in the buffer, sync it to the node and the UI, and trigger a throttled checkpoint;
   * it also records when the first/latest delta arrived (firstTok / lastTok, used for time to first token and decode speed).
   * @param {string} t delta text (empty is ignored)
   * @param {boolean} isThinking true = reasoning delta (written into thinking), false = body delta (written into content)
   * @returns {void} returns immediately when there is no in-flight stream
   */
  function onStreamDelta(t, isThinking) {
    var st = stream;
    if (!st || !t) return;
    var now = performance.now();
    if (st.firstTok == null) st.firstTok = now; /* first delta (reasoning or body) → first-token timestamp */
    st.lastTok = now; /* continuously refreshed to the latest delta timestamp */
    if (isThinking) st.buf.thinking += t; else st.buf.content += t;
    st.node.content = st.buf.content;
    st.node.thinking = st.buf.thinking;
    if (isThinking) st.handle.thinkUpdate(st.buf.thinking);
    else st.handle.update(st.buf.content);
    maybeCheckpoint();
  }

  /**
   * Number of characters added since the last checkpoint (body + reasoning).
   * @param {object} st in-flight stream state { buf: {content, thinking}, rec, lastCk }
   * @returns {number} number of new characters
   */
  function checkpointGrowth(st) {
    return (st.buf.content.length - st.rec.content.length) +
      (st.buf.thinking.length - st.rec.thinking.length);
  }

  /**
   * Throttled checkpoint: persists when the minimum growth (CHECK_MIN_GROWTH) and the minimum interval (CHECK_INTERVAL_MS) are met.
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
   * Write the current buffer into message-cache (force=true ignores the throttle conditions, used for a best-effort write before the page
   * is hidden/closed).
   * @param {boolean} force true = ignore the minimum growth/interval conditions and persist immediately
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
   * Finalize: write the complete assistant message into messages, delete the checkpoint and update the session (single transaction,
   * fire-and-forget).
   * The three outcomes done/stopped/failed all wrap up here: on stop or failure the node is flagged interrupted;
   * time to first token (ttftMs) and decode speed (decodeTps) are computed from the in-stream timings and written into the node.
   * @param {string|null} errText error description; null means a normal completion (a user stop also enters here with null)
   * @returns {void} returns immediately when there is no in-flight stream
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
    /* write this round's usage (null when the API did not return it; may be empty) */
    node.inputTokens = st.usage ? st.usage.inputTokens : null;
    node.outputTokens = st.usage ? st.usage.outputTokens : null;
    node.cachedTokens = st.usage ? st.usage.cachedTokens : null;
    /* time to first token (ms): request start → first delta (reasoning or body); null when no delta was received */
    node.ttftMs = st.firstTok != null ? st.firstTok - st.t0 : null;
    /* decode speed (output tokens/second): output tokens reported by the server ÷ time from first token to finalization;
       unreliable when the decode window is shorter than MIN_MEASURE_MS (e.g. a very short reply) or the server reported no
       outputTokens, so it is set to null */
    node.decodeTps = null;
    if (node.ttftMs != null && st.usage && st.usage.outputTokens != null && st.usage.outputTokens > 0) {
      var decodeDurMs = performance.now() - st.firstTok;
      if (decodeDurMs >= MIN_MEASURE_MS) node.decodeTps = st.usage.outputTokens / (decodeDurMs / 1000);
    }

    var session = activeSession();
    if (session) session.updatedAt = Date.now();

    st.handle.finalize(node.content, node.error, stopped);
    /* small print below the bubble shows token usage and timings (stays hidden when no data is available) */
    st.handle.usage({
      inputTokens: node.inputTokens,
      outputTokens: node.outputTokens,
      cachedTokens: node.cachedTokens,
      decodeTps: node.decodeTps,
      ttftMs: node.ttftMs
    });
    setStreaming(false);
    if (session) SSC.UI.setSessions(state.sessions, state.activeSessionId); /* refresh the sidebar */
    refreshContextInfo(); /* this round's usage is now in the node → refresh the context usage indicator */

    persistOp(SSC.DB.commitFinalize(node, session || null));
    /* compression phase finished: call back so the caller can continue (the callback handles stopped/failed itself and does not start a reply stream) */
    if (st.onSettled) st.onSettled(stopped, node.error);
  }

  /**
   * Fire-and-forget persistence: failures only warn and never block the UI (in-memory state is the source of truth).
   * @param {Promise<void>|null} p persistence operation Promise; skipped when dbBroken or p is null
   * @returns {void}
   */
  function persistOp(p) {
    if (state.dbBroken || !p) return;
    p.then(function () {}, function (e) {
      console.warn('[ssc] 持久化失败：', e);
    });
  }

  /**
   * Safe trim: null/undefined is treated as an empty string.
   * @param {*} s any value
   * @returns {string} the string with leading and trailing whitespace removed
   */
  function trim(s) {
    return String(s == null ? '' : s).trim();
  }

  /**
   * Parse the form's context window size: valid only when it is all digits and 0 < value ≤ MAX_CONTEXT_WINDOW;
   * empty or invalid values fall back to the default 131072 (128K). The UI layer already filters out non-digits; this is a defensive
   * re-check.
   * @param {*} v raw form value (string, may be empty)
   * @returns {number} positive-integer context window size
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
   * Parse the form's "supports image input" checkbox: only "true" (non-empty and equal to true) counts as enabled; an empty string or any
   * other value disables it (disabled by default).
   * @param {*} v raw form value (string, 'true' or '')
   * @returns {boolean} true = this model has image input enabled
   */
  function parseSupportsImages(v) {
    return String(v == null ? '' : v).trim() === 'true';
  }

  /**
   * Parse the form's "thinking intensity": any custom string (no format restriction), with leading/trailing whitespace removed;
   * an empty value returns an empty string (meaning not set, so the request body omits the field).
   * @param {*} v raw form value (string, may be empty)
   * @returns {string} the custom thinking-intensity value; empty string when not filled in
   */
  function parseThinkingIntensity(v) {
    return trim(v);
  }

  /**
   * Whether the request about to be sent contains images: pending images (new user message) are non-empty,
   * or any message in the branch history carries images (the request body contains the full history, so any image in the history makes it
   * a multimodal request).
   * @param {Array<string>|null} pendingImages pending images carried by the new user message (null = none)
   * @param {string|null} headId history end node id (the request includes the history of branchPath(headId)); null/no session = do not
   *   look at the history
   * @returns {boolean} true = the request will contain images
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
   * Sync the "does the current model support image input" state to the UI (drives the inline hint in the input area);
   * called after any change of the active model (save/add/edit/delete/switch/startup).
   * @returns {void}
   */
  function syncModelImageSupportUI() {
    var m = activeModel();
    SSC.UI.setModelImageSupport(m ? m.supportsImages === true : false);
  }

  SSC.App = App;

  // Program entry (the script sits at the end of body, so the DOM is ready)
  SSC.App.init();
})();
