# Plugins — feature reference

This repo ships **seven per-concern server plugins** plus a shared transport, and a
**TUI part** (`plugins/tui.js`, exported as `./tui`) that republishes the client tab
strip. Each server plugin registers only its own hook surface; they all import the
`plugins/transport.js` ESM singleton, so every plugin in a process shares **one**
socket, **one** bootstrap handshake, and **one** capability gate — loading one plugin
or all seven is functionally identical.

| plugin | file | hook surface | authority |
|--------|------|--------------|-----------|
| secrets | `plugins/plugin-secrets.js` | `tool.execute.before`, `permission.ask` | local, always-on `.env` hardblock |
| hooks | `plugins/plugin-hooks.js` | `tool.execute.before` (non-task), `tool.execute.after`, `shell.env` | general tool gate → Python |
| task | `plugins/plugin-task.js` | `tool.execute.before` (task only) | subagent launch gate → Python |
| permission | `plugins/plugin-permission.js` | `permission.ask` | yes/no popups → Python |
| context | `plugins/plugin-context.js` | `experimental.session.compacting`, `event` (context syncs) | context interface → Python |
| events | `plugins/plugin-events.js` | `event` | observer-only forwarding → Python |
| signals | `plugins/plugin-signals.js` | `event` | pattern detector → Python `signal` |

---

## Wire protocol — per-plugin prefixes

Every JS→Py line on the socket MAY carry the owning plugin's letter followed by
a `:` before the JSON payload; the Python brain strips it before decoding.
Py→JS lines (bootstrap/config replies, `capabilities.update` pushes, reverse-RPC
replies) are always plain JSON — the prefix exists so the *server* knows which
plugin a hook line came from, which it cannot tell from the JSON alone.

| letter | plugin | emits |
|--------|--------|-------|
| `h:` | plugin-hooks | `pre`, `post`, `shell-env`, its own `event` lines |
| `t:` | plugin-task | `pre` (task gate), its own `event` lines |
| `p:` | plugin-permission | `permission`, its own `event` lines |
| `c:` | plugin-context | `context` (compacting + context syncs) |
| `e:` | plugin-events | `event.pipeline`, fire-and-forget `event` |
| `e:` | plugin-signals | `signal` (rare, action-request RPC) |
| `e:` | plugin-tui | `tabs` (TUI-only tab snapshot; fire-and-forget) |
| `s:` | plugin-secrets | **never** — the hardblock is local-only, no socket bytes |

Bridge-level ops (`bootstrap`, `config`) and every Py→JS line are unprefixed.

**Reverse-RPC replies carry the prefix too** (`REPLY_PREFIX` in transport.js):
`session.context.read`, `session.intel`, `session.summarize` reply with `c:`;
`task.launch` replies with `t:`; `permission.answer` replies with `p:`. A Python
brain that routes replies back by `id` only needs to strip `^[ecpths]:` from
every line it reads (reference: `scripts/client.py` `strip_plugin_prefix`).

---

## plugin-secrets.js — `.env` hardblock (LOCAL invariant)

The one deliberate exception to "Python owns all decisions": secret files are
never exposed to the model, **even when no brain is connected**. It runs before
the Python gate (list it first in `opencode.json`) and never consults Python,
never waits on bootstrap, and is not capability-gated.

Features:

- Blocks **file tools** (`read`, `edit`, `write`, `glob`, `grep`, `list`) whose
  args name a protected file: basenames matching `.env`, `.env.*`, or their glob
  forms (`.env*`), with `~` expansion and quote stripping.
- Blocks **bash** commands containing a `.env` token (`cat .env`, `curl .env.local`,
  `source .env`, …) — token-based, word-bounded.
- Denies **`permission.ask`** prompts that name protected files, even when the
  permission system (not a tool arg) is the access path.
- Allows `.env.example` / `.env.example.*` — example files are meant to be shared.
- Blocks by **throwing** in `tool.execute.before` (opencode aborts the tool) and
  by `output.status = "deny"` in `permission.ask`.

---

## plugin-hooks.js — general hook interface

The wire that connects opencode's generic hooks to the Python brain. Owns every
tool **except** `task` (plugin-task.js owns those), so exactly one `pre` RPC
fires per tool invocation.

| hook | capability | Python op | blocking |
|------|-----------|-----------|----------|
| `tool.execute.before` | `pre` | `pre` | yes (throw to block) |
| `tool.execute.after` | `post` | `post` | no |
| `shell.env` | `shellEnv` | `shell-env` | no |

