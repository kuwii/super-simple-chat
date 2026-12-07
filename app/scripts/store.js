/*
 * store.js — Store module: IndexedDB persistence layer (database name: super-simple-chat)
 *
 * Schema:
 * - sessions      session metadata { id, title, createdAt, updatedAt, rootId, leafId, encrypted, encSalt, encCheck, encCode, encTitle }
 * - messages      complete message nodes, composite primary key [sessionId, id]; complete messages only (including the
 *                 interrupted flag); user messages may carry images: Array<string> (base64 data URLs, paste order =
 *                 request and display order)
 * - message-cache streaming checkpoints, composite primary key [sessionId, messageId]; deleted when the stream ends or is
 *                 finalized
 * - models        model config { id, label, endpoint, model, apiKey, contextWindow, supportsImages, thinkingIntensity, createdAt },
 *                 primary key id; supportsImages enables image input only when strictly true (missing/other values mean image
 *                 input is unsupported); thinkingIntensity is a custom thinking-intensity string (empty = the field is omitted
 *                 from the request body)
 *
 * Session encryption (record by record, SSC.Crypto = AES-256-GCM + PBKDF2):
 * - After a session is encrypted, every record in its messages / message-cache is stored as an encrypted envelope:
 *   { composite key fields (plaintext, required by keyPath), enc: 1, iv, ct } (the JSON of the whole record is the ciphertext);
 * - The sessions record itself keeps plaintext metadata only: plaintext sessions store title in plaintext; encrypted sessions
 *   always keep title as an empty string and store the real title as an envelope under the same session key in encTitle
 *   (base64 of {iv,ct}), so while locked it reads back as an empty string (only the passcode encCode is visible in the UI);
 *   encryption material: encrypted / encSalt / encCheck / encCode;
 * - The key of an unlocked session lives in memory (encKeys, sessionId → CryptoKey) and lasts for the page lifetime, so the
 *   password is not needed again; every write path (checkpoint / commitSend / commitFork / commitFinalize / setLeaf)
 *   automatically seals plaintext records before writing (session records go through sealSession: the title is sealed into
 *   encTitle); read paths automatically unseal (session records go through openSession: the title is unsealed when unlocked).
 *   Memory keys are lost when the page closes, so reopening the page requires the password again; while the page stays open
 *   the key can also be released on demand via lockSession (re-locking, i.e. restoring the encrypted state from before
 *   unlocking).
 *
 * Conventions:
 * - All methods are async (Promise); every operation-level method = one atomic transaction (may span several stores)
 * - A failed write rejects; the caller catches it, warns, and does not block the UI (in-memory state is the source of truth)
 * - Messages inside a session form a tree: each session has one placeholder root node (role:'root'), nodes hold bidirectional
 *   pointers (parentId + children), and the session record holds leafId pointing at the end of the current branch
 */
