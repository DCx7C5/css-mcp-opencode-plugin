/**
 * TUI control consumers — quota-credential cycling, session control and
 * whole-strip tab forking.
 *
 * These channels run in the TUI plugin process: it owns the credential store
 * and the only client, so credential install/remove must be answered here, and
 * it owns a tab strip, so `tabs.fork` and `tabs.close` are answered here too.
 * `credential.install` takes the key from the request body when the css-mcp
 * brain supplies one (the server reads OPENCODE_API_KEY + _1.._5 from its own
 * config, so the value travels over the local plugin socket), and falls back to
 * `process.env[label]` in the TUI process; the install path reuses the entry
 * whose stored key matches and otherwise creates one, activates it and removes
 * the older copies. `credential.remove` discovers its target from
 * the adapter listing and never accepts an id or a label from the request.
 *
 * `rotateToNextCredential` is the manual side of the same store: the
 * `credential.rotate` push-channel handler invokes it on demand, so a connect
 * (the bridge's reconnect hook) never switches credentials by itself. After
 * activating a slot it probes the opencode integration status and rolls forward
 * past a slot the console plugin flagged `needs_auth`, so a dead slot is never
 * reported as the usable one.
 *
 * The module deliberately imports no runtime-only package — `onPush` comes
 * from the shared transport — so `node --test` can drive every branch with a
 * fake client and a fake environment.
 *
 * Secrets: a credential value enters this module only from the request body or
 * `process.env[label]` (install) or an adapter listing (remove). It is never
 * copied into a reply, a log line or an error message; credential replies are
 * rebuilt from `id`/`label`/`integrationID`, so an adapter's `value` can never
 * ride along. Adapter error messages are scrubbed of every secret this module
 * knows at the point of the failure.
 */
import { onPush } from "./transport.js"

/**
 * The last tab any published strip reported as focused, from the most recent
 * `tabs` tick. The publisher feeds it continuously (module state, not a wire
 * field), so it still names the tab the user was looking at when an incident
 * restarted the server — even when the restarted strip comes back with a
 * different `active` flag, and even when the user's tab is one the cycle
 * refuses to fork (a skipped subagent tab, a lineage source, a failed open).
 * It lives here, in the plugin process, not in the server: the server is what
 * an incident restarts, so this is the only record that outlives it.
 * `tabs.fork` snapshots it ONCE, before it mutates anything, because a publish
 * landing between two `await`s above would otherwise overwrite it with a tab
 * the cycle had just opened (row 3432).
 */
let lastFocusedSessionID = ""

/**
 * Record the session id a published strip reported as focused.
 *
 * A blank or non-string id is ignored, so an empty strip or a draft tab never
 * erases the last real focus — the memory is the fallback when the live strip
 * cannot answer.
 * @param {unknown} sessionID
 */
export function noteFocusedTab(sessionID) {
    if (typeof sessionID !== "string") return
    const id = sessionID.trim()
    if (id) lastFocusedSessionID = id
}

/** Forget the remembered focus (test isolation only). */
export function resetFocusedTab() {
    lastFocusedSessionID = ""
}


/** The base names whose values may be installed from the TUI environment. */
const KEY_BASES = ["OPENCODE_API_TOKEN", "OPENCODE_API_KEY"]

const OPENCODE_INTEGRATION = "opencode"

/**
 * True for a managed label: a base name, or a base name with a numeric suffix
 * (`OPENCODE_API_KEY_2`). A non-numeric suffix (`OPENCODE_API_TOKEN_BACKUP`)
 * is not managed — it is not a rotation slot.
 * @param {unknown} label
 */
function isManagedLabel(label) {
    if (typeof label !== "string" || !label) return false
    for (const base of KEY_BASES) {
        if (label === base) return true
        if (!label.startsWith(`${base}_`)) continue
        const suffix = label.slice(base.length + 1)
        if (suffix.length > 0 && /^[0-9]+$/.test(suffix)) return true
    }
    return false
}

/**
 * Every managed label this process's environment can install, in the order the
 * brain rotates through them: each base first, then its numbered variants in
 * ascending numeric order.
 *
 * Deduped by VALUE: two labels holding the same key are one credential, so a
 * "rotation" between them would reinstall the same token. Values are compared
 * here and never returned — only names leave this function, and only names are
 * ever placed in a reply.
 *
 * @returns {string[]}
 */
export function availableCredentialLabels() {
    const seen = new Set()
    const labels = []
    for (const base of KEY_BASES) {
        const numbered = []
        for (const name of Object.keys(process.env)) {
            if (!name.startsWith(`${base}_`)) continue
            const suffix = name.slice(base.length + 1)
            if (!/^[0-9]+$/.test(suffix)) continue
            numbered.push([Number(suffix), name])
        }
        numbered.sort((left, right) => left[0] - right[0])
        const candidates = [base, ...numbered.map(([, name]) => name)]
        for (const label of candidates) {
            const value = process.env[label]
            if (typeof value !== "string" || value.length === 0) continue
            if (seen.has(value)) continue
            seen.add(value)
            labels.push(label)
        }
    }
    return labels
}

/** @param {unknown} value */
const isObject = (value) => typeof value === "object" && value !== null

/** @param {object} payload */
const success = (payload) => ({ ok: true, payload })

/**
 * @param {string} code
 * @param {Record<string, unknown>} [detail] merged into `error`
 * @param {Record<string, unknown>} [extra] merged into the reply payload
 */
const failure = (code, detail = {}, extra = {}) => ({
    ok: false,
    payload: { error: { code, ...detail }, ...extra },
})

/** @param {unknown} error */
function messageOf(error) {
    if (typeof error === "string" && error) return error
    if (isObject(error) && typeof error.message === "string" && error.message) return error.message
    return "adapter call failed"
}

/**
 * Replace every known secret in an adapter message. A client is free to echo
 * whatever it was given; this module must not forward that echo.
 * @param {unknown} error
 * @param {string[]} secrets
 */
function sanitize(error, secrets) {
    let text = messageOf(error)
    for (const secret of secrets) {
        if (typeof secret === "string" && secret.length > 0) text = text.split(secret).join("[redacted]")
    }
    return text
}

/**
 * Await one adapter call and turn the v2 adapter's resolved `{error}` shape
 * into a rejection, so a caller has a single failure path.
 * @param {() => Promise<unknown>} operation
 */
async function call(operation) {
    const result = await operation()
    if (isObject(result) && result.error) throw new Error(messageOf(result.error))
    return result
}

/** @param {unknown} result */
function listedEntries(result) {
    if (Array.isArray(result)) return result
    if (isObject(result) && Array.isArray(result.data)) return result.data
    return []
}

/**
 * Every credential value the listing exposed, for message scrubbing only.
 * @param {unknown[]} entries
 * @returns {string[]}
 */
function credentialSecrets(entries) {
    const secrets = []
    for (const entry of entries) {
        const value = isObject(entry) ? entry.value : null
        if (typeof value === "string") secrets.push(value)
        else if (isObject(value) && typeof value.key === "string") secrets.push(value.key)
    }
    return secrets
}

/**
 * The key a listing entry exposes, or `null` when the adapter does not publish
 * the stored value.
 *
 * The install path compares this against the key it is about to store: an
 * entry whose stored key cannot be proven equal is REPLACED, never activated,
 * because activating it would silently keep an older token under the same
 * label. The two shapes are the ones `credentialSecrets` already reads.
 *
 * @param {unknown} entry
 * @returns {string | null}
 */
function storedCredentialKey(entry) {
    const value = isObject(entry) ? entry.value : null
    if (typeof value === "string") return value
    if (isObject(value) && typeof value.key === "string") return value.key
    return null
}

/**
 * Every managed credential value this process's environment holds, for message
 * scrubbing only.
 *
 * The set that can scrub a message when the adapter listing is unavailable:
 * `credentialSecrets` needs the entries, and a failed `credential.list()` has
 * none. Empty values are dropped — `""` would match every position — and only
 * `isManagedLabel` names are read, so an unrelated variable is never treated as
 * a secret (and never leaks by being echoed as one).
 *
 * @returns {string[]}
 */
function environmentSecrets() {
    const secrets = []
    for (const label of Object.keys(process.env)) {
        if (!isManagedLabel(label)) continue
        const value = process.env[label]
        if (typeof value === "string" && value.length > 0) secrets.push(value)
    }
    return secrets
}

/** @param {unknown} created */
function createdId(created) {
    if (!isObject(created)) return null
    const direct = typeof created.id === "string" && created.id ? created.id : null
    if (direct) return direct
    const wrapped = isObject(created.data) ? created.data.id : null
    return typeof wrapped === "string" && wrapped ? wrapped : null
}

/** @param {unknown} result */
function forkedSessionId(result) {
    for (const candidate of [result, isObject(result) ? result.data : null]) {
        if (!isObject(candidate)) continue
        if (typeof candidate.id === "string" && candidate.id) return candidate.id
        if (typeof candidate.sessionID === "string" && candidate.sessionID) return candidate.sessionID
    }
    return null
}

const isActiveOpencode = (entry) =>
    isObject(entry) && entry.active === true && entry.integrationID === OPENCODE_INTEGRATION

/**
 * Remove the single active opencode credential.
 *
 * The request body is deliberately ignored: the Python caller pushes `{}` and
 * names no id and no label, because only the adapter listing knows which
 * credential is active and only this process knows which labels it can
 * re-provision from the local environment. Listing therefore decides the
 * target, so a retry after a lost reply can never delete something the brain
 * never saw.
 *
 * The guards are ordered before any mutation: a foreign active identity, an
 * ambiguous opencode set or a label this side cannot manage leave every
 * credential untouched by the removal channel. The caller may still install a
 * managed label afterwards — this side's contract covers the removal only, not
 * what the brain does next. Zero active entries is the normal state of a
 * retried command whose first reply was lost, so the reply carries the (empty)
 * `activeOpenCodeIds` snapshot for the brain to reconcile.
 *
 * Every reply — success or refusal — also carries `availableLabels`: the
 * managed labels this TUI process can install, deduped by value. This process
 * is the only one holding the keys, so it is the only correct source for the
 * brain's rotation pool; the names are safe to send, the values never are.
 *
 * @param {object} client
 * @param {(message: string) => void} debug
 */