`pre` reply contract (`{ok:true, ...}`): `{allow:false, reason}` blocks;
`{args:{...}}` mutates tool args (merged over the originals). On a lost brain
the hook **throws** (fail-closed) unless `OPENCODE_FAIL_OPEN=1`.

`post` reply contract: `{title}`, `{output}`, `{metadata:{...}}` replace/merge
the corresponding output fields. `shell-env` reply: `{env:{...}}` merged into
`output.env`.

---

## plugin-task.js — subagent launch gate

opencode has no plugin API that launches subagents, so the `pre`-hook gate on
`tool === "task"` is the only place Python's TaskManager rules can interpose.

- Returns immediately for every non-task tool (delegates to plugin-hooks.js).
- Surfaces the subagent fields **explicitly** so Python decides without
  re-parsing opaque args:

  ```json
  { "op": "pre", "body": { "tool": "task", "task": {
      "prompt": "...", "description": "...", "agent": "general", "model": "..." } } }
  ```

- **Gate enrichment:** the `pre` body also carries best-effort introspection
  so Python can validate the request against what actually exists:
  `available_agents` (`client.app.agents()` — `{name, description, mode,
  builtIn, model}` per agent) and `tool_ids` (`client.tool.ids()` — every
  registered tool, confirming `task` is available). Both are time-bounded
  (~350ms each, parallel) and fail-safe to `null` — the gate never blocks on
  discovery (`client.tool.list()` needs a provider/model the gate cannot
  resolve, so `ids()` stands in for schema checks).
- Same fail-closed semantics as the general gate; supports `{args}` mutation
  and `{allow:false}` denial.

---

## plugin-permission.js — permission authority (human-in-the-chain)

The yes/no popups (TUI, IDE integrations like PyCharm, web) **are** the
`permission.ask` hook: opencode shows the prompt when the hook leaves
`output.status` as `"ask"`.

| hook | capability | Python op | blocking |
|------|-----------|-----------|----------|
| `permission.ask` | `permission` | `permission` | yes (sets status) |

