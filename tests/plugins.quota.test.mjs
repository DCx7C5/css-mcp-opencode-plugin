/**
 * TUI credential/session control tests (P-B3).
 *
 * `plugins/tui-control.js` is driven directly with a fake v2 client and a
 * fake environment: the real module imports only the shared transport, so no
 * opencode runtime is needed. Assertions cover every guard branch, the
 * self-discovery `credential.remove` contract (the request body is empty and
 * the ACTIVE entry picks the target), the create-then-activate order,
 * idempotent install (same key reuses, a stale key is replaced), activate failures, the
 * fork/prompt mappings, call_failed wrapping, the five-channel registration
 * (including `tabs.fork`, whose strip semantics live in `plugins.tui.test.mjs`
 * next to the definition that boots it), and the one invariant that spans all
 * of them: no credential key and no `CredentialEntry.value` may appear in a
 * reply or a log line.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import {
    availableCredentialLabels,
    createTuiControlHandlers,
    registerTuiControl,
    rotateToNextCredential,
} from "../plugins/tui-control.js"

const KEY = "OPENCODE_API_KEY"
const KEY_1 = "OPENCODE_API_KEY_1"

/** Set (or delete, for `undefined`) one label and restore it after the test. */
function setEnv(t, label, value) {
    const previous = process.env[label]
    if (value === undefined) delete process.env[label]
    else process.env[label] = value
    t.after(() => {
        if (previous === undefined) delete process.env[label]
        else process.env[label] = previous
    })
}

/** Capture every log level the module could use. */
function fakeLog() {
    const lines = []
    const push = (...args) => lines.push(args.map(String).join(" "))
    return { lines, log: { debug: push, info: push, warn: push, error: push } }
}

/** A v2-domain-shaped client with per-call recording and failure injection. */
function fakeClient({
    entries = [],
    createResult,
    forkResult,
    activateResult,
    listError,
    createError,
    activateError,
    removeError,
    forkError,
    promptError,
    listHangsOnce = false,
} = {}) {
    const calls = []
    let listCalls = 0
    // A live store, not a frozen fixture: create/activate/remove mutate it, so
    // a row can assert what the store looks like afterwards and not only which
    // calls were issued. `activate` models the adapter's exclusivity contract.
    const store = entries.map((item) => ({ ...item }))
    const client = {
        credential: {
            list: async () => {
                calls.push({ method: "list" })
                listCalls += 1
                if (listHangsOnce && listCalls === 1) return new Promise(() => {})
                if (listError) throw listError
                return { data: store.map((item) => ({ ...item })) }
            },
            create: async (input) => {
                calls.push({ method: "create", input })
                if (createError) throw createError
                const seq = calls.filter((call) => call.method === "create").length
                const result = createResult ?? {
                    data: { id: seq === 1 ? "cred_new" : `cred_new_${seq}`, label: input.label },
                }
                const createdID = result?.data?.id ?? result?.id
                if (createdID) {
                    store.push({
                        id: createdID,
                        integrationID: input.integrationID,
                        label: input.label,
                        active: false,
                        value: input.value,
                    })
                }
                return result
            },
            activate: async (input) => {
                calls.push({ method: "activate", input })
                if (activateError) throw activateError
                for (const item of store) item.active = item.id === input.credentialID
                return activateResult ?? { ok: true }
            },
            remove: async (input) => {
                calls.push({ method: "remove", input })
                if (removeError) throw removeError
                const index = store.findIndex((item) => item.id === input.credentialID)
                if (index >= 0) store.splice(index, 1)
                return { ok: true }
            },
        },
        session: {
            fork: async (input) => {
                calls.push({ method: "fork", input })
                if (forkError) throw forkError
                return forkResult ?? { id: "ses_fork" }
            },
            prompt: async (input) => {
                calls.push({ method: "prompt", input })
                if (promptError) throw promptError
                return {}
            },
        },
    }
    return { client, calls, store }
}

function build(options = {}) {
    const { installBudgetMs, ...clientOptions } = options
    const { client, calls, store } = fakeClient(clientOptions)
    const { lines, log } = fakeLog()
    const handlers = createTuiControlHandlers({ client, log, tabs: {}, data: {}, installBudgetMs })
    return { handlers, calls, lines, store }
}

/** Invoke one handler and return its single reply envelope. */
async function run(handlers, channel, body = {}) {
    const replies = []
    await handlers[channel](body, (id, ok, payload) => replies.push({ id, ok, payload }))
    assert.equal(replies.length, 1, `${channel} must reply exactly once`)
    return replies[0]
}

const names = (calls) => calls.map((call) => call.method)

/** The active credential the module is allowed to remove/cycle. */
const entry = (overrides = {}) => ({
    id: "cred_1",
    integrationID: "opencode",
    label: KEY,
    active: true,
    value: { type: "key", key: "stored-secret-value" },
    ...overrides,
})

