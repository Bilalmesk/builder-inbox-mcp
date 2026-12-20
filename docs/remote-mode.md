# Remote mode: a sealed channel between two hosts

The default inbox is loopback only, which is right when both clients run on
one machine. Remote mode exists for the case where they do not: the builder
runs here, the reviewer runs on another host, and the two still need to share
one inbox without a tunnel, a reverse proxy, or a public URL.

Remote mode is off by default. When it is off, nothing in this document
happens and the server behaves exactly as before.

## Design in a few lines

Remote mode adds a second listener next to the loopback one. It speaks a small
binary protocol instead of HTTP, so a client that does not hold a role key
gets no bytes back at all: no banner, no error page, no TLS hello, nothing to
knock on. A connection proves the key in its first flight, before the server
writes anything. After that both sides derive per-connection session keys from
fresh X25519 ephemerals mixed with the role key, so a later leak of the key
does not open a recording of an earlier session, and a replayed recording does
not authenticate. The client half is `bin/remote-bridge.mjs`, which a local
MCP client can start as an ordinary stdio server.

Each role key is the same 43-character token the loopback mode already uses:
`dot`, `builder`, or a team actor ID. Nothing new is invented to hold, and the
key is never transmitted, not even inside the encrypted channel. The role is
decided by which key authenticated, not by a claim in the request.

## Wire format

All integers are big-endian. `||` is concatenation.

```
client -> server, first flight (the only bytes a client may send unauthenticated)
  "BIBX" | version:1 | roleLength:1 | role | ephC:32 | mac:32

server -> client, only after the client mac verifies
  "BIBX" | version:1 | ephS:32 | mac:32
```

`mac` in the first flight is `HMAC-SHA256(helloKey, "builder-inbox sealed
client v1" | roleLength | role | ephC)`. The reply mac is the same over the
`server` label plus `ephS`. `helloKey` is `HKDF-SHA256(roleKey, "", "builder-inbox
sealed hello v1")`. A wrong or missing key fails this check, and the server
closes the socket without writing a byte.

Session keys:

```
shared   = X25519(clientEphemeral, serverEphemeral)
binding  = SHA-256("BIBX" | version | roleLength | role | ephC | ephS)
c2s      = HKDF-SHA256(shared, salt = roleKey, info = "…client-to-server v1" | binding)
s2c      = HKDF-SHA256(shared, salt = roleKey, info = "…server-to-client v1" | binding)
```

Frames in both directions:

```
length:4 | ciphertext:length | tag:16
nonce    = 0:4 | counter:8          (AES-256-GCM, counter starts at zero per direction per connection)
AAD      = length:4 | direction:1 | counter:8
```

A frame carries one JSON-RPC message. A counter is never reused because every
connection gets new keys, and a frame whose counter is not the next one fails
to authenticate.

Two size caps, and each sender and receiver pair uses the same number:

| Direction | Largest plaintext | Sender | Receiver |
| --- | --- | --- | --- |
| client to server | 64 KiB | `send` refuses locally with a size error | frame length check, read buffer sized from the same cap |
| server to client | 1 MiB | `send` refuses locally with a size error | frame length check, read buffer sized from the same cap |

A sender never writes a frame its peer would have to drop, and a reply the
client would refuse is reported to the caller instead of ending the
connection. The handshake is capped at 102 bytes.

Liveness and timeouts:

| Limit | Default | Effect |
| --- | --- | --- |
| handshake | 5 s | a socket that has not proved a key is dropped |
| frame body | 60 s | a frame that starts arriving must finish. The 1 MiB reply limit works out to 17 KB/s, about 140 kbit/s; a 100 KB reply needs 1.7 KB/s |
| idle | 120 s | an authenticated connection with no frame in that window is closed |
| keepalive | 20 s | the bridge sends a control frame and the server answers it, so a quiet session stays open |

`BUILDER_INBOX_REMOTE_IDLE_SECONDS` sets the idle limit, from 30 to 3600. Keep
it above the bridge's 20-second keepalive, which is why 30 is the floor.

## Threat model

Each row names the mechanism that closes it and the test in `test/remote.test.mjs`
or `test/remote-bridge.test.mjs` that shows it closed.