Reply contract (`{ok:true, ...}`): `{status:"allow"|"ask"|"deny"}` (v0.4), with
backwards-compat `{allow:bool}` from the minimal test brain. On a lost brain the
hook **denies** (fail-closed) unless `OPENCODE_FAIL_OPEN=1`; with no brain ever
connected it leaves the default ask flow. Python drives richer flows by pushing
a `user`-kind part via `session.inject` (the human's answer resumes the chain).

Every `permission.asked` event carries the permission **`id`** (plus
`sessionID`, `callID`, `type`, `pattern`, `title`) so Python can correlate a
pending prompt with a later programmatic settlement:

```json
{ "type": "push", "channel": "permission.answer", "body": {
  "id": "…", "permissionID": "…", "sessionID": "…",
  "response": "once|always|reject", "directory": "…" } }
```

transport.js calls `client.postSessionIdPermissionsPermissionId` (the same
endpoint the popup buttons hit) and replies `{id, ok, permissionID, response}`.
This lets Python auto-approve/deny prompts it already ruled on (e.g. from
rules) without flashing a popup. `response` follows the SDK semantics;
anything else replies `{ok:false, error:{code:"invalid_request"}}`.

---

## plugin-context.js — context interface

| hook | capability | Python op | blocking |
|------|-----------|-----------|----------|
| `experimental.session.compacting` | `context` | `context` | no |
| `event` (context triggers only) | `context` | `context` (fire-and-forget) | no |

Compacting reply contract: `{prompt:"…"}` replaces the compaction prompt;
`{context:[…]|"…"}` injects items into `output.context`.

**Context reading (reverse-RPC):** Python can request the current session
context at any time by pushing:

```json
{ "type": "push", "channel": "session.context.read", "body": { "id": "…", "sessionID": "…" } }
```

transport.js fetches `client.session.get` + `client.session.messages` and
replies over the socket (a normal `{id, ok, session, messages}` response):
`session` is the `Session`, `messages` is the `Message[]` the model actually
saw. Use it to diff context before deciding what to inject. Fail-safe: any
client error (or no active client) replies `{ok:false, error:{code, message}}`.

`session.inject` accepts optional A2A turn knobs in the push body —
`messageID`, `model`, `agent`, `system`, `tools` — which transport.js forwards
into the `promptAsync` body so the Python brain can steer the injected turn
(target model/agent, custom system prompt, allowed tools).

**Task launch (reverse-RPC):** Python can spawn a subagent at any time —
the bridge replicates the opencode `task` tool over the SDK (the SDK exposes
no `tool.execute`, but the task tool itself is just "create a child session +
prompt it with the target agent"):

```json
{ "type": "push", "channel": "task.launch", "body": {
  "id": "…", "prompt": "…",
  "agent": "…", "model": { "providerID": "…", "modelID": "…" },
  "system": "…", "tools": { "bash": true },
  "title": "…", "parentSessionID": "…", "directory": "…",
  "timeoutMs": 0
} }
```

transport.js runs `client.session.create` (body `{parentID, title}`) then
`client.session.prompt` (body `{parts:[text], agent, model, system, tools}`),
which blocks until the run finishes, and replies:

```json
{ "id": "…", "ok": true, "sessionID": "…", "info": { "…": "…" }, "parts": [ "…" ], "text": "…" }
```

`text` is the last text part (mirrors the task tool's output extraction), so
an MCP brain can expose a native `task_run`-style tool that wraps `task`.
All knobs are optional except `prompt`; `timeoutMs` (default 0 = wait
forever) replies `{ok:false, error:{code:"timeout", sessionID}}` and aborts
the session best-effort via `client.session.abort`. First reply wins — a
timeout reply is never followed by a late result reply.

**Session intel (reverse-RPC):** bounded reads of the session state, either
on demand or as the compaction handshake:

```json
{ "type": "push", "channel": "session.intel", "body": { "id": "…", "sessionID": "…", "what": ["stats", "recent", "diff", "todo"] } }
```

transport.js replies `{id, ok, sessionID, stats?, recent?, diff?, todo?}`:
- `stats` — `{total, byRole, lastUpdated}` (message count / role split / last activity)
- `recent` — the last 20 text parts, each trimmed, joined and capped at
  12k chars — the shape, never the full dump (use `session.context.read`
  for the full message list)
- `diff` — `FileDiff[]` (`{file, before, after, additions, deletions}`)
- `todo` — `Todo[]` (`{id, content, status, priority}`)

Every item is fail-safe: a broken SDK surface yields `null`/`""` without
failing the request.

**Forced summarization (reverse-RPC):** the brain can kick off a compaction
summarization on demand:

```json
{ "type": "push", "channel": "session.summarize", "body": { "id": "…", "sessionID": "…", "model": { "providerID": "…", "modelID": "…" } } }
```

replies `{id, ok, sessionID, started: true}` — the summarizer runs async in
opencode, so this only starts it (use `session.intel` / event forwarding to
watch for `session.compacted`).

**Compaction handshake:** when opencode's context window is full and
`experimental.session.compacting` fires, plugin-context.js fetches that same
bounded intel (`session: {stats, recent, diff, todo}`) and includes it in
the `context` RPC body before asking the brain for the compaction decision.
The brain replies exactly as before — `{prompt}` replaces the entire
compaction prompt, `{context}` injects items that survive the compaction,
nothing uses opencode's default — but now it can base the decision on what
is actually being summarized (e.g. persist the live todo list into
`context` so it survives, or craft a diff-aware continuation prompt).

---

## plugin-events.js — observer-only event forwarding

Subscribes to the opencode event bus. Pure observer: no blocking, no mutation —
the host never awaits event hooks (H3 spike verdict), so thrown errors are
swallowed by the host anyway; this plugin never throws.

- **Hookable events** (session lifecycle, file edits, todo updates, tool
  execute, permission ask/reply) → `event.pipeline` RPC when the `eventPipeline`
  capability is registered. Informational only — the result never blocks.
- **All other tracked events** → debounced fire-and-forget `event` RPCs
  (50ms window, max batch 20).
- **Context-trigger events** additionally get a context sync from
  plugin-context.js's own event hook (both hooks run in sequence — not
  duplicated here).

Tracked event list lives in `transport.js` (`TRACKED_EVENTS` +
`type.startsWith("session.")`); context triggers in `CONTEXT_TRIGGER_EVENTS`.

---

## plugin-signals.js — structured-error detector

Watches the same event bus locally and emits one `signal` RPC when the provider
layer raises a configured typed error. Detection stays in the plugin (the error
object is already in the JS process); all action logic stays in Python. This is
distinct from `plugin-events.js`: events are fire-and-forget observation, a
signal is a rare action request.

Detection is **structured only** — the typed error's `error.type` plus, when
the entry declares them, `error.status` and/or `error.message` prefix, never a
substring of event text. Assistant text (`session.text.ended`), toasts
(`tui.toast.show`), user prompts and injected context can quote the error
sentence verbatim; a text match would fire a reconnect on the client frontend's
own words.

Watched surfaces (the only two that carry `error`):

| event | matcher |
|-------|---------|
| `session.step.failed` | `error.type` (+ `error.status` / `error.message` prefix when configured) |
| `session.execution.failed` | `error.type` (+ `error.status` / `error.message` prefix when configured) |

Configured signals:

```json
{ "id": "free_messages_exhausted", "errorTypes": ["provider.free-limit"], "status": 429 }
{ "id": "model_unavailable", "errorTypes": ["provider.no-route"], "messagePrefix": "Model unavailable: ", "cooldownMs": 30000 }
```

Matcher rule: an entry that declares `status` requires that exact HTTP status
(`error.type` alone can arrive on another status, and a bare `status: 429` can
come from another cause — only the typed pair proves the free-limit condition).
An entry that declares `messagePrefix` requires `error.message` to be a string
starting with it — this is what separates `Model unavailable: <provider>/<model>`
from the other `provider.no-route` errors ("No model is available for session …",
variant/package/config init errors). An entry with no `status` matches on type
alone, so a missing status is not a rejection for it; an entry that declares a
status is still rejected when the error carries none. The `matched` field names
a status-bearing signal `${errorType}/${errorStatus}` (`provider.free-limit/429`)
and a no-status signal `${errorType}/${signal.id}`
(`provider.no-route/model_unavailable`).

The cooldown is **per signal/session**: 90 seconds by default, 30 seconds for
`model_unavailable` (its `cooldownMs`), so the recurrence right after the brain's
30 s wait + resume prompt is not swallowed by the default. The Python action
registry keeps the authoritative global cooldown, so a plugin reload or a second
connection cannot re-trigger the action. Ninety, not ten minutes: after a
reconnect that left a pre-reconnect TCP flow alive, the only useful retry window
is the ~30 s that flow needs to idle out.

Wire body (`e:signal`, sent with `wait:false` — the event loop never waits for
the brain):

```json
{ "signal": "free_messages_exhausted", "sessionID": "…", "messageID": "…",
  "tabs": [{ "key": "…", "sessionID": "…", "active": true }],
  "matched": "provider.free-limit/429", "excerpt": "…≤500 chars…", "at": 1730000000000,
  "directory": "…", "pid": 48213 }
```

A model-unavailable signal carries the same shape with its own id and matched
string:

```json
{ "signal": "model_unavailable", "sessionID": "…", "messageID": "…",
  "tabs": [], "matched": "provider.no-route/model_unavailable",
  "excerpt": "…≤500 chars…", "at": 1730000000000, "directory": "…", "pid": 48213 }
```

`pid` is the opencode process (`process.pid`). The brain measures that process's
live public flows with `psutil` before and after a WAN reconnect, so it can prove
the new address is actually in use; the socket list cannot come from the plugin,
because Bun keeps its fetch pool internal.

`tabs` mirrors the client's open-tab strip (`ctx.tabs.list()`: `key`, the tab's
session id or `null` for a draft, and the active flag). It exists on the window
(GUI) and TUI plugin contexts only — the server plugin context this package
loads into has no tab strip — so the signal's field is usually `[]`; consumers
must treat it as best-effort metadata. The TUI part below republishes the same
strip over the dedicated `tabs` op.

Python replies `{accepted: boolean, signal, action?, dispatched?, deduped?, reason?}`.
An older brain without the op replies `ok:false` (unknown op); the plugin logs it
at debug and continues forwarding events.

---

## plugins/tui.js — TUI tab-strip producer (`./tui`)

The TUI is the only opencode plugin context with a tab strip; the server context
that loads `plugins/index.js` cannot see open tabs. This part therefore lives in
`package.json` `exports["./tui"]` and runs in the TUI process, sending a snapshot
over the same bridge:

- once at setup;
- on `session.execution.failed` and `session.step.failed`;
- every 15 s (`TABS_INTERVAL_MS`).

Wire body (`e:tabs`, `wait:false`):

```json
{ "tabs": [{ "key": null, "sessionID": "ses_…", "active": true }],
  "at": 1730000000000 }
```

The 2.2.5 TUI exposes tabs as `{sessionID, title, active, busy, attention,
unread}`; the GUI window context exposes `{key, session: {id} | undefined,
active}`. Both normalize to `{key, sessionID, active}`: a draft tab keeps
`sessionID: null` and a TUI tab (no window key) keeps `key: null`. When
`ui.tabs.enabled()` is false the body is `{tabs: []}`; a missing `ui.tabs`, a
throwing `list()`/`enabled()`, or a non-array result suppresses the send
entirely. Transport failures are swallowed — the TUI part is metadata only and
never blocks or breaks a session.

Each publish also records the tab it saw `active` into `tui-control.js`'s focus
memory. That memory lives in the plugin process, not the server, so it is the
only record that outlives a server restart: `tabs.fork` restores the cursor to
it when the strip comes back with no active tab.

`plugins/tui.js` only calls `Plugin.define(...)`; the definition and payload
builder live in `plugins/tui-tabs.js` so `node --test` can exercise them without
the runtime-only `@opencode/plugin/tui` package. A real TUI run (opencode 2.2.5,
`plugins: ["<repo-dir>"]`) resolved `./tui`, ran setup, and emitted both the
empty setup snapshot and a populated 15 s snapshot with a live `sessionID`.

---

## plugins/tui-control.js — TUI control channels (`tabs.fork`, `tabs.close`)

Runs in the TUI process. The Python brain pushes these channels to the `tui`
part and the transport resolves each reply by id; besides the credential and
per-session channels (`credential.remove`, `credential.install`,
`credential.list`, `credential.rotate`, `session.fork`, `session.prompt`), this
file owns the two tab channels.

`credential.install` (body `{label, integrationID, value?}`, reply
`{credential: {id, label}, reused?, replaced?, stale?}`) creates or reuses the
entry for the label and activates it. The label must be a managed one
(`foreign_label` otherwise) and the integration must be `opencode`
(`foreign_integration`), the same scope `credential.remove` enforces. Installs
are serialised in this process, so a retry that overlaps the call it retries
cannot interleave its listing with another sweep, and each adapter call is
raced against one whole-install budget (4 s, inside the brain's 5 s reply
wait) — a hung adapter call fails its install instead of blocking every later
one. The key is taken from
`body.value` when the css-mcp brain supplies one — the server reads
`OPENCODE_API_KEY` plus `_1`..`_5` from its own config, so the token travels
over the local socket and is stored under the env-var-name label — and
otherwise from `process.env[label]` in the TUI process. Reuse (`reused: true`)
requires the stored key to equal the key about to be installed, so a retry
after a lost reply still reuses; every same-label entry whose stored key
differs from the installed one is removed on both branches — after activation,
so the store is never left with nothing active — and the reply counts them in
`replaced` (omitted when zero), naming in `stale` any id whose removal was
refused (a later attempt retries it), because keeping or activating a stale
entry would silently leave an exhausted token in use. Either value is a secret: never echoed in a reply,
never written to a log line, and scrubbed from adapter errors; the transport
logs only a parse error's name and line length, never the payload or the
engine's message, because both quote part of the failing input.

There is NO automatic rotation on connect: `startBridge({part: "tui"})` passes
no reconnect hook, because switching the active credential on every (re)connect
reloads the provider/model registry and kills in-flight turns
(`ModelUnavailableError`). Rotation is on demand only, through the two explicit
credential channels below.

`credential.list` (body `{}`, reply `{credentials: [{id, label, integrationID,
active}]}`) lists the store. Each entry is rebuilt from `id`/`label`/
`integrationID` and the `active` flag only — a stored value or key is never
copied into the reply — and the listing is bounded by the store budget. A
rejected listing answers a fixed `call_failed` message carrying no adapter text
at all (the TUI environment may hold none of the managed keys, so there is no
scrub set to trust).

`credential.rotate` (body `{}`, reply `{label}`, or a failure code) invokes
`rotateToNextCredential` on demand. It lists the store, keeps only managed
labels of the `opencode` integration, orders them base first then numbered
variants (ascending, `TOKEN` before `KEY`), and activates the slot AFTER the
active one, wrapping from the last back to the first. Two failure codes tell
whether anything was activated: `no_rotation` when no slot was activated
(fewer than two stored slots, an unreadable listing, or the first activation
refused), and `rotation_exhausted` when the loop activated slots and every one
probed `needs_auth` — an all-signed-out store never claims "nothing touched".
The order comes from the store, not from `process.env`, because the brain
installs the values and the TUI process may hold none of them. The rotation
reads no credential value — ids and labels only, and a label is the only thing
logged — and it never throws: a listing or activation failure is logged and
answered as one of those codes, so a store it cannot read never breaks the
handler. Rotation shares the store queue with `credential.install` but not with
`credential.remove` (which is not enqueued), so it can interleave with a
removal.

`tabs.fork` (body `{}`, reply `{moves, failed, skipped, lineage, degraded,
unclosed}`):

- swaps every non-subagent tab onto its fork — `session.fork` → `tabs.open` →
  `tabs.move(forkID, oldIndex)` → focus the fork → stop the old session family
  → verified close of the old tab; the old index is re-read per tab, because a
  degraded move shifts the strip; the move waits (bounded) for the opened tab to
  appear in `tabs.list()` first, because the runtime commits an opened tab
  asynchronously and the adapter refuses a move for an id it does not list yet
  (an immediate move refused every just-opened fork: 5 refusals, 0 successes);
- leaves a lineage source alone (an open tab another open tab names as its
  `fork.sessionID`) and reports it under `lineage`; only the leaf is forked;
- focuses the fork before stopping its old family, so the cursor is already on
  the surviving tab when the source session is aborted; a refused or throwing
  focus is `degraded` and never stops the swap;
- stops the old session family — the source plus every descendant whose parent
  chain reaches it — with one hoisted `client.session.list()` snapshot and a
  sequential, best-effort `client.session.abort` per id. Ids this cycle created,
  every lineage source and every skipped subagent tab are never aborted, nor any
  chain through one (aborting a kept tab's children would gut the tab that
  stays); a refused `session.abort` is reported as `degraded {sessionID, step:
  "abort"}` and still closes the tab, a missing/throwing/unrecognized listing
  degrades every target to its source alone and is reported as `degraded {step:
  "sessions"}`, and an absent `session.abort` stops nothing (the one way this
  leg could silently no-op, so it is logged);
- focuses once more, last, and on the tab the user was on **before the
  incident** — its fork when it was swapped, the tab itself when it was
  skipped, left as a lineage source or never opened — falling back to the focus
  the `tabs` publisher remembered, which is what survives a server restart
  handing the strip back with no active tab;
- restores the strip's pre-cycle order after the loop: `tabs.open` appends, so
  a fork only reaches its old slot through `tabs.move`, and every move fallback
  leaves it at the end. One pass moves only out-of-slot tabs (a clean cycle
  issues no extra move), substituting each old id for its fork;
- treats a missing/refused/throwing `move` and a refused `focus` as `degraded`
  (the swap still completes on open + close) and never opens a second tab; an
  order or focus fallback is `degraded` with `step: "order"` / `step: "focus"`,
  and the two stop-leg degradations above carry `step: "abort"` /
  `step: "sessions"`;
- proves each close with a bounded poll: the strip is re-read every 100 ms for
  up to 3 s and the close is re-issued once at about 1 s, because a measured
  cycle landed the close just past the old 150 ms retry window and a landed
  close was reported as `step: "close"` (the brain then abandoned a live fork).
  The per-tab pole is cut short by ONE cycle budget,
  `FORK_REPLY_BUDGET_MS = 56 000` from the cycle's first strip read (the 60 s
  reply timeout less a 4 s margin), shared with the open-settle wait; past the
  deadline each wait does a single read and each close a single attempt, so a
  strip whose closes never land answers `partial`/`failed` instead of
  outgrowing the reply (the handler option `replyBudgetMs` shortens it in
  tests);
