/*
 * ui.js — UI module: rendering (settings page / main view / model management / messages) + event binding.
 *
 * Texts: every UI string comes from SSC.I18n (see i18n.js); this file contains no hardcoded natural-language text.
 * Static elements are bound with I18n.bind while being built (which writes the data-i18n* attributes), dynamic elements
 * are bound when created or updated, and after a language switch UI.applyLanguage → I18n.applyAll re-renders them in
 * place, so the DOM never has to be rebuilt.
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
    onDeleteVersion: null,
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
  var settingsModelFields; /* settings page model form (the field container returned by buildModelFields) */
  var messagesEl, inputEl, sendBtn, stopBtn;
  var chatAreaEl, chatVeilEl; /* chat area wrapper (messages + edit veil) and the edit-mode veil overlay (hidden unless a message is being edited) */
  var ctxInfoEl; /* context window usage indicator (left end of the action row below the input area; hidden by default) */
  var ctxInfoData = null; /* arguments of the most recent setContextUsage call (used to re-render the indicator text after a language switch) */
  var modelSelect, manageModelsBtn, themeToggleBtn;
  var langToggleBtns = []; /* language switch buttons (one in the main top bar, one floating on the settings page; the button text is the language marker, so it needs a dedicated refresh) */
  var modelModal, modelModalCard;
  var modelListEl, modelFormEl, modelForm, modelFormTitle;
  var managerModelFields; /* model management model form (the field container returned by buildModelFields) */
  var currentEditId = null;
  var sidebarEl, sessionListEl;
  var sessionMenu; /* session action popup menu (fixed positioning, opened by the "..." button at the right end of a session row) */
  var sessionMenuOpenId = null; /* id of the session whose menu is currently open; null = menu closed */
  var sessionMenuAnchor = null; /* anchor button of the currently open menu (the "..." button, used for highlighting and outside-click detection) */
  var versionMenu; /* fork version management panel (fixed positioning, opened by the "n versions" label of a fork node) */
  var versionMenuAnchor = null; /* anchor element (the "n versions" label button) of the currently open panel; null = panel closed */
  var activeSessionIdUi = null; /* current active session id (set by setSessions; used to gray out export while generating) */
  var streamingUi = false; /* generating flag (set by setStreaming; only the active session can be generating) */
  var importFileInput = null; /* file picker of the "import" button (hidden) */
  var importModal, importPw, importModalError, importModalForm; /* import (encrypted session password) modal and its elements */
  var emptyStateEl;
  var inputbarEl; /* input area container (hidden while locked, restored after unlocking) */
  var lockEl, lockNameEl, lockPwInput, lockErrorEl, lockFormEl; /* lock screen panel (main area) */
  var lockModal, lockModalTitle, lockPwLabel, lockPw, lockPw2, lockCode, lockModalError, lockSubmitBtn, lockRemoveBtn, lockModalForm;
  var lockModalMode = 'encrypt'; /* current mode of the encryption modal ('encrypt' set password / 'manage' change password) */
  var unlockedSet = new Set(); /* set of unlocked (key held in memory) session ids, used to render the sidebar lock icon state */
  var editingNodeId = null; /* id of the user node currently being edited (UI-side mirror, used by the edit/cancel button logic) */
  var pendingImages = []; /* images pending send (base64 data URLs; array order = paste order = display order from left to right; memory only, never persisted) */
  var attachmentsEl = null; /* image attachment thumbnail strip (above the input row; hidden when there are no pending images) */
  var MAX_PENDING_IMAGES = 10; /* maximum number of images attached to a single message (excess is warned about and ignored) */
  var modelSupportsImages = false; /* whether the current model supports image input (synced by App via setModelImageSupport; drives the inline hint in the input area) */
  var imgNoteEl = null; /* inline hint in the input area action row: pending images exist but the current model does not support image input */

  /* Icon markers: the graphics live in separate SVG files under resources/ and are rendered by CSS through mask (the
     color follows the button's currentColor; see the mask rules for .theme-icon / .edit-icon / .cancel-icon in
     styles.css).
     The theme icon shows a sun in light mode and a moon in dark mode; CSS switches the visible one based on data-theme. */
  var ICON_MOON = '<span class="theme-icon theme-icon--moon" aria-hidden="true"></span>';
  var ICON_SUN = '<span class="theme-icon theme-icon--sun" aria-hidden="true"></span>';
  /* edit icon (pencil; used by the message edit button) */
  var ICON_EDIT = '<span class="edit-icon" aria-hidden="true"></span>';
  /* cancel icon (×; the edit button switches to this icon once a message enters edit mode) */
  var ICON_CANCEL = '<span class="cancel-icon" aria-hidden="true"></span>';
  /* password show/hide toggle icons (for password fields such as API Key):
     an open eye while the value is hidden (click to reveal), a crossed-out eye while the value is visible (click to hide) */
  var ICON_EYE_OPEN = '<span class="eye-icon" aria-hidden="true"></span>';
  var ICON_EYE_CLOSED = '<span class="eye-icon eye-icon--closed" aria-hidden="true"></span>';

  /* GitHub repository link placeholder: index.html assigns this value by default to mean "not configured"; the GitHub
     Action replaces it with the real address on deploy.
     The sentinel value is hard to match by accident, so even an accidental visit does not jump to a real page */
  var CODE_REPO_LINK_PLACEHOLDER = '__CODE_REPO_LINK_PLACEHOLDER__';

  /* ---------- Initialization ---------- */

  /**
   * Initialize the UI: build the settings page, the main view and the model management modal inside the container, showing
   * the settings page by default.
   * @param {Element} container mount container (#app)
   * @returns {void}
   */
  UI.init = function (container) {
    container.innerHTML = '';
    langToggleBtns = []; /* the old buttons were cleared with the container, so applyLanguage does not refresh detached elements */
    buildSettings(container);
    buildMain(container);
    buildModelModal(container);
    buildLockModal(container);
    buildImportModal(container);
    // Show the settings page by default; App switches via showSettings / showMain
    UI.showSettings();
  };

  /**
   * Register event handlers (App-layer callbacks): only the keys present in h are overridden, the rest keep their current value.
   * @param {object} h handler set (keys match the internal handlers, values are functions)
   * @returns {void}
   */
  UI.setHandlers = function (h) {
    for (var key in handlers) {
      if (h.hasOwnProperty(key) && h[key]) handlers[key] = h[key];
    }
  };

  /* ---------- View switching ---------- */

  /**
   * Show the settings page (hiding the main view) and focus the endpoint input.
   * @returns {void}
   */
  UI.showSettings = function () {
    if (settingsView) settingsView.hidden = false;
    if (mainView) mainView.hidden = true;
    if (settingsModelFields) settingsModelFields.inputs.endpoint.focus();
  };

  /**
   * Show the main view (hiding the settings page) and focus the input box.
   * @returns {void}
   */
  UI.showMain = function () {
    if (mainView) mainView.hidden = false;
    if (settingsView) settingsView.hidden = true;
    UI.focusInput();
  };

  /**
   * Focus the message input box.
   * @returns {void}
   */
  UI.focusInput = function () {
    if (inputEl) inputEl.focus();
  };

  /* ---------- Model selector ---------- */

  /**
   * Fill the header model dropdown (shows the label, falling back to the model name when there is no label).
   * @param {Array<object>} models array of model configs { id, label, model, ... }
   * @param {string|null} activeId id of the currently active model (its entry is selected)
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

  /* ---------- Model management modal ---------- */

  /**
   * Open the model management modal and render the model list (the title is always "Model management").
   * @param {Array<object>} models array of model configs
   * @param {string|null} activeId id of the currently active model (its row gets the active style)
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
   * Close the model management modal.
   * @returns {void}
   */
  UI.closeModelManager = function () {
    if (modelModal) modelModal.hidden = true;
  };

  /**
   * Show the model form (add or edit): switches the modal content to the form and pre-fills the values.
   * @param {object|null} modelData null = add; a model object = edit (records currentEditId)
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
   * Render the model list inside the model management modal: each row has name/endpoint plus "edit" and "delete" buttons;
   * clicking a row switches the model (the currently active row does not trigger), and an "+ Add model" button is appended
   * at the bottom.
   * @param {Array<object>} models array of model configs
   * @param {string|null} activeId id of the currently active model
   * @returns {void}
   */
  function renderModelList(models, activeId) {
    modelListEl.innerHTML = '';
    modelListEl.hidden = false;

    /* render one row per model (name + endpoint + edit/delete buttons; clicking the row switches) */
    models.forEach(function (m) {
      var isActive = m.id === activeId;
      var item = make('div', 'model-item' + (isActive ? ' active' : ''));

      var nameRow = make('div', 'model-item-name');
      nameRow.appendChild(make('span', 'model-dot' + (isActive ? ' active' : ''), ''));
      nameRow.appendChild(make('span', null, m.label || m.model));
      /* image input support badge: only shown for models with image input enabled */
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
        /* edit button (stops propagation so it does not trigger the row-wide model switch) */
        e.stopPropagation();
        if (handlers.onShowEditForm) handlers.onShowEditForm(m.id);
      });
      var delBtn = make('button', 'btn btn-secondary btn-sm btn-danger');
      delBtn.type = 'button';
      SSC.I18n.bind(delBtn, 'delete');
      delBtn.addEventListener('click', function (e) {
        /* delete button (stops propagation so it does not trigger the row-wide model switch) */
        e.stopPropagation();
        if (handlers.onDeleteModel) handlers.onDeleteModel(m.id);
      });
      btnRow.appendChild(editBtn);
      btnRow.appendChild(delBtn);
      item.appendChild(btnRow);

      // Clicking the row switches the model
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
      /* clicking "+ Add model": open the add form */
      if (handlers.onShowAddForm) handlers.onShowAddForm();
    });
    modelListEl.appendChild(addBtn);
  }

  /* ---------- Session list ---------- */

  /**
   * Sync the set of unlocked sessions (called by App after encrypt / unlock / re-key / remove password / re-lock / delete
   * session): the three states of the sidebar lock icon (can encrypt / needs unlock / unlocked and can re-lock) depend on it.
   * @param {Array<string>} ids list of currently unlocked session ids
   * @returns {void}
   */
  UI.setUnlockedSessions = function (ids) {
    unlockedSet = new Set(ids || []);
  };

  /**
   * Render the sidebar session list (a missing title shows "New session"; an unlocked encrypted session shows its decrypted
   * title; while locked it shows the passcode or the default "Encrypted session").
   * Each row has a lock icon (not encrypted = can encrypt / encrypted and locked = needs unlock / unlocked = can re-lock) and a
   * "..." action button; clicking the row switches session.
   * An unlocked encrypted session is highlighted in blue across the whole row (title + lock icon) to show that it is decrypted.
   * Rendering rebuilds all rows, so an open action menu is closed first.
   * @param {Array<object>} sessions array of sessions { id, title, encrypted, encCode, ... }
   * @param {string|null} activeId id of the currently active session (gets the active style)
   * @returns {void}
   */
  UI.setSessions = function (sessions, activeId) {
    if (!sessionListEl) return;
    activeSessionIdUi = activeId;
    closeSessionMenu(); /* the rows are about to be rebuilt, so an open menu and its anchor become invalid */
    sessionListEl.innerHTML = '';
    /* render one row per session (lock icon + title + "..." action button; clicking the row switches) */
    sessions.forEach(function (s) {
      var unlocked = s.encrypted && unlockedSet.has(s.id);
      var item = make('div', 'session-item' + (s.id === activeId ? ' active' : '') + (unlocked ? ' unlocked' : ''));

      /* lock icon: three states (not encrypted = can encrypt / encrypted and locked / unlocked and can re-lock), with matching text */
      var lock = make('button', 'session-lock' + (s.encrypted ? (unlocked ? ' unlocked' : ' locked') : ''));
      lock.type = 'button';
      SSC.I18n.bind(lock, !s.encrypted ? 'lockIconEncrypt'
        : (unlocked ? 'lockIconRelock' : 'lockIconUnlock'), null, 'title');
      lock.addEventListener('click', function (e) {
        /* lock icon (stops propagation so it does not trigger the row-wide switch): App handles the encryption-state branches */
        e.stopPropagation();
        if (handlers.onSessionLock) handlers.onSessionLock(s.id);
      });
      item.appendChild(lock);

      var title = make('span', 'session-title');
      /* with content, use the data itself (no binding, so a language switch cannot overwrite user content); otherwise bind the default text */
      if (s.encrypted) {
        /* unlocked: show the decrypted title; locked: show only the passcode (or the default "Encrypted session" when none is set) */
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
        /* "..." (stops propagation so it does not trigger the row-wide switch): toggle this session's action menu */
        e.stopPropagation();
        if (sessionMenuOpenId === s.id) closeSessionMenu();
        else openSessionMenu(s, more);
      });
      item.appendChild(title);
      item.appendChild(more);
      item.addEventListener('click', function () {
        /* clicking the row switches the session (the currently active session does not trigger) */
        if (s.id !== activeId && handlers.onSwitchSession) {
          handlers.onSwitchSession(s.id);
        }
      });
      sessionListEl.appendChild(item);
    });
  };

  /* ---------- Session action popup menu (opened by the "..." button at the right end of a session row; holds encrypt / delete etc.) ---------- */

  /**
   * Open the action popup menu of a session: build the items from the session encryption state (not encrypted = encrypt /
   * encrypted and locked = unlock / unlocked = manage encryption + restore encryption, plus export / delete),
   * positioned fixed below the "..." button (right edges aligned; flipped upwards when there is not enough room below).
   * @param {object} s session object { id, encrypted, ... } (captured at render time and possibly stale on click; only id and
   *   encryption state are used)
   * @param {Element} anchor the "..." button (positioning anchor; gets the open class while the menu is open)
   * @returns {void}
   */
  function openSessionMenu(s, anchor) {
    closeSessionMenu(); /* reset the state and the old anchor highlight */
    sessionMenuOpenId = s.id;
    sessionMenuAnchor = anchor;
    sessionMenu.innerHTML = '';

    var unlocked = s.encrypted && unlockedSet.has(s.id);
    if (unlocked) {
      /* unlocked: two encryption items — "manage encryption" opens the management modal; "restore encryption" re-locks (same behavior as the lock icon) */
      var manageItem = make('button', 'session-menu-item');
      manageItem.type = 'button';
      SSC.I18n.bind(manageItem, 'sessionMenuManage');
      manageItem.addEventListener('click', function () {
        /* manage encryption (change password / passcode / remove password): close the menu first, then let App open the modal */
        closeSessionMenu();
        if (handlers.onSessionManage) handlers.onSessionManage(s.id);
      });
      sessionMenu.appendChild(manageItem);

      var relockItem = make('button', 'session-menu-item');
      relockItem.type = 'button';
      SSC.I18n.bind(relockItem, 'sessionMenuReLock');
      relockItem.addEventListener('click', function () {
        /* restore encryption (re-lock): close the menu first, then hand over to App (same branch as clicking the sidebar lock icon) */
        closeSessionMenu();
        if (handlers.onSessionReLock) handlers.onSessionReLock(s.id);
      });
      sessionMenu.appendChild(relockItem);
    } else {
      /* not encrypted / encrypted and locked: a single encryption item whose text follows the state; clicking uses the same branch as the lock icon */
      var encKey = !s.encrypted ? 'sessionMenuEncrypt' : 'sessionMenuUnlock';
      var encItem = make('button', 'session-menu-item');
      encItem.type = 'button';
      SSC.I18n.bind(encItem, encKey);
      encItem.addEventListener('click', function () {
        /* encrypt / unlock: close the menu first, then let App branch on the encryption state */
        closeSessionMenu();
        if (handlers.onSessionLock) handlers.onSessionLock(s.id);
      });
      sessionMenu.appendChild(encItem);
    }

    /* export item: unavailable while generating (only the active session can be generating) — grayed out and unclickable, with a hover hint explaining why */
    var exportBusy = streamingUi && s.id === activeSessionIdUi;
    var exportItem = make('button', 'session-menu-item' + (exportBusy ? ' session-menu-item--disabled' : ''));
    exportItem.type = 'button';
    SSC.I18n.bind(exportItem, 'sessionMenuExport');
    if (exportBusy) SSC.I18n.bind(exportItem, 'sessionMenuExportBusyHint', null, 'title');
    exportItem.addEventListener('click', function () {
      /* export: when not generating, close the menu first, then hand over to App (raw read → packaging → trigger download) */
      if (exportBusy) return;
      closeSessionMenu();
      if (handlers.onExportSession) handlers.onExportSession(s.id, exportName(s));
    });
    sessionMenu.appendChild(exportItem);

    var delItem = make('button', 'session-menu-item session-menu-item--danger');
    delItem.type = 'button';
    SSC.I18n.bind(delItem, 'deleteSessionBtn');
    delItem.addEventListener('click', function () {
      /* delete session: close the menu first, then hand over to App (App shows a confirmation dialog) */
      closeSessionMenu();
      if (handlers.onDeleteSession) handlers.onDeleteSession(s.id);
    });
    sessionMenu.appendChild(delItem);

    /* fixed positioning: right edges aligned with the button; flips upwards when there is not enough room below; clamped into the viewport when it would overflow left/right */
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
   * Session display name used for the export file name: plaintext sessions use the title; encrypted sessions use the passcode
   * (when no passcode is set and the session is unlocked, the title is used; while locked the title is invisible, so the default
   * text is used).
   * @param {object} s session record
   * @returns {string} display name (never empty)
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
   * Close the session action popup menu (clears the open state and the anchor highlight; idempotent).
   * @returns {void}
   */
  function closeSessionMenu() {
    if (sessionMenuOpenId === null) return;
    sessionMenuOpenId = null;
    if (sessionMenuAnchor) sessionMenuAnchor.classList.remove('open');
    sessionMenuAnchor = null;
    if (sessionMenu) sessionMenu.hidden = true;
  }

  /* ---------- Lock screen panel (replaces the message area + input area while the active session is encrypted and locked) ---------- */

  /**
   * Show the lock screen panel (active session encrypted and locked): hide the message area and input area, show the session
   * display name and the password form.
   * @param {string} name session display name (the passcode or the default "Encrypted session", resolved by App before passing)
   * @returns {void}
   */
  UI.setLock = function (name) {
    if (!lockEl) return;
    if (lockNameEl) lockNameEl.textContent = name || '';
    if (lockPwInput) lockPwInput.value = '';
    UI.setLockError(null);
    lockEl.hidden = false;
    if (chatAreaEl) chatAreaEl.hidden = true; /* hide the whole chat area (including the edit veil) while locked */
    if (inputbarEl) inputbarEl.hidden = true;
    if (lockPwInput) lockPwInput.focus();
  };

  /**
   * Hide the lock screen panel and restore the message area and input area (after a session finishes loading / a new session
   * is created etc.).
   * @returns {void}
   */
  UI.clearLock = function () {
    if (lockEl) lockEl.hidden = true;
    if (lockNameEl) lockNameEl.textContent = '';
    if (lockPwInput) lockPwInput.value = '';
    UI.setLockError(null);
    if (chatAreaEl) chatAreaEl.hidden = false;
    if (inputbarEl) inputbarEl.hidden = false;
  };

  /**
   * Set the inline error text in the lock screen panel (wrong password etc.); key null clears it.
   * @param {string|null} key i18n message key (e.g. 'lockWrongPassword'); null = clear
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

  /* ---------- Session encryption modal (set password / change password / remove password) ---------- */

  /**
   * Open the session encryption modal:
   * mode 'encrypt' = set a password for a plaintext session (title "Encrypt this session", password / confirm password /
   * passcode + warning + encrypt button);
   * mode 'manage' = manage an unlocked session (title "Session encryption", new password / confirm password / passcode
   * pre-filled + remove password button).
   * @param {string} mode 'encrypt' | 'manage'
   * @param {string} code existing passcode (pre-filled in manage mode; may be an empty string)
   * @returns {void}
   */
  UI.openLockModal = function (mode, code) {
    if (!lockModal) return;
    lockModalMode = mode === 'manage' ? 'manage' : 'encrypt';
    SSC.I18n.bind(lockModalTitle, lockModalMode === 'encrypt' ? 'lockModalEncryptTitle' : 'lockModalManageTitle');
    SSC.I18n.bind(lockPwLabel, lockModalMode === 'encrypt' ? 'fieldPassword' : 'fieldNewPassword');
    SSC.I18n.bind(lockSubmitBtn, lockModalMode === 'encrypt' ? 'lockModalEncryptBtn' : 'save');
    lockRemoveBtn.hidden = lockModalMode !== 'manage'; /* removing the password is only available for unlocked sessions */
    lockPw.value = '';
    lockPw2.value = '';
    lockCode.value = code || '';
    UI.setLockModalError(null);
    lockModal.hidden = false;
    lockPw.focus();
  };

  /**
   * Close the session encryption modal (cancel / × / clicking the backdrop; called by App after successful encryption).
   * @returns {void}
   */
  UI.closeLockModal = function () {
    if (lockModal) lockModal.hidden = true;
  };

  /**
   * Set the inline error text in the encryption modal (passwords do not match / too short / operation failed etc.); key null clears it.
   * @param {string|null} key i18n message key; null = clear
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
   * Clear every message in the message area and restore the "start a new conversation" empty-state hint.
   * Also drops the edit-mode visuals (veil + dim + highlight mirror), since no edited message survives the clearing.
   * @returns {void}
   */
  UI.clearMessages = function () {
    if (!messagesEl) return;
    closeVersionMenu(); /* the version bars (panel anchors) are about to be removed: an open panel would detach from its anchor */
    var msgs = messagesEl.querySelectorAll('.msg');
    for (var i = 0; i < msgs.length; i++) msgs[i].parentNode.removeChild(msgs[i]);
    if (emptyStateEl) emptyStateEl.hidden = false;
    /* the edited message is gone with them: drop the edit visuals here too, so no caller can leave the veil dimming an empty area
       (a later setEditing(nodeId) re-applies them once the new messages are rendered) */
    editingNodeId = null;
    if (chatVeilEl) chatVeilEl.hidden = true;
    messagesEl.classList.remove('edit-dim');
  };

  /* ---------- Messages ---------- */

  /**
   * Append a message (text == null means the content will be filled in later by streaming).
   * Reasoning area of assistant messages: shown only when the model outputs reasoning_content (grayed out, collapsible);
   * the body bubble is rendered only once body text starts arriving, and the body is rendered as Markdown (SSC.Markdown);
   * user messages are shown as plain text; user messages with images (opts.images) show thumbnails below the text inside the
   * bubble, left to right in paste order (wrapping when they overflow), and clicking a thumbnail opens the original image in a
   * new tab.
   * Assistant messages additionally get a small token usage area (hidden by default; shown via handle.usage(...) once the API
   * returns usage).
   * @param {string} role 'user' | 'assistant' (any other value is rendered with assistant styling)
   * @param {string|null} text initial text; null = streaming message (the bubble is deferred until the first body text appears;
   *   shown immediately when images are attached)
   * @param {object|null} opts { id: string node id (for edit highlighting / positioning), versions: Array<{id: string, active: boolean, preview: string}> fork version list,
   *   images: Array<string> image data URLs carried by the message (paste order, user messages only) }
   * @returns {{ update: function, thinkUpdate: function, thinkDone: function, finalize: function, usage: function }} message handle (see methods below)
   */
  UI.addMessage = function (role, text, opts) {
    if (emptyStateEl) emptyStateEl.hidden = true;
    var msg = make('div', 'msg ' + role);
    if (opts && opts.id) msg.setAttribute('data-node-id', opts.id);

    var roleEl = make('div', 'role');
    SSC.I18n.bind(roleEl, role === 'user' ? 'roleUser' : 'roleAssistant');

    /* reasoning area (assistant messages only; the whole block is hidden when there is no reasoning content) */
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
        /* toggle the expanded state of the reasoning area (collapsed→expanded, expanded→collapsed) */
        setThinkExpanded(thinkBody.hidden);
      });

      think.appendChild(thinkToggle);
      think.appendChild(thinkBody);
    }

    var bubble = make('div', 'bubble');
    var content = make('div', 'content');
    if (text != null) {
      /* assistant messages: Markdown rendering; user messages: plain text (pre-wrap) */
      if (role === 'assistant') SSC.Markdown.renderInto(content, text, false);
      else content.textContent = text;
    }

    /* image row (only user messages may carry images): thumbnails below the text, left to right in paste order (flex-wrap) */
    var imagesEl = null;
    if (opts && opts.images && opts.images.length) {
      imagesEl = make('div', 'msg-images');
      opts.images.forEach(function (url) {
        /* one thumbnail per image (click to view the original; historical messages have no delete button) */
        imagesEl.appendChild(makeImageThumb(url, false, null));
      });
    }

    var error = make('div', 'error');
    error.hidden = true;

    /* small token usage area (assistant messages only; stays hidden while the API returns no usage) */
    var usageEl = null;
    if (role === 'assistant') {
      usageEl = make('div', 'msg-usage');
      usageEl.hidden = true;
    }

    bubble.appendChild(content);
    if (imagesEl) bubble.appendChild(imagesEl);
    bubble.appendChild(error);
    /* for streaming messages (text == null) the bubble is deferred until body text starts arriving (image-only messages have content and are shown immediately) */
    if (text == null && !imagesEl) bubble.hidden = true;

    msg.appendChild(roleEl);
    if (think) msg.appendChild(think);
    msg.appendChild(bubble);
    if (usageEl) msg.appendChild(usageEl);
    appendMessageMeta(msg, role, opts);
    messagesEl.appendChild(msg);
    scrollToBottom();

    /**
     * Expand/collapse the reasoning area (syncs aria-expanded and the arrow glyph; on expand it syncs the full text and scrolls to
     * the bottom).
     * @param {boolean} on true = expand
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
     * Reasoning finished (called when the body starts / on finalize): stop the animation and auto-collapse if expanded.
     * @param {boolean} completed true = the reasoning phase completed its output (the label becomes "thinking done");
     *   false = stopped / interrupted by an error (the label stays "thinking")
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
       * Reasoning incremental update: show the reasoning area and start the animation on first appearance; when expanded, sync the
       * full text and scroll to the bottom.
       * @param {string|null} t complete reasoning text so far (null is ignored)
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
       * Reasoning finished (same as the internal thinkDone).
       * @param {boolean} completed whether the reasoning is complete
       */
      thinkDone: thinkDone,
      /**
       * Body streaming incremental update: finish the reasoning area, show the bubble, replace the full text and add the
       * streaming style.
       * @param {string} t complete body text so far
       */
      update: function (t) {
        thinkDone(true); /* body text has started, so the reasoning phase is necessarily over */
        if (bubble.hidden) bubble.hidden = false;
        SSC.Markdown.renderInto(content, t, true);
        content.classList.add('streaming');
        scrollToBottom();
      },
      /**
       * Finalize: remove the streaming style; show placeholder text when there is no content; show errors inline when there is one.
       * @param {string} t final body text (empty = no content, show the placeholder)
       * @param {string|null} errText error description; null = no error
       * @param {boolean} stopped whether the user stopped it voluntarily (affects the placeholder text)
       * @param {boolean} muted whether the error text uses muted styling (for "generation interrupted" style notices)
       */
      finalize: function (t, errText, stopped, muted) {
        thinkDone(!errText && !stopped); /* the reasoning counts as complete only when the stream ended normally */
        content.classList.remove('streaming');
        if (t) {
          SSC.Markdown.renderInto(content, t, false);
        } else if (!errText) {
          /* The placeholder text is bound on a child span: if body text is rendered later it replaces the span together with its
             binding, so no stale binding survives that would overwrite the body on a language switch */
          content.textContent = '';
          var ph = make('span');
          SSC.I18n.bind(ph, stopped ? 'stoppedNoContent' : 'noContent');
          content.appendChild(ph);
          content.classList.add('placeholder');
        }
        if (bubble.hidden) bubble.hidden = false; /* also show the placeholder/error when stopped or failed after reasoning only */
        if (errText) {
          /* The error text was resolved by the producer (api.js / app.js) in the language of that moment and may already be persisted
             with the node, so it is deliberately not bound to i18n here: it is historical record and stays as-is after a language switch */
          error.textContent = errText;
          error.hidden = false;
          if (muted) error.classList.add('muted');
        }
        scrollToBottom();
      },
      /**
       * Show this round's token usage and timings in small print below the bubble (delegates to fillUsageEl; hidden when every field
       * is null).
       * @param {object|null} u { inputTokens: number|null input tokens, outputTokens: number|null output tokens, cachedTokens: number|null cached input tokens,
       *   decodeTps: number|null decode speed (output tokens/second), ttftMs: number|null time to first token (ms) }
       */
      usage: function (u) {
        if (usageEl) fillUsageEl(usageEl, u);
      }
    };
  };

  /**
   * Switch the presentation of a single edit/cancel button: in edit mode it shows the "cancel" icon and hint, otherwise the edit
   * pencil icon. The button element itself is unchanged (the same .edit-btn); only the icon, text and class are swapped.
   * @param {HTMLButtonElement} btn the .edit-btn button
   * @param {boolean} isEditing true = this message is being edited (shows the cancel icon)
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
   * Bind the row text of a compression record (.sum-text): when override is non-empty that state key is used (compressing / failed /
   * interrupted), otherwise the "done" text is rendered (with the count appended when there is one, choosing the key by English
   * plural rules).
   * @param {Element} el the .sum-text text element
   * @param {string|null} override message key of the overriding state ('sumCompressing' | 'sumFailed' | 'sumInterrupted'); null = done
   * @param {number} count number of messages compressed away (0 = do not show the count)
   * @returns {void}
   */
  function bindSummaryLabel(el, override, count) {
    if (override) { SSC.I18n.bind(el, override); return; }
    if (count) SSC.I18n.bindCount(el, 'sumDoneCount', count);
    else SSC.I18n.bind(el, 'sumDone');
  }

  /**
   * Append a context-compression record (a special message, not a regular bubble):
   * by default it shows a single row (state text + number of messages compressed away), while the full compressed context is hidden
   * by default and can be revealed by clicking the row (an interaction similar to the reasoning area); small print below the record
   * shows the token usage of that compression request.
   * When opts.versions has more than one entry, a fork version switcher is attached (a compression record can also be a fork point).
   * @param {string|null} text full summary text initially; null = streaming (the record is in the "compressing context…" state)
   * @param {object|null} opts { id: string node id, count: number messages compressed away (shown on the record row),
   *   versions: Array<{id: string, active: boolean, preview: string}> fork version list }
   * @returns {{ update: function, finalize: function, usage: function, thinkUpdate: function, thinkDone: function }}
   *   message handle (interface aligned with addMessage; think* are no-ops)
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

    if (text == null) msg.classList.add('active'); /* compressing: pulsing indicator */

    toggle.addEventListener('click', function () {
      /* expand/collapse the full compressed text (no response when there is no content) */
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
     * Expand/collapse the full compressed text (syncs aria-expanded and the arrow; on expand it syncs the full text and scrolls to
     * the bottom).
     * @param {boolean} on true = expand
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
       * Full compressed text incremental update: when expanded, sync the full text and scroll to the bottom.
       * @param {string|null} t complete summary text so far (null is ignored)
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
      /** No-op: compression records have no reasoning area (keeps the handle interface aligned with addMessage) */
      thinkUpdate: function () {},
      /** No-op: same as above */
      thinkDone: function () {},
      /**
       * Finalize: switch the record text to the done/failed/interrupted state; show errors inline when there is one.
       * @param {string} t final full summary text (empty = no content, no expandable area is shown)
       * @param {string|null} errText error description; null = no error
       * @param {boolean} stopped whether the user stopped it voluntarily (affects the record text)
       * @param {boolean} muted whether the error text uses muted styling (for interruption-style notices)
       */
      finalize: function (t, errText, stopped, muted) {
        if (typeof t === 'string' && t) buf = t;
        msg.classList.remove('active');
        bindSummaryLabel(label, errText ? 'sumFailed' : (stopped ? 'sumInterrupted' : null), count);
        if (!buf) {
          body.hidden = true; /* no content: do not show the expandable area */
        } else if (!body.hidden) {
          body.textContent = buf;
          body.scrollTop = body.scrollHeight;
        }
        if (errText) {
          /* the error text is resolved by the producer and passed in (and may already be persisted); same as addMessage: no i18n binding */
          error.textContent = errText;
          error.hidden = false;
          if (muted) error.classList.add('muted');
        }
        scrollToBottom();
      },
      /**
       * Show this compression request's token usage and timings in small print below the record (stays hidden when every field is null).
       * @param {object|null} u { inputTokens: number|null, outputTokens: number|null, cachedTokens: number|null,
       *   decodeTps: number|null decode speed (output tokens/second), ttftMs: number|null time to first token (ms) }
       */
      usage: function (u) {
        fillUsageEl(usageEl, u);
      }
    };
  };

  /**
   * Action area below a message: fork version switcher (shown when there is more than 1 version; the "n versions" label
   * opens the version management panel with per-version preview and delete) + edit button (user messages only).
   * Compression records (role='summary') may only carry a version switcher and have no edit button.
   * @param {Element} msg the .msg container
   * @param {string} role 'user' | 'assistant' | 'summary' (any other value is treated with assistant styling)
   * @param {object|null} opts { id: string, versions: Array<{id, active, preview}> } (see addMessage)
   * @returns {void} adds nothing when there is no fork and the message is not editable
   */
  function appendMessageMeta(msg, role, opts) {
    if (!opts) return;
    var hasForks = opts.versions && opts.versions.length > 1;
    var canEdit = role === 'user' && !!opts.id;
    if (!hasForks && !canEdit) return;

    var meta = make('div', 'msg-meta');
    if (hasForks) {
      var forks = make('div', 'forks');
      /* the label is a button: clicking it toggles the version management panel (preview / delete versions) */
      var forksLabel = make('button', 'forks-label');
      forksLabel.type = 'button';
      /* the version count is always > 1 here (hasForks condition), so English needs no singular variant */
      SSC.I18n.bind(forksLabel, 'versionsLabel', [opts.versions.length]);
      SSC.I18n.bind(forksLabel, 'versionsMenuTitle', null, 'title');
      forksLabel.addEventListener('click', function () {
        /* "n versions" label: toggle this fork node's version panel (clicking it again closes the panel) */
        if (versionMenuAnchor === forksLabel) closeVersionMenu();
        else openVersionMenu(forksLabel, opts.versions);
      });
      forks.appendChild(forksLabel);
      /* one switch button per version (numbered 1..n, the current version highlighted) */
      opts.versions.forEach(function (v, idx) {
        var b = make('button', 'fork-btn' + (v.active ? ' active' : ''), String(idx + 1));
        b.type = 'button';
        SSC.I18n.bind(b, 'switchToVersion', [idx + 1], 'title');
        b.addEventListener('click', function () {
          /* version button: switch to the corresponding version branch */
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
        /* edit/cancel button: this message is in edit mode → cancel editing; otherwise enter edit mode */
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

  /* ---------- Input ---------- */

  /**
   * Read the input box text (trimmed).
   * @returns {string} input content
   */
  UI.getInputText = function () {
    return inputEl ? inputEl.value.trim() : '';
  };

  /**
   * Clear the input box (text + pending image attachment strip).
   * @returns {void}
   */
  UI.clearInput = function () {
    if (inputEl) inputEl.value = '';
    UI.clearPendingImages();
  };

  /**
   * Fill text into the input box (pre-filling the original content when editing a historical message).
   * @param {string|null} t text to fill in (clears the box when null/undefined)
   * @returns {void}
   */
  UI.setInputText = function (t) {
    if (inputEl) inputEl.value = t == null ? '' : t;
  };

  /**
   * Read the images currently pending send in the input area (a copy; order = paste order).
   * @returns {Array<string>} array of base64 data URLs (empty array when there are no pending images)
   */
  UI.getPendingImages = function () {
    return pendingImages.slice();
  };

  /**
   * Read the pending images and clear the attachment strip (called on send: the images leave with the new message node).
   * @returns {Array<string>} the pending image data URLs read out (paste order); the attachment strip is now empty
   */
  UI.takePendingImages = function () {
    var out = pendingImages.slice();
    UI.clearPendingImages();
    return out;
  };

  /**
   * Clear all pending images (clearing the input box / cancelling an edit / creating a new session etc.).
   * @returns {void}
   */
  UI.clearPendingImages = function () {
    pendingImages.length = 0;
    if (attachmentsEl) {
      attachmentsEl.innerHTML = '';
      attachmentsEl.hidden = true;
    }
    updateImageNote(); /* image removed → refresh the inline hint */
  };

  /**
   * Set the pending images as a whole (pre-filling the original message's images when entering edit mode; parts beyond the
   * per-message limit are ignored with a warning).
   * @param {Array<string>} arr array of image data URLs (copied before storing; order = display order)
   * @returns {void}
   */
  UI.setPendingImages = function (arr) {
    UI.clearPendingImages();
    (arr || []).forEach(function (url) { UI.addPendingImage(url); });
    updateImageNote(); /* images pre-filled → refresh the inline hint */
  };

  /**
   * Append one pending image (the end of the array = the rightmost position of the attachment strip) and render its thumbnail;
   * beyond the per-message limit (MAX_PENDING_IMAGES) it warns and ignores the image. Memory only, never persisted.
   * @param {string} dataUrl base64 data URL of the image
   * @returns {boolean} true = appended; false = invalid input or over the limit and ignored
   */
  UI.addPendingImage = function (dataUrl) {
    if (typeof dataUrl !== 'string' || !dataUrl) return false;
    if (pendingImages.length >= MAX_PENDING_IMAGES) {
      UI.showWarning('warnImageLimit', [MAX_PENDING_IMAGES]);
      return false;
    }
    pendingImages.push(dataUrl);
    updateImageNote(); /* new image → refresh the "current model does not support image input" inline hint */
    if (!attachmentsEl) return true;
    var thumb = makeImageThumb(dataUrl, true, function () {
      /* the × in the top-right corner of a hovered thumbnail was clicked: remove this pending image */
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
   * Tell the UI whether the current model supports image input (App calls this after model switch/add/edit/delete/startup):
   * it drives the inline hint in the input area — shown only while pending images exist and support is disabled.
   * @param {boolean} on whether the current model supports image input
   * @returns {void}
   */
  UI.setModelImageSupport = function (on) {
    modelSupportsImages = !!on;
    updateImageNote();
  };

  /**
   * Highlight the message bubble being edited and dim the rest of the chat area behind a veil overlay (nodeId null clears
   * all highlights and hides the veil).
   * Defensive: when nodeId does not match any rendered message (the branch was switched/imported away from it) the edit state is
   * dropped instead of showing the veil over the whole chat area with no message lifted above it; editingNodeId mirrors the effective
   * result, not the argument.
   * @param {string|null} nodeId id of the node being edited
   * @returns {void}
   */
  UI.setEditing = function (nodeId) {
    if (!messagesEl) return;
    var id = nodeId || null;
    var msgs = messagesEl.querySelectorAll('.msg[data-node-id]');
    var target = null;
    for (var i = 0; i < msgs.length; i++) {
      /* the rendered message carrying this node id, if any */
      if (id && msgs[i].getAttribute('data-node-id') === id) { target = msgs[i]; break; }
    }
    if (!target) id = null; /* not rendered here: no highlight could be shown, so there must be no veil either */
    editingNodeId = id;
    /* edit veil: dims the whole chat area while a message is being edited (the edited message is lifted above it via z-index) */
    var dim = !!id;
    if (chatVeilEl) chatVeilEl.hidden = !dim;
    messagesEl.classList.toggle('edit-dim', dim);
    for (var j = 0; j < msgs.length; j++) {
      /* sync the highlight and the edit/cancel button icon: only the target message is in edit mode */
      var isEditing = !!target && msgs[j] === target;
      msgs[j].classList.toggle('editing', isEditing);
      var btn = msgs[j].querySelector('.edit-btn');
      if (btn) updateEditButton(btn, isEditing);
    }
  };

  /**
   * Toggle the generating UI state (on = true: sending disabled, stop button shown).
   * @param {boolean} on true = generating
   * @returns {void}
   */
  UI.setStreaming = function (on) {
    streamingUi = !!on; /* the gray-out logic of the session menu "export" item depends on this */
    if (sendBtn) sendBtn.disabled = !!on;
    if (stopBtn) stopBtn.hidden = !on;
  };

  /**
   * Update the context window usage indicator at the left end of the action row below the input area:
   * shows "context xx.x% · used/window" (thousands separators); estimated values get "(estimated)" appended;
   * when the branch contains compression records the tooltip notes that. (includes compression summaries).
   * The indicator is hidden when info is null or the window size is invalid.
   * @param {object|null} info { percent: number usage percentage (may exceed 100), used: number used tokens (last round input + output), window: number context window size,
   *   estimated: boolean whether the value is an estimate, basis: string estimation basis ('anchor'=anchor+delta / 'full'=full-text estimate /
   *   'mixed'=input reported by the API + output estimated from text; only used in the tooltip when estimated),
   *   hasSummary: boolean whether the current branch contains compression records }
   * @returns {void}
   */
  UI.setContextUsage = function (info) {
    if (!ctxInfoEl) return;
    ctxInfoData = info || null; /* cache the arguments: applyLanguage re-renders from them in the new language after a language switch */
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

  /* ---------- Image attachments (pasted images: thumbnails / view original) ---------- */

  /**
   * Build one image thumbnail (shared by the input attachment strip and historical message bubbles):
   * the thumbnail is a <button> wrapping an <img> (click → view the original in a new tab);
   * when removable is true it also carries a × button in the top-right corner (shown on hover, used to delete from the attachment strip).
   * @param {string} dataUrl base64 data URL of the image
   * @param {boolean} removable whether to add the delete × button (true for the input attachment strip only)
   * @param {function(): void|null} onRemove delete callback (only called when removable)
   * @returns {Element} .img-thumb container element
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
      /* clicking the thumbnail: view the original in a new tab */
      openImageNewTab(dataUrl);
    });
    wrap.appendChild(view);
    if (removable && onRemove) {
      var del = make('button', 'img-thumb-del', '×');
      del.type = 'button';
      SSC.I18n.bind(del, 'imageRemoveTitle', null, 'title');
      SSC.I18n.bind(del, 'imageRemoveAria', null, 'aria');
      del.addEventListener('click', function (e) {
        /* clicking ×: delete this image (stops propagation so it does not trigger "view original") */
        e.stopPropagation();
        onRemove();
      });
      wrap.appendChild(del);
    }
    return wrap;
  }

  /**
   * Open the original image in a new tab (clicking a pending or historical thumbnail):
   * the data URL is first converted into a Blob URL to avoid the top-level data: navigation restrictions of some browsers.
   * @param {string} dataUrl base64 data URL of the image
   * @returns {void}
   */
  function openImageNewTab(dataUrl) {
    var url = dataUrlToBlobUrl(dataUrl);
    if (!url) url = dataUrl; /* conversion failed: fall back to opening the data URL directly */
    window.open(url, '_blank');
  }

  /**
   * Convert a base64 data URL into a Blob URL (so it can be opened at the top level of a new tab, avoiding data: navigation
   * restrictions).
   * @param {string} dataUrl base64 data URL (of the form data:<mime>;base64,<payload>)
   * @returns {string|null} Blob URL; null when the format is invalid or the conversion fails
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
   * Extract the image file list from a paste event (preserving clipboard order):
   * prefers the image/* file items in DataTransfer.items, falling back to DataTransfer.files when there are none.
   * @param {ClipboardEvent} e paste event
   * @returns {Array<File>} array of image files (empty array when the clipboard has no images)
   */
  function extractImageFiles(e) {
    var out = [];
    var dt = e.clipboardData;
    if (!dt) return out;
    var items = dt.items;
    if (items && items.length) {
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        /* keep only the image file items in the clipboard (kind file + type image/*) */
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
   * Read an image file as a base64 data URL and add it to the pending images (async; warns when reading fails).
   * @param {File} file image file from the clipboard
   * @returns {void}
   */
  function readImageFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      /* read succeeded: add the data URL to the pending images (rightmost position of the attachment strip) */
      UI.addPendingImage(reader.result);
    };
    reader.onerror = function () {
      /* read failed (corrupted file etc.): show a warning */
      UI.showWarning('warnImageRead');
    };
    reader.readAsDataURL(file);
  }

  /**
   * Refresh the inline hint in the input area action row:
   * shown only while pending images exist and the current model does not support image input (modelSupportsImages === false),
   * hidden otherwise (including when there is no active model). Called when the pending images or the model capability changes.
   * @returns {void}
   */
  function updateImageNote() {
    if (!imgNoteEl) return;
    imgNoteEl.hidden = !(pendingImages.length > 0 && modelSupportsImages === false);
  }

  /* ---------- Warning banner ---------- */

  var warningEl = null;

  /**
   * Show the top warning bar (dismissible); repeated calls reuse the same banner and update its text.
   * Used for abnormal situations such as unavailable local storage. The text is bound to an i18n key and refreshes with a
   * language switch.
   * @param {string} key i18n message key (see STRINGS in i18n.js)
   * @param {Array<*>|null} [args] template arguments (e.g. the {0} placeholder); omitted when there are none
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
        /* close the warning bar and release the reference */
        if (warningEl && warningEl.parentNode) warningEl.parentNode.removeChild(warningEl);
        warningEl = null;
      });
      warningEl.appendChild(close);
      warningEl.appendChild(make('span', null, ''));
      document.body.appendChild(warningEl);
    }
    SSC.I18n.bind(warningEl.lastChild, key, args || null);
  };

  /* ---------- Language ---------- */

  /**
   * Re-render the interface in the current language (called after a language switch):
   * 1. refresh the language marker on the language switch buttons (the button text is the 'EN' / '中' marker rather than a
   *    message key, so it must be set separately);
   * 2. re-render the context usage indicator from the cached arguments (its text is assembled from numbers and several pieces,
   *    so it cannot be restored from binding attributes alone);
   * 3. hand every other element with data-i18n* bindings to I18n.applyAll for in-place refresh — the DOM is not rebuilt, so
   *    the handles of in-flight streaming messages remain valid and a language switch never interrupts generation.
   * @returns {void}
   */
  UI.applyLanguage = function () {
    /* refresh the current-language marker on each language button */
    langToggleBtns.forEach(function (btn) { btn.textContent = SSC.I18n.label(); });
    SSC.I18n.applyAll();
    UI.setContextUsage(ctxInfoData);
  };

  /* ---------- DOM building ---------- */

  /**
   * Create the theme toggle button (the light/dark icons are switched by CSS based on data-theme).
   * @param {string|null} extraClass extra class (e.g. 'theme-toggle--floating' on the settings page)
   * @returns {HTMLButtonElement} theme toggle button
   */
  function makeThemeToggle(extraClass) {
    var btn = make('button', extraClass ? 'theme-toggle ' + extraClass : 'theme-toggle');
    btn.type = 'button';
    SSC.I18n.bind(btn, 'themeToggle', null, 'title');
    SSC.I18n.bind(btn, 'themeToggle', null, 'aria');
    btn.innerHTML = ICON_MOON + ICON_SUN;
    btn.addEventListener('click', function () {
      /* click to toggle the theme */
      if (handlers.onToggleTheme) handlers.onToggleTheme();
    });
    return btn;
  }

  /**
   * Create the language toggle button (the button text is the current language marker: 'EN' for English, '中' for Chinese,
   * refreshed by applyLanguage).
   * @param {string|null} extraClass extra class (e.g. 'lang-toggle--floating' on the settings page)
   * @returns {HTMLButtonElement} language toggle button
   */
  function makeLangToggle(extraClass) {
    var btn = make('button', extraClass ? 'lang-toggle ' + extraClass : 'lang-toggle', SSC.I18n.label());
    btn.type = 'button';
    SSC.I18n.bind(btn, 'langToggle', null, 'title');
    SSC.I18n.bind(btn, 'langToggle', null, 'aria');
    btn.addEventListener('click', function () {
      /* click to switch the interface language */
      if (handlers.onToggleLanguage) handlers.onToggleLanguage();
    });
    langToggleBtns.push(btn);
    return btn;
  }

  /**
   * Read and validate the global repository link: it counts as configured only when window.code_repo_link is a non-empty
   * string that is not the placeholder value.
   * @returns {string|null} valid repository link; null when not configured or still the placeholder (the button is not shown)
   */
  function readCodeRepoLink() {
    var link = window.code_repo_link;
    if (typeof link !== 'string') return null;
    link = link.trim();
    /* empty or placeholder value: treat as not configured */
    if (!link || link === CODE_REPO_LINK_PLACEHOLDER) return null;
    return link;
  }

  /**
   * Create the GitHub repository button (the light/dark icons are switched by CSS based on data-theme).
   * Implemented as an <a> for navigation: clicking opens the repository link in a new tab.
   * @param {string} url repository link (already validated by readCodeRepoLink)
   * @param {string|null} extraClass extra class (e.g. 'github-btn--floating' on the settings page)
   * @returns {HTMLAnchorElement} GitHub button
   */
  function makeGithubButton(url, extraClass) {
    var btn = make('a', extraClass ? 'github-btn ' + extraClass : 'github-btn');
    btn.href = url;
    btn.target = '_blank';
    btn.rel = 'noopener noreferrer';
    SSC.I18n.bind(btn, 'githubLink', null, 'title');
    SSC.I18n.bind(btn, 'githubLink', null, 'aria');
    /* light mode shows the black mark (light), dark mode the white mark (dark), following the same logic as the theme icon */
    btn.innerHTML =
      '<img class="github-icon github-icon--light" src="resources/github-black.svg" width="16" height="16" alt="" aria-hidden="true" />' +
      '<img class="github-icon github-icon--dark" src="resources/github-white.svg" width="16" height="16" alt="" aria-hidden="true" />';
    return btn;
  }

  /**
   * Build the settings page: title card + model form (buildModelFields) + top-right buttons (GitHub / language / theme);
   * on submit, handlers.onSave is called with the trimmed form values.
   * @param {Element} container mount container
   * @returns {void}
   */
  function buildSettings(container) {
    settingsView = make('div', 'view settings');

    /* Floating buttons in the top-right corner (the only entry point on first run, before any model is configured):
       GitHub repository button (only shown when a valid link is configured) → language toggle → theme toggle */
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
      /* form submit: prevent the default reload, call onSave */
      e.preventDefault();
      if (handlers.onSave) handlers.onSave(settingsModelFields.readValues());
    });

    card.appendChild(form);
    settingsView.appendChild(card);
    container.appendChild(settingsView);
  }

  /**
   * Build the main view: sidebar (new session + import + session list) + main panel (top bar with model selection/management and
   * GitHub/language/theme buttons on the right, message area, input box and the action row below it (left: context window usage
   * indicator; right: send/stop, with room reserved for more features));
   * it also creates the session action popup menu element and registers its global close listeners (outside click / Esc / resize /
   * list scroll); binds Enter-to-send and other events.
   * @param {Element} container mount container
   * @returns {void}
   */
  function buildMain(container) {
    mainView = make('div', 'view main');
    mainView.hidden = true;

    /* sidebar */
    sidebarEl = make('div', 'sidebar');
    var newBtn = make('button', 'btn sidebar-new-btn');
    newBtn.type = 'button';
    SSC.I18n.bind(newBtn, 'newChatBtn');
    newBtn.addEventListener('click', function () {
      /* clicking "+ New session" */
      if (handlers.onNewSession) handlers.onNewSession();
    });
    sidebarEl.appendChild(newBtn);

    /* "import" button (below new session): opens the hidden file picker and hands the chosen export file to App for parsing */
    var importBtn = make('button', 'btn btn-secondary sidebar-import-btn');
    importBtn.type = 'button';
    SSC.I18n.bind(importBtn, 'importChatBtn');
    importBtn.addEventListener('click', function () {
      /* clicking "import": open the file picker */
      if (importFileInput) importFileInput.click();
    });
    importFileInput = document.createElement('input');
    importFileInput.type = 'file';
    importFileInput.accept = '.json,application/json';
    importFileInput.hidden = true;
    importFileInput.addEventListener('change', function () {
      /* file chosen: hand it to App for parsing and importing; then reset value (so the same file can be chosen again) */
      var f = importFileInput.files && importFileInput.files[0];
      importFileInput.value = '';
      if (f && handlers.onImportFile) handlers.onImportFile(f);
    });
    sidebarEl.appendChild(importBtn);
    sidebarEl.appendChild(importFileInput);
    sessionListEl = make('div', 'session-list');
    sidebarEl.appendChild(sessionListEl);

    /* main panel */
    var mainPanel = make('div', 'main-panel');

    var header = make('div', 'main-header');

    modelSelect = document.createElement('select');
    modelSelect.className = 'model-select';
    SSC.I18n.bind(modelSelect, 'switchModel', null, 'title');
    modelSelect.addEventListener('change', function () {
      /* dropdown switches the model */
      if (handlers.onSelectModel) handlers.onSelectModel(modelSelect.value);
    });
    header.appendChild(modelSelect);

    manageModelsBtn = make('button', 'btn btn-secondary btn-sm');
    manageModelsBtn.type = 'button';
    SSC.I18n.bind(manageModelsBtn, 'manageModels');
    manageModelsBtn.addEventListener('click', function () {
      /* clicking "manage models": open the model management modal */
      if (handlers.onManageModels) handlers.onManageModels();
    });
    header.appendChild(manageModelsBtn);

    /* top bar right-hand button group: pushed all the way right and vertically centered, ordered GitHub → language toggle → theme toggle */
    var headerActions = make('div', 'header-actions');

    /* GitHub repository button: only created when a valid repository link is configured (otherwise not shown) */
    var codeRepoLink = readCodeRepoLink();
    if (codeRepoLink) {
      headerActions.appendChild(makeGithubButton(codeRepoLink));
    }

    /* language toggle (the button text shows the current language: EN / 中) */
    headerActions.appendChild(makeLangToggle(null));

    /* theme toggle (the icon shows the current mode; CSS switches it based on data-theme) */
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

    /* lock screen panel: replaces the message area + input area while the active session is encrypted and locked (hidden by default) */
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
      /* submit the password to unlock (Enter or the "unlock" button): read the password to the App callback, then clear the input */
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

    /* image attachment thumbnail strip (above the input row): pasted images are laid out left to right in paste order, wrapping when they overflow; hidden when empty */
    attachmentsEl = make('div', 'input-attachments');
    attachmentsEl.hidden = true;

    /* the row holding the input box (room reserved on the left / in the same row for adding feature buttons) */
    var inputRow = make('div', 'input-row');
    inputEl = document.createElement('textarea');
    inputEl.rows = 2;
    SSC.I18n.bind(inputEl, 'inputPlaceholder', null, 'placeholder');
    inputEl.addEventListener('keydown', function (e) {
      /* Enter sends (Shift+Enter inserts a newline; not triggered while an IME composition is in progress) */
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (handlers.onSend) handlers.onSend();
      }
    });
    inputEl.addEventListener('paste', function (e) {
      /* pasting images: read the image files from the clipboard into the attachment strip (order = paste order) */
      var files = extractImageFiles(e);
      if (!files.length) return; /* plain-text paste: keep the browser's default behavior */
      e.preventDefault(); /* the clipboard contains images, so block the default insertion (avoids inserting file placeholder text into the text box) */
      files.forEach(function (f) { readImageFile(f); });
    });
    inputRow.appendChild(inputEl);

    /* action row below the input box: the left info group (context usage + image hint) is left-aligned, the buttons are right-aligned, and more feature buttons can be added to this row later */
    var inputActions = make('div', 'input-actions');

    /* left info group: margin-right auto pushes it to the left end (ctx-info itself no longer needs margin-right auto) */
    var inputActionsLeft = make('div', 'input-actions-left');

    /* context window usage indicator (hidden by default; App computes it after session load / send / finalize / model switch and refreshes it via setContextUsage) */
    ctxInfoEl = make('span', 'ctx-info', '');
    ctxInfoEl.hidden = true;

    /* inline hint: pending images exist but the current model does not support image input (hidden by default; see updateImageNote / setModelImageSupport) */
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
      /* clicking "send" */
      if (handlers.onSend) handlers.onSend();
    });

    stopBtn = make('button', 'btn btn-secondary');
    stopBtn.type = 'button';
    SSC.I18n.bind(stopBtn, 'stop');
    stopBtn.hidden = true;
    stopBtn.addEventListener('click', function () {
      /* clicking "stop": abort the current generation */
      if (handlers.onStop) handlers.onStop();
    });

    inputActions.appendChild(sendBtn);
    inputActions.appendChild(stopBtn);

    inputbar.appendChild(attachmentsEl);
    inputbar.appendChild(inputRow);
    inputbar.appendChild(inputActions);

    /* chat area wrapper: the message scroll area + the edit-mode veil overlay (positioned over the messages area only) */
    chatAreaEl = make('div', 'chat-area');
    chatAreaEl.appendChild(messagesEl);
    chatVeilEl = make('div', 'chat-veil');
    chatVeilEl.hidden = true;
    chatAreaEl.appendChild(chatVeilEl);

    mainPanel.appendChild(header);
    mainPanel.appendChild(lockEl);
    mainPanel.appendChild(chatAreaEl);
    mainPanel.appendChild(inputbar);

    mainView.appendChild(sidebarEl);
    mainView.appendChild(mainPanel);
    container.appendChild(mainView);

    /* session action popup menu: fixed positioning (avoids clipping by the sidebar scroll container and scroll-following), mounted at the top level of the container */
    sessionMenu = make('div', 'session-menu');
    sessionMenu.hidden = true;
    container.appendChild(sessionMenu);

    /* fork version management panel: fixed positioning (same pattern as the session menu), mounted at the top level of the container */
    versionMenu = make('div', 'version-menu');
    versionMenu.hidden = true;
    container.appendChild(versionMenu);

    /* Menu close logic: a click outside both the menu and its anchor (the document capture phase runs before other click
       handlers), Esc, a window resize, or a sidebar list scroll (which detaches the menu from its anchor) */
    document.addEventListener('click', function (e) {
      /* the click landed outside the menu and not on the anchor button: close (clicking another row's "..." closes the old menu and opens the new one) */
      if (sessionMenuOpenId === null) return;
      if (sessionMenu.contains(e.target)) return;
      if (sessionMenuAnchor && sessionMenuAnchor.contains(e.target)) return;
      closeSessionMenu();
    }, true);
    document.addEventListener('keydown', function (e) {
      /* Esc: close */
      if (sessionMenuOpenId !== null && e.key === 'Escape') closeSessionMenu();
    });
    window.addEventListener('resize', function () {
      /* the menu position becomes invalid after a viewport resize: just close */
      closeSessionMenu();
      closeVersionMenu();
    });
    sessionListEl.addEventListener('scroll', function () {
      /* the menu detaches from its anchor while the sidebar scrolls: close */
      closeSessionMenu();
    }, true);

    /* version panel close logic: a click outside both the panel and its anchor label, Esc, a viewport resize, or a
       chat-area scroll (which moves the anchor away from the panel) */
    document.addEventListener('click', function (e) {
      /* the click landed outside the panel and not on the anchor label: close */
      if (versionMenuAnchor === null) return;
      if (versionMenu.contains(e.target)) return;
      if (versionMenuAnchor.contains(e.target)) return;
      closeVersionMenu();
    }, true);
    document.addEventListener('keydown', function (e) {
      /* Esc: close */
      if (versionMenuAnchor !== null && e.key === 'Escape') closeVersionMenu();
    });
    messagesEl.addEventListener('scroll', function () {
      /* the panel detaches from its anchor while the chat scrolls: close */
      closeVersionMenu();
    }, true);
  }

  /* ---------- Fork version management panel (opened by the "n versions" label of a fork node) ---------- */

  /**
   * Open the fork version management panel of a fork node: one row per version (number + one-line content preview);
   * the currently shown version carries a "Current" badge and no delete button, every other version has one (App
   * shows the confirmation dialog and performs the deletion). Positioned fixed below the anchor label, centered on
   * it and clamped into the viewport; flipped upwards when there is not enough room below.
   * @param {Element} anchor the "n versions" label button (positioning anchor)
   * @param {Array<{id: string, preview: string, active: boolean}>} versions version list (creation time ascending)
   * @returns {void}
   */
  function openVersionMenu(anchor, versions) {
    closeVersionMenu(); /* reset the state before rebuilding (a different node's panel may be open) */
    versionMenuAnchor = anchor;
    versionMenu.innerHTML = '';

    var header = make('div', 'version-menu-header');
    SSC.I18n.bind(header, 'versionsLabel', [versions.length]);
    versionMenu.appendChild(header);

    versions.forEach(function (v, idx) {
      /* one row per version: number + content preview; the current version shows a badge instead of a delete button */
      var row = make('div', 'version-menu-item' + (v.active ? ' active' : ''));
      row.appendChild(make('span', 'version-menu-num', String(idx + 1)));
      row.appendChild(make('span', 'version-menu-preview', v.preview || ''));
      if (v.active) {
        var badge = make('span', 'version-menu-current');
        SSC.I18n.bind(badge, 'versionMenuCurrent');
        SSC.I18n.bind(badge, 'versionMenuCurrentTitle', null, 'title');
        row.appendChild(badge);
      } else {
        var del = make('button', 'version-menu-del');
        del.type = 'button';
        SSC.I18n.bind(del, 'versionMenuDelete');
        SSC.I18n.bind(del, 'versionMenuDeleteTitle', null, 'title');
        del.addEventListener('click', function () {
          /* delete button: close the panel first (its anchor is about to be re-rendered), then let App confirm and delete */
          closeVersionMenu();
          if (handlers.onDeleteVersion) handlers.onDeleteVersion(v.id);
        });
        row.appendChild(del);
      }
      versionMenu.appendChild(row);
    });

    versionMenu.hidden = false;
    var r = anchor.getBoundingClientRect();
    var mw = versionMenu.offsetWidth;
    var mh = versionMenu.offsetHeight;
    var left = Math.max(6, Math.min(r.left, window.innerWidth - mw - 6));
    var top = r.bottom + 4;
    if (top + mh > window.innerHeight - 6) top = Math.max(6, r.top - mh - 4);
    versionMenu.style.left = left + 'px';
    versionMenu.style.top = top + 'px';
  }

  /**
   * Close the fork version management panel (idempotent).
   * @returns {void}
   */
  function closeVersionMenu() {
    if (versionMenuAnchor === null) return;
    versionMenuAnchor = null;
    if (versionMenu) versionMenu.hidden = true;
  }

  /**
   * Build the model management modal: header (title + close) + model list + model form (add/edit);
   * clicking empty backdrop space closes it (both press and release must be on the backdrop, so selecting text inside the modal
   * and dragging out does not close it by accident);
   * on submit the form calls onEditModel (edit) or onAddModel (add).
   * @param {Element} container mount container
   * @returns {void}
   */
  function buildModelModal(container) {
    modelModal = make('div', 'modal-overlay');
    modelModal.hidden = true;

    modelModalCard = make('div', 'modal-card');

    /* modal header */
    var modalHeader = make('div', 'modal-header');
    modelFormTitle = make('h2');
    SSC.I18n.bind(modelFormTitle, 'modelManager');
    var closeBtn = make('button', 'modal-close', '×');
    closeBtn.type = 'button';
    SSC.I18n.bind(closeBtn, 'close', null, 'title');
    closeBtn.addEventListener('click', function () {
      /* clicking the modal "×" closes it */
      if (handlers.onCloseModelManager) handlers.onCloseModelManager();
    });
    modalHeader.appendChild(modelFormTitle);
    modalHeader.appendChild(closeBtn);
    modelModalCard.appendChild(modalHeader);

    /* model list */
    modelListEl = make('div', 'model-list');
    modelModalCard.appendChild(modelListEl);

    /* model form (add / edit) */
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
      /* "cancel": back to the model list */
      if (handlers.onBackToModelList) handlers.onBackToModelList();
    });
    formBtnRow.appendChild(saveBtn);
    formBtnRow.appendChild(cancelBtn);
    modelForm.appendChild(formBtnRow);

    modelForm.addEventListener('submit', function (e) {
      /* form submit: endpoint/model are required; in edit mode call onEditModel, otherwise onAddModel */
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

    /* Close on backdrop click: only when the mousedown position was on the backdrop as well,
       so selecting text inside the modal and releasing the mouse outside does not close it by accident (the click target is
       the backdrop in that case too) */
    var downOnOverlay = false;
    modelModal.addEventListener('mousedown', function (e) {
      /* record whether the press position was on empty backdrop space */
      downOnOverlay = e.target === modelModal;
    });
    modelModal.addEventListener('click', function (e) {
      /* close only when both press and release happened on empty backdrop space (not on modal content) */
      if (e.target === modelModal && downOnOverlay) {
        if (handlers.onCloseModelManager) handlers.onCloseModelManager();
      }
      downOnOverlay = false;
    });

    container.appendChild(modelModal);
  }

  /**
   * Build the session encryption modal: header (title + close) + form (password / confirm password / passcode) + security
   * warning + error line + action row (cancel + submit) + remove password button (manage mode only);
   * clicking the backdrop closes it (both press and release must be on the backdrop, so selecting text inside the modal and
   * dragging out does not close it by accident).
   * Both password fields use native required + minLength=4 validation; on submit, onLockSubmit(mode, data) is called.
   * @param {Element} container mount container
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
      /* clicking the modal "×" closes it */
      if (handlers.onCloseLockModal) handlers.onCloseLockModal();
    });
    modalHeader.appendChild(lockModalTitle);
    modalHeader.appendChild(closeBtn);
    card.appendChild(modalHeader);

    var body = make('div', 'lock-modal-body');
    lockModalForm = make('form');

    /* password field (the label text follows the mode: password / new password) */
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

    /* confirm password field */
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

    /* passcode field (optional: a custom name shown in the sidebar instead of the default "Encrypted session" text) */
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

    /* security warning: there is no password recovery (shown in both modes; forgetting a new password after re-keying loses the data too) */
    var warn = make('div', 'lock-modal-warn');
    SSC.I18n.bind(warn, 'lockModalWarn');
    body.appendChild(warn);

    lockModalError = make('div', 'lock-modal-error');
    lockModalError.hidden = true;
    body.appendChild(lockModalError);

    /* action row: cancel + submit (the submit button text follows the mode: encrypt / save);
       it must live inside the form so that type=submit triggers submission */
    var actions = make('div', 'lock-modal-actions');
    var cancelBtn = make('button', 'btn btn-secondary');
    cancelBtn.type = 'button';
    SSC.I18n.bind(cancelBtn, 'cancel');
    cancelBtn.addEventListener('click', function () {
      /* "cancel": close the modal */
      if (handlers.onCloseLockModal) handlers.onCloseLockModal();
    });
    lockSubmitBtn = make('button', 'btn');
    lockSubmitBtn.type = 'submit';
    SSC.I18n.bind(lockSubmitBtn, 'lockModalEncryptBtn');
    actions.appendChild(cancelBtn);
    actions.appendChild(lockSubmitBtn);
    lockModalForm.appendChild(actions);
    body.appendChild(lockModalForm);

    /* remove password (manage mode only; App shows a confirmation after the click) */
    lockRemoveBtn = make('button', 'btn btn-secondary btn-danger lock-remove-btn');
    lockRemoveBtn.type = 'button';
    SSC.I18n.bind(lockRemoveBtn, 'removeLockBtn');
    lockRemoveBtn.hidden = true;
    lockRemoveBtn.addEventListener('click', function () {
      /* clicking "remove password": call App (decrypt back to plaintext after confirmation) */
      if (handlers.onRemoveLock) handlers.onRemoveLock();
    });
    body.appendChild(lockRemoveBtn);

    card.appendChild(body);
    lockModal.appendChild(card);

    lockModalForm.addEventListener('submit', function (e) {
      /* submit (password/confirmation validated by native required+minLength): call App to encrypt / re-key */
      e.preventDefault();
      if (handlers.onLockSubmit) {
        handlers.onLockSubmit(lockModalMode, {
          password: lockPw.value,
          confirm: lockPw2.value,
          code: String(lockCode.value || '').trim()
        });
      }
    });

    /* Close on backdrop click: only when the mousedown position was on the backdrop as well,
       so selecting text inside the modal and releasing the mouse outside does not close it by accident (the click target is
       the backdrop in that case too) */
    var downOnOverlay = false;
    lockModal.addEventListener('mousedown', function (e) {
      /* record whether the press position was on empty backdrop space */
      downOnOverlay = e.target === lockModal;
    });
    lockModal.addEventListener('click', function (e) {
      /* close only when both press and release happened on empty backdrop space (not on modal content) */
      if (e.target === lockModal && downOnOverlay) {
        if (handlers.onCloseLockModal) handlers.onCloseLockModal();
      }
      downOnOverlay = false;
    });

    container.appendChild(lockModal);
  }

  /**
   * Build the import (encrypted session password) modal: backdrop + card (title / hint / password field / error line /
   * cancel + submit); close paths: cancel button / "×" / backdrop click → handlers.onImportCancel; submit →
   * handlers.onImportPasswordSubmit.
   * @param {Element} container mount container (main container #app)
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
      /* clicking the modal "×" closes it */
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

    /* action row: cancel + submit (the submit button must live inside the form so that type=submit triggers submission) */
    var actions = make('div', 'lock-modal-actions');
    var cancelBtn = make('button', 'btn btn-secondary');
    cancelBtn.type = 'button';
    SSC.I18n.bind(cancelBtn, 'cancel');
    cancelBtn.addEventListener('click', function () {
      /* "cancel": stop importing (sessions imported so far are kept) */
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
      /* submit (the native required check keeps the password non-empty): hand it to App to decrypt and validate the current target bundle */
      e.preventDefault();
      if (handlers.onImportPasswordSubmit) handlers.onImportPasswordSubmit(importPw.value);
    });

    card.appendChild(body);
    importModal.appendChild(card);

    /* close on backdrop click (same convention as the lock screen modal: only when press and release are both on empty backdrop space) */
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
   * Open the import modal (clears the password and error, then shows and focuses it); idempotent.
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
   * Close the import modal; idempotent.
   * @returns {void}
   */
  UI.closeImportModal = function () {
    if (!importModal) return;
    importModal.hidden = true;
  };

  /**
   * Set the inline error text in the import modal (wrong password etc.); key null clears it.
   * @param {string|null} key i18n message key (e.g. 'lockWrongPassword'); null = clear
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

  /* Regular model form field definitions (shared by the settings page and the model management form; adding a field only
     requires touching MODEL_FIELDS / MODEL_ADVANCED_FIELDS).
     Field properties: key (form value key) / textKey (i18n key of the label) / phKey (i18n key of the placeholder) / type / required;
     optional — numeric (digits only: non-digit characters are stripped live on input events, numeric keypad on mobile),
     maxLen (digit limit), fallback (value filled in when the field is missing, e.g. the default context window),
     hint (function(value) → { key: string, args: Array<*>|null }: i18n key and arguments of the hint text below the input,
     refreshed on input and on fill) */
  var MODEL_FIELDS = [
    { key: 'label', textKey: 'fieldLabel', phKey: 'phLabel', type: 'text', required: false },
    { key: 'endpoint', textKey: 'fieldEndpoint', phKey: 'phEndpoint', type: 'text' },
    { key: 'model', textKey: 'fieldModel', phKey: 'phModel', type: 'text' },
    { key: 'apiKey', textKey: 'fieldApiKey', phKey: 'phApiKey', type: 'password', required: false } /* may be left empty: local endpoints need no key */
  ];

  /* Advanced option field definitions (rendered inside a collapsed <details>, see buildModelFields; each has a default
     behavior: empty context window = default 128K, unchecked image input = disabled, empty thinking intensity = the field is
     omitted from the request body; collapsed by default when the form opens) */
  var MODEL_ADVANCED_FIELDS = [
    /* context window size: digits only (token count); empty means the default 128K (131072); reserved for later context window management */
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
        /* no valid positive integer entered → show the default hint; otherwise show the corresponding k size */
        return (Number.isFinite(n) && n > 0) ? { key: 'ctxHintApprox', args: [formatK(n)] } : { key: 'ctxHintDefault' };
      }
    },
    /* Image input support: checkbox; enabling requires checking it (readValues returns 'true'), disabled by default;
       while disabled, requests (including history) that contain images are refused for sending (see the guard in app.js) */
    {
      key: 'supportsImages',
      textKey: 'fieldSupportsImages',
      type: 'checkbox',
      required: false,
      hint: function () {
        return { key: 'supportsImagesHint' };
      }
    },
    /* thinking intensity: free text (any custom value, no format restriction); empty = the field is omitted from the request body (server default) */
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
   * Re-bind the hint line text from a field's hint function return value (i18n key + template arguments).
   * @param {Element} el the .field-hint hint line element
   * @param {function(string): {key: string, args: Array<*>|null}} fn the field's hint function
   * @param {string} value current input value
   * @returns {void}
   */
  function applyHint(el, fn, value) {
    var r = fn(value) || {};
    SSC.I18n.bind(el, r.key, r.args || null);
  }

  /**
   * Read the current "string form" value of a form field uniformly: checkboxes are 'true'/'' and text fields keep their raw
   * value (not trimmed).
   * @param {HTMLInputElement} input input element
   * @param {boolean} isCheck whether the field is a checkbox
   * @returns {string}
   */
  function fieldInputValue(input, isCheck) {
    return isCheck ? (input.checked ? 'true' : '') : input.value;
  }

  /**
   * Build a single model form field: a <label class="field"> wrapping the input (checkbox fields additionally get the
   * field-check class, so the label text sits on the same line as the checkbox instead of above it); numeric fields strip
   * non-digit characters live and enforce the length limit; hint fields render a hint line below the input and refresh it on
   * input.
   * @param {object} f field definition (see MODEL_FIELDS / MODEL_ADVANCED_FIELDS)
   * @param {Object<string, HTMLInputElement>} inputs collects input elements by field key (written into)
   * @param {Array<object>} hintEls collects hint lines { key, el, fn } (written into; must be refreshed after filling values)
   * @returns {Element} field container (<label class="field">)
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
      /* checkbox: input first, label text after it (same-line layout) */
      field.appendChild(input);
      field.appendChild(labelEl);
    } else {
      if (f.phKey) SSC.I18n.bind(input, f.phKey, null, 'placeholder');
      if (f.numeric) {
        /* digits only: numeric keypad on mobile (inputmode); pattern is declarative only; the digit limit prevents overflow */
        input.setAttribute('inputmode', 'numeric');
        input.setAttribute('pattern', '[0-9]*');
        if (f.maxLen != null) input.maxLength = f.maxLen;
      }
      field.appendChild(labelEl);
      field.appendChild(input);
      if (f.type === 'password') {
        /* password field: add a "show/hide" toggle button inside the right side of the input (switches the input type; the icon follows the state) */
        var pwToggle = make('button', 'pw-toggle');
        pwToggle.type = 'button';
        pwToggle.innerHTML = ICON_EYE_OPEN;
        SSC.I18n.bind(pwToggle, 'pwReveal', null, 'title');
        SSC.I18n.bind(pwToggle, 'pwReveal', null, 'aria');
        pwToggle.addEventListener('click', function () {
          /* toggle plaintext/masked display (the button inside the label does not move focus) */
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
      /* the hint line sits below the input */
      hint = make('span', 'field-hint');
      applyHint(hint, f.hint, fieldInputValue(input, isCheck));
      field.appendChild(hint);
      hintEls.push({ key: f.key, el: hint, fn: f.hint });
    }
    input.addEventListener('input', function () {
      if (f.numeric) {
        /* keep digits only (covers paste / autofill cases) */
        var clean = input.value.replace(/[^0-9]/g, '');
        if (clean !== input.value) input.value = clean;
      }
      if (hint) applyHint(hint, f.hint, fieldInputValue(input, isCheck)); /* sync the hint below the input */
    });
    inputs[f.key] = input;
    return field;
  }

  /**
   * Build the model form field section (shared by the settings page and model management; field definitions in
   * MODEL_FIELDS / MODEL_ADVANCED_FIELDS): regular fields (label/endpoint/model/apiKey) are shown directly; advanced options
   * (context window size / image input support / thinking intensity) live in a <details> that is collapsed by default and
   * expands automatically when editing a model whose advanced settings are non-default (see fillValues).
   * numeric fields strip non-digit characters live (digits only) and enforce the length limit; hint fields render a hint line
   * below the input and refresh it on input.
   * @param {HTMLFormElement} form form element the fields are appended to
   * @returns {{ inputs: Object<string, HTMLInputElement>, readValues: function(): object, fillValues: function(object|null): void }}
   *   inputs indexed by field key; readValues reads the trimmed form values (checkboxes are 'true'/''); fillValues pre-fills from a
   *   model object
   */
  function buildModelFields(form) {
    var inputs = {};
    var hintEls = []; /* { key, el, fn }: hint lines that must be refreshed after filling values */
    var allFields = MODEL_FIELDS.concat(MODEL_ADVANCED_FIELDS);

    MODEL_FIELDS.forEach(function (f) {
      form.appendChild(makeField(f, inputs, hintEls));
    });

    /* advanced options: a <details> collapsed by default, holding the context window size, image input support and thinking intensity */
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
       * Read the current form values (trimmed; checkboxes are 'true'/''), with keys aligned to MODEL_FIELDS + MODEL_ADVANCED_FIELDS.
       * @returns {object} { label, endpoint, model, apiKey, contextWindow, supportsImages, thinkingIntensity } (all strings;
       *   contextWindow is a digit string or an empty string; supportsImages is 'true' or ''; thinkingIntensity is any custom value
       *   or an empty string)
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
       * Fill the form (null for add, a model object for edit); missing fields are pre-filled with fallback (e.g. the default context
       * window), otherwise cleared; the checkbox follows the model's supportsImages (checked only for true).
       * After filling it refreshes every hint line, and it expands the advanced options automatically when editing a model whose
       * "advanced settings are non-default".
       * @param {object|null} modelData model config object; null = add (clear or pre-fill from fallback)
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
        /* advanced options are collapsed by default; expand automatically when editing a model with non-default advanced settings (image input enabled, custom context window or thinking intensity filled in) */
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
   * Fill the small token usage area (shared by assistant messages and compression records):
   * when u is null or every field is null it clears and hides the area; otherwise the fields that have values are shown in the order
   * input / output / cached hit / decode speed / time to first token, omitting missing fields.
   * @param {Element} el the .msg-usage container
   * @param {object|null} u { inputTokens: number|null input tokens, outputTokens: number|null output tokens, cachedTokens: number|null cached input tokens,
   *   decodeTps: number|null decode speed (output tokens/second, client-side timing), ttftMs: number|null time to first token (ms, client-side timing) }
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
    /* concatenate the fragments in a fixed order, omitting missing fields and separating them with "·"; each fragment is bound to an i18n key (with already-formatted numbers as arguments) */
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
   * Format a token count as a thousands-separated string (for the small print below a bubble), grouped by the locale of the current
   * language.
   * @param {number} n token count
   * @returns {string} e.g. "12,345" (returns "0" for non-finite values)
   */
  function formatTokens(n) {
    var v = Number(n);
    return Number.isFinite(v) ? Math.round(v).toLocaleString(SSC.I18n.locale()) : '0';
  }

  /**
   * Format the decode speed (output tokens/second) as a small-print string: one decimal place below 100, otherwise rounded to an
   * integer, with the unit tok/s.
   * @param {number} tps decode speed (output tokens/second, positive)
   * @returns {string} e.g. "12.3 tok/s" / "350 tok/s" (returns "" for non-finite or non-positive values)
   */
  function formatTps(tps) {
    var v = Number(tps);
    if (!Number.isFinite(v) || v <= 0) return '';
    return (v < 100 ? v.toFixed(1) : String(Math.round(v))) + ' tok/s';
  }

  /**
   * Format a duration (ms) as a small-print string: below 1 second show whole milliseconds, otherwise one decimal place in seconds.
   * @param {number} ms duration (milliseconds, non-negative)
   * @returns {string} e.g. "850 ms" / "1.2 s" (returns "" for non-finite or negative values)
   */
  function formatDuration(ms) {
    var v = Number(ms);
    if (!Number.isFinite(v) || v < 0) return '';
    return v < 1000 ? Math.round(v) + ' ms' : (v / 1000).toFixed(1) + ' s';
  }

  /**
   * Format a token count as an approximate k size (used in the context window field hint).
   * @param {number} n token count
   * @returns {string} e.g. "128K" / "976.6K"; "" for non-finite or non-positive values
   */
  function formatK(n) {
    var v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '';
    var k = Math.round(v / 1024 * 10) / 10;
    return (k % 1 === 0) ? String(k) + 'K' : k.toFixed(1) + 'K';
  }

  /**
   * DOM creation shortcut: create an element and optionally set its className and text content.
   * @param {string} tag tag name (e.g. 'div')
   * @param {string|null} cls CSS class (skipped when null)
   * @param {string|null} text text content (skipped when null)
   * @returns {Element} the created element
   */
  function make(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  /**
   * Scroll the message area to the bottom.
   * @returns {void}
   */
  function scrollToBottom() {
    if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  SSC.UI = UI;
})();
