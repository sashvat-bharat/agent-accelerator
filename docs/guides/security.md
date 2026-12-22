# Security

> What the SDK protects, what you must do yourself, and its known limits.

## What the SDK does

| Area | Behavior | Control |
|---|---|---|
| API keys | A key is never sent to another vendor. A custom prefix needs its own key and address. Keys are not enumerable on errors. | `apiKey`, `env` |
| Request audit | Header names with key, token, secret, cookie, auth, password or passwd, and values that look like credentials, are redacted. In the request URL, `user:password@` and the values of query parameters with such names (`?api-key=`, `?access_token=`) are redacted too, in every mode. | `captureRaw`: `"redacted"` (default, no bodies), `true` (full bodies, for debugging), `false` |
| Local files | A local media path must resolve inside `roots`: in a prompt, in a loaded session, and in media a tool returns with `toolContent`. Links are followed the way the file is opened, so `link/..` means the parent of the link's target. `[]` denies all. Unset means unrestricted. The `media/` folder of the agent's own saved session is always allowed in its conversation. | `fileAccess: { roots }` |
| URLs | A media URL that the SDK downloads itself (for example audio, a picture a tool returns, or an input of `generateImage`, `generateVideo`, `generateEmbedding` or `generateDecision`) may not point to a private, loopback or link-local host, however it is written (an IPv4 address inside an IPv6 one too), including what DNS returns. A name whose address cannot be looked up is refused too. Redirects are re-checked and the size is capped. A link the provider fetches itself is sent as it is. For a file on your intranet, read it yourself and pass the bytes or base64. | Automatic |
| Tool errors | Stack frames are dropped. URL credentials and every absolute path are removed: POSIX (`/tmp/…`, `/app/…`), Windows (`C:\…`), UNC (`\\server\share`) and `file:` URLs. Web URLs are kept. | `redactError` |
| Worker traces | Visible only to the agent that started the worker. Results are branded, so a tool cannot forge them. | Automatic |
| Sessions | The shape is checked on load. Files are created `0600` and folders `0700`. | `fileAccess` |

## Hardening checklist

- Set a finite `maxTurns`, a `limits.deadlineMs` and a `budget`.
- Set `fileAccess.roots`.
- Leave `captureRaw` at `"redacted"`.
- Make tools validate their own input and honor `ctx.signal`.
- Keep secrets out of `instructions`.
- Treat web content that a tool fetches as untrusted. It can try to give the model instructions.
- Log with `telemetryBus`.
- To require approval for a tool, use the `beforeTool` hook, or ask inside `execute` and refuse with `ctx.stop(reason)`. See [Tools](tools.md#ask-for-permission).

## Known limitations

Current limits in `1.x`:

- **One process per session folder.** A saved session is locked. A second process that opens the same session fails fast with a `ConfigError`. A lock left by a killed process is taken over. Local disks only. See [Sessions](sessions.md#one-process-per-session).
- **Durable writes.** Files are written with `fsync`, a `.bak` copy and an atomic rename, so a crash or power cut never leaves a half-written file. Telemetry files are appended without `fsync`.
- **Scheduled actions** run only while your process is alive, and only if the creating agent is still referenced. See [Scheduled actions](scheduled-actions.md#limits-to-know-about).
- **`thinking.budgetTokens`** is accepted but not forwarded to any provider.
- **History is sent again each turn.** Providers other than Google need the whole history on every call. With `persist.file` the whole snapshot is rewritten at each step. With `persist.dir` a journal is appended instead.
- **Memory.** An idle process that imported the SDK uses about 40 MB: Bun about 17 MB, `zod` about 10 MB and the SDK about 15 MB. The model catalog is read lazily and is small. 100 parallel streaming runs add about 17 MB at their peak. `bun run bench` measures both. The SDK is not yet tuned for very small hosts.
- **Reply size.** The SDK stops reading a provider reply that is too large and cancels the connection: 64 MB for a chat reply, 256 MB for pictures, vectors and decision answers, 1 MB for an error body and 512 MB for a downloaded video. A reply over its cap is a `ProviderError` that is not retried. A misconfigured or hostile endpoint cannot fill the memory of a small host.
- **The address check** resolves DNS before it calls `fetch`, so a small DNS-rebinding window remains.
- **Local disk only.** Network drives are not supported.