- reports `failed` for a swap that did not complete: a fork-call failure is
  `{fromSessionID, error}`, an open refusal is `step: "open"` and is not
  `unclosed`, and an unverified close repeats the pair under `unclosed`.

`tabs.close` (body `{sessionID}`, reply `{sessionID, mechanism}` or a refusal)
is retained API: the brain's failed-fork undo re-parents and closes nothing, so
no caller sends it today. It is idempotent (an id already off the strip answers
`ok`), re-reads after closing, and retries once; a refusal on an id the strip
no longer lists is the goal state, not a failure. `tabs.close` is the only
close route — the TUI plugin's client carries no `tui` namespace, so there is
no command fallback (row 2739) — and `tabs_disabled` / `close_unverified` name
the real refusals.

---

## plugins/index.js — aggregator (npm/GitHub default)

`package.json` `main`. The default export is a single opencode v2 plugin
definition (`{ id: "css-mcp-opencode-plugin", setup(ctx) }`) that registers all
seven concerns through `opencode-v2.js` (v1-hook → v2-domain-hook adapter) while
sharing one transport. The named `server` re-exports are kept for opencode 1.x
and direct imports. Behavior is identical to the per-file entries.

---

## plugins/transport.js — shared singleton API

| export | purpose |
|--------|---------|
| `startBridge(input)` | init from a plugin instance (idempotent; sets client, dir, worktree, project; kicks bootstrap) |
| `rpc(op, body, timeoutMs, {wait, prefix})` | request/reply RPC through the pool (`prefix` = wire letter `h/t/p/c/e`) |
| `pushEvent(event, prefix)` | debounced fire-and-forget event (batch keyed per prefix) |
| `PLUGIN_PREFIX` | `{hooks:"h", task:"t", permission:"p", context:"c", events:"e", secrets:"s"}` |
| `REPLY_PREFIX` | reverse-RPC reply letters: `session.context.read`/`session.intel`/`session.summarize` → `c`, `task.launch` → `t`, `permission.answer` → `p` |
| `okReply(msg)` | normalize a reply (`{ok:true}` only) |
| `gateBlocking(capKey)` | gate a blocking op → `rpc`/`skip`/`inert`/`failed` |
| `gateNonBlocking(capKey)` | gate a non-blocking op → boolean |
| `warnInert()` | one-time "no brain ever connected" warning |
| `FAIL_OPEN` | `OPENCODE_FAIL_OPEN === "1"` |
| `directory()` / `worktree()` / `project()` | bridge input context |
| `timeouts` | per-op timeout presets |
| `debugEnabled()` | `OPENCODE_BRIDGE_DEBUG === "1"` |
| `isTrackedEvent()` / `isHookableEvent()` / `isContextTriggerEvent()` | event classification |
| `closeBridge()` | shutdown (tests / unload): closes pool + cancels debounces |

