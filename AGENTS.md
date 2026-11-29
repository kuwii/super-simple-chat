# AGENTS.md

## Project overview

An ultra-lightweight pure-static chat tool (no build step, no dependencies, no backend) that talks to any OpenAI-compatible LLM API and keeps all data in browser local storage. See [README.md](README.md) for details.

The code lives under `app/` and loads in this order, all attached to the `window.SSC` namespace (plain `<script>`, not ES modules): `i18n.js` (bilingual English/Chinese UI string constants and language state) → `crypto.js` (Web Crypto encryption wrapper, zero dependencies) → `store.js` (IndexedDB persistence, including the session encryption layer: per-record AES-GCM envelopes + in-memory keys) → `transfer.js` (session import/export: JSON file format packaging/parsing, temporary ID decoupling and encrypted-bundle decryption checks, zero dependencies) → `api.js` (requests and SSE parsing) → `markdown.js` (lightweight Markdown renderer, zero dependencies) → `ui.js` (DOM rendering and events, including the lock screen panel and the encryption/import password modals) → `app.js` (in-memory state and program entry, including encryption state transitions and import/export orchestration). All UI text must be obtained from `SSC.I18n` in the current language (conventions in the header comment of `i18n.js`); other modules must not hardcode natural-language text.

`dev/mock-llm/` is a zero-dependency Node mock OpenAI-compatible LLM API intended only for local end-to-end testing (Node built-in modules only; usage in `dev/mock-llm/README.md`), and is not part of the `app/` static output or the deployment flow; `dev/cache-bust.sh` is the cache-bust script used by the build.

## Directory structure conventions (mandatory)

`app/` is layered by responsibility; do not pile all files into the `app/` root:

| Directory | Contents | Notes |
| --- | --- | --- |
| `app/` (root) | `index.html` only | Entry page; no functional logic, styles or resources may be scattered in the root |
| `app/scripts/` | All `.js` files | All page logic (including `i18n.js` / `store.js` / `api.js` / `ui.js` / `app.js`) goes here |
| `app/styles/` | All `.css` files | All styles and other non-functional presentation goes here |
| `app/resources/` | All other non-HTML resources (images, icons etc.) | e.g. `github-black.svg` / `github-white.svg` |

### Rules

- **New files**: `.js` → `app/scripts/`, `.css` → `app/styles/`, images and other non-HTML resources → `app/resources/`; only `index.html` stays in the `app/` root.
- **Reference paths**: in `index.html`, scripts are referenced as `scripts/xxx.js` and styles as `styles/xxx.css`; resources under `resources/` are referenced by JS/HTML with the relative path `resources/xxx` (e.g. `resources/github-black.svg` in `ui.js`). After moving or adding files you must update every reference.
- **Build script**: the cache-bust step in `.github/workflows/deploy.yml` walks every file in `app/styles` and `app/scripts`, computes a per-file hash and replaces the matching `?v=__CACHE_BUST__` reference in the HTML by file name (no build-script change is needed for new files); whenever the directory layout or the HTML reference format changes, update it accordingly, otherwise the deployment cannot fetch the files.

## README maintenance conventions (mandatory)

READMEs are maintained per language: `README.md` (English) and `README.zh_CN.md` (Chinese). Every version must have identical content, differing only in language.

- **Keep in sync**: when updating a README you must update **every** language version — any added/changed/removed section, feature or usage note must land in all of them; changing only one is not allowed. Content drift between versions counts as a defect.
- **Language switch button group**: the first line of every version is a text-simulated button group `[ English | 中文 ]` (the whole line wrapped in square brackets): the word for the current language is plain text, the other language's word is a Markdown link to that version's file (e.g. in the English version `中文` links to `README.zh_CN.md`). When adding a language version, extend the button group in every version accordingly.

## Language conventions for comments and documentation (mandatory)