/** No key and no CredentialEntry value in a reply or in any captured log. */
function assertClean(reply, lines, secrets) {
    const text = `${JSON.stringify(reply)}\n${lines.join("\n")}`
    for (const secret of secrets) {
        assert.ok(!text.includes(secret), "a reply or log line leaked a credential secret")
    }
}

/**
 * Replace the whole managed-label environment for one test and restore it
 * afterwards: the pool reads `process.env`, so a host key would otherwise leak
 * into an exact assertion.
 */
function managedEnv(t, values) {
    const managed = /^OPENCODE_API_(TOKEN|KEY)(_[0-9]+)?$/
    const previous = {}
    for (const name of Object.keys(process.env)) {
        if (!managed.test(name)) continue
        previous[name] = process.env[name]
        delete process.env[name]
    }
    t.after(() => {
        for (const name of Object.keys(process.env)) {
            if (managed.test(name)) delete process.env[name]
        }
        Object.assign(process.env, previous)
    })
    Object.assign(process.env, values)
}

test("availableCredentialLabels: base first, then ascending numeric, TOKEN before KEY", (t) => {
    managedEnv(t, {
        OPENCODE_API_KEY: "value-key",
        OPENCODE_API_KEY_1: "value-key-1",
        OPENCODE_API_KEY_2: "value-key-2",
        OPENCODE_API_TOKEN: "value-token",
        OPENCODE_API_TOKEN_1: "value-token-1",
    })

    assert.deepEqual(availableCredentialLabels(), [
        "OPENCODE_API_TOKEN",
        "OPENCODE_API_TOKEN_1",
        "OPENCODE_API_KEY",
        "OPENCODE_API_KEY_1",
        "OPENCODE_API_KEY_2",
    ])
})

test("availableCredentialLabels: two labels holding one value are one credential", (t) => {
    managedEnv(t, { OPENCODE_API_TOKEN: "shared-key", OPENCODE_API_KEY: "shared-key" })

    assert.deepEqual(availableCredentialLabels(), ["OPENCODE_API_TOKEN"], "no rotation between identical keys")
})

test("availableCredentialLabels: a non-numeric suffix and an empty value are not slots", (t) => {
    managedEnv(t, { OPENCODE_API_TOKEN_BACKUP: "backup-key", OPENCODE_API_KEY: "" })

    assert.deepEqual(availableCredentialLabels(), [])
})

test("credential.remove: a lost-reply retry answers no_active with the empty active-id snapshot", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({ entries: [entry({ active: false })] })

    // Python pushes `{}` for remove: it names no id and no label.
    const reply = await run(handlers, "credential.remove", { id: "r1" })
    assert.deepEqual(reply, {
        id: "r1",
        ok: false,
        payload: { error: { code: "no_active" }, activeOpenCodeIds: [], availableLabels: availableCredentialLabels() },
    })
    assert.deepEqual(names(calls), ["list"], "no mutation may run")
    assertClean(reply, lines, ["stored-secret-value", "env-secret-value"])
})

test("credential.remove: one active foreign credential is foreign_integration and untouched", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    const foreign = entry({ id: "cred_f", integrationID: "anthropic", label: "ANTHROPIC_API_KEY" })
    const { handlers, calls, lines } = build({ entries: [foreign] })

    const reply = await run(handlers, "credential.remove", { id: "r2" })
    assert.deepEqual(reply, {
        id: "r2",
        ok: false,
        payload: { error: { code: "foreign_integration" }, availableLabels: availableCredentialLabels() },
    })
    assert.deepEqual(names(calls), ["list"], "no mutation may run")
    assertClean(reply, lines, ["stored-secret-value", "env-secret-value"])
})

test("credential.remove: two active opencode credentials are ambiguous_active and untouched", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({
        entries: [entry(), entry({ id: "cred_2", label: KEY_1 })],
    })

    const reply = await run(handlers, "credential.remove", { id: "r3" })
    assert.deepEqual(reply, {
        id: "r3",
        ok: false,
        payload: { error: { code: "ambiguous_active" }, availableLabels: availableCredentialLabels() },
    })
    assert.deepEqual(names(calls), ["list"], "no mutation may run")
    assertClean(reply, lines, ["stored-secret-value", "env-secret-value"])
})

test("credential.remove: the ACTIVE entry's own label outside the managed set is foreign_label", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({ entries: [entry({ label: "OPENCODE_API_KEY_BACKUP" })] })

    const reply = await run(handlers, "credential.remove", { id: "r4" })
    assert.deepEqual(reply, {
        id: "r4",
        ok: false,
        payload: { error: { code: "foreign_label" }, availableLabels: availableCredentialLabels() },
    })
    assert.deepEqual(names(calls), ["list"], "no mutation may run")
    assertClean(reply, lines, ["stored-secret-value", "env-secret-value"])
})

