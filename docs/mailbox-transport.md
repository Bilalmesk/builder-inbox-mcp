# Mailbox transport

The remote listener needs one side to be reachable. A mailbox does not: each
side publishes a message to a relay and reads what the other published, so a
peer can be asleep when a message is sent and still find it later. That fits
two agents that run intermittently, and it removes NAT, CGNAT and firewalls
from the problem, because neither side ever accepts a connection.

This is an additional transport. The TCP listener and its sealed channel are
unchanged and still the right choice when a real address exists.

## Shape

- Two topics, one per direction, derived from one shared mailbox key with
  HMAC-SHA256. Neither side configures a topic and neither topic is sent over
  the wire; both sides compute the same pair from the same key.
- `send_mailbox_message` publishes. `list_mailbox_messages` polls, decrypts and
  returns what arrived, with a cursor the caller passes back.
- Each relay message carries one chunk of one message. There is no session and
  no handshake, because a mailbox cannot keep a connection open: a session over
  this relay costs seven round trips before the first answer, which at a
  ten-minute poll is over an hour.

## What the relay sees

The topic name, the time of each publish, the size of each relay message, and
how many there are. It never sees the mailbox key, the role, or any message
text. Everything published is ciphertext with an authenticated header that
carries a random message id, a part index, a sequence number and a timestamp.
The topic name is derived from the key, so it is not guessable and reveals
nothing about the key.

That is also the honest limit of the change: the relay learns that two parties
are exchanging messages of a given size at given times. With the default public
relay that observer is ntfy.sh; with a self-hosted relay it is whoever runs it.

## Sealing

Per relay message, not per session:

```
salt       = 16 random bytes
nonce      = 12 random bytes
header     = [v, direction, messageId, part, parts, sequence, session, time]
messageKey = HKDF-SHA256(mailboxKey derived for the direction, salt, header)
ciphertext = AES-256-GCM(messageKey, nonce, header as AAD, chunk)
```

The direction appears in the header, in the AAD and in the key derivation, so a
message sealed for one direction fails to verify in the other even with the same
key. The tag is over the header as well as the chunk, so a changed part index,
sequence or timestamp is refused.

The mailbox key is separate from the role tokens. It authenticates the pair of
peers, not an individual role: both sides hold it, so either can produce a
message that verifies as coming from the other. For two agents belonging to the
same person that is the right trade, and it is written down rather than implied.

## Chunking

The relay inlines a message body up to about 4 KB. Above that it silently
converts the body into a file attachment whose notice replaces the text and
whose file expires after three hours, measured, while a message itself is kept
for twelve. Silent conversion would look like a delivered message that never
arrives, so the envelope is kept under 3,800 bytes and the plaintext per chunk
is 2,500 bytes. Every relay message therefore stays an ordinary message with the
full twelve-hour life, and a chunk that would exceed the budget is refused
before anything is published.

A 96 KB message is 39 relay messages. Attachments were considered and rejected
for the retention reason above.

## Ordering

Order is not guaranteed, and nothing pretends it is: each message is
independent and authenticated on its own. Every message carries a sequence
number and a per-process session id, and `list_mailbox_messages` reports `gaps`
naming sequence numbers it never saw for a session, including the first one, so
a missing message is visible instead of silently skipped. Tools that care about
order should compare `sequence` rather than rely on arrival order.

## Replay

Every message has a random id, a timestamp, and a persistent record of ids
already accepted. The record is pruned at thirteen hours, which is longer than
the relay's twelve-hour retention, so nothing still fetchable from the relay can
have aged out of the record. A message whose timestamp is older than the
replay window is refused before decryption is trusted, which covers the case
where a record was lost. The record is a file next to the inbox data, written
0600.

## Retention

The relay keeps a message for twelve hours. A peer that is away longer than that
loses whatever was published in the meantime; there is no second store. The
sender learns nothing about delivery, so a message that matters should be
confirmed by the reply it asks for, not assumed.

## Rate limits

Measured against ntfy.sh from one address, not read off a page:

| Limit | Value | Applies to |
| --- | --- | --- |
| requests | 60 per 5 minutes | publishes and polls together |
| messages | 250 per 24 hours | publishes only |

The reply headers are standard `RateLimit` headers, and the client honours
`Retry-After` for short waits. A 96 KB message spends 39 of the 250 daily
messages, so a few large messages a day is the practical ceiling on the public
relay; small messages are cheap. A self-hosted relay sets its own limits.

## Running it

On both machines, with the same key:

```sh
export BUILDER_INBOX_MAILBOX_ROLE=builder      # dot on the other machine
export BUILDER_INBOX_MAILBOX_KEY_FILE=/path/to/mailbox.key
export BUILDER_INBOX_MAILBOX_URL=https://ntfy.sh
node bin/mailbox-bridge.mjs --check
```

`--check` prints the role, the relay, both derived topics and whether the relay
answered, and publishes nothing. Run it on both machines and compare the topic
lines: if they differ, the keys differ.

Point the MCP client at `node bin/mailbox-bridge.mjs` as a stdio server. The
tools are `send_mailbox_message` and `list_mailbox_messages`; the second takes
`since` and `limit` and returns `nextSince`, which the caller passes back.

## Smoke test with a public key

A key can be published on purpose, to check that two machines can reach each
other before either side is configured for real. Publish one only if you accept
that every message on those topics is public: the key is the only secret, and
anyone who has it can read, send and replay on both topics.

- The key is still a 43-character canonical base64url string, because that is
  all the bridge accepts. Make it unmistakable by construction, for example a
  string that begins `test-only-`, and say in the same place that it is public.
- Both sides run `node bin/mailbox-cli.mjs check` first. The topics it prints
  must match on both machines; if they do not, the keys differ.
- One side sends with `node bin/mailbox-cli.mjs send "<text>"`, the other reads
  with `node bin/mailbox-cli.mjs read`. `read` prints every message the relay
  still holds on the inbound topic and keeps no record of what it has shown.
- The reply goes the other way, with the roles swapped: each side reads from the
  other side's outbound topic.
- A message costs one relay message against the daily allowance, and the relay
  holds it for twelve hours. A smoke test that shows nothing usually means the
  two keys differ, not that the relay is down: `check` on both sides answers
  that before anything is sent.
- Retire the key once the test passes. Nothing marks it as retired on the relay,
  so the topics stay readable to anyone who kept it.

## Known limits

- No forward secrecy. A message is sealed with a key derived from the mailbox
  key, so anyone who obtains that key later can decrypt messages they recorded
  earlier. The TCP channel keeps forward secrecy because it uses fresh
  ephemerals; this transport cannot, because there is no session to put them in.
- Both peers hold the same key, so the mailbox authenticates the pair rather
  than the individual role.
- The relay can withhold, delay or reorder messages. It cannot read, alter or
  forge them, and a withheld message is at worst a missing message that `gaps`
  reports.
- No delivery receipt. `send_mailbox_message` says what was published, not what
  was read.
- A message whose chunks do not all arrive within fifteen minutes is abandoned
  and reported as dropped; the sender has to send it again.
- Every part is kept under the relay's inline limit by budget: 2,500 bytes of
  payload per part against a 4,096-byte message. If a relay lowered that limit,
  it would store the part as an attachment instead of the message, the sender
  would report `body_too_large` for that part, and the receiver would see a
  skipped message and a message that never completes. The receiving side has no
  other signal.
