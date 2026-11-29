[ English | [中文](README.zh_CN.md) ]

# mock-llm

A zero-dependency (Node.js built-in modules only) OpenAI-compatible Chat Completions mock server for **local end-to-end testing** of the super-simple-chat frontend:

- it consumes no token quota of a real LLM API;
- it only listens on the loopback address (`127.0.0.1` by default), so requests and data never leave the machine and it never accidentally reaches the internet or leaks conversation content;
- the reply content, pace and error behavior can be adjusted at any time through the control endpoints, so agents / test scripts never need to change code or restart the process.

## Layout

- `index.js` — HTTP entry point: CLI arguments, routing (LLM endpoint + `/__mock/*` control endpoints), request log
- `behavior.js` — behavior (scenario) definitions and OpenAI-compatible response construction (SSE stream / non-streaming JSON)

## Quick start

```sh
# Start (default port 8787, listening on 127.0.0.1 only)
node dev/mock-llm/index.js
node dev/mock-llm/index.js --port 18787        # choose a port
node dev/mock-llm/index.js --host 127.0.0.1    # explicitly set the listen address (already the default)
```

Startup arguments:

| Argument | Default | Description |
| --- | --- | --- |
| `--port PORT` | `8787` | Listen port; when the port is already in use the process exits with an error (same behavior as `bin/super-simple-chat`), so pick another port |
| `--host HOST` | `127.0.0.1` | Listen address; keeping it on loopback guarantees nothing leaves the machine |
| `-h, --help` | — | Print the usage |

Connecting the frontend: on the settings page set **API Endpoint** to `http://127.0.0.1:8787/v1` (or `http://127.0.0.1:8787`; the frontend completes the path automatically), **Model name** to anything (the mock echoes it back), and **API Key** to anything (unless a behavior sets `expectToken`).

## Endpoint overview

| Endpoint | Method | Description |
| --- | --- | --- |
| `/v1/chat/completions` (also accepts `/chat/completions`) | POST | OpenAI-compatible LLM endpoint; the reply is decided by the "current behavior" |
| `/__mock/behavior` | GET | Show the current behavior and the number of remaining uses |
| `/__mock/behavior` | POST | Set the behavior (the body is any subset of the behavior fields, optionally with `times`) |
| `/__mock/requests` | GET | Recent N LLM request log entries (`?n=20`, newest first, at most 100) |
| `/__mock/requests/last` | GET | Complete record of the most recent LLM request |
| `/__mock/reset` | POST | Restore the default behavior and clear the request log |
| `/__mock/health` | GET | Health check (`{"ok":true}`) |

CORS is enabled on the LLM endpoint (`Access-Control-Allow-Origin: *` etc.), so it can be fetched directly from any origin (e.g. the static site on port 9998).

## Behavior fields

Set a behavior with `POST /__mock/behavior`; the body is **any subset** of the fields below and omitted fields keep their default values:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `mode` | string | `"reply"` | Behavior mode, see the table below |
| `text` | string | `这是 mock-llm 生成的回复。` | Reply body (`reply` / `thinking` modes) |
| `thinking` | string | `""` (`（mock 思考过程）` in `thinking` mode) | Reasoning text, streamed before the body as `reasoning_content` chunks |
| `chunkSize` | int ≥ 1 | `10` | Characters per SSE chunk |
| `delayMs` | int ≥ 0 | `5` | Delay between chunks (ms); increase it to test scenarios such as "stop generating" |
| `sendUsage` | boolean | `true` | Whether to append a usage chunk at the end of the stream (whether to include the usage field when `stream:false`) |
| `usage` | object | `{prompt_tokens:10, completion_tokens:20, cached_tokens:0}` | Usage numbers, each an optional non-negative integer |
| `status` | 100..599 | `500` | HTTP status code returned by `http-error` mode |
| `errorText` | string | — | `{error.message}` text returned by `http-error` mode |
| `breakAfter` | int ≥ 0 | `0` | How many chunks `stream-break` mode sends before breaking the stream; `0` = half of the total (at least 1 chunk) |
| `expectToken` | string | `""` | When non-empty, the request must carry `Authorization: Bearer <that value>`, otherwise 401 is returned |