(function () {
  'use strict';

  window.SSC = window.SSC || {};

  var DB_NAME = 'super-simple-chat';

  var STORE_SESSIONS = 'sessions';
  var STORE_MESSAGES = 'messages';
  var STORE_CACHE = 'message-cache';
  var STORE_MODELS = 'models';

  var db = null;
  var seq = 0;

  /* Session encryption: in-memory keys of unlocked sessions (sessionId → CryptoKey); valid for the page lifetime only and
     never persisted — once the page closes the key has to be derived again from the password */
  var encKeys = new Map();

  /* Default context window size (128K): fallback when an old record is missing or invalid */
  var DEFAULT_CONTEXT_WINDOW = 131072;

  /* ---------- Low-level helpers ---------- */

  /**
   * Wrap an IDBRequest in a Promise (resolve req.result on success, reject req.error on failure).
   * @param {IDBRequest} req IndexedDB request
   * @returns {Promise<*>} request result
   */
  function toPromise(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); }; /* success: resolve the request result */
      req.onerror = function () { reject(req.error || new Error('IDB request failed')); }; /* failure: reject the error */
    });
  }

  /**
   * Wrap the complete/abort/error events of an IDBTransaction in a Promise.
   * @param {IDBTransaction} tx IndexedDB transaction
   * @returns {Promise<void>} resolves when the transaction completes; rejects when it is aborted or errors
   */
  function txComplete(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); }; /* transaction committed */
      tx.onabort = function () { reject(tx.error || new Error('IDB transaction aborted')); }; /* transaction aborted */
      tx.onerror = function () { reject(tx.error || new Error('IDB transaction error')); }; /* transaction error */
    });
  }

  /**
   * Run fn inside a single readwrite transaction (covering stores).
   * fn receives a { storeName: IDBObjectStore } map; internally every request is awaited with toPromise.
   * Resolves only when the transaction commits successfully; if fn throws or a request fails the transaction is rolled
   * back and the promise rejects.
   * @param {string|Array<string>} stores object store name(s) involved (single or several)
   * @param {function(object): Promise<*>} fn logic to run inside the transaction; the argument is the { storeName: IDBObjectStore } map
   * @returns {Promise<*>} fn's return value (after the transaction commits successfully)
   */
  async function withTx(stores, fn) {
    var names = Array.isArray(stores) ? stores : [stores];
    var tx = db.transaction(names, 'readwrite');
    var os = {};
    names.forEach(function (n) { os[n] = tx.objectStore(n); });
    var done = txComplete(tx);
    try {
      var result = await fn(os);
      await done;
      return result;
    } catch (e) {
      if (tx.active) { try { tx.abort(); } catch (e2) { /* ignore */ } }
      await done.catch(function () {});
      throw e;
    }
  }

  /**
   * Read a single record (standalone readonly transaction).
   * @param {string} store object store name
   * @param {IDBValidKey} key primary key (an array for composite keys)
   * @returns {Promise<*>} record value; resolves undefined when it does not exist
   */
  function roGet(store, key) {
    var tx = db.transaction(store, 'readonly');
    return toPromise(tx.objectStore(store).get(key));
  }

  /**
   * Read all records in a range (standalone readonly transaction).
   * @param {string} store object store name
   * @param {IDBKeyRange|undefined} range optional key range; all records by default
   * @returns {Promise<Array<*>>} array of records
   */
  function roGetAll(store, range) {
    var tx = db.transaction(store, 'readonly');
    return toPromise(tx.objectStore(store).getAll(range));
  }

  /**
   * Write one record inside a transaction (overwrites by keyPath).
   * @param {IDBObjectStore} store object store
   * @param {object} value record object
   * @returns {Promise<*>} primary key value
   */
  function putReq(store, value) { return toPromise(store.put(value)); }
  /**
   * Delete one record by primary key inside a transaction.
   * @param {IDBObjectStore} store object store
   * @param {IDBValidKey} key primary key (an array for composite keys)
   * @returns {Promise<void>}
   */
  function delReq(store, key) { return toPromise(store.delete(key)); }
  /**
   * Delete all records in a key range inside a transaction.
   * @param {IDBObjectStore} store object store
   * @param {IDBKeyRange} range key range
   * @returns {Promise<void>}
   */
  function delRangeReq(store, range) { return toPromise(store.delete(range)); }

  /**
   * Build a composite primary key range covering every record of a session
   * (id characters are [0-9a-z_], '\uffff' is greater than any id, so the upper bound guarantees full coverage under
   * string comparison).
   * @param {string} sessionId session id
   * @returns {IDBKeyRange} composite key range [[sessionId, ''] through [sessionId, '\uffff']]
   */
  function sessionRange(sessionId) {
    return IDBKeyRange.bound([sessionId, ''], [sessionId, '\uffff']);
  }

  /* ---------- Session encryption: sealing / opening (per-record encryption, keys in the memory map encKeys) ---------- */

  /**
   * Whether a raw IDB record is an encrypted envelope (as opposed to a plaintext record).
   * @param {*} r raw record read from IDB
   * @returns {boolean}
   */
  function isEnvelope(r) {
    return isPlainObject(r) && r.enc === 1 && typeof r.iv === 'string' && typeof r.ct === 'string';
  }

  /**
   * Seal a messages / message-cache record: when the owning session is unlocked (key present in encKeys), encrypt the
   * JSON of the whole record into an envelope (composite key fields stay plaintext for IDB keyPath); otherwise return it
   * unchanged (written as plaintext).
   * @param {string} storeName target store name ('messages' | 'message-cache'; determines which key fields the envelope keeps)
   * @param {object} rec plaintext record (includes sessionId; messages also need id, message-cache also needs messageId)
   * @returns {Promise<object>} the record to write to IDB (envelope or the original record)
   */
  async function sealRecord(storeName, rec) {
    var key = encKeys.get(rec.sessionId);
    if (!key) return rec;
    var env = await SSC.Crypto.seal(key, rec);
    var out = { enc: 1, iv: env.iv, ct: env.ct };
    out.sessionId = rec.sessionId;
    if (storeName === STORE_MESSAGES) out.id = rec.id; else out.messageId = rec.messageId;
    return out;
  }

  /**
   * Seal the plaintext title into encTitle: the JSON of the seal output {iv,ct} is base64-encoded as a whole.
   * @param {CryptoKey} key session key
   * @param {string} title plaintext title (returns an empty string without encrypting when empty or missing)
   * @returns {Promise<string>} encTitle envelope (base64); '' when the title is empty
   */
  async function sealTitle(key, title) {
    if (!title) return '';
    var env = await SSC.Crypto.seal(key, title);
    return SSC.Crypto.bytesToB64(new TextEncoder().encode(JSON.stringify(env)));
  }

  /**
   * Open the encTitle envelope (inverse of sealTitle).
   * @param {CryptoKey} key session key
   * @param {string} encTitleB64 base64 envelope
   * @returns {Promise<string>} plaintext title (after trim); '' when the envelope is missing or decryption fails
   *   (defensive, should not happen)
   */
  async function openTitle(key, encTitleB64) {
    if (!encTitleB64) return '';
    try {
      var env = JSON.parse(new TextDecoder().decode(SSC.Crypto.b64ToBytes(encTitleB64)));
      return str(await SSC.Crypto.open(key, env)).trim();
    } catch (e) {
      return ''; /* decryption failed: defensively treat it as no title */
    }
  }

  /**
   * Seal a session record before writing it: when the session is encrypted and unlocked (key present in encKeys), the on-disk
   * record always has an empty title and the in-memory plaintext title is sealed into encTitle; otherwise return it
   * unchanged (plaintext sessions are written as-is; an encrypted but locked session should never be written).
   * @param {object} rec in-memory session record (title in plaintext form)
   * @returns {Promise<object>} the record to write into the sessions store
   */
  async function sealSession(rec) {
    var key = encKeys.get(rec.id);
    if (!rec.encrypted || !key) return rec;
    return {
      id: rec.id,
      title: '',
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      rootId: rec.rootId,
      leafId: rec.leafId,
      encrypted: 1,
      encSalt: rec.encSalt,
      encCheck: rec.encCheck,
      encCode: rec.encCode || '',
      encTitle: await sealTitle(key, rec.title)
    };
  }

  /**
   * Open one raw IDB record: plaintext records are returned as-is; envelope records are decrypted with the in-memory key.
   * An envelope without a key (session encrypted while the current page is locked) or a failed decryption (defensive,
   * should not happen) yields null (the caller drops it as an invalid record).
   * @param {*} row raw record read from IDB (messages or message-cache store)
   * @returns {Promise<object|null>} plaintext record; null when it cannot be opened
   */
  async function openRecord(row) {
    if (!isEnvelope(row)) return row;
    var key = encKeys.get(row.sessionId);
    if (!key) return null;
    try {
      return await SSC.Crypto.open(key, row);
    } catch (e) {
      return null; /* decryption failed: drop it as a corrupted record */
    }
  }

  /**
   * Build the next version of a session record (field copy shared by encrypt / re-key / decrypt: keeps the existing
   * business fields and replaces the encryption fields and the title).
   * @param {object} session raw session record read from IDB
   * @param {number} encrypted 0 or 1
   * @param {string} encSalt base64 salt (empty string for plaintext sessions)
   * @param {string} encCheck sentinel ciphertext (empty string for plaintext sessions)
   * @param {string} encCode sidebar passcode (may be an empty string)
   * @param {string} title title to persist (always '' for encrypted sessions; the plaintext title for plaintext sessions)
   * @param {string} encTitle title envelope (empty string for plaintext sessions)
   * @returns {object} session record ready for putReq
   */
  function sessionWithEnc(session, encrypted, encSalt, encCheck, encCode, title, encTitle) {
    return {
      id: session.id,
      title: title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      rootId: session.rootId,
      leafId: session.leafId,
      encrypted: encrypted,
      encSalt: encSalt,
      encCheck: encCheck,
      encCode: encCode,
      encTitle: encTitle
    };
  }

  /**
   * Read a raw record from the sessions store and open its title (title rules applied after normalizeSession):
   * - encrypted, unlocked and encTitle non-empty → open encTitle into title;
   * - encrypted but locked (no memory key) or without a title envelope → title is an empty string (the on-disk
   *   plaintext title of older locked sessions never enters memory either; it is migrated into an envelope on the next
   *   unlock);
   * - plaintext session → title kept as-is.
   * @param {*} row raw record read from the sessions store (may be null/undefined)
   * @returns {Promise<object|null>} session record after the title rules; null for invalid records
   */
  async function openSession(row) {
    var s = normalizeSession(row);
    if (!s) return null;
    if (s.encrypted) {
      s.title = '';
      var key = encKeys.get(s.id);
      if (key && s.encTitle) s.title = await openTitle(key, s.encTitle);
    }
    return s;
  }

  /**
   * Read all messages / message-cache records of a session and open them into an array of plaintext records (records that
   * are not envelopes are kept as-is).
   * @param {string} sessionId session id
   * @returns {Promise<{msgs: Array<object>, caches: Array<object>}>} arrays of plaintext records (read order preserved)
   */
  async function loadSessionRecords(sessionId) {
    var range = sessionRange(sessionId);
    var msgRows = await roGetAll(STORE_MESSAGES, range);
    var cacheRows = await roGetAll(STORE_CACHE, range);
    var msgs = [];
    var caches = [];
    for (var i = 0; i < msgRows.length; i++) msgs.push(await openRecord(msgRows[i]));
    for (var j = 0; j < cacheRows.length; j++) caches.push(await openRecord(cacheRows[j]));
    return { msgs: msgs, caches: caches };
  }

  /* ---------- Normalization (read-time validation) ---------- */

  /**
   * Whether the value is a plain object (an object that is neither null nor an array).
   * @param {*} x any value
   * @returns {boolean}
   */
  function isPlainObject(x) {
    return x !== null && typeof x === 'object' && !Array.isArray(x);
  }

  /**
   * Normalize to a string: anything that is not a string yields an empty string.
   * @param {*} v any value
   * @returns {string}
   */
  function str(v) { return typeof v === 'string' ? v : ''; }
  /**
   * Normalize to a finite number: non-numbers and non-finite values yield 0.
   * @param {*} v any value
   * @returns {number}
   */
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }

  /**
   * Normalize to a non-negative finite number: non-numbers / non-finite / negative values all yield null (token count fields
   * are nullable).
   * @param {*} v any value
   * @returns {number|null} token count; null when missing or invalid
   */
  function numOrNull(v) {
    return typeof v === 'number' && isFinite(v) && v >= 0 ? v : null;
  }

  /**
   * Normalize an id list: only non-empty string elements are kept (invalid input yields an empty array).
   * @param {*} v any value (expected to be an array of strings)
   * @returns {Array<string>}
   */
  function idList(v) {
    return Array.isArray(v)
      ? v.filter(function (x) { return typeof x === 'string' && x.length > 0; })
      : [];
  }

  /**
   * Normalize an image list: only data URL strings starting with "data:" are kept (invalid elements are dropped; invalid
   * input yields an empty array).
   * @param {*} v any value (expected to be an array of data URL strings)
   * @returns {Array<string>}
   */
  function imageList(v) {
    return Array.isArray(v)
      ? v.filter(function (x) { return typeof x === 'string' && x.indexOf('data:') === 0; })
      : [];
  }

  /**
   * Session record normalization (read-time validation): missing or wrongly typed fields get default values; a missing id
   * makes the record invalid.
   * @param {*} s raw record read from the sessions store
   * @returns {object|null} { id, title, createdAt, updatedAt, rootId, leafId } when valid, null otherwise
   */
  function normalizeSession(s) {
    if (!isPlainObject(s) || !str(s.id)) return null;
    return {
      id: str(s.id),
      title: str(s.title).trim(),
      createdAt: num(s.createdAt) || Date.now(),
      updatedAt: num(s.updatedAt) || Date.now(),
      rootId: str(s.rootId),
      leafId: str(s.leafId),
      /* Encryption fields: encrypted is only 0/1; encSalt/encCheck are the encryption material (empty string when not encrypted);
         encCode is the custom passcode shown in the sidebar (when missing the UI shows the default "encrypted session" text);
         encTitle is the title envelope (base64 of the {iv,ct} JSON; empty string for plaintext sessions / no title;
         opening the title field and clearing it while locked are handled by openSession) */
      encrypted: s.encrypted ? 1 : 0,
      encSalt: str(s.encSalt),
      encCheck: str(s.encCheck),
      encCode: str(s.encCode),
      encTitle: str(s.encTitle)
    };
  }

  /**
   * Message node normalization (read-time validation): a missing sessionId/id or an invalid role
   * (root/user/assistant/summary) makes the node invalid.
   * thinking is kept on assistant nodes only; empty error values normalize to null; interrupted normalizes to 0/1;
   * images is the list of pasted-image data URLs (written for user messages only; entries that are not data: URLs are dropped).
   * inputTokens / outputTokens / cachedTokens are the token usage of this request/response round (nullable;
   * for assistant it is the reply-round usage, for summary the usage of the compression request);
   * ttftMs / decodeTps are the client-side time to first token (ms) and decode speed (output tokens per second, nullable;
   * null for old records that lack them, in which case the corresponding small print is omitted in the UI).
   * @param {*} n raw record read from the messages store
   * @returns {object|null} message node { sessionId, id, parentId, children, role, content, images, thinking, error, interrupted, createdAt, modelId, inputTokens, outputTokens, cachedTokens, ttftMs, decodeTps } when valid, null otherwise
   */
  function normalizeNode(n) {
    if (!isPlainObject(n) || !str(n.sessionId) || !str(n.id)) return null;
    if (n.role !== 'root' && n.role !== 'user' && n.role !== 'assistant' && n.role !== 'summary') return null;
    return {
      sessionId: str(n.sessionId),
      id: str(n.id),
      parentId: str(n.parentId) || null,
      children: idList(n.children),
      role: n.role,
      content: str(n.content),
      images: imageList(n.images),
      thinking: n.role === 'assistant' ? str(n.thinking) : '',
      error: n.error == null || n.error === '' ? null : str(n.error),
      interrupted: n.interrupted ? 1 : 0,
      createdAt: num(n.createdAt) || Date.now(),
      modelId: n.modelId ? str(n.modelId) : null,
      inputTokens: numOrNull(n.inputTokens),
      outputTokens: numOrNull(n.outputTokens),
      cachedTokens: numOrNull(n.cachedTokens),
      ttftMs: numOrNull(n.ttftMs),
      decodeTps: numOrNull(n.decodeTps)
    };
  }

  /**
   * Streaming checkpoint record normalization (read-time validation): a missing sessionId/messageId makes the record invalid.
   * role is the role of the node to materialize (assistant or summary; old records without role are treated as assistant).
   * @param {*} c raw record read from the message-cache store
   * @returns {object|null} { sessionId, messageId, parentId, modelId, createdAt, content, thinking, role } when valid, null otherwise
   */
  function normalizeCheckpoint(c) {
    if (!isPlainObject(c) || !str(c.sessionId) || !str(c.messageId)) return null;
    return {
      sessionId: str(c.sessionId),
      messageId: str(c.messageId),
      parentId: str(c.parentId) || null,
      modelId: c.modelId ? str(c.modelId) : null,
      createdAt: num(c.createdAt) || Date.now(),
      content: str(c.content),
      thinking: str(c.thinking),
      role: c.role === 'summary' ? 'summary' : 'assistant'
    };
  }

  /**
   * Context window size normalization: only finite positive integers are valid (rounded down); anything else falls back to
   * the default 131072 (128K).
   * @param {*} v raw value read from disk
   * @returns {number} a valid positive-integer context window size
   */
  function normalizeContextWindow(v) {
    var n = Math.floor(Number(v));
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_CONTEXT_WINDOW;
  }

  /**
   * Model config record normalization (read-time validation): a missing id/endpoint/model makes it invalid;
   * contextWindow normalizes to a positive integer (missing/invalid falls back to the default 131072 = 128K);
   * supportsImages is enabled only when strictly true (missing/non-boolean is always false, i.e. image input unsupported by
   * default); thinkingIntensity normalizes to a trimmed string (missing/non-string is an empty string = no thinking
   * intensity set).
   * @param {*} m raw record read from the models store
   * @returns {object|null} { id, label, endpoint, model, apiKey, contextWindow, supportsImages, thinkingIntensity, createdAt } when valid, null otherwise
   */
  function normalizeModel(m) {
    if (!isPlainObject(m) || !str(m.id)) return null;
    var endpoint = str(m.endpoint).trim();
    var model = str(m.model).trim();
    if (!endpoint || !model) return null;
    return {
      id: str(m.id),
      label: str(m.label).trim(),
      endpoint: endpoint,
      model: model,
      apiKey: str(m.apiKey),
      contextWindow: normalizeContextWindow(m.contextWindow),
      supportsImages: m.supportsImages === true,
      thinkingIntensity: str(m.thinkingIntensity).trim(),
      createdAt: num(m.createdAt) || Date.now()
    };
  }

  /**
   * Materialize a checkpoint into an interrupted message node (for crash recovery).
   * role comes from the checkpoint record (assistant or summary); checkpoints store content but no usage, so the token
   * counters and timing fields are all null.
   * @param {object} c normalized checkpoint record (see normalizeCheckpoint)
   * @returns {object} message node (interrupted:1, empty children array, null token counters and timing fields)
   */
  function checkpointToNode(c) {
    return {
      sessionId: c.sessionId,
      id: c.messageId,
      parentId: c.parentId,
      children: [],
      role: c.role === 'summary' ? 'summary' : 'assistant',
      content: c.content,
      images: [],
      thinking: c.thinking,
      error: null,
      interrupted: 1,
      createdAt: c.createdAt,
      modelId: c.modelId,
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      ttftMs: null,
      decodeTps: null
    };
  }

  /* ---------- Store / DB API ---------- */

  var Store = {
    /** Database name (exposed for testing/diagnostics) */
    DB_NAME: DB_NAME,

    /** Default context window size (128K); exposed so the app layer can fall back when the form is left empty */
    DEFAULT_CONTEXT_WINDOW: DEFAULT_CONTEXT_WINDOW,

    /**
     * Generate a unique id (keeping the legacy format: prefix_base36time_random_seq).
     * @param {string} [prefix='id'] id prefix (session 's', message 'n', root 'r', model 'm')
     * @returns {string} unique id
     */
    newId: function (prefix) {
      seq += 1;
      return (prefix || 'id') + '_' + Date.now().toString(36) + '_' +
        Math.random().toString(36).slice(2, 8) + '_' + seq;
    },

    /**
     * Open (or create on first use) the database; idempotent, repeated calls reuse the same connection.
     * @returns {Promise<void>} resolves once opening completes; rejects when the browser does not support IndexedDB or
     *   opening fails
     */
    init: async function () {
      if (db) return;
      if (typeof indexedDB === 'undefined') {
        throw new Error(SSC.I18n.t('errNoIdb'));
      }
      db = await new Promise(function (resolve, reject) {
        var req;
        try {
          req = indexedDB.open(DB_NAME, 1);
        } catch (e) { reject(e); return; }
        req.onupgradeneeded = function (e) {
          var d = e.target.result;
          /* first-time database creation: create all stores */
          d.createObjectStore(STORE_SESSIONS, { keyPath: 'id' });
          d.createObjectStore(STORE_MESSAGES, { keyPath: ['sessionId', 'id'] });
          d.createObjectStore(STORE_CACHE, { keyPath: ['sessionId', 'messageId'] });
          d.createObjectStore(STORE_MODELS, { keyPath: 'id' });
        };
        req.onsuccess = function () { /* open succeeded: resolve the connection */ resolve(req.result); };
        req.onerror = function () { /* open failed: reject */ reject(req.error || new Error('IndexedDB 打开失败')); };
      });
    },

    /* ---------- sessions ---------- */

    /**
     * List all sessions (sorted by updatedAt descending, most recent activity first).
     * @returns {Promise<Array<object>>} array of session records (title rules in openSession; invalid records are dropped)
     */
    listSessions: async function () {
      var rows = await roGetAll(STORE_SESSIONS);
      var out = [];
      for (var i = 0; i < rows.length; i++) {
        var s = await openSession(rows[i]);
        if (s) out.push(s);
      }
      return out.sort(function (a, b) { return b.updatedAt - a.updatedAt; });
    },

    /**
     * Read a single session.
     * @param {string} id session id
     * @returns {Promise<object|null>} session record (title rules in openSession); null when missing or invalid
     */
    getSession: async function (id) {
      return await openSession(await roGet(STORE_SESSIONS, id));
    },

    /**
     * Create a session: sessions record + placeholder root message, in a single transaction (the active-session pointer is
     * written to localStorage by the app layer).
     * A new session is always a plaintext session (sealSession passes it through).
     * @param {object} session session record { id, title, createdAt, updatedAt, rootId, leafId } (rootId/leafId both point at root)
     * @param {object} root placeholder root message node (role:'root', parentId:null, children:[])
     * @returns {Promise<void>}
     */
    createSession: async function (session, root) {
      await withTx([STORE_SESSIONS, STORE_MESSAGES], async function (os) {
        await putReq(os[STORE_SESSIONS], await sealSession(session));
        await putReq(os[STORE_MESSAGES], root);
      });
    },

    /**
     * Delete a session: sessions record + all messages of the session + leftover cache records of the session, in a single
     * transaction (the active-session pointer is written to localStorage by the app layer).
     * @param {string} sessionId session id
     * @returns {Promise<void>}
     */
    deleteSession: async function (sessionId) {
      var range = sessionRange(sessionId);
      await withTx([STORE_SESSIONS, STORE_MESSAGES, STORE_CACHE], async function (os) {
        await delRangeReq(os[STORE_MESSAGES], range);
        await delRangeReq(os[STORE_CACHE], range);
        await delReq(os[STORE_SESSIONS], sessionId);
      });
      encKeys.delete(sessionId); /* session deleted: release the memory key as well */
    },

    /* ---------- Session import / export (raw data layer; file packaging and ID decoupling live in transfer.js) ---------- */

    /**
     * Raw read for export: the session record (normalized) + all raw message rows of that session.
     * Neither opening nor normalization is performed: plaintext records are returned as-is, and envelope records of
     * encrypted sessions are returned in ciphertext form {enc:1, iv, ct} (readable while locked, so export needs no
     * decryption); message-cache is not read (an in-flight stream is outside the export scope).
     * @param {string} sessionId session id
     * @returns {Promise<{session: object, messages: Array<object>}|null>} null when the session is missing or the record is invalid
     */
    exportSessionRaw: async function (sessionId) {
      var session = normalizeSession(await roGet(STORE_SESSIONS, sessionId));
      if (!session) return null;
      var rows = await roGetAll(STORE_MESSAGES, sessionRange(sessionId));
      return { session: session, messages: rows };
    },

    /**
     * Import write: session record + all message nodes (plaintext), atomic in a single transaction.
     * The nodes must contain the root placeholder and their ids / tree pointers must already be generated and linked by the
     * caller; a new session is always plaintext (encrypted sessions are re-encrypted afterwards by the caller through the
     * existing encryptSession path).
     * @param {object} session new session record { id, title, createdAt, updatedAt, rootId, leafId }
     * @param {Array<object>} nodes all message nodes (plaintext, including the root placeholder)
     * @returns {Promise<void>}
     */
    importSession: async function (session, nodes) {
      await withTx([STORE_SESSIONS, STORE_MESSAGES], async function (os) {
        await putReq(os[STORE_SESSIONS], session);
        for (var i = 0; i < nodes.length; i++) {
          await putReq(os[STORE_MESSAGES], nodes[i]);
        }
      });
    },

    /* ---------- Session encryption (per-record encryption; keys live in memory, see the file header) ---------- */

    /**
     * Whether the session is unlocked (its key is in memory; valid for the page lifetime and never persisted).
     * @param {string} sessionId session id
     * @returns {boolean}
     */
    isUnlocked: function (sessionId) {
      return encKeys.has(sessionId);
    },

    /**
     * Re-lock (restore the encrypted state): only release the memory key, nothing is written — every write performed while
     * unlocked was already sealed on disk, so the on-disk data is always encrypted; this operation merely returns the session
     * to the "encrypted but locked" state (equivalent to the state after a page refresh).
     * Pure memory operation, synchronous (same as isUnlocked); idempotent, a no-op when the session is not unlocked.
     * @param {string} sessionId session id
     * @returns {void}
     */
    lockSession: function (sessionId) {
      encKeys.delete(sessionId);
    },

    /**
     * Encrypt a session: derive a new key from a random salt (SSC.Crypto), write the sentinel ciphertext into the session
     * record, rewrite every messages / cache record as a sealed envelope one by one, and write the sealed title into encTitle
     * (the on-disk title is emptied), atomically in a single transaction; on success the key enters memory (unlocked right away,
     * and the title in the returned record is the unsealed plaintext).
     * @param {string} sessionId session id
     * @param {string} password user password (used only to derive the key, never persisted)
     * @param {string} code passcode shown in the sidebar (may be an empty string)
     * @returns {Promise<object>} updated session record (title already opened, see openSession)
     * @throws rejects when the session is missing / already encrypted / the crypto operation fails
     */
    encryptSession: async function (sessionId, password, code) {
      var session = await roGet(STORE_SESSIONS, sessionId);
      if (!session) throw new Error('session not found');
      if (session.encrypted) throw new Error('session already encrypted');
      var salt = await SSC.Crypto.randomSalt();
      var key = await SSC.Crypto.deriveKey(password, salt);
      var check = await SSC.Crypto.makeSentinel(key);
      encKeys.set(sessionId, key);
      var recs = await loadSessionRecords(sessionId);
      var next = sessionWithEnc(session, 1, salt, check, str(code), '', await sealTitle(key, str(session.title).trim()));
      await withTx([STORE_SESSIONS, STORE_MESSAGES, STORE_CACHE], async function (os) {
        for (var i = 0; i < recs.msgs.length; i++) {
          await putReq(os[STORE_MESSAGES], await sealRecord(STORE_MESSAGES, recs.msgs[i]));
        }
        for (var j = 0; j < recs.caches.length; j++) {
          await putReq(os[STORE_CACHE], await sealRecord(STORE_CACHE, recs.caches[j]));
        }
        await putReq(os[STORE_SESSIONS], next);
      });
      return await openSession(next);
    },

    /**
     * Unlock a session: derive the key from the salt in the session record and verify the sentinel ciphertext (equivalent to
     * verifying the password); on success the key enters memory.
     * Legacy data self-heal: if the on-disk record still holds a plaintext title (an early version without envelopes), seal and
     * write it back after unlocking, clearing the plaintext title from disk.
     * @param {string} sessionId session id
     * @param {string} password user password
     * @returns {Promise<boolean>} true = correct password (now unlocked); false = wrong password / session missing / session not encrypted
     */
    unlockSession: async function (sessionId, password) {
      var session = await roGet(STORE_SESSIONS, sessionId);
      if (!session || !session.encrypted || !session.encSalt) return false;
      var key = await SSC.Crypto.deriveKey(password, session.encSalt);
      if (!(await SSC.Crypto.verifySentinel(key, session.encCheck))) return false;
      encKeys.set(sessionId, key);
      if (str(session.title).trim() && !str(session.encTitle)) {
        /* legacy plaintext title self-heal: seal and write back (title emptied); from then on reads always go through the envelope */
        await withTx(STORE_SESSIONS, async function (os) {
          await putReq(os[STORE_SESSIONS], sessionWithEnc(
            session, 1, session.encSalt, session.encCheck, str(session.encCode), '',
            await sealTitle(key, str(session.title).trim())));
        });
      }
      return true;
    },

    /**
     * Change the password (re-encrypt): decrypt all records and the title with the old key, derive a new key from the new
     * password (new salt) and re-seal every record one by one, rewrite the salt/sentinel/passcode/title envelope in the session
     * record, atomically in a single transaction; on success the memory key is replaced by the new one (stays unlocked).
     * Only effective for encrypted sessions that are unlocked (key in memory).
     * @param {string} sessionId session id
     * @param {string} password new password
     * @param {string} code sidebar passcode (updated to the new value, may be an empty string)
     * @returns {Promise<object>} updated session record (title already opened, see openSession)
     * @throws rejects when not unlocked / the session is missing / not encrypted
     */
    rekeySession: async function (sessionId, password, code) {
      var oldKey = encKeys.get(sessionId);
      if (!oldKey) throw new Error('session not unlocked');
      var session = await roGet(STORE_SESSIONS, sessionId);
      if (!session || !session.encrypted) throw new Error('session not encrypted');
      var salt = await SSC.Crypto.randomSalt();
      var key = await SSC.Crypto.deriveKey(password, salt);
      var check = await SSC.Crypto.makeSentinel(key);
      var recs = await loadSessionRecords(sessionId); /* already opened with the old key into plaintext */
      /* old title: the new format unseals the encTitle envelope with the old key; the legacy format falls back to the plaintext title */
      var plainTitle = str(session.encTitle) ? await openTitle(oldKey, session.encTitle) : str(session.title).trim();
      var next = sessionWithEnc(session, 1, salt, check, str(code), '', await sealTitle(key, plainTitle));
      encKeys.set(sessionId, key); /* from now on sealRecord uses the new key */
      await withTx([STORE_SESSIONS, STORE_MESSAGES, STORE_CACHE], async function (os) {
        for (var i = 0; i < recs.msgs.length; i++) {
          await putReq(os[STORE_MESSAGES], await sealRecord(STORE_MESSAGES, recs.msgs[i]));
        }
        for (var j = 0; j < recs.caches.length; j++) {
          await putReq(os[STORE_CACHE], await sealRecord(STORE_CACHE, recs.caches[j]));
        }
        await putReq(os[STORE_SESSIONS], next);
      });
      return await openSession(next);
    },

    /**
     * Remove the password (decrypt back to plaintext): open all records and the title with the memory key and write plaintext
     * back, clear the encryption material from the session record (the passcode is kept so the next encryption can pre-fill
     * it), atomically in a single transaction; on success release the memory key.
     * Only effective for encrypted sessions that are unlocked.
     * @param {string} sessionId session id
     * @returns {Promise<object>} updated session record (encrypted: 0, title restored to plaintext)
     * @throws rejects when not unlocked / the session is missing / not encrypted
     */
    decryptSession: async function (sessionId) {
      var key = encKeys.get(sessionId);
      if (!key) throw new Error('session not unlocked');
      var session = await roGet(STORE_SESSIONS, sessionId);
      if (!session || !session.encrypted) throw new Error('session not encrypted');
      var recs = await loadSessionRecords(sessionId); /* already opened into plaintext */
      /* title: open the encTitle envelope with the memory key; fall back to the plaintext title for legacy records without an envelope */
      var plainTitle = str(session.encTitle) ? await openTitle(key, session.encTitle) : str(session.title).trim();
      var next = sessionWithEnc(session, 0, '', '', session.encCode || '', plainTitle, '');
      encKeys.delete(sessionId); /* from now on sealRecord no longer seals; plaintext is written */
      await withTx([STORE_SESSIONS, STORE_MESSAGES, STORE_CACHE], async function (os) {
        for (var i = 0; i < recs.msgs.length; i++) await putReq(os[STORE_MESSAGES], recs.msgs[i]);
        for (var j = 0; j < recs.caches.length; j++) await putReq(os[STORE_CACHE], recs.caches[j]);
        await putReq(os[STORE_SESSIONS], next);
      });
      return await openSession(next);
    },

    /* ---------- models ---------- */

    /**
     * List all models (sorted by createdAt ascending, i.e. the order the user added them).
     * @returns {Promise<Array<object>>} array of normalized model configs (invalid records are dropped)
     */
    listModels: async function () {
      var rows = await roGetAll(STORE_MODELS);
      return rows.map(normalizeModel).filter(function (m) { return m; })
        .sort(function (a, b) { return a.createdAt - b.createdAt; });
    },

    /**
     * Create/update a single model (idempotent write by id).
     * @param {object} m model config { id, label, endpoint, model, apiKey, contextWindow, supportsImages, thinkingIntensity, createdAt }
     * @returns {Promise<void>}
     */
    putModel: async function (m) {
      await withTx(STORE_MODELS, async function (os) {
        await putReq(os[STORE_MODELS], m);
      });
    },

    /**
     * Delete a single model.
     * @param {string} id model id
     * @returns {Promise<void>}
     */
    deleteModel: async function (id) {
      await withTx(STORE_MODELS, async function (os) {
        await delReq(os[STORE_MODELS], id);
      });
    },

    /* ---------- messages (operation-level transactions) ---------- */

    /**
     * Read all nodes of a session (one range read).
     * @param {string} sessionId session id
     * @returns {Promise<Map<string, object>>} map of message nodes { id: node } (normalized; invalid records are dropped)
     */
    loadSessionMessages: async function (sessionId) {
      var rows = await roGetAll(STORE_MESSAGES, sessionRange(sessionId));
      var map = new Map();
      for (var i = 0; i < rows.length; i++) {
        /* envelope records need the memory key to open (openRecord); envelopes of locked sessions return null and are dropped */
        var n = normalizeNode(await openRecord(rows[i]));
        if (n) map.set(n.id, n);
      }
      return map;
    },

    /**
     * send commit: add the message node + parent node (children appended) + session (leafId/updatedAt/title)
     * + streaming checkpoint record, atomic in a single transaction. node may be a user node or a context-compression
     * record (summary) node.
     * @param {object} node new message node (user or summary)
     * @param {object} parentNode parent node (node.id has already been appended to children)
     * @param {object} session session record (leafId points at the placeholder assistant node or the compression record)
     * @param {object} rec streaming checkpoint record (empty buffer)
     * @returns {Promise<void>}
     */
    commitSend: async function (node, parentNode, session, rec) {
      await withTx([STORE_MESSAGES, STORE_SESSIONS, STORE_CACHE], async function (os) {
        await putReq(os[STORE_MESSAGES], await sealRecord(STORE_MESSAGES, node));
        await putReq(os[STORE_MESSAGES], await sealRecord(STORE_MESSAGES, parentNode));
        await putReq(os[STORE_SESSIONS], await sealSession(session));
        await putReq(os[STORE_CACHE], await sealRecord(STORE_CACHE, rec));
      });
    },

    /**
     * Streaming checkpoint (high frequency, single-record replacement write).
     * @param {object} rec checkpoint record (content/thinking are the complete text so far)
     * @returns {Promise<void>}
     */
    checkpoint: async function (rec) {
      await withTx(STORE_CACHE, async function (os) {
        await putReq(os[STORE_CACHE], await sealRecord(STORE_CACHE, rec));
      });
    },

    /**
     * Finalize: write the assistant node into messages + session updatedAt + delete cache, in a single transaction.
     * @param {object} assistant complete assistant message node
     * @param {object|null} session session record (updatedAt already updated); null means do not update the session
     * @returns {Promise<void>}
     */
    commitFinalize: async function (assistant, session) {
      var cacheKey = [assistant.sessionId, assistant.id];
      await withTx([STORE_MESSAGES, STORE_SESSIONS, STORE_CACHE], async function (os) {
        await putReq(os[STORE_MESSAGES], await sealRecord(STORE_MESSAGES, assistant));
        if (session) await putReq(os[STORE_SESSIONS], await sealSession(session));
        await delReq(os[STORE_CACHE], cacheKey);
      });
    },

    /**
     * fork commit: new nodes + parent node (children appended) + session (leafId) + cache record, in a single transaction.
     * nodes may contain new user version nodes, new assistant nodes and/or inserted context-compression (summary) nodes;
     * the order is the write order.
     * @param {Array<object>} nodes new message nodes of the fork (children already linked)
     * @param {object} parentNode parent node (the new node ids have already been appended to children)
     * @param {object} session session record (leafId points at the new end of the branch after forking)
     * @param {object} rec streaming checkpoint record (empty buffer)
     * @returns {Promise<void>}
     */
    commitFork: async function (nodes, parentNode, session, rec) {
      await withTx([STORE_MESSAGES, STORE_SESSIONS, STORE_CACHE], async function (os) {
        for (var i = 0; i < nodes.length; i++) {
          await putReq(os[STORE_MESSAGES], await sealRecord(STORE_MESSAGES, nodes[i]));
        }
        await putReq(os[STORE_MESSAGES], await sealRecord(STORE_MESSAGES, parentNode));
        await putReq(os[STORE_SESSIONS], await sealSession(session));
        await putReq(os[STORE_CACHE], await sealRecord(STORE_CACHE, rec));
      });
    },

    /**
     * Branch switch: write the session record only (leafId).
     * @param {object} session session record (leafId points at the end of the new branch)
     * @returns {Promise<void>}
     */
    setLeaf: async function (session) {
      await withTx(STORE_SESSIONS, async function (os) {
        await putReq(os[STORE_SESSIONS], await sealSession(session));
      });
    },

    /**
     * Branch deletion: delete a whole message subtree (the deleted version plus every message after it) together with
     * its leftover streaming checkpoints, and rewrite the parent node (the deleted child id already removed from
     * children), atomic in a single transaction. The session record is never touched: the deleted subtree is always
     * off the current branch (the app layer refuses to delete the version on the branch path), so leafId stays valid.
     * @param {Array<object>} nodes every node of the deleted subtree (subtree root included)
     * @param {object} parentNode parent node (the deleted child id has already been removed from children)
     * @returns {Promise<void>}
     */
    deleteBranch: async function (nodes, parentNode) {
      await withTx([STORE_MESSAGES, STORE_CACHE], async function (os) {
        for (var i = 0; i < nodes.length; i++) {
          var key = [nodes[i].sessionId, nodes[i].id];
          await delReq(os[STORE_MESSAGES], key);
          await delReq(os[STORE_CACHE], key); /* drop any leftover checkpoint of the deleted nodes */
        }
        await putReq(os[STORE_MESSAGES], await sealRecord(STORE_MESSAGES, parentNode));
      });
    },

    /* ---------- message-cache (crash reconciliation) ---------- */

    /**
     * All checkpoint records (at most one under normal circumstances; leftovers may remain after a crash).
     * @returns {Promise<Array<object>>} array of normalized checkpoint records
     */
    getAllPending: async function () {
      var rows = await roGetAll(STORE_CACHE);
      var out = [];
      for (var i = 0; i < rows.length; i++) {
        /* envelope records: openable for unlocked sessions; envelopes of locked sessions are dropped (they stay on disk for reconciliation after unlocking) */
        var c = normalizeCheckpoint(await openRecord(rows[i]));
        if (c) out.push(c);
      }
      return out;
    },

    /**
     * Reconciliation: materialize a leftover checkpoint into an interrupted node (idempotent: if the node already exists,
     * only the cache is deleted).
     * @param {object} rec checkpoint record
     * @returns {Promise<void>}
     */
    materializeCheckpoint: async function (rec) {
      var node = checkpointToNode(rec);
      await withTx([STORE_MESSAGES, STORE_CACHE], async function (os) {
        var existing = await roInTx(os[STORE_MESSAGES], [rec.sessionId, rec.messageId]);
        if (!existing) await putReq(os[STORE_MESSAGES], await sealRecord(STORE_MESSAGES, node));
        await delReq(os[STORE_CACHE], [rec.sessionId, rec.messageId]);
      });
    },

    /**
     * Reconciliation: delete a leftover checkpoint whose session no longer exists.
     * @param {string} sessionId session id
     * @param {string} messageId message id
     * @returns {Promise<void>}
     */
    dropCheckpoint: async function (sessionId, messageId) {
      await withTx(STORE_CACHE, async function (os) {
        await delReq(os[STORE_CACHE], [sessionId, messageId]);
      });
    }
  };

  /* ---------- Read helpers used inside transactions ---------- */

  /**
   * Read a single record inside a transaction (for use inside withTx).
   * @param {IDBObjectStore} store object store
   * @param {IDBValidKey} key primary key (an array for composite keys)
   * @returns {Promise<*>} record value; resolves undefined when it does not exist
   */
  function roInTx(store, key) {
    return toPromise(store.get(key));
  }

  window.SSC.Store = Store;
  // Compatibility alias: SSC.DB
  window.SSC.DB = Store;
})();
