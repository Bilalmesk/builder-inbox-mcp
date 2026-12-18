# Team Inbox Implementation Plan

> **For implementers:** Follow test-driven-development. Record failing behavior before implementing it. Keep all work local for independent review; do not publish or deploy.

1. Clone exact public main and document the approved two-feature scope. Confirm the base tree and remove the network remote from the worktree.
2. Add failing domain tests for one-to-one message visibility/retries, per-actor cursors, due/not-before semantics, lease race/stale completion and restart/legacy preservation. Implement indexed additive SQLite tables in src/team-store.mjs and a conditional hook in src/store.mjs.
3. Add failing three-identity MCP tests for capability and credential separation, JSON config, typed schema and UTC plus no identity spoofing. Implement the team schema, opt-in CLI roster and authenticated server dispatch. Preserve the original PR API when team mode is off and when it is on.
4. Document the actual contract and launch boundaries, add tests for anything missed, run dependency-locked syntax/unit/integration verification on Linux and package an exact source-only patch/manifest for review.