You may also pass `times` (int ≥ 1): the behavior only applies to N LLM requests and then automatically reverts to the default (e.g. "only make the next request fail").

### Modes

| `mode` | Behavior | Typical use |
| --- | --- | --- |
| `reply` | Stream back `text` (a complete JSON body when `stream:false`) | Normal chat, streaming rendering, token statistics |
| `echo` | Echo the content of the last user message in the request `messages` (a content parts array is echoed as a JSON string) | Verify request body content (especially the integrity of image base64 data URLs) |
| `thinking` | Stream `reasoning_content` chunk by chunk first (`thinking` field), then the body | Reasoning block UI |
| `stream-break` | Send the first N chunks and then drop the connection, **without** `finish_reason` / `[DONE]` | The client's "stream interrupted" error path |
| `http-error` | Non-streaming, directly returns `status` + `{"error":{"message": errorText}}` | Error paths such as 401 / 429 / 5xx |

The standard shape of an SSE stream (identical to the real OpenAI API): a few `delta` chunks → a `delta: {}` + `finish_reason: "stop"` chunk → (if `sendUsage`) a `choices: []` + `usage` chunk → `data: [DONE]`. When the request carries `reasoning_effort` the mock replies normally (the field is only used to verify that the frontend sends it correctly).

## Usage examples

```sh
# Chat directly with the default behavior (no setup needed)
curl -N -X POST http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"any","messages":[{"role":"user","content":"hi"}]}'

# Simulate a 429 rate limit for the next request, then revert to the default automatically
curl -X POST http://127.0.0.1:8787/__mock/behavior \
  -d '{"mode":"http-error","status":429,"errorText":"rate limited","times":1}'

# Slow streaming (500ms per chunk) for testing "stop generating"
curl -X POST http://127.0.0.1:8787/__mock/behavior \
  -d '{"text":"一段很长的回复……","chunkSize":4,"delayMs":500}'

# Inspect the request body sent by the frontend (image messages carry a content parts array)
curl -s http://127.0.0.1:8787/__mock/requests/last

# Show the current behavior / reset
curl -s http://127.0.0.1:8787/__mock/behavior
curl -X POST http://127.0.0.1:8787/__mock/reset
```

A typical use in a test script (playwright):

```js
// Send a message and assert that the mock reply appears in the UI
await page.getByRole('button', { name: /Send|发送/ }).click();
await page.waitForSelector('text=这是 mock-llm 生成的回复', { timeout: 10000 });

// Assert in the other direction on the request body sent by the frontend (via the mock request log)
const last = await (await fetch('http://127.0.0.1:8787/__mock/requests/last')).json();
// last.request.body.messages / last.request.auth / ...
```

Request log entry structure: `{ id, ts, path, model, stream, mode, auth, body }` (`id` increases monotonically and matches the `chatcmpl-mock-<id>` of the SSE chunks, so entries can be cross-referenced with the stdout log).

## Conventions and caveats

- **Determinism**: by default there is no randomness and delays are very short (5ms per chunk), so tests are reproducible and fast; raise `delayMs` explicitly when you need things to be "slow".
- **Nothing leaves the machine**: keep `--host` on a loopback address; the mock never accesses any external resource.
- **Port conflicts**: before starting, make sure the target port is free (`ss -ltnp` / `lsof -i :<port>`); when it is in use the process exits with an error directly.
- **Logging**: every LLM request and control operation prints one line to stdout (`[mock-llm] #id POST ...`); when debugging, just read the process output.
- **Not part of the product**: mock-llm is a development tool under `dev/` and is not part of the static `app/` output or the deployment flow (`dev/cache-bust.sh` only walks the `app/` directory).
- When changing the code, follow the repository's comment standard (every function has a JSDoc block: description, `@param`, `@returns`, and `@throws` when relevant).
