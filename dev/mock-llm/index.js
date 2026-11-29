#!/usr/bin/env node
/*
 * mock-llm — 零依赖（仅 Node.js 内置模块）的 OpenAI 兼容 Chat Completions mock 服务，
 * 用于 super-simple-chat 前端的本地端到端测试：不消耗真实 LLM token、请求不出本机。
 *
 * 两组端点：
 * - LLM 端点：POST /v1/chat/completions（亦接受不带 /v1 前缀的 /chat/completions），
 *   OpenAI 兼容的 SSE 流式 / 非流式响应，应答内容由"当前行为"决定；
 * - 控制端点：/__mock/*（设定行为、查行为、查请求日志、重置），供测试脚本/agent 用 curl 驱动。
 *
 * 用法：node dev/mock-llm/index.js [--port 8787] [--host 127.0.0.1]
 * 详细说明见同目录 README.md。
 */
'use strict';

var http = require('http');
var Behavior = require('./behavior');

var DEFAULT_PORT = 8787;
var DEFAULT_HOST = '127.0.0.1'; /* 仅回环，保证数据不出本机 */
var MAX_BODY_BYTES = 10 * 1024 * 1024; /* 请求体上限 10MB（图片 base64 也不会超过） */
var MAX_LOG = 100; /* 请求日志保留条数 */

/* ---------------- 运行状态 ---------------- */

var behavior = Object.assign({}, Behavior.DEFAULT_BEHAVIOR); /* 当前行为 */
var timesLeft = null; /* 当前行为剩余生效次数；null = 无限 */
var requestLog = []; /* 最近 LLM 请求记录（最旧在前） */
var seq = 0; /* 请求序号，单调递增，用于 chunk id 与日志对应 */

/**
 * 解析命令行参数。
 * @param {string[]} argv process.argv 去掉前两项后的部分
 * @returns {{host: string, port: number}} 监听地址与端口；遇到 -h/--help 打印用法并退出
 */