async function removeCredential(client, debug) {
    const availableLabels = availableCredentialLabels()
    let entries
    try {
        entries = listedEntries(
            await beforeDeadline(call(() => client.credential.list()), Date.now() + INSTALL_BUDGET_MS),
        )
    } catch (error) {
        // The listing is the only source of stored values, so a failed listing
        // has no scrub set: the environment's managed values are the ones this
        // process could have handed the adapter, and they are enough to scrub.
        return failure("call_failed", { message: sanitize(error, environmentSecrets()) }, { availableLabels })
    }
    const secrets = credentialSecrets(entries)
    const active = entries.filter((entry) => isObject(entry) && entry.active === true)
    const opencodeActive = active.filter(isActiveOpencode)

    if (active.length === 0) {
        debug("credential.remove: no active credential")
        return failure("no_active", {}, { activeOpenCodeIds: [], availableLabels })
    }
    if (opencodeActive.length === 0) {
        debug("credential.remove: active credential belongs to another integration")
        return failure("foreign_integration", {}, { availableLabels })
    }
    if (opencodeActive.length > 1) {
        debug(`credential.remove: ambiguous active opencode credentials count=${opencodeActive.length}`)
        return failure("ambiguous_active", {}, { availableLabels })
    }

    const target = opencodeActive[0]
    const label = typeof target.label === "string" ? target.label : ""
    if (!isManagedLabel(label)) {
        debug("credential.remove: the active label is outside the managed set")
        return failure("foreign_label", {}, { availableLabels })
    }
    const key = typeof process.env[label] === "string" ? process.env[label] : ""
    if (!key) {
        debug("credential.remove: the active label has no value in the TUI environment")
        return failure("no_env", {}, { availableLabels })
    }

    try {
        await call(() => client.credential.remove({ credentialID: target.id }))
    } catch (error) {
        return failure("call_failed", { message: sanitize(error, secrets) }, { availableLabels })
    }

    debug(`credential.remove: removed credentialID=${String(target.id)}`)
    return success({
        credential: { id: target.id, label, integrationID: target.integrationID },
        availableLabels,
    })
}

/**
 * Install-budget ceiling for one whole install (guards, listing, create,
 * activate and sweep together).
 *
 * The brain waits only `_PLUGIN_REPLY_TIMEOUT` (5 s) for a plugin reply, and
 * installs are serialised, so a single adapter call that never settles would
 * wedge the channel for the process lifetime: every later install — including
 * the brain's retry — would queue behind it and time out. Every adapter call is
 * therefore raced against one absolute deadline derived from this budget.
 *
 * The deadline starts when the ATTEMPT starts, not when the request arrives:
 * time spent waiting behind another install is not charged to this one, so a
 * retry that queued behind a hung install still gets its whole budget instead
 * of starting with an already-expired clock.
 */
const INSTALL_BUDGET_MS = 4000

/**
 * Resolve *promise*, or reject once *deadline* (epoch milliseconds) passes.
 *
 * The abandoned call keeps its handler attached, so a late settlement is
 * swallowed rather than surfacing as an unhandled rejection; the deadline is
 * what bounds the queue, never a race that lets the next install start while
 * the previous one's adapter call can still mutate the store.
 *
 * @param {Promise<unknown>} promise
 * @param {number} deadline
 * @returns {Promise<unknown>}
 */
function beforeDeadline(promise, deadline) {
    const remaining = Math.max(0, deadline - Date.now())
    let timer
    const expired = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("adapter call exceeded the install budget")), remaining)
    })
    return Promise.race([promise, expired]).finally(() => clearTimeout(timer))
}

/**
 * Remove every same-label copy whose stored key is not the key just installed.
 *
 * Runs on both install branches. Comparing keys is what makes a refused sweep
 * recoverable: the next attempt reuses the live credential and retries the
 * removal, instead of reporting success and forgetting the stale copy. An entry
 * whose stored key the adapter does not publish cannot be proven equal, so it
 * is removed too. Ids are deduped — a listing that repeats a row must not issue
 * two removes for one credential. Removal happens after activation, so the
 * store is never left with zero active credentials, and a refused removal is
 * reported, never fatal: the install already succeeded.
 *
 * @param {object} client
 * @param {object[]} candidates
 * @param {string} keepId
 * @param {string} key
 * @param {number} deadline
 * @returns {Promise<{ replaced: number, stale: string[] }>}
 */
async function sweepStaleCredentials(client, candidates, keepId, key, deadline) {
    const staleIds = [
        ...new Set(
            candidates
                .filter((entry) => entry.id !== keepId && storedCredentialKey(entry) !== key)
                .map((entry) => entry.id),
        ),
    ]
    const stale = []
    for (const staleId of staleIds) {
        try {
            await beforeDeadline(call(() => client.credential.remove({ credentialID: staleId })), deadline)
        } catch {
            stale.push(staleId)
        }
    }
    return { replaced: staleIds.length - stale.length, stale }
}

/**
 * One credential-store mutation at a time in this process.
 *
 * The brain retries an install whose reply timed out, so two calls can overlap;
 * interleaved listings would let one call's sweep remove the credential the
 * other just created. Serialising the whole handler — guards included — makes
 * the second call see the first call's result instead of racing it. Rotation
 * joins the same queue: a reconnect that fires during an install must wait for
 * that install's create→activate→sweep to settle, or the two activate calls
 * race and the last one wins while the install still replies `success`.
 *
 * The queue is module state, i.e. one per opencode process: two processes
 * sharing one credential store are not coordinated, so a sweep can only compare
 * the keys its own listing exposes.
 */
let storeQueue = Promise.resolve()

/**
 * Run one store operation after every previously queued one.
 *
 * A rejected operation settles the chain instead of poisoning it, so one failed
 * rotation never blocks the installs behind it.
 *
 * @template T
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
function enqueueStoreOperation(operation) {
    const result = storeQueue.then(operation, operation)
    storeQueue = result.then(
        () => undefined,
        () => undefined,
    )
    return result
}

/**
 * Install (or reuse) the credential for one label.
 *
 * The label must be a managed one (`isManagedLabel`): a reply naming any other
 * environment variable is refused `foreign_label` before the value is read, so
 * the install path enforces the same invariant as `credential.remove`. The
 * integration must be the opencode one, matching the removal channel's scope.
 *
 * Idempotent: a retry after a lost reply lists first and activates the entry
 * that already carries the same label/integration AND the same key, so a
 * second copy is never created. An entry whose stored key differs from — or
 * cannot be compared with — the key about to be stored is REPLACED (create,
 * activate, then remove the older copies), on the reuse branch too: the
 * rotation exists to install the new token under the label, and activating —
 * or keeping — an old entry would silently keep an exhausted key in use. The
 * key is taken from the request body when the brain supplies one (the css-mcp
 * server reads OPENCODE_API_KEY + _1.._5 from its own config), and otherwise
 * from the local environment: `process.env[label]`. Both are treated as
 * secrets — never echoed in a reply, a log line or an error message.
 *
 * The install budget starts when this attempt starts — at dequeue, not at
 * enqueue — so a retry that waited behind a hung install is not handed an
 * already-expired clock (`beforeDeadline` clamps an expired budget to 0).
 *
 * @param {object} client
 * @param {object} body
 * @param {(message: string) => void} debug
 * @param {number} [budgetMs]
 */
async function installCredential(client, body, debug, budgetMs = INSTALL_BUDGET_MS) {
    return enqueueStoreOperation(() => installCredentialOnce(client, body, debug, budgetMs))
}

/**
 * One install attempt, already holding the store queue. The budget clock
 * starts here, at the hand-over, so queue wait is never charged to the attempt.
 *
 * @param {object} client
 * @param {object} body
 * @param {(message: string) => void} debug
 * @param {number} budgetMs
 */
async function installCredentialOnce(client, body, debug, budgetMs) {
    const deadline = Date.now() + budgetMs
    const label = typeof body?.label === "string" ? body.label : ""
    const requestedIntegration =
        typeof body?.integrationID === "string" && body.integrationID ? body.integrationID : OPENCODE_INTEGRATION
    if (!isManagedLabel(label)) {
        debug("credential.install: label is outside the managed set")
        return failure("foreign_label")
    }
    if (requestedIntegration !== OPENCODE_INTEGRATION) {
        debug("credential.install: integrationID is not the opencode integration")
        return failure("foreign_integration")
    }
    const integrationID = OPENCODE_INTEGRATION
    const supplied = typeof body?.value === "string" ? body.value : ""
    const fromEnv = typeof process.env[label] === "string" ? process.env[label] : ""
    const key = supplied || fromEnv
    if (!key) {
        debug("credential.install: label has no value in the request or the TUI environment")
        return failure("no_env")
    }
    const secrets = [key]

    let entries
    try {
        entries = listedEntries(await beforeDeadline(call(() => client.credential.list()), deadline))
    } catch (error) {
        // The listing is the only source of stored values, so a failed listing
        // is scrubbed with the environment's managed values as well — the same
        // set `credential.remove` uses on this path.
        return failure("call_failed", { message: sanitize(error, [...secrets, ...environmentSecrets()]) })
    }
    const adapterSecrets = [...secrets, ...credentialSecrets(entries)]

    const sameLabel = entries.filter(
        (entry) =>
            isObject(entry) &&
            entry.label === label &&
            entry.integrationID === integrationID &&
            typeof entry.id === "string" &&
            entry.id.length > 0,
    )
    // Reuse only when the stored key is provably the one about to be installed.
    // A retry after a lost reply carries the same key, so it still reuses; a
    // newer token under an old label must never be silently discarded.
    const existing = sameLabel.find((entry) => storedCredentialKey(entry) === key)
    if (existing) {
        try {
            await beforeDeadline(call(() => client.credential.activate({ credentialID: existing.id })), deadline)
        } catch {
            return failure("activate_failed", { credentialID: existing.id })
        }
        const swept = await sweepStaleCredentials(client, sameLabel, existing.id, key, deadline)
        debug(`credential.install: reused credentialID=${existing.id} replaced=${swept.replaced}`)
        return success({
            credential: { id: existing.id, label },
            reused: true,
            ...(swept.replaced > 0 ? { replaced: swept.replaced } : {}),
            ...(swept.stale.length > 0 ? { stale: swept.stale } : {}),
        })
    }

    let created
    try {
        created = await beforeDeadline(
            call(() => client.credential.create({ integrationID, label, value: { type: "key", key } })),
            deadline,
        )
    } catch (error) {
        return failure("call_failed", { message: sanitize(error, adapterSecrets) })
    }
    const credentialID = createdId(created)
    if (!credentialID) {
        return failure("call_failed", { message: "credential.create returned no credential id" })
    }

    try {
        await beforeDeadline(call(() => client.credential.activate({ credentialID })), deadline)
    } catch {
        return failure("activate_failed", { credentialID })
    }

    // The new credential is active; older copies under the same label are
    // removed so a rotation never leaves expired tokens behind.
    const swept = await sweepStaleCredentials(client, sameLabel, credentialID, key, deadline)
    debug(`credential.install: created credentialID=${credentialID} replaced=${swept.replaced}`)
    return success({
        credential: { id: credentialID, label },
        ...(swept.replaced > 0 ? { replaced: swept.replaced } : {}),
        ...(swept.stale.length > 0 ? { stale: swept.stale } : {}),
    })
}

/**
 * Rotation order for managed labels: each base first, then its numbered
 * variants ascending, TOKEN before KEY — the same order the brain walks its
 * own pool in.
 *
 * @param {string[]} labels
 * @returns {string[]}
 */
