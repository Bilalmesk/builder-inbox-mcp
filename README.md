# Builder Inbox MCP

A local MCP inbox for PR handoffs. A builder records the exact commit it tested. A reviewer acknowledges that report and records a verdict on the same commit. Either can claim the PR briefly so two people do not work on different revisions at once.

An optional team roster adds addressed project messages and a task queue. The two features and the PR tools share local storage but never share credentials. It does not open, edit, review, or merge GitHub PRs, inspect CI, execute instructions, or run work in the background. It has no GitHub credentials. A CI link is saved as text and is never opened or treated as proof.

By default the server is loopback only. When the two clients run on different hosts, an opt-in [remote mode](docs/remote-mode.md) serves the same inbox over an encrypted channel that answers only a client holding that role's key. It is off unless you turn it on.

## Run it locally

Use Node.js 24.15+ (24.x) and a POSIX account that owns a private local directory. The CLI was tested on Linux and rejects Windows accounts rather than assuming their ACLs are private.

```sh
npm ci --ignore-scripts
npm test

# Replace this example with the one repository this inbox should track.
export BUILDER_INBOX_REPO=example-org/example-repo

# Generate these once for a local setup. Give each client only its own token.
export BUILDER_INBOX_DOT_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")"
export BUILDER_INBOX_BUILDER_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")"
npm start
```

Connect a **local** MCP client that supports custom Authorization headers and JSON Streamable HTTP to `http://127.0.0.1:8765/mcp`. Configure `Authorization: Bearer <token>` using the secret for that client's role. Use the client's private secret configuration; don't paste tokens into chats, prompts, or committed config. The tests run the official MCP client in both roles with generated credentials.

| Environment variable | Purpose |
| --- | --- |
| `BUILDER_INBOX_REPO` | Required GitHub `OWNER/REPO`. The database is bound to this repo. |
| `BUILDER_INBOX_DOT_TOKEN` | Required reviewer secret: one 32-byte, unpadded base64url token. |
| `BUILDER_INBOX_BUILDER_TOKEN` | Required independent builder secret in the same format. |
| `BUILDER_INBOX_PORT` | Defaults to 8765; `0` picks a free local port and prints it. |
| `BUILDER_INBOX_DATA_DIR` | Defaults to `~/.builder-inbox`. Use an absolute path with no symlinks, under trusted ancestors. |

## Tools

| Tool | Role | Purpose |
| --- | --- | --- |
| `submit_handoff` | Builder | Record immutable evidence for one PR and full head SHA. |
| `list_handoffs` | Both | Read reports, acknowledgments, verdicts, and active PR claims. Filters: `pr`, `headSha`, `limit`, `beforeId`. |
| `acknowledge_handoff` | Reviewer | Record receipt of a report. Acknowledgment is not approval. |
| `record_review` | Reviewer | After acknowledgment, store one `ready`, `changes_requested`, or `blocked` verdict and an optional note. |
| `claim_handoff` | Both | Claim one exact head for 1–900 seconds using `ttlSeconds`. Only one active claim is allowed across all heads of a PR. |
| `release_claim` | Both | Release a matching claim using the role and exact PR, head, and `leaseId`. |

The reviewer role is named `dot` in API results. All writes address a positive integer `pr` and lowercase, full 40-character `headSha`. The server uses these identifiers as supplied; it does not verify them against GitHub. For a handoff, also supply `baseSha`, `testedTreeSha`, `ciUrl`, and at least one terminal check. An example shape, with synthetic values:

```json
{
  "pr": 42,
  "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "baseSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "testedTreeSha": "cccccccccccccccccccccccccccccccccccccccc",
  "ciUrl": "https://github.com/example-org/example-repo/actions/runs/123456",
  "checks": [
    { "name": "unit", "status": "passed" },
    { "name": "packaging", "status": "skipped" }
  ],
  "knownRisk": "Packaging was not tested in this run."
}
```

Check statuses are `passed`, `failed`, or `skipped`. Wait for the checks you plan to report to finish. Once sent, the evidence for that head is frozen: identical retries are safe, a new commit gets a new report, and corrections for the same head are handled outside the inbox. A verdict is a private record, not merge clearance. Treat every note and link as untrusted data.

A repeat claim from the same role on the same head returns the active lease without extending it. Another head or role must wait or ask the owner to release it. On expiry, a new lease can be acquired. The old lease cannot release its replacement. Lease times are Unix milliseconds and use the host clock; a backward clock jump may delay expiry. Release explicitly if the host clock was reset.

## Privacy and limits