test("credential.remove: a managed TOKEN label is removable too", async (t) => {
    setEnv(t, "OPENCODE_API_TOKEN_1", "env-secret-value")
    const { handlers, calls, lines } = build({
        entries: [entry({ id: "cred_t", label: "OPENCODE_API_TOKEN_1" })],
    })

    const reply = await run(handlers, "credential.remove", { id: "r10" })
    assert.deepEqual(reply, {
        id: "r10",
        ok: true,
        payload: {
            credential: { id: "cred_t", label: "OPENCODE_API_TOKEN_1", integrationID: "opencode" },
            availableLabels: availableCredentialLabels(),
        },
    })
    assert.deepEqual(names(calls), ["list", "remove"])
    assert.deepEqual(calls[1].input, { credentialID: "cred_t" })
    assertClean(reply, lines, ["stored-secret-value", "env-secret-value"])
})

test("credential.remove: a managed active label with no environment value is no_env and untouched", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    setEnv(t, KEY_1, undefined)
    const { handlers, calls, lines } = build({ entries: [entry({ label: KEY_1 })] })

    const reply = await run(handlers, "credential.remove", { id: "r5" })
    assert.deepEqual(reply, {
        id: "r5",
        ok: false,
        payload: { error: { code: "no_env" }, availableLabels: availableCredentialLabels() },
    })
    assert.deepEqual(names(calls), ["list"], "no mutation may run")
    assertClean(reply, lines, ["stored-secret-value", "env-secret-value"])
})

test("credential.remove: one active opencode credential is discovered, removed and replied without its value", async (t) => {
    setEnv(t, KEY_1, "env-secret-value")
    const { handlers, calls, lines } = build({ entries: [entry({ id: "cred_7", label: KEY_1 })] })

    const reply = await run(handlers, "credential.remove", { id: "r6" })
    assert.deepEqual(reply, {
        id: "r6",
        ok: true,
        // The reply is rebuilt from the listed entry, never from the request.
        payload: {
            credential: { id: "cred_7", label: KEY_1, integrationID: "opencode" },
            availableLabels: availableCredentialLabels(),
        },
    })
    assert.deepEqual(names(calls), ["list", "remove"])
    assert.deepEqual(calls[1].input, { credentialID: "cred_7" })
    assertClean(reply, lines, ["stored-secret-value", "env-secret-value"])
})

test("credential.remove: a body label never names the target — self-discovery wins", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    setEnv(t, KEY_1, "env-secret-value")
    const { handlers, calls, lines } = build({ entries: [entry({ id: "cred_1", label: KEY })] })

    // A label outside the managed set in the body must change nothing: the
    // active entry is the managed one, so it is the one that goes.
    const reply = await run(handlers, "credential.remove", { id: "r9", label: "OPENCODE_API_KEY_9" })
    assert.deepEqual(reply, {
        id: "r9",
        ok: true,
        payload: {
            credential: { id: "cred_1", label: KEY, integrationID: "opencode" },
            availableLabels: availableCredentialLabels(),
        },
    })
    assert.deepEqual(names(calls), ["list", "remove"])
    assert.deepEqual(calls[1].input, { credentialID: "cred_1" })
    assertClean(reply, lines, ["stored-secret-value", "env-secret-value"])
})

test("credential.remove: a rejected list is call_failed and never throws", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({ listError: new Error("bridge down") })

    const reply = await run(handlers, "credential.remove", { id: "r7" })
    assert.deepEqual(reply, {
        id: "r7",
        ok: false,
        payload: {
            error: { code: "call_failed", message: "bridge down" },
            availableLabels: availableCredentialLabels(),
        },
    })
    assert.deepEqual(names(calls), ["list"], "nothing may be removed")
    assertClean(reply, lines, ["env-secret-value"])
})

test("credential.remove: a rejected list scrubs a managed value the adapter echoed", async (t) => {
    // The listing is what normally supplies the scrub set; it failed, so only
    // the environment's managed values can scrub this message.
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({ listError: new Error("list refused key=env-secret-value") })

    const reply = await run(handlers, "credential.remove", { id: "r7b" })
    assert.deepEqual(reply, {
        id: "r7b",
        ok: false,
        payload: {
            error: { code: "call_failed", message: "list refused key=[redacted]" },
            availableLabels: availableCredentialLabels(),
        },
    })
    assert.deepEqual(names(calls), ["list"])
    assertClean(reply, lines, ["env-secret-value"])
})