function managedOrder(labels) {
    const rank = (label) => {
        for (const [index, base] of KEY_BASES.entries()) {
            if (label === base) return index * 100000
            if (!label.startsWith(`${base}_`)) continue
            const suffix = Number(label.slice(base.length + 1))
            if (Number.isFinite(suffix)) return index * 100000 + suffix
        }
        return Number.MAX_SAFE_INTEGER
    }
    return [...labels].sort((left, right) => rank(left) - rank(right) || left.localeCompare(right))
}

/**
 * How long a just-activated slot gets to be flagged `needs_auth` by the
 * opencode console plugin before the settle window closes.
 *
 * The console plugin's provider-config fetch is asynchronous and the measured
 * SignedOut flag lag after activation was ~180 ms, so a healthy reply is only
 * trusted after this window passes.
 */
const ROTATION_PROBE_SETTLE_MS = 250

/** How often the post-activation probe re-reads the integration status. */
const ROTATION_PROBE_POLL_MS = 50

/**
 * The connections in an `integration.get` reply, or `null` when the reply is
 * not an integration envelope this probe can read.
 *
 * @param {unknown} result
 * @returns {unknown[] | null}
 */
function integrationConnections(result) {
    const info = isObject(result) && isObject(result.data) ? result.data : result
    if (!isObject(info) || !Array.isArray(info.connections)) return null
    return info.connections
}

/**
 * Check whether the just-activated credential was flagged unusable.
 *
 * The opencode console plugin marks the active credential's connection with
 * `{ status: "needs_auth" }` when the provider-config fetch is refused
 * (`SignedOut`, or SSO required) and deletes that entry after a successful
 * fetch. The integration service merges the status map onto `integration.get`
 * connections per credential id, so this probe reads
 * `client.integration.get({ integrationID: "opencode" })` and inspects only the
 * connection carrying the activated credential id — never a credential value
 * and never another connection's status. The flag lands asynchronously after
 * activation, so a reply without it is accepted only after the settle window;
 * an explicit `needs_auth` ends the probe immediately.
 *
 * The whole probe is bounded by *deadline*. A missing `integration.get`
 * surface, an unreadable reply or a failed probe returns `usable: true` with an
 * `unverified` reason instead of inventing a verdict, so an adapter that cannot
 * answer never blocks a rotation past its budget.
 *
 * @param {object} client
 * @param {string} credentialID
 * @param {number} deadline
 * @param {number} settleMs
 * @returns {Promise<{ usable: boolean, unverified?: string }>}
 */
async function probeRotatedCredential(client, credentialID, deadline, settleMs) {
    const integration = isObject(client) ? client.integration : null
    if (!isObject(integration) || typeof integration.get !== "function") {
        return { usable: true, unverified: "unavailable" }
    }
    const settleUntil = Math.min(deadline, Date.now() + Math.max(0, settleMs))
    for (;;) {
        if (Date.now() >= deadline) return { usable: true, unverified: "budget" }
        let result
        try {
            result = await beforeDeadline(
                call(() => integration.get({ integrationID: OPENCODE_INTEGRATION })),
                deadline,
            )
        } catch (error) {
            return { usable: true, unverified: error?.name ?? "Error" }
        }
        const connections = integrationConnections(result)
        if (connections === null) return { usable: true, unverified: "unreadable" }
        const match = connections.find(
            (item) => isObject(item) && item.type === "credential" && item.id === credentialID,
        )
        if (isObject(match) && isObject(match.status) && match.status.status === "needs_auth") {
            return { usable: false }
        }
        const now = Date.now()
        if (now >= settleUntil || now >= deadline) return { usable: true }
        const waitMs = Math.min(ROTATION_PROBE_POLL_MS, settleUntil - now, deadline - now)
        await new Promise((resolve) => setTimeout(resolve, Math.max(1, waitMs)))
    }
}

/**
 * Activate the managed credential AFTER the one currently active, on demand.
 *
 * The `credential.rotate` push-channel handler calls this; a connect never does
 * (an automatic activation per (re)connect switches the provider/model
 * registry underneath in-flight turns). The order is `managedOrder` (base
 * first, then numbered variants, TOKEN before KEY), it wraps from the last
 * slot back to the first, and it is derived from the STORE listing — not from
 * `process.env` — because the brain installs the values and the TUI process
 * may hold none of them.
 *
 * Only managed labels of the `opencode` integration are candidates, so a
 * Tavily key or an unrelated account is never switched. Nothing here reads a
 * credential value into a reply or a log line: the adapter listing supplies ids
 * and labels, the stored values are comparison identities only, and a label is
 * the only thing logged.
 *
 * Slots are deduped by stored key, not by label: two labels holding the same
 * value are ONE credential (the rule `availableCredentialLabels` applies), so a
 * rotation never re-presents the key that just failed. A label that holds more
 * than one distinct key has a stale copy (`sweepStaleCredentials` leaves one
 * when its removal is refused); the active row is used when there is one, and a
 * slot it cannot tell apart is skipped with a logged reason instead of silently
 * activating an old key.
 *
 * After each activation the slot is probed through `integration.get`
 * (`probeRotatedCredential`): a slot the console plugin flagged `needs_auth`
 * is abandoned and the next slot in rotation order is tried, each stored slot
 * at most once, so a rotation never returns a slot known to be signed out. The
 * probe's settle window (or a test-supplied *probeSettleMs* of `0`) is bounded
 * by the same deadline as the listing and activations.
 *
 * The rotation runs on the same store queue as `credential.install`, so it can
 * never interleave with an install's create→activate→sweep: a reconnect during
 * an install waits for that install to settle, instead of the two activate
 * calls racing with the later one winning while the install still replies
 * `success`. Every leg of the attempt — listing, activations and probes —
 * shares one `INSTALL_BUDGET_MS` deadline from the attempt start, so a rotation
 * that wedges cannot hold the queue — and every later install — open.
 *
 * Failure is contained: a listing, activation or probe error is logged and
 * either falls back explicitly or returns `null`, because a rotation that
 * cannot run must never break the reconnect that triggered it.
 *
 * @param {object} client
 * @param {{ debug?: (message: string) => void } | null | undefined} log
 * @param {number} [probeSettleMs] settle window for the post-activation probe
 * @returns {Promise<string | null>} the label activated and usable, or `null`
 */
export async function rotateToNextCredential(client, log, probeSettleMs = ROTATION_PROBE_SETTLE_MS) {
    const result = await rotateToNextCredentialResult(client, log, probeSettleMs)
    return result.label
}

/**
 * One rotation attempt on the store queue, reporting whether any slot was
 * activated so a caller can tell "nothing touched" from "tried and exhausted".
 *
 * `rotateToNextCredential` returns only `label`; the `credential.rotate`
 * handler uses this result so a `null` after the probe loop activated slots is
 * not reported as `no_rotation`. `activated` turns true once at least one
 * `credential.activate` call resolved (the adapter accepted it), so a `null`
 * with `activated` true means slots were activated and every one probed
 * unusable, or a later leg failed after an activation.
 *
 * @param {object} client
 * @param {{ debug?: (message: string) => void } | null | undefined} log
 * @param {number} [probeSettleMs]
 * @returns {Promise<{ label: string | null, activated: boolean }>}
 */
async function rotateToNextCredentialResult(client, log, probeSettleMs = ROTATION_PROBE_SETTLE_MS) {
    const debug = (message) => {
        try {
            log?.debug?.(`[tui-control] ${message}`)
        } catch {
            // Logging may never break a rotation.
        }
    }
    return enqueueStoreOperation(async () => {
        let activated = false
        try {
            // One deadline for the whole attempt, started after the queue
            // hand-over like an install: the listing, every activation and
            // every probe share the same `INSTALL_BUDGET_MS` ceiling, so a
            // wedged leg cannot hold the shared store queue open.
            const deadline = Date.now() + INSTALL_BUDGET_MS
            const entries = listedEntries(
                await beforeDeadline(call(() => client.credential.list()), deadline),
            )
            const managed = entries.filter(
                (entry) =>
                    isObject(entry) &&
                    entry.integrationID === OPENCODE_INTEGRATION &&
                    isManagedLabel(entry.label) &&
                    typeof entry.id === "string" &&
                    entry.id.length > 0,
            )
            if (managed.length === 0) {
                debug("rotation: no managed credential in the store")
                return { label: null, activated }
            }

            // Two rows are one credential when their published keys are equal.
            // A row whose key is not published can only be told apart by its
            // id. The values are comparison identities only: never logged,
            // never returned.
            const sameCredential = (left, right) => {
                const leftKey = storedCredentialKey(left)
                const rightKey = storedCredentialKey(right)
                if (leftKey === null || rightKey === null) return leftKey === rightKey && left.id === right.id
                return leftKey === rightKey
            }
            // One group per credential, labelled with the first name it is
            // stored under in rotation order. A label can own several groups
            // when it still holds a stale copy.
            const groups = []
            const groupFor = (entry) => groups.find((group) => sameCredential(group.entries[0], entry))
            for (const label of managedOrder([...new Set(managed.map((entry) => entry.label))])) {
                for (const entry of managed) {
                    if (entry.label !== label) continue
                    const group = groupFor(entry)
                    if (group) group.entries.push(entry)
                    else groups.push({ label, entries: [entry] })
                }
            }
            const order = [...new Set(groups.map((group) => group.label))]
            if (order.length < 2) {
                debug(`rotation: only ${order[0]} is stored, nothing to switch to`)
                return { label: null, activated }
            }
            const active = managed.filter((entry) => entry.active === true)
            // An active row may be stored under a non-representative label
            // when two labels share its key; resolve it to the group's label
            // so the next slot is a different credential.
            const currentLabel =
                active.length === 1 ? (groupFor(active[0])?.label ?? active[0].label) : null
            const currentIndex = currentLabel === null ? -1 : order.indexOf(currentLabel)
            // Walk the rotation order from the slot after the current one,
            // wrapping through the current slot last: every stored slot is a
            // candidate at most once, and a slot whose probe reports
            // `needs_auth` is abandoned for the next one instead of being
            // returned as if it were usable.
            for (let offset = 1; offset <= order.length; offset += 1) {
                const nextLabel = order[(currentIndex + offset) % order.length]
                const targetGroups = groups.filter((group) => group.label === nextLabel)
                let target
                if (targetGroups.length === 1) {
                    const rows = targetGroups[0].entries
                    target = rows.find((entry) => entry.active === true) ?? rows[0]
                } else {
                    // Several distinct keys under one label: a stale copy left by a
                    // refused sweep. Only an active row is provably the live one.
                    const activeRows = targetGroups
                        .flatMap((group) => group.entries)
                        .filter((entry) => entry.active === true)
                    if (activeRows.length !== 1) {
                        debug(
                            `rotation: ${nextLabel} holds ${targetGroups.length} distinct credentials `
                                + "and none is active; skipping an ambiguous slot",
                        )
                        return { label: null, activated }
                    }
                    target = activeRows[0]
                }
                if (!target) {
                    debug(`rotation: no stored credential for ${nextLabel}`)
                    continue
                }
                await beforeDeadline(
                    call(() => client.credential.activate({ credentialID: target.id })),
                    deadline,
                )
                activated = true
                const verdict = await probeRotatedCredential(client, target.id, deadline, probeSettleMs)
                if (verdict.usable) {
                    if (verdict.unverified) {
                        debug(`rotation: probe unverified (${verdict.unverified}) for ${nextLabel}`)
                    }
                    debug(`rotation: activated ${nextLabel}`)
                    return { label: nextLabel, activated }
                }
                debug(`rotation: ${nextLabel} is unusable (needs_auth); trying the next slot`)
            }
            debug("rotation: every stored slot is unusable")
            return { label: null, activated }
        } catch (error) {
            debug(`rotation: failed (${error?.name ?? "Error"})`)
            return { label: null, activated }
        }
    })
}

