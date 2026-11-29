/*
 * transfer.js — Transfer module: session export (file packaging) and import (file restore), zero dependencies.
 *
 * File format (JSON, .json extension); the structure already allows multiple sessions (this version always
 * exports exactly one item):
 * {
 *   format: 'ssc-chat-export',  // file identifier
 *   version: 1,                 // format version (import rejects any mismatch)
 *   sessions: [
 *     {
 *       id: '…',                // temporary session ID (UUID, unrelated to any platform instance)
 *       title: '…',             // plaintext session: plaintext title; encrypted session: always '' (title lives in encrypted.title)
 *       createdAt: 0, updatedAt: 0,
 *       rootId: '…', leafId: '…',  // tree pointers (temporary IDs, same ID space as messages)
 *       encrypted: {            // present on encrypted sessions only
 *         salt: 'b64',          // PBKDF2 salt captured at export time (used on import to derive the decryption key)
 *         check: 'iv:ct',       // sentinel ciphertext (i.e. the password verification credential)
 *         code: '…',            // sidebar passcode (may be empty)
 *         title: 'b64'          // title envelope (base64 of the {iv,ct} JSON, may be empty)
 *       },
 *       messages: [             // plaintext session: complete plaintext fields (local references such as modelId are not exported);
 *                               // encrypted session: only { id, iv, ct } (ciphertext of the whole record; no plaintext in the file)
 *         { id, parentId, children, role, content, images, thinking, error,
 *           interrupted, createdAt, inputTokens, outputTokens, cachedTokens, ttftMs, decodeTps }
 *       ]
 *     }
 *   ]
 * }
 *
 * ID decoupling: every ID inside the file (session / message / tree pointers) is a temporary UUID generated at
 * export time; local instance IDs and local references such as modelId never enter the file. On import the caller
 * generates local IDs on the fly (SSC.DB.newId, the same path as creating a session manually) and remaps the
 * tree pointers.
 *
 * Encrypted sessions: export copies the ciphertext envelopes and encryption material from disk as-is (exporting
 * works in the locked state; nothing is decrypted and the password never reaches the file). Import requires the
 * password — derive the key from the salt in the file, verify the sentinel, decrypt and validate every record;
 * the caller then writes the plaintext under new local IDs and re-encrypts it via Store.encryptSession with a new
 * salt (so the session ends up unlocked after import).
 */
