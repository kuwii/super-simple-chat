#!/usr/bin/env node
/*
 * mock-llm — a zero-dependency (Node.js built-in modules only) OpenAI-compatible Chat Completions mock server,
 * for local end-to-end testing of the super-simple-chat frontend: it consumes no real LLM tokens and requests never leave the machine.
 *
 * Two groups of endpoints:
 * - LLM endpoint: POST /v1/chat/completions (also accepts /chat/completions without the /v1 prefix),
 *   OpenAI-compatible SSE streaming / non-streaming responses, with the reply determined by the "current behavior";
 * - Control endpoints: /__mock/* (set behavior, inspect behavior, inspect request log, reset), driven with curl by test scripts/agents.
 *
 * Usage: node dev/mock-llm/index.js [--port 8787] [--host 127.0.0.1]
 * See README.md in the same directory for details.
 */
'use strict';

var http = require('http');
var Behavior = require('./behavior');

var DEFAULT_PORT = 8787;
var DEFAULT_HOST = '127.0.0.1'; /* loopback only, so data never leaves the machine */
var MAX_BODY_BYTES = 10 * 1024 * 1024; /* request body limit of 10MB (image base64 never exceeds it either) */
var MAX_LOG = 100; /* number of request log entries kept */

/* ---------------- Runtime state ---------------- */

var behavior = Object.assign({}, Behavior.DEFAULT_BEHAVIOR); /* current behavior */
var timesLeft = null; /* how many times the current behavior still applies; null = unlimited */
var requestLog = []; /* recent LLM request records (oldest first) */
var seq = 0; /* request sequence number, monotonically increasing, used to correlate chunk ids with log entries */

/**
 * Parse the command-line arguments.
 * @param {string[]} argv process.argv without its first two entries
 * @returns {{host: string, port: number}} listen address and port; on -h/--help the usage is printed and the process exits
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

/* ---------------- HTTP helpers ---------------- */

/**
 * Attach CORS headers to the response (the page is served from the static site port and is cross-origin to the mock port).
 * @param {import('http').ServerResponse} res HTTP response object
 * @returns {void}
 */
function applyCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

/**
 * Respond with JSON (including the CORS headers).
 * @param {import('http').ServerResponse} res HTTP response object
 * @param {number} status HTTP status code
 * @param {object} obj any serializable object
 * @returns {void}
 */
function sendJson(res, status, obj) {
  applyCors(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

/**
 * Read the whole request body (with a size limit; when exceeded the request is destroyed and an error is thrown).
 * @param {import('http').IncomingMessage} req HTTP request object
 * @returns {Promise<string>} request body text (an empty body yields an empty string)
 * @throws {Error} when the body exceeds MAX_BODY_BYTES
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

/* ---------------- Behavior state operations ---------------- */

/**
 * Called after each LLM response completes: when the current behavior is limited to a number of uses, decrement it and, once
 * exhausted, restore the default behavior and reset the counter.
 * @returns {void} no-op for unlimited behaviors (timesLeft is null)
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

/* ---------------- LLM endpoint ---------------- */

/**
 * Handle POST /v1/chat/completions (and /chat/completions):
 * log the request → validate the Bearer token (when the behavior requires it) → reply according to the current behavior
 * (http-error mode returns a JSON error; stream !== false uses SSE, otherwise a complete JSON body is returned).
 * @param {import('http').IncomingMessage} req HTTP request object
 * @param {import('http').ServerResponse} res HTTP response object
 * @returns {void} handled asynchronously, the result is written through res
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

    /* SSE streaming response */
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

/* ---------------- Control endpoints ---------------- */

/**
 * Handle the /__mock/* control endpoints.
 * @param {string} path request path (without the query string)
 * @param {URL} url parsed URL (used to read query parameters)
 * @param {import('http').IncomingMessage} req HTTP request object
 * @param {import('http').ServerResponse} res HTTP response object
 * @returns {boolean} true means the path matched and was answered by this function; false means no match (falls through to 404)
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
    sendJson(res, 200, { requests: requestLog.slice(-n).reverse() }); /* newest first */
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

/* ---------------- Routing and startup ---------------- */

/**
 * Main router: dispatches OPTIONS preflight, the LLM endpoint and the control endpoints; everything else gets a 404 JSON response.
 * @param {import('http').IncomingMessage} req HTTP request object
 * @param {import('http').ServerResponse} res HTTP response object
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
  /* startup error such as a port in use: exit directly to avoid confusion with an existing service (same behavior as bin/super-simple-chat) */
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