/** Fixed `credential.list` failure message — never an adapter's own text. */
const CREDENTIAL_LIST_FAILED = "credential listing failed"

/**
 * List the credential store for the brain without ever echoing a stored value.
 *
 * The `credential.list` push-channel handler. Each entry is rebuilt from
 * `id`/`label`/`integrationID` and the `active` flag only, so an adapter that
 * returns its full row — value or key included — never has that value copied
 * into the reply. The listing is bounded by `INSTALL_BUDGET_MS` like every
 * other credential-store leg, so a wedged `list()` cannot hold the reply
 * forever. A failed listing answers a FIXED `call_failed` message carrying no
 * adapter text at all: the TUI process may hold none of the managed keys, so
 * there is no scrub set that could be trusted to catch an echoed value. It
 * never throws.
 *
 * @param {object} client
 * @param {(message: string) => void} debug
 */
async function listCredentials(client, debug) {
    let entries
    try {
        const deadline = Date.now() + INSTALL_BUDGET_MS
        entries = listedEntries(await beforeDeadline(call(() => client.credential.list()), deadline))
    } catch {
        debug("credential.list: listing failed")
        return failure("call_failed", { message: CREDENTIAL_LIST_FAILED })
    }
    const credentials = entries
        .filter(isObject)
        .map((entry) => ({
            id: entry.id,
            label: entry.label,
            integrationID: entry.integrationID,
            active: entry.active === true,
        }))
    debug(`credential.list: ${credentials.length} entries`)
    return success({ credentials })
}

/**
 * Rotate to the next managed credential on demand.
 *
 * The `credential.rotate` push-channel handler; the request body is ignored,
 * because only the adapter listing decides the target, exactly like
 * `credential.remove`. The rotation itself is `rotateToNextCredentialResult` —
 * the managed order, key dedupe and `needs_auth` probe — and it never throws.
 * The two failure codes tell the caller whether any slot was activated:
 * `no_rotation` when no slot was activated (fewer than two stored slots, an
 * unreadable listing, or the first activation refused), and
 * `rotation_exhausted` when the loop activated slots and every one probed
 * unusable — so an all-signed-out store never replies "nothing was touched".
 * Only the activated label is returned, never a value.
 *
 * Queue note: the rotation joins the shared store queue (`credential.install`
 * and `rotateToNextCredential`), but `credential.remove` is NOT enqueued, so an
 * explicit rotation during the incident ladder can interleave with a removal.
 *
 * @param {object} client
 * @param {{ debug?: (message: string) => void } | null | undefined} log
 * @param {(message: string) => void} debug
 */
async function rotateCredential(client, log, debug) {
    const { label, activated } = await rotateToNextCredentialResult(client, log)
    if (label === null) {
        if (activated) {
            debug("credential.rotate: activated slots were all unusable (rotation_exhausted)")
            return failure("rotation_exhausted")
        }
        debug("credential.rotate: nothing activated (no_rotation)")
        return failure("no_rotation")
    }
    return success({ label })
}

/** @param {object} client @param {object} body */
async function forkSession(client, body) {
    const sessionID = typeof body?.sessionID === "string" ? body.sessionID : ""
    if (!sessionID) return failure("call_failed", { message: "session.fork: sessionID is required" })

    const params = { sessionID }
    if (body?.before !== undefined) params.before = body.before
    const result = await call(() => client.session.fork(params))
    const forkedID = forkedSessionId(result)
    if (!forkedID) return failure("call_failed", { message: "session.fork returned no session id" })
    return success({ sessionID: forkedID })
}

/** @param {object} client @param {object} body */
async function promptSession(client, body) {
    const sessionID = typeof body?.sessionID === "string" ? body.sessionID : ""
    if (!sessionID) return failure("call_failed", { message: "session.prompt: sessionID is required" })
    await call(() => client.session.prompt({ sessionID, text: body?.text }))
    return success({})
}

/** How often a strip is re-read while waiting for a queued close to land. */
const TAB_CLOSE_POLL_MS = 100

/** When the one close retry is re-issued, measured from the first close. */
const TAB_CLOSE_RETRY_MS = 1000

/**
 * How long a strip gets to apply a queued close before the tab is reported
 * unclosed. A measured cycle (2026-12-03) closed the old tab a few hundred
 * milliseconds after the first call, so the old 150 ms retry window reported a
 * landed close as `step: "close"` and the brain then abandoned a live fork.
 */
const TAB_CLOSE_TIMEOUT_MS = 3000

/**
 * How long a just-opened fork tab gets to appear in `tabs.list()`, and how
 * often it is re-read while waiting.
 *
 * `tabs.open` does NOT add the entry synchronously: the runtime hands the add
 * to its persisted tab store, whose setter commits the new entry only after an
 * awaited disk write (`await FR(...)` then `setStore`). The plugin adapter's
 * `move` resolves the session's root and refuses (`false`) an id whose tab is
 * not already listed, so an immediate `move` after `open` refused for every
 * forked tab in the two measured incidents (5 refusals, 0 successes) even
 * though the primitive reorders correctly once the tab is present. Waiting for
 * the entry to land turns that refusal into the reorder it was meant to be; the
 * budget is generous against a sub-millisecond local write and bounded so a
 * strip that never commits cannot eat the reply budget.
 */
const TAB_OPEN_POLL_MS = 25
const TAB_OPEN_SETTLE_MS = 1000

/**
 * The whole `tabs.fork` reply budget, measured from the cycle's first strip
 * read — one knob for every wait leg, not a per-leg reservation.
 *
 * `tabs.fork` must answer inside the brain's `_FORK_REPLY_TIMEOUT = 60 s`
 * (`src/css_mcp/cli_plugins/opencode/services.py`); 56 s leaves a 4 s margin for
 * the reply path. Both wait legs derive their remaining time from the same
 * `replyDeadline = cycleStartedAt + FORK_REPLY_BUDGET_MS` and spend it against
 * `Date.now()`: pass 2's open-settle wait is `min(TAB_OPEN_SETTLE_MS, deadline −
 * now)` and pass 3's close poll is `min(TAB_CLOSE_TIMEOUT_MS, deadline − now)`.
 * The per-target poles (`TAB_OPEN_SETTLE_MS` = 1 s, `TAB_CLOSE_TIMEOUT_MS` =
 * 3 s) cap one leg; the shared deadline caps their SUM, so a leg that overruns
 * cannot starve the reply — once the deadline passes, each open-settle returns
 * at once and each close is attempted once and reported with the existing
 * `step: "close"` `failed`/`unclosed` entry instead of polled. Without the
 * shared bound, N targets each owning an independent reservation spend up to
 * `1000·N + 3000·N` ms: at N = 20 that is 80 s, past the 60 s reply timeout, so
 * the brain would record `fork="unavailable"`/`forked=0` after this side had
 * already stopped those families and closed some tabs, stranding the resumed
 * work.
 */
const FORK_REPLY_BUDGET_MS = 56000

/** @param {number} ms */
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Wait, bounded, until `sessionID` is listed on the strip.
 *
 * The first read is taken before any wait, so a strip that already lists the
 * tab — every synchronous fake, and a runtime where `open`'s add had already
 * committed — costs no delay at all. A strip that cannot be read answers
 * `false` at once and lets the move report the real reason.
 *
 * @param {object} tabs
 * @param {string} sessionID
 * @param {number} budgetMs
 * @returns {Promise<boolean>}
 */
async function waitForTab(tabs, sessionID, budgetMs) {
    let elapsed = 0
    for (;;) {
        try {
            const list = tabs.list()
            if (Array.isArray(list) && list.some((tab) => tabSessionID(tab) === sessionID)) return true
        } catch {
            return false
        }
        if (elapsed >= budgetMs) return false
        await settle(TAB_OPEN_POLL_MS)
        elapsed += TAB_OPEN_POLL_MS
    }
}

/**
 * The reason the strip still lists a closed id, or `null` when it is gone.
 *
 * The re-read after `close()` is what makes a move provable: a strip that
 * queues the removal — or silently refuses it — still lists the old id, and
 * that tab never moved. A strip that cannot be read at all counts as unclosed
 * for the same reason: an unproven close must never pass a tab off as moved,
 * because the brain would then prompt the fork and abandon the live old tab.
 *
 * @param {object} tabs
 * @param {string} sessionID
 * @returns {string | null}
 */
function closeLeftover(tabs, sessionID) {
    let list
    try {
        list = tabs.list()
    } catch {
        return "the tab strip is unreadable after close"
    }
    if (!Array.isArray(list)) return "the tab strip returned no list after close"
    const listed = list.some((tab) => tabSessionID(tab) === sessionID)
    return listed ? `tab ${sessionID} is still listed after close` : null
}

/**
 * The strip's stored ids as one debug token: the exact values the manager's
 * close lookup compares against, so an id the plugin passed but the strip
 * stores under another value is visible in the log. A strip that cannot be
 * read says so, never throws.
 *
 * @param {object} tabs
 * @returns {string}
 */
function stripIDs(tabs) {
    try {
        const list = tabs.list()
        if (!Array.isArray(list)) return "unreadable"
        return list.map((tab) => tabSessionID(tab) || "<draft>").join(",") || "empty"
    } catch {
        return "unreadable"
    }
}

/**
 * The strip plus the session facts the manager's root resolution reads.
 *
 * `parentID` is what the manager's root walk reads; `fork` is printed beside
 * it so the log distinguishes the tab root from the provider-affinity
 * resolver (`parentID ?? fork?.sessionID ?? id`), which is not the one the
 * strip uses.
 *
 * @param {object} tabs
 * @param {object | null | undefined} data
 * @returns {string}
 */