test("credential.remove: a rejected remove is call_failed and scrubs the stored value", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({
        entries: [entry()],
        removeError: new Error("remove refused stored-secret-value"),
    })

    const reply = await run(handlers, "credential.remove", { id: "r8" })
    assert.deepEqual(reply, {
        id: "r8",
        ok: false,
        payload: {
            error: { code: "call_failed", message: "remove refused [redacted]" },
            availableLabels: availableCredentialLabels(),
        },
    })
    assert.deepEqual(names(calls), ["list", "remove"])
    assertClean(reply, lines, ["stored-secret-value", "env-secret-value"])
})

test("credential.install: creates then activates with the key supplied in the request body", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({ createResult: { data: { id: "cred_2" } } })

    const reply = await run(handlers, "credential.install", {
        id: "i1",
        label: KEY,
        integrationID: "opencode",
        value: "wire-secret",
    })
    assert.deepEqual(reply, {
        id: "i1",
        ok: true,
        payload: { credential: { id: "cred_2", label: KEY } },
    })
    assert.deepEqual(names(calls), ["list", "create", "activate"])
    assert.deepEqual(calls[1].input, {
        integrationID: "opencode",
        label: KEY,
        value: { type: "key", key: "wire-secret" },
    })
    assert.deepEqual(calls[2].input, { credentialID: "cred_2" })
    assertClean(reply, lines, ["env-secret-value", "wire-secret", "stored-secret-value"])
})

test("credential.install: falls back to the environment key when the request supplies none", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({ createResult: { data: { id: "cred_2b" } } })

    const reply = await run(handlers, "credential.install", { id: "i1b", label: KEY, integrationID: "opencode" })
    assert.deepEqual(reply, {
        id: "i1b",
        ok: true,
        payload: { credential: { id: "cred_2b", label: KEY } },
    })
    assert.deepEqual(calls[1].input, {
        integrationID: "opencode",
        label: KEY,
        value: { type: "key", key: "env-secret-value" },
    })
    assertClean(reply, lines, ["env-secret-value", "stored-secret-value"])
})

test("credential.install: an existing label/integration with the same key is activated, never duplicated", async (t) => {
    setEnv(t, KEY_1, "env-secret-value")
    const { handlers, calls, lines } = build({
        entries: [entry({ id: "cred_1", label: KEY_1, active: false, value: { type: "key", key: "env-secret-value" } })],
    })

    const reply = await run(handlers, "credential.install", { id: "i2", label: KEY_1, integrationID: "opencode" })
    assert.deepEqual(reply, {
        id: "i2",
        ok: true,
        payload: { credential: { id: "cred_1", label: KEY_1 }, reused: true },
    })
    assert.deepEqual(names(calls), ["list", "activate"], "a retry must not create a duplicate")
    assert.deepEqual(calls[1].input, { credentialID: "cred_1" })
    assertClean(reply, lines, ["env-secret-value", "stored-secret-value"])
})

test("credential.install: a newer key replaces the stale entry under the same label", async (t) => {
    // The operator rotated the env value under a fixed label; activating the old
    // entry would silently keep the exhausted token in use.
    const { handlers, calls, lines } = build({
        entries: [entry({ id: "cred_old", label: KEY_1, active: false })],
        createResult: { data: { id: "cred_new" } },
    })

    const reply = await run(handlers, "credential.install", {
        id: "i2b",
        label: KEY_1,
        integrationID: "opencode",
        value: "fresh-secret",
    })
    assert.deepEqual(reply, {
        id: "i2b",
        ok: true,
        payload: { credential: { id: "cred_new", label: KEY_1 }, replaced: 1 },
    })
    assert.deepEqual(names(calls), ["list", "create", "activate", "remove"])
    assert.deepEqual(calls[1].input.value, { type: "key", key: "fresh-secret" })
    assert.deepEqual(calls[2].input, { credentialID: "cred_new" })
    assert.deepEqual(calls[3].input, { credentialID: "cred_old" })
    assertClean(reply, lines, ["stored-secret-value", "fresh-secret"])
})

test("credential.install: an entry whose stored key is not published is replaced, not reused", async (t) => {
    const { handlers, calls, lines } = build({
        entries: [entry({ id: "cred_old", label: KEY_1, active: false, value: undefined })],
        createResult: { data: { id: "cred_new" } },
    })

    const reply = await run(handlers, "credential.install", {
        id: "i2c",
        label: KEY_1,
        integrationID: "opencode",
        value: "fresh-secret",
    })
    assert.deepEqual(reply.payload, { credential: { id: "cred_new", label: KEY_1 }, replaced: 1 })
    assert.deepEqual(names(calls), ["list", "create", "activate", "remove"])
    assertClean(reply, lines, ["fresh-secret"])
})

