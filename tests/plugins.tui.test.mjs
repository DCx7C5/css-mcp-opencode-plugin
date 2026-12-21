/**
 * TUI part tests — the tab-strip producer, the definition that boots it, and
 * the tab-fork channel that moves the strip.
 *
 * The TUI plugin context is the only one with a tab strip and the only one
 * whose environment carries the credential keys. `plugins/tui-tabs.js` and
 * `plugins/tui-control.js` are imported directly: `plugins/tui.js` imports
 * `@opencode/plugin/tui`, which only resolves inside the opencode runtime.
 *
 * Assertions:
 *  - both runtime tab shapes normalize to `{key, sessionID, active}`, drafts
 *    keep `sessionID: null`;
 *  - a disabled strip sends `tabs: []`, a missing/throwing strip sends nothing;
 *  - the push is `e:tabs` with `wait:false` and `timeouts.pipeline`;
 *  - setup pushes immediately, on both failure events and on the interval,
 *    and cleanup unsubscribes both events and stops the interval;
 *  - a rejecting transport or a throwing strip never escapes setup or a
 *    handler;
 *  - `createTuiDefinition` boots `startBridge({part:"tui"})` with NO client and
 *    NO reconnect hook (a connect never rotates the credential) and before the
 *    first publish, then registers the control channels with the
 *    context's own client/strip/state bus/logger, then publishes; neither
 *    setup nor a reconnect touches the credential store; a throwing boot
 *    step still leaves a working publisher;
 *  - `tabs.fork` swaps every open tab onto a fork — fork → open → move into the
 *    old tab's re-read index → focus the fork → stop the old session family
 *    (source + descendants, never a cycle-created id, a lineage source or a
 *    skipped subagent tab) → verified close, per
 *    tab — keeps the strip's tab count (N in → N out), drops the old sessions
 *    and ends focused on the pre-cycle active tab's fork — ignores draft tabs,
 *    skips a subagent child without forking or closing it, leaves the old tab
 *    open on a failed fork and continues, treats a step that throws or answers
 *    `false` as that step's failure, degrades a refused or unavailable move
 *    without stopping the swap, verifies each close by polling the strip
 *    (100 ms re-reads for up to 3 s, one re-issue at ~1 s), reports a tab it
 *    could not prove closed under
 *    `failed`/`unclosed`, leaves a lineage source alone, restores the strip's
 *    pre-cycle order after the loop and focuses the tab the user was on before
 *    the incident — its fork when it was swapped, the tab itself when its fork
 *    was skipped or failed, and a remembered focus when the strip comes back
 *    with no active tab (a refused focus is degraded) — bounds the whole close
 *    leg by one shared deadline so many never-landing closes cannot outgrow the
 *    reply budget (every unclosed target still reported), reports a refused
 *    abort and an unreadable session list on `degraded`, answers
 *    `tabs_disabled` for a strip that is off or unreadable, and always replies
 *    with all six arrays — `{moves, failed, skipped, lineage, degraded,
 *    unclosed}`.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import {
    createTabsDefinition,
    createTabsPusher,
    createTuiDefinition,
    tabPayload,
    TABS_INTERVAL_MS,
} from "../plugins/tui-tabs.js"
import { createTuiControlHandlers, noteFocusedTab, resetFocusedTab } from "../plugins/tui-control.js"
import { PLUGIN_PREFIX, timeouts } from "../plugins/transport.js"

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A TUI context with a static tab strip and captured event listeners. */
function fakeContext({ tabs, enabled = true, data } = {}) {
    const listeners = new Map()
    const unsubscribed = []
    const context = {
        ui: { tabs: { enabled: () => enabled, list: () => tabs } },
        data: data ?? {
            on(type, handler) {
                listeners.set(type, handler)
                return () => {
                    unsubscribed.push(type)
                    listeners.delete(type)
                }
            },
        },
    }
    return { context, listeners, unsubscribed }
}

/** The shape measured from the 2.2.5 TUI (`context.ui.tabs.list()`). */
const measuredTabs = [
    { sessionID: "ses_one", title: "One", active: true, busy: false, attention: false, unread: "activity" },
    { sessionID: "ses_two", title: "Two", active: false, busy: true, attention: true, unread: "error" },
]

test("tabPayload normalizes the measured 2.2.5 TUI shape", () => {
    const { context } = fakeContext({ tabs: measuredTabs })
    const payload = tabPayload(context)
    assert.ok(payload)
    assert.equal(typeof payload.at, "number")
    assert.ok(payload.at <= Date.now())
    assert.deepEqual(payload.tabs, [
        { key: null, sessionID: "ses_one", active: true },
        { key: null, sessionID: "ses_two", active: false },
    ])
})

test("tabPayload supports the GUI tab shape and keeps drafts", () => {
    const { context } = fakeContext({
        tabs: [
            { key: "tab-a", session: { id: "ses_a" }, active: true },
            { key: "tab-draft", session: undefined, active: false },
        ],
    })
    assert.deepEqual(tabPayload(context).tabs, [
        { key: "tab-a", sessionID: "ses_a", active: true },
        { key: "tab-draft", sessionID: null, active: false },
    ])
})

test("tabPayload sends an empty list when tabs are disabled", () => {
    const { context } = fakeContext({ tabs: measuredTabs, enabled: false })
    const payload = tabPayload(context)
    assert.deepEqual(payload.tabs, [])
    assert.equal(typeof payload.at, "number")
})

test("tabPayload is null when the context has no usable strip", () => {
    assert.equal(tabPayload({}), null)
    assert.equal(tabPayload(null), null)
    assert.equal(tabPayload({ ui: { tabs: { enabled: () => true, list: () => { throw new Error("boom") } } } }), null)
    assert.equal(tabPayload({ ui: { tabs: { enabled: () => { throw new Error("boom") }, list: () => [] } } }), null)
    assert.equal(tabPayload({ ui: { tabs: { enabled: () => true, list: () => "nope" } } }), null)
})

test("createTabsPusher sends e:tabs without waiting", async () => {
    const { context } = fakeContext({ tabs: measuredTabs })
    const calls = []
    const push = createTabsPusher(context, async (...args) => { calls.push(args) })
    await push()
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], "tabs")
    assert.deepEqual(calls[0][1].tabs, [
        { key: null, sessionID: "ses_one", active: true },
        { key: null, sessionID: "ses_two", active: false },
    ])
    assert.equal(calls[0][2], timeouts.pipeline)
    assert.deepEqual(calls[0][3], { wait: false, prefix: PLUGIN_PREFIX.events })
    assert.equal(PLUGIN_PREFIX.events, "e")
})

test("createTabsPusher remembers the focused tab for the post-incident restore", async () => {
    resetFocusedTab()
    const { context } = fakeContext({ tabs: measuredTabs })
    const push = createTabsPusher(context, async () => {})
    await push()

    // A strip handed back with no `active` flag is what a restarted server
    // returns; only the publisher's memory still names the tab the user was on,
    // so the fork of that tab gets the cursor back (row 3432).
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: false }] }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf25" })
    assert.deepEqual(reply.payload.degraded, [])
    assert.deepEqual(
        calls.filter((call) => call.method === "focus"),
        [
            { method: "focus", sessionID: "ses_one_fork" },
            { method: "focus", sessionID: "ses_one_fork" },
        ],
        "the publisher's tick is what seeds the restore",
    )
    resetFocusedTab()
})

test("createTabsPusher never throws when the transport rejects", async () => {
    const { context } = fakeContext({ tabs: measuredTabs })
    const push = createTabsPusher(context, async () => { throw new Error("no brain") })
    await push()
})

test("createTabsPusher never throws when the strip itself misbehaves", async () => {
    const hostile = new Proxy([], {
        get(target, property, receiver) {
            if (property === "map") throw new Error("hostile strip")
            return Reflect.get(target, property, receiver)
        },
    })
    const { context } = fakeContext({ tabs: hostile })
    const push = createTabsPusher(context, async () => {})
    await push()
})