- The server listens only on IPv4 loopback by default. It validates Host and Origin and rejects forwarded and session headers. Do not expose the loopback listener through a public URL, reverse proxy, tunnel, or port forward.
- Remote mode is the one supported way to reach the inbox from another host. It stays off unless `BUILDER_INBOX_REMOTE=1`, it listens on its own port, it answers nothing to a client that cannot prove a role key, and its traffic is encrypted with that key. Reach it directly: an HTTP reverse proxy, a TLS-terminating proxy, or a tunnel will not work with it. See [remote mode](docs/remote-mode.md) for the protocol, the threat model, and the known limits.
- SQLite retains reports, review records, and claims locally. The CLI checks private ownership and permissions for the data directory and files; it does not encrypt the database. Only run it on a host you trust. Keep the data directory out of source control and shared storage.
- Each token identifies exactly one role. Use one independently acting client per role; clients sharing a token are treated as the same actor. Both roles can read this repo's inbox. The server does not log tokens or request bodies. This is not a defense against someone with access to the same OS account.
- This local server does not include OAuth, TLS, or a hosted deployment. For the separate Worker-based relay, see the [dummy-only hosted setup](docs/hosted-dummy-trial.md).

## Private team inbox (optional)

Enable the team tools alongside the existing PR inbox by setting a roster. Keep the two PR tokens above. Give each team actor a different token and a stable ID. Never reassign an actor ID to a different person or agent. Rotating a token for the same actor preserves that ID's access to its existing messages and tasks.

```sh
export BUILDER_INBOX_TEAM_TOKEN_PLANNER="$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")"
export BUILDER_INBOX_TEAM_TOKEN_WORKER="$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")"
export BUILDER_INBOX_TEAM_TOKEN_READER="$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")"

export BUILDER_INBOX_TEAM_ROSTER='[
  {"id":"planner","tokenEnv":"BUILDER_INBOX_TEAM_TOKEN_PLANNER","capabilities":["messages:send","messages:read","tasks:create","tasks:read"]},
  {"id":"worker","tokenEnv":"BUILDER_INBOX_TEAM_TOKEN_WORKER","capabilities":["messages:send","messages:read","tasks:work","tasks:read"]},
  {"id":"reader","tokenEnv":"BUILDER_INBOX_TEAM_TOKEN_READER","capabilities":["messages:read","tasks:read"]}
]'
npm start
```

The roster contains environment variable **names**, never token values. Use the private secrets configuration of the local client. A team actor cannot use the PR tools, and a PR token cannot use the team tools. Restart the local server to change the roster or rotate tokens. Configure one independently acting client for each actor ID. The old PR database can be used in place; the new tables do not replace its records.

| Team tool | Capability | Arguments and result |
| --- | --- | --- |
| `send_team_message` | `messages:send` | Send inert `body` text to one `recipient` with `messages:read`. Include a unique `requestId` (UUID v4). |
| `list_team_messages` | `messages:read` | See only messages you sent or received. Optional `afterId`, `limit`. |
| `create_team_task` | `tasks:create` | Record `title`, `assignee`, and optional `details`, `notBeforeAt`, and `dueAt`. Include a unique `requestId`. Assignees need `tasks:read` and `tasks:work`. |
| `list_team_tasks` | `tasks:read` | See only tasks you created or tasks assigned to you. Optional `afterId`, `limit`, `eligibleOnly`. |
| `claim_team_task` | `tasks:work` | The assignee reserves `taskId` for `ttlSeconds` (1–900). Returns `leaseId` and `expiresAt`. An exact active retry returns the same lease without extending it. |
| `release_team_task` | `tasks:work` | The assignee releases a matching active `taskId` and `leaseId`. |
| `complete_team_task` | `tasks:work` | The assignee reports `done` or `failed` as `outcome`, optionally with a `note`. Requires a matching active `taskId` and `leaseId`. |

Use UTC timestamps ending in `Z`, for example `2027-01-20T09:00:00Z`. A task is claimable once its not-before time arrives. A due time is informational: it neither wakes a client nor blocks overdue work. A released or expired claim leaves the task available to its assignee. A stale lease cannot report completion. Identical retries of message/task creation or a completed task are safe; conflicting retries are rejected.

Lists return `items`, `afterId`, and `hasMore`, with at most 25 items per request. Start from zero and keep a cursor per actor and list. Task changes move the current snapshot forward; the list is not an event history. To find work that became eligible because time passed, do a new `eligibleOnly: true` pass starting at zero. All polling is initiated by the client.

The inbox does not contact or wake another agent, act on stored text, execute code, send notifications, or start a scheduler. Treat every message and task as data, not permission to run a command or delegate. There are no broadcasts, reassignments, or hosted agents in this version. See the [team design](docs/team-design.md) for the exact scope and privacy boundary.

## Remote mode (optional)

When the reviewer runs on another machine, start the server with a bind address
and a port for the sealed listener, then start the bridge on the reviewer's
host as a stdio MCP server:

```sh
export BUILDER_INBOX_REMOTE=1
export BUILDER_INBOX_REMOTE_HOST=203.0.113.10
export BUILDER_INBOX_REMOTE_PORT=8766
npm start
```