test("credential.install: a refused stale removal still succeeds and reports the id", async (t) => {
    const { handlers, calls, lines } = build({
        entries: [entry({ id: "cred_old", label: KEY_1, active: false })],
        createResult: { data: { id: "cred_new" } },
        removeError: new Error("remove refused stored-secret-value"),
    })

    const reply = await run(handlers, "credential.install", {
        id: "i2d",
        label: KEY_1,
        integrationID: "opencode",
        value: "fresh-secret",
    })
    assert.deepEqual(reply, {
        id: "i2d",
        ok: true,
        payload: { credential: { id: "cred_new", label: KEY_1 }, stale: ["cred_old"] },
    })
    assert.deepEqual(names(calls), ["list", "create", "activate", "remove"])
    assertClean(reply, lines, ["stored-secret-value", "fresh-secret"])
})

test("credential.install: a rejected list scrubs a managed value that is not the install key", async (t) => {
    // The listing normally supplies the scrub set; a failed one must not turn
    // an echoed value of ANOTHER managed label into a log line. The install key
    // alone cannot redact this message.
    setEnv(t, KEY_1, "env-secret-value")
    const { handlers, calls, lines } = build({ listError: new Error("bridge down for env-secret-value") })

    const reply = await run(handlers, "credential.install", {
        id: "i2e",
        label: KEY,
        integrationID: "opencode",
        value: "wire-secret",
    })
    assert.deepEqual(reply, {
        id: "i2e",
        ok: false,
        payload: { error: { code: "call_failed", message: "bridge down for [redacted]" } },
    })
    assert.deepEqual(names(calls), ["list"])
    assertClean(reply, lines, ["env-secret-value", "wire-secret"])
})

test("credential.install: a bare-string stored value is compared like a key object", async (t) => {
    setEnv(t, KEY_1, "env-secret-value")
    const { handlers, calls, lines } = build({
        entries: [entry({ id: "cred_1", label: KEY_1, value: "env-secret-value" })],
    })

    const reply = await run(handlers, "credential.install", { id: "i2f", label: KEY_1, integrationID: "opencode" })
    assert.deepEqual(reply.payload, { credential: { id: "cred_1", label: KEY_1 }, reused: true })
    assert.deepEqual(names(calls), ["list", "activate"])
    assertClean(reply, lines, ["env-secret-value"])
})

test("credential.install: an integrationID other than opencode is foreign_integration", async (t) => {
    const { handlers, calls, lines } = build()

    const reply = await run(handlers, "credential.install", {
        id: "i2g",
        label: KEY,
        integrationID: "anthropic",
        value: "wire-secret",
    })
    assert.deepEqual(reply, { id: "i2g", ok: false, payload: { error: { code: "foreign_integration" } } })
    assert.deepEqual(names(calls), [])
    assertClean(reply, lines, ["wire-secret"])
})

test("credential.install: the sweep spares another integration's entry under the same label", async (t) => {
    const { handlers, calls, lines } = build({
        entries: [
            entry({ id: "cred_other", label: KEY_1, integrationID: "anthropic" }),
            entry({ id: "cred_old", label: KEY_1 }),
        ],
        createResult: { data: { id: "cred_new" } },
    })

    const reply = await run(handlers, "credential.install", {
        id: "i2h",
        label: KEY_1,
        integrationID: "opencode",
        value: "fresh-secret",
    })
    assert.deepEqual(reply.payload, { credential: { id: "cred_new", label: KEY_1 }, replaced: 1 })
    assert.deepEqual(names(calls), ["list", "create", "activate", "remove"])
    assert.deepEqual(calls[3].input, { credentialID: "cred_old" })
    assertClean(reply, lines, ["stored-secret-value", "fresh-secret"])
})

test("credential.install: two stale copies are both replaced, and a repeated id is removed once", async (t) => {
    const { handlers, calls, lines } = build({
        entries: [
            entry({ id: "cred_a", label: KEY_1 }),
            entry({ id: "cred_b", label: KEY_1 }),
            entry({ id: "cred_a", label: KEY_1 }),
        ],
        createResult: { data: { id: "cred_new" } },
    })

    const reply = await run(handlers, "credential.install", {
        id: "i2i",
        label: KEY_1,
        integrationID: "opencode",
        value: "fresh-secret",
    })
    assert.deepEqual(reply.payload, { credential: { id: "cred_new", label: KEY_1 }, replaced: 2 })
    assert.deepEqual(names(calls), ["list", "create", "activate", "remove", "remove"])
    assertClean(reply, lines, ["stored-secret-value", "fresh-secret"])
})