test("setup pushes on creation, both failure events and the interval, then cleanup stops it", async () => {
    const { context, listeners, unsubscribed } = fakeContext({ tabs: measuredTabs })
    const calls = []
    const definition = createTabsDefinition({
        send: async (...args) => { calls.push(args) },
        intervalMs: 10,
    })
    assert.equal(definition.id, "css-mcp-opencode-plugin/tui")
    const cleanup = definition.setup(context)
    assert.equal(typeof cleanup, "function")

    assert.equal(calls.length, 1)

    listeners.get("session.execution.failed")()
    assert.equal(calls.length, 2)
    listeners.get("session.step.failed")()
    assert.equal(calls.length, 3)

    await delay(40)
    assert.ok(calls.length > 3, "the interval republishes")

    cleanup()
    const afterCleanup = calls.length
    assert.deepEqual(unsubscribed.sort(), ["session.execution.failed", "session.step.failed"])

    await delay(40)
    assert.equal(calls.length, afterCleanup)
})

test("setup tolerates missing and throwing event buses", async () => {
    const { context: missing } = fakeContext({ tabs: measuredTabs })
    delete missing.data
    const missingCalls = []
    const missingCleanup = createTabsDefinition({
        send: async (...args) => { missingCalls.push(args) },
        intervalMs: 1000,
    }).setup(missing)
    assert.equal(missingCalls.length, 1)
    missingCleanup()

    const { context: throwing } = fakeContext({
        tabs: measuredTabs,
        data: { on() { throw new Error("no bus") } },
    })
    const throwingCalls = []
    const throwingCleanup = createTabsDefinition({
        send: async (...args) => { throwingCalls.push(args) },
        intervalMs: 1000,
    }).setup(throwing)
    assert.equal(throwingCalls.length, 1)
    throwingCleanup()
})

// ── composition: boot the bridge, wire the controls, then publish ──────

test("createTuiDefinition boots startBridge({part:'tui'}) with no client before the first publish", () => {
    const { context } = fakeContext({ tabs: measuredTabs })
    const order = []
    const boots = []
    const registrations = []
    const sends = []
    const definition = createTuiDefinition({
        intervalMs: 1000,
        boot: (input) => {
            boots.push(input)
            order.push("startBridge")
        },
        register: (input) => {
            registrations.push(input)
            order.push("registerTuiControl")
        },
        send: async (...args) => {
            sends.push(args)
            order.push("publish")
        },
    })
    assert.equal(definition.id, "css-mcp-opencode-plugin/tui")

    const cleanup = definition.setup(context)
    assert.equal(typeof cleanup, "function")

    assert.equal(boots.length, 1, "startBridge is booted exactly once")
    assert.equal(boots[0].part, "tui")
    assert.equal(Object.hasOwn(boots[0], "onReconnect"), false, "no reconnect hook rides the boot input")
    assert.equal(Object.hasOwn(boots[0], "client"), false, "the TUI part must install no client")
    assert.equal(registrations.length, 1, "the control channels are registered once")
    assert.deepEqual(order, ["startBridge", "registerTuiControl", "publish"])
    assert.equal(sends.length, 1)

    cleanup()
})

test("createTuiDefinition does not rotate the credential on connect", async () => {
    const { context } = fakeContext({ tabs: measuredTabs })
    const calls = []
    context.client = credentialRecordingClient(calls)
    const boots = []
    const sends = []
    const cleanup = createTuiDefinition({
        intervalMs: 1000,
        boot: (input) => boots.push(input),
        register: () => {},
        send: async (...args) => sends.push(args),
    }).setup(context)

    assert.equal(boots.length, 1)
    assert.deepEqual(boots[0], { part: "tui" }, "the TUI part passes no reconnect hook and no client")
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, [], "setup must not list or activate any credential")
    assert.equal(sends.length, 1, "the tab publisher still published")
    cleanup()
})

test("a reconnect fired through the boot seam never touches the credential store", async () => {
    const { context } = fakeContext({ tabs: measuredTabs })
    const calls = []
    context.client = credentialRecordingClient(calls)
    const boots = []
    const sends = []
    const cleanup = createTuiDefinition({
        intervalMs: 1000,
        boot: (input) => boots.push(input),
        register: () => {},
        send: async (...args) => sends.push(args),
    }).setup(context)

    // What transport.js's pool.onConnect does with the boot input: the TUI
    // part passed no hook, so a reconnect invokes none and leaves the store
    // alone.
    assert.equal(boots.length, 1, "startBridge is booted exactly once")
    for (let tick = 0; tick < 2; tick += 1) {
        boots[0]?.onReconnect?.()
    }
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, [], "a reconnect must not list or activate any credential")
    assert.equal(sends.length, 1, "the tab publisher still published")
    cleanup()
})

/**
 * A client whose credential store records every call; no rotation test may see
 * a list, activate, create or remove.
 */
function credentialRecordingClient(calls) {
    return {
        credential: {
            list: async () => {
                calls.push({ method: "list" })
                return { data: [] }
            },
            activate: async (input) => {
                calls.push({ method: "activate", input })
                return { ok: true }
            },
            create: async (input) => {
                calls.push({ method: "create", input })
                return { data: { id: "cred_new" } }
            },
            remove: async (input) => {
                calls.push({ method: "remove", input })
                return { ok: true }
            },
        },
    }
}

test("createTuiDefinition hands the context's own client, strip, state bus and logger to the controls", () => {    const tabs = { enabled: () => true, list: () => measuredTabs }
    const client = { session: {} }
    const data = { session: { get: () => undefined } }
    const log = { debug: () => {} }
    const seen = []
    const cleanup = createTuiDefinition({
        intervalMs: 1000,
        boot: () => {},
        register: (input) => seen.push(input),
        send: async () => {},
    }).setup({ client, ui: { tabs }, data, log })

    assert.equal(seen.length, 1)
    assert.equal(seen[0].client, client)
    assert.equal(seen[0].tabs, tabs)
    assert.equal(seen[0].data, data)
    assert.equal(seen[0].log, log)
    cleanup()
})

test("createTuiDefinition passes a null strip when the context has no tab strip", () => {
    const seen = []
    const cleanup = createTuiDefinition({
        intervalMs: 1000,
        boot: () => {},
        register: (input) => seen.push(input),
        send: async () => {},
    }).setup({ client: {}, data: {}, log: {} })

    assert.equal(seen[0].tabs, null)
    cleanup()
})

test("createTuiDefinition keeps a working tab publisher when a boot step throws", () => {
    const { context } = fakeContext({ tabs: measuredTabs })
    const calls = []

    const bootFailure = createTuiDefinition({
        intervalMs: 1000,
        boot: () => {
            throw new Error("no transport")
        },
        register: () => {},
        send: async (...args) => {
            calls.push(args)
        },
    })
    const bootCleanup = bootFailure.setup(context)
    assert.equal(calls.length, 1, "the first publish still happens")
    bootCleanup()

    const registerFailure = createTuiDefinition({
        intervalMs: 1000,
        boot: () => {},
        register: () => {
            throw new Error('onPush: channel "credential.remove" already has a handler')
        },
        send: async (...args) => {
            calls.push(args)
        },
    })
    const registerCleanup = registerFailure.setup(context)
    assert.equal(calls.length, 2, "a duplicate registration still yields a publish")
    registerCleanup()
})

// ── tabs.fork: the whole-strip command ────────────────────────────────

/**
 * The session id of either runtime tab shape, mirroring the plugin's reader.
 * @param {object | null | undefined} tab
 */
function tabSessionIDOf(tab) {
    if (typeof tab?.sessionID === "string" && tab.sessionID) return tab.sessionID
    const nested = typeof tab?.session === "object" && tab?.session !== null ? tab.session.id : undefined
    return typeof nested === "string" ? nested : ""
}