function describeStrip(tabs, data) {
    try {
        const list = tabs.list()
        if (!Array.isArray(list)) return "strip=unreadable"
        const rows = list.map((tab) => {
            const id = tabSessionID(tab)
            if (!id) return "<draft>"
            let parentID
            let forkID
            try {
                const session = data?.session?.get?.(id)
                parentID = session?.parentID
                forkID = session?.fork?.sessionID
            } catch {
                // The id still gets listed when the session store cannot answer.
            }
            return `${id}(parent=${parentID ?? "-"},fork=${forkID ?? "-"})`
        })
        return `strip=[${rows.join(",")}]`
    } catch {
        return "strip=unreadable"
    }
}

/**
 * Close one old tab and prove it left the strip.
 *
 * `tabs.close(sessionID)` — `context.ui.tabs.close` in the TUI plugin API — is
 * the only close mechanism. It is documented as returning `false` when no tab
 * matched, and there is no second route: the TUI plugin's `client` is an
 * `OpenCodeClient` with no `tui` namespace (measured on `@opencode/client`
 * 2.1.4), so the old `client.tui.executeCommand({ command: "session.tab.close" })`
 * fallback could never run and was removed rather than left as dead code.
 *
 * Its resolution is not proof (a strip may queue the removal, or answer `false`
 * and keep the tab), so the strip is the truth and it is polled: the close is
 * re-read every `TAB_CLOSE_POLL_MS`, re-issued once at `TAB_CLOSE_RETRY_MS`, and
 * the id is reported gone the moment a re-read no longer lists it — up to
 * `TAB_CLOSE_TIMEOUT_MS`. A measured cycle closed the old tab just past the old
 * 150 ms retry window, which reported a landed close as unclosed and made the
 * brain continue a fork beside a still-open old tab. A refusal on an id the
 * strip no longer lists is the goal state, because the fork's `open` can re-root
 * that entry before the close runs.
 *
 * Returns the remaining reason the tab is still listed, or `null` when it is
 * provably gone, plus the mechanism that closed it for the caller's debug line.
 *
 * `deadline` is the cycle's shared reply deadline (epoch ms, from
 * :data:`FORK_REPLY_BUDGET_MS`): the per-tab pole is the smaller of
 * `TAB_CLOSE_TIMEOUT_MS` and what is left of it, and a tab whose share is
 * already gone is closed once and reported, never polled. `Infinity` (the
 * `tabs.close` channel) keeps the plain per-tab pole.
 *
 * @param {object} tabs
 * @param {string} sessionID
 * @param {(message: string) => void} debug
 * @param {number} [deadline]
 * @returns {Promise<{ leftover: string | null, mechanism: "tabs.close" | null }>}
 */
async function closeTab(tabs, sessionID, debug, deadline = Infinity) {
    /** @type {"tabs.close" | null} */
    let mechanism = null
    let reason = `tab ${sessionID} is still listed after close`

    /**
     * One close call plus an immediate re-read. Answers true when the id is
     * provably gone, and keeps the refusal-aware reason for the final report.
     */
    const attempt = async () => {
        let refused = false
        try {
            if ((await tabs.close(sessionID)) === false) refused = true
        } catch (error) {
            reason = messageOf(error)
            return false
        }
        // `tabs.close` answers `false` when no tab matched, which is also what
        // it answers for an id the strip no longer lists — and the fork's
        // `open` can re-root that strip entry before this close runs. The strip
        // is the truth: a refusal on an id that is already gone is the goal
        // state, not a failure.
        const leftover = closeLeftover(tabs, sessionID)
        if (leftover === null) {
            mechanism = "tabs.close"
            return true
        }
        reason = refused ? `tabs.close refused ${sessionID}` : leftover
        return false
    }

    debug(`tabs.close: ${sessionID} before=${stripIDs(tabs)}`)
    if (await attempt()) {
        debug(`tabs.close: ${sessionID} after=${stripIDs(tabs)} (gone)`)
        return { leftover: null, mechanism }
    }
    // The per-tab pole, cut short by the whole leg's shared deadline: past it
    // the tab is closed once (above) and reported, never polled, so N targets
    // cannot each spend `TAB_CLOSE_TIMEOUT_MS` and outgrow the reply budget.
    const budget = Math.max(0, Math.min(TAB_CLOSE_TIMEOUT_MS, deadline - Date.now()))
    if (budget === 0) {
        debug(`tabs.close: ${sessionID} not polled — the shared close deadline has passed (${reason})`)
        return { leftover: reason, mechanism }
    }
    debug(`tabs.close: ${sessionID} not closed yet (${reason}), polling up to ${budget}ms`)

    let elapsed = 0
    let retried = false
    while (elapsed < budget) {
        await settle(TAB_CLOSE_POLL_MS)
        elapsed += TAB_CLOSE_POLL_MS
        // A re-read is the proof, so the poll never trusts the close's answer:
        // a strip that queues the removal reports the id until it lands.
        if (closeLeftover(tabs, sessionID) === null) {
            mechanism = "tabs.close"
            debug(`tabs.close: ${sessionID} after=${stripIDs(tabs)} (gone after ${elapsed}ms)`)
            return { leftover: null, mechanism }
        }
        if (!retried && elapsed >= TAB_CLOSE_RETRY_MS) {
            retried = true
            debug(`tabs.fork: ${sessionID} still open after ${elapsed}ms, retrying tabs.close once`)
            if (await attempt()) {
                debug(`tabs.close: ${sessionID} after=${stripIDs(tabs)} (gone after retry)`)
                return { leftover: null, mechanism }
            }
        }
    }
    debug(`tabs.close: ${sessionID} after-poll=${stripIDs(tabs)} (${reason})`)
    return { leftover: reason, mechanism }
}

/**
 * Close one tab by session id and prove it left the strip.
 *
 * This channel stays registered and retained even though the Python brain's
 * failed-fork undo no longer calls it: a `tabs.fork` cycle now reports a
 * failed open as `failed` only and a close-stage failure as both `failed` and
 * `unclosed`, so the brain continues the old tab instead of asking this side
 * to remove a duplicate. It is kept because it is the strip's only one-shot
 * close route, and it reuses `closeTab` — the same verified close `tabs.fork`
 * runs after each fork's `open`/`move` — so the strip has one close
 * mechanism, never a second.
 *
 * Idempotent on purpose: an id the strip no longer lists is the goal state,
 * not a refusal, so a retry after a lost reply answers `ok` instead of
 * reporting `tabs.close refused`. A strip that is off or unreadable answers
 * `tabs_disabled`, exactly like `tabs.fork`.
 *
 * @param {object | null | undefined} tabs
 * @param {object} body
 * @param {(message: string) => void} debug
 */
async function closeSessionTab(tabs, body, debug) {
    const sessionID = typeof body?.sessionID === "string" ? body.sessionID : ""
    if (!sessionID) return failure("call_failed", { message: "tabs.close: sessionID is required" })

    let listed
    try {
        if (typeof tabs?.enabled !== "function" || !tabs.enabled()) {
            debug("tabs.close: the tab strip is disabled")
            return failure("tabs_disabled", {}, { sessionID })
        }
        const list = tabs.list()
        if (!Array.isArray(list)) {
            debug("tabs.close: the tab strip returned no list")
            return failure("tabs_disabled", {}, { sessionID })
        }
        listed = list.some((tab) => tabSessionID(tab) === sessionID)
    } catch {
        debug("tabs.close: the tab strip is not readable")
        return failure("tabs_disabled", {}, { sessionID })
    }
    if (!listed) {
        debug(`tabs.close: ${sessionID} is not on the strip`)
        return success({ sessionID, mechanism: null })
    }

    const closed = await closeTab(tabs, sessionID, debug)
    if (closed.leftover) {
        debug(`tabs.close: ${sessionID} still open: ${closed.leftover}`)
        return failure("close_unverified", { message: closed.leftover }, { sessionID })
    }
    debug(`tabs.close: ${sessionID} closed (via ${closed.mechanism})`)
    return success({ sessionID, mechanism: closed.mechanism })
}

/**
 * Put the strip back in its pre-cycle order, each old id substituted for its
 * fork where that tab's swap completed.
 *
 * Order is part of the swap's contract, not a side effect of it: `tabs.open`
 * appends, so the tab only reaches its old slot through `tabs.move`, and every
 * fallback above a failed move leaves the fork at the end. A strip whose
 * targets are interleaved with skipped tabs therefore comes back permuted, and
 * the next cycle inherits the permutation. The pass runs once, after the loop,
 * selection-sort style: walk the desired order and move only the tabs that are
 * not already in their slot, so a clean cycle issues no extra move at all. A
 * refused or throwing move is `degraded` (`{sessionID, step: "order", error}`)
 * and the remaining slots are still attempted — a cosmetic restore never stops
 * the cycle.
 *
 * @param {object} tabs
 * @param {string[]} desiredOrder
 * @param {Array<object>} degraded
 * @param {(message: string) => void} debug
 */
async function restoreOrder(tabs, desiredOrder, degraded, debug) {
    if (desiredOrder.length < 2) return
    let current
    try {
        current = tabs.list()
    } catch {
        return
    }
    if (!Array.isArray(current)) return
    const present = new Set(current.map((tab) => tabSessionID(tab)).filter(Boolean))
    const wanted = desiredOrder.filter((sessionID) => present.has(sessionID))
    if (wanted.length < 2) return

    if (typeof tabs.move !== "function") {
        const actual = current.map((tab) => tabSessionID(tab)).filter(Boolean).slice(0, wanted.length)
        if (actual.join("\u0000") === wanted.join("\u0000")) return
        debug("tabs.fork: order degraded: tabs.move unavailable")
        degraded.push({ step: "order", error: "tabs.move unavailable" })
        return
    }

    let moved = 0
    for (let index = 0; index < wanted.length; index += 1) {
        const sessionID = wanted[index]
        // Re-read per slot: every move re-splices the strip, so an index read
        // once would name the wrong tab after the first refusal.
        let at = -1
        try {
            const live = tabs.list()
            if (Array.isArray(live)) at = live.findIndex((tab) => tabSessionID(tab) === sessionID)
        } catch {
            at = -1
        }
        if (at < 0 || at === index) continue
        try {
            if ((await tabs.move(sessionID, index)) === false) {
                const reason = `tabs.move refused ${sessionID} at index ${index}`
                debug(`tabs.fork: order degraded: ${reason}`)
                // The same refusal may already be on the reply from the slot
                // placement above; one entry per cause keeps the diagnostic
                // surface readable.
                if (!degraded.some((entry) => entry.error === reason)) {
                    degraded.push({ sessionID, step: "order", error: reason })
                }
                continue
            }
            moved += 1
        } catch (error) {
            const reason = messageOf(error)
            debug(`tabs.fork: order degraded: ${reason}`)
            if (!degraded.some((entry) => entry.error === reason)) {
                degraded.push({ sessionID, step: "order", error: reason })
            }
        }
    }
    if (moved > 0) debug(`tabs.fork: order restored, moved=${moved}`)
}

