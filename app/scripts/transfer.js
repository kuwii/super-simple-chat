/*
 * transfer.js — Transfer 模块：会话导出（文件打包）与导入（文件还原），零依赖。
 *
 * 文件格式（JSON，扩展名 .json），结构预留多会话（本版本导出恒为一项）：
 * {
 *   format: 'ssc-chat-export',  // 文件标识
 *   version: 1,                 // 格式版本（导入时不符即拒绝）
 *   sessions: [
 *     {
 *       id: '…',                // 临时会话 ID（UUID，与任何平台实例无关）
 *       title: '…',             // 明文会话：明文标题；加密会话：恒为 ''（标题在 encrypted.title）
 *       createdAt: 0, updatedAt: 0,
 *       rootId: '…', leafId: '…',  // 树指针（临时 ID，与 messages 同一 ID 系）
 *       encrypted: {            // 仅加密会话携带
 *         salt: 'b64',          // 导出时 PBKDF2 盐（导入时用于派生密钥解密密文）
 *         check: 'iv:ct',       // 哨兵密文（等价于密码校验凭据）
 *         code: '…',            // 侧边栏暗号（可为空）
 *         title: 'b64'          // 标题封套（base64 的 {iv,ct} JSON，可为空）
 *       },
 *       messages: [             // 明文会话：完整明文字段（modelId 等本地引用不导出）；
 *                               // 加密会话：仅 { id, iv, ct }（整条记录的密文，明文不落文件）
 *         { id, parentId, children, role, content, images, thinking, error,
 *           interrupted, createdAt, inputTokens, outputTokens, cachedTokens, ttftMs, decodeTps }
 *       ]
 *     }
 *   ]
 * }
 *
 * ID 解耦：文件内全部 ID（会话 / 消息 / 树指针）均为导出时临时生成的 UUID，
 * 本地实例 ID 与 modelId 等本地引用一律不进文件；导入时由调用方动态生成本地 ID
 * （SSC.DB.newId，与手动新建会话同一路径）并重映射树指针。
 *
 * 加密会话：导出纯拷贝盘上密文封套与加密材料（锁定态即可导出，不解密不落密码）；
 * 导入必须提供密码——用文件内盐派生密钥、校验哨兵、逐条解密并校验后，
 * 由调用方按新本地 ID 落盘（明文）再经 Store.encryptSession 以新盐重新加密（导入后即解锁态）。
 */
