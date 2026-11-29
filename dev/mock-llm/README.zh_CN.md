[ [English](README.md) | 中文 ]

# mock-llm

零依赖（仅使用 Node.js 内置模块）的 OpenAI 兼容 Chat Completions mock 服务，用于 super-simple-chat 前端的**本地端到端测试**：

- 不消耗真实 LLM API 的 token 额度；
- 只监听回环地址（默认 `127.0.0.1`），请求与数据不出本机，不会意外访问外网或泄露对话内容；
- 应答内容、节奏、错误行为均可通过控制接口随时调整，agent / 测试脚本无需改代码或重启进程。

## 目录

- `index.js` — HTTP 入口：CLI 参数、路由（LLM 端点 + `/__mock/*` 控制端点）、请求日志
- `behavior.js` — 行为（scenario）定义与 OpenAI 兼容响应构造（SSE 流 / 非流式 JSON）

## 快速开始

```sh
# 启动（默认端口 8787，仅监听 127.0.0.1）
node dev/mock-llm/index.js
node dev/mock-llm/index.js --port 18787        # 指定端口
node dev/mock-llm/index.js --host 127.0.0.1    # 显式指定监听地址（默认已如此）
```

启动参数：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--port PORT` | `8787` | 监听端口；端口被占用时进程报错退出（与 `bin/super-simple-chat` 行为一致），请换端口 |
| `--host HOST` | `127.0.0.1` | 监听地址，保持回环即可保证不出本机 |
| `-h, --help` | — | 打印用法 |

前端接入：在设置页把 **API Endpoint** 填为 `http://127.0.0.1:8787/v1`（或 `http://127.0.0.1:8787`，前端会自动补全路径），**Model name** 任意（mock 原样回显），**API Key** 任意（除非行为设置了 `expectToken`）。

## 端点一览

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/v1/chat/completions`（亦接受 `/chat/completions`） | POST | OpenAI 兼容 LLM 端点，应答由"当前行为"决定 |
| `/__mock/behavior` | GET | 查看当前行为与剩余生效次数 |
| `/__mock/behavior` | POST | 设定行为（body 为行为字段的部分集，可附带 `times`） |
| `/__mock/requests` | GET | 最近 N 次 LLM 请求日志（`?n=20`，最新在前，上限 100 条） |
| `/__mock/requests/last` | GET | 最近一次 LLM 请求的完整记录 |
| `/__mock/reset` | POST | 行为恢复默认、清空请求日志 |
| `/__mock/health` | GET | 健康检查（`{"ok":true}`） |

LLM 端点已开启 CORS（`Access-Control-Allow-Origin: *` 等），可从任意源（如静态服务的 9998 端口）直接 fetch。

## 行为字段

设定行为：`POST /__mock/behavior`，body 为下面字段的**任意子集**，未给出的字段沿用默认值：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `mode` | string | `"reply"` | 行为模式，见下表 |
| `text` | string | `这是 mock-llm 生成的回复。` | 回复正文（`reply` / `thinking` 模式） |
| `thinking` | string | `""`（`thinking` 模式为 `（mock 思考过程）`） | 思考文本，先于正文以 `reasoning_content` 块流出 |
| `chunkSize` | int ≥ 1 | `10` | 每个 SSE 块的字符数 |
| `delayMs` | int ≥ 0 | `5` | 块间延迟（毫秒），测"停止生成"等场景可调大 |
| `sendUsage` | boolean | `true` | 流末尾是否附 usage 块（`stream:false` 时是否附 usage 字段） |
| `usage` | object | `{prompt_tokens:10, completion_tokens:20, cached_tokens:0}` | usage 数值，均可选非负整数 |
| `status` | 100..599 | `500` | `http-error` 模式返回的 HTTP 状态码 |
| `errorText` | string | — | `http-error` 模式返回的 `{error.message}` 文案 |
| `breakAfter` | int ≥ 0 | `0` | `stream-break` 模式发送多少个块后断流；`0` = 总块数的一半（至少 1 块） |
| `expectToken` | string | `""` | 非空时要求请求携带 `Authorization: Bearer <该值>`，不匹配回 401 |

另可附带 `times`（int ≥ 1）：行为只生效 N 次 LLM 请求后自动恢复默认（例如"只让下一次请求报错"）。

### 模式

| `mode` | 行为 | 典型用途 |
| --- | --- | --- |
| `reply` | 流式返回 `text`（`stream:false` 时回完整 JSON） | 正常聊天、流式渲染、token 统计 |
| `echo` | 回显请求 `messages` 中最后一条 user 消息的 content（content parts 数组回显为 JSON 字符串） | 校验请求体内容（尤其图片 base64 data URL 的完整性） |
| `thinking` | 先逐块流出 `reasoning_content`（`thinking` 字段），再流正文 | 思考块 UI |
| `stream-break` | 发出前 N 块后直接断开连接，**不**发 `finish_reason` / `[DONE]` | 客户端"流中断"错误路径 |
| `http-error` | 非流式，直接回 `status` + `{"error":{"message": errorText}}` | 401 / 429 / 5xx 等错误提示路径 |

SSE 流的标准形态（与真实 OpenAI API 一致）：若干 `delta` 块 → `delta: {}` + `finish_reason: "stop"` 块 → （若 `sendUsage`）`choices: []` + `usage` 块 → `data: [DONE]`。请求携带 `reasoning_effort` 时 mock 照常应答（该字段仅用于校验前端是否正确发送）。

## 使用示例

```sh
# 默认行为下直接聊天（无需设定）
curl -N -X POST http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"any","messages":[{"role":"user","content":"hi"}]}'