/**
 * Add one degradation entry, once per cause: the pass-3 focus and the final
 * restore can name the same refused focus, and two identical rows say nothing
 * the first one does not.
 *
 * @param {Array<object>} degraded
 * @param {{ step: string, error: string }} entry
 */
function pushDegraded(degraded, entry) {
    if (degraded.some((existing) => existing.step === entry.step && existing.error === entry.error)) return
    degraded.push(entry)
}

/**
 * Focus one fork tab right after its `open`/`move`, before its old tab is
 * stopped. A refusal or a throw is `degraded` (`step: "focus"`) and never stops
 * the cycle: the old tab is still closed and the pair still counts in `moves`.
 *
 * @param {object} tabs
 * @param {string} fromSessionID
 * @param {string} toSessionID
 * @param {Array<object>} degraded
 * @param {(message: string) => void} debug
 */
async function focusForkTab(tabs, fromSessionID, toSessionID, degraded, debug) {
    try {
        if ((await tabs.focus(toSessionID)) === false) {
            const reason = `tabs.focus refused ${toSessionID}`
            debug(`tabs.fork: ${fromSessionID} → ${toSessionID} focus degraded: ${reason}`)
            pushDegraded(degraded, { fromSessionID, toSessionID, step: "focus", error: reason })
            return
        }
        debug(`tabs.fork: ${fromSessionID} → ${toSessionID} focus=ok`)
    } catch (error) {
        const reason = messageOf(error)
        debug(`tabs.fork: ${fromSessionID} → ${toSessionID} focus degraded: ${reason}`)
        pushDegraded(degraded, { fromSessionID, toSessionID, step: "focus", error: reason })
    }
}

/** @param {unknown} session */
function sessionIdOf(session) {
    if (!isObject(session)) return ""
    if (typeof session.id === "string" && session.id) return session.id
    if (typeof session.sessionID === "string" && session.sessionID) return session.sessionID
    return ""
}

/**
 * The parent id a session reports, whichever field name the SDK answers with.
 *
 * Measured shapes disagree (`parentID` in the TUI state bus, `parent.id` in a
 * nested listing), so every known spelling is read and an unknown shape answers
 * `""` — a session whose parent cannot be read is never assumed to be a child.
 *
 * @param {unknown} session
 */
function parentOf(session) {
    if (!isObject(session)) return ""
    for (const key of ["parentID", "parentId", "parent_id"]) {
        if (typeof session[key] === "string" && session[key]) return session[key]
    }
    if (isObject(session.parent)) {
        if (typeof session.parent.id === "string" && session.parent.id) return session.parent.id
        if (typeof session.parent.sessionID === "string" && session.parent.sessionID) return session.parent.sessionID
    }
    return ""
}

/**
 * Every session the client lists, or `null` when the listing is unavailable.
 *
 * `session.list` is not guaranteed on the TUI-part client (it is not the call
 * `tabs.fork` already proved), so a missing method, a throw, an `{error}`
 * envelope or an unrecognized shape answers `null` instead of throwing: the
 * stop leg then degrades to the source session only, and `forkTabs` reports
 * that degradation on the reply's `degraded` list.
 *
 * @param {object} client
 * @param {(message: string) => void} debug
 * @returns {Promise<unknown[] | null>}
 */
async function readSessionList(client, debug) {
    try {
        if (typeof client?.session?.list !== "function") {
            debug("tabs.fork: client.session.list is unavailable; stopping each source only")
            return null
        }
        const listed = await call(() => client.session.list())
        if (Array.isArray(listed)) return listed
        if (isObject(listed) && Array.isArray(listed.data)) return listed.data
        debug("tabs.fork: client.session.list answered an unrecognized shape; stopping each source only")
        return null
    } catch (error) {
        debug(`tabs.fork: client.session.list failed (${messageOf(error)}); stopping each source only`)
        return null
    }
}

/**
 * The source session plus every descendant whose parent chain reaches it.
 *
 * `protectedIds` is excluded up front, so neither one of those sessions nor a
 * chain through one can ever be aborted: they are the ids this cycle created
 * (never abort a fork), the lineage sources (their tab stays by design) and the
 * skipped subagent tabs (left exactly where they are). Cutting the chain rather
 * than only the node is deliberate — aborting a kept tab's children would gut
 * the tab that survives. The source itself is always in the family and never a
 * member of that set. A missing or unreadable listing answers the source alone,
 * which is the conservative stop.
 *
 * @param {unknown[] | null} sessions
 * @param {string} sourceID
 * @param {Set<string>} protectedIds
 * @returns {string[]}
 */
function sessionFamily(sessions, sourceID, protectedIds) {
    const family = [sourceID]
    if (!Array.isArray(sessions)) return family

    /** @type {Map<string, string[]>} */
    const children = new Map()
    for (const session of sessions) {
        const id = sessionIdOf(session)
        if (!id || id === sourceID || protectedIds.has(id)) continue
        const parent = parentOf(session)
        if (!parent) continue
        const bucket = children.get(parent)
        if (bucket === undefined) children.set(parent, [id])
        else bucket.push(id)
    }

    const seen = new Set([sourceID])
    const queue = [sourceID]
    while (queue.length > 0) {
        const parent = queue.shift()
        for (const child of children.get(parent) ?? []) {
            if (seen.has(child)) continue
            seen.add(child)
            family.push(child)
            queue.push(child)
        }
    }
    return family
}

/**
 * Stop one old session family, sequentially and best-effort.
 *
 * The source is aborted first, then each descendant; one refusal never stops
 * the rest, and no throw escapes into the fork cycle. An absent `abort` method
 * degrades to zero stopped sessions with a debug line rather than throwing —
 * the one way this leg could silently become a no-op, so it says so.
 *
 * A refused or throwing abort is returned, not only logged: the caller turns
 * each one into a `degraded` entry, so an old session that is still running
 * reaches the brain's reply instead of dying in a debug line (row 3659).
 *
 * @param {object} client
 * @param {string} sourceID
 * @param {string[]} family
 * @param {(message: string) => void} debug
 * @returns {Promise<{ stopped: number, refused: Array<{ sessionID: string, error: string }> }>}
 *     how many aborts were accepted, and every id whose abort was refused
 */
async function stopSessionFamily(client, sourceID, family, debug) {
    if (typeof client?.session?.abort !== "function") {
        debug("tabs.fork: client.session.abort is unavailable; the old session family is left running")
        debug(`tabs.fork: stopped 0 session(s) under ${sourceID}`)
        return { stopped: 0, refused: [] }
    }
    let stopped = 0
    /** @type {Array<{ sessionID: string, error: string }>} */
    const refused = []
    for (const sessionID of family) {
        try {
            const result = await call(() => client.session.abort({ sessionID }))
            if (result === false) throw new Error(`session.abort refused ${sessionID}`)
            stopped += 1
        } catch (error) {
            refused.push({ sessionID, error: messageOf(error) })
            debug(`tabs.fork: abort of ${sessionID} under ${sourceID} failed: ${messageOf(error)}`)
        }
    }
    debug(`tabs.fork: stopped ${stopped} session(s) under ${sourceID}`)
    return { stopped, refused }
}

/**
 * Fork every open tab's session and swap its tab onto the fork.
 *
 * The body is ignored — the strip is this side's state, so the brain only
 * sends `{}`. The strip is read once: the listed order is the target order,
 * `activeFrom` is the first listed tab flagged `active` with a non-empty
 * session id, and every non-empty session id is an open id. A draft tab has no
 * session and is not a target. A subagent child session is skipped and its tab
 * stays exactly where it is (never forked, never closed) and is the only entry
 * in `skipped`; a session that carries a `fork` marker is NOT a child for this
 * purpose, because an earlier fork already moved a tab onto it.
 *
 * Lineage leaves only: an open id that another open tab names as its
 * `fork.sessionID` already has its fork tab on the strip, so it is reported in
 * `lineage` and never forked, moved or closed — forking it again would build a
 * second fork beside the one it already has.
 *
 * A swap is fork → open → move → focus the fork → stop the old session family
 * → verified close, in that order, per target. The old tab's index is re-read
 * for every target, immediately before its fork, because a degraded move leaves
 * the strip in a different order than an earlier read would predict; no index
 * means the tab left the strip, so there is no fork. `tabs.open` appends the
 * fork tab without focusing, and `tabs.move(forkID, index)` re-splices it into
 * the old tab's slot. The runtime commits the opened entry asynchronously (the
 * persisted tab store writes to disk before it updates the reactive list), and
 * the adapter's `move` refuses an id the strip does not list yet, so the move
 * first waits up to `TAB_OPEN_SETTLE_MS` for the entry to appear — without that
 * wait every just-opened fork was refused (measured: 5 refusals, 0 successes
 * across two incidents). A move that is missing (`tabs.move unavailable`),
 * refused (`false`) or throwing is `degraded` — `{fromSessionID, toSessionID,
 * step: "move", error}` — and the close still runs: the fork tab stays at the
 * end of the strip instead of the old slot, but the swap is logical and the
 * pair still counts in `moves` when the close is verified. Never a second tab
 * for the same fork.
 *
 * The fork is focused before its old family is stopped: the cursor is already
 * on the surviving tab when the old session is aborted, and a refusal or throw
 * is `degraded` (`step: "focus"`) without stopping the cycle.
 *
 * The stop leg aborts the source session and every descendant whose parent
 * chain reaches it, sequentially and best-effort, from one hoisted
 * `client.session.list()` snapshot; ids this cycle created are never aborted,
 * and neither is a session whose tab the cycle deliberately keeps — a lineage
 * source or a skipped subagent tab, nor any chain through either. A missing,
 * throwing or unrecognized listing degrades every target to its source alone
 * and is reported `degraded` (`step: "sessions"`), and an absent `session.abort`
 * stops nothing and says so.
 *
 * An abort that is refused or throws is `degraded` too —
 * `{sessionID, step: "abort", error}` for each refused id — so the old session
 * is provably still running on the reply instead of only in the log. Without
 * that entry a refused abort beside a failed close reads as a close-stage
 * failure alone, and the old session keeps running while the brain classifies
 * the pair by its close entry (row 3659). A degraded entry never stops the
 * swap, so the close still runs and a landed close still counts in `moves`.
 *
 * The close is the same verified path as `tabs.close`: `close()` resolving is
 * not proof (a strip may queue the removal or answer `false` and keep the
 * tab), so the strip is polled every `TAB_CLOSE_POLL_MS` for up to
 * `TAB_CLOSE_TIMEOUT_MS`, the close is re-issued once at `TAB_CLOSE_RETRY_MS`,
 * and the id is gone the moment a re-read drops it. A measured cycle landed the
 * close just past the old 150 ms retry window, so the poll is what keeps a
 * landed close out of `step: "close"`. The whole cycle shares ONE reply
 * deadline, `FORK_REPLY_BUDGET_MS` from the cycle's first strip read: a tab
 * whose share is gone is closed once and reported through the existing `step:
 * "close"` `failed`/`unclosed` entry instead of polled, so a strip whose closes
 * never land cannot spend 3 s per tab and push the reply past the brain's
 * `_FORK_REPLY_TIMEOUT` (row 3658). `tabs.close` is the only close route —
 * the TUI plugin's `client` carries no `tui` namespace, so there is no command
 * fallback (row 2739) — and a refusal on an id the strip no longer lists is the
 * goal state.
 *
 * Focus happens once more, after the loop and after the order pass, and always
 * for the tab the user was on before the incident: its fork when that tab was
 * swapped, and the tab itself when its fork was skipped, left as a lineage
 * source or never opened. Two sources name it — the strip's `active` flag, read
 * before the cycle, and the `tabs` publisher's remembered focus
 * (:func:`noteFocusedTab`), which is the one that survives a server restart
 * handing the strip back with no active tab. A candidate the strip no longer
 * holds defers to the other; only when neither resolves is the restore
 * `degraded`, with `step: "focus"` — as is a refused or throwing focus.
 *
 * Order is restored once, after the loop: `tabs.open` appends, so a fork only
 * reaches its old slot through `tabs.move`, and every move fallback leaves it
 * at the end. The pass walks the pre-cycle order and moves only tabs that are
 * out of slot (a clean cycle issues no extra move), substituting each old id
 * for its fork where the swap completed; a refusal is `degraded` with
 * `step: "order"` and never stops the cycle.
 *
 * The three failure kinds are distinct:
 *  - `failed` — `{fromSessionID, toSessionID, step, error}` for a measured
 *    step that stopped (open/move/close always carry `toSessionID` and
 *    `step`), and `{fromSessionID, error}` only for a fork that failed or
 *    produced no id — a fork failure is not a measured step. That tab stops
 *    here.
 *  - `unclosed` — the same pair repeated for a close-stage failure only: the
 *    old tab is still open, so the brain must continue that one instead of the
 *    fork. A failed open is NOT `unclosed` — no fork tab exists to continue.
 *  - `degraded` — a step that fell back (move, focus, order) or a fact the
 *    reply must carry without stopping the swap (a refused abort, an
 *    unreadable session list), never a step that stopped a tab.
 *
 * One tab's failure never aborts the strip: the loop continues with the
 * remaining tabs. The reply always carries all six arrays — `moves`, `failed`,
 * `skipped`, `lineage`, `degraded`, `unclosed` — empty when nothing happened.
 *
 * @param {object} client
 * @param {object | null | undefined} tabs
 * @param {object | null | undefined} data
 * @param {(message: string) => void} debug
 * @param {number} [replyBudgetMs] the whole cycle's shared reply budget in ms
 *     (defaults to :data:`FORK_REPLY_BUDGET_MS`; tests shorten it)
 */