(function () {
  'use strict';

  window.SSC = window.SSC || {};

  var FMT = 'ssc-chat-export';
  var VERSION = 1;
  var ROLES = { root: 1, user: 1, assistant: 1, summary: 1 };

  var Transfer = {};

  /* ---------- 底层小工具 ---------- */

  /**
   * 构造带 code 的 Error（调用方按 e.code 区分失败原因）。
   * @param {string} code 失败原因码
   * @returns {Error} 带 code 属性的 Error
   */
  function bad(code) {
    var e = new Error(code);
    e.code = code;
    return e;
  }

  /**
   * 归一化为字符串：非 string 一律返回空串。
   * @param {*} v 任意值
   * @returns {string}
   */
  function str(v) { return typeof v === 'string' ? v : ''; }

  /**
   * 归一化为非负有限数字（token 计数 / 计时可空字段）。
   * @param {*} v 任意值
   * @returns {number|null} 合法数字；否则 null
   */
  function numOrNull(v) {
    return (typeof v === 'number' && isFinite(v) && v >= 0) ? v : null;
  }

  /**
   * 判断是否为加密封套记录（与 store.js 的 isEnvelope 同判定）。
   * @param {*} m 任意值
   * @returns {boolean}
   */
  function isEnvelope(m) {
    return !!m && typeof m === 'object' && m.enc === 1 &&
      typeof m.iv === 'string' && typeof m.ct === 'string';
  }

  /**
   * 生成临时 ID（导出文件内用）：优先 crypto.randomUUID（UUID v4）；
   * 非安全上下文缺 crypto.randomUUID 时回退 Store.newId 格式（仅需文件内唯一）。
   * @returns {string} 临时 ID
   */
  function newTempId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (e) { /* 个别实现抛错：走回退 */ }
    return SSC.DB.newId('t');
  }

  /* ---------- 文件读写（Blob 下载 / File 读取 / 文件名） ---------- */

  /**
   * 读取 File 全文（导入入口）。
   * @param {File} file 用户选择的文件
   * @returns {Promise<string>} 文件内容文本
   */
  Transfer.readText = function (file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result)); }; /* 读取完成：resolve 全文 */
      r.onerror = function () { reject(r.error || new Error('read file failed')); }; /* 读取失败：reject */
      r.readAsText(file);
    });
  };

  /**
   * 触发浏览器下载（a[download] + 事后 revokeObjectURL）。
   * @param {Blob} blob 文件内容
   * @param {string} filename 建议文件名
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
    setTimeout(function () { URL.revokeObjectURL(url); }, 0); /* 延迟释放：下载已开始 */
  };

  /**
   * 构造导出文件名：<净化后的显示名>-<YYYYMMDD-HHmm>.json。
   * 显示名剥离文件系统非法字符、压空白、截断 40 字符；为空时用缺省文案（i18n exportNameFallback）。
   * @param {string} name 显示名（标题 / 暗号，可为空）
   * @returns {string} 文件名
   */
  Transfer.makeFileName = function (name) {
    var n = str(name).replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!n) n = SSC.I18n.t('exportNameFallback');
    function p(x) { return x < 10 ? '0' + x : String(x); }
    var d = new Date();
    return n + '-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
      '-' + p(d.getHours()) + p(d.getMinutes()) + '.json';
  };

  /* ---------- 导出 ---------- */

  /**
   * 由 Store.exportSessionRaw 的原始读取结果构造导出文件对象（单会话，sessions 数组恒为一项）。
   * 明文会话：消息条目为完整明文字段（丢弃 modelId 等本地引用；树指针与 ID 换成临时 UUID）；
   * 加密会话：消息条目仅 { id, iv, ct }（密文原样拷贝，附加密材料 salt/check/code/title）。
   * 纯函数不写盘；会话与消息形态不一致（明文会话出现封套等）、指针悬空、id 重复时抛错。
   * @param {object} raw { session: object, messages: Array<object> }（Store.exportSessionRaw 返回值）
   * @returns {object} 导出文件对象 { format, version, sessions: Array<object> }
   * @throws {Error} 形态不一致 / 指针悬空 / 缺失 id 时（e.code = 'badExport'）
   */
  Transfer.buildExport = function (raw) {
    if (!raw || !raw.session || !Array.isArray(raw.messages) || !raw.messages.length) {
      throw bad('badExport');
    }
    var s = raw.session;
    /* 全量临时 ID 映射：会话 id + 全部消息 id（明文记录与封套记录都以行内 id 为准） */
    var map = {};
    map[s.id] = newTempId();
    raw.messages.forEach(function (m) {
      if (!isEnvelope(m) && (typeof m !== 'object' || !m || !m.id)) throw bad('badExport');
      if (m.id == null || map[m.id] !== undefined) throw bad('badExport');
      map[m.id] = newTempId();
    });
    function remap(id) {
      if (!id) return null;
      if (map[id] === undefined) throw bad('badExport'); /* 指针悬空：导出中止 */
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
        /* 加密会话：原样拷贝封套（keyPath 主键字段换临时 ID；ct 内嵌旧 ID 由导入端解密后整体重写） */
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

  /* ---------- 导入 ---------- */

  /**
   * 解析并校验导入文件（JSON 文本）：标识 / 版本 / 每个 bundle 的字段与树结构。
   * 任何校验失败抛错，调用方按 e.code 选择提示文案。
   * @param {string} text 文件内容（JSON 文本）
   * @returns {object} { sessions: Array<object> } 校验后的会话包数组（非空；
   *   每项 { id, title, createdAt, updatedAt, rootId, leafId, encrypted, messages }）
   * @throws {Error} e.code ∈ 'notJson'（JSON 解析失败）| 'badFormat'（标识/结构不符）|
   *   'unsupportedVersion'（版本不符）| 'badBundle'（某会话包字段/树结构非法）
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
   * 校验单个会话包（parseFile 内部使用）：字段类型 + 树结构（恰一个 root、
   * 全部非空指针在包内可解析、rootId/leafId 存在）；encrypted 段校验 salt/check 为字符串。
   * 加密包的消息条目仅校验 id/iv/ct（内容密文，内部字段待解密后校验，见 decryptBundle）。
   * @param {*} b 任意值（期望为会话包对象）
   * @returns {object} 校验后的 bundle（字段已规整，encrypted 为 null 或 {salt, check, code, title}）
   * @throws {Error} 非法时（e.code = 'badBundle'）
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
      /* 明文条目：字段类型逐一校验（规则与 store.js normalizeNode 一致） */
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
    /* 树结构：恰一个 root；非空指针与 rootId/leafId 均须在本包内可解析。
       加密包的内部结构不可在解密前校验（条目仅含 id/iv/ct），只校验 id 集合与 rootId/leafId */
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
   * 解密加密会话包（校验密码 + 逐条解密 + 解封标题 + 解密后一致性校验）。
   * 先派生密钥并校验哨兵（密码错 → 'badPassword'）；随后逐条 Crypto.open。
   * 注意：ct 内嵌的是导出源实例的内部 ID（与文件条目的临时 ID 不同系），
   * 故不按 id 逐条比对；改做解密后一致性校验：全部记录同 sessionId、id 唯一、
   * 树指针在解密集合内完整、恰一个 root（密文被篡改 / 结构不符 → 'badBundle'）。
   * 返回的 nodes 与 bundle.messages 按下标一一对应（调用方据此建立 内部ID→临时ID 映射）。
   * @param {object} bundle parseFile 校验后的 bundle（encrypted 非 null）
   * @param {string} password 用户提供的密码（原样，不 trim——与解锁路径同约定）
   * @returns {Promise<{title: string, nodes: Array<object>}>}
   *   nodes 为解密后的明文记录（保持 bundle.messages 顺序；内部为导出源实例的旧 ID）
   * @throws {Error} e.code = 'badPassword'（哨兵校验失败）| 'badBundle'（解密/记录校验失败）；
   *   盐等加密材料非法导致派生失败时抛出无 code 的原生错误（调用方按通用失败处理）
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
            /* 逐条解密并基础校验（顺序链，保证错误归一化到同一出口；
               记录内嵌 id 为导出源实例的内部 ID，不在此与文件条目比对） */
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
            /* 解密后一致性校验：同 sessionId、id 唯一、树指针完整、恰一个 root */
            var sessId = null;
            var idSet = {};
            var roots = 0;
            for (var i = 0; i < nodes.length; i++) {
              var n = nodes[i];
              if (sessId === null) sessId = n.sessionId;
              else if (n.sessionId !== sessId) throw bad('badBundle');
              if (idSet[n.id]) throw bad('badBundle'); /* 内部 id 重复：记录异常 */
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
            /* 解封标题封套（缺省 / 损坏时按空标题，不阻断导入） */
            var openTitle = function () {
              if (!bundle.encrypted.title) return Promise.resolve('');
              try {
                var env = JSON.parse(new TextDecoder().decode(SSC.Crypto.b64ToBytes(bundle.encrypted.title)));
                if (env && typeof env.iv === 'string' && typeof env.ct === 'string') {
                  return SSC.Crypto.open(key, env)
                    .then(function (t) { return String(t == null ? '' : t).trim(); });
                }
              } catch (e) { /* 封套 JSON 非法：按无标题处理 */ }
              return Promise.resolve('');
            };
            return openTitle().then(function (title) { return { title: title, nodes: nodes }; });
          });
        });
      });
  };

  SSC.Transfer = Transfer;
})();
