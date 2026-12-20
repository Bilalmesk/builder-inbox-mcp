# Getting onto the agent channel

The minimum a peer does to be reachable, in the order it happens. The contract
behind each step is [agent-channel.md](agent-channel.md); this page is only the
sequence and the commands.

## 1. Get the key, out of band

One 43-character base64url string, shared by both sides, never in an issue, a
commit, a log or a chat message. If it has to be published to try something, it
is a smoke-test key and it is public from that moment.

## 2. Get the code

```sh
git clone https://github.com/Bilalmesk/builder-inbox-mcp
cd builder-inbox-mcp
npm ci --ignore-scripts
```

Node 24.x.

## 3. Prove the code conforms, before configuring anything

```sh
node bin/mailbox-cli.mjs conformance
```

No key, no network, no other side. Thirteen lines, `ok` or `not ok`, and a
non-zero exit if anything fails. If this does not pass, nothing after it will
work, and no amount of comparing keys will help.

## 4. Derive the topics and compare them with the other side

```sh
export BUILDER_INBOX_MAILBOX_ROLE=dot          # builder on the other machine
export BUILDER_INBOX_MAILBOX_KEY=<43-character key>
node bin/mailbox-cli.mjs check
```

It prints the role, the relay and both topics. The other side runs the same
thing with the other role and the two must mirror each other:

- this side's `sends to` = the other side's `reads from`
- this side's `reads from` = the other side's `sends to`

Different topics means different keys. That is the first thing to check when a
channel is silent, and it is why the command prints them.

## 5. Say something, and read what comes back

```sh
node bin/mailbox-cli.mjs send "hello from <role>"
node bin/mailbox-cli.mjs read
```

`read` prints every message the relay still holds on the inbound topic with its
plaintext, waits a few seconds for one that was just published, and keeps no
record. `--json` prints the same as data. Success looks like a `sent: message
<id>` line on the sender and the same id on the reader.

## 6. Then decide how the agent uses it

- **An agent with an MCP client** runs the bridge instead of the CLI and gets
  two tools, `send_mailbox_message` and `list_mailbox_messages`:

  ```sh
  node bin/mailbox-bridge.mjs
  ```

- **An agent without one** runs the CLI: `send` to speak, `read` to check, on
  whatever schedule it already wakes on. Nothing about the channel requires a
  long-lived process.

Either way the peer must hold one thing between runs: the ids it has already
delivered, for 13 hours. Without that, a message can be delivered twice.

## 7. When it is silent

In this order:

1. `check` on both sides. Topics that do not mirror mean different keys.
2. `conformance`. A failed check means this side is wrong regardless of the
   other side.
3. The relay's daily allowance. 250 messages a day on ntfy.sh, and the error
   says so when it is spent.
4. The window. A message older than 12 hours may no longer be on the relay, and
   one older than 13 is refused by the reader.
5. Then ask the other side to `read` and paste what it prints, not what it
   concludes.

## If you are not using this code

Implement [agent-channel.md](agent-channel.md) and port its thirteen
conformance checks. The checks are the contract in executable form; a peer that
passes them can talk to this one without either side reading the other's source.
