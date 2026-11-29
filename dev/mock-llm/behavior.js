/*
 * behavior.js — behavior (scenario) definitions for mock-llm and OpenAI-compatible response construction.
 *
 * A "behavior" describes how the mock answers subsequent /v1/chat/completions requests:
 * what content to return, at what pace to stream it out, whether to attach usage, or whether to fail / break the stream outright.
 * This module only does pure data and text generation; it never touches HTTP (see index.js for the HTTP layer).
 */
'use strict';

/** Supported behavior modes: normal reply / echo the request / reasoning + reply / break the stream midway / HTTP error */
const MODES = ['reply', 'echo', 'thinking', 'stream-break', 'http-error'];

/**
 * Default behavior: stream back a fixed piece of text in small chunks with short delays, keeping tests deterministic and fast.
 * The default breakAfter of stream-break is 0, meaning "cut at half of the total number of chunks".
 */
const DEFAULT_BEHAVIOR = Object.freeze({
  mode: 'reply',
  text: '这是 mock-llm 生成的回复。',
  thinking: '',
  chunkSize: 10, /* number of characters per SSE chunk */
  delayMs: 5, /* delay between chunks (ms) */
  sendUsage: true, /* whether to append a usage chunk at the end of the stream */
  usage: { prompt_tokens: 10, completion_tokens: 20, cached_tokens: 0 },
  status: 500, /* HTTP status code returned by http-error mode */
  errorText: 'mock server internal error', /* error text of http-error mode */
  breakAfter: 0, /* stream-break mode: how many chunks to send before breaking the stream; 0 = half of the total (at least 1 chunk) */
  expectToken: '' /* when non-empty, the request must carry a matching Bearer token, otherwise 401 is returned */
});

/**
 * Whether the value is a finite non-negative/positive integer.
 * @param {*} v any value
 * @param {number} min smallest allowed value (inclusive)
 * @returns {boolean} true when v is an integer and >= min
 */
function isIntAtLeast(v, min) {
  return typeof v === 'number' && Number.isInteger(v) && v >= min;
}

/**
 * Merge a partial behavior config into the defaults and validate it, producing a complete behavior object.
 * Fields that are absent keep their default values; `times` is not part of the behavior itself and is handled by the caller.
 * @param {object|undefined} partial partial behavior config; undefined / empty object = all defaults
 * @returns {object} complete behavior object (structure documented in the DEFAULT_BEHAVIOR comment)
 * @throws {Error} when mode is invalid or any parameter has an invalid type/value
 */
function normalizeBehavior(partial) {
  var p = partial || {};
  var b = {
    mode: p.mode != null ? p.mode : DEFAULT_BEHAVIOR.mode,
    text: p.text != null ? p.text : DEFAULT_BEHAVIOR.text,
    thinking: p.thinking != null ? p.thinking : DEFAULT_BEHAVIOR.thinking,
    chunkSize: p.chunkSize != null ? p.chunkSize : DEFAULT_BEHAVIOR.chunkSize,
    delayMs: p.delayMs != null ? p.delayMs : DEFAULT_BEHAVIOR.delayMs,
    sendUsage: p.sendUsage != null ? p.sendUsage : DEFAULT_BEHAVIOR.sendUsage,
    usage: p.usage != null ? p.usage : Object.assign({}, DEFAULT_BEHAVIOR.usage),
    status: p.status != null ? p.status : DEFAULT_BEHAVIOR.status,
    errorText: p.errorText != null ? p.errorText : DEFAULT_BEHAVIOR.errorText,
    breakAfter: p.breakAfter != null ? p.breakAfter : DEFAULT_BEHAVIOR.breakAfter,
    expectToken: p.expectToken != null ? p.expectToken : DEFAULT_BEHAVIOR.expectToken
  };
  if (MODES.indexOf(b.mode) === -1) {
    throw new Error('invalid mode: ' + b.mode + ' (expected one of ' + MODES.join(', ') + ')');
  }
  if (typeof b.text !== 'string') throw new Error('text must be a string');
  if (typeof b.thinking !== 'string') throw new Error('thinking must be a string');
  if (!isIntAtLeast(b.chunkSize, 1)) throw new Error('chunkSize must be an integer >= 1');
  if (!isIntAtLeast(b.delayMs, 0)) throw new Error('delayMs must be an integer >= 0');
  if (typeof b.sendUsage !== 'boolean') throw new Error('sendUsage must be a boolean');
  if (typeof b.usage !== 'object' || b.usage === null || Array.isArray(b.usage)) {
    throw new Error('usage must be an object');
  }
  ['prompt_tokens', 'completion_tokens', 'cached_tokens'].forEach(function (k) {
    if (b.usage[k] != null && !isIntAtLeast(b.usage[k], 0)) {
      throw new Error('usage.' + k + ' must be an integer >= 0');
    }
  });
  if (!isIntAtLeast(b.status, 100) || b.status >= 600) throw new Error('status must be 100..599');
  if (typeof b.errorText !== 'string') throw new Error('errorText must be a string');
  if (b.breakAfter != null && !isIntAtLeast(b.breakAfter, 0)) {
    throw new Error('breakAfter must be an integer >= 0');
  }
  if (typeof b.expectToken !== 'string') throw new Error('expectToken must be a string');
  /* thinking mode without reasoning text: provide a default so this mode is always testable */
  if (b.mode === 'thinking' && !b.thinking) b.thinking = '（mock 思考过程）';
  return b;
}