async function forkTabs(client, tabs, data, debug, replyBudgetMs = FORK_REPLY_BUDGET_MS) {
    let list
    try {
        if (typeof tabs?.enabled !== "function" || !tabs.enabled()) {
            debug("tabs.fork: the tab strip is disabled")
            return failure("tabs_disabled")
        }
        list = tabs.list()
    } catch {
        debug("tabs.fork: the tab strip is not readable")
        return failure("tabs_disabled")
    }
    if (!Array.isArray(list)) {
        debug("tabs.fork: the tab strip returned no list")
        return failure("tabs_disabled")
    }
    // The cycle clock every wait leg's budget is measured from: the first strip
    // read above is already spent, so the fork/open legs are inside the reply
    // budget. One deadline serves pass 2's open-settle and pass 3's close poll,
    // so N targets can never each own a full reservation and outgrow the
    // brain's reply timeout.
    const cycleStartedAt = Date.now()
    const replyDeadline = cycleStartedAt + replyBudgetMs
    // The strip and the session facts the manager's root lookup reads: a close
    // that names an id the strip stores under another root is visible here.
    debug(`tabs.fork: ${describeStrip(tabs, data)}`)

    // This one read decides the targets, the pre-cycle active tab and the
    // lineage edges; the loop re-reads the strip per target, but only for an
    // index.
    const targets = []
    const openIds = new Set()
    let activeFrom = ""
    for (const tab of list) {
        const sessionID = tabSessionID(tab)
        if (!sessionID) continue
        targets.push(sessionID)
        openIds.add(sessionID)
        if (!activeFrom && tab.active === true) activeFrom = sessionID
    }

    // Snapshot the remembered focus before the first mutation: a publish that
    // lands between two `await`s below would otherwise overwrite the memory
    // with a tab this very cycle opened.
    const rememberedFocus = lastFocusedSessionID

    // A lineage source is an open id another open tab names as its fork
    // source: its fork tab is already on the strip. The guards keep a missing
    // session, a malformed marker or a self-reference from manufacturing one.
    const lineageSources = new Set()
    for (const sessionID of openIds) {
        let session
        try {
            session = data?.session?.get?.(sessionID)
        } catch {
            continue
        }
        if (!isObject(session)) continue
        const fork = session.fork
        if (!isObject(fork)) continue
        if (typeof fork.sessionID !== "string" || !fork.sessionID) continue
        if (fork.sessionID === sessionID) continue
        if (!openIds.has(fork.sessionID)) continue
        lineageSources.add(fork.sessionID)
    }

    const moves = []
    const failed = []
    const skipped = []
    const lineage = []
    const degraded = []
    const unclosed = []

    // Pass 1 — fork every eligible target at once. `session.fork` creates a
    // session and leaves NO tab behind, so this pass mutates no strip state:
    // the targets, the pre-cycle active tab and the remembered focus read above
    // are still the pre-cycle facts when passes 2 and 3 consume them. The
    // subagent and lineage guards run here so a target the serial loop skipped
    // is never forked, and `allSettled` keeps one refused fork from aborting
    // the rest.
    const forkable = []
    for (const fromSessionID of targets) {
        if (isSubagentSession(data, fromSessionID)) {
            skipped.push(fromSessionID)
            continue
        }
        if (lineageSources.has(fromSessionID)) {
            debug(`tabs.fork: ${fromSessionID} is the source of another open tab's fork; leaving its tab alone`)
            lineage.push(fromSessionID)
            continue
        }
        forkable.push(fromSessionID)
    }
    const settled = await Promise.allSettled(
        forkable.map(async (fromSessionID) =>
            forkedSessionId(await call(() => client.session.fork({ sessionID: fromSessionID }))),
        ),
    )
    // Keyed by INPUT POSITION, never by completion: `allSettled` answers in
    // input order, so a fork that settles first cannot take another target's
    // slot here.
    const forked = new Map()
    settled.forEach((outcome, position) => {
        forked.set(
            forkable[position],
            outcome.status === "fulfilled" ? { toSessionID: outcome.value } : { error: messageOf(outcome.reason) },
        )
    })

    // Pass 2 — open then move, one target at a time in `targets` order: both
    // mutate the strip, so they stay serial exactly as before.
    /** @type {Array<{ fromSessionID: string, toSessionID: string, moveState: string }>} */
    const opened = []
    for (const fromSessionID of forkable) {
        // Re-read per target: a degraded move leaves the fork tab at the end
        // of the strip, so an index captured earlier would name another tab.
        let index = -1
        try {
            const current = tabs.list()
            if (Array.isArray(current)) index = current.findIndex((tab) => tabSessionID(tab) === fromSessionID)
        } catch {
            index = -1
        }
        if (index < 0) {
            debug(`tabs.fork: ${fromSessionID} is not on the strip any more; skipping`)
            continue
        }

        const fork = forked.get(fromSessionID)
        if (fork === undefined) continue // unreachable: every forkable id was settled
        if ("error" in fork) {
            debug(`tabs.fork: fork failed for ${fromSessionID}: ${fork.error}`)
            failed.push({ fromSessionID, error: fork.error })
            continue
        }
        const toSessionID = fork.toSessionID
        if (!toSessionID) {
            debug(`tabs.fork: fork returned no session id for ${fromSessionID}`)
            failed.push({ fromSessionID, error: "session.fork returned no session id" })
            continue
        }

        // Open is the one step that can leave no new tab behind: a refusal or
        // a throw is a failed tab with nothing to close, so it is never
        // unclosed.
        try {
            if ((await tabs.open(toSessionID)) === false) {
                debug(`tabs.fork: ${fromSessionID} → ${toSessionID} open refused`)
                failed.push({ fromSessionID, toSessionID, step: "open", error: `tabs.open refused ${toSessionID}` })
                continue
            }
        } catch (error) {
            debug(`tabs.fork: ${fromSessionID} → ${toSessionID} open failed: ${messageOf(error)}`)
            failed.push({ fromSessionID, toSessionID, step: "open", error: messageOf(error) })
            continue
        }
        debug(`tabs.fork: ${fromSessionID} → ${toSessionID} open=ok`)

        // `open` appended the fork tab, so the move is what puts it in the old
        // tab's slot. A missing, refused or throwing move degrades to the
        // appended position; the close below still completes the swap.
        let moveState = "ok"
        if (typeof tabs.move !== "function") {
            moveState = "degraded"
            debug(`tabs.fork: ${fromSessionID} → ${toSessionID} move degraded: tabs.move unavailable`)
            degraded.push({ fromSessionID, toSessionID, step: "move", error: "tabs.move unavailable" })
        } else {
            // `tabs.open` commits the fork tab asynchronously (persisted store),
            // and the adapter's `move` refuses an id the strip does not list
            // yet. Wait for the entry to land before moving it into the slot;
            // the wait is capped by the per-target pole AND by what is left of
            // the cycle's shared reply budget, so N targets cannot each spend
            // `TAB_OPEN_SETTLE_MS`. A strip that never commits falls through to
            // the refused path.
            const settleBudget = Math.max(0, Math.min(TAB_OPEN_SETTLE_MS, replyDeadline - Date.now()))
            await waitForTab(tabs, toSessionID, settleBudget)
            try {
                if ((await tabs.move(toSessionID, index)) === false) {
                    moveState = "degraded"
                    const reason = `tabs.move refused ${toSessionID} at index ${index}`
                    debug(`tabs.fork: ${fromSessionID} → ${toSessionID} move degraded: ${reason}`)
                    degraded.push({ fromSessionID, toSessionID, step: "move", error: reason })
                } else {
                    debug(`tabs.fork: ${fromSessionID} → ${toSessionID} move=ok index=${index}`)
                }
            } catch (error) {
                moveState = "degraded"
                const reason = messageOf(error)
                debug(`tabs.fork: ${fromSessionID} → ${toSessionID} move degraded: ${reason}`)
                degraded.push({ fromSessionID, toSessionID, step: "move", error: reason })
            }
        }

        opened.push({ fromSessionID, toSessionID, moveState })
    }

    // Every id whose session this cycle must leave running, so the stop leg
    // below can never abort one — nor a chain through one. Three sources:
    //  - every id this cycle created, including a fork whose `open` failed and
    //    therefore has no tab;
    //  - every lineage source: its fork tab is already on the strip, its own
    //    tab stays by design;
    //  - every skipped subagent tab, left exactly where it is.
    // The target itself is never stopped through this set: it is not created by
    // the cycle, and a lineage source or a subagent is not a target at all.
    const protectedIds = new Set()
    for (const fork of forked.values()) {
        if ("toSessionID" in fork && fork.toSessionID) protectedIds.add(fork.toSessionID)
    }
    for (const sessionID of skipped) protectedIds.add(sessionID)
    for (const sessionID of lineage) protectedIds.add(sessionID)

    // One listing read, hoisted before the loop: each target's family is
    // resolved from the same snapshot, so the strip cannot change under a
    // target between two reads. `null` (missing/throwing/unrecognized) degrades
    // every target to its source alone — and says so on the reply, because a
    // debug line alone leaves the old children running with no trace the brain
    // can see (row 3660).
    const sessions = opened.length > 0 ? await readSessionList(client, debug) : null
    if (sessions === null && opened.length > 0) {
        pushDegraded(degraded, {
            step: "sessions",
            error: "client.session.list is unavailable; each target's family degrades to its source alone",
        })
    }

    // The close leg shares the same reply deadline pass 2's open-settle already
    // spent against: what is left of `replyDeadline` is what the serial verified
    // closes get, so the two legs cannot each own a reservation.

    // Pass 3 — focus, stop, then the verified close, one old tab at a time in
    // the SAME order the targets were listed: `moves` is assembled here and only
    // here, so the pairs reach `restoreOrder` in pre-cycle order. In
    // fork-completion order they would permute the strip it is asked to rebuild
    // (row 3431). The fork is focused before its old family is stopped, so the
    // cursor never sits on a session this step aborts; `closeTab` then polls the
    // strip for up to `TAB_CLOSE_TIMEOUT_MS`, cut short by `replyDeadline` so N
    // targets cannot outgrow the brain's reply budget (row 3658).
    for (const { fromSessionID, toSessionID, moveState } of opened) {
        await focusForkTab(tabs, fromSessionID, toSessionID, degraded, debug)
        const stop = await stopSessionFamily(
            client,
            fromSessionID,
            sessionFamily(sessions, fromSessionID, protectedIds),
            debug,
        )
        // A refused abort leaves the old session running, so it reaches the
        // reply beside a close-stage failure instead of dying in a debug line
        // (row 3659). Degraded never stops the swap: the close below still runs.
        for (const refusal of stop.refused) {
            pushDegraded(degraded, { sessionID: refusal.sessionID, step: "abort", error: refusal.error })
        }

        const closed = await closeTab(tabs, fromSessionID, debug, replyDeadline)
        if (closed.leftover) {
            debug(`tabs.fork: ${fromSessionID} → ${toSessionID} still open: ${closed.leftover}`)
            failed.push({ fromSessionID, toSessionID, step: "close", error: closed.leftover })
            unclosed.push({ fromSessionID, toSessionID, step: "close", error: closed.leftover })
            continue
        }
        debug(
            `tabs.fork: ${fromSessionID} → ${toSessionID} open=ok move=${moveState} close=ok (via ${closed.mechanism})`,
        )
        moves.push({ fromSessionID, toSessionID })
    }

    // Order first, then focus: a move can activate a tab, so the cursor is set
    // only once the strip is back in its pre-cycle shape.
    const forkOf = new Map(moves.map((move) => [move.fromSessionID, move.toSessionID]))
    await restoreOrder(
        tabs,
        targets.map((sessionID) => forkOf.get(sessionID) ?? sessionID),
        degraded,
        debug,
    )

    // Focus once, after the loop, and always for the tab the user was on before
    // the incident — its fork when that tab was swapped, the tab itself when it
    // was skipped, left as a lineage source or never opened. Two sources name
    // it: the strip's own `active` flag, read before the cycle, and the
    // publisher's remembered focus, which is the one that survives a server
    // restart handing the strip back with no active tab at all (row 3432). A
    // candidate the strip no longer holds defers to the other, and only when
    // neither resolves is the restore reported degraded. Focusing nothing
    // strands the cursor on whichever tab `open`/`move`/`close` touched last,
    // which is the cosmetic defect this exists for.
    const focusCandidates = []
    for (const source of [activeFrom, rememberedFocus]) {
        if (!source) continue
        if (focusCandidates.some((candidate) => candidate.from === source)) continue
        focusCandidates.push({ from: source, to: forkOf.get(source) ?? source })
    }
    let listed
    try {
        const live = tabs.list()
        listed = Array.isArray(live) ? live.map((entry) => tabSessionID(entry)).filter(Boolean) : null
    } catch {
        listed = null
    }
    let focus = null
    if (listed === null) {
        // An unreadable strip cannot be checked, so the first candidate is
        // trusted: a refused focus is reported, a skipped restore is silent.
        focus = focusCandidates[0] ?? null
    } else if (listed.length === 0) {
        debug("tabs.fork: no focus restore — the strip is empty")
    } else {
        focus = focusCandidates.find((candidate) => listed.includes(candidate.to)) ?? null
        if (focus === null && focusCandidates.length > 0) {
            const missing = focusCandidates[0]
            const reason = `${missing.to} is not on the strip`
            debug(`tabs.fork: focus of ${missing.to} degraded: ${reason}`)
            pushDegraded(degraded, { fromSessionID: missing.from, toSessionID: missing.to, step: "focus", error: reason })
        }
    }
    if (focus !== null) {
        try {
            if ((await tabs.focus(focus.to)) === false) {
                const reason = `tabs.focus refused ${focus.to}`
                debug(`tabs.fork: focus of ${focus.to} degraded: ${reason}`)
                pushDegraded(degraded, { fromSessionID: focus.from, toSessionID: focus.to, step: "focus", error: reason })
            } else {
                debug(`tabs.fork: focused ${focus.to} (restored tab for ${focus.from})`)
            }
        } catch (error) {
            const reason = messageOf(error)
            debug(`tabs.fork: focus of ${focus.to} degraded: ${reason}`)
            pushDegraded(degraded, { fromSessionID: focus.from, toSessionID: focus.to, step: "focus", error: reason })
        }
    }

    debug(
        `tabs.fork: moves=${moves.length} failed=${failed.length} ` +
            `unclosed=${unclosed.length} skipped=${skipped.length} ` +
            `lineage=${lineage.length} degraded=${degraded.length}`,
    )
    return success({ moves, failed, skipped, lineage, degraded, unclosed })
}