/**
 * A tab strip that records every mutation into the shared `calls` array, so
 * the per-tab sequence across the client and the strip is directly assertable.
 *
 * The strip models its own state the way the runtime one does: `open` appends
 * an entry, `move` re-splices one into another slot, `close` removes it, and
 * `list()` answers a copy of the ordered array (the same tab objects, so the
 * `active` flag survives a read). Order matters: the fork re-reads the strip
 * per target to find the old tab's index, so a fake that collapsed the strip
 * would hide a stale-index bug. That is also what makes a "close resolved"
 * fake distinguishable from a real removal — the fork re-reads the strip, so a
 * fake that never removes would report every tab unclosed.
 *
 * `enabled`/`tabs` may be the literal "throw" to exercise an unreadable strip.
 * `failOn` makes one method throw; `refuseOn` makes the named method(s) answer
 * `false` and change nothing (a string, an array, or a `(method, sessionID) =>
 * boolean` predicate — the predicate is what refuses the fallback's focus of
 * one specific tab); `refuseClose` makes `close` answer `false` and keep the
 * tab (the silent refusal the fallback exists for); `vanishOnClose` makes
 * `close` answer `false` while dropping the entry (the fork's `open` re-rooted
 * the strip, so the close matches nothing — the goal state); `ignoreClose`
 * makes it answer success without removing the entry (`true` for good, a
 * number for the first N closes — the retry then lands); `unreadableAfter`
 * makes `list()` throw from read N+1 on, so a post-close verification cannot
 * be proven.
 *
 * `move(sessionID, index)` mirrors the runtime adapter: an id the strip does
 * not list answers `false`; otherwise the tab is removed and spliced back at
 * the clamped index, answering `true`. It never focuses.
 *
 * `closeDelay` models a strip that queues the removal: `close` resolves at once
 * and the entry leaves the strip that many milliseconds later, which is the
 * measured shape the fork's bounded close poll exists for.
 *
 * `openDelay` models the runtime's persisted tab store: `open` resolves at once
 * and the entry lands in `list()` that many milliseconds later, so a move issued
 * in between is refused for an id the strip does not list yet — the measured
 * shape the fork's bounded open-settle wait exists for.
 *
 * `openLands: false` models a strip whose opened tab never appears at all:
 * `open` resolves but the entry never reaches `list()`, so every open-settle
 * wait runs to its budget — the aggregate a shared reply deadline must bound.
 */
function fakeStrip(
    calls,
    {
        tabs = measuredTabs,
        enabled = true,
        failOn,
        refuseOn = [],
        refuseClose = false,
        ignoreClose = false,
        vanishOnClose = false,
        unreadableAfter,
        closeDelay = 0,
        openDelay = 0,
        openLands = true,
    } = {},
) {
    const listed = Array.isArray(tabs) ? [...tabs] : null
    let reads = 0
    let swallowed = 0
    let refused = 0
    const refuses = (method, sessionID) => {
        if (typeof refuseOn === "function") return refuseOn(method, sessionID) === true
        const methods = Array.isArray(refuseOn) ? refuseOn : [refuseOn]
        return methods.includes(method)
    }
    const indexOf = (sessionID) => listed.findIndex((tab) => tabSessionIDOf(tab) === sessionID)
    const record = (method) => (sessionID) => {
        calls.push({ method, sessionID })
        if (failOn === method) throw new Error(`${method} refused ${sessionID}`)
        if (refuses(method, sessionID)) return false
        if (!listed) return undefined
        if (method === "open") {
            // `openLands: false` models a strip whose opened tab never appears:
            // every open-settle wait runs to its budget, which is the aggregate
            // a shared reply deadline must bound.
            if (!openLands) return undefined
            // The runtime commits an opened tab only after an awaited disk
            // write, so `list()` lags `open()` by at least one tick. `openDelay`
            // models that: the entry lands on a later timer, and a move issued
            // in between is refused for an id the strip does not list yet.
            if (openDelay > 0) {
                setTimeout(() => {
                    listed.push({ sessionID })
                }, openDelay)
                return undefined
            }
            listed.push({ sessionID })
            return undefined
        }
        if (method === "close") {
            // A queued removal: the close resolves now and the entry leaves the
            // strip later, exactly as the measured TUI does.
            if (closeDelay > 0) {
                setTimeout(() => {
                    const index = indexOf(sessionID)
                    if (index >= 0) listed.splice(index, 1)
                }, closeDelay)
                return undefined
            }
            // The live swap state: the fork's `open` re-roots the strip entry,
            // so the close matches nothing and answers `false` while the id is
            // already gone. That refusal is the goal state, not a failure.
            if (vanishOnClose) {
                const index = indexOf(sessionID)
                if (index >= 0) listed.splice(index, 1)
                return false
            }
            const refusals = refuseClose === true ? Infinity : Number(refuseClose) || 0
            if (refused < refusals) {
                refused += 1
                return false
            }
            const budget = ignoreClose === true ? Infinity : Number(ignoreClose) || 0
            if (swallowed < budget) swallowed += 1
            else {
                const index = indexOf(sessionID)
                if (index >= 0) listed.splice(index, 1)
            }
        }
        return undefined
    }
    return {
        enabled() {
            if (enabled === "throw") throw new Error("no strip")
            return enabled
        },
        list() {
            reads += 1
            if (tabs === "throw") throw new Error("no strip")
            if (typeof unreadableAfter === "number" && reads > unreadableAfter) {
                throw new Error("the strip went unreadable")
            }
            if (!listed) return tabs
            return listed.slice()
        },
        open: record("open"),
        focus: record("focus"),
        close: record("close"),
        move(sessionID, index) {
            calls.push({ method: "move", sessionID, index })
            if (failOn === "move") throw new Error(`move refused ${sessionID}`)
            if (refuses("move", sessionID)) return false
            if (!listed) return false
            const from = indexOf(sessionID)
            if (from < 0) return false
            const [tab] = listed.splice(from, 1)
            const target = Math.max(0, Math.min(Number(index) || 0, listed.length))
            listed.splice(target, 0, tab)
            return true
        },
    }
}

/** A promise whose resolver is exposed, so a test can settle it by hand. */
function deferred() {
    let resolve
    const promise = new Promise((settle) => {
        resolve = settle
    })
    return { promise, resolve }
}

/**
 * A client whose `session.fork` maps old ids to new ones, or refuses them.
 *
 * `gates` holds a `deferred()` per session id: a gated fork records its call and
 * then waits for that gate, so the test decides the order the forks settle in.
 * `settled` collects each id as its fork resolves — the evidence a test needs to
 * prove the stagger it set up actually happened.
 *
 * `sessions` is what `session.list()` answers (as `{data: [...]}`, the measured
 * envelope); `abortFailFor` makes `abort` throw for those ids; `listResult`
 * overrides the listing answer (`"throw"` or a literal) so the degrade paths are
 * drivable; `without` omits a session method entirely, for a client that never
 * proved `list`/`abort` exists.
 */
function forkClient(
    calls,
    {
        forks = {},
        failFor = [],
        missing = false,
        gates = {},
        settled,
        sessions = [],
        abortFailFor = [],
        listResult,
        without = [],
    } = {},
) {
    if (missing) return { session: {} }
    const session = {
        async fork({ sessionID }) {
            calls.push({ method: "fork", sessionID })
            const gate = gates[sessionID]
            if (gate) await gate.promise
            settled?.push(sessionID)
            if (failFor.includes(sessionID)) throw new Error(`fork refused ${sessionID}`)
            const toSessionID = forks[sessionID]
            return toSessionID === undefined ? {} : { id: toSessionID }
        },
    }
    if (!without.includes("list")) {
        session.list = async () => {
            calls.push({ method: "list" })
            if (listResult === "throw") throw new Error("session.list refused")
            if (listResult !== undefined) return listResult
            return { data: sessions }
        }
    }
    if (!without.includes("abort")) {
        session.abort = async ({ sessionID }) => {
            calls.push({ method: "abort", sessionID })
            if (abortFailFor.includes(sessionID)) throw new Error(`abort refused ${sessionID}`)
            return true
        }
    }
    return { session }
}

/** A state bus whose `session.get` answers from a literal table. */
function sessionState(table) {
    return {
        session: {
            get(sessionID) {
                if (table === "throw") throw new Error("no session state")
                return table[sessionID]
            },
        },
    }
}

const silentLog = { debug: () => {} }

/** Drive one control handler and return its single reply envelope. */
async function invoke(handlers, channel, body = {}) {
    const replies = []
    await handlers[channel](body, (id, ok, payload) => replies.push({ id, ok, payload }))
    assert.equal(replies.length, 1, `${channel} must reply exactly once`)
    return replies[0]
}