- **Default to English**: code comments and documentation (READMEs, module headers, design notes, JSDoc blocks) are written in English by default.
- **Bilingual versions stay in sync**: when a document is maintained in several languages (e.g. the READMEs), every language version must be updated together and must not drift in content; only genuinely localized content (e.g. the Chinese strings in the app UI / `i18n.js`) stays as designed.

## Git commit conventions (mandatory)

- **Write commit messages in English**: both subject and body use English, following the conventional style (e.g. the `feat:` / `fix:` / `docs:` / `chore:` prefixes, one-line subject).

## Local E2E testing conventions (mandatory)

- **Check for port conflicts**: during local E2E testing a service may already be running on the default port. Before starting a local service for testing you must check whether the target port is already in use (e.g. with `ss -ltnp` / `lsof -i :<port>`); if the default port is taken, explicitly pick another free port for the test, so the test does not accidentally connect to an existing service and test the wrong thing.
- **Use mock-llm as the LLM API backend**: for end-to-end testing, always use the mock OpenAI-compatible LLM API in `dev/mock-llm/` (zero dependencies; usage in `dev/mock-llm/README.md`) as the LLM API backend — never call a real LLM API (it burns token quota) and never point at any external address that could leak conversation data; unless the user explicitly allows using a real API. If the task cannot be completed without a real LLM API (e.g. when the behavior under a real model's output must be verified), stop first, explain why to the user and continue only after explicit consent.

## Comment standard (mandatory)

JavaScript has no type system and is hard to read, which makes long-term maintenance prone to "not understanding the code". Therefore **every function** in this project's JS code must carry a standard comment describing its parameters (meaning and type) and return value (meaning and type).

### Format

Use JSDoc block comments (`/** ... */`) directly above the function definition, containing:

1. **Description**: one sentence stating what it does; add notes for non-obvious behavior (side effects, boundary conditions, early returns, idempotency, throttling, fire-and-forget etc.).
2. **@param**: one line per parameter in the form `@param {type} name description`. Annotate object/array parameters inline, e.g.:
   - `{object} config { endpoint: string, model: string, apiKey: string }`
   - `{Array<{role: string, content: string}>} messages`
   - `{function(string): void} onToken`
3. **@returns**: always present, with type and description. Use `{void}` when there is no return value; `Promise<...>` for async; union types such as `{string|null}` with each branch explained.
4. **@throws**: required for functions that throw deliberately, stating the trigger condition.

Example:

```js
/**
 * Build a composite primary key range covering every record of a session.
 * @param {string} sessionId session id
 * @returns {IDBKeyRange} composite key range
 */
function sessionRange(sessionId) { ... }

/**
 * Finalize: write the complete assistant message into messages, delete the checkpoint and update the session (single
 * transaction, fire-and-forget).
 * @param {string|null} errText error description; null means a normal completion
 * @returns {void} returns immediately when there is no in-flight stream
 */
function finalizeStream(errText) { ... }
```

### Rules

- **New functions**: must carry the standard comment above; bare functions are not allowed.
- **Modified functions**: when the signature changes (parameters added/removed, types changed) or the behavior changes (return value semantics, side effects, boundary conditions), update the corresponding comment at the same time.
- **Callbacks / closures**:
  - With parameters or a return value and non-obvious semantics → use full JSDoc (e.g. handle methods exposed to other modules, callbacks passed to other modules).
  - One line and self-explanatory (e.g. `resolve(req.result)`, an empty `then` callback) → may be omitted, with a short line comment when necessary.
  - Event handler callbacks → one short line comment describing the trigger scenario (e.g. `/* Enter sends (Shift+Enter inserts a newline) */`).
  - Iteration callbacks with non-obvious logic (forEach / map / filter) → at least one line explaining what each iteration does.
- **Comment language**: English (see "Language conventions for comments and documentation"); JSDoc type annotations use English.
- **Keep comments in sync with the code**: outdated comments are more dangerous than none; after changing code, re-check whether its comments are still accurate.