Push channels consumed by transport.js: `capabilities.update` (live cap
re-apply + config), `session.inject` (live content injection via
`client.session.promptAsync`, FIFO/dedupe/fail-safe), `session.context.read`
(reverse-RPC above), `task.launch` (reverse-RPC above), `session.intel` and
`session.summarize` (reverse-RPCs above), `session.abort` (`{id, sessionIDs}`
→ one `client.session.abort` per distinct id; no reply), `permission.answer`
(reverse-RPC above). `permissions.update` is informational — permission rules
live in the Python brain, there is nothing to cache JS-side.

---

## Response reference — every reply payload and type

All socket replies share one envelope (see the prefix note above: reverse-RPC
replies additionally carry `c:`/`t:`/`p:`):

- OK: `{id: string, ok: true, ...payload}`
- Error: `{id: string, ok: false, error: {code: string, message: string, sessionID?: string}}`

### Hook RPC replies (Py→JS, server → plugin)

| op | `ok:true` payload | types | error handling |
|----|-------------------|-------|----------------|
| `bootstrap` | `{capabilities: {pre, post, shellEnv, context, eventPipeline: boolean}}` | booleans | handshake failure → inert (never-connected) or fail-closed (lost brain) |
| `config` | `{config?: object}` | arbitrary config deltas | fail-open at load; deltas applied to the mutable runtime config |
| `pre` | `{}` proceed · `{allow: false, reason: string}` block · `{args: object}` mutate | `reason` string, `args` merged over originals | error reply → hook throws (tool blocked); lost brain → throws |
| `permission` | `{status: "allow" \| "ask" \| "deny"}` (v0.4) · `{allow: boolean}` (back-compat) | string enum / boolean | error reply → `deny` (fail-closed); lost brain → `deny` |
| `post` | `{title?: string, output?: string, metadata?: object}` | merged into output fields | non-blocking, errors swallowed |
| `shell-env` | `{env: {[key: string]: string}}` | merged into `output.env` | non-blocking, errors swallowed |
| `context` | `{}` default · `{prompt: string}` replace · `{context: string \| object[]}` inject | compaction decision | non-blocking, default used on error |
| `event.pipeline` | `{}` informational | — | host never awaits; errors swallowed |
| `event` | **no reply** (fire-and-forget) | — | server must not reply to NO_REPLY ops |
| `signal` | `{accepted: boolean, signal: string, action?: string, dispatched?: boolean, deduped?: boolean, reason?: string}` | action registry result | non-blocking (sent `wait:false`); unknown signal name → `accepted:false` |