| # | Threat | What the attacker gets today | Mechanism | Test |
| --- | --- | --- | --- | --- |
| 1 | Passive observer on the path reads traffic | Nothing readable. Role name, frame sizes, timing, and that a port exists are visible | AES-256-GCM with per-connection keys from fresh X25519 ephemerals mixed with the role key. Keys are never sent | `no key material or message text crosses the wire in the clear` |
| 2 | Active attacker impersonates the host to the reviewer | Nothing. The client aborts before sending a frame | Server proves the key with an HMAC over the transcript, and session keys bind both ephemerals plus that transcript. A recorded server hello does not authenticate to a later client | `a client refuses a host that cannot prove the key`, `a client refuses a recorded server hello` |
| 3 | Anyone can knock on the port and get a reply | No reply of any kind. Not a banner, not a 401, not a TLS alert | The server verifies the client HMAC before writing its first byte, and destroys the socket on any failure | `the sealed listener answers nothing to a peer that cannot prove a role key` |
| 4 | Guessing a role key online | Not feasible and not measurable. 256-bit keys, constant-time compare, and no wrong-key signal to learn from | Failed attempts produce zero bytes, so there is no oracle to tune against. Connection cap and handshake timeout bound attempts | `the sealed listener answers nothing to a peer that cannot prove a role key` |
| 5 | Someone steals a role key | That role until the key is replaced, and only that role | The role is derived from the key that authenticated. A dot key cannot submit handoffs, a builder key cannot record a verdict, a team key gets only its capabilities | `the sealed listener carries the builder and reviewer flow for its own roles`, `sealed team actors see only their own capabilities` |
| 6 | Replay of a recorded session, or of one frame | No effect on stored state | Fresh ephemerals on both sides per connection, so old frames fail authentication under new keys. Inside a connection, the counter is part of the nonce and the AAD, so a repeated frame fails | `a recorded session cannot be replayed into the inbox`, `a frame replayed on its own connection is rejected and ends the connection` |
| 7 | Tampering with a frame on the path | Nothing. The frame is dropped and the connection ends | GCM tag over the ciphertext with the length, direction, and counter as AAD | `a tampered frame is dropped and changes nothing` |
| 8 | Oversized or malformed input | A closed socket or a local error, not a crash, a memory spike, or a dropped session | One cap per direction shared by sender and receiver, a read buffer sized from the same constant, a 5-second handshake timeout, a 60-second frame-body timeout, a 120-second idle timeout, a bound on unread reply bytes, and a JSON object check before anything reaches the tool layer | `a reply larger than 60 KiB arrives intact over the sealed channel`, `a client cannot write a frame larger than the request cap`, `a reply above the reply cap is refused locally instead of killing the peer`, `oversized and malformed frames are dropped without a reply and without stopping the listener`, `a frame that stops mid-body closes the connection`, `a handshake with an unusable key point is dropped without a reply`, `a frame whose plaintext is not a JSON object is rejected` |
| 9 | A role that is not Dot claims to be Dot | Nothing. The label is only a lookup hint | The server looks up the key for the named role and the MAC must verify under that key, over that role name. An unknown role, another role's key, or a proof made for a different role gets silence | `the sealed listener answers nothing to a peer that cannot prove a role key`, `a proof made for one role cannot be presented as another`, `sealed team actors see only their own capabilities` |
| 10 | Connection flooding | Slower service, and a full accept queue if it is a real flood | 64 authenticated connections, a separate budget of 16 unauthenticated sockets, at most 8 authenticated connections and 4 unauthenticated sockets per peer address, a 5-second handshake timeout, a 120-second idle timeout, silent drops, and the optional address allow list. A drop prints one static server-side line with the reason and the peer address, throttled per reason and address, and never reaches the client | `a per-address cap drops the excess and recovers when one closes`, `a budget for unauthenticated sockets keeps the listener serving`, `a client that closes and immediately reconnects is served`, `a capacity drop is logged with the address and nothing about the peer`, `the CLI logs a capacity drop with the address and no key material`, `the optional allow list drops every other address` |
| 11 | A key or message text in a log | Nothing. Startup prints the listen address only | No message bodies or keys in logs. Errors are static strings | `no key material or message text crosses the wire in the clear`, `actual CLI starts locally, accepts typed SDK operations, neither logs body nor tokens, and stores privately` |
| 12 | A connection from an address you did not expect | Dropped before a byte is read | Optional `BUILDER_INBOX_REMOTE_ALLOW` list, exact match on the peer address | `the optional allow list drops every other address` |
| 13 | Someone with access to the host itself | The inbox database, the keys in the process environment, and the server binary | Out of scope, and unchanged from loopback mode. Run it on a host you trust, with a private data directory | Not applicable |

What an attacker on the network can still observe: that some TCP port exists,
how many bytes flow and when, and the role name in a first flight if they can
watch it. None of that is a message, a key, or a way in.

Capacity is checked by tracking sockets rather than counting them, so a slot is
free as soon as the peer is gone even if its close event has not been delivered
yet. That matters for a client that restarts or reconnects per call: a refusal
there would look exactly like a wrong key. The drop itself is silent on the
wire, which is right for an attacker, so the server writes one line for whoever
runs it, naming the reason and the peer address and nothing about the role or
the key.