test("tabs.fork swaps each tab onto its fork and focuses the pre-cycle active fork last", async () => {
    const calls = []
    const strip = fakeStrip(calls)
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork", ses_two: "ses_two_fork" } }),
        tabs: strip,
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf1" })
    assert.deepEqual(reply, {
        id: "tf1",
        ok: true,
        payload: {
            moves: [
                { fromSessionID: "ses_one", toSessionID: "ses_one_fork" },
                { fromSessionID: "ses_two", toSessionID: "ses_two_fork" },
            ],
            failed: [],
            skipped: [],
            lineage: [],
            degraded: [],
            unclosed: [],
        },
    })
    assert.deepEqual(calls, [
        // Pass 1 issues both forks before pass 2 opens anything, and pass 3
        // works both old tabs only after every open/move is through.
        { method: "fork", sessionID: "ses_one" },
        { method: "fork", sessionID: "ses_two" },
        { method: "open", sessionID: "ses_one_fork" },
        { method: "move", sessionID: "ses_one_fork", index: 0 },
        { method: "open", sessionID: "ses_two_fork" },
        // Re-read against the mid-swap strip: `ses_two` now sits at 2, so its
        // fork takes that slot and the old tab leaves it in pass 3.
        { method: "move", sessionID: "ses_two_fork", index: 2 },
        // Pass 3, per target: focus the fork, stop the old session family, then
        // close the old tab — the listing is read once for the whole pass.
        { method: "list" },
        { method: "focus", sessionID: "ses_one_fork" },
        { method: "abort", sessionID: "ses_one" },
        { method: "close", sessionID: "ses_one" },
        { method: "focus", sessionID: "ses_two_fork" },
        { method: "abort", sessionID: "ses_two" },
        { method: "close", sessionID: "ses_two" },
        { method: "focus", sessionID: "ses_one_fork" },
    ])
    assert.deepEqual(
        strip.list().map((tab) => tab.sessionID),
        ["ses_one_fork", "ses_two_fork"],
        "each fork tab took its old tab's slot",
    )
})

test("tabs.fork keeps N tabs in -> N tabs out, drops the old sessions and focuses the pre-cycle active fork", async () => {
    resetFocusedTab()
    const calls = []
    const strip = fakeStrip(calls, {
        tabs: [
            { sessionID: "ses_left", active: false },
            { sessionID: "ses_mid", active: true },
            { sessionID: "ses_right", active: false },
        ],
    })
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, {
            forks: { ses_left: "ses_left_fork", ses_mid: "ses_mid_fork", ses_right: "ses_right_fork" },
        }),
        tabs: strip,
        data: sessionState({}),
        log: silentLog,
    })
    const before = strip.list().map((tab) => tab.sessionID)

    const reply = await invoke(handlers, "tabs.fork", { id: "tf37" })

    const after = strip.list().map((tab) => tab.sessionID)
    assert.equal(reply.ok, true)
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.deepEqual(reply.payload.degraded, [])
    assert.deepEqual(reply.payload.skipped, [])
    assert.deepEqual(reply.payload.lineage, [])
    assert.equal(before.length, 3, "the strip starts with three open tabs")
    assert.equal(
        after.length,
        before.length,
        "N tabs in -> N tabs out: a completed fork neither grows nor shrinks the strip",
    )
    assert.equal(new Set(after).size, after.length, "no fork tab is opened twice")
    for (const oldID of before) {
        assert.ok(!after.includes(oldID), `old session ${oldID} is no longer on the strip`)
    }
    assert.deepEqual(after, ["ses_left_fork", "ses_mid_fork", "ses_right_fork"], "each fork takes its old tab's slot")
    assert.deepEqual(
        calls.at(-1),
        { method: "focus", sessionID: "ses_mid_fork" },
        "the cycle ends focused on the fork of the tab the user was on before it started",
    )
})

test("tabs.fork keeps `moves` in strip order when the forks settle in reverse", async () => {
    const calls = []
    const settled = []
    const gates = { ses_one: deferred(), ses_two: deferred(), ses_three: deferred() }
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, {
            forks: { ses_one: "ses_one_fork", ses_two: "ses_two_fork", ses_three: "ses_three_fork" },
            gates,
            settled,
        }),
        tabs: fakeStrip(calls, {
            tabs: [
                { sessionID: "ses_one", active: true },
                { sessionID: "ses_two", active: false },
                { sessionID: "ses_three", active: false },
            ],
        }),
        data: sessionState({}),
        log: silentLog,
    })

    // Pass 1 issues all three forks before any of them settles; release the
    // gates last-to-first so completion order is the reverse of the strip.
    const pending = invoke(handlers, "tabs.fork", { id: "tf26" })
    await delay(0)
    gates.ses_three.resolve()
    await delay(0)
    gates.ses_two.resolve()
    await delay(0)
    gates.ses_one.resolve()
    const reply = await pending

    assert.deepEqual(
        settled,
        ["ses_three", "ses_two", "ses_one"],
        "the forks really settled in reverse strip order",
    )
    assert.deepEqual(
        reply.payload.moves,
        [
            { fromSessionID: "ses_one", toSessionID: "ses_one_fork" },
            { fromSessionID: "ses_two", toSessionID: "ses_two_fork" },
            { fromSessionID: "ses_three", toSessionID: "ses_three_fork" },
        ],
        "`moves` is assembled in strip order, never in fork-completion order",
    )
    assert.deepEqual(
        calls.filter((call) => call.method === "open"),
        [
            { method: "open", sessionID: "ses_one_fork" },
            { method: "open", sessionID: "ses_two_fork" },
            { method: "open", sessionID: "ses_three_fork" },
        ],
        "pass 2 opens each fork in strip order, not in the order its fork settled",
    )
})

test("tabs.fork on an empty strip answers six empty lists", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls),
        tabs: fakeStrip(calls, { tabs: [] }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf2" })
    assert.deepEqual(reply, {
        id: "tf2",
        ok: true,
        payload: { moves: [], failed: [], skipped: [], lineage: [], degraded: [], unclosed: [] },
    })
    assert.deepEqual(calls, [])
})

test("tabs.fork ignores a draft tab and accepts both runtime tab shapes", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_a: "ses_a_fork", ses_b: "ses_b_fork" } }),
        tabs: fakeStrip(calls, {
            tabs: [
                { key: "tab-draft", session: undefined, active: true },
                { key: "tab-a", session: { id: "ses_a" }, active: false },
                { sessionID: "ses_b", title: "B", active: false },
            ],
        }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf3" })
    assert.deepEqual(reply.payload.moves, [
        { fromSessionID: "ses_a", toSessionID: "ses_a_fork" },
        { fromSessionID: "ses_b", toSessionID: "ses_b_fork" },
    ])
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.skipped, [])
    assert.deepEqual(reply.payload.unclosed, [])
})

test("tabs.fork skips a subagent tab into `skipped` and never forks or closes it", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, {
            forks: { ses_root: "ses_root_fork", ses_child_forked: "ses_child_forked_fork" },
        }),
        tabs: fakeStrip(calls, {
            tabs: [
                { sessionID: "ses_root", active: true },
                { sessionID: "ses_child", active: false },
                { sessionID: "ses_child_forked", active: false },
            ],
        }),
        data: sessionState({
            ses_root: { id: "ses_root" },
            ses_child: { id: "ses_child", parentID: "ses_root" },
            // A subagent that already carries a `fork` marker was moved here by
            // an earlier fork, so it is a target again.
            ses_child_forked: { id: "ses_child_forked", parentID: "ses_root", fork: {} },
        }),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf4" })
    assert.deepEqual(reply.payload.skipped, ["ses_child"])
    assert.deepEqual(reply.payload.moves, [
        { fromSessionID: "ses_root", toSessionID: "ses_root_fork" },
        { fromSessionID: "ses_child_forked", toSessionID: "ses_child_forked_fork" },
    ])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.ok(
        !calls.some((call) => call.method === "fork" && call.sessionID === "ses_child"),
        "a subagent session is never forked",
    )
    assert.ok(
        !calls.some((call) => call.method === "close" && call.sessionID === "ses_child"),
        "a subagent tab is never closed",
    )
})

test("tabs.fork leaves a lineage source alone and forks only the tab that names it", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_a_fork: "ses_a_fork_fork" } }),
        tabs: fakeStrip(calls, {
            tabs: [
                { sessionID: "ses_a", active: true },
                { sessionID: "ses_a_fork", active: false },
            ],
        }),
        data: sessionState({
            ses_a: { id: "ses_a" },
            ses_a_fork: { id: "ses_a_fork", fork: { sessionID: "ses_a" } },
        }),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf20" })
    assert.deepEqual(reply.payload.lineage, ["ses_a"])
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_a_fork", toSessionID: "ses_a_fork_fork" }])
    assert.deepEqual(reply.payload.skipped, [])
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.degraded, [])
    assert.deepEqual(reply.payload.unclosed, [])
    for (const method of ["fork", "open", "move", "close"]) {
        assert.ok(
            !calls.some((call) => call.method === method && call.sessionID === "ses_a"),
            `${method} never touches the lineage source`,
        )
    }
})