### Reverse-RPC replies (JS→Py, prefixed `c:`/`t:`/`p:`)

| channel | `ok:true` payload | types | error codes |
|---------|-------------------|-------|-------------|
| `session.context.read` | `{session: Session, messages: Message[]}` | SDK `Session`, `Message[]` | `no_client`, `client_error` |
| `task.launch` | `{sessionID: string, info: AssistantMessage, parts: Part[], text: string}` | `text` = last text part | `no_client`, `invalid_request`, `client_error`, `timeout` |
| `session.intel` | `{sessionID: string, stats?, recent?, diff?, todo?}` | per-`what` filter | `no_client` |
| `session.summarize` | `{sessionID: string, started: true}` | boolean `started` | `no_client`, `client_error` |
| `permission.answer` | `{permissionID: string, response: "once" \| "always" \| "reject"}` | echo of the push body | `invalid_request`, `no_client`, `client_error` |

### `session.intel` payload types

| field | type | meaning |
|-------|------|---------|
| `stats` | `{total: number, byRole: {[role: string]: number}, lastUpdated: string}` | message count / role split / last activity |
| `recent` | `string` | last 20 text parts, trimmed, joined, capped at 12k chars |
| `diff` | `FileDiff[]` — `{file: string, before: string, after: string, additions: number, deletions: number}` | working-tree diff |
| `todo` | `Todo[]` — `{id: string, content: string, status: string, priority: string}` | opencode todo list |

