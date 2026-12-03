/**
 * Transport log hygiene — a malformed push line must not leak its payload.
 *
 * The plugin socket carries secret-bearing channels: `credential.install`
 * bodies hold the API key. `SocketPool` catches a `JSON.parse` failure on any
 * line, and both V8 and JavaScriptCore quote a window of the failing input
 * inside `err.message`, so logging that message (or the raw line) would print
 * part of a key into `console.error`. This suite proves the fix with a REAL
 * Unix socket and a real child process — no fake parser, no mock transport:
 *
 *  - the parent listens on a temp socket,
 *  - on connect it writes one line that is invalid JSON but contains a
 *    recognisable secret,
 *  - the child (a fresh process, so the module-level socket path binds to the
 *    temp file) captures every `console.error` line while it forces a connect
 *    through `rpc`, then reports what it saw,
 *  - the parse path must have run, and no captured line may contain the
 *    secret or any 8-character window of it.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const transportUrl = pathToFileURL(join(root, "plugins", "transport.js")).href

/** The secret the malformed line carries, and a window that must not survive. */
const SECRET = "SUPERSECRETabcdef"
const WINDOW = "SUPERSEC"

/**
 * Invalid JSON that still carries the secret as a bare token. The token is
 * left unquoted on purpose: it is the shape whose parser message echoes the
 * offending input (`Unexpected identifier "…"`) on both V8 and JavaScriptCore,
 * so this row fails the moment `err.message` — or the raw line — returns to the
 * log. A syntactically other kind of corruption would pass either way.
 */
const MALFORMED = `{"type":"push","channel":"credential.install","body":{"label":"OPENCODE_API_KEY","value":${SECRET}}}`

/** Child: capture every console.error line while one connect + parse happens. */
const CHILD_SOURCE = `
import { rpc } from ${JSON.stringify(transportUrl)}

const seen = []
const real = console.error
console.error = (...a) => { seen.push(a.map(String).join(" ")) }
await rpc("bootstrap", { protocol: "v0.4", part: "server", pid: process.pid }, 700).catch(() => null)
await new Promise((resolve) => setTimeout(resolve, 100))
console.error = real
process.stdout.write(JSON.stringify({ seen }) + "\\n")
process.exit(0)
`

test("a malformed credential.install push logs no part of the key", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "css-mcp-log-"))
    const sock = join(dir, "hooks.sock")
    const server = createServer((socket) => {
        socket.on("error", () => {})
        socket.write(`${MALFORMED}\n`)
    })
    t.after(() => {
        server.close()
        rmSync(dir, { recursive: true, force: true })
    })
    await new Promise((resolve) => server.listen(sock, resolve))

    const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD_SOURCE], {
        env: { ...process.env, OPENCODE_PYTHON_SOCK: sock, OPENCODE_DEBUG: "" },
        stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => {
        stdout += chunk.toString()
    })
    child.stderr.on("data", (chunk) => {
        stderr += chunk.toString()
    })
    const code = await new Promise((resolve) => child.on("exit", resolve))
    assert.equal(code, 0, `child exited ${code}; stderr=${stderr}`)

    const line = stdout.trim().split("\n").filter(Boolean).at(-1)
    const { seen } = JSON.parse(line)
    assert.ok(seen.some((entry) => entry.includes("JSON parse error")), "the parse-error path must run")
    const joined = seen.join("\n")
    assert.ok(!joined.includes(SECRET), "the log leaked the whole key")
    assert.ok(!joined.includes(WINDOW), "the log leaked a window of the key")
})
