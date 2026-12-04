# Analyst visual checks

The requesting browser is the only renderer. After saving and reading back a board, Assistant requests capture once by default. Its open chat renders an authorized, read-only canvas in temporary same-origin frames at desktop and narrow widths. Bounded PNGs return to the original Assistant turn; no page navigation, server browser, or separate inspector is involved. Leaving the chat can interrupt capture. The board stays saved and reopening does not replay screenshots or restart image delivery.

## Configuration and upgrade

- Apply queue migrations through `36_add_browser_capture` before starting. All app replicas must share the same primary PostgreSQL queue schema.
- When upgrading from a server-renderer release, drain it and verify old browser processes are gone before starting this release. Do not clear a legacy cleanup fence just because its job or lease expired; use the old release's runbook to recover only a confirmed attempt.
- Enable `AI_ANALYST_ENABLED=true`, `AI_ANALYST_VERIFIER_ENABLED=true`, and `AI_ANALYST_RENDER_QUEUE_ENABLED=true`. No launcher, backend selector, browser binaries or worker flags are required. Disable the verifier when only save and readback are wanted.
- Keep the capture page and authenticated API on the chat origin. Configure the approved ingress for SSE and private uploads of up to approximately 8 MiB. Run the [build-bound vision preflight](ai-analyst-vision-preflight.md) before enabling handoff.

## Status and data handling

One visual check per authenticated user is active across app replicas. The slot covers capture, handoff, and the live Assistant turn; no global active slot limit is used. Retention is bounded to 64 jobs per schema and 8 per principal. Browser capture is bounded to 60 seconds from enqueue; up to six PNGs (1 MiB each) are stored temporarily and cleared on handoff or expiry. PostgreSQL access, backups and WAL are still subject to the deployment's data-handling policy. Polling returns status only, and neither pixels nor image tool blocks are replayed from chat history.

`rendered` means Pi acknowledged image delivery, not that the board passed inspection. The screenshots come from the user browser, not an independently attested renderer. Report what is visible and any gaps; do not use images to certify data correctness. Without an image, report visual check pending or failed, never visually verified.

## Acceptance

In a private target environment, sign in and ask for a synthetic board without separately asking for screenshots. Confirm desktop/narrow capture and that the live Assistant describes a known detail visible only in the images. Reopen chat to verify only text is retained. Test wrong-owner and stale-revision rejection, cancellation, and browser failures without deleting the saved board. Local Playwright and PostgreSQL tests cover synthetic capture and queue behavior; they do not qualify Cloudera CML or the live vision provider.