(function () {
  'use strict';

  window.SSC = window.SSC || {};

  var FMT = 'ssc-chat-export';
  var VERSION = 1;
  var ROLES = { root: 1, user: 1, assistant: 1, summary: 1 };

  var Transfer = {};

  /* ---------- Low-level helpers ---------- */

  /**
   * Build an Error carrying a code (callers distinguish failure reasons via e.code).
   * @param {string} code failure reason code
   * @returns {Error} Error with a code property
   */
  function bad(code) {
    var e = new Error(code);
    e.code = code;
    return e;
  }

  /**
   * Normalize to a string: anything that is not a string yields an empty string.
   * @param {*} v any value
   * @returns {string}
   */
  function str(v) { return typeof v === 'string' ? v : ''; }

  /**
   * Normalize to a non-negative finite number (nullable fields such as token counts / timings).
   * @param {*} v any value
   * @returns {number|null} a valid number; null otherwise
   */
  function numOrNull(v) {
    return (typeof v === 'number' && isFinite(v) && v >= 0) ? v : null;
  }

  /**
   * Whether the value is an encrypted envelope record (same check as isEnvelope in store.js).
   * @param {*} m any value
   * @returns {boolean}
   */
  function isEnvelope(m) {
    return !!m && typeof m === 'object' && m.enc === 1 &&
      typeof m.iv === 'string' && typeof m.ct === 'string';
  }

  /**
   * Generate a temporary ID (used inside export files): prefers crypto.randomUUID (UUID v4);
   * when crypto.randomUUID is missing outside a secure context, falls back to the Store.newId format
   * (it only needs to be unique within the file).
   * @returns {string} temporary ID
   */
  function newTempId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (e) { /* some implementations throw: fall back */ }
    return SSC.DB.newId('t');
  }

  /* ---------- File I/O (Blob download / File read / file name) ---------- */

  /**
   * Read the whole File (import entry point).
   * @param {File} file file chosen by the user
   * @returns {Promise<string>} file content text
   */
  Transfer.readText = function (file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result)); }; /* read complete: resolve the full text */
      r.onerror = function () { reject(r.error || new Error('read file failed')); }; /* read failed: reject */
      r.readAsText(file);
    });
  };

  /**
   * Trigger a browser download (a[download] + revokeObjectURL afterwards).
   * @param {Blob} blob file content
   * @param {string} filename suggested file name
   * @returns {void}
   */
  Transfer.download = function (blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 0); /* deferred release: the download has already started */
  };

  /**
   * Build the export file name: <sanitized display name>-<YYYYMMDD-HHmm>.json.
   * The display name has filesystem-illegal characters stripped, whitespace collapsed and is truncated to 40
   * characters; when empty, the default text (i18n exportNameFallback) is used.
   * @param {string} name display name (title / passcode, may be empty)
   * @returns {string} file name
   */
  Transfer.makeFileName = function (name) {
    var n = str(name).replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!n) n = SSC.I18n.t('exportNameFallback');
    function p(x) { return x < 10 ? '0' + x : String(x); }
    var d = new Date();
    return n + '-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
      '-' + p(d.getHours()) + p(d.getMinutes()) + '.json';
  };

  /* ---------- Export ---------- */

  /**
   * Build the export file object from the raw read result of Store.exportSessionRaw (single session; the
   * sessions array always holds one item).
   * Plaintext session: message entries carry the complete plaintext fields (local references such as modelId are
   * dropped; tree pointers and IDs are replaced with temporary UUIDs);
   * Encrypted session: message entries are only { id, iv, ct } (ciphertext copied verbatim, plus the encryption
   * material salt/check/code/title).
   * Pure function, writes nothing; throws when the session and message shapes are inconsistent (e.g. an envelope
   * inside a plaintext session), a pointer dangles or an id is duplicated.
   * @param {object} raw { session: object, messages: Array<object> } (return value of Store.exportSessionRaw)
   * @returns {object} export file object { format, version, sessions: Array<object> }
   * @throws {Error} on inconsistent shape / dangling pointer / missing id (e.code = 'badExport')
   */
  Transfer.buildExport = function (raw) {
    if (!raw || !raw.session || !Array.isArray(raw.messages) || !raw.messages.length) {
      throw bad('badExport');
    }
    var s = raw.session;
    /* Full temporary ID map: session id + every message id (both plaintext records and envelope records are keyed by their inline id) */
    var map = {};
    map[s.id] = newTempId();
    raw.messages.forEach(function (m) {
      if (!isEnvelope(m) && (typeof m !== 'object' || !m || !m.id)) throw bad('badExport');
      if (m.id == null || map[m.id] !== undefined) throw bad('badExport');
      map[m.id] = newTempId();
    });
    function remap(id) {
      if (!id) return null;
      if (map[id] === undefined) throw bad('badExport'); /* dangling pointer: export aborted */
      return map[id];
    }

    var bundle = {
      id: map[s.id],
      title: s.encrypted ? '' : str(s.title),
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      rootId: remap(s.rootId),
      leafId: remap(s.leafId)
    };
    if (s.encrypted) {
      bundle.encrypted = {
        salt: s.encSalt,
        check: s.encCheck,
        code: s.encCode || '',
        title: s.encTitle || ''
      };
    }
    bundle.messages = raw.messages.map(function (m) {
      if (s.encrypted) {
        /* encrypted session: copy the envelope verbatim (the keyPath primary key field is replaced with the temporary ID; the old ID embedded in ct is rewritten as a whole by the importer after decryption) */
        if (!isEnvelope(m)) throw bad('badExport');
        return { id: map[m.id], iv: m.iv, ct: m.ct };
      }
      if (isEnvelope(m)) throw bad('badExport');
      return {
        id: map[m.id],
        parentId: remap(m.parentId),
        children: (Array.isArray(m.children) ? m.children : []).map(remap),
        role: m.role,
        content: str(m.content),
        images: (Array.isArray(m.images) ? m.images : [])
          .filter(function (x) { return typeof x === 'string' && x.indexOf('data:') === 0; }),
        thinking: str(m.thinking),
        error: (m.error == null || m.error === '') ? null : str(m.error),
        interrupted: m.interrupted ? 1 : 0,
        createdAt: (typeof m.createdAt === 'number' && isFinite(m.createdAt)) ? m.createdAt : Date.now(),
        inputTokens: numOrNull(m.inputTokens),
        outputTokens: numOrNull(m.outputTokens),
        cachedTokens: numOrNull(m.cachedTokens),
        ttftMs: numOrNull(m.ttftMs),
        decodeTps: numOrNull(m.decodeTps)
      };
    });
    return { format: FMT, version: VERSION, sessions: [bundle] };
  };

  /* ---------- Import ---------- */

  /**
   * Parse and validate the import file (JSON text): identifier / version / per-bundle fields and tree structure.
   * Any validation failure throws; the caller chooses the message text based on e.code.
   * @param {string} text file content (JSON text)
   * @returns {object} { sessions: Array<object> } validated session bundles (non-empty; each item is
   *   { id, title, createdAt, updatedAt, rootId, leafId, encrypted, messages })
   * @throws {Error} e.code ∈ 'notJson' (JSON parse failure) | 'badFormat' (identifier/structure mismatch) |
   *   'unsupportedVersion' (version mismatch) | 'badBundle' (a bundle has invalid fields/tree structure)
   */
  Transfer.parseFile = function (text) {
    var obj;
    try { obj = JSON.parse(text); } catch (e) { throw bad('notJson'); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw bad('badFormat');
    if (obj.format !== FMT) throw bad('badFormat');
    if (obj.version !== VERSION) throw bad('unsupportedVersion');
    if (!Array.isArray(obj.sessions) || !obj.sessions.length) throw bad('badFormat');
    var out = [];
    for (var i = 0; i < obj.sessions.length; i++) out.push(validateBundle(obj.sessions[i]));
    return { sessions: out };
  };

  /**
   * Validate a single session bundle (used internally by parseFile): field types + tree structure (exactly one
   * root, every non-null pointer resolvable within the bundle, rootId/leafId present); the encrypted section
   * requires salt/check to be strings.
   * For encrypted bundles, message entries only validate id/iv/ct (their content is ciphertext; inner fields are
   * validated after decryption, see decryptBundle).
   * @param {*} b any value (expected to be a session bundle object)
   * @returns {object} validated bundle (fields normalized; encrypted is null or {salt, check, code, title})
   * @throws {Error} when invalid (e.code = 'badBundle')
   */
  function validateBundle(b) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('badBundle');
    if (typeof b.id !== 'string' || !b.id) throw bad('badBundle');
    if (typeof b.title !== 'string') throw bad('badBundle');
    if (typeof b.rootId !== 'string' || !b.rootId || typeof b.leafId !== 'string' || !b.leafId) throw bad('badBundle');
    if (!(typeof b.createdAt === 'number' && isFinite(b.createdAt) && b.createdAt >= 0)) throw bad('badBundle');
    if (!(typeof b.updatedAt === 'number' && isFinite(b.updatedAt) && b.updatedAt >= 0)) throw bad('badBundle');
    if (!Array.isArray(b.messages) || !b.messages.length) throw bad('badBundle');

    var encrypted = null;
    if (b.encrypted) {
      if (!b.encrypted || typeof b.encrypted !== 'object' || Array.isArray(b.encrypted)) throw bad('badBundle');
      if (typeof b.encrypted.salt !== 'string' || !b.encrypted.salt) throw bad('badBundle');
      if (typeof b.encrypted.check !== 'string' || !b.encrypted.check) throw bad('badBundle');
      encrypted = {
        salt: b.encrypted.salt,
        check: b.encrypted.check,
        code: str(b.encrypted.code),
        title: str(b.encrypted.title)
      };
    }

    var seen = {};
    b.messages.forEach(function (m) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) throw bad('badBundle');
      if (typeof m.id !== 'string' || !m.id || seen[m.id]) throw bad('badBundle');
      seen[m.id] = true;
      if (encrypted) {
        if (typeof m.iv !== 'string' || !m.iv || typeof m.ct !== 'string' || !m.ct) throw bad('badBundle');
        return;
      }
      /* plaintext entry: validate each field type (rules identical to normalizeNode in store.js) */
      if (typeof m.parentId !== 'string' && m.parentId !== null) throw bad('badBundle');
      if (!Array.isArray(m.children) ||
          !m.children.every(function (c) { return typeof c === 'string'; })) throw bad('badBundle');
      if (!ROLES[m.role]) throw bad('badBundle');
      if (typeof m.content !== 'string') throw bad('badBundle');
      if (!Array.isArray(m.images) ||
          !m.images.every(function (x) { return typeof x === 'string' && x.indexOf('data:') === 0; })) throw bad('badBundle');
      if (typeof m.thinking !== 'string') throw bad('badBundle');
      if (m.error !== null && typeof m.error !== 'string') throw bad('badBundle');
      if (m.interrupted !== 0 && m.interrupted !== 1) throw bad('badBundle');
      if (!(typeof m.createdAt === 'number' && isFinite(m.createdAt) && m.createdAt >= 0)) throw bad('badBundle');
      var tokenKeys = ['inputTokens', 'outputTokens', 'cachedTokens', 'ttftMs', 'decodeTps'];
      for (var i = 0; i < tokenKeys.length; i++) {
        if (m[tokenKeys[i]] !== null &&
            !(typeof m[tokenKeys[i]] === 'number' && isFinite(m[tokenKeys[i]]) && m[tokenKeys[i]] >= 0)) {
          throw bad('badBundle');
        }
      }
    });
    /* Tree structure: exactly one root; non-null pointers as well as rootId/leafId must all resolve within this bundle.
       The inner structure of an encrypted bundle cannot be validated before decryption (entries only hold id/iv/ct),
       so only the id set and rootId/leafId are checked */
    if (!encrypted) {
      var roots = 0;
      b.messages.forEach(function (m) {
        if (m.role === 'root') roots += 1;
        if (typeof m.parentId === 'string' && !seen[m.parentId]) throw bad('badBundle');
        for (var j = 0; j < m.children.length; j++) {
          if (!seen[m.children[j]]) throw bad('badBundle');
        }
      });
      if (roots !== 1) throw bad('badBundle');
    }
    if (!seen[b.rootId] || !seen[b.leafId]) throw bad('badBundle');

    return {
      id: b.id,
      title: b.title,
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
      rootId: b.rootId,
      leafId: b.leafId,
      encrypted: encrypted,
      messages: b.messages
    };
  }

  /**
   * Decrypt an encrypted session bundle (password verification + per-record decryption + title unsealing +
   * post-decryption consistency checks).
   * First derive the key and verify the sentinel (wrong password → 'badPassword'); then Crypto.open each record.
   * Note: the ct embeds the internal IDs of the exporting instance (a different ID space from the temporary IDs of
   * the file entries), so records are not compared against the file entries by id; instead a post-decryption
   * consistency check runs: all records share the same sessionId, ids are unique, tree pointers are complete within
   * the decrypted set, and there is exactly one root (tampered ciphertext / inconsistent structure → 'badBundle').
   * The returned nodes correspond index-by-index to bundle.messages (the caller uses this to build the
   * internal-ID → temporary-ID map).
   * @param {object} bundle bundle validated by parseFile (encrypted is not null)
   * @param {string} password password supplied by the user (verbatim, not trimmed — same convention as the unlock path)
   * @returns {Promise<{title: string, nodes: Array<object>}>}
   *   nodes are the decrypted plaintext records (in bundle.messages order; internally they carry the old IDs of the
   *   exporting instance)
   * @throws {Error} e.code = 'badPassword' (sentinel verification failed) | 'badBundle' (decryption/record validation
   *   failed); invalid encryption material such as the salt makes derivation fail and throws a native error without
   *   a code (the caller handles it as a generic failure)
   */
  Transfer.decryptBundle = function (bundle, password) {
    if (!bundle || !bundle.encrypted) return Promise.reject(bad('badBundle'));
    return SSC.Crypto.deriveKey(String(password == null ? '' : password), bundle.encrypted.salt)
      .then(function (key) {
        return SSC.Crypto.verifySentinel(key, bundle.encrypted.check).then(function (ok) {
          if (!ok) throw bad('badPassword');
          var nodes = [];
          var chain = Promise.resolve();
          bundle.messages.forEach(function (m) {
            /* Decrypt each record and run the basic checks (sequential chain so that errors funnel into the same
              exit; the embedded id is an internal ID of the exporting instance, so it is not compared with the
              file entry here) */
            chain = chain.then(function () {
              return SSC.Crypto.open(key, { iv: m.iv, ct: m.ct }).then(function (rec) {
                if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw bad('badBundle');
                if (typeof rec.id !== 'string' || !rec.id) throw bad('badBundle');
                if (typeof rec.sessionId !== 'string' || !rec.sessionId) throw bad('badBundle');
                if (!ROLES[rec.role]) throw bad('badBundle');
                nodes.push(rec);
              });
            });
          });
          return chain.then(function () {
            /* post-decryption consistency check: same sessionId, unique ids, complete tree pointers, exactly one root */
            var sessId = null;
            var idSet = {};
            var roots = 0;
            for (var i = 0; i < nodes.length; i++) {
              var n = nodes[i];
              if (sessId === null) sessId = n.sessionId;
              else if (n.sessionId !== sessId) throw bad('badBundle');
              if (idSet[n.id]) throw bad('badBundle'); /* duplicate internal id: abnormal record */
              idSet[n.id] = true;
              if (n.role === 'root') roots += 1;
            }
            for (var j = 0; j < nodes.length; j++) {
              var n2 = nodes[j];
              if (typeof n2.parentId === 'string' && !idSet[n2.parentId]) throw bad('badBundle');
              var ch = Array.isArray(n2.children) ? n2.children : [];
              for (var k = 0; k < ch.length; k++) {
                if (typeof ch[k] !== 'string' || !idSet[ch[k]]) throw bad('badBundle');
              }
            }
            if (roots !== 1) throw bad('badBundle');
            /* unseal the title envelope (missing / corrupted → empty title, without blocking the import) */
            var openTitle = function () {
              if (!bundle.encrypted.title) return Promise.resolve('');
              try {
                var env = JSON.parse(new TextDecoder().decode(SSC.Crypto.b64ToBytes(bundle.encrypted.title)));
                if (env && typeof env.iv === 'string' && typeof env.ct === 'string') {
                  return SSC.Crypto.open(key, env)
                    .then(function (t) { return String(t == null ? '' : t).trim(); });
                }
              } catch (e) { /* invalid envelope JSON: treat as no title */ }
              return Promise.resolve('');
            };
            return openTitle().then(function (title) { return { title: title, nodes: nodes }; });
          });
        });
      });
  };

  SSC.Transfer = Transfer;
})();