test("tabs.fork treats an unclassifiable tab as a target", async () => {
    for (const data of [sessionState("throw"), {}, null]) {
        const calls = []
        const handlers = createTuiControlHandlers({
            client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
            tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }] }),
            data,
            log: silentLog,
        })
        const reply = await invoke(handlers, "tabs.fork", { id: "tf5" })
        assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
        assert.deepEqual(reply.payload.skipped, [])
        assert.deepEqual(reply.payload.unclosed, [])
    }
})

test("tabs.fork leaves the old tab open on a failed fork and continues with the rest", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_two: "ses_two_fork" }, failFor: ["ses_one"] }),
        tabs: fakeStrip(calls),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf6" })
    assert.deepEqual(reply.payload.failed, [{ fromSessionID: "ses_one", error: "fork refused ses_one" }])
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_two", toSessionID: "ses_two_fork" }])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.ok(
        !calls.some((call) => call.method === "close" && call.sessionID === "ses_one"),
        "a failed fork leaves its tab open",
    )
})

test("tabs.fork records a missing adapter method and a fork without an id, never throwing", async () => {
    const calls = []
    const noMethod = createTuiControlHandlers({
        client: forkClient(calls, { missing: true }),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }] }),
        data: sessionState({}),
        log: silentLog,
    })
    const missing = await invoke(noMethod, "tabs.fork", { id: "tf7" })
    assert.equal(missing.ok, true)
    assert.equal(missing.payload.failed.length, 1)
    assert.equal(missing.payload.failed[0].fromSessionID, "ses_one")
    assert.match(missing.payload.failed[0].error, /fork/)
    assert.deepEqual(missing.payload.moves, [])
    assert.deepEqual(missing.payload.unclosed, [])

    const noId = createTuiControlHandlers({
        client: forkClient(calls, { forks: {} }),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_two", active: true }] }),
        data: sessionState({}),
        log: silentLog,
    })
    const empty = await invoke(noId, "tabs.fork", { id: "tf8" })
    assert.deepEqual(empty.payload.failed, [
        { fromSessionID: "ses_two", error: "session.fork returned no session id" },
    ])
    assert.deepEqual(empty.payload.moves, [])
    assert.deepEqual(empty.payload.unclosed, [])
})

test("tabs.fork keeps the pair in `moves` when the strip refuses the move", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }], refuseOn: "move" }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf9" })
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
    assert.deepEqual(reply.payload.degraded, [
        {
            fromSessionID: "ses_one",
            toSessionID: "ses_one_fork",
            step: "move",
            error: "tabs.move refused ses_one_fork at index 0",
        },
    ])
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.ok(
        calls.some((call) => call.method === "close" && call.sessionID === "ses_one"),
        "a refused move still closes the old tab",
    )
})

test("tabs.fork reports a tab failed at open when the strip answers false", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }], refuseOn: "open" }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf16" })
    assert.deepEqual(reply.payload.moves, [])
    assert.deepEqual(reply.payload.failed, [
        { fromSessionID: "ses_one", toSessionID: "ses_one_fork", step: "open", error: "tabs.open refused ses_one_fork" },
    ])
    assert.deepEqual(reply.payload.degraded, [])
    assert.deepEqual(reply.payload.unclosed, [], "a fork tab that was never opened leaves nothing unclosed")
    assert.ok(!calls.some((call) => call.method === "close"), "the old tab is never closed when the fork tab was not opened")
    assert.ok(!calls.some((call) => call.method === "move"), "no move runs for a fork tab that was never opened")
    assert.deepEqual(
        calls.filter((call) => call.method === "focus"),
        [{ method: "focus", sessionID: "ses_one" }],
        "the tab the user was on is focused again even though its fork was never opened (row 3432)",
    )
})

test("tabs.fork degrades a strip without `tabs.move` and still completes the swap", async () => {
    const calls = []
    const strip = fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }] })
    delete strip.move
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
        tabs: strip,
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf17" })
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
    assert.deepEqual(reply.payload.degraded, [
        { fromSessionID: "ses_one", toSessionID: "ses_one_fork", step: "move", error: "tabs.move unavailable" },
    ])
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.ok(
        !calls.some((call) => call.method === "move"),
        "no move call is attempted when the adapter has none",
    )
})

test("tabs.fork degrades a refused focus of the pre-cycle active fork and keeps the pair moved", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
        tabs: fakeStrip(calls, {
            tabs: [{ sessionID: "ses_one", active: true }],
            // The close needs no fallback focus here; only the post-loop fork focus is refused.
            refuseOn: (method, sessionID) => method === "focus" && sessionID === "ses_one_fork",
        }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf19" })
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
    assert.deepEqual(reply.payload.degraded, [
        {
            fromSessionID: "ses_one",
            toSessionID: "ses_one_fork",
            step: "focus",
            error: "tabs.focus refused ses_one_fork",
        },
    ])
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.deepEqual(
        calls.filter((call) => call.method === "focus"),
        [
            // Pass 3 focuses the fork before stopping its old family; the
            // post-loop restore then focuses the same tab again. Both are
            // refused, and the identical cause is reported once.
            { method: "focus", sessionID: "ses_one_fork" },
            { method: "focus", sessionID: "ses_one_fork" },
        ],
        "the fork is focused by the swap and again by the restore",
    )
    assert.equal(calls.at(-1).method, "focus", "the post-loop focus is the last call of the cycle")
})

test("tabs.fork re-reads the old tab's index per target after a degraded move", async () => {
    const calls = []
    const strip = fakeStrip(calls, {
        tabs: [
            { sessionID: "ses_one", active: true },
            { sessionID: "ses_two", active: false },
        ],
        // Only the first target's move is refused, so its fork tab stays at the
        // end of the strip and the second target's index shifts.
        refuseOn: (method, sessionID) => method === "move" && sessionID === "ses_one_fork",
    })
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork", ses_two: "ses_two_fork" } }),
        tabs: strip,
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf21" })
    assert.deepEqual(reply.payload.moves, [
        { fromSessionID: "ses_one", toSessionID: "ses_one_fork" },
        { fromSessionID: "ses_two", toSessionID: "ses_two_fork" },
    ])
    assert.deepEqual(reply.payload.degraded, [
        {
            fromSessionID: "ses_one",
            toSessionID: "ses_one_fork",
            step: "move",
            error: "tabs.move refused ses_one_fork at index 0",
        },
    ])
    assert.deepEqual(
        calls.filter((call) => call.method === "move"),
        [
            { method: "move", sessionID: "ses_one_fork", index: 0 },
            // Re-read in pass 2, before any close runs: `ses_two` still sits at
            // 1 while the refused fork tab is appended behind it.
            { method: "move", sessionID: "ses_two_fork", index: 1 },
            { method: "move", sessionID: "ses_one_fork", index: 0 },
            { method: "move", sessionID: "ses_two_fork", index: 1 },
        ],
        "the second target moves to its own current index (1); the order pass retries the refused slot, then splices the other fork",
    )
    assert.deepEqual(
        strip.list().map((tab) => tab.sessionID),
        ["ses_one_fork", "ses_two_fork"],
        "the pre-cycle order is restored even though the first target's move was refused (row 3431)",
    )
})

test("tabs.fork waits for an asynchronously-committed fork tab before moving it", async () => {
    const calls = []
    const strip = fakeStrip(calls, {
        tabs: [
            { sessionID: "ses_one", active: true },
            { sessionID: "ses_two", active: false },
        ],
        // The runtime commits an opened tab only after an awaited disk write, so
        // `list()` lags `open()`; an immediate move would be refused for an id
        // the strip does not list yet (the measured 5-refusals/0-successes
        // shape). The bounded wait must let both slot moves land.
        openDelay: 50,
    })
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork", ses_two: "ses_two_fork" } }),
        tabs: strip,
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf22" })
    assert.deepEqual(reply.payload.moves, [
        { fromSessionID: "ses_one", toSessionID: "ses_one_fork" },
        { fromSessionID: "ses_two", toSessionID: "ses_two_fork" },
    ])
    assert.deepEqual(
        reply.payload.degraded,
        [],
        "both slot moves land once the async commit is waited out — no degraded move entry",
    )
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.deepEqual(
        strip.list().map((tab) => tab.sessionID),
        ["ses_one_fork", "ses_two_fork"],
        "the pre-cycle order is restored by the pass-2 moves, not only by the order pass",
    )
})