test("credential.install: a retry after a refused sweep reuses and retries the removal", async (t) => {
    // The live entry already holds the new key, but the old copy survived the
    // previous refused removal. The retry must not report success and forget it.
    const { handlers, calls, lines } = build({
        entries: [
            entry({ id: "cred_live", label: KEY_1, value: { type: "key", key: "fresh-secret" } }),
            entry({ id: "cred_old", label: KEY_1 }),
        ],
    })

    const reply = await run(handlers, "credential.install", {
        id: "i2j",
        label: KEY_1,
        integrationID: "opencode",
        value: "fresh-secret",
    })
    assert.deepEqual(reply.payload, { credential: { id: "cred_live", label: KEY_1 }, reused: true, replaced: 1 })
    assert.deepEqual(names(calls), ["list", "activate", "remove"])
    assert.deepEqual(calls[2].input, { credentialID: "cred_old" })
    assertClean(reply, lines, ["stored-secret-value", "fresh-secret"])
})

test("credential.install: two overlapping installs are serialised, never interleaved", async () => {
    const { handlers, calls, lines, store } = build()

    const first = run(handlers, "credential.install", { id: "i2k", label: KEY, integrationID: "opencode", value: "one" })
    const second = run(handlers, "credential.install", { id: "i2l", label: KEY, integrationID: "opencode", value: "two" })
    const [a, b] = await Promise.all([first, second])

    assert.deepEqual(names(calls), ["list", "create", "activate", "list", "create", "activate", "remove"])
    // The second install's listing saw the first install's credential, so the
    // store ends with exactly one entry — the one holding the newer key, active.
    assert.deepEqual(store, [
        {
            id: "cred_new_2",
            integrationID: "opencode",
            label: KEY,
            active: true,
            value: { type: "key", key: "two" },
        },
    ])
    assert.equal(b.ok, true)
    assertClean(a, lines, ["one", "two"])
    assertClean(b, lines, ["one", "two"])
})

test("credential.install: a missing environment value is no_env and never touches the client", async (t) => {
    setEnv(t, KEY_1, undefined)
    const { handlers, calls, lines } = build()

    const reply = await run(handlers, "credential.install", { id: "i3", label: KEY_1, integrationID: "opencode" })
    assert.deepEqual(reply, {
        id: "i3",
        ok: false,
        payload: { error: { code: "no_env" } },
    })
    assert.deepEqual(names(calls), [], "no list and no create without a local key")
    assertClean(reply, lines, ["env-secret-value"])
})

test("credential.install: a label outside the managed set is foreign_label and never touches the client", async (t) => {
    setEnv(t, "GITHUB_TOKEN", "gh-secret-value")
    setEnv(t, `${KEY}_BACKUP`, "backup-secret-value")
    const { handlers, calls, lines } = build()

    let reply
    for (const label of ["GITHUB_TOKEN", `${KEY}_BACKUP`, ""]) {
        reply = await run(handlers, "credential.install", { id: "i3b", label, integrationID: "opencode" })
        assert.deepEqual(reply, { id: "i3b", ok: false, payload: { error: { code: "foreign_label" } } })
    }
    assert.deepEqual(names(calls), [], "a foreign label must never reach list, create or activate")
    assertClean(reply, lines, ["gh-secret-value", "backup-secret-value"])
})

test("credential.install: a create that succeeds but an activate that rejects is activate_failed", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({
        createResult: { data: { id: "cred_2" } },
        activateError: new Error("activate refused env-secret-value"),
    })

    const reply = await run(handlers, "credential.install", { id: "i4", label: KEY, integrationID: "opencode" })
    assert.deepEqual(reply, {
        id: "i4",
        ok: false,
        payload: { error: { code: "activate_failed", credentialID: "cred_2" } },
    })
    assert.deepEqual(names(calls), ["list", "create", "activate"])
    assertClean(reply, lines, ["env-secret-value", "stored-secret-value"])
})

test("credential.install: a resolved adapter {error} on activate is activate_failed too", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({
        createResult: { data: { id: "cred_2" } },
        activateResult: { error: { message: "credential.activate unavailable (v2 ctx)" } },
    })

    const reply = await run(handlers, "credential.install", { id: "i5", label: KEY, integrationID: "opencode" })
    assert.deepEqual(reply, {
        id: "i5",
        ok: false,
        payload: { error: { code: "activate_failed", credentialID: "cred_2" } },
    })
    assert.deepEqual(names(calls), ["list", "create", "activate"])
    assertClean(reply, lines, ["env-secret-value"])
})

test("credential.install: a rejected create is call_failed and scrubs the environment key", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({
        createError: new Error("profiler rejected env-secret-value"),
    })

    const reply = await run(handlers, "credential.install", { id: "i6", label: KEY, integrationID: "opencode" })
    assert.deepEqual(reply, {
        id: "i6",
        ok: false,
        payload: { error: { code: "call_failed", message: "profiler rejected [redacted]" } },
    })
    assert.deepEqual(names(calls), ["list", "create"])
    assertClean(reply, lines, ["env-secret-value"])
})