### Error codes (reverse-RPC)

| code | when |
|------|------|
| `no_client` | bridge not initialized or no active SDK client — nothing to act on |
| `invalid_request` | malformed push body (e.g. `task.launch` without a non-empty `prompt`, `permission.answer` missing `permissionID` or with an unknown `response`) |
| `client_error` | an SDK call failed; `sessionID` included when the session was created/known |
| `timeout` | `task.launch` exceeded `timeoutMs`; `sessionID` included, session aborted best-effort, first reply wins |

## Testing

```bash
npm run check            # node --check every JS file
npm test                 # node --test — plugin unit (inert) + E2E suites
uv run --group test pytest   # scripts/client.py smoke tests
```

- `tests/plugins.inert.test.mjs` — every plugin with **no brain** (must be a
  no-op; secrets must still block, including path/var `.env` shapes).
- `tests/plugins.e2e.test.mjs` — every plugin against `scripts/client.py
  --serve` (bootstrap → RPC path → allow/unchanged semantics).
- `tests/plugins.context-read.test.mjs` — the `session.context.read`
  reverse-RPC (success, client error, malformed, no-client) against a minimal
  `node:net` brain.
- `tests/plugins.failclosed.test.mjs` / `tests/plugins.failopen.test.mjs` —
  a brain connects then dies: `pre` throws / `permission` denies fast
  (fail-closed, circuit breaker) and `OPENCODE_FAIL_OPEN=1` opts out.