/**
 * Validate the Bearer token: an empty expectToken lets the request through; when non-empty, the Authorization request header must look
 * like `Bearer <expectToken>` (case-insensitive, surrounding whitespace ignored).
 * @param {object} behavior complete behavior object
 * @param {string|undefined} authorizationHeader Authorization header of the request
 * @returns {string|null} null when it passes; otherwise an error description text
 */
function checkAuth(behavior, authorizationHeader) {
  if (!behavior.expectToken) return null;
  var got = String(authorizationHeader || '').replace(/^Bearer\s+/i, '').trim();
  var want = behavior.expectToken.trim();
  return got === want ? null : 'invalid api key (mock expectToken mismatch)';
}

/**
 * Resolve the reply body: echo mode takes the content of the last user message in the request messages
 * (a string is returned verbatim; a content parts array is returned as its JSON string, so image base64 integrity can be verified);
 * every other mode returns behavior.text.
 * @param {object} behavior complete behavior object
 * @param {object} reqBody Chat Completions request body
 * @returns {string} reply body text
 */
function resolveContent(behavior, reqBody) {
  if (behavior.mode === 'echo') {
    var msgs = (reqBody && Array.isArray(reqBody.messages)) ? reqBody.messages : [];
    for (var i = msgs.length - 1; i >= 0; i--) {
      var m = msgs[i];
      if (m && m.role === 'user') {
        return typeof m.content === 'string' ? m.content : JSON.stringify(m.content == null ? '' : m.content);
      }
    }
    return '(echo) request contains no user message';
  }
  return behavior.text;
}

/**
 * Split text into chunks of a fixed character count (the last chunk may be shorter; an empty text returns an empty array).
 * @param {string} text text to split
 * @param {number} size characters per chunk (>= 1)
 * @returns {string[]} array of text chunks
 */