function parseArgs(argv) {
  var host = DEFAULT_HOST;
  var port = DEFAULT_PORT;
  for (var i = 0; i < argv.length; i++) {
    var a = argv[i];
    if (a === '-h' || a === '--help') {
      console.log([
        'Usage: node dev/mock-llm/index.js [options]',
        '',
        'Options:',
        '  --port PORT   port to listen on (default: ' + DEFAULT_PORT + ')',
        '  --host HOST   address to bind (default: ' + DEFAULT_HOST + ', loopback only)',
        '  -h, --help    show this help',
        ''
      ].join('\n'));
      process.exit(0);
    } else if (a === '--port') {
      port = Number(argv[++i]);
    } else if (a.indexOf('--port=') === 0) {
      port = Number(a.slice(7));
    } else if (a === '--host') {
      host = String(argv[++i]);
    } else if (a.indexOf('--host=') === 0) {
      host = a.slice(7);
    } else {
      console.error('[mock-llm] unknown argument: ' + a);
      process.exit(1);
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('[mock-llm] invalid port: ' + port);
    process.exit(1);
  }
  return { host: host, port: port };
}

/* ---------------- HTTP 工具 ---------------- */

/**
 * 给响应附加 CORS 头（页面来自静态服务端口，与 mock 端口跨源）。
 * @param {import('http').ServerResponse} res HTTP 响应对象
 * @returns {void}
 */
function applyCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

/**
 * 以 JSON 形式应答（附带 CORS 头）。
 * @param {import('http').ServerResponse} res HTTP 响应对象
 * @param {number} status HTTP 状态码
 * @param {object} obj 任意可序列化对象
 * @returns {void}
 */
function sendJson(res, status, obj) {
  applyCors(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

/**
 * 读取请求体全文（带大小上限，超限即断开并抛错）。
 * @param {import('http').IncomingMessage} req HTTP 请求对象
 * @returns {Promise<string>} 请求体文本（空 body 为空串）
 * @throws {Error} body 超过 MAX_BODY_BYTES 时
 */
function readBody(req) {
  return new Promise(function (resolve, reject) {
    var chunks = [];
    var size = 0;
    req.on('data', function (c) {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

/* ---------------- 行为状态操作 ---------------- */

/**
 * 每次 LLM 请求应答完成后调用：若当前行为限定了生效次数则递减，
 * 耗尽时恢复默认行为并清零。
 * @returns {void} 无限次行为（timesLeft 为 null）时无操作
 */
function decrementTimes() {
  if (timesLeft == null) return;
  timesLeft -= 1;
  if (timesLeft <= 0) {
    timesLeft = null;
    behavior = Object.assign({}, Behavior.DEFAULT_BEHAVIOR);
    console.log('[mock-llm] behavior expired -> reset to default');
  }
}

/* ---------------- LLM 端点 ---------------- */

/**
 * 处理 POST /v1/chat/completions（及 /chat/completions）：
 * 记录请求 → 校验 Bearer（如行为要求）→ 按当前行为应答
 *（http-error 模式回 JSON 错误；stream !== false 走 SSE，否则回完整 JSON）。
 * @param {import('http').IncomingMessage} req HTTP 请求对象
 * @param {import('http').ServerResponse} res HTTP 响应对象
 * @returns {void} 异步处理，结果通过 res 写出
 */
function handleChat(req, res) {
  readBody(req).then(function (raw) {
    var body;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch (e) {
      return sendJson(res, 400, { error: { message: 'invalid JSON body' } });
    }

    seq += 1;
    var id = seq;
    requestLog.push({
      id: id,
      ts: new Date().toISOString(),
      path: req.url,
      model: typeof body.model === 'string' ? body.model : null,
      stream: body.stream !== false,
      mode: behavior.mode,
      auth: req.headers['authorization'] || null,
      body: body
    });
    if (requestLog.length > MAX_LOG) requestLog.shift();
    console.log('[mock-llm] #' + id + ' POST ' + req.url +
      ' model=' + (typeof body.model === 'string' ? body.model : '?') +
      ' mode=' + behavior.mode);

    var authErr = Behavior.checkAuth(behavior, req.headers['authorization']);
    if (authErr) {
      decrementTimes();
      return sendJson(res, 401, { error: { message: authErr } });
    }
    if (behavior.mode === 'http-error') {
      decrementTimes();
      return sendJson(res, behavior.status, {
        error: { message: behavior.errorText || ('mock http error ' + behavior.status) }
      });
    }

    if (body.stream === false) {
      decrementTimes();
      return sendJson(res, 200, Behavior.buildNonStream(behavior, body, id));
    }

    /* SSE 流式响应 */
    applyCors(res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    Behavior.speakSse(res, behavior, body, id).then(function () {
      decrementTimes();
      res.end();
    }).catch(function (err) {
      console.error('[mock-llm] #' + id + ' sse error: ' + (err && err.message));
      decrementTimes();
      res.end();
    });
  }).catch(function (err) {
    sendJson(res, 413, { error: { message: String(err && err.message || 'read body failed') } });
  });
}

/* ---------------- 控制端点 ---------------- */

/**
 * 处理 /__mock/* 控制端点。
 * @param {string} path 请求路径（不含查询串）
 * @param {URL} url 解析后的 URL（读取查询参数用）
 * @param {import('http').IncomingMessage} req HTTP 请求对象
 * @param {import('http').ServerResponse} res HTTP 响应对象
 * @returns {boolean} true 表示路径已匹配并由本函数应答；false 表示未匹配（走 404）
 */
function handleControl(path, url, req, res) {
  if (path === '/__mock/health') {
    if (req.method !== 'GET') return false;
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (path === '/__mock/behavior') {
    if (req.method === 'GET') {
      sendJson(res, 200, { behavior: behavior, times: timesLeft, defaults: Behavior.DEFAULT_BEHAVIOR });
      return true;
    }
    if (req.method !== 'POST') return false;
    readBody(req).then(function (raw) {
      var partial;
      try {
        partial = raw ? JSON.parse(raw) : {};
      } catch (e) {
        return sendJson(res, 400, { error: { message: 'invalid JSON body' } });
      }
      try {
        behavior = Behavior.normalizeBehavior(partial);
        if (partial.times != null) {
          if (!Number.isInteger(partial.times) || partial.times < 1) {
            return sendJson(res, 400, { error: { message: 'times must be an integer >= 1' } });
          }
          timesLeft = partial.times;
        } else {
          timesLeft = null;
        }
        console.log('[mock-llm] behavior -> mode=' + behavior.mode +
          (timesLeft != null ? ' x' + timesLeft : ''));
        sendJson(res, 200, { ok: true, behavior: behavior, times: timesLeft });
      } catch (err) {
        sendJson(res, 400, { error: { message: String(err && err.message || 'invalid behavior') } });
      }
    });
    return true;
  }
  if (path === '/__mock/requests') {
    if (req.method !== 'GET') return false;
    var n = parseInt(url.searchParams.get('n') || '20', 10);
    if (!Number.isInteger(n) || n < 1) n = 20;
    if (n > MAX_LOG) n = MAX_LOG;
    sendJson(res, 200, { requests: requestLog.slice(-n).reverse() }); /* 最新在前 */
    return true;
  }
  if (path === '/__mock/requests/last') {
    if (req.method !== 'GET') return false;
    var last = requestLog[requestLog.length - 1];
    if (!last) { sendJson(res, 404, { error: { message: 'no request yet' } }); return true; }
    sendJson(res, 200, { request: last });
    return true;
  }
  if (path === '/__mock/reset') {
    if (req.method !== 'POST') return false;
    behavior = Object.assign({}, Behavior.DEFAULT_BEHAVIOR);
    timesLeft = null;
    requestLog = [];
    seq = 0;
    console.log('[mock-llm] reset (behavior + request log)');
    sendJson(res, 200, { ok: true });
    return true;
  }
  return false;
}

/* ---------------- 路由与启动 ---------------- */

/**
 * 总路由：分发 OPTIONS 预检、LLM 端点、控制端点，其余回 404 JSON。
 * @param {import('http').IncomingMessage} req HTTP 请求对象
 * @param {import('http').ServerResponse} res HTTP 响应对象
 * @returns {void}
 */
function handleRequest(req, res) {
  var url = new URL(req.url, 'http://mock.local');
  if (req.method === 'OPTIONS') { applyCors(res); res.writeHead(204); return res.end(); }
  if (req.method === 'POST' &&
      (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
    return handleChat(req, res);
  }
  if (url.pathname.indexOf('/__mock/') === 0) {
    if (handleControl(url.pathname, url, req, res)) return;
  }
  sendJson(res, 404, { error: { message: 'not found: ' + req.method + ' ' + url.pathname } });
}

var args = parseArgs(process.argv.slice(2));
var server = http.createServer(handleRequest);
server.on('error', function (err) {
  /* 端口被占用等启动错误：直接退出，避免与既有服务混淆（与 bin/super-simple-chat 的行为一致） */
  if (err.code === 'EADDRINUSE') {
    console.error('[mock-llm] port ' + args.port + ' is already in use; try another port with --port');
    process.exit(1);
  }
  throw err;
});
server.listen(args.port, args.host, function () {
  console.log('[mock-llm] listening on http://' + args.host + ':' + args.port +
    ' (LLM: POST /v1/chat/completions; control: /__mock/*)');
});