- `tests/plugins.inject.test.mjs` — `session.inject` FIFO + dedupe +
  fail-safe + A2A knob forwarding.
- `tests/plugins.capabilities.test.mjs` — `capabilities.update` live
  enable/revoke of a hook capability.
- `tests/plugins.task.test.mjs` — `task.launch` reverse-RPC: create + prompt
  call shapes, result extraction, error / invalid / timeout / no-client
  paths, malformed body ignored; task-gate `pre` body enrichment
  (`available_agents` / `tool_ids`, fail-safe introspection).
- `tests/plugins.permission-answer.test.mjs` — `permission.answer`
  reverse-RPC (once/always/reject, invalid response, missing permissionID,
  client error, no-client) and the `permission.asked` event shipping the
  permission `id`.
- `tests/plugins.events.test.mjs` — event-forwarding completeness: every
  SDK `Event` union type tracked, pipeline-capability fallback to
  fire-and-forget, untracked ignored, zero pending RPCs left behind.
- `tests/plugins.session.test.mjs` — `session.intel` reads (stats/recent/
  diff/todo, `what` filter, per-item fail-safe), `session.summarize`
  kick-off + model override, and the compaction-handshake `context` RPC body.
- `tests/plugins.prefix.test.mjs` — raw-line wire assertions: every plugin
  emits its owning letter prefix (`h`/`t`/`p`/`c`/`e`), `bootstrap`/`config`
  stay unprefixed, and reverse-RPC replies carry `c:`/`t:`/`p:`.
- `tests/plugins.signals.test.mjs` — pattern detection on assistant text,
  provider errors, TUI toasts, and completed text parts (`properties` and
  durable `data`); synthetic/streaming parts ignored; 1-minute per-session
  cooldown; `e:signal` body shape and reply handling.
- `tests/plugins.tui.test.mjs` — TUI tab payload from both runtime shapes
  (2.2.5 `sessionID` and GUI `key`/`session.id`), drafts, disabled/missing/
  throwing strips, `e:tabs` body/options, event triggers and cleanup; the
  `tabs.fork` swap (fork → open → move → focus fork → stop old family → verified
  close), the order restore
  around a skipped tab, the pre-incident focus restore (a skipped tab, a
  remembered focus), move refused/missing degraded, lineage leaves, the
  fresh-index re-read, open
  refusal failed-only, close retry + a refused close on a gone id counted as
  the swap landing, the abort of the source and each descendant (never a fork
  id, a lineage source or a skipped subagent inside the chain), focus-before-abort-before-close ordering, a close landing 700 ms after
  the call, a refused abort still closing the tab, a client without
  `session.list`/`session.abort` still swapping, the async-committed open wait,
  the one shared 56 s reply budget across a 20-tab strip (close leg and
  open-settle leg together), a refused abort and an unreadable `session.list`
  reported on `degraded`, and the `tabs.close`
  idempotent/retained path.
- `tests/test_client.py` — `strip_plugin_prefix` unit tests (serve/stream
  decode paths in `scripts/client.py`).