test("tabs.fork restores the pre-cycle order around a skipped tab", async () => {
    const calls = []
    const strip = fakeStrip(calls, {
        tabs: [
            { sessionID: "ses_left", active: false },
            { sessionID: "ses_child", active: false },
            { sessionID: "ses_mid", active: false },
            { sessionID: "ses_right", active: true },
        ],
        // The MIDDLE target's slot move is refused, so its fork stays appended
        // and the target after it takes the wrong slot. Without the order pass
        // the strip comes back permuted around the skipped tab.
        refuseOn: (method, sessionID) => method === "move" && sessionID === "ses_mid_fork",
    })
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, {
            forks: {
                ses_left: "ses_left_fork",
                ses_child: "ses_child_fork",
                ses_mid: "ses_mid_fork",
                ses_right: "ses_right_fork",
            },
        }),
        tabs: strip,
        data: sessionState({ ses_child: { parentID: "ses_left", id: "ses_child" } }),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf22" })
    assert.deepEqual(reply.payload.skipped, ["ses_child"], "the subagent tab is not forked")
    assert.deepEqual(
        strip.list().map((tab) => tab.sessionID),
        ["ses_left_fork", "ses_child", "ses_mid_fork", "ses_right_fork"],
        "the skipped middle tab keeps its slot and every fork takes its own (row 3431)",
    )
})

test("tabs.fork focuses a skipped tab the user was on, never stranding the cursor", async () => {
    const calls = []
    const strip = fakeStrip(calls, {
        tabs: [
            { sessionID: "ses_child", active: true },
            { sessionID: "ses_parent", active: false },
        ],
    })
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_child: "ses_child_fork", ses_parent: "ses_parent_fork" } }),
        tabs: strip,
        data: sessionState({ ses_child: { parentID: "ses_parent", id: "ses_child" } }),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf23" })
    assert.deepEqual(reply.payload.skipped, ["ses_child"], "the active tab is a subagent and is not forked")
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_parent", toSessionID: "ses_parent_fork" }])
    assert.deepEqual(
        calls.filter((call) => call.method === "focus"),
        [
            { method: "focus", sessionID: "ses_parent_fork" },
            { method: "focus", sessionID: "ses_child" },
        ],
        "the swapped fork is focused by the swap; the skipped tab the user was on is focused by its own id last (row 3432)",
    )
    assert.equal(calls.at(-1).method, "focus", "the focus restore is the last call of the cycle")
})

test("tabs.fork restores the remembered focus when the strip comes back with no active tab", async () => {
    resetFocusedTab()
    noteFocusedTab("ses_one")
    const calls = []
    const strip = fakeStrip(calls, {
        tabs: [
            { sessionID: "ses_one", active: false },
            { sessionID: "ses_two", active: false },
        ],
    })
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork", ses_two: "ses_two_fork" } }),
        tabs: strip,
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf24" })
    assert.deepEqual(
        reply.payload.degraded,
        [],
        "a strip with no active flag still restores the pre-incident focus from memory",
    )
    assert.deepEqual(
        calls.filter((call) => call.method === "focus"),
        [
            // Both swapped forks are focused by the pass, then the remembered
            // tab's fork gets the cursor last.
            { method: "focus", sessionID: "ses_one_fork" },
            { method: "focus", sessionID: "ses_two_fork" },
            { method: "focus", sessionID: "ses_one_fork" },
        ],
        "the remembered tab's fork gets the cursor",
    )
    resetFocusedTab()
})

test("tabs.fork retries a close the strip did not apply and then reports the tab moved", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
        // The first close resolves without removing the entry; the retry lands.
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }], ignoreClose: 1 }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf11" })
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.deepEqual(
        calls.filter((call) => call.method === "close").length,
        2,
        "a close that did not take effect is retried exactly once",
    )
    assert.deepEqual(calls, [
        { method: "fork", sessionID: "ses_one" },
        { method: "open", sessionID: "ses_one_fork" },
        { method: "move", sessionID: "ses_one_fork", index: 0 },
        { method: "list" },
        { method: "focus", sessionID: "ses_one_fork" },
        { method: "abort", sessionID: "ses_one" },
        { method: "close", sessionID: "ses_one" },
        { method: "close", sessionID: "ses_one" },
        { method: "focus", sessionID: "ses_one_fork" },
    ])
})

test("tabs.fork treats a refused close on an id the strip already dropped as the swap landing", async () => {
    const calls = []
    const strip = fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }], vanishOnClose: true })
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
        tabs: strip,
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf19" })
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.unclosed, [], "a refused close on a gone id is not a close failure")
    assert.equal(
        calls.filter((entry) => entry.method === "close").length,
        1,
        "a close whose id is already gone is not retried",
    )
})

test("tabs.fork reports a tab unclosed when the strip never removes it", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }], ignoreClose: true }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf13" })
    assert.deepEqual(reply.payload.moves, [])
    assert.deepEqual(reply.payload.failed, [
        {
            fromSessionID: "ses_one",
            toSessionID: "ses_one_fork",
            step: "close",
            error: "tab ses_one is still listed after close",
        },
    ])
    assert.deepEqual(reply.payload.unclosed, reply.payload.failed)
})

test("tabs.fork treats a close that answers false as unclosed", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }], refuseClose: true }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf14" })
    assert.deepEqual(reply.payload.moves, [])
    assert.deepEqual(reply.payload.failed, [
        {
            fromSessionID: "ses_one",
            toSessionID: "ses_one_fork",
            step: "close",
            error: "tabs.close refused ses_one",
        },
    ])
    assert.deepEqual(reply.payload.unclosed, reply.payload.failed)
})

test("tabs.fork treats a strip it cannot re-read as unclosed", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
        // Read 1 is the snapshot, 2 the debug strip dump, 3 the per-target
        // index re-read and 4 the pre-close probe; every verification read throws.
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }], unreadableAfter: 4 }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf15" })
    assert.deepEqual(reply.payload.moves, [])
    assert.equal(reply.payload.unclosed.length, 1)
    assert.equal(reply.payload.unclosed[0].step, "close")
    assert.match(reply.payload.unclosed[0].error, /unreadable/)
})

test("tabs.fork answers tabs_disabled when the strip is off, unreadable or absent", async () => {
    const cases = [
        fakeStrip([], { enabled: false }),
        fakeStrip([], { enabled: "throw" }),
        fakeStrip([], { tabs: "throw" }),
        fakeStrip([], { tabs: "not-a-list" }),
        null,
    ]
    for (const tabs of cases) {
        const handlers = createTuiControlHandlers({
            client: forkClient([]),
            tabs,
            data: sessionState({}),
            log: silentLog,
        })
        const reply = await invoke(handlers, "tabs.fork", { id: "tf10" })
        assert.deepEqual(reply, { id: "tf10", ok: false, payload: { error: { code: "tabs_disabled" } } })
    }
})

test("tabs.fork stops the source and every descendant, never a fork it created", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, {
            forks: { ses_one: "ses_one_fork", ses_two: "ses_two_fork" },
            sessions: [
                { id: "ses_one" },
                { id: "ses_one_child", parentID: "ses_one" },
                // The nested spelling: the listing is not guaranteed to use
                // `parentID` for every entry, so both shapes must resolve.
                { id: "ses_one_grandchild", parent: { id: "ses_one_child" } },
                // A fork this cycle creates must never enter the family.
                { id: "ses_one_fork" },
                { id: "ses_two" },
                { id: "ses_other", parentID: "ses_unrelated" },
            ],
        }),
        tabs: fakeStrip(calls, {
            tabs: [
                { sessionID: "ses_one", active: true },
                { sessionID: "ses_two", active: false },
            ],
        }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf27" })
    assert.deepEqual(reply.payload.moves, [
        { fromSessionID: "ses_one", toSessionID: "ses_one_fork" },
        { fromSessionID: "ses_two", toSessionID: "ses_two_fork" },
    ])
    assert.equal(
        calls.filter((call) => call.method === "list").length,
        1,
        "one listing read is hoisted for the whole pass",
    )
    assert.deepEqual(
        calls.filter((call) => call.method === "abort").map((call) => call.sessionID),
        ["ses_one", "ses_one_child", "ses_one_grandchild", "ses_two"],
        "the source and each descendant are aborted parent-first, and no unrelated session is touched",
    )
    for (const forkID of ["ses_one_fork", "ses_two_fork"]) {
        assert.ok(
            !calls.some((call) => call.method === "abort" && call.sessionID === forkID),
            `${forkID} was created by this cycle and is never aborted`,
        )
    }
})

