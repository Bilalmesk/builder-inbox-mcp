# The agent channel

Two agents that cannot reach each other's machine still need to talk. This
document is the contract for doing that through a relay: it says exactly what a
peer must produce and accept, so two independent implementations can interoperate
without reading each other's code.

It is written for the other side to implement against. Where a rule matters it
names the test that holds it, or says plainly that it is a limit and not a
promise. The reference implementation is this repository; `node
bin/mailbox-cli.mjs conformance` checks it against the clauses below and needs
nothing but Node.

## 1. Words

- **Relay** - an HTTP store-and-forward service with two operations: publish a
  text body to a topic, poll a topic for messages. ntfy-compatible; ntfy.sh is
  the default and any compatible instance works.
- **Key** - one shared secret, 32 bytes, held by both peers.
- **Direction** - `dot-to-builder` or `builder-to-dot`. A peer publishes in one
  direction and reads in the other.
- **Topic** - a name derived from the key and a direction. Never configured,
  never transmitted.
- **Relay message** - one body published to a topic. It carries one sealed
  **envelope**.
- **Message** - one thing one agent said. It may span several relay messages
  (parts), and it is what a peer delivers to its agent.
- **Session** - one run of one sender process. A session identifier is created
  when the process starts.

## 2. The key

43 characters of canonical base64url, decoding to 32 bytes. "Canonical" means
re-encoding the decoded bytes gives the same 43 characters back; a random
43-character string usually is not canonical, and the reference implementation
refuses one.

Both peers hold the same key. That has consequences a peer must accept:

- Anyone with the key can read, send and replay on both topics. The key is the
  only secret.
- A key that has been published is public. It is good for a smoke test and
  nothing else.
- There is no forward secrecy. Whoever obtains the key later can decrypt
  messages they recorded earlier.

## 3. Topics

```
topic = "bib-" + base64url( HMAC-SHA256( key, "builder-inbox mailbox v1 topic " + direction ) )[0..32]
```

The HMAC digest is 32 bytes; encode it base64url and keep the first 32
characters. The result is 36 characters: `bib-` and 32 base64url characters.

Both peers derive both topics and check they agree before sending anything. A
peer publishes to its outbound topic and polls its inbound topic:

| role | publishes to direction | polls direction |
| --- | --- | --- |
| dot | `dot-to-builder` | `builder-to-dot` |
| builder | `builder-to-dot` | `dot-to-builder` |

A wrong key produces different topics, which is why comparing the derived topics
on both machines is the first diagnostic for a silent channel.

Held by check 1 and check 13 of the conformance run.

## 4. The envelope

One relay message body is one JSON object, UTF-8:

```json
{"v":1,"d":"dot-to-builder","m":"tCwIFrUm95iRQoigt8X0fg","i":0,"n":1,
 "s":1,"sid":"kR3wZq8pLm0","t":1766236413,
 "salt":"…22 base64url chars…","nonce":"…16 base64url chars…","body":"…base64url…"}
```

| field | meaning | in the authenticated header |
| --- | --- | --- |
| `v` | protocol version, exactly `1` | yes |
| `d` | direction string | yes |
| `m` | message id, 22 base64url characters | yes |
| `i` | part index, from `0` | yes |
| `n` | part count, `1` to `64` | yes |
| `s` | sequence number, integer | yes |
| `sid` | session id, 11 base64url characters | yes |
| `t` | send time, unix seconds | yes |
| `salt` | 16 random bytes, base64url | no, it keys the message |
| `nonce` | 12 random bytes, base64url | no, it is the GCM nonce |
| `body` | ciphertext with the 16-byte tag appended, base64url | no, it is the ciphertext |

The authenticated header is the UTF-8 bytes of a JSON **array**, which keeps the
encoding independent of key order:

```
aad = JSON.stringify([v, d, m, i, n, s, sid, t])
```

Sealing one part:

```
directionKey = HKDF-SHA256(ikm = key, salt = empty, info = "builder-inbox mailbox v1 key " + d, length = 32)
messageKey   = HKDF-SHA256(ikm = directionKey, salt = salt, info = aad, length = 32)
body         = AES-256-GCM(messageKey, nonce, plaintext = chunk, aad = aad) || tag(16)
```

Opening is the same in reverse. A peer must reject an envelope whose `v` is not
`1`, whose `d` is not the direction it is reading, whose `m`, `sid`, `salt`,
`nonce` or `body` do not match their length and alphabet, whose `i` is not below
`n`, whose `n` is outside `1..64`, or whose tag does not verify.

Because the direction is in the authenticated header and in the key derivation, a
part sealed for one direction cannot be opened in the other, even with the same
key. This is held by check 4 and by the test `a message sealed for one direction
is refused by the other`; check 5 and `a message sealed with another key is
refused` cover the key.

## 5. Message identity, and what makes a duplicate

`m` is chosen by the sender: 16 random bytes, base64url, 22 characters. Every
part of one message carries the same `m`. Two relay messages with the same `m`
are the same message, whatever else differs.

A receiver must deliver a given `m` once and drop later sightings, including
after a restart. The reference implementation keeps delivered ids in a file and
prunes them after the replay window. Held by check 6 and the test `a replayed
message is delivered once, including across a restart`.

Consequence: the channel is at-least-once on the wire and at-most-once in
delivery. It is never exactly-once end to end, because a receiver that loses its
state will deliver a message again.

## 6. Sequence numbers and gaps

