---
name: xp-mcp-server
description: Work with the MCP server embedded in VSCode-XP to inspect SIEM content, run saved tests, review changes, and apply authorized metadata, localization or expectation updates. Also use when diagnosing or extending this server.
---

# VSCode-XP MCP server

The optional MCP server in VSCode-XP runs inside the VS Code Extension Host and exposes 52 `xp_*` tools over loopback Streamable HTTP. It uses the extension's runners, result store and guarded writers. When reading this guide through MCP, resolve linked documents relative to `xp://docs/SKILL.md`.

## Connect and establish scope

Use an open trusted VS Code window containing the intended KB. MCP requires Node.js 20 or later in the VS Code Extension Host. Update VS Code if the endpoint command reports an older host runtime. Enable `xpConfig.mcp.enabled`; select a port (`0` chooses a free one). Obtain the endpoint and token using **XP: Show MCP Server Endpoint**. A persistent token of at least 16 characters belongs in User settings (`xpConfig.mcp.token`), never in the KB or a shared settings file. Send `Authorization: Bearer <token>`.

Call `xp_workspace_status` first: retain its `rootId`, check readiness and actual capabilities. Do not infer the KB, SDK version, output path or readiness from this document. Do not log the token. If unavailable, inspect the active profile/version and settings; do not silently install extensions or change toolchains.

For connection diagnostics and a read-only smoke check, read [TROUBLESHOOTING.md](TROUBLESHOOTING.md). Tool schemas returned by `tools/list` are authoritative; [TOOLS.md](TOOLS.md) explains their effects.

## Common workflows

- Read/review: `xp_content_search` → `xp_content_read`; use `xp_tests_list/read` for cases. A test-file path can identify its owner.
- Run: `xp_tests_run` → poll `xp_jobs_status` → `xp_jobs_results` / `xp_tests_results`. Runs use saved files and never save dirty UI forms. Cancel via `xp_jobs_cancel`; wait until cancellation settles before retrying.
- Update expected: inspect differences → `xp_expectations_preview` → review selected changes → authorized `xp_expectations_apply`. Passed tests may add unasserted fields. Normalization uses unit-test semantics (no appendix-only additions); integration uses correlation semantics. Existing integration `labels` may change or be removed, but absent `labels` are not added. Replacement is not proof of a passing test: rerun when needed.
- Metadata/localization/table: read → preview → authorized apply with the returned `expectedEtag`. Quick localization check is static; it is not SDK localization coverage.
- Changes: `xp_changes_discover` → diff → `xp_changes_check` with the fingerprint. `relations_find` gives dependency evidence; `changes_check mode=using` checks actual test-input membership. Relations alone are not an affected-test result.

Read-only review does not authorize any `*_apply`, deletion, staging, commit, push, toolchain change or expectation acceptance. Preview changes first; apply only the requested scope. Never overwrite intervening user changes. `CONTENT_CONFLICT`/`STALE_PLAN` require a fresh read/preview, not a forged etag. A plan is server-owned, expires after 30 minutes and cannot be applied concurrently.

## Boundaries

- SDK jobs can take minutes; they return `jobId` rather than holding a tool call open. Readiness and progress are not PASS.
- `failed` assertions and execution `error` are different; inspect the SDK cause before accepting replacements.
- When the combined hash is the only missing field and its components match, an integration result returns `status: warning`, `sdkStatus: failed`, and `presentation.reason: missing-aggregate-hash`. Keep the original SDK outcome and actual event when reporting the result. Expectation replacement cannot remove the assertion on the combined hash.
- Pass `xp_changes_check` the same `scope`/`targetRef`/`sourceRef` as `xp_changes_discover`, with its `fingerprint`. `local-mr` checks the saved working tree against the merge base; `branch` checks an immutable source-branch snapshot (results in a separate store). A change to the set during the run returns `WORKSPACE_CHANGED`; rediscover and rerun.
- NF owns unit tests, not integration tests. AR has integration tests but no unit workflow. Copy-with-new-identity is CR-only. Docker package import/export is unavailable.
- NF rename changes derived event IDs and matching metadata/localization/expected identities, while preserving raw data and unrelated observed strings. Review downstream references before authorizing it.
- Root checks, locks and etags reduce races; they do not justify blanket writes. Report unverified scenarios explicitly.

## Extend the implementation

Implementation changes require an available source checkout and the user's authorization. Keep changes local. Ask for authorization before committing. Do not push commits or publish packages.

In the source checkout, reuse shared queues, freshness checks and transactional writers. Add a regression test for changed behavior and verify cancellation, stale data and UI/MCP interactions appropriate to the change. [Architecture](ARCHITECTURE.md)

Run `npm run typecheck` and `npm test` for type checks and the Extension Host suite. Run the relevant native tests and `npm run compile` to verify the build. Use the read-only smoke check to verify the MCP connection. [Troubleshooting](TROUBLESHOOTING.md)