test("tabs.fork never aborts a lineage source or a skipped subagent inside a family", async () => {
    const calls = []
    const logs = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, {
            forks: { ses_one: "ses_one_fork", ses_a: "ses_a_fork" },
            sessions: [
                { id: "ses_one" },
                // Both spared ids sit INSIDE ses_one's descendant chain, and
                // each has a child of its own: aborting that child would gut
                // the tab the cycle keeps, so the chain is cut, not just the
                // node.
                { id: "ses_b", parentID: "ses_one" },
                { id: "ses_b_child", parentID: "ses_b" },
                { id: "ses_child", parentID: "ses_one" },
                { id: "ses_child_child", parentID: "ses_child" },
                // An unprotected descendant of the same source is still stopped.
                { id: "ses_one_child", parentID: "ses_one" },
            ],
        }),
        tabs: fakeStrip(calls, {
            tabs: [
                { sessionID: "ses_one", active: true },
                { sessionID: "ses_b", active: false },
                { sessionID: "ses_a", active: false },
                { sessionID: "ses_child", active: false },
            ],
        }),
        data: sessionState({
            // ses_a's tab is a fork of ses_b, so ses_b is a lineage source.
            ses_a: { id: "ses_a", fork: { sessionID: "ses_b" } },
            // A bare parentID with no fork marker: ses_child is a subagent tab.
            ses_child: { id: "ses_child", parentID: "ses_one" },
        }),
        log: { debug: (message) => logs.push(message) },
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf33" })
    assert.deepEqual(reply.payload.lineage, ["ses_b"], "the lineage source's tab is left alone")
    assert.deepEqual(reply.payload.skipped, ["ses_child"], "the subagent tab stays where it is")
    assert.deepEqual(
        reply.payload.moves.map((move) => move.fromSessionID),
        ["ses_one", "ses_a"],
        "only the two unguarded tabs are swapped",
    )
    const aborted = calls.filter((call) => call.method === "abort").map((call) => call.sessionID)
    assert.deepEqual(
        aborted,
        ["ses_one", "ses_one_child", "ses_a"],
        "the source and its unprotected descendant are still stopped, in strip order",
    )
    for (const kept of ["ses_b", "ses_b_child", "ses_child", "ses_child_child"]) {
        assert.ok(
            !aborted.includes(kept),
            `${kept} belongs to a tab this cycle keeps by design and is never aborted`,
        )
    }
    const stopLines = logs.filter((line) => line.includes(" session(s) under "))
    assert.equal(stopLines.length, 2, "exactly one stop summary per swapped target")
    assert.ok(
        stopLines.some((line) => line.endsWith("stopped 2 session(s) under ses_one")),
        "the source's summary counts the unprotected family only",
    )
    assert.ok(
        stopLines.some((line) => line.endsWith("stopped 1 session(s) under ses_a")),
        "the fork leaf's summary is its own",
    )
})

test("tabs.fork focuses the fork before stopping its family and closing its tab", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, {
            forks: { ses_one: "ses_one_fork" },
            sessions: [{ id: "ses_one_child", parentID: "ses_one" }],
        }),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }] }),
        data: sessionState({}),
        log: silentLog,
    })

    await invoke(handlers, "tabs.fork", { id: "tf28" })
    const order = calls
        .filter((call) => ["focus", "abort", "close"].includes(call.method))
        .map((call) => call.method)
    const first = (method) => order.indexOf(method)
    assert.ok(first("focus") >= 0, "the fork is focused")
    assert.ok(first("abort") > first("focus"), "the old family is stopped only after the fork has the cursor")
    assert.ok(first("close") > first("abort"), "the old tab closes after its session family is stopped")
    assert.deepEqual(
        calls.filter((call) => call.method === "abort").map((call) => call.sessionID),
        ["ses_one", "ses_one_child"],
        "the whole family is stopped between the focus and the close",
    )
})

test("tabs.fork keeps a pair moved when the close lands 700 ms after the call", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" } }),
        // The measured shape: the close resolves at once, the strip drops the
        // entry a few hundred milliseconds later — past the old 150 ms retry.
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }], closeDelay: 700 }),
        data: sessionState({}),
        log: silentLog,
    })

    const started = Date.now()
    const reply = await invoke(handlers, "tabs.fork", { id: "tf29" })
    const elapsed = Date.now() - started
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.ok(elapsed >= 700, `the poll waited for the queued close (${elapsed}ms)`)
    assert.equal(
        calls.filter((call) => call.method === "close").length,
        1,
        "the poll proves the close before the 1000 ms retry, so no second close is needed",
    )
})

test("tabs.fork closes the old tab even when the abort is refused", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" }, abortFailFor: ["ses_one"] }),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }] }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf30" })
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.ok(
        calls.some((call) => call.method === "abort" && call.sessionID === "ses_one"),
        "the stop leg was attempted",
    )
    assert.ok(
        calls.some((call) => call.method === "close" && call.sessionID === "ses_one"),
        "a refused abort never skips the close",
    )
})

test("tabs.fork still swaps when the client has no session list or abort", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" }, without: ["list", "abort"] }),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }] }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf31" })
    assert.equal(reply.ok, true, "a client that never proved list/abort still answers a fork reply")
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.ok(
        !calls.some((call) => call.method === "abort" || call.method === "list"),
        "no session method is invented when the client does not have it",
    )
})

test("tabs.fork stops only the source when session.list throws or answers an odd shape", async () => {
    for (const listResult of ["throw", { data: "not-a-list" }]) {
        const calls = []
        const handlers = createTuiControlHandlers({
            client: forkClient(calls, {
                forks: { ses_one: "ses_one_fork" },
                sessions: [{ id: "ses_one_child", parentID: "ses_one" }],
                listResult,
            }),
            tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }] }),
            data: sessionState({}),
            log: silentLog,
        })

        const reply = await invoke(handlers, "tabs.fork", { id: "tf32" })
        assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
        assert.deepEqual(
            calls.filter((call) => call.method === "abort").map((call) => call.sessionID),
            ["ses_one"],
            "an unreadable listing degrades the stop to the source alone",
        )
    }
})

// ── the shared close deadline and the observable degradations (rows 3658-3660) ──

test("tabs.fork bounds the whole close leg by one shared deadline when no close ever lands", async () => {
    const calls = []
    const targets = ["ses_t1", "ses_t2", "ses_t3", "ses_t4", "ses_t5", "ses_t6"]
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, {
            forks: Object.fromEntries(targets.map((sessionID) => [sessionID, `${sessionID}_fork`])),
        }),
        tabs: fakeStrip(calls, {
            tabs: targets.map((sessionID, index) => ({ sessionID, active: index === 0 })),
            // Every close resolves without removing the entry: the per-tab pole
            // alone spends 3 s each — 18 s for six tabs, 60 s for twenty, which
            // is the reply budget before the fork/open legs are even counted.
            ignoreClose: true,
        }),
        data: sessionState({}),
        log: silentLog,
        // The production budget is 56 s; this seam keeps the pin fast.
        replyBudgetMs: 400,
    })

    const started = Date.now()
    const reply = await invoke(handlers, "tabs.fork", { id: "tf34" })
    const elapsed = Date.now() - started

    assert.equal(reply.ok, true)
    assert.ok(elapsed < 5000, `the close leg stopped at its shared deadline (${elapsed}ms)`)
    assert.equal(
        calls.filter((call) => call.method === "close").length,
        targets.length,
        "each tab is closed once; no tab spends its own 3 s pole after the deadline",
    )
    assert.deepEqual(reply.payload.moves, [], "no pair is moved when no close is proven")
    assert.deepEqual(
        reply.payload.unclosed.map((entry) => entry.fromSessionID),
        targets,
        "every unclosed target is still reported, through the existing step:close entry",
    )
    for (const entry of reply.payload.unclosed) {
        assert.equal(entry.step, "close")
        assert.equal(entry.error, `tab ${entry.fromSessionID} is still listed after close`)
        assert.equal(entry.toSessionID, `${entry.fromSessionID}_fork`)
    }
    assert.deepEqual(
        reply.payload.failed,
        reply.payload.unclosed,
        "a bounded close keeps the existing failed/unclosed entry shape",
    )
})