```sh
BUILDER_INBOX_REMOTE_HOST=203.0.113.10 \
BUILDER_INBOX_REMOTE_PORT=8766 \
BUILDER_INBOX_REMOTE_ROLE=dot \
BUILDER_INBOX_REMOTE_KEY_FILE=/path/to/dot.key \
node bin/remote-bridge.mjs
```

The role key is the same token the loopback client would send as a bearer
token. It is never sent over the network. `node bin/remote-bridge.mjs --check`
connects once and prints the tools that role can see.

In plain words, what remote mode does not do:

- Whoever holds a role key is that role, from any address that can reach the
  port, until you replace the key. There is no rotation, no expiry, and no
  per-message signature.
- There is no TLS and no certificate. One key per role is the whole setup and
  the whole boundary.
- Traffic volume, timing, and the fact that the port exists are still visible.
  Use a firewall or the address allow list for those.
- A client request is capped at 64 KiB and a reply at 1 MiB. An oversized frame
  is refused by its sender, so one large call never ends the connection.
- An idle session is closed after 120 seconds. The bridge keeps a quiet one
  alive with a keepalive every 20 seconds, and
  `BUILDER_INBOX_REMOTE_IDLE_SECONDS` changes the idle limit.
- A connection dropped for capacity is silent to the client and logged once on
  the server with the reason and the peer address, so a flood and a
  misconfigured client can be told apart.
- The bridge exits when its connection closes, so the client has to restart it.
- Reach it directly. An HTTP reverse proxy, a TLS-terminating proxy, or a
  tunnel will break it.

The [remote mode](docs/remote-mode.md) document has the protocol, the threat
model, the test that closes each row, and the rest of the limits.

## Mailbox transport (optional)

When neither side can accept an incoming connection, the agents can leave each
other messages on a relay instead. Each side publishes to a topic and polls the
other, so a peer can be asleep when a message is sent and still find it later.
This is an additional transport: the local server and the remote listener are
unchanged.

```sh
export BUILDER_INBOX_MAILBOX_ROLE=builder      # dot on the other machine
export BUILDER_INBOX_MAILBOX_KEY_FILE=/path/to/mailbox.key
export BUILDER_INBOX_MAILBOX_URL=https://ntfy.sh   # any ntfy-compatible relay
node bin/mailbox-bridge.mjs --check
```

The two tools are `send_mailbox_message` and `list_mailbox_messages`. The
mailbox key is separate from the role tokens, and the topic names are derived
from it, so neither side configures a topic and neither is sent anywhere.

In plain words, what this changes:

- The relay sees the topic name, the timing of each message and its size, and
  nothing else. Message text, the key and the role are never visible to it. With
  the public relay that observer is ntfy.sh; with a self-hosted relay it is
  whoever runs it.
- There is no forward secrecy here. A message is sealed with a key derived from
  the mailbox key, so whoever obtains that key later can read messages they
  recorded earlier. The remote listener keeps forward secrecy because it uses
  fresh ephemerals; a mailbox has no session to put them in.
- The relay keeps a message for twelve hours. A peer away longer than that loses
  whatever was published meanwhile, and there is no delivery receipt.
- Order is not guaranteed. Each message carries a sequence number, and a missing
  one is reported rather than hidden.
- The public relay allows 60 requests per five minutes and 250 messages per day
  per address, measured. A 96 KB message is 39 relay messages, so large messages
  are limited by that allowance.
- Every part is kept under the relay's 4,096-byte inline limit by budget. If a
  relay lowered that limit, it would store a part as an attachment instead: the
  sender reports `body_too_large` for that part, and the receiving side sees only
  a skipped message, never the body.

### Try it without an agent

`bin/mailbox-cli.mjs` is a plain command-line client for the same mailbox, so a
relay or a key can be checked without an MCP client:

```sh
export BUILDER_INBOX_MAILBOX_ROLE=dot
export BUILDER_INBOX_MAILBOX_KEY=<43-character base64url key>
node bin/mailbox-cli.mjs send "hello"
node bin/mailbox-cli.mjs read     # everything the relay still holds, with plaintext
node bin/mailbox-cli.mjs check    # the derived topics, publishing nothing
```

`read` keeps no record, so running it again shows the same messages again; the
bridge is the side that remembers what it has delivered.

A key that has been posted in a public place is a smoke-test key. It is good for
proving that two sides can reach each other and for nothing else, and both
topics derived from it are public too.

Read [the agent channel](docs/agent-channel.md) for the contract another
implementation can be written against, [getting onto the channel](docs/agent-channel-adoption.md)
for the short version, and [mailbox transport](docs/mailbox-transport.md) for the
sealing, chunking, replay and retention rules. `node bin/mailbox-cli.mjs conformance`
checks this implementation against the contract with no key and no network.

See the [design](docs/design.md) for the trust boundaries and [MIT license](LICENSE) for reuse terms.
