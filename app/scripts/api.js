/*
 * api.js — Api module: OpenAI Chat Completions requests + SSE stream parsing + AbortController.
 *
 * User-facing error descriptions always come from SSC.I18n (see i18n.js) and are resolved with the
 * UI language active at throw time; the resolved text is persisted by app.js together with the
 * message node, so it is historical record and stays unchanged after a language switch.
 */
(function () {
  'use strict';

  window.SSC = window.SSC || {};

  var Api = {};

  /**
   * Build the full request URL.
   * `endpoint` may be `http://host:port`, `http://host:port/v1` (or even omit the protocol);
   * `/chat/completions` is appended automatically when missing.
   * @param {string} endpoint API endpoint configured by the user
   * @returns {string} the completed full request URL
   * @throws {Error} when endpoint is empty
   */
  Api.buildUrl = function (endpoint) {
    var base = String(endpoint || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error(SSC.I18n.t('errEmptyEndpoint'));
    if (!/^https?:\/\//i.test(base)) base = 'http://' + base;
    if (!/\/chat\/completions$/.test(base)) base += '/chat/completions';
    return base;
  };

  /**
   * Send a streaming chat request (async; progress is reported through callbacks; an abort counts as
   * a normal finish and goes through onDone without triggering onError).
   * The request body automatically carries stream_options.include_usage=true, asking the server to
   * report token usage in the last chunk of the stream (OpenAI standard; servers that do not support
   * the parameter ignore it or just omit usage, in which case onUsage simply never fires).
   * @param {object} config model config { endpoint: string, model: string, apiKey: string, thinkingIntensity: string }
   *   (thinkingIntensity is the custom thinking-intensity value; when non-empty it is attached to the
   *   request body as the reasoning_effort field, when empty the body is identical to the unconfigured case)
   * @param {Array<{role: string, content: string|Array<object>}>} messages conversation history (OpenAI Chat Completions format;
   *   for user messages with images the content is a content parts array: text parts + image_url parts (base64 data URL))
   * @param {object} callbacks callback set { onThinking: function(string): void, onToken: function(string): void, onUsage: function({inputTokens: number|null, outputTokens: number|null, cachedTokens: number|null}): void, onDone: function(): void, onError: function(Error): void }
   * @param {AbortSignal|null} signal abort signal (user clicked "stop generating")
   * @returns {void}
   */
  Api.stream = function (config, messages, callbacks, signal) {
    var url;
    try {
      url = Api.buildUrl(config.endpoint);
    } catch (err) {
      callbacks.onError(err); /* Invalid URL (empty endpoint): report the error and return immediately */
      return;
    }

    var settled = false; /* Guarantee onDone/onError fire at most once */
    var headers = { 'Content-Type': 'application/json' };
    if (config.apiKey && String(config.apiKey).trim()) {
      headers['Authorization'] = 'Bearer ' + String(config.apiKey).trim();
    }

    fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify((function () {
        /* Request body: empty thinking intensity = omit the field (exactly like the unconfigured case); otherwise carried as reasoning_effort */
        var body = {
          model: config.model,
          messages: messages,
          stream: true,
          stream_options: { include_usage: true }
        };
        var ti = config.thinkingIntensity != null ? String(config.thinkingIntensity).trim() : '';
        if (ti) body.reasoning_effort = ti;
        return body;
      })()),
      signal: signal
    })
      .then(function (res) {
        /* Response ok: non-2xx becomes an Error with a localized hint; 2xx proceeds to SSE parsing */
        if (!res.ok) {
          return res.text().then(function (txt) {
            throw new Error(extractHttpError(res.status, txt));
          });
        }
        return readSse(
          res,
          {
            onDelta: callbacks.onToken, /* body delta → onToken */
            onReason: callbacks.onThinking || function () {}, /* reasoning delta → onThinking (ignored when not provided) */
            onUsage: callbacks.onUsage || function () {}, /* usage info → onUsage (ignored when not provided) */
            onEnd: function () {
              if (!settled) { settled = true; callbacks.onDone(); } /* stream finished normally */
            },
            onErr: function (err) {
              if (!settled) { settled = true; callbacks.onError(err); } /* stream interrupted / parse failure */
            }
          },
          signal
        );
      })
      .catch(function (err) {
        /* Single error exit: fetch network error / non-2xx / SSE parse failure */
        if (signal && signal.aborted) {
          // User clicked "stop generating": normal finish, the caller keeps the content received so far
          if (!settled) { settled = true; callbacks.onDone(); }
          return;
        }
        if (!settled) {
          settled = true;
          callbacks.onError(describeFetchError(err, url));
        }
      });
  };

  /**
   * Read and parse the SSE stream:
   * - Parse `data: {json}` line by line, taking choices[0].delta.content (body text) and
   *   choices[0].delta.reasoning_content (reasoning; also accepts delta.reasoning) incrementally
   * - `data: [DONE]` ends the stream; all other lines (blank / keep-alive / comments) are ignored
   * - Stream ends without [DONE] / read interrupted → handled as an error
   * - signal already aborted (stop generating) → handled as a normal finish
   * @param {Response} res successful fetch response (res.ok is true, body is a ReadableStream)
   * @param {object} cb callbacks { onDelta: function(string): void, onReason: function(string): void, onEnd: function(): void, onErr: function(Error): void }
   * @param {AbortSignal|null} signal abort signal
   * @returns {Promise<void>} resolves after the stream is fully processed (onEnd or onErr has fired)
   */
  function readSse(res, cb, signal) {
    var reader = res.body.getReader();
    var decoder = new TextDecoder('utf-8');
    var buf = '';
    var gotDone = false;

    /**
     * Handle a single SSE line: only lines starting with `data:` are processed; `[DONE]` triggers onEnd,
     * JSON lines dispatch reasoning/body deltas, and all other lines (blank / keep-alive / comment /
     * unparseable) are ignored.
     * @param {string} line one line of SSE text (trailing \n already removed, \r stripped)
     * @returns {void}
     */
    function handleLine(line) {
      if (line.indexOf('data:') !== 0) return;
      var data = line.slice(5).trim();
      if (data === '[DONE]') {
        if (!gotDone) { gotDone = true; cb.onEnd(); }
        return;
      }
      var obj;
      try {
        obj = JSON.parse(data);
      } catch (e) {
        return; // Ignore unparseable lines
      }
      /* Usage info: with include_usage enabled it arrives in the last chunk (where choices may be
         an empty array), so it must be extracted before the delta checks */
      var usage = obj && obj.usage;
      if (usage && cb.onUsage) cb.onUsage(normalizeUsage(usage));
      var choice = obj && obj.choices && obj.choices[0];
      if (!choice || !choice.delta) return;
      var delta = choice.delta;
      var reasoning = delta.reasoning_content != null ? delta.reasoning_content : delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) cb.onReason(reasoning);
      if (typeof delta.content === 'string' && delta.content) cb.onDelta(delta.content);
    }

    /**
     * Recursive pump: read one chunk of the stream at a time, split it into lines and hand them to
     * handleLine, until the stream ends or a read fails.
     * On completion: [DONE] received or signal aborted → onEnd; otherwise onErr (stream interrupted).
     * @returns {Promise<void>} resolves after the whole stream is processed (onEnd or onErr has fired)
     */
    function pump() {
      return reader.read().then(
        function (r) {
          if (r.done) {
            if (signal && signal.aborted) { cb.onEnd(); return; } // Stop generating: normal finish
            if (gotDone) {
              cb.onEnd();
            } else {
              cb.onErr(new Error(SSC.I18n.t('errStreamClosed')));
            }
            return;
          }
          buf += decoder.decode(r.value, { stream: true });
          var nl;
          while ((nl = buf.indexOf('\n')) !== -1) {
            handleLine(buf.slice(0, nl).replace(/\r$/, ''));
            buf = buf.slice(nl + 1);
          }
          return pump();
        },
        function (err) {
          if (signal && signal.aborted) { cb.onEnd(); return; } // Stop generating: normal finish
          cb.onErr(new Error(SSC.I18n.t('errStreamRead',
            [err && err.message ? err.message : SSC.I18n.t('errStreamReadFail')])));
        }
      );
    }

    return pump();
  }

  /**
   * Normalize a single token count: only non-negative finite numbers are accepted; anything else
   * (missing / string / negative / NaN) yields null.
   * @param {*} v raw value
   * @returns {number|null} token count; null when invalid
   */
  function toTokenCount(v) {
    return typeof v === 'number' && isFinite(v) && v >= 0 ? v : null;
  }

  /**
   * Normalize the usage object of an SSE chunk: supports the OpenAI standard fields
   * (prompt_tokens / completion_tokens / prompt_tokens_details.cached_tokens) and the
   * DeepSeek-style prompt_cache_hit_tokens; each of the three fields may be null.
   * @param {object} u raw usage object
   * @returns {{ inputTokens: number|null, outputTokens: number|null, cachedTokens: number|null }}
   */
  function normalizeUsage(u) {
    var details = u && u.prompt_tokens_details;
    var cached = toTokenCount(details && details.cached_tokens);
    if (cached == null) cached = toTokenCount(u && u.prompt_cache_hit_tokens);
    return {
      inputTokens: toTokenCount(u && u.prompt_tokens),
      outputTokens: toTokenCount(u && u.completion_tokens),
      cachedTokens: cached
    };
  }

  /** non-2xx status code → i18n message key (the hint is prefixed to the error description; unlisted codes use httpGeneric) */
  var HTTP_HINT_KEYS = {
    400: 'http400',
    401: 'http401',
    403: 'http403',
    404: 'http404',
    408: 'http408',
    429: 'http429',
    500: 'http500',
    502: 'http502',
    503: 'http503',
    504: 'http504'
  };

  /**
   * Build the error description for a non-2xx response: localized hint + HTTP status code + the error
   * message returned by the API (preferring the OpenAI shape {error:{message}}, then {message}; for
   * non-JSON responses the first 160 characters are used).
   * @param {number} status HTTP status code
   * @param {string} text response body text (may be empty or non-JSON)
   * @returns {string} user-facing error description (current UI language)
   */
  function extractHttpError(status, text) {
    var hint = SSC.I18n.t(HTTP_HINT_KEYS[status] || 'httpGeneric');
    var base = SSC.I18n.t('httpBase', [hint, status]);
    if (!text) return base;
    try {
      var j = JSON.parse(text);
      var m = (j && j.error && j.error.message) || (j && j.message);
      if (typeof m === 'string' && m) return SSC.I18n.t('httpDetail', [base, m]);
    } catch (e) { /* non-JSON response, keep going */ }
    var t = String(text).trim().replace(/\s+/g, ' ').slice(0, 160);
    return t ? SSC.I18n.t('httpDetail', [base, t]) : base;
  }

  /**
   * Build the description for a fetch-phase (connection-level) error.
   * @param {Error} err error thrown by fetch (usually a TypeError when the connection fails)
   * @param {string} url request URL (used to hint the user to check the endpoint)
   * @returns {string} user-facing error description (current UI language)
   */
  function describeFetchError(err, url) {
    if (err instanceof TypeError) {
      return SSC.I18n.t('errConnect', [url]);
    }
    return err && err.message ? err.message : String(err);
  }

  SSC.Api = Api;
})();