test("tabs.fork bounds the aggregate open-settle wait across many targets by one shared reply budget", async () => {
    const calls = []
    // Twenty targets whose opened fork tabs never land on the strip: each
    // `waitForTab` would otherwise spend its full 1 s pole, so 20 targets alone
    // cost 20 s — and with a per-target close pole behind it the cycle runs to
    // 80 s, past the brain's 60 s reply timeout. The one cycle-wide deadline
    // must cap the SUM, not just one leg.
    const targets = Array.from({ length: 20 }, (_, index) => `ses_t${index}`)
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, {
            forks: Object.fromEntries(targets.map((sessionID) => [sessionID, `${sessionID}_fork`])),
        }),
        tabs: fakeStrip(calls, {
            tabs: targets.map((sessionID, index) => ({ sessionID, active: index === 0 })),
            // `open` resolves but the entry never reaches `list()`, so every
            // open-settle wait runs to whatever the shared deadline allows —
            // exactly the aggregate this pin bounds.
            openLands: false,
        }),
        data: sessionState({}),
        log: silentLog,
        // The production budget is 56 s; this seam keeps the pin fast.
        replyBudgetMs: 500,
    })

    const started = Date.now()
    const reply = await invoke(handlers, "tabs.fork", { id: "tf36" })
    const elapsed = Date.now() - started

    assert.equal(reply.ok, true)
    // Twenty independent 1 s settles would be ~20 000 ms; the shared 500 ms
    // deadline caps the aggregate, so the cycle returns in about that budget.
    assert.ok(elapsed < 2000, `the open-settle leg was capped by the shared reply budget (${elapsed}ms)`)
    assert.equal(reply.payload.moves.length, targets.length, "every close still lands, so every pair is reported")
    assert.deepEqual(
        reply.payload.degraded.map((entry) => entry.step),
        targets.map(() => "move"),
        "every refused slot move is still reported",
    )
    for (const entry of reply.payload.degraded) {
        assert.match(entry.error, /^tabs\.move refused ses_t\d+_fork at index \d+$/)
    }
    assert.deepEqual(reply.payload.failed, [])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.equal(
        calls.filter((call) => call.method === "close").length,
        targets.length,
        "the close is still attempted for every target",
    )
})

test("tabs.fork reports a refused abort on the degraded list and still closes the tab", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls, { forks: { ses_one: "ses_one_fork" }, abortFailFor: ["ses_one"] }),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }] }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.fork", { id: "tf35" })
    assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
    assert.deepEqual(reply.payload.unclosed, [])
    assert.deepEqual(
        reply.payload.degraded,
        [{ sessionID: "ses_one", step: "abort", error: "abort refused ses_one" }],
        "the still-running old session reaches the reply instead of a debug line only",
    )
    assert.ok(
        calls.some((call) => call.method === "close" && call.sessionID === "ses_one"),
        "a refused abort never skips the close",
    )
})

test("tabs.fork reports an unreadable session list on the degraded list and still forks", async () => {
    for (const options of [{ listResult: "throw" }, { without: ["list"] }]) {
        const calls = []
        const handlers = createTuiControlHandlers({
            client: forkClient(calls, {
                forks: { ses_one: "ses_one_fork" },
                sessions: [{ id: "ses_one_child", parentID: "ses_one" }],
                ...options,
            }),
            tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }] }),
            data: sessionState({}),
            log: silentLog,
        })

        const reply = await invoke(handlers, "tabs.fork", { id: "tf36" })
        assert.equal(reply.ok, true, "no list still forks, never throws")
        assert.deepEqual(reply.payload.moves, [{ fromSessionID: "ses_one", toSessionID: "ses_one_fork" }])
        assert.deepEqual(reply.payload.degraded, [
            {
                step: "sessions",
                error: "client.session.list is unavailable; each target's family degrades to its source alone",
            },
        ])
        assert.deepEqual(
            calls.filter((call) => call.method === "abort").map((call) => call.sessionID),
            ["ses_one"],
            "the stop leg still runs, degraded to the source alone",
        )
    }
})

// ── tabs.close: the single-tab close command ─────────────────────────
test("tabs.close removes one id from the strip and proves it left", async () => {
    const calls = []
    const strip = fakeStrip(calls, { tabs: measuredTabs })
    const handlers = createTuiControlHandlers({
        client: forkClient(calls),
        tabs: strip,
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.close", { id: "tc1", sessionID: "ses_one" })
    assert.deepEqual(reply, {
        id: "tc1",
        ok: true,
        payload: { sessionID: "ses_one", mechanism: "tabs.close" },
    })
    assert.deepEqual(
        strip.list().map((tab) => tab.sessionID),
        ["ses_two"],
        "the closed id is gone from the strip and the other tab is untouched",
    )
    assert.deepEqual(calls, [{ method: "close", sessionID: "ses_one" }])
})

test("tabs.close is idempotent for an id the strip no longer lists", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls),
        tabs: fakeStrip(calls, { tabs: measuredTabs }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.close", { id: "tc2", sessionID: "ses_gone" })
    assert.deepEqual(reply, {
        id: "tc2",
        ok: true,
        payload: { sessionID: "ses_gone", mechanism: null },
    })
    assert.deepEqual(calls, [], "an absent tab is the goal state, never a close attempt")
})

test("tabs.close retries a close the strip did not apply", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls),
        // The first close resolves without removing the entry; the retry lands.
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }], ignoreClose: 1 }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.close", { id: "tc3", sessionID: "ses_one" })
    assert.equal(reply.ok, true)
    assert.equal(reply.payload.mechanism, "tabs.close")
    assert.equal(calls.filter((call) => call.method === "close").length, 2)
})

test("tabs.close reports close_unverified when the strip never removes the tab", async () => {
    const calls = []
    const handlers = createTuiControlHandlers({
        client: forkClient(calls),
        tabs: fakeStrip(calls, { tabs: [{ sessionID: "ses_one", active: true }], ignoreClose: true }),
        data: sessionState({}),
        log: silentLog,
    })

    const reply = await invoke(handlers, "tabs.close", { id: "tc5", sessionID: "ses_one" })
    assert.equal(reply.ok, false)
    assert.equal(reply.payload.error.code, "close_unverified")
    assert.equal(reply.payload.error.message, "tab ses_one is still listed after close")
    assert.equal(reply.payload.sessionID, "ses_one")
})

test("tabs.close requires a session id", async () => {
    const handlers = createTuiControlHandlers({
        client: forkClient([]),
        tabs: fakeStrip([]),
        data: sessionState({}),
        log: silentLog,
    })

    for (const body of [{ id: "tc6" }, { id: "tc6", sessionID: "" }, { id: "tc6", sessionID: 42 }]) {
        const reply = await invoke(handlers, "tabs.close", body)
        assert.equal(reply.ok, false)
        assert.equal(reply.payload.error.code, "call_failed")
        assert.match(reply.payload.error.message, /sessionID is required/)
    }
})

test("tabs.close answers tabs_disabled when the strip is off, unreadable or absent", async () => {
    const cases = [
        fakeStrip([], { enabled: false }),
        fakeStrip([], { enabled: "throw" }),
        fakeStrip([], { tabs: "throw" }),
        fakeStrip([], { tabs: "not-a-list" }),
        null,
    ]
    for (const tabs of cases) {
        const handlers = createTuiControlHandlers({
            client: forkClient([]),
            tabs,
            data: sessionState({}),
            log: silentLog,
        })
        const reply = await invoke(handlers, "tabs.close", { id: "tc7", sessionID: "ses_one" })
        assert.deepEqual(reply, {
            id: "tc7",
            ok: false,
            payload: { error: { code: "tabs_disabled" }, sessionID: "ses_one" },
        })
    }
})