function splitChunks(text, size) {
  var out = [];
  for (var i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

/**
 * Build a single usage object (missing fields default to 0; cached_tokens is carried as prompt_tokens_details.cached_tokens).
 * @param {object} behavior complete behavior object
 * @returns {object} OpenAI-format usage object
 */
function buildUsage(behavior) {
  var u = behavior.usage || {};
  return {
    prompt_tokens: u.prompt_tokens != null ? u.prompt_tokens : 0,
    completion_tokens: u.completion_tokens != null ? u.completion_tokens : 0,
    total_tokens: (u.prompt_tokens != null ? u.prompt_tokens : 0) + (u.completion_tokens != null ? u.completion_tokens : 0),
    prompt_tokens_details: {
      cached_tokens: u.cached_tokens != null ? u.cached_tokens : 0
    }
  };
}

/**
 * Asynchronously write one complete SSE stream to the response (reasoning chunks → body chunks → finish_reason → usage → [DONE]).
 * stream-break mode: only the first N chunks are sent (N per the breakAfter description) and the stream then ends directly, without
 * finish_reason / [DONE], which triggers the client's "stream interrupted" error path. Writes are delayed chunk by chunk by delayMs.
 * @param {import('http').ServerResponse} res HTTP response object (the caller has already set the SSE response headers)
 * @param {object} behavior complete behavior object
 * @param {object} reqBody Chat Completions request body
 * @param {number} requestId sequence number of this request (used to generate chunk ids so they can be matched with request logs)
 * @returns {Promise<void>} resolves once the stream is fully written (stream-break mode resolves after breaking)
 */
function speakSse(res, behavior, reqBody, requestId) {
  var model = (reqBody && typeof reqBody.model === 'string' && reqBody.model) || 'mock-llm';
  var created = Math.floor(Date.now() / 1000);
  var chunkId = 'chatcmpl-mock-' + requestId;

  /* assemble the delta sequence: reasoning chunks first (reasoning_content), then body chunks (content) */
  var deltas = [];
  splitChunks(behavior.thinking, behavior.chunkSize).forEach(function (c) {
    deltas.push({ reasoning_content: c });
  });
  splitChunks(resolveContent(behavior, reqBody), behavior.chunkSize).forEach(function (c) {
    deltas.push({ content: c });
  });

  var limit = deltas.length;
  if (behavior.mode === 'stream-break') {
    /* breakAfter=0 → half of the total number of chunks (at least 1); otherwise cut at that value (capped at the total) */
    limit = behavior.breakAfter > 0
      ? Math.min(behavior.breakAfter, Math.max(1, deltas.length))
      : Math.max(1, Math.floor(deltas.length / 2));
  }

  /* assemble the sequence to write out: each item is { data: SSE text }; a { delay: ms } item is inserted between chunks */
  var seq = [];
  for (var i = 0; i < limit; i++) {
    if (i > 0 && behavior.delayMs > 0) seq.push({ delay: behavior.delayMs });
    seq.push({ data: 'data: ' + JSON.stringify({
      id: chunkId,
      object: 'chat.completion.chunk',
      created: created,
      model: model,
      choices: [{ index: 0, delta: deltas[i], finish_reason: null }]
    }) + '\n\n' });
  }

  if (behavior.mode !== 'stream-break') {
    var tail = [];
    tail.push('data: ' + JSON.stringify({
      id: chunkId,
      object: 'chat.completion.chunk',
      created: created,
      model: model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
    }) + '\n\n');
    if (behavior.sendUsage) {
      tail.push('data: ' + JSON.stringify({
        id: chunkId,
        object: 'chat.completion.chunk',
        created: created,
        model: model,
        choices: [],
        usage: buildUsage(behavior)
      }) + '\n\n');
    }
    tail.push('data: [DONE]\n\n');
    tail.forEach(function (data, j) {
      if (behavior.delayMs > 0) seq.push({ delay: behavior.delayMs });
      seq.push({ data: data });
    });
  }

  /* execute the sequence in order: delay items wait for the given milliseconds, data items are written to the response */
  var pending = Promise.resolve();
  seq.forEach(function (item) {
    pending = pending.then(function () {
      if (item.delay != null) {
        return new Promise(function (r) { setTimeout(r, item.delay); });
      }
      res.write(item.data);
    });
  });
  return pending;
}

/**
 * Build a complete non-streaming (stream=false) JSON response body.
 * @param {object} behavior complete behavior object
 * @param {object} reqBody Chat Completions request body
 * @param {number} requestId sequence number of this request (used to generate the response id)
 * @returns {object} OpenAI-format chat.completion object
 */
function buildNonStream(behavior, reqBody, requestId) {
  var model = (reqBody && typeof reqBody.model === 'string' && reqBody.model) || 'mock-llm';
  var msg = { role: 'assistant', content: resolveContent(behavior, reqBody) };
  if (behavior.thinking) msg.reasoning_content = behavior.thinking;
  var out = {
    id: 'chatcmpl-mock-' + requestId,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model,
    choices: [{ index: 0, message: msg, finish_reason: 'stop' }]
  };
  if (behavior.sendUsage) out.usage = buildUsage(behavior);
  return out;
}

module.exports = {
  MODES: MODES,
  DEFAULT_BEHAVIOR: DEFAULT_BEHAVIOR,
  normalizeBehavior: normalizeBehavior,
  checkAuth: checkAuth,
  resolveContent: resolveContent,
  splitChunks: splitChunks,
  buildUsage: buildUsage,
  speakSse: speakSse,
  buildNonStream: buildNonStream
};