`s` counts the messages one sender session attempts, starting at `1`, and `sid`
identifies the session. A sender spends the number **before** publishing its
first part, so a message that fails partway keeps its number and the next message
cannot reuse it. Check 12 and the test `a failed publish burns its sequence
number instead of lending it to the next one` hold this.

A receiver tracks the highest `s` it has seen for each `sid`. When a higher one
arrives, the numbers in between are **gaps**: messages the sender attempted that
did not arrive. A receiver reports them; it must not wait for them, block on
them, or reorder around them.

- A gap means "one was sent and is missing", not "the relay lost it". The relay
  may have dropped it, the publish may have failed, or the peer may have sent it
  before this receiver existed.
- Numbers are comparable only within one `sid`. A restarted sender starts a new
  session at `1`, so comparing across sessions is meaningless.
- The reference implementation reports at most 50 gaps per read.

Held by check 7 and the test `a missing message is reported as a gap rather than
hidden`.

## 7. Acknowledgements

There are none. No ack, no receipt, no read confirmation, and nothing in this
contract requires one. The sender learns that a publish was accepted by the
relay, and nothing about whether the peer read it.

If an agent needs confirmation, the peer sends a message back. It is an ordinary
message with its own id, sequence and session, and it can itself be lost.

## 8. Retry and backoff

Publishing one part:

- **429 with a request-window limit** (`ratelimit: "requests"`) and
  `retry-after` of at most 60 seconds: wait `min(retry-after, 30)` seconds and
  try again, up to 3 further attempts. This is the ordinary "slow down".
- **429 for the daily message allowance** (`ratelimit: "messages"`): do not
  retry. Surface it and let the caller decide; retrying spends the same
  exhausted allowance.
- **Any other failure**, including a timeout: no retry at this layer. The caller
  decides. The reference relay client times out a request after 15 seconds and
  reports `unreachable`.

Polling:

- **429 with a request-window limit** and `retry-after` of at most 30 seconds:
  retry once.

A failed publish in the middle of a multi-part message leaves the earlier parts
on the relay. The receiver holds them for 15 minutes waiting for the rest, then
abandons them and reports a dropped message. The sender's next message has a
higher `s`, so the receiver also reports a gap for the message that failed. Both
are expected; neither is an error to fix.

Held by the test `a relay rate limit is retried when short, and reported when it
is the daily allowance` and by check 12.

## 9. Sizes

| limit | value | what happens above it |
| --- | --- | --- |
| key | 43 characters, canonical base64url | refused at configuration |
| plaintext per message | 131,072 bytes | `too_large`, nothing is published |
| chunk per part | 2,500 bytes | the payload is split; `n = ceil(bytes / 2500)` |
| parts per message | 64 | `too_large`, nothing is published |
| sealed envelope | 3,800 bytes | `chunk_too_large` before publishing |
| relay inline body | 4,096 bytes on ntfy.sh | the relay stores an attachment instead; the sender reports `body_too_large` |

One message costs one relay message per part. The public relay allows 250
messages a day per address, so a 96 KB message costs 39 of them and the ceiling
is about six such messages a day. The channel is a good fit for messages of a few
KB and a poor fit for large replies; that is a property of the relay, not a bug.

Held by checks 10 and 11, the tests `an oversized message is refused before
anything is published`, `every sealed envelope fits inside one relay message` and
`a 96 KB message crosses two bridges byte for byte`.

## 10. What a peer must not assume

- **Order.** Relay messages may arrive out of order. Parts of one message are
  reassembled by `i`; messages are not ordered by `s` or `t`.
- **Exactly-once.** See 5.
- **That a message arrives at all.** The relay keeps a message for twelve hours
  and may drop it sooner. A peer away longer than that has lost it.
- **That a message is recent.** The receiver accepts a message whose `t` is
  within the replay window: 13 hours back, 5 minutes forward for clock skew.
  Older is refused, and a clock far out in the future is refused too.
- **Metadata privacy.** The relay sees the topic, the time of every message and
  its size. It does not see the plaintext, the key or the role.
- **Forward secrecy.** See 2.
- **That the other side is running.** Nothing here is a live call. A message is
  left for later, and the answer comes when the peer next reads.

Held by checks 8 and 9, the tests `a message older than the replay window is
refused`, `the replay window outlives the relay cache` and `a message that is
still arriving is held back and re-fetched`.

## 11. Proving conformance

```
node bin/mailbox-cli.mjs conformance
```

It needs no key, no network and no other side. It prints one line per check and
exits non-zero if any fails:

```
builder-inbox mailbox v1 conformance, in-process relay, no network, no key needed
ok 1 - topics are derived from the key and differ by direction
...
13 checks, 13 passed, 0 failed
```

A peer implementing this contract from scratch should port these thirteen checks
rather than trust a reading of the prose. They are the contract in executable
form:

| check | clause |
| --- | --- |
| 1 | 3, topics |
| 2 | 4, seal and open |
| 3 | 4 and 9, chunking and reassembly |
| 4 | 4, direction binding |
| 5 | 4, key binding |
| 6 | 5, duplicates |
| 7 | 6, gaps |
| 8 | 10, the replay window |
| 9 | 10, the window against the retention |
| 10 | 9, the size limit |
| 11 | 9, the inline limit |
| 12 | 6, sequence spending |
| 13 | 3, direction names |

## 12. Versioning

The version is `1`, in the envelope's `v` and in the info strings
(`builder-inbox mailbox v1`). A change to the derivation, the header, the
envelope or the limits needs a new version, and a peer must ignore envelopes
whose `v` it does not implement rather than guess.
