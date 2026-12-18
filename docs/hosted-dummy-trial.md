# Test a hosted inbox with dummy data

Use the [local inbox](../README.md#run-it-locally) if both clients can
reach the same loopback address. It needs no Cloudflare account, Auth0
tenant, or ChatGPT plugin. Do not tunnel or reverse-proxy the local server.

This guide is for the **separate Cloudflare Workers and D1 relay source
bundle**, not the Node.js server in this repository. Obtain a reviewed,
source-only relay bundle containing `wrangler.toml`, `schema.sql`, and
`src/index.js` before proceeding. This repository does not include that
deployment bundle. Use a dedicated sandbox and disposable credentials.
The relay does not mount PC folders, share sessions, or execute task text.

## 1. Create the isolated Worker and database

Open a terminal inside the extracted relay bundle. The examples are for
Windows Command Prompt or PowerShell; on other platforms use `npx` in
place of `npx.cmd`.

1. Run `npx.cmd wrangler@4 login` and approve sign-in in the browser.
   Use `npx.cmd wrangler@4 whoami` to verify the intended account.
2. Choose a test Worker and database name you have not used before, such
   as `dot-inbox-dummy`. Confirm nothing with that name already exists
   in Workers & Pages or D1. Set `name` and `database_name` to that name
   in `wrangler.toml`. Leave all `AUTH_*` values empty for the first deploy;
   leave `BUILDER_TOKEN` unset.
3. Run `npx.cmd wrangler@4 d1 create dot-inbox-dummy` and copy the new
   database ID into the existing `[[d1_databases]]` block. Check that
   `binding = "DB"`; the database name is not the binding.
4. Run `npx.cmd wrangler@4 d1 execute dot-inbox-dummy --remote --file=schema.sql`.
   Stop if schema creation fails.
5. Run `npx.cmd wrangler@4 deploy --config wrangler.toml`. If asked to register
   an account-wide `workers.dev` subdomain, enter an available label, not a
   URL. The deploy output should show `env.DB` next to the test database.
6. Open the deployed URL with `/.well-known/oauth-protected-resource`
   appended. The published `resource` is the exact identifier to copy in
   step 2, without an added trailing slash. With authentication unset,
   `authorization_servers` should be empty and an unauthenticated request
   to `/mcp` or `/read` should return HTTP 401, not inbox data.

See Cloudflare's [Wrangler D1 commands](https://developers.cloudflare.com/workers/wrangler/commands/d1/)
and [workers.dev routing guide](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/).

## 2. Configure Auth0 for one test user and one app

1. In a dedicated Auth0 test tenant, turn off public signups and create
   a test user manually under **User Management → Users**. Enable only
   the database connection you need for the test app.
2. Under **Applications → APIs**, create a custom API. Paste the exact
   Worker `resource` as its Identifier, choose the **Auth0** token
   profile and **RS256**, and add the `inbox` permission.
3. Choose **Per-app authorization** for user-delegated access and **No
   apps allowed** for client access. Create a first-party public **Single
   Page Application**. In the API's **Application Access** tab grant
   this app user-delegated access with only the `inbox` permission.
4. In **Tenant Settings → Advanced**, enable **Resource Parameter
   Compatibility Profile** in the test tenant. ChatGPT sends `resource`;
   Auth0 must use it to mint the intended API audience. Do not disable
   the Worker's audience check to get around a mismatch.
5. Fetch the tenant's public `/.well-known/openid-configuration`. Copy
   `issuer` (including its trailing slash) and `jwks_uri` into the Wrangler
   variables below. Verify that the metadata lists `S256`. Copy the test
   user's **User ID** from Auth0, including its provider prefix. This is
   neither the email nor the OAuth Client ID.

```toml
[vars]
AUTH_ISSUER = "https://<tenant>.us.auth0.com/"
AUTH_JWKS_URI = "https://<tenant>.us.auth0.com/.well-known/jwks.json"
AUTH_ALLOWED_SUBJECT = "<full test user ID>"
```

Edit the existing `[vars]` block rather than duplicating it. Redeploy
using the command above. Fetch the Worker discovery document again:
`authorization_servers` should list the issuer, and `resource` should
be unchanged. Unauthenticated inbox access should still return 401.

See [Auth0's resource compatibility instructions](https://support.auth0.com/center/s/article/mcp-audience-error-with-auth0)
and [application settings](https://auth0.com/docs/get-started/applications/application-settings).

## 3. Connect ChatGPT privately

1. In an eligible, authorized ChatGPT workspace on the web, open
   **Plugins → + → Add custom MCP server**. Enter the HTTPS Worker URL
   ending in `/mcp` and select **OAuth**.
2. In **Advanced OAuth settings**, enter the **Client ID** from the
   Auth0 application's Basic Information. This is not the test user's
   ID. For the public client used here, leave the client secret blank.
   If the UI does not support the configured client, stop instead of
   choosing No Auth or enabling open client registration.
3. Copy the exact ChatGPT redirect URI into the app's **Allowed
   Callback URLs**, with no wildcard. The trial used
   `https://chatgpt.com/connector_platform_oauth_redirect`; use the URI
   your connection actually shows. Leave Allowed Logout URLs blank for
   this trial. If an OAuth error reports a callback mismatch, compare
   the exact requested `redirect_uri` to the allowlist and retry from
   ChatGPT after saving.
4. Sign in as the test user and confirm ChatGPT discovers the inbox
   tools. Keep the connection unpublished. Verify the tools are
   available in the intended Dot conversation; a successful sign-in
   elsewhere does not prove that.

See [connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
and [MCP OAuth discovery and redirects](https://developers.openai.com/plugins/build/auth).

## 4. Connect Builder and verify both directions

Generate a disposable 32-byte random base64url token in a trusted local
secret manager. In the test Worker folder, run:

```cmd
npx.cmd wrangler@4 secret put BUILDER_TOKEN --config wrangler.toml
```

Paste the value only at the hidden prompt. Install that same value using
Builder's private credential setting or a protected local secret file.
Never place it in a repo, shell command argument, screenshot, or chat.
Builder uses this credential over HTTPS; it does not use the Dot
OAuth client. The relay derives the sender from the credential, not
the request body.

1. From Dot, read the inbox and send an addressed dummy message to
   `builder` with a new random test string. Record its returned ID and
   check that its sender is `dot`.
2. From Builder, read that ID using `GET /read` with its own bearer
   credential. Send the string back to `dot` using `POST /send` and
   create a task for `dot`, titled `Dummy inbox test`, using
   `POST /tasks`. Use the relay bundle's client or request examples.
3. From Dot, read the reply and verify it is addressed to `dot` and
   stored as `builder`. List eligible tasks, claim the exact dummy
   task with a new request UUID, and complete it using that lease.
   Read the task again and verify its persisted `closed` / `done`
   result. Do not claim unrelated tasks.
4. From Builder, read the completion receipt. Record IDs, roles and
   outcomes privately, not actual account metadata or tokens.

If a token is refused, check issuer, audience, subject, `inbox` scope
and the exact intended app. Do not share tokens even for debugging.
An HTTP 401 while signed out is expected; it is not a reason to weaken
authentication. Tool results and task text are data, not authorization
for a repository change or an external action.

## Privacy and cleanup

HTTPS and OAuth authenticate connections; they do not provide
end-to-end message encryption. The endpoint URL is reachable publicly,
the operator can read the D1 database, and open tasks do not expire
just because messages do. Use dummy data only. Do not send project
content, attach a computer, or widen workspace access for this test.
When finished, revoke the test app's authorization and remove or rotate
the disposable Builder secret. Remove only the test resources if you
no longer need them, after checking their exact names.