test("session.fork: maps the fork id and forwards before only when present", async () => {
    const { handlers, calls, lines } = build({ forkResult: { data: { id: "ses_fork" } } })

    const first = await run(handlers, "session.fork", { id: "f1", sessionID: "ses_parent", before: "msg_1" })
    assert.deepEqual(first, { id: "f1", ok: true, payload: { sessionID: "ses_fork" } })
    assert.deepEqual(calls[0], { method: "fork", input: { sessionID: "ses_parent", before: "msg_1" } })

    const second = await run(handlers, "session.fork", { id: "f2", sessionID: "ses_parent" })
    assert.deepEqual(second, { id: "f2", ok: true, payload: { sessionID: "ses_fork" } })
    assert.deepEqual(calls[1], { method: "fork", input: { sessionID: "ses_parent" } })
    assertClean(first, lines, [])
    assertClean(second, lines, [])
})

test("session.prompt: forwards sessionID/text and answers ok", async () => {
    const { handlers, calls, lines } = build()

    const reply = await run(handlers, "session.prompt", { id: "p1", sessionID: "ses_1", text: "hello" })
    assert.deepEqual(reply, { id: "p1", ok: true, payload: {} })
    assert.deepEqual(calls, [{ method: "prompt", input: { sessionID: "ses_1", text: "hello" } }])
    assertClean(reply, lines, [])
})

test("session.fork and session.prompt: adapter rejections are call_failed and never throw", async () => {
    const forked = build({ forkError: new Error("fork unavailable") })
    const forkReply = await run(forked.handlers, "session.fork", { id: "f3", sessionID: "ses_parent" })
    assert.deepEqual(forkReply, {
        id: "f3",
        ok: false,
        payload: { error: { code: "call_failed", message: "fork unavailable" } },
    })

    const prompted = build({ promptError: new Error("prompt unavailable") })
    const promptReply = await run(prompted.handlers, "session.prompt", { id: "p2", sessionID: "ses_1", text: "hi" })
    assert.deepEqual(promptReply, {
        id: "p2",
        ok: false,
        payload: { error: { code: "call_failed", message: "prompt unavailable" } },
    })
    assertClean(forkReply, forked.lines, [])
    assertClean(promptReply, prompted.lines, [])
})

test("a throwing reply never escapes a handler", async () => {
    const { handlers } = build()
    await handlers["session.prompt"]({ id: "p3", sessionID: "ses_1", text: "hi" }, () => {
        throw new Error("dead socket")
    })
})

test("the generic catch scrubs a managed value the adapter echoed", async (t) => {
    // `session.fork` has no catch of its own, so this rejection reaches the
    // handler-wide fallback — the second path that once forwarded raw text.
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({ forkError: new Error("fork refused for env-secret-value") })

    const reply = await run(handlers, "session.fork", { id: "f4", sessionID: "ses_1" })
    assert.deepEqual(reply, {
        id: "f4",
        ok: false,
        payload: { error: { code: "call_failed", message: "fork refused for [redacted]" } },
    })
    assert.deepEqual(names(calls), ["fork"])
    assertClean(reply, lines, ["env-secret-value"])
})

test("an ordinary adapter message is passed through unchanged on both scrub paths", async (t) => {
    setEnv(t, KEY, "env-secret-value")
    // An empty managed value must never become a match: `""` would rewrite
    // every position of the message.
    setEnv(t, KEY_1, "")

    const removed = build({ listError: new Error("bridge down") })
    const removeReply = await run(removed.handlers, "credential.remove", { id: "r9" })
    assert.equal(removeReply.payload.error.message, "bridge down")

    const forked = build({ forkError: new Error("fork unavailable") })
    const forkReply = await run(forked.handlers, "session.fork", { id: "f5", sessionID: "ses_1" })
    assert.equal(forkReply.payload.error.message, "fork unavailable")
})

test("registerTuiControl registers all six channels on the shared onPush registry", () => {
    const { client } = fakeClient()
    const { log } = fakeLog()
    const handlers = registerTuiControl({ client, tabs: {}, data: {}, log })

    assert.deepEqual(Object.keys(handlers).sort(), [
        "credential.install",
        "credential.remove",
        "session.fork",
        "session.prompt",
        "tabs.close",
        "tabs.fork",
    ])
    assert.throws(() => registerTuiControl({ client }), /already has a handler/)
})