/**
 * The tab's session id. The measured 2.2.5 TUI keeps it at `tab.sessionID`,
 * the GUI window context at `tab.session?.id`; a draft tab has neither.
 * @param {object | null | undefined} tab
 */
function tabSessionID(tab) {
    if (typeof tab?.sessionID === "string" && tab.sessionID) return tab.sessionID
    const nested = isObject(tab?.session) ? tab.session.id : undefined
    return typeof nested === "string" ? nested : ""
}

/**
 * True when the tab's session is a subagent child the strip must not fork.
 * A classifier that is absent or throws is not evidence of a child: the tab
 * stays a target rather than silently dropping out of the fork.
 * @param {object | null | undefined} data
 * @param {string} sessionID
 */
function isSubagentSession(data, sessionID) {
    try {
        const session = data?.session?.get?.(sessionID)
        if (!isObject(session)) return false
        return Boolean(session.parentID) && session.fork === undefined
    } catch {
        return false
    }
}

/**
 * One reply for every outcome, and no escape hatch: a handler failure or a
 * dead reply socket never throws into the transport dispatch.
 * @param {(body: object) => Promise<{ ok: boolean, payload: object }>} implementation
 */
const handlerFor = (implementation) => async (body, reply) => {
    let outcome
    try {
        outcome = await implementation(body ?? {})
    } catch (error) {
        // A handler that escaped its own guards still may not echo a key: the
        // environment's managed values are the scrub set here, because the
        // failure may have happened before any listing was available.
        outcome = failure("call_failed", { message: sanitize(error, environmentSecrets()) })
    }
    try {
        reply?.(body?.id, outcome.ok, outcome.payload)
    } catch {
        // A dead connection is the normal no-brain state; never escape.
    }
}

/**
 * Build the channel handlers without touching the shared registry (tests).
 *
 * `tabs` and `data` are the TUI context's own tab strip (`ui.tabs`) and state
 * bus: `tabs.fork` mutates the strip and classifies each tab's session through
 * `data.session.get`; `tabs.close` removes one id from it. Without them the
 * channels answer `tabs_disabled` instead of throwing — a missing strip is a
 * state the brain is told about, never a crash in the TUI.
 *
 * `replyBudgetMs` overrides the whole `tabs.fork` reply budget
 * (:data:`FORK_REPLY_BUDGET_MS`) that both wait legs share; it exists so a test
 * can prove the aggregate bound without waiting 56 s, matching the publisher's
 * `intervalMs` seam.
 *
 * @param {{
 *   client?: object,
 *   tabs?: object,
 *   data?: object,
 *   log?: { debug?: (message: string) => void },
 *   replyBudgetMs?: number,
 *   installBudgetMs?: number,
 * }} [input]
 * @returns {Record<string, (body: object, reply: (id: string, ok: boolean, payload?: object) => void) => Promise<void>>}
 */
export function createTuiControlHandlers({ client, tabs, data, log, replyBudgetMs, installBudgetMs } = {}) {
    const debug = (message) => {
        try {
            log?.debug?.(`[tui-control] ${message}`)
        } catch {
            // Logging may never break a handler.
        }
    }
    return {
        "credential.remove": handlerFor(() => removeCredential(client, debug)),
        "credential.install": handlerFor((body) => installCredential(client, body, debug, installBudgetMs)),
        "credential.list": handlerFor(() => listCredentials(client, debug)),
        "credential.rotate": handlerFor(() => rotateCredential(client, log, debug)),
        "session.fork": handlerFor((body) => forkSession(client, body)),
        "session.prompt": handlerFor((body) => promptSession(client, body)),
        "tabs.close": handlerFor((body) => closeSessionTab(tabs, body, debug)),
        "tabs.fork": handlerFor(() => forkTabs(client, tabs, data, debug, replyBudgetMs)),
    }
}

/**
 * Register the TUI control consumers on their onPush channels.
 * @param {{ client?: object, tabs?: object, data?: object, log?: { debug?: (message: string) => void }, replyBudgetMs?: number, installBudgetMs?: number }} [input]
 * @returns {ReturnType<typeof createTuiControlHandlers>}
 */
export function registerTuiControl(input = {}) {
    const handlers = createTuiControlHandlers(input)
    for (const [channel, handler] of Object.entries(handlers)) onPush(channel, handler)
    return handlers
}
