# Builder Inbox MCP v1 design

Builder Inbox lets a builder report what exact GitHub commit it tested and lets a reviewer acknowledge or record a verdict on that report. It never talks to GitHub. A CI link is inert metadata, not a signal that a run passed or that a repository action is authorized.

## Chosen approach

Use the official MCP TypeScript SDK with JSON Streamable HTTP and match the Node 24 runtime's built-in SQLite. This gives both local processes one inbox and serializes claims with a single database transaction. A JSON file would have to recreate durable locking across processes, and cloud storage or hosted OAuth would increase scope and expose a private handoff surface. A stdio-only prototype is easy, but would not exercise the explicitly requested two-client HTTP authorization boundary.

## Boundary and types

- HTTP allows POST /mcp at 127.0.0.1 only. Require exactly one matching Host, allow absent Origin or the exact loopback origin, reject forwarding headers, duplicate authorization and MCP session headers, and set hard request size/time limits. No browser CORS unlock, sessions, server notifications, URL fetch, shell/fs tools, external network or background actions.
- Two independent 256-bit base64url bearer tokens map to fixed roles. Authentication happens before JSON parsing. Do not store or log tokens or handoff content. Role-specific MCP servers expose only the tools each role can invoke; a client cannot supply role or owner claims.
- A configured repository is fixed for all storage and tool operations. A handoff is identified by positive PR number and full lowercase 40-hex head SHA; it includes full base and tested tree SHAs, a canonical HTTPS same-repository GitHub Actions run URL, one or more terminal check statuses (passed, failed or skipped), and an optional short known-risk string. The endpoint stores builder claims, not independent proof. Handoff data is immutable: exact retry returns the existing row; different evidence at the same key is a conflict. Wait for check results before submitting; corrections to a recorded head are handled out of band.
- A reviewer can list queue entries, acknowledge the exact tuple, and record one immutable verdict on that tuple; identical retries are safe. A different head is entirely independent. No verdict implies permission to write or merge.
- A role may claim a handoff by exact tuple for 1–900 seconds; at most one head can be actively claimed per PR, regardless of role. Ownership is derived from the authenticated role. The active row stores an opaque UUID lease, expiry, and owner. Different roles cannot renew or release another lease. A repeat claim by the owner returns the same lease without extending expiry. On expiry either role can get a fresh lease. Old lease IDs never release a replacement. Claims are coordination only, not an authorization grant; acknowledge and review are separately role-guarded.
- Store all state in a private locally chosen SQLite path. Use transactions and a uniqueness constraint for claim and handoff races. Retain records without automatic cleanup. CLI logs only a static startup/shutdown notice or generic failure.

## Evidence and limits

Exercise the real SDK over localhost with two roles and no live accounts. Test malformed/unauthenticated/cross-role HTTP calls, host/origin, input bounds, same-repository CI links, immutable exact-head behavior, transaction contention and expiry using an injected clock, and close/reopen storage. No direct integration with a hosted Dot or connector, nor production OAuth or TLS, is in v1.