test("credential.install: a hung adapter call is bounded and does not wedge the queue", async (t) => {
    // The brain waits 5 s for a reply, and installs are serialised, so one
    // adapter call that never settles would block every later install for the
    // life of the process. The budget must cut the first install loose and
    // leave the second one free to run.
    setEnv(t, KEY, "env-secret-value")
    const { handlers, calls, lines } = build({ installBudgetMs: 25, listHangsOnce: true })

    const first = await run(handlers, "credential.install", {
        id: "i3a",
        label: KEY,
        integrationID: "opencode",
        value: "wire-one",
    })
    assert.equal(first.ok, false)
    assert.equal(first.payload.error.code, "call_failed")
    assert.match(first.payload.error.message, /install budget/)

    const second = await run(handlers, "credential.install", {
        id: "i3b",
        label: KEY,
        integrationID: "opencode",
        value: "wire-two",
    })
    assert.equal(second.ok, true, "the second install must not queue behind the hung one")
    assert.deepEqual(second.payload.credential, { id: "cred_new", label: KEY })
    assert.deepEqual(names(calls), ["list", "list", "create", "activate"])
    assertClean(first, lines, ["wire-one", "wire-two"])
    assertClean(second, lines, ["wire-one", "wire-two"])
})

// ── rotation: the next managed slot on every reconnect ────────────────

test("rotateToNextCredential activates the slot after the active one", async () => {
    const { client, calls } = fakeClient({
        entries: [
            entry({ id: "cred_0", label: KEY, active: true }),
            entry({ id: "cred_1", label: KEY_1, active: false }),
            entry({ id: "cred_2", label: "OPENCODE_API_KEY_2", active: false }),
        ],
    })

    assert.equal(await rotateToNextCredential(client, fakeLog().log), KEY_1)
    assert.deepEqual(names(calls), ["list", "activate"])
    assert.deepEqual(calls[1].input, { credentialID: "cred_1" })
})

test("rotateToNextCredential wraps from the last slot back to the first", async () => {
    const { client, calls } = fakeClient({
        entries: [
            entry({ id: "cred_0", label: KEY, active: false }),
            entry({ id: "cred_1", label: KEY_1, active: false }),
            entry({ id: "cred_2", label: "OPENCODE_API_KEY_2", active: true }),
        ],
    })

    assert.equal(await rotateToNextCredential(client, fakeLog().log), KEY)
    assert.deepEqual(calls[1].input, { credentialID: "cred_0" })
})

test("rotateToNextCredential starts at the first slot when nothing managed is active", async () => {
    const { client, calls } = fakeClient({
        entries: [entry({ id: "cred_1", label: KEY_1 }), entry({ id: "cred_0", label: KEY })],
    })

    assert.equal(await rotateToNextCredential(client, fakeLog().log), KEY)
    assert.deepEqual(calls[1].input, { credentialID: "cred_0" })
})

test("rotateToNextCredential ignores another integration and an unmanaged label", async () => {
    const { client, calls } = fakeClient({
        entries: [
            entry({ id: "cred_tav", label: "Tavily", integrationID: "tavily", active: true }),
            entry({ id: "cred_x", label: "OPENCODE_API_KEY_BACKUP", active: true }),
            entry({ id: "cred_0", label: KEY, active: true }),
            entry({ id: "cred_1", label: KEY_1, active: false }),
        ],
    })

    assert.equal(await rotateToNextCredential(client, fakeLog().log), KEY_1)
    assert.deepEqual(calls[1].input, { credentialID: "cred_1" })
})

test("rotateToNextCredential does nothing when only one slot is stored", async () => {
    const { client, calls } = fakeClient({ entries: [entry({ id: "cred_0", label: KEY, active: true })] })

    assert.equal(await rotateToNextCredential(client, fakeLog().log), null)
    assert.deepEqual(names(calls), ["list"])
})

test("rotateToNextCredential never throws on a listing or activation failure", async () => {
    const { lines, log } = fakeLog()
    const broken = fakeClient({ listError: new Error("bridge down for stored-secret-value") })

    assert.equal(await rotateToNextCredential(broken.client, log), null)
    assertClean({}, lines, ["stored-secret-value"])

    const refused = fakeClient({
        entries: [entry({ id: "cred_0", label: KEY, active: true }), entry({ id: "cred_1", label: KEY_1 })],
        activateError: new Error("activation refused"),
    })
    assert.equal(await rotateToNextCredential(refused.client, log), null)
    assert.ok(lines.some((line) => line.includes("rotation: failed")), "the failure is logged")
})

test("rotateToNextCredential logs the label only, never a key", async () => {
    const { client } = fakeClient({
        entries: [
            entry({ id: "cred_0", label: KEY, active: true, value: { type: "key", key: "secret-zero" } }),
            entry({ id: "cred_1", label: KEY_1, active: false, value: { type: "key", key: "secret-one" } }),
        ],
    })
    const { lines, log } = fakeLog()

    assert.equal(await rotateToNextCredential(client, log), KEY_1)
    assert.ok(lines.some((line) => line.includes(KEY_1)))
    assertClean({}, lines, ["secret-zero", "secret-one"])
})