# 下一次请求模拟 429 限流，之后自动恢复默认
curl -X POST http://127.0.0.1:8787/__mock/behavior \
  -d '{"mode":"http-error","status":429,"errorText":"rate limited","times":1}'

# 慢速流式（每块 500ms），配合"停止生成"测试
curl -X POST http://127.0.0.1:8787/__mock/behavior \
  -d '{"text":"一段很长的回复……","chunkSize":4,"delayMs":500}'

# 校验前端发出的请求体（图片消息会带 content parts 数组）
curl -s http://127.0.0.1:8787/__mock/requests/last

# 查当前行为 / 重置
curl -s http://127.0.0.1:8787/__mock/behavior
curl -X POST http://127.0.0.1:8787/__mock/reset
```

测试脚本（playwright）中的典型用法：

```js
// 发送一条消息并断言 mock 回复出现在界面上
await page.getByRole('button', { name: /Send|发送/ }).click();
await page.waitForSelector('text=这是 mock-llm 生成的回复', { timeout: 10000 });

// 反向断言前端发出的请求体（经 mock 的请求日志）
const last = await (await fetch('http://127.0.0.1:8787/__mock/requests/last')).json();
// last.request.body.messages / last.request.auth / ...
```

请求日志条目结构：`{ id, ts, path, model, stream, mode, auth, body }`（`id` 单调递增，与 SSE chunk 的 `chatcmpl-mock-<id>` 对应，便于和 stdout 日志对照）。

## 约定与注意

- **确定性**：默认无随机数、延迟极短（5ms / 块），测试可复现且快；需要"慢"时显式调大 `delayMs`。
- **不出本机**：保持 `--host` 为回环地址；mock 不访问任何外部资源。
- **端口冲突**：启动前请确认目标端口未被占用（`ss -ltnp` / `lsof -i :<port>`），被占用时进程会直接报错退出。
- **日志**：每次 LLM 请求与控制操作都会打印一行到 stdout（`[mock-llm] #id POST ...`），排错时直接读进程输出即可。
- **不属于产品**：mock-llm 是 `dev/` 下的开发工具，不参与 `app/` 静态产物与部署流程（`dev/cache-bust.sh` 只遍历 `app/` 目录）。
- 修改代码时遵守仓库的注释标准（每个函数带 JSDoc：功能描述、`@param`、`@returns`、必要时 `@throws`）。