## Known limits

- The key is the whole boundary. Whoever holds a role key is that role, from
  anywhere the listener is reachable, until the key is replaced.
- There is no key rotation, no expiry, and no per-message signature. Changing
  a key means changing the environment variable on both sides and restarting.
- There is no TLS, no certificate, and no certificate authority. That is
  deliberate: it keeps the setup to one secret per role. The trade is that
  there is no second, independent authentication layer, and no cipher-suite
  negotiation to fall back on.
- Forward secrecy covers a later key leak, not a leaked session key. If an
  attacker records a session and also later gets the ephemeral secrets, the
  recording opens.
- Nothing here hides traffic volume, timing, or the existence of the port.
  A firewall rule is the right tool for those.
- The allow list is exact-match on the peer address. A reviewer on a moving or
  shared address cannot use it, and a shared address means everyone behind it
  is allowed.
- Remote mode does not change what the inbox is: it stores reports, verdicts,
  messages, and tasks. It still does not talk to GitHub, run commands, or act
  on stored text.
- The bridge exits when its connection closes, because a half-open bridge
  would silently fail every later call. The MCP client has to restart it. Most
  do this when a tool call fails.
- An idle session depends on the keepalive. If the bridge stops answering, or
  the server's idle limit is set below the 20-second keepalive, the connection
  closes and the client has to restart the bridge. A single frame body has to
  arrive within 60 seconds, which is about 17 KB/s for the largest reply.
- A request larger than 64 KiB is refused by the bridge itself, with a JSON-RPC
  error for that call. It is not forwarded.
- On a slow link the 60-second frame-body timeout is a floor: about 17 KB/s for
  the largest possible reply and about 1.7 KB/s for a 100 KB one. Below that the
  connection closes and the bridge has to restart.
- The sealed listener must be reached directly. Do not put an HTTP reverse
  proxy, a TLS-terminating proxy, or a port forward in front of it: the
  protocol is not HTTP, and those proxies will break it. A raw TCP forward
  would preserve the encryption, but it is untested and not supported.

## Running it

Generate one key per role and keep each one in the secret store of the host
that uses it. Never commit a key, paste one into a chat, or put one in a shell
command that lands in history.

```sh
node -p "require('node:crypto').randomBytes(32).toString('base64url')"
```

On the host that runs the inbox (the builder side):

```sh
export BUILDER_INBOX_REPO=example-org/example-repo
export BUILDER_INBOX_DOT_TOKEN="<reviewer key>"
export BUILDER_INBOX_BUILDER_TOKEN="<builder key>"
export BUILDER_INBOX_REMOTE=1
export BUILDER_INBOX_REMOTE_HOST=203.0.113.10     # the address to bind, required
export BUILDER_INBOX_REMOTE_PORT=8766             # optional, this is the default
export BUILDER_INBOX_REMOTE_ALLOW=198.51.100.7    # optional, exact peer addresses
export BUILDER_INBOX_REMOTE_IDLE_SECONDS=120      # optional, 30 to 3600
npm start
```

Startup prints both listeners:

```
Builder Inbox listening at http://127.0.0.1:8765/mcp
Builder Inbox sealed listener at bib://203.0.113.10:8766
```

A connection dropped for capacity is silent to the client and prints one line
here, for example:

```
Builder Inbox dropped a connection for capacity (limit for this address) from 198.51.100.7.
```

The reason is one of `connection limit`, `unauthenticated limit`,
`unauthenticated limit for this address`, or `limit for this address`. The line
never names a role or a key, and it is throttled to one per reason and address
per minute.

On the reviewer's host, configure the MCP client to start the bridge. The
command is the same for any client that launches stdio servers:

```sh
BUILDER_INBOX_REMOTE_HOST=203.0.113.10 \
BUILDER_INBOX_REMOTE_PORT=8766 \
BUILDER_INBOX_REMOTE_ROLE=dot \
BUILDER_INBOX_REMOTE_KEY="<reviewer key>" \
node /path/to/builder-inbox-mcp/bin/remote-bridge.mjs
```

Or point the client at the file with `BUILDER_INBOX_REMOTE_KEY_FILE` so the
key is not in the client's environment at all. Check the setup before wiring
it in:

```sh
node bin/remote-bridge.mjs --check
```

It connects once, prints the role and the tools that role can see, and exits
non-zero if the address or the key is wrong.

Rotation: replace the key on the server, restart it, then replace the same key
on the client and restart the bridge. Until both sides change, the client is
refused.
