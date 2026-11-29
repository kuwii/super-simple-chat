/*
 * behavior.js — mock-llm 的行为（scenario）定义与 OpenAI 兼容响应构造。
 *
 * 一个"行为"描述 mock 对后续 /v1/chat/completions 请求如何应答：
 * 返回什么内容、以什么节奏流式输出、附不附 usage、还是直接报错 / 断流。
 * 本模块只做纯数据与文本生成，不触碰 HTTP（HTTP 层见 index.js）。
 */
'use strict';

/** 支持的行为模式：正常回复 / 回显请求 / 思考+回复 / 中途断流 / HTTP 错误 */
const MODES = ['reply', 'echo', 'thinking', 'stream-break', 'http-error'];

/**
 * 默认行为：流式返回一段固定文本，分块小、延迟短，保证测试确定性且快。
 * stream-break 的 breakAfter 默认值为 0 表示"按文本总块数的一半截断"。
 */
const DEFAULT_BEHAVIOR = Object.freeze({
  mode: 'reply',
  text: '这是 mock-llm 生成的回复。',
  thinking: '',
  chunkSize: 10, /* 每个 SSE 块的字符数 */
  delayMs: 5, /* 块间延迟（毫秒） */
  sendUsage: true, /* 流末尾是否附 usage 块 */
  usage: { prompt_tokens: 10, completion_tokens: 20, cached_tokens: 0 },
  status: 500, /* http-error 模式返回的 HTTP 状态码 */
  errorText: 'mock server internal error', /* http-error 模式的错误文案 */
  breakAfter: 0, /* stream-break 模式：发送多少块后断流；0 = 总块数一半（至少 1 块） */
  expectToken: '' /* 非空时要求请求携带匹配的 Bearer token，否则回 401 */
});

/**
 * 判断是否为"有限的非负/正整数"。
 * @param {*} v 任意值
 * @param {number} min 最小允许值（含）
 * @returns {boolean} v 为整数且 >= min 时 true
 */
function isIntAtLeast(v, min) {
  return typeof v === 'number' && Number.isInteger(v) && v >= min;
}

/**
 * 把部分行为配置合并进默认值并校验，产出完整行为对象。
 * 未出现的字段沿用默认值；`times` 不属于行为本身，由调用方处理。
 * @param {object|undefined} partial 部分行为配置；undefined / 空对象 = 全默认
 * @returns {object} 完整行为对象（结构见 DEFAULT_BEHAVIOR 注释）
 * @throws {Error} mode 非法或任一参数类型/取值非法时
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
  /* thinking 模式但没给思考文本：给一个默认值，保证该模式永远可测 */
  if (b.mode === 'thinking' && !b.thinking) b.thinking = '（mock 思考过程）';
  return b;
}

/**
 * 校验 Bearer token：expectToken 为空则放行；非空时要求请求头 Authorization
 * 形如 `Bearer <expectToken>`（大小写不敏感、忽略首尾空白）。
 * @param {object} behavior 完整行为对象
 * @param {string|undefined} authorizationHeader 请求的 Authorization 头
 * @returns {string|null} 通过返回 null；不通过返回错误描述文案
 */
function checkAuth(behavior, authorizationHeader) {
  if (!behavior.expectToken) return null;
  var got = String(authorizationHeader || '').replace(/^Bearer\s+/i, '').trim();
  var want = behavior.expectToken.trim();
  return got === want ? null : 'invalid api key (mock expectToken mismatch)';
}

/**
 * 解析回复正文：echo 模式取请求 messages 中最后一条 user 消息的 content
 *（字符串原样返回；content parts 数组返回其 JSON 字符串，便于校验图片 base64 完整性）；
 * 其余模式返回 behavior.text。
 * @param {object} behavior 完整行为对象
 * @param {object} reqBody Chat Completions 请求体
 * @returns {string} 回复正文文本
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
 * 把文本按固定字符数切块（最后一块可短于块大小；空文本返回空数组）。
 * @param {string} text 待切分文本
 * @param {number} size 每块字符数（>= 1）
 * @returns {string[]} 文本块数组
 */
function splitChunks(text, size) {
  var out = [];
  for (var i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

/**
 * 构造单个 usage 对象（字段缺失补 0；cached_tokens 以 prompt_tokens_details.cached_tokens 携带）。
 * @param {object} behavior 完整行为对象
 * @returns {object} OpenAI 格式 usage 对象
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
 * 异步把一次 SSE 流完整写入响应（思考块 → 正文块 → finish_reason → usage → [DONE]）。
 * stream-break 模式：只发送前 N 块（N 见 breakAfter 说明）后直接结束，不发 finish_reason / [DONE]，
 * 用于触发客户端的"流中断"错误路径。写入期间按 delayMs 逐块延迟。
 * @param {import('http').ServerResponse} res HTTP 响应对象（调用方已设置 SSE 响应头）
 * @param {object} behavior 完整行为对象
 * @param {object} reqBody Chat Completions 请求体
 * @param {number} requestId 本次请求序号（用于生成 chunk id，便于与请求日志对应）
 * @returns {Promise<void>} 流写完后 resolve（stream-break 模式在断流后 resolve）
 */
function speakSse(res, behavior, reqBody, requestId) {
  var model = (reqBody && typeof reqBody.model === 'string' && reqBody.model) || 'mock-llm';
  var created = Math.floor(Date.now() / 1000);
  var chunkId = 'chatcmpl-mock-' + requestId;

  /* 组装增量序列：先思考块（reasoning_content），后正文块（content） */
  var deltas = [];
  splitChunks(behavior.thinking, behavior.chunkSize).forEach(function (c) {
    deltas.push({ reasoning_content: c });
  });
  splitChunks(resolveContent(behavior, reqBody), behavior.chunkSize).forEach(function (c) {
    deltas.push({ content: c });
  });

  var limit = deltas.length;
  if (behavior.mode === 'stream-break') {
    /* breakAfter=0 → 总块数一半（至少 1 块）；否则按其值截断（上限为总块数） */
    limit = behavior.breakAfter > 0
      ? Math.min(behavior.breakAfter, Math.max(1, deltas.length))
      : Math.max(1, Math.floor(deltas.length / 2));
  }

  /* 组装要写出的序列：每项 { data: SSE 文本 }；块与块之间插一项 { delay: 毫秒 } */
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

  /* 依序执行序列：delay 项等待对应毫秒，data 项写入响应 */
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
 * 构造非流式（stream=false）的完整 JSON 响应体。
 * @param {object} behavior 完整行为对象
 * @param {object} reqBody Chat Completions 请求体
 * @param {number} requestId 本次请求序号（用于生成响应 id）
 * @returns {object} OpenAI 格式 chat.completion 对象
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
