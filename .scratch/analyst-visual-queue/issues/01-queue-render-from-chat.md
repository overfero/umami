# 01: Queue a board render from chat

**What to build:** A visual request returns a queued status immediately and continues in a worker using PostgreSQL and the existing restricted renderer. The originating chat can display queued, rendering, screenshot-ready, stale, or failed status without reopening a chat stream.

**Blocked by:** None (can start immediately).

**Status:** resolved

- [x] A vertical test demonstrates chat enqueue, worker render, private status polling, and reload after closing the tab. Pending work survives restart; claiming and lease recovery do not allow stale workers to publish.
- [x] Keep the screenshots bounded, private, and expiring. Persist enough evidence for a later inspector, but never mark a board visually verified on render alone.
- [x] Unauthorized chat access, board revision changes, and permission revocation fail closed. Document how to start the worker and exercise the slice.

## Validation evidence

- **Exact integrated revision `ebfa553218dce8246ba1fb653f9a1718985c9f76`:** The supervisor verified the Codespace log `~/.umami-preview/visual-queue-01/validation-ebfa5532.log`. The checkout built successfully in 98 seconds. Across two app startups on the same synthetic PostgreSQL schema, the browser fixture queued from chat, closed the tab, and reopened the chat after restart to reach screenshot-ready using the real restricted Docker renderer. Cross-chat and foreign access were denied, and a board revision change invalidated the result. Three PostgreSQL integration tests passed, covering claim and recovery fencing, bounded attempts, and authority checks including source-access revocation. Final result: `E2E_PASS`.
- **Earlier revision (separate from exact-tip E2E):** TypeScript, OpenAPI (206/206), and generated-client checks passed; Vitest reported 211 passed and 11 skipped.
- [Worker and fixture runbook](../../../docs/ai-analyst-visual-queue.md) documents private, bounded, expiring screenshots and the server-only receipt for later inspection. Screenshot-ready does not mean visually verified.
