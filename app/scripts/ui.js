/*
 * ui.js — UI 模块：渲染（设置页 / 主界面 / 模型管理 / 消息）+ 事件绑定。
 *
 * 文案：界面文字一律取自 SSC.I18n（见 i18n.js），本文件不出现硬编码自然语言文本。
 * 静态元素在构建时用 I18n.bind 绑定（写入 data-i18n* 属性），动态元素在创建/更新时绑定，
 * 切换语言后由 UI.applyLanguage → I18n.applyAll 原地重渲染，无需重建 DOM。
 */
(function () {
  'use strict';

  window.SSC = window.SSC || {};

  var UI = {};

  var handlers = {
    onSave: null,
    onSend: null,
    onStop: null,
    onStartEdit: null,
    onCancelEdit: null,
    onSwitchVersion: null,
    onNewSession: null,
    onSwitchSession: null,
    onDeleteSession: null,
    onSessionLock: null,
    onSessionManage: null,
    onSessionReLock: null,
    onExportSession: null,
    onImportFile: null,
    onImportPasswordSubmit: null,
    onImportCancel: null,
    onUnlockSubmit: null,
    onLockSubmit: null,
    onRemoveLock: null,
    onCloseLockModal: null,
    onSelectModel: null,
    onManageModels: null,
    onToggleTheme: null,
    onToggleLanguage: null,
    onShowAddForm: null,
    onShowEditForm: null,
    onAddModel: null,
    onEditModel: null,
    onDeleteModel: null,
    onCloseModelManager: null,
    onBackToModelList: null
  };

  var settingsView, mainView;
  var settingsModelFields; /* 设置页模型表单（buildModelFields 返回的字段容器） */
  var messagesEl, inputEl, sendBtn, stopBtn;
  var ctxInfoEl; /* 上下文窗口使用指示（输入区底部操作行左端，默认隐藏） */
  var ctxInfoData = null; /* 最近一次 setContextUsage 的入参（语言切换后据此重渲染指示文案） */
  var modelSelect, manageModelsBtn, themeToggleBtn;
  var langToggleBtns = []; /* 语言切换按钮（主界面顶栏 + 设置页浮动各一个；按钮文字为语言标记，需单独刷新） */
  var modelModal, modelModalCard;
  var modelListEl, modelFormEl, modelForm, modelFormTitle;
  var managerModelFields; /* 模型管理模型表单（buildModelFields 返回的字段容器） */
  var currentEditId = null;
  var sidebarEl, sessionListEl;
  var sessionMenu; /* 会话操作弹出菜单（fixed 定位，由会话行右端「...」按钮打开） */
  var sessionMenuOpenId = null; /* 当前打开菜单对应的会话 id；null = 菜单关闭 */
  var sessionMenuAnchor = null; /* 当前打开菜单的锚点按钮（「...」按钮，用于高亮与外侧点击判断） */
  var activeSessionIdUi = null; /* 当前活动会话 id（setSessions 置；判定导出项是否生成中灰显） */
  var streamingUi = false; /* 生成中标志（setStreaming 置；仅活动会话可能生成中） */
  var importFileInput = null; /* 「导入」按钮的文件选择框（隐藏） */
  var importModal, importPw, importModalError, importModalForm; /* 导入（加密会话密码）弹窗及其元素 */
  var emptyStateEl;
  var inputbarEl; /* 输入区容器（锁屏时隐藏，解锁后恢复） */
  var lockEl, lockNameEl, lockPwInput, lockErrorEl, lockFormEl; /* 锁屏面板（主区） */
  var lockModal, lockModalTitle, lockPwLabel, lockPw, lockPw2, lockCode, lockModalError, lockSubmitBtn, lockRemoveBtn, lockModalForm;
  var lockModalMode = 'encrypt'; /* 加密弹窗当前模式（'encrypt' 设密码 / 'manage' 更换密码） */
  var unlockedSet = new Set(); /* 已解锁（内存持有密钥）的会话 id 集合，供侧边栏锁图标状态渲染 */
  var editingNodeId = null; /* 当前处于编辑态的 user 节点 id（UI 侧镜像，供编辑/取消按钮判断） */
  var pendingImages = []; /* 待发送图片（base64 data URL；数组顺序 = 粘贴顺序 = 从左向右展示顺序，纯内存不落盘） */
  var attachmentsEl = null; /* 图片附件缩略图条（输入行上方；无待发送图片时隐藏） */
  var MAX_PENDING_IMAGES = 10; /* 单条消息可附加图片数上限（超出告警并忽略） */
  var modelSupportsImages = false; /* 当前模型是否启用图片输入（App 经 setModelImageSupport 同步；驱动输入区行内提示） */
  var imgNoteEl = null; /* 输入区操作行行内提示：有待发送图片但当前模型不支持图片输入 */

  /* 图标标记：图形放在 resources/ 下的独立 SVG 文件中，由 CSS 通过 mask 渲染（颜色跟随按钮 currentColor，
     见 styles.css 中 .theme-icon / .edit-icon / .cancel-icon 的 mask 规则）。
     主题图标亮色显太阳、暗色显月亮，由 CSS 按 data-theme 切换显示。 */
  var ICON_MOON = '<span class="theme-icon theme-icon--moon" aria-hidden="true"></span>';
  var ICON_SUN = '<span class="theme-icon theme-icon--sun" aria-hidden="true"></span>';
  /* 编辑图标（铅笔；消息编辑按钮用） */
  var ICON_EDIT = '<span class="edit-icon" aria-hidden="true"></span>';
  /* 取消图标（×；消息进入编辑态后编辑按钮切换为此图标） */
  var ICON_CANCEL = '<span class="cancel-icon" aria-hidden="true"></span>';
  /* 密码显示/隐藏切换图标（API Key 等 password 字段）：
     值被隐藏时显示睁眼（点击变明文），值明文可见时显示划掉的眼（点击变隐藏） */
  var ICON_EYE_OPEN = '<span class="eye-icon" aria-hidden="true"></span>';
  var ICON_EYE_CLOSED = '<span class="eye-icon eye-icon--closed" aria-hidden="true"></span>';

  /* GitHub 仓库链接占位符：index.html 默认赋此值表示“未配置”，部署时由 GitHub Action 替换为真实地址。
     采用不易被误匹配的哨兵值，即使被误访问也不会跳转到真实页面 */
  var CODE_REPO_LINK_PLACEHOLDER = '__CODE_REPO_LINK_PLACEHOLDER__';

  /* ---------- 初始化 ---------- */

  /**
   * 初始化 UI：在容器内构建设置页、主界面与模型管理弹窗，默认显示设置页。
   * @param {Element} container 挂载容器（#app）
   * @returns {void}
   */
  UI.init = function (container) {
    container.innerHTML = '';
    langToggleBtns = []; /* 旧按钮已随容器清空，避免 applyLanguage 刷新已脱离文档的元素 */
    buildSettings(container);
    buildMain(container);
    buildModelModal(container);
    buildLockModal(container);
    buildImportModal(container);
    // 默认显示设置页；App 通过 showSettings / showMain 切换
    UI.showSettings();
  };

  /**
   * 注册事件处理器（App 层回调）：仅覆盖 h 中提供的键，未提供的保持原值。
   * @param {object} h 处理器集合（键与内部 handlers 一致，值为 function）
   * @returns {void}
   */
  UI.setHandlers = function (h) {
    for (var key in handlers) {
      if (h.hasOwnProperty(key) && h[key]) handlers[key] = h[key];
    }
  };

  /* ---------- 视图切换 ---------- */

  /**
   * 显示设置页（隐藏主界面），并聚焦 endpoint 输入框。
   * @returns {void}
   */
  UI.showSettings = function () {
    if (settingsView) settingsView.hidden = false;
    if (mainView) mainView.hidden = true;
    if (settingsModelFields) settingsModelFields.inputs.endpoint.focus();
  };

  /**
   * 显示主界面（隐藏设置页）并聚焦输入框。
   * @returns {void}
   */
  UI.showMain = function () {
    if (mainView) mainView.hidden = false;
    if (settingsView) settingsView.hidden = true;
    UI.focusInput();
  };

  /**
   * 聚焦消息输入框。
   * @returns {void}
   */
  UI.focusInput = function () {
    if (inputEl) inputEl.focus();
  };

  /* ---------- 模型选择器 ---------- */

  /**
   * 填充头部模型下拉框（显示 label，无 label 时显示模型名）。
   * @param {Array<object>} models 模型配置数组 { id, label, model, ... }
   * @param {string|null} activeId 当前活动模型 id（选中对应项）
   * @returns {void}
   */
  UI.setModelOptions = function (models, activeId) {
    if (!modelSelect) return;
    modelSelect.innerHTML = '';
    models.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label || m.model;
      if (m.id === activeId) opt.selected = true;
      modelSelect.appendChild(opt);
    });
  };

  /* ---------- 模型管理弹窗 ---------- */

  /**
   * 打开模型管理弹窗并渲染模型列表（标题固定为「模型管理」）。
   * @param {Array<object>} models 模型配置数组
   * @param {string|null} activeId 当前活动模型 id（对应行加 active 样式）
   * @returns {void}
   */
  UI.openModelManager = function (models, activeId) {
    if (!modelModal) return;
    SSC.I18n.bind(modelFormTitle, 'modelManager');
    renderModelList(models, activeId);
    modelFormEl.hidden = true;
    modelModal.hidden = false;
  };

  /**
   * 关闭模型管理弹窗。
   * @returns {void}
   */
  UI.closeModelManager = function () {
    if (modelModal) modelModal.hidden = true;
  };

  /**
   * 显示模型表单（添加或编辑）：切换弹窗内容为表单并预填值。
   * @param {object|null} modelData null = 新增；模型对象 = 编辑（记录 currentEditId）
   * @returns {void}
   */
  UI.showModelForm = function (modelData) {
    var isEdit = !!modelData;
    currentEditId = isEdit ? modelData.id : null;
    SSC.I18n.bind(modelFormTitle, isEdit ? 'editModelTitle' : 'addModelTitle');
    managerModelFields.fillValues(isEdit ? modelData : null);
    modelListEl.hidden = true;
    modelFormEl.hidden = false;
    modelModal.hidden = false;
    managerModelFields.inputs.label.focus();
  };

  /**
   * 渲染模型管理弹窗内的模型列表：每行含名称/端点/「编辑」「删除」按钮，
   * 点击行切换模型（当前活动行不触发），底部附「+ 添加模型」按钮。
   * @param {Array<object>} models 模型配置数组
   * @param {string|null} activeId 当前活动模型 id
   * @returns {void}
   */
  function renderModelList(models, activeId) {
    modelListEl.innerHTML = '';
    modelListEl.hidden = false;

    /* 每个模型渲染一行（名称 + 端点 + 编辑/删除按钮，点击行切换） */
    models.forEach(function (m) {
      var isActive = m.id === activeId;
      var item = make('div', 'model-item' + (isActive ? ' active' : ''));

      var nameRow = make('div', 'model-item-name');
      nameRow.appendChild(make('span', 'model-dot' + (isActive ? ' active' : ''), ''));
      nameRow.appendChild(make('span', null, m.label || m.model));
      /* 图片输入支持徽标：仅启用了图片输入的模型显示 */
      if (m.supportsImages === true) {
        var badge = make('span', 'model-badge');
        SSC.I18n.bind(badge, 'modelImageBadge');
        nameRow.appendChild(badge);
      }
      item.appendChild(nameRow);

      item.appendChild(make('div', 'model-item-detail', m.endpoint + '  /  ' + m.model));

      var btnRow = make('div', 'model-item-actions');
      var editBtn = make('button', 'btn btn-secondary btn-sm');
      editBtn.type = 'button';
      SSC.I18n.bind(editBtn, 'edit');
      editBtn.addEventListener('click', function (e) {
        /* 编辑按钮（阻止冒泡，避免触发整行切换模型） */
        e.stopPropagation();
        if (handlers.onShowEditForm) handlers.onShowEditForm(m.id);
      });
      var delBtn = make('button', 'btn btn-secondary btn-sm btn-danger');
      delBtn.type = 'button';
      SSC.I18n.bind(delBtn, 'delete');
      delBtn.addEventListener('click', function (e) {
        /* 删除按钮（阻止冒泡，避免触发整行切换模型） */
        e.stopPropagation();
        if (handlers.onDeleteModel) handlers.onDeleteModel(m.id);
      });
      btnRow.appendChild(editBtn);
      btnRow.appendChild(delBtn);
      item.appendChild(btnRow);

      // 点击行切换模型
      item.addEventListener('click', function () {
        if (!isActive && handlers.onSelectModel) {
          handlers.onSelectModel(m.id);
        }
      });

      modelListEl.appendChild(item);
    });

    var addBtn = make('button', 'btn btn-sm model-add-btn');
    addBtn.type = 'button';
    SSC.I18n.bind(addBtn, 'addModelBtn');
    addBtn.addEventListener('click', function () {
      /* 点击「+ 添加模型」：打开新增表单 */
      if (handlers.onShowAddForm) handlers.onShowAddForm();
    });
    modelListEl.appendChild(addBtn);
  }

  /* ---------- 会话列表 ---------- */

  /**
   * 同步已解锁会话集合（加密 / 解锁 / 换钥 / 移除密码 / 重新锁定 / 删会话后由 App 调用）：
   * 侧边栏锁图标的三种形态（可加密 / 待解锁 / 已解锁可重新锁定）依赖此状态。
   * @param {Array<string>} ids 当前已解锁的会话 id 列表
   * @returns {void}
   */
  UI.setUnlockedSessions = function (ids) {
    unlockedSet = new Set(ids || []);
  };

  /**
   * 渲染侧边栏会话列表（标题缺省显示「新会话」；加密会话已解锁时显示解密后的标题，
   * 锁定（未解锁）时显示暗号或缺省「已加密会话」；
   * 每行含锁图标（未加密=可加密 / 加密未解锁=待解锁 / 已解锁=可重新锁定）与「...」操作按钮；点击行切换）。
   * 已解锁的加密会话整行（标题 + 锁图标）以蓝色高亮，提示其处于解密状态。
   * 渲染会重建全部行，若操作菜单正打开则先关闭。
   * @param {Array<object>} sessions 会话数组 { id, title, encrypted, encCode, ... }
   * @param {string|null} activeId 当前活动会话 id（加 active 样式）
   * @returns {void}
   */
  UI.setSessions = function (sessions, activeId) {
    if (!sessionListEl) return;
    activeSessionIdUi = activeId;
    closeSessionMenu(); /* 行即将重建，已打开的菜单及其锚点随之失效 */
    sessionListEl.innerHTML = '';
    /* 每个会话渲染一行（锁图标 + 标题 + 「...」操作按钮，点击行切换） */
    sessions.forEach(function (s) {
      var unlocked = s.encrypted && unlockedSet.has(s.id);
      var item = make('div', 'session-item' + (s.id === activeId ? ' active' : '') + (unlocked ? ' unlocked' : ''));

      /* 锁图标：三态（未加密=可加密 / 加密未解锁 / 已解锁可重新锁定），文案随之不同 */
      var lock = make('button', 'session-lock' + (s.encrypted ? (unlocked ? ' unlocked' : ' locked') : ''));
      lock.type = 'button';
      SSC.I18n.bind(lock, !s.encrypted ? 'lockIconEncrypt'
        : (unlocked ? 'lockIconRelock' : 'lockIconUnlock'), null, 'title');
      lock.addEventListener('click', function (e) {
        /* 锁图标（阻止冒泡，避免触发整行切换）：交由 App 按加密状态分支处理 */
        e.stopPropagation();
        if (handlers.onSessionLock) handlers.onSessionLock(s.id);
      });
      item.appendChild(lock);

      var title = make('span', 'session-title');
      /* 有内容用数据本身（不绑定，避免语言切换覆盖用户内容）；缺省时绑定缺省文案 */
      if (s.encrypted) {
        /* 已解锁显示解密后的标题；锁定只显示暗号（未设则缺省「已加密会话」） */
        if (unlocked && s.title) title.textContent = s.title;
        else if (s.encCode) title.textContent = s.encCode;
        else SSC.I18n.bind(title, 'encryptedSession');
      } else if (s.title) {
        title.textContent = s.title;
      } else {
        SSC.I18n.bind(title, 'untitledSession');
      }
      var more = make('button', 'session-more', '⋯');
      more.type = 'button';
      SSC.I18n.bind(more, 'sessionMenuMore', null, 'title');
      more.addEventListener('click', function (e) {
        /* 「...」（阻止冒泡，避免触发整行切换）：切换该会话的操作菜单 */
        e.stopPropagation();
        if (sessionMenuOpenId === s.id) closeSessionMenu();
        else openSessionMenu(s, more);
      });
      item.appendChild(title);
      item.appendChild(more);
      item.addEventListener('click', function () {
        /* 点击行切换会话（当前活动会话不触发） */
        if (s.id !== activeId && handlers.onSwitchSession) {
          handlers.onSwitchSession(s.id);
        }
      });
      sessionListEl.appendChild(item);
    });
  };

  /* ---------- 会话操作弹出菜单（会话行右端「...」按钮触发，含加密 / 删除等操作） ---------- */

  /**
   * 打开某会话的操作弹出菜单：按会话加密状态构建菜单项（未加密=加密 / 加密未解锁=解锁 /
   * 已解锁=管理加密 + 恢复加密，另含导出 / 删除），
   * 以 fixed 定位到「...」按钮下方（右缘对齐；视口下方空间不足时向上翻转）。
   * @param {object} s 会话对象 { id, encrypted, ... }（渲染时捕获，点击时可能已过期，仅取 id 与加密态）
   * @param {Element} anchor 「...」按钮（定位锚点，打开期间加 open 类保持高亮）
   * @returns {void}
   */
  function openSessionMenu(s, anchor) {
    closeSessionMenu(); /* 复位状态与旧锚点高亮 */
    sessionMenuOpenId = s.id;
    sessionMenuAnchor = anchor;
    sessionMenu.innerHTML = '';

    var unlocked = s.encrypted && unlockedSet.has(s.id);
    if (unlocked) {
      /* 已解锁：两个加密类项——「管理加密」打开管理弹窗；「恢复加密」重新锁定（与锁图标同行为） */
      var manageItem = make('button', 'session-menu-item');
      manageItem.type = 'button';
      SSC.I18n.bind(manageItem, 'sessionMenuManage');
      manageItem.addEventListener('click', function () {
        /* 管理加密（更换密码 / 暗号 / 移除密码）：先关菜单，再交 App 打开弹窗 */
        closeSessionMenu();
        if (handlers.onSessionManage) handlers.onSessionManage(s.id);
      });
      sessionMenu.appendChild(manageItem);

      var relockItem = make('button', 'session-menu-item');
      relockItem.type = 'button';
      SSC.I18n.bind(relockItem, 'sessionMenuReLock');
      relockItem.addEventListener('click', function () {
        /* 恢复加密（重新锁定）：先关菜单，再交 App（与点击侧边栏锁图标同分支） */
        closeSessionMenu();
        if (handlers.onSessionReLock) handlers.onSessionReLock(s.id);
      });
      sessionMenu.appendChild(relockItem);
    } else {
      /* 未加密 / 加密未解锁：单个加密项，文案随状态，点击与锁图标同分支 */
      var encKey = !s.encrypted ? 'sessionMenuEncrypt' : 'sessionMenuUnlock';
      var encItem = make('button', 'session-menu-item');
      encItem.type = 'button';
      SSC.I18n.bind(encItem, encKey);
      encItem.addEventListener('click', function () {
        /* 加密 / 解锁：先关菜单，再交 App 按加密状态分支处理 */
        closeSessionMenu();
        if (handlers.onSessionLock) handlers.onSessionLock(s.id);
      });
      sessionMenu.appendChild(encItem);
    }

    /* 导出项：生成中不支持（仅活动会话可能生成中）——灰显不可点，悬停提示原因 */
    var exportBusy = streamingUi && s.id === activeSessionIdUi;
    var exportItem = make('button', 'session-menu-item' + (exportBusy ? ' session-menu-item--disabled' : ''));
    exportItem.type = 'button';
    SSC.I18n.bind(exportItem, 'sessionMenuExport');
    if (exportBusy) SSC.I18n.bind(exportItem, 'sessionMenuExportBusyHint', null, 'title');
    exportItem.addEventListener('click', function () {
      /* 导出：非生成中时先关菜单，再交 App（原始读取 → 打包 → 触发下载） */
      if (exportBusy) return;
      closeSessionMenu();
      if (handlers.onExportSession) handlers.onExportSession(s.id, exportName(s));
    });
    sessionMenu.appendChild(exportItem);

    var delItem = make('button', 'session-menu-item session-menu-item--danger');
    delItem.type = 'button';
    SSC.I18n.bind(delItem, 'deleteSessionBtn');
    delItem.addEventListener('click', function () {
      /* 删除会话：先关菜单，再交 App（App 内弹确认框） */
      closeSessionMenu();
      if (handlers.onDeleteSession) handlers.onDeleteSession(s.id);
    });
    sessionMenu.appendChild(delItem);

    /* fixed 定位：右缘对齐按钮；下方放不下则向上翻转；左右超出视口时收敛到视口内 */
    sessionMenu.hidden = false;
    var r = anchor.getBoundingClientRect();
    var mw = sessionMenu.offsetWidth;
    var mh = sessionMenu.offsetHeight;
    var left = Math.max(6, Math.min(r.right - mw, window.innerWidth - mw - 6));
    var top = r.bottom + 4;
    if (top + mh > window.innerHeight - 6) top = Math.max(6, r.top - mh - 4);
    sessionMenu.style.left = left + 'px';
    sessionMenu.style.top = top + 'px';
    anchor.classList.add('open');
  }

  /**
   * 导出文件名用的会话显示名：明文会话取标题；加密会话取暗号（无暗号且已解锁时取标题；
   * 锁定态标题不可见，回落缺省文案）。
   * @param {object} s 会话记录
   * @returns {string} 显示名（非空）
   */
  function exportName(s) {
    if (s.encrypted) {
      if (s.encCode) return s.encCode;
      if (unlockedSet.has(s.id) && s.title) return s.title;
      return SSC.I18n.t('exportNameFallback');
    }
    return s.title || SSC.I18n.t('exportNameFallback');
  }

  /**
   * 关闭会话操作弹出菜单（清除打开状态与锚点高亮；幂等）。
   * @returns {void}
   */
  function closeSessionMenu() {
    if (sessionMenuOpenId === null) return;
    sessionMenuOpenId = null;
    if (sessionMenuAnchor) sessionMenuAnchor.classList.remove('open');
    sessionMenuAnchor = null;
    if (sessionMenu) sessionMenu.hidden = true;
  }

  /* ---------- 锁屏面板（活动会话加密而未解锁时替代消息区 + 输入区） ---------- */

  /**
   * 显示锁屏面板（活动会话加密且未解锁）：隐藏消息区与输入区，显示会话显示名与密码输入表单。
   * @param {string} name 会话显示名（暗号或缺省「已加密会话」，由 App 解析后传入）
   * @returns {void}
   */
  UI.setLock = function (name) {
    if (!lockEl) return;
    if (lockNameEl) lockNameEl.textContent = name || '';
    if (lockPwInput) lockPwInput.value = '';
    UI.setLockError(null);
    lockEl.hidden = false;
    if (messagesEl) messagesEl.hidden = true;
    if (inputbarEl) inputbarEl.hidden = true;
    if (lockPwInput) lockPwInput.focus();
  };

  /**
   * 隐藏锁屏面板，恢复消息区与输入区（会话加载完成 / 新建会话等）。
   * @returns {void}
   */
  UI.clearLock = function () {
    if (lockEl) lockEl.hidden = true;
    if (lockNameEl) lockNameEl.textContent = '';
    if (lockPwInput) lockPwInput.value = '';
    UI.setLockError(null);
    if (messagesEl) messagesEl.hidden = false;
    if (inputbarEl) inputbarEl.hidden = false;
  };

  /**
   * 设置锁屏面板内联错误文案（密码错误等）；key 为 null 时清除。
   * @param {string|null} key i18n 文案键（如 'lockWrongPassword'）；null = 清除
   * @returns {void}
   */
  UI.setLockError = function (key) {
    if (!lockErrorEl) return;
    if (key) {
      SSC.I18n.bind(lockErrorEl, key);
      lockErrorEl.hidden = false;
    } else {
      lockErrorEl.hidden = true;
    }
  };

  /* ---------- 会话加密弹窗（设密码 / 更换密码 / 移除密码） ---------- */

  /**
   * 打开会话加密弹窗：
   * mode 'encrypt' = 为未加密会话设密码（标题「加密此会话」，密码/确认密码/暗号 + 警告 + 加密按钮）；
   * mode 'manage' = 已解锁会话管理（标题「会话加密」，新密码/确认密码/暗号预填 + 移除密码按钮）。
   * @param {string} mode 'encrypt' | 'manage'
   * @param {string} code 现有暗号（manage 模式预填；可为空串）
   * @returns {void}
   */
  UI.openLockModal = function (mode, code) {
    if (!lockModal) return;
    lockModalMode = mode === 'manage' ? 'manage' : 'encrypt';
    SSC.I18n.bind(lockModalTitle, lockModalMode === 'encrypt' ? 'lockModalEncryptTitle' : 'lockModalManageTitle');
    SSC.I18n.bind(lockPwLabel, lockModalMode === 'encrypt' ? 'fieldPassword' : 'fieldNewPassword');
    SSC.I18n.bind(lockSubmitBtn, lockModalMode === 'encrypt' ? 'lockModalEncryptBtn' : 'save');
    lockRemoveBtn.hidden = lockModalMode !== 'manage'; /* 移除密码仅已解锁会话可用 */
    lockPw.value = '';
    lockPw2.value = '';
    lockCode.value = code || '';
    UI.setLockModalError(null);
    lockModal.hidden = false;
    lockPw.focus();
  };

  /**
   * 关闭会话加密弹窗（取消 / × / 点遮罩；加密成功后由 App 调用）。
   * @returns {void}
   */
  UI.closeLockModal = function () {
    if (lockModal) lockModal.hidden = true;
  };

  /**
   * 设置加密弹窗内联错误文案（密码不一致 / 太短 / 操作失败等）；key 为 null 时清除。
   * @param {string|null} key i18n 文案键；null = 清除
   * @returns {void}
   */
  UI.setLockModalError = function (key) {
    if (!lockModalError) return;
    if (key) {
      SSC.I18n.bind(lockModalError, key);
      lockModalError.hidden = false;
    } else {
      lockModalError.hidden = true;
    }
  };

  /**
   * 清空消息区全部消息，并恢复「开始新的对话」空状态提示。
   * @returns {void}
   */
  UI.clearMessages = function () {
    if (!messagesEl) return;
    var msgs = messagesEl.querySelectorAll('.msg');
    for (var i = 0; i < msgs.length; i++) msgs[i].parentNode.removeChild(msgs[i]);
    if (emptyStateEl) emptyStateEl.hidden = false;
  };

  /* ---------- 消息 ---------- */

  /**
   * 追加一条消息（text == null 表示内容稍后流式填充）。
   * 助手消息的思考区：模型输出 reasoning_content 时才显示（灰色弱化、可展开）；
   * 正文气泡在正文开始输出时才渲染，正文内容用 Markdown 渲染（SSC.Markdown）；
   * user 消息纯文本显示；带图片的 user 消息（opts.images）在气泡内文字内容下方
   * 以缩略图形式按粘贴顺序从左向右排列（超出换行），点击缩略图在新标签页查看原图。
   * 助手消息额外带一个 token 用量小字区（默认隐藏；API 返回用量后调用 handle.usage(...) 显示）。
   * @param {string} role 'user' | 'assistant'（其它值按助手样式渲染）
   * @param {string|null} text 初始文本；null = 流式消息（气泡延迟到首个正文出现；带图片时立即显示）
   * @param {object|null} opts { id: string 节点 id（编辑高亮/定位用）, versions: Array<{id: string, active: boolean}> 分叉版本列表,
   *   images: Array<string> 消息携带的图片 data URL（粘贴顺序，仅 user 消息） }
   * @returns {{ update: function, thinkUpdate: function, thinkDone: function, finalize: function, usage: function }} 消息句柄（方法见下）
   */
  UI.addMessage = function (role, text, opts) {
    if (emptyStateEl) emptyStateEl.hidden = true;
    var msg = make('div', 'msg ' + role);
    if (opts && opts.id) msg.setAttribute('data-node-id', opts.id);

    var roleEl = make('div', 'role');
    SSC.I18n.bind(roleEl, role === 'user' ? 'roleUser' : 'roleAssistant');

    /* 思考区（仅助手消息；无思考内容时整段隐藏） */
    var think = null, thinkToggle = null, thinkBody = null, thinkCaret = null;
    var thinkingBuf = '';
    var thinkingShown = false;
    var thinkingActive = false;

    if (role === 'assistant') {
      think = make('div', 'think');
      think.hidden = true;

      thinkToggle = make('button', 'think-toggle');
      thinkToggle.type = 'button';
      thinkToggle.setAttribute('aria-expanded', 'false');
      SSC.I18n.bind(thinkToggle, 'thinkToggle', null, 'title');

      var thinkText = make('span', 'think-text');
      SSC.I18n.bind(thinkText, 'thinking');
      thinkCaret = make('span', 'think-caret', '▸');
      thinkToggle.appendChild(thinkText);
      thinkToggle.appendChild(thinkCaret);

      thinkBody = make('div', 'think-body');
      thinkBody.hidden = true;

      thinkToggle.addEventListener('click', function () {
        /* 切换思考区展开状态（收起→展开，展开→收起） */
        setThinkExpanded(thinkBody.hidden);
      });

      think.appendChild(thinkToggle);
      think.appendChild(thinkBody);
    }

    var bubble = make('div', 'bubble');
    var content = make('div', 'content');
    if (text != null) {
      /* 助手消息：Markdown 渲染；用户消息：纯文本（pre-wrap） */
      if (role === 'assistant') SSC.Markdown.renderInto(content, text, false);
      else content.textContent = text;
    }

    /* 图片行（仅 user 消息可能携带）：缩略图在文字内容下方、按粘贴顺序从左向右排列（flex-wrap 换行） */
    var imagesEl = null;
    if (opts && opts.images && opts.images.length) {
      imagesEl = make('div', 'msg-images');
      opts.images.forEach(function (url) {
        /* 每张图片一个缩略图（点击查看原图；历史消息无删除按钮） */
        imagesEl.appendChild(makeImageThumb(url, false, null));
      });
    }

    var error = make('div', 'error');
    error.hidden = true;

    /* token 用量小字区（仅助手消息；API 未返回用量时保持隐藏） */
    var usageEl = null;
    if (role === 'assistant') {
      usageEl = make('div', 'msg-usage');
      usageEl.hidden = true;
    }

    bubble.appendChild(content);
    if (imagesEl) bubble.appendChild(imagesEl);
    bubble.appendChild(error);
    /* 流式消息（text == null）的气泡延迟到正文开始输出时才显示（仅图片的消息有内容，立即显示） */
    if (text == null && !imagesEl) bubble.hidden = true;

    msg.appendChild(roleEl);
    if (think) msg.appendChild(think);
    msg.appendChild(bubble);
    if (usageEl) msg.appendChild(usageEl);
    appendMessageMeta(msg, role, opts);
    messagesEl.appendChild(msg);
    scrollToBottom();

    /**
     * 展开/收起思考区（同步 aria-expanded、箭头符号；展开时同步全文并滚动到底部）。
     * @param {boolean} on true = 展开
     * @returns {void}
     */
    function setThinkExpanded(on) {
      if (!think) return;
      thinkBody.hidden = !on;
      thinkToggle.setAttribute('aria-expanded', on ? 'true' : 'false');
      thinkCaret.textContent = on ? '▾' : '▸';
      if (on && thinkingBuf) {
        thinkBody.textContent = thinkingBuf;
        thinkBody.scrollTop = thinkBody.scrollHeight;
      }
    }

    /**
     * 思考结束（正文开始 / 定稿时调用）：停止动画，若已展开则自动收起。
     * @param {boolean} completed true = 思考阶段已完整输出（标签变「思考完成」）；
     *   false = 停止/出错中断（标签保持「思考中」）
     * @returns {void}
     */
    function thinkDone(completed) {
      if (!thinkingShown || !thinkingActive) return;
      thinkingActive = false;
      if (completed) SSC.I18n.bind(thinkText, 'thinkingDone');
      think.classList.remove('active');
      if (!thinkBody.hidden) setThinkExpanded(false);
    }

    return {
      /**
       * 思考增量更新：首次出现时显示思考区并开始动画；已展开时同步全文并滚动到底部。
       * @param {string|null} t 截至当前的完整思考文本（null 忽略）
       */
      thinkUpdate: function (t) {
        if (t == null) return;
        thinkingBuf = t;
        if (!thinkingShown) {
          thinkingShown = true;
          think.hidden = false;
          thinkingActive = true;
          think.classList.add('active');
          scrollToBottom();
        }
        if (!thinkBody.hidden) {
          thinkBody.textContent = thinkingBuf;
          thinkBody.scrollTop = thinkBody.scrollHeight;
        }
      },
      /**
       * 思考结束（同内部 thinkDone）。
       * @param {boolean} completed 思考是否完整
       */
      thinkDone: thinkDone,
      /**
       * 正文流式增量更新：结束思考区、显示气泡，替换全文并加 streaming 样式。
       * @param {string} t 截至当前的完整正文文本
       */
      update: function (t) {
        thinkDone(true); /* 正文已开始输出 → 思考阶段必然已结束 */
        if (bubble.hidden) bubble.hidden = false;
        SSC.Markdown.renderInto(content, t, true);
        content.classList.add('streaming');
        scrollToBottom();
      },
      /**
       * 定稿：移除 streaming 样式；无内容时显示占位文案；有错误时内联显示错误。
       * @param {string} t 最终正文（空 = 无内容，显示占位）
       * @param {string|null} errText 错误描述；null = 无错误
       * @param {boolean} stopped 是否用户主动停止（影响占位文案）
       * @param {boolean} muted 错误文案是否弱化样式（用于「生成已中断」类提示）
       */
      finalize: function (t, errText, stopped, muted) {
        thinkDone(!errText && !stopped); /* 仅在流正常结束时认为思考完整 */
        content.classList.remove('streaming');
        if (t) {
          SSC.Markdown.renderInto(content, t, false);
        } else if (!errText) {
          /* 占位文案放在子 span 上绑定：后续若有正文渲染会连同该 span 一起被替换，
             不会留下「语言切换覆盖正文」的陈旧绑定 */
          content.textContent = '';
          var ph = make('span');
          SSC.I18n.bind(ph, stopped ? 'stoppedNoContent' : 'noContent');
          content.appendChild(ph);
          content.classList.add('placeholder');
        }
        if (bubble.hidden) bubble.hidden = false; /* 仅收到思考即停止/出错时也显示占位/错误 */
        if (errText) {
          /* 错误文案由产生方（api.js / app.js）按当时语言解析后传入，可能已随节点落盘，
             故此处不做 i18n 绑定：它是历史记录，语言切换后保持原样 */
          error.textContent = errText;
          error.hidden = false;
          if (muted) error.classList.add('muted');
        }
        scrollToBottom();
      },
      /**
       * 在气泡下方小字显示本轮 token 用量与计时（委托 fillUsageEl；全部字段为 null 时隐藏）。
       * @param {object|null} u { inputTokens: number|null 输入 token, outputTokens: number|null 输出 token, cachedTokens: number|null 缓存命中输入 token,
       *   decodeTps: number|null 解码速度（输出 token/秒）, ttftMs: number|null 首字延迟（毫秒） }
       */
      usage: function (u) {
        if (usageEl) fillUsageEl(usageEl, u);
      }
    };
  };

  /**
   * 切换单条编辑/取消按钮的呈现：编辑态显示「取消」图标与提示，否则显示「编辑」铅笔图标。
   * 按钮元素本身不变（同一 .edit-btn），仅替换图标、文案与 class。
   * @param {HTMLButtonElement} btn .edit-btn 按钮
   * @param {boolean} isEditing true = 该消息正处于编辑态（显示取消图标）
   * @returns {void}
   */
  function updateEditButton(btn, isEditing) {
    if (isEditing) {
      btn.innerHTML = ICON_CANCEL;
      SSC.I18n.bind(btn, 'cancelEditTitle', null, 'title');
      SSC.I18n.bind(btn, 'cancelEditAria', null, 'aria');
      btn.classList.add('edit-btn--cancel');
    } else {
      btn.innerHTML = ICON_EDIT;
      SSC.I18n.bind(btn, 'editMsgTitle', null, 'title');
      SSC.I18n.bind(btn, 'editMsgAria', null, 'aria');
      btn.classList.remove('edit-btn--cancel');
    }
  }

  /**
   * 绑定压缩记录的行文案（.sum-text）：override 非空时用该状态键（压缩中 / 失败 / 中断），
   * 否则按「已完成」文案渲染（有压缩条数时附条数，英文按单复数选键）。
   * @param {Element} el .sum-text 文案元素
   * @param {string|null} override 覆盖状态的文案键（'sumCompressing' | 'sumFailed' | 'sumInterrupted'）；null = 已完成
   * @param {number} count 压缩掉的消息条数（0 = 不显示条数）
   * @returns {void}
   */
  function bindSummaryLabel(el, override, count) {
    if (override) { SSC.I18n.bind(el, override); return; }
    if (count) SSC.I18n.bindCount(el, 'sumDoneCount', count);
    else SSC.I18n.bind(el, 'sumDone');
  }

  /**
   * 追加一条上下文压缩记录（特殊消息，非普通气泡）：
   * 默认仅显示一行记录（状态文案 + 压缩掉的消息条数），压缩后的上下文全文默认隐藏，
   * 点击记录行可展开查看（与思考区类似的交互）；记录下方小字显示该轮压缩请求的 token 用量。
   * opts.versions 多于 1 个时附带分叉版本切换条（压缩记录也可成为分叉点）。
   * @param {string|null} text 初始摘要全文；null = 流式中（记录处于"正在压缩上下文…"状态）
   * @param {object|null} opts { id: string 节点 id, count: number 压缩掉的消息条数（记录行展示用）,
   *   versions: Array<{id: string, active: boolean}> 分叉版本列表 }
   * @returns {{ update: function, finalize: function, usage: function, thinkUpdate: function, thinkDone: function }}
   *   消息句柄（接口与 addMessage 对齐；think* 为空实现）
   */
  UI.addSummary = function (text, opts) {
    if (emptyStateEl) emptyStateEl.hidden = true;
    var msg = make('div', 'msg summary');
    if (opts && opts.id) msg.setAttribute('data-node-id', opts.id);

    var count = opts && opts.count ? opts.count : 0;
    var buf = text == null ? '' : text;

    var toggle = make('button', 'sum-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    SSC.I18n.bind(toggle, 'sumToggle', null, 'title');
    var caret = make('span', 'sum-caret', '▸');
    var label = make('span', 'sum-text');
    bindSummaryLabel(label, text == null ? 'sumCompressing' : null, count);
    toggle.appendChild(caret);
    toggle.appendChild(label);

    var body = make('div', 'sum-body');
    body.hidden = true;

    var usageEl = make('div', 'msg-usage');
    usageEl.hidden = true;
    var error = make('div', 'error');
    error.hidden = true;

    if (text == null) msg.classList.add('active'); /* 压缩中：脉动提示 */

    toggle.addEventListener('click', function () {
      /* 展开/收起压缩全文（无内容时不响应） */
      if (!buf) return;
      setExpanded(body.hidden);
    });

    msg.appendChild(toggle);
    msg.appendChild(body);
    msg.appendChild(usageEl);
    msg.appendChild(error);
    appendMessageMeta(msg, 'summary', opts);
    messagesEl.appendChild(msg);
    scrollToBottom();

    /**
     * 展开/收起压缩全文（同步 aria-expanded 与箭头；展开时同步全文并滚动到底部）。
     * @param {boolean} on true = 展开
     * @returns {void}
     */
    function setExpanded(on) {
      body.hidden = !on;
      toggle.setAttribute('aria-expanded', on ? 'true' : 'false');
      caret.textContent = on ? '▾' : '▸';
      if (on && buf) {
        body.textContent = buf;
        body.scrollTop = body.scrollHeight;
      }
    }

    return {
      /**
       * 压缩全文流式增量更新：已展开时同步全文并滚动到底部。
       * @param {string|null} t 截至当前的完整摘要文本（null 忽略）
       */
      update: function (t) {
        if (t == null) return;
        buf = t;
        if (!body.hidden) {
          body.textContent = buf;
          body.scrollTop = body.scrollHeight;
        }
        scrollToBottom();
      },
      /** 空实现：压缩记录无思考区（与 addMessage 句柄接口对齐） */
      thinkUpdate: function () {},
      /** 空实现：同上 */
      thinkDone: function () {},
      /**
       * 定稿：记录文案切到完成/失败/中断状态；出错时内联显示错误。
       * @param {string} t 最终摘要全文（空 = 无内容，不显示展开区）
       * @param {string|null} errText 错误描述；null = 无错误
       * @param {boolean} stopped 是否用户主动停止（影响记录文案）
       * @param {boolean} muted 错误文案是否弱化样式（用于中断类提示）
       */
      finalize: function (t, errText, stopped, muted) {
        if (typeof t === 'string' && t) buf = t;
        msg.classList.remove('active');
        bindSummaryLabel(label, errText ? 'sumFailed' : (stopped ? 'sumInterrupted' : null), count);
        if (!buf) {
          body.hidden = true; /* 无内容：不显示展开区 */
        } else if (!body.hidden) {
          body.textContent = buf;
          body.scrollTop = body.scrollHeight;
        }
        if (errText) {
          /* 错误文案由产生方解析后传入（可能已落盘），同 addMessage：不做 i18n 绑定 */
          error.textContent = errText;
          error.hidden = false;
          if (muted) error.classList.add('muted');
        }
        scrollToBottom();
      },
      /**
       * 记录下方小字显示本轮压缩请求的 token 用量与计时（全部字段为 null 时保持隐藏）。
       * @param {object|null} u { inputTokens: number|null, outputTokens: number|null, cachedTokens: number|null,
       *   decodeTps: number|null 解码速度（输出 token/秒）, ttftMs: number|null 首字延迟（毫秒） }
       */
      usage: function (u) {
        fillUsageEl(usageEl, u);
      }
    };
  };

  /**
   * 消息下方操作区：分叉版本切换条（版本数 >1 时显示）+ 编辑按钮（仅用户消息）。
   * 压缩记录（role='summary'）仅可能带版本切换条，无编辑按钮。
   * @param {Element} msg .msg 容器
   * @param {string} role 'user' | 'assistant' | 'summary'（其它值按助手样式处理）
   * @param {object|null} opts { id: string, versions: Array<{id, active}> }（见 addMessage）
   * @returns {void} 无分叉且不可编辑时不添加任何元素
   */
  function appendMessageMeta(msg, role, opts) {
    if (!opts) return;
    var hasForks = opts.versions && opts.versions.length > 1;
    var canEdit = role === 'user' && !!opts.id;
    if (!hasForks && !canEdit) return;

    var meta = make('div', 'msg-meta');
    if (hasForks) {
      var forks = make('div', 'forks');
      var forksLabel = make('span', 'forks-label');
      /* 版本数此处恒 > 1（hasForks 条件），英文无需单数变体 */
      SSC.I18n.bind(forksLabel, 'versionsLabel', [opts.versions.length]);
      forks.appendChild(forksLabel);
      /* 每个版本一个切换按钮（编号 1..n，当前版本高亮） */
      opts.versions.forEach(function (v, idx) {
        var b = make('button', 'fork-btn' + (v.active ? ' active' : ''), String(idx + 1));
        b.type = 'button';
        SSC.I18n.bind(b, 'switchToVersion', [idx + 1], 'title');
        b.addEventListener('click', function () {
          /* 版本按钮：切换到对应版本分支 */
          if (handlers.onSwitchVersion) handlers.onSwitchVersion(v.id);
        });
        forks.appendChild(b);
      });
      meta.appendChild(forks);
    }
    if (canEdit) {
      var edit = make('button', 'edit-btn');
      edit.type = 'button';
      SSC.I18n.bind(edit, 'editMsgTitle', null, 'title');
      SSC.I18n.bind(edit, 'editMsgAria', null, 'aria');
      edit.innerHTML = ICON_EDIT;
      edit.addEventListener('click', function () {
        /* 编辑/取消按钮：该消息正处于编辑态 → 取消编辑；否则进入编辑态 */
        if (editingNodeId === opts.id) {
          if (handlers.onCancelEdit) handlers.onCancelEdit();
        } else if (handlers.onStartEdit) {
          handlers.onStartEdit(opts.id);
        }
      });
      meta.appendChild(edit);
    }
    msg.appendChild(meta);
  }

  /* ---------- 输入 ---------- */

  /**
   * 读取输入框文本（已 trim）。
   * @returns {string} 输入内容
   */
  UI.getInputText = function () {
    return inputEl ? inputEl.value.trim() : '';
  };

  /**
   * 清空输入框（文本 + 待发送图片附件条）。
   * @returns {void}
   */
  UI.clearInput = function () {
    if (inputEl) inputEl.value = '';
    UI.clearPendingImages();
  };

  /**
   * 向输入框填入文本（编辑历史消息时预填原始内容）。
   * @param {string|null} t 要填入的文本（null/undefined 时清空）
   * @returns {void}
   */
  UI.setInputText = function (t) {
    if (inputEl) inputEl.value = t == null ? '' : t;
  };

  /**
   * 读取输入区当前待发送图片（副本；顺序 = 粘贴顺序）。
   * @returns {Array<string>} base64 data URL 数组（无待发送图片时为空数组）
   */
  UI.getPendingImages = function () {
    return pendingImages.slice();
  };

  /**
   * 读取待发送图片并清空附件条（发送时调用：图片随新消息节点带走）。
   * @returns {Array<string>} 读出的待发送图片 data URL（粘贴顺序）；附件条已清空
   */
  UI.takePendingImages = function () {
    var out = pendingImages.slice();
    UI.clearPendingImages();
    return out;
  };

  /**
   * 清空全部待发送图片（清空输入框 / 取消编辑 / 新建会话等场景）。
   * @returns {void}
   */
  UI.clearPendingImages = function () {
    pendingImages.length = 0;
    if (attachmentsEl) {
      attachmentsEl.innerHTML = '';
      attachmentsEl.hidden = true;
    }
    updateImageNote(); /* 图片移除 → 刷新行内提示 */
  };

  /**
   * 整体设定待发送图片（进入编辑态时预填原消息图片；超出单条上限的部分被忽略并告警）。
   * @param {Array<string>} arr 图片 data URL 数组（拷贝后保存；顺序 = 展示顺序）
   * @returns {void}
   */
  UI.setPendingImages = function (arr) {
    UI.clearPendingImages();
    (arr || []).forEach(function (url) { UI.addPendingImage(url); });
    updateImageNote(); /* 预填图片 → 刷新行内提示 */
  };

  /**
   * 追加一张待发送图片（数组末尾 = 附件条最右）并渲染缩略图；
   * 超过单条上限（MAX_PENDING_IMAGES）时告警并忽略。纯内存，不落盘。
   * @param {string} dataUrl 图片的 base64 data URL
   * @returns {boolean} true = 已追加；false = 非法输入或超限被忽略
   */
  UI.addPendingImage = function (dataUrl) {
    if (typeof dataUrl !== 'string' || !dataUrl) return false;
    if (pendingImages.length >= MAX_PENDING_IMAGES) {
      UI.showWarning('warnImageLimit', [MAX_PENDING_IMAGES]);
      return false;
    }
    pendingImages.push(dataUrl);
    updateImageNote(); /* 有新图片 → 刷新「当前模型不支持图片输入」行内提示 */
    if (!attachmentsEl) return true;
    var thumb = makeImageThumb(dataUrl, true, function () {
      /* 悬停缩略图右上角 × 被点击：删除这张待发送图片 */
      var idx = pendingImages.indexOf(dataUrl);
      if (idx !== -1) pendingImages.splice(idx, 1);
      if (attachmentsEl && attachmentsEl.contains(thumb)) attachmentsEl.removeChild(thumb);
      if (pendingImages.length === 0) attachmentsEl.hidden = true;
      updateImageNote();
    });
    attachmentsEl.hidden = false;
    attachmentsEl.appendChild(thumb);
    return true;
  };

  /**
   * 通知 UI 当前模型是否启用图片输入（App 在模型切换/新增/编辑/删除/启动后调用）：
   * 驱动输入区行内提示——有待发送图片且未启用时才显示。
   * @param {boolean} on 当前模型是否启用图片输入
   * @returns {void}
   */
  UI.setModelImageSupport = function (on) {
    modelSupportsImages = !!on;
    updateImageNote();
  };

  /**
   * 高亮正在编辑的消息气泡（nodeId 为 null 时清除全部高亮）。
   * @param {string|null} nodeId 被编辑的节点 id
   * @returns {void}
   */
  UI.setEditing = function (nodeId) {
    if (!messagesEl) return;
    editingNodeId = nodeId || null;
    var msgs = messagesEl.querySelectorAll('.msg[data-node-id]');
    for (var i = 0; i < msgs.length; i++) {
      /* 同步高亮 + 编辑/取消按钮图标：仅目标消息处于编辑态 */
      var isEditing = !!nodeId && msgs[i].getAttribute('data-node-id') === nodeId;
      msgs[i].classList.toggle('editing', isEditing);
      var btn = msgs[i].querySelector('.edit-btn');
      if (btn) updateEditButton(btn, isEditing);
    }
  };

  /**
   * 切换生成中 UI 状态（on = true：发送禁用、显示停止按钮）。
   * @param {boolean} on true = 生成中
   * @returns {void}
   */
  UI.setStreaming = function (on) {
    streamingUi = !!on; /* 会话菜单「导出」项灰显判定依赖 */
    if (sendBtn) sendBtn.disabled = !!on;
    if (stopBtn) stopBtn.hidden = !on;
  };

  /**
   * 更新输入区底部操作行左端的上下文窗口使用指示：
   * 显示「上下文 xx.x% · 已用/窗口」（千分位数字）；估算结果在数值后附「（估算）」；
   * 分支含压缩记录时 tooltip 附注。（含压缩摘要）。
   * info 为 null 或窗口大小非法时隐藏指示。
   * @param {object|null} info { percent: number 使用百分比（可超 100）, used: number 已用 token（最后一轮输入 + 输出）, window: number 上下文窗口大小,
   *   estimated: boolean 是否估算值, basis: string 估算依据（'anchor'=锚点+增量 / 'full'=全文估算 /
   *   'mixed'=输入为 API 回报 + 输出按文本估算，仅估算时用于 tooltip 文案）,
   *   hasSummary: boolean 当前分支是否包含压缩记录 }
   * @returns {void}
   */
  UI.setContextUsage = function (info) {
    if (!ctxInfoEl) return;
    ctxInfoData = info || null; /* 缓存入参：语言切换后 applyLanguage 据此按新语言重渲染 */
    var win = Number(info && info.window);
    if (!info || !Number.isFinite(win) || win <= 0) {
      ctxInfoEl.hidden = true;
      return;
    }
    var pct = Number(info.percent);
    if (!Number.isFinite(pct)) pct = 0;
    var used = Number(info.used);
    if (!Number.isFinite(used) || used < 0) used = 0;
    var text = SSC.I18n.t('ctxInfo', [(Math.round(pct * 10) / 10).toFixed(1), formatTokens(used), formatTokens(win)]);
    if (info.estimated) text += SSC.I18n.t('ctxEstimated');
    var titlePrefix = !info.estimated ? SSC.I18n.t('ctxTipApi')
      : (info.basis === 'anchor' ? SSC.I18n.t('ctxTipAnchor')
        : info.basis === 'mixed' ? SSC.I18n.t('ctxTipMixed')
        : SSC.I18n.t('ctxTipFull'));
    ctxInfoEl.title = titlePrefix +
      SSC.I18n.t('ctxTipBody', [formatTokens(used), formatTokens(win)]) +
      (info.estimated ? SSC.I18n.t('ctxEstimated') : '') +
      (info.hasSummary ? SSC.I18n.t('ctxTipSummary') : '');
    ctxInfoEl.textContent = text;
    ctxInfoEl.hidden = false;
  };

  /* ---------- 图片附件（粘贴图片：缩略图 / 查看原图） ---------- */

  /**
   * 构建一个图片缩略图（输入附件条与历史消息气泡共用）：
   * 缩略图为包裹 <img> 的 <button>（点击 → 新标签页查看原图）；
   * removable 为 true 时额外带右上角 × 按钮（悬停缩略图时显示，用于附件条删除）。
   * @param {string} dataUrl 图片的 base64 data URL
   * @param {boolean} removable 是否添加删除 × 按钮（仅输入附件条为 true）
   * @param {function(): void|null} onRemove 删除回调（仅 removable 时调用）
   * @returns {Element} .img-thumb 容器元素
   */
  function makeImageThumb(dataUrl, removable, onRemove) {
    var wrap = make('div', 'img-thumb');
    var view = make('button', 'img-thumb-view');
    view.type = 'button';
    SSC.I18n.bind(view, 'imageOpenTitle', null, 'title');
    SSC.I18n.bind(view, 'imageOpenAria', null, 'aria');
    var img = document.createElement('img');
    img.src = dataUrl;
    img.alt = '';
    img.setAttribute('draggable', 'false');
    view.appendChild(img);
    view.addEventListener('click', function () {
      /* 点击缩略图：新标签页查看原图 */
      openImageNewTab(dataUrl);
    });
    wrap.appendChild(view);
    if (removable && onRemove) {
      var del = make('button', 'img-thumb-del', '×');
      del.type = 'button';
      SSC.I18n.bind(del, 'imageRemoveTitle', null, 'title');
      SSC.I18n.bind(del, 'imageRemoveAria', null, 'aria');
      del.addEventListener('click', function (e) {
        /* 点击 ×：删除这张图片（阻止冒泡，避免触发“查看原图”） */
        e.stopPropagation();
        onRemove();
      });
      wrap.appendChild(del);
    }
    return wrap;
  }

  /**
   * 新标签页打开原图（点击待发送/历史消息缩略图）：
   * 先把 data URL 转成 Blob URL，规避部分浏览器对顶层 data: 导航的限制。
   * @param {string} dataUrl 图片的 base64 data URL
   * @returns {void}
   */
  function openImageNewTab(dataUrl) {
    var url = dataUrlToBlobUrl(dataUrl);
    if (!url) url = dataUrl; /* 转换失败：退回直接打开 data URL */
    window.open(url, '_blank');
  }

  /**
   * 把 base64 data URL 转换为 Blob URL（供新标签页顶层打开，规避 data: 导航限制）。
   * @param {string} dataUrl base64 data URL（形如 data:<mime>;base64,<payload>）
   * @returns {string|null} Blob URL；格式非法或转换失败时返回 null
   */
  function dataUrlToBlobUrl(dataUrl) {
    var m = /^data:([^;,]*);base64,([\s\S]*)$/.exec(dataUrl || '');
    if (!m) return null;
    try {
      var bin = atob(m[2]);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return URL.createObjectURL(new Blob([bytes], { type: m[1] || 'application/octet-stream' }));
    } catch (e) {
      return null;
    }
  }

  /**
   * 从粘贴事件中提取图片文件列表（保持剪贴板顺序）：
   * 优先取 DataTransfer.items 中的 image/* 文件项，无则回退 DataTransfer.files。
   * @param {ClipboardEvent} e paste 事件
   * @returns {Array<File>} 图片文件数组（剪贴板无图片时为空数组）
   */
  function extractImageFiles(e) {
    var out = [];
    var dt = e.clipboardData;
    if (!dt) return out;
    var items = dt.items;
    if (items && items.length) {
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        /* 仅保留剪贴板中的图片文件项（file 类 + image/* 类型） */
        if (it.kind === 'file' && it.type && it.type.indexOf('image/') === 0) {
          var f = it.getAsFile();
          if (f) out.push(f);
        }
      }
    }
    if (!out.length && dt.files) {
      for (var j = 0; j < dt.files.length; j++) {
        var fl = dt.files[j];
        if (fl && fl.type && fl.type.indexOf('image/') === 0) out.push(fl);
      }
    }
    return out;
  }

  /**
   * 读取图片文件为 base64 data URL 并加入待发送图片（异步；读取失败时告警）。
   * @param {File} file 剪贴板中的图片文件
   * @returns {void}
   */
  function readImageFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      /* 读取成功：data URL 加入待发送图片（附件条最右） */
      UI.addPendingImage(reader.result);
    };
    reader.onerror = function () {
      /* 读取失败（文件损坏等）：告警提示 */
      UI.showWarning('warnImageRead');
    };
    reader.readAsDataURL(file);
  }

  /**
   * 刷新输入区操作行的行内提示显示：
   * 仅当存在待发送图片且当前模型未启用图片输入（modelSupportsImages === false）时显示，
   * 其余情况隐藏（含无活动模型时）。待发送图片变化与模型能力状态变化时调用。
   * @returns {void}
   */
  function updateImageNote() {
    if (!imgNoteEl) return;
    imgNoteEl.hidden = !(pendingImages.length > 0 && modelSupportsImages === false);
  }

  /* ---------- 警告横幅 ---------- */

  var warningEl = null;

  /**
   * 显示顶部警告条（可关闭）；重复调用复用同一条横幅并更新文案。
   * 用于本地存储不可用等异常场景。文案按 i18n 键绑定，语言切换后随之刷新。
   * @param {string} key i18n 文案键（见 i18n.js 的 STRINGS）
   * @param {Array<*>|null} [args] 模板参数（如 {0} 占位符）；无参数时省略
   * @returns {void}
   */
  UI.showWarning = function (key, args) {
    if (!key) return;
    if (!warningEl) {
      warningEl = document.createElement('div');
      warningEl.className = 'warning-banner';
      var close = make('button', 'warning-close', '×');
      close.type = 'button';
      SSC.I18n.bind(close, 'close', null, 'title');
      close.addEventListener('click', function () {
        /* 关闭警告条并释放引用 */
        if (warningEl && warningEl.parentNode) warningEl.parentNode.removeChild(warningEl);
        warningEl = null;
      });
      warningEl.appendChild(close);
      warningEl.appendChild(make('span', null, ''));
      document.body.appendChild(warningEl);
    }
    SSC.I18n.bind(warningEl.lastChild, key, args || null);
  };

  /* ---------- 语言 ---------- */

  /**
   * 按当前语言重渲染界面（语言切换后调用）：
   * 1. 刷新语言切换按钮上的语言标记（按钮文字是 'EN' / '中' 标记而非文案键，需单独设置）；
   * 2. 用缓存入参重渲染上下文使用指示（其文案由数字与多段拼接而成，无法只靠绑定属性还原）；
   * 3. 其余带 data-i18n* 绑定的元素统一交给 I18n.applyAll 原地刷新——不重建 DOM，
   *    因此进行中的流式消息句柄仍然有效，切换语言不会打断生成。
   * @returns {void}
   */
  UI.applyLanguage = function () {
    /* 逐个刷新语言按钮上的当前语言标记 */
    langToggleBtns.forEach(function (btn) { btn.textContent = SSC.I18n.label(); });
    SSC.I18n.applyAll();
    UI.setContextUsage(ctxInfoData);
  };

  /* ---------- DOM 构建 ---------- */

  /**
   * 创建主题切换按钮（亮/暗双图标由 CSS 按 data-theme 切换显示）。
   * @param {string|null} extraClass 附加 class（如设置页的 'theme-toggle--floating'）
   * @returns {HTMLButtonElement} 主题切换按钮
   */
  function makeThemeToggle(extraClass) {
    var btn = make('button', extraClass ? 'theme-toggle ' + extraClass : 'theme-toggle');
    btn.type = 'button';
    SSC.I18n.bind(btn, 'themeToggle', null, 'title');
    SSC.I18n.bind(btn, 'themeToggle', null, 'aria');
    btn.innerHTML = ICON_MOON + ICON_SUN;
    btn.addEventListener('click', function () {
      /* 点击切换主题 */
      if (handlers.onToggleTheme) handlers.onToggleTheme();
    });
    return btn;
  }

  /**
   * 创建语言切换按钮（按钮文字为当前语言标记：英文 'EN'、中文 '中'，由 applyLanguage 刷新）。
   * @param {string|null} extraClass 附加 class（如设置页的 'lang-toggle--floating'）
   * @returns {HTMLButtonElement} 语言切换按钮
   */
  function makeLangToggle(extraClass) {
    var btn = make('button', extraClass ? 'lang-toggle ' + extraClass : 'lang-toggle', SSC.I18n.label());
    btn.type = 'button';
    SSC.I18n.bind(btn, 'langToggle', null, 'title');
    SSC.I18n.bind(btn, 'langToggle', null, 'aria');
    btn.addEventListener('click', function () {
      /* 点击切换界面语言 */
      if (handlers.onToggleLanguage) handlers.onToggleLanguage();
    });
    langToggleBtns.push(btn);
    return btn;
  }

  /**
   * 读取并校验全局仓库链接：仅当 window.code_repo_link 为非空字符串、且不是占位符值时
   * 才视为有效配置。
   * @returns {string|null} 有效仓库链接；未配置或仍是占位符时返回 null（不显示按钮）
   */
  function readCodeRepoLink() {
    var link = window.code_repo_link;
    if (typeof link !== 'string') return null;
    link = link.trim();
    /* 空值或占位符值：视为未配置 */
    if (!link || link === CODE_REPO_LINK_PLACEHOLDER) return null;
    return link;
  }

  /**
   * 创建 GitHub 仓库按钮（亮/暗双图标由 CSS 按 data-theme 切换显示）。
   * 以 <a> 实现跳转：点击在新标签页打开仓库链接。
   * @param {string} url 仓库链接（已通过 readCodeRepoLink 校验有效）
   * @param {string|null} extraClass 附加 class（如设置页浮动的 'github-btn--floating'）
   * @returns {HTMLAnchorElement} GitHub 按钮
   */
  function makeGithubButton(url, extraClass) {
    var btn = make('a', extraClass ? 'github-btn ' + extraClass : 'github-btn');
    btn.href = url;
    btn.target = '_blank';
    btn.rel = 'noopener noreferrer';
    SSC.I18n.bind(btn, 'githubLink', null, 'title');
    SSC.I18n.bind(btn, 'githubLink', null, 'aria');
    /* 亮色模式显示黑标（light）、暗色模式显示白标（dark），逻辑与主题图标一致 */
    btn.innerHTML =
      '<img class="github-icon github-icon--light" src="resources/github-black.svg" width="16" height="16" alt="" aria-hidden="true" />' +
      '<img class="github-icon github-icon--dark" src="resources/github-white.svg" width="16" height="16" alt="" aria-hidden="true" />';
    return btn;
  }

  /**
   * 构建设置页：标题卡片 + 模型表单（buildModelFields）+ 右上角按钮（GitHub / 语言 / 主题）；
   * 表单提交时回调 handlers.onSave（传已 trim 的表单值）。
   * @param {Element} container 挂载容器
   * @returns {void}
   */
  function buildSettings(container) {
    settingsView = make('div', 'view settings');

    /* 右上角浮动按钮（首次打开尚未配置模型时的唯一入口）：
       GitHub 仓库按钮（仅在配置了有效链接时显示）→ 语言切换 → 主题切换 */
    var codeRepoLink = readCodeRepoLink();
    if (codeRepoLink) {
      settingsView.appendChild(makeGithubButton(codeRepoLink, 'github-btn--floating'));
    }
    settingsView.appendChild(makeLangToggle('lang-toggle--floating'));
    settingsView.appendChild(makeThemeToggle('theme-toggle--floating'));

    var card = make('div', 'settings-card');
    var title = make('h1');
    SSC.I18n.bind(title, 'appName');
    card.appendChild(title);
    var hint = make('p', 'settings-hint');
    SSC.I18n.bind(hint, 'settingsHint');
    card.appendChild(hint);

    var form = make('form');
    settingsModelFields = buildModelFields(form);

    var submit = make('button', 'btn');
    submit.type = 'submit';
    SSC.I18n.bind(submit, 'saveAndStart');
    form.appendChild(submit);

    form.addEventListener('submit', function (e) {
      /* 表单提交：阻止默认刷新，回调 onSave */
      e.preventDefault();
      if (handlers.onSave) handlers.onSave(settingsModelFields.readValues());
    });

    card.appendChild(form);
    settingsView.appendChild(card);
    container.appendChild(settingsView);
  }

  /**
   * 构建主界面：侧边栏（新建会话 + 导入 + 会话列表）+ 主面板（顶栏模型选择/管理与右侧 GitHub/语言/主题按钮、
   * 消息区、输入框与下方操作行（左：上下文窗口使用指示；右：发送/停止，预留更多功能位））；
   * 另建会话操作弹出菜单元素并注册其全局关闭监听（外侧点击 / Esc / resize / 列表滚动）；绑定 Enter 发送等事件。
   * @param {Element} container 挂载容器
   * @returns {void}
   */
  function buildMain(container) {
    mainView = make('div', 'view main');
    mainView.hidden = true;

    /* 侧边栏 */
    sidebarEl = make('div', 'sidebar');
    var newBtn = make('button', 'btn sidebar-new-btn');
    newBtn.type = 'button';
    SSC.I18n.bind(newBtn, 'newChatBtn');
    newBtn.addEventListener('click', function () {
      /* 点击「+ 新建会话」 */
      if (handlers.onNewSession) handlers.onNewSession();
    });
    sidebarEl.appendChild(newBtn);

    /* 「导入」按钮（新建会话下方）：触发隐藏文件选择框，选中导出文件后交 App 解析导入 */
    var importBtn = make('button', 'btn btn-secondary sidebar-import-btn');
    importBtn.type = 'button';
    SSC.I18n.bind(importBtn, 'importChatBtn');
    importBtn.addEventListener('click', function () {
      /* 点击「导入」：打开文件选择框 */
      if (importFileInput) importFileInput.click();
    });
    importFileInput = document.createElement('input');
    importFileInput.type = 'file';
    importFileInput.accept = '.json,application/json';
    importFileInput.hidden = true;
    importFileInput.addEventListener('change', function () {
      /* 选中文件：交给 App 解析与导入；随后复位 value（允许重复选择同一文件） */
      var f = importFileInput.files && importFileInput.files[0];
      importFileInput.value = '';
      if (f && handlers.onImportFile) handlers.onImportFile(f);
    });
    sidebarEl.appendChild(importBtn);
    sidebarEl.appendChild(importFileInput);
    sessionListEl = make('div', 'session-list');
    sidebarEl.appendChild(sessionListEl);

    /* 主面板 */
    var mainPanel = make('div', 'main-panel');

    var header = make('div', 'main-header');

    modelSelect = document.createElement('select');
    modelSelect.className = 'model-select';
    SSC.I18n.bind(modelSelect, 'switchModel', null, 'title');
    modelSelect.addEventListener('change', function () {
      /* 下拉框切换模型 */
      if (handlers.onSelectModel) handlers.onSelectModel(modelSelect.value);
    });
    header.appendChild(modelSelect);

    manageModelsBtn = make('button', 'btn btn-secondary btn-sm');
    manageModelsBtn.type = 'button';
    SSC.I18n.bind(manageModelsBtn, 'manageModels');
    manageModelsBtn.addEventListener('click', function () {
      /* 点击「管理模型」：打开模型管理弹窗 */
      if (handlers.onManageModels) handlers.onManageModels();
    });
    header.appendChild(manageModelsBtn);

    /* 顶栏右侧按钮组：整体推到最右并垂直居中，顺序为 GitHub → 语言切换 → 主题切换 */
    var headerActions = make('div', 'header-actions');

    /* GitHub 仓库按钮：仅当配置了有效仓库链接时才创建（否则不显示） */
    var codeRepoLink = readCodeRepoLink();
    if (codeRepoLink) {
      headerActions.appendChild(makeGithubButton(codeRepoLink));
    }

    /* 语言切换（按钮文字显示当前语言：EN / 中） */
    headerActions.appendChild(makeLangToggle(null));

    /* 主题切换（图标显示当前模式，由 CSS 按 data-theme 切换） */
    themeToggleBtn = makeThemeToggle();
    headerActions.appendChild(themeToggleBtn);
    header.appendChild(headerActions);

    messagesEl = make('div', 'messages');

    emptyStateEl = make('div', 'empty-state');
    var emptyText = make('div', 'empty-text');
    SSC.I18n.bind(emptyText, 'emptyTitle');
    var emptySub = make('div', 'empty-sub');
    SSC.I18n.bind(emptySub, 'emptySub');
    emptyStateEl.appendChild(emptyText);
    emptyStateEl.appendChild(emptySub);
    messagesEl.appendChild(emptyStateEl);

    /* 锁屏面板：活动会话加密而未解锁时替代消息区 + 输入区（默认隐藏） */
    lockEl = make('div', 'lock-panel');
    lockEl.hidden = true;
    var lockIcon = make('div', 'lock-icon');
    lockIcon.setAttribute('aria-hidden', 'true');
    var lockTitle = make('div', 'lock-title');
    SSC.I18n.bind(lockTitle, 'lockTitle');
    lockNameEl = make('div', 'lock-name', '');
    var lockHint = make('div', 'lock-hint');
    SSC.I18n.bind(lockHint, 'lockHint');
    lockFormEl = make('form', 'lock-form');
    lockPwInput = document.createElement('input');
    lockPwInput.type = 'password';
    lockPwInput.required = true;
    lockPwInput.minLength = 4;
    lockPwInput.autocomplete = 'off';
    SSC.I18n.bind(lockPwInput, 'lockPhPassword', null, 'placeholder');
    var unlockBtn = make('button', 'btn lock-unlock-btn');
    unlockBtn.type = 'submit';
    SSC.I18n.bind(unlockBtn, 'unlock');
    lockFormEl.appendChild(lockPwInput);
    lockFormEl.appendChild(unlockBtn);
    lockErrorEl = make('div', 'lock-error');
    lockErrorEl.hidden = true;
    lockFormEl.addEventListener('submit', function (e) {
      /* 提交密码解锁（Enter 或点「解锁」）：读密码回调 App，提交后清空输入 */
      e.preventDefault();
      var pw = lockPwInput.value;
      lockPwInput.value = '';
      if (pw && handlers.onUnlockSubmit) handlers.onUnlockSubmit(pw);
    });
    lockEl.appendChild(lockIcon);
    lockEl.appendChild(lockTitle);
    lockEl.appendChild(lockNameEl);
    lockEl.appendChild(lockHint);
    lockEl.appendChild(lockFormEl);
    lockEl.appendChild(lockErrorEl);

    var inputbar = make('div', 'inputbar');
    inputbarEl = inputbar;

    /* 图片附件缩略图条（输入行上方）：粘贴的图片按粘贴顺序从左向右排列，超出换行；空时隐藏 */
    attachmentsEl = make('div', 'input-attachments');
    attachmentsEl.hidden = true;

    /* 输入框所在行（预留左侧/同排加入功能按钮的空间） */
    var inputRow = make('div', 'input-row');
    inputEl = document.createElement('textarea');
    inputEl.rows = 2;
    SSC.I18n.bind(inputEl, 'inputPlaceholder', null, 'placeholder');
    inputEl.addEventListener('keydown', function (e) {
      /* Enter 发送（Shift+Enter 换行；输入法组合中不触发） */
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (handlers.onSend) handlers.onSend();
      }
    });
    inputEl.addEventListener('paste', function (e) {
      /* 粘贴图片：读取剪贴板中的图片文件加入附件条（顺序 = 粘贴顺序） */
      var files = extractImageFiles(e);
      if (!files.length) return; /* 纯文本粘贴：走浏览器默认行为 */
      e.preventDefault(); /* 剪贴板含图片时阻断默认插入（避免在文本框中插入文件占位文本） */
      files.forEach(function (f) { readImageFile(f); });
    });
    inputRow.appendChild(inputEl);

    /* 输入框下方的操作行：左侧信息组（上下文使用 + 图片提示）左对齐，按钮右对齐，未来可在此行加入更多功能按钮 */
    var inputActions = make('div', 'input-actions');

    /* 左侧信息组：margin-right auto 推到左端（ctx-info 自身不再需要 margin-right auto） */
    var inputActionsLeft = make('div', 'input-actions-left');

    /* 上下文窗口使用指示（默认隐藏；会话载入 / 发送 / 定稿 / 模型切换后由 App 计算并调用 setContextUsage 刷新） */
    ctxInfoEl = make('span', 'ctx-info', '');
    ctxInfoEl.hidden = true;

    /* 行内提示：有待发送图片但当前模型未启用图片输入（默认隐藏；见 updateImageNote / setModelImageSupport） */
    imgNoteEl = make('span', 'img-note');
    SSC.I18n.bind(imgNoteEl, 'imgNoteUnsupported');
    imgNoteEl.hidden = true;

    inputActionsLeft.appendChild(ctxInfoEl);
    inputActionsLeft.appendChild(imgNoteEl);
    inputActions.appendChild(inputActionsLeft);

    sendBtn = make('button', 'btn');
    sendBtn.type = 'button';
    SSC.I18n.bind(sendBtn, 'send');
    sendBtn.addEventListener('click', function () {
      /* 点击「发送」 */
      if (handlers.onSend) handlers.onSend();
    });

    stopBtn = make('button', 'btn btn-secondary');
    stopBtn.type = 'button';
    SSC.I18n.bind(stopBtn, 'stop');
    stopBtn.hidden = true;
    stopBtn.addEventListener('click', function () {
      /* 点击「停止」：中止当前生成 */
      if (handlers.onStop) handlers.onStop();
    });

    inputActions.appendChild(sendBtn);
    inputActions.appendChild(stopBtn);

    inputbar.appendChild(attachmentsEl);
    inputbar.appendChild(inputRow);
    inputbar.appendChild(inputActions);

    mainPanel.appendChild(header);
    mainPanel.appendChild(lockEl);
    mainPanel.appendChild(messagesEl);
    mainPanel.appendChild(inputbar);

    mainView.appendChild(sidebarEl);
    mainView.appendChild(mainPanel);
    container.appendChild(mainView);

    /* 会话操作弹出菜单：fixed 定位（避开侧边栏滚动容器的裁剪与滚动跟随），挂在容器顶层 */
    sessionMenu = make('div', 'session-menu');
    sessionMenu.hidden = true;
    container.appendChild(sessionMenu);

    /* 菜单关闭逻辑：点菜单与锚点之外（document 捕获阶段先于其它点击处理器执行）、
       Esc、窗口尺寸变化、侧边栏列表滚动（锚点与菜单位置脱节） */
    document.addEventListener('click', function (e) {
      /* 点击落在菜单外且不在锚点按钮上：关闭（点在其它行的「...」上则关旧开新） */
      if (sessionMenuOpenId === null) return;
      if (sessionMenu.contains(e.target)) return;
      if (sessionMenuAnchor && sessionMenuAnchor.contains(e.target)) return;
      closeSessionMenu();
    }, true);
    document.addEventListener('keydown', function (e) {
      /* Esc：关闭 */
      if (sessionMenuOpenId !== null && e.key === 'Escape') closeSessionMenu();
    });
    window.addEventListener('resize', function () {
      /* 视口尺寸变化后菜单位置失效：直接关闭 */
      closeSessionMenu();
    });
    sessionListEl.addEventListener('scroll', function () {
      /* 侧边栏滚动时菜单与锚点脱节：关闭 */
      closeSessionMenu();
    }, true);
  }

  /**
   * 构建模型管理弹窗：头部（标题 + 关闭）+ 模型列表 + 模型表单（添加/编辑）；
   * 点击遮罩空白处关闭（按下与松开都须在遮罩上，避免在弹窗内选中文字拖出时误关）；
   * 表单提交时回调 onEditModel（编辑）或 onAddModel（新增）。
   * @param {Element} container 挂载容器
   * @returns {void}
   */
  function buildModelModal(container) {
    modelModal = make('div', 'modal-overlay');
    modelModal.hidden = true;

    modelModalCard = make('div', 'modal-card');

    /* 弹窗头部 */
    var modalHeader = make('div', 'modal-header');
    modelFormTitle = make('h2');
    SSC.I18n.bind(modelFormTitle, 'modelManager');
    var closeBtn = make('button', 'modal-close', '×');
    closeBtn.type = 'button';
    SSC.I18n.bind(closeBtn, 'close', null, 'title');
    closeBtn.addEventListener('click', function () {
      /* 点击弹窗「×」关闭 */
      if (handlers.onCloseModelManager) handlers.onCloseModelManager();
    });
    modalHeader.appendChild(modelFormTitle);
    modalHeader.appendChild(closeBtn);
    modelModalCard.appendChild(modalHeader);

    /* 模型列表 */
    modelListEl = make('div', 'model-list');
    modelModalCard.appendChild(modelListEl);

    /* 模型表单（添加 / 编辑） */
    modelFormEl = make('div', 'model-form');
    modelFormEl.hidden = true;

    modelForm = make('form');
    managerModelFields = buildModelFields(modelForm);

    var formBtnRow = make('div', 'model-form-actions');
    var saveBtn = make('button', 'btn');
    saveBtn.type = 'submit';
    SSC.I18n.bind(saveBtn, 'save');
    var cancelBtn = make('button', 'btn btn-secondary');
    cancelBtn.type = 'button';
    SSC.I18n.bind(cancelBtn, 'cancel');
    cancelBtn.addEventListener('click', function () {
      /* 「取消」：返回模型列表 */
      if (handlers.onBackToModelList) handlers.onBackToModelList();
    });
    formBtnRow.appendChild(saveBtn);
    formBtnRow.appendChild(cancelBtn);
    modelForm.appendChild(formBtnRow);

    modelForm.addEventListener('submit', function (e) {
      /* 表单提交：endpoint/model 必填；编辑态回调 onEditModel，否则 onAddModel */
      e.preventDefault();
      var data = managerModelFields.readValues();
      if (!data.endpoint || !data.model) return;
      if (currentEditId && handlers.onEditModel) {
        handlers.onEditModel(currentEditId, data);
      } else if (handlers.onAddModel) {
        handlers.onAddModel(data);
      }
    });

    modelFormEl.appendChild(modelForm);
    modelModalCard.appendChild(modelFormEl);
    modelModal.appendChild(modelModalCard);

    /* 点击遮罩关闭：仅当鼠标按下的位置也在遮罩上时才关闭，
       避免在弹窗内选中文字、拖出弹窗松开鼠标时误关（此时 click 事件目标同样是遮罩） */
    var downOnOverlay = false;
    modelModal.addEventListener('mousedown', function (e) {
      /* 记录按下位置是否落在遮罩空白处 */
      downOnOverlay = e.target === modelModal;
    });
    modelModal.addEventListener('click', function (e) {
      /* 按下与松开都在遮罩空白处（而非弹窗内容）才关闭 */
      if (e.target === modelModal && downOnOverlay) {
        if (handlers.onCloseModelManager) handlers.onCloseModelManager();
      }
      downOnOverlay = false;
    });

    container.appendChild(modelModal);
  }

  /**
   * 构建会话加密弹窗：头部（标题 + 关闭）+ 表单（密码/确认密码/暗号）+ 安全警告 + 错误行
   * + 操作行（取消 + 提交）+ 移除密码按钮（仅 manage 模式显示）；
   * 点击遮罩关闭（按下与松开都须在遮罩上，避免在弹窗内选中文字拖出时误关）。
   * 两个密码字段带 required + minLength=4 原生校验；提交时回调 onLockSubmit(mode, data)。
   * @param {Element} container 挂载容器
   * @returns {void}
   */
  function buildLockModal(container) {
    lockModal = make('div', 'modal-overlay');
    lockModal.hidden = true;

    var card = make('div', 'modal-card');
    var modalHeader = make('div', 'modal-header');
    lockModalTitle = make('h2');
    SSC.I18n.bind(lockModalTitle, 'lockModalEncryptTitle');
    var closeBtn = make('button', 'modal-close', '×');
    closeBtn.type = 'button';
    SSC.I18n.bind(closeBtn, 'close', null, 'title');
    closeBtn.addEventListener('click', function () {
      /* 点击弹窗「×」关闭 */
      if (handlers.onCloseLockModal) handlers.onCloseLockModal();
    });
    modalHeader.appendChild(lockModalTitle);
    modalHeader.appendChild(closeBtn);
    card.appendChild(modalHeader);

    var body = make('div', 'lock-modal-body');
    lockModalForm = make('form');

    /* 密码字段（label 文案随模式切换：密码 / 新密码） */
    var pwField = make('label', 'field');
    lockPwLabel = make('span');
    SSC.I18n.bind(lockPwLabel, 'fieldPassword');
    lockPw = document.createElement('input');
    lockPw.type = 'password';
    lockPw.required = true;
    lockPw.minLength = 4;
    lockPw.autocomplete = 'new-password';
    SSC.I18n.bind(lockPw, 'phPassword', null, 'placeholder');
    pwField.appendChild(lockPwLabel);
    pwField.appendChild(lockPw);

    /* 确认密码字段 */
    var pw2Field = make('label', 'field');
    var pw2Label = make('span');
    SSC.I18n.bind(pw2Label, 'fieldConfirmPassword');
    lockPw2 = document.createElement('input');
    lockPw2.type = 'password';
    lockPw2.required = true;
    lockPw2.minLength = 4;
    lockPw2.autocomplete = 'new-password';
    SSC.I18n.bind(lockPw2, 'phPassword', null, 'placeholder');
    pw2Field.appendChild(pw2Label);
    pw2Field.appendChild(lockPw2);

    /* 暗号字段（可选：侧边栏替代缺省「已加密会话」文案的自定义名） */
    var codeField = make('label', 'field');
    var codeLabel = make('span');
    SSC.I18n.bind(codeLabel, 'fieldCode');
    lockCode = document.createElement('input');
    lockCode.type = 'text';
    lockCode.maxLength = 30;
    lockCode.autocomplete = 'off';
    SSC.I18n.bind(lockCode, 'phCode', null, 'placeholder');
    codeField.appendChild(codeLabel);
    codeField.appendChild(lockCode);

    lockModalForm.appendChild(pwField);
    lockModalForm.appendChild(pw2Field);
    lockModalForm.appendChild(codeField);

    /* 安全警告：无找回密码机制（两种模式均显示，换钥遗忘新密码同样丢数据） */
    var warn = make('div', 'lock-modal-warn');
    SSC.I18n.bind(warn, 'lockModalWarn');
    body.appendChild(warn);

    lockModalError = make('div', 'lock-modal-error');
    lockModalError.hidden = true;
    body.appendChild(lockModalError);

    /* 操作行：取消 + 提交（提交按钮文案随模式：加密 / 保存）；
       必须挂在表单内部，type=submit 才能触发提交 */
    var actions = make('div', 'lock-modal-actions');
    var cancelBtn = make('button', 'btn btn-secondary');
    cancelBtn.type = 'button';
    SSC.I18n.bind(cancelBtn, 'cancel');
    cancelBtn.addEventListener('click', function () {
      /* 「取消」：关闭弹窗 */
      if (handlers.onCloseLockModal) handlers.onCloseLockModal();
    });
    lockSubmitBtn = make('button', 'btn');
    lockSubmitBtn.type = 'submit';
    SSC.I18n.bind(lockSubmitBtn, 'lockModalEncryptBtn');
    actions.appendChild(cancelBtn);
    actions.appendChild(lockSubmitBtn);
    lockModalForm.appendChild(actions);
    body.appendChild(lockModalForm);

    /* 移除密码（仅 manage 模式显示；点击后由 App 弹确认） */
    lockRemoveBtn = make('button', 'btn btn-secondary btn-danger lock-remove-btn');
    lockRemoveBtn.type = 'button';
    SSC.I18n.bind(lockRemoveBtn, 'removeLockBtn');
    lockRemoveBtn.hidden = true;
    lockRemoveBtn.addEventListener('click', function () {
      /* 点击「移除密码」：回调 App（弹确认后解密回明文） */
      if (handlers.onRemoveLock) handlers.onRemoveLock();
    });
    body.appendChild(lockRemoveBtn);

    card.appendChild(body);
    lockModal.appendChild(card);

    lockModalForm.addEventListener('submit', function (e) {
      /* 提交（密码/确认经原生 required+minLength 校验）：回调 App 执行加密 / 换钥 */
      e.preventDefault();
      if (handlers.onLockSubmit) {
        handlers.onLockSubmit(lockModalMode, {
          password: lockPw.value,
          confirm: lockPw2.value,
          code: String(lockCode.value || '').trim()
        });
      }
    });

    /* 点击遮罩关闭：仅当鼠标按下的位置也在遮罩上时才关闭，
       避免在弹窗内选中文字、拖出弹窗松开鼠标时误关（此时 click 事件目标同样是遮罩） */
    var downOnOverlay = false;
    lockModal.addEventListener('mousedown', function (e) {
      /* 记录按下位置是否落在遮罩空白处 */
      downOnOverlay = e.target === lockModal;
    });
    lockModal.addEventListener('click', function (e) {
      /* 按下与松开都在遮罩空白处（而非弹窗内容）才关闭 */
      if (e.target === lockModal && downOnOverlay) {
        if (handlers.onCloseLockModal) handlers.onCloseLockModal();
      }
      downOnOverlay = false;
    });

    container.appendChild(lockModal);
  }

  /**
   * 构建导入（加密会话密码）弹窗：遮罩 + 卡片（标题 / 提示 / 密码字段 / 错误行 / 取消+提交）；
   * 关闭路径：取消按钮 / 「×」/ 点遮罩 → handlers.onImportCancel；提交 → handlers.onImportPasswordSubmit。
   * @param {Element} container 挂载容器（主容器 #app）
   * @returns {void}
   */
  function buildImportModal(container) {
    importModal = make('div', 'modal-overlay');
    importModal.hidden = true;

    var card = make('div', 'modal-card');
    var modalHeader = make('div', 'modal-header');
    var title = make('h2');
    SSC.I18n.bind(title, 'importModalTitle');
    var closeBtn = make('button', 'modal-close', '×');
    closeBtn.type = 'button';
    SSC.I18n.bind(closeBtn, 'close', null, 'title');
    closeBtn.addEventListener('click', function () {
      /* 点击弹窗「×」关闭 */
      if (handlers.onImportCancel) handlers.onImportCancel();
    });
    modalHeader.appendChild(title);
    modalHeader.appendChild(closeBtn);
    card.appendChild(modalHeader);

    var body = make('div', 'lock-modal-body');
    var hint = make('div', 'lock-modal-warn');
    SSC.I18n.bind(hint, 'importModalHint');
    body.appendChild(hint);

    importModalForm = make('form');
    var pwField = make('label', 'field');
    var pwLabel = make('span');
    SSC.I18n.bind(pwLabel, 'fieldPassword');
    importPw = document.createElement('input');
    importPw.type = 'password';
    importPw.required = true;
    importPw.autocomplete = 'current-password';
    SSC.I18n.bind(importPw, 'phPassword', null, 'placeholder');
    pwField.appendChild(pwLabel);
    pwField.appendChild(importPw);
    importModalForm.appendChild(pwField);

    importModalError = make('div', 'lock-modal-error');
    importModalError.hidden = true;
    importModalForm.appendChild(importModalError);

    /* 操作行：取消 + 提交（提交按钮须在表单内部，type=submit 才能触发提交） */
    var actions = make('div', 'lock-modal-actions');
    var cancelBtn = make('button', 'btn btn-secondary');
    cancelBtn.type = 'button';
    SSC.I18n.bind(cancelBtn, 'cancel');
    cancelBtn.addEventListener('click', function () {
      /* 「取消」：停止导入（已导入会话保留） */
      if (handlers.onImportCancel) handlers.onImportCancel();
    });
    var submitBtn = make('button', 'btn');
    submitBtn.type = 'submit';
    SSC.I18n.bind(submitBtn, 'importModalBtn');
    actions.appendChild(cancelBtn);
    actions.appendChild(submitBtn);
    importModalForm.appendChild(actions);
    body.appendChild(importModalForm);

    importModalForm.addEventListener('submit', function (e) {
      /* 提交（密码经原生 required 校验非空）：交 App 解密校验当前目标 bundle */
      e.preventDefault();
      if (handlers.onImportPasswordSubmit) handlers.onImportPasswordSubmit(importPw.value);
    });

    card.appendChild(body);
    importModal.appendChild(card);

    /* 点击遮罩关闭（与锁屏弹窗同约定：按下与松开都在遮罩空白处才关闭） */
    var downOnOverlay = false;
    importModal.addEventListener('mousedown', function (e) {
      downOnOverlay = e.target === importModal;
    });
    importModal.addEventListener('click', function (e) {
      if (e.target === importModal && downOnOverlay) {
        if (handlers.onImportCancel) handlers.onImportCancel();
      }
      downOnOverlay = false;
    });

    container.appendChild(importModal);
  }

  /**
   * 打开导入弹窗（清空密码与错误后显示并聚焦）；幂等。
   * @returns {void}
   */
  UI.openImportModal = function () {
    if (!importModal) return;
    if (importPw) importPw.value = '';
    UI.setImportModalError(null);
    importModal.hidden = false;
    if (importPw) importPw.focus();
  };

  /**
   * 关闭导入弹窗；幂等。
   * @returns {void}
   */
  UI.closeImportModal = function () {
    if (!importModal) return;
    importModal.hidden = true;
  };

  /**
   * 设置导入弹窗内联错误文案（密码错误等）；key 为 null 时清除。
   * @param {string|null} key i18n 文案键（如 'lockWrongPassword'）；null = 清除
   * @returns {void}
   */
  UI.setImportModalError = function (key) {
    if (!importModalError) return;
    if (key) {
      importModalError.hidden = false;
      SSC.I18n.bind(importModalError, key);
    } else {
      importModalError.hidden = true;
    }
  };

  /* 模型表单常规字段定义（设置页与模型管理表单共用，新增字段只需改 MODEL_FIELDS / MODEL_ADVANCED_FIELDS 两处）。
     字段属性：key（表单值键）/ textKey（标签的 i18n 键）/ phKey（placeholder 的 i18n 键）/ type / required；
     可选 —— numeric（仅纯数字：input 事件实时剔除非数字字符，移动端数字键盘）、
     maxLen（数字位数上限）、fallback（字段缺失时回填的值，如上下文窗口缺省）、
     hint（function(value) → { key: string, args: Array<*>|null }：输入框下方提示文案的 i18n 键与参数，
     随输入与填充刷新） */
  var MODEL_FIELDS = [
    { key: 'label', textKey: 'fieldLabel', phKey: 'phLabel', type: 'text', required: false },
    { key: 'endpoint', textKey: 'fieldEndpoint', phKey: 'phEndpoint', type: 'text' },
    { key: 'model', textKey: 'fieldModel', phKey: 'phModel', type: 'text' },
    { key: 'apiKey', textKey: 'fieldApiKey', phKey: 'phApiKey', type: 'password', required: false } /* 可留空：本地端点无 key */
  ];

  /* 高级选项字段定义（渲染在折叠的 <details> 内，见 buildModelFields；各项均有缺省行为：
     上下文窗口留空 = 缺省 128K，图片输入不勾选 = 禁用，思考强度留空 = 请求体不带该字段；表单打开时默认折叠） */
  var MODEL_ADVANCED_FIELDS = [
    /* 上下文窗口大小：纯数字（token 数），留空按缺省 128K（131072）处理，为后续上下文窗口管理预留 */
    {
      key: 'contextWindow',
      textKey: 'fieldContextWindow',
      phKey: 'phContextWindow',
      type: 'text',
      required: false,
      numeric: true,
      maxLen: 9,
      fallback: '131072',
      hint: function (v) {
        var n = parseInt(v, 10);
        /* 未填有效正整数 → 提示缺省；否则显示对应 k 大小 */
        return (Number.isFinite(n) && n > 0) ? { key: 'ctxHintApprox', args: [formatK(n)] } : { key: 'ctxHintDefault' };
      }
    },
    /* 图片输入支持：复选框；勾选才启用（readValues 返回 'true'），默认不启用；
       未启用时请求（含历史）含图片会被拒绝发送（见 app.js 的拦截） */
    {
      key: 'supportsImages',
      textKey: 'fieldSupportsImages',
      type: 'checkbox',
      required: false,
      hint: function () {
        return { key: 'supportsImagesHint' };
      }
    },
    /* 思考强度：自由文本（任意自定义值，不限制格式）；留空 = 请求体不带该字段（按服务器缺省） */
    {
      key: 'thinkingIntensity',
      textKey: 'fieldThinkingIntensity',
      phKey: 'phThinkingIntensity',
      type: 'text',
      required: false,
      hint: function () {
        return { key: 'thinkingIntensityHint' };
      }
    }
  ];

  /**
   * 按字段 hint 函数的返回值（i18n 键 + 模板参数）重绑定提示行文案。
   * @param {Element} el .field-hint 提示行元素
   * @param {function(string): {key: string, args: Array<*>|null}} fn 字段的 hint 函数
   * @param {string} value 当前输入值
   * @returns {void}
   */
  function applyHint(el, fn, value) {
    var r = fn(value) || {};
    SSC.I18n.bind(el, r.key, r.args || null);
  }

  /**
   * 统一取表单字段当前的「字符串形态」值：复选框为 'true'/''，文本类字段取原始 value（未 trim）。
   * @param {HTMLInputElement} input input 元素
   * @param {boolean} isCheck 是否复选框字段
   * @returns {string}
   */
  function fieldInputValue(input, isCheck) {
    return isCheck ? (input.checked ? 'true' : '') : input.value;
  }

  /**
   * 构建单个模型表单字段：<label class="field"> 包裹 input（复选框字段额外加 field-check class，
   * 标签文字与复选框同行而非置顶）；numeric 字段实时剔除非数字字符并限长；hint 字段在输入框下方
   * 渲染提示行并随输入刷新。
   * @param {object} f 字段定义（见 MODEL_FIELDS / MODEL_ADVANCED_FIELDS）
   * @param {Object<string, HTMLInputElement>} inputs 按字段 key 收集 input 元素（写入）
   * @param {Array<object>} hintEls 收集提示行 { key, el, fn }（写入；填充值后需同步刷新）
   * @returns {Element} 字段容器（<label class="field">）
   */
  function makeField(f, inputs, hintEls) {
    var isCheck = f.type === 'checkbox';
    var field = make('label', isCheck ? 'field field-check' : 'field');
    var input = document.createElement('input');
    input.type = f.type;
    input.required = f.required !== false;
    input.autocomplete = 'off';
    var labelEl = make('span', isCheck ? 'field-check-label' : null);
    SSC.I18n.bind(labelEl, f.textKey);
    if (isCheck) {
      /* 复选框：input 在前、标签文字在后（同行布局） */
      field.appendChild(input);
      field.appendChild(labelEl);
    } else {
      if (f.phKey) SSC.I18n.bind(input, f.phKey, null, 'placeholder');
      if (f.numeric) {
        /* 纯数字：移动端数字键盘（inputmode）；pattern 仅作声明；位数上限防溢出 */
        input.setAttribute('inputmode', 'numeric');
        input.setAttribute('pattern', '[0-9]*');
        if (f.maxLen != null) input.maxLength = f.maxLen;
      }
      field.appendChild(labelEl);
      field.appendChild(input);
      if (f.type === 'password') {
        /* 密码字段：输入框内右侧加「显示/隐藏」切换按钮（切换 input type，图标随状态换） */
        var pwToggle = make('button', 'pw-toggle');
        pwToggle.type = 'button';
        pwToggle.innerHTML = ICON_EYE_OPEN;
        SSC.I18n.bind(pwToggle, 'pwReveal', null, 'title');
        SSC.I18n.bind(pwToggle, 'pwReveal', null, 'aria');
        pwToggle.addEventListener('click', function () {
          /* 切换明文/掩码显示（button 在 label 内也不会触发焦点转移） */
          var revealed = input.type === 'password';
          input.type = revealed ? 'text' : 'password';
          pwToggle.innerHTML = revealed ? ICON_EYE_CLOSED : ICON_EYE_OPEN;
          SSC.I18n.bind(pwToggle, revealed ? 'pwConceal' : 'pwReveal', null, 'title');
          SSC.I18n.bind(pwToggle, revealed ? 'pwConceal' : 'pwReveal', null, 'aria');
        });
        field.appendChild(pwToggle);
      }
    }
    var hint = null;
    if (typeof f.hint === 'function') {
      /* 提示行位于输入框下方 */
      hint = make('span', 'field-hint');
      applyHint(hint, f.hint, fieldInputValue(input, isCheck));
      field.appendChild(hint);
      hintEls.push({ key: f.key, el: hint, fn: f.hint });
    }
    input.addEventListener('input', function () {
      if (f.numeric) {
        /* 仅保留数字（覆盖粘贴/自动填充场景） */
        var clean = input.value.replace(/[^0-9]/g, '');
        if (clean !== input.value) input.value = clean;
      }
      if (hint) applyHint(hint, f.hint, fieldInputValue(input, isCheck)); /* 同步更新输入框下方提示 */
    });
    inputs[f.key] = input;
    return field;
  }

  /**
   * 构建模型表单字段区（设置页与模型管理共用，字段定义见 MODEL_FIELDS / MODEL_ADVANCED_FIELDS）：
   * 常规字段（label/endpoint/model/apiKey）直接展示；高级选项（上下文窗口大小/图片输入支持/思考强度）
   * 放在默认折叠的 <details> 内（编辑到非缺省高级设置时自动展开，见 fillValues）。
   * numeric 字段实时剔除非数字字符（仅纯数字）并限长；hint 字段在输入框下方渲染提示行并随输入刷新。
   * @param {HTMLFormElement} form 字段要追加到其上的 form 元素
   * @returns {{ inputs: Object<string, HTMLInputElement>, readValues: function(): object, fillValues: function(object|null): void }}
   *   inputs 按字段 key 索引；readValues 读取已 trim 的表单值（复选框为 'true'/''）；fillValues 按模型对象预填
   */
  function buildModelFields(form) {
    var inputs = {};
    var hintEls = []; /* { key, el, fn }：填充值后需同步刷新的提示行 */
    var allFields = MODEL_FIELDS.concat(MODEL_ADVANCED_FIELDS);

    MODEL_FIELDS.forEach(function (f) {
      form.appendChild(makeField(f, inputs, hintEls));
    });

    /* 高级选项：默认折叠的 <details>，含上下文窗口大小、图片输入支持与思考强度 */
    var advancedEl = make('details', 'model-advanced');
    var summaryEl = make('summary');
    SSC.I18n.bind(summaryEl, 'advancedOptions');
    advancedEl.appendChild(summaryEl);
    MODEL_ADVANCED_FIELDS.forEach(function (f) {
      advancedEl.appendChild(makeField(f, inputs, hintEls));
    });
    form.appendChild(advancedEl);

    return {
      inputs: inputs,
      /**
       * 读取表单当前值（已 trim；复选框为 'true'/''），key 与 MODEL_FIELDS + MODEL_ADVANCED_FIELDS 对齐。
       * @returns {object} { label, endpoint, model, apiKey, contextWindow, supportsImages, thinkingIntensity }（均为 string；
       *   contextWindow 为纯数字串或空串；supportsImages 为 'true' 或 ''；thinkingIntensity 为任意自定义值或空串）
       */
      readValues: function () {
        var data = {};
        allFields.forEach(function (f) {
          data[f.key] = f.type === 'checkbox'
            ? (inputs[f.key].checked ? 'true' : '')
            : String(inputs[f.key].value || '').trim();
        });
        return data;
      },
      /**
       * 填充表单（新增传 null，编辑传模型对象）；字段缺失时用 fallback 预填（如上下文窗口缺省值），否则清空；
       * 复选框按模型的 supportsImages 勾选（仅 true 勾选）。
       * 填充后同步刷新各提示行文案，并在编辑到「高级设置有非缺省值」的模型时自动展开高级选项。
       * @param {object|null} modelData 模型配置对象；null = 新增（清空或按 fallback 预填）
       */
      fillValues: function (modelData) {
        allFields.forEach(function (f) {
          if (f.type === 'checkbox') {
            inputs[f.key].checked = !!(modelData && modelData[f.key] === true);
          } else {
            inputs[f.key].value = modelData && modelData[f.key] != null ? String(modelData[f.key])
              : (f.fallback != null ? f.fallback : '');
          }
        });
        hintEls.forEach(function (h) { applyHint(h.el, h.fn, inputs[h.key].value); });
        /* 高级选项默认折叠；编辑到高级设置非缺省的模型（启用图片输入、自定义上下文窗口或填写思考强度）时自动展开 */
        var dirty = false;
        if (modelData) {
          if (modelData.supportsImages === true) dirty = true;
          if (typeof modelData.contextWindow === 'number' &&
              modelData.contextWindow !== SSC.DB.DEFAULT_CONTEXT_WINDOW) dirty = true;
          if (typeof modelData.thinkingIntensity === 'string' && modelData.thinkingIntensity !== '') dirty = true;
        }
        advancedEl.open = dirty;
      }
    };
  }

  /**
   * 填充 token 用量小字区（助手消息与压缩记录共用）：
   * u 为 null 或全部字段均为 null 时清空并隐藏；否则有值字段按 输入/输出/缓存命中/解码速度/首字延迟 顺序显示，缺失字段省略。
   * @param {Element} el .msg-usage 容器
   * @param {object|null} u { inputTokens: number|null 输入 token, outputTokens: number|null 输出 token, cachedTokens: number|null 缓存命中输入 token,
   *   decodeTps: number|null 解码速度（输出 token/秒，客户端计时）, ttftMs: number|null 首字延迟（毫秒，客户端计时） }
   * @returns {void}
   */
  function fillUsageEl(el, u) {
    var hasAny =
      u &&
      (u.inputTokens != null ||
        u.outputTokens != null ||
        u.cachedTokens != null ||
        u.decodeTps != null ||
        u.ttftMs != null);
    if (!hasAny) {
      el.innerHTML = '';
      el.hidden = true;
      return;
    }
    el.innerHTML = '';
    /* 按固定顺序拼接片段，缺失字段省略，段间用“·”分隔；各片段绑定 i18n 键（参数为已格式化的数值） */
    var parts = [];
    if (u.inputTokens != null) parts.push({ key: 'usageInput', args: [formatTokens(u.inputTokens)] });
    if (u.outputTokens != null) parts.push({ key: 'usageOutput', args: [formatTokens(u.outputTokens)] });
    if (u.cachedTokens != null) parts.push({ key: 'usageCached', args: [formatTokens(u.cachedTokens)] });
    if (u.decodeTps != null) parts.push({ key: 'usageSpeed', args: [formatTps(u.decodeTps)] });
    if (u.ttftMs != null) parts.push({ key: 'usageTtft', args: [formatDuration(u.ttftMs)] });
    parts.forEach(function (p, i) {
      if (i > 0) el.appendChild(make('span', 'msg-usage-sep', '·'));
      var item = make('span', 'msg-usage-item');
      SSC.I18n.bind(item, p.key, p.args);
      el.appendChild(item);
    });
    el.hidden = false;
  }

  /**
   * 把 token 数格式化为千分位字符串（气泡下方小字展示用），按当前语言对应的 locale 分组。
   * @param {number} n token 数
   * @returns {string} 如 "12,345"（非有限值返回 "0"）
   */
  function formatTokens(n) {
    var v = Number(n);
    return Number.isFinite(v) ? Math.round(v).toLocaleString(SSC.I18n.locale()) : '0';
  }

  /**
   * 把解码速度（输出 token/秒）格式化为小字展示串：小于 100 保留一位小数，否则取整，单位 tok/s。
   * @param {number} tps 解码速度（输出 token/秒，正数）
   * @returns {string} 如 "12.3 tok/s" / "350 tok/s"（非有限值或非正数返回 ""）
   */
  function formatTps(tps) {
    var v = Number(tps);
    if (!Number.isFinite(v) || v <= 0) return '';
    return (v < 100 ? v.toFixed(1) : String(Math.round(v))) + ' tok/s';
  }

  /**
   * 把时长（毫秒）格式化为小字展示串：不足 1 秒取整显示毫秒，否则保留一位小数显示秒。
   * @param {number} ms 时长（毫秒，非负）
   * @returns {string} 如 "850 ms" / "1.2 s"（非有限值或负数返回 ""）
   */
  function formatDuration(ms) {
    var v = Number(ms);
    if (!Number.isFinite(v) || v < 0) return '';
    return v < 1000 ? Math.round(v) + ' ms' : (v / 1000).toFixed(1) + ' s';
  }

  /**
   * 把 token 数格式化为近似 k 大小（上下文窗口字段提示用）。
   * @param {number} n token 数
   * @returns {string} 如 "128K" / "976.6K"；非有限或非正值返回 ""
   */
  function formatK(n) {
    var v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '';
    var k = Math.round(v / 1024 * 10) / 10;
    return (k % 1 === 0) ? String(k) + 'K' : k.toFixed(1) + 'K';
  }

  /**
   * DOM 快捷创建：创建元素并可选设置 className 与文本内容。
   * @param {string} tag 标签名（如 'div'）
   * @param {string|null} cls CSS class（null 时跳过）
   * @param {string|null} text 文本内容（null 时跳过）
   * @returns {Element} 创建的元素
   */
  function make(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  /**
   * 消息区滚动到底部。
   * @returns {void}
   */
  function scrollToBottom() {
    if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  SSC.UI = UI;
})();
