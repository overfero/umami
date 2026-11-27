# 01: Queue a board render from chat

**What to build:** A visual request returns a queued status immediately and continues in a worker using PostgreSQL and the existing restricted renderer. The originating chat can display queued, rendering, screenshot-ready, stale, or failed status without reopening a chat stream.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] A vertical test demonstrates chat enqueue, worker render, private status polling, and reload after closing the tab. Pending work survives restart; claiming and lease recovery do not allow stale workers to publish.
- [ ] Keep the screenshots bounded, private, and expiring. Persist enough evidence for a later inspector, but never mark a board visually verified on render alone.
- [ ] Unauthorized chat access, board revision changes, and permission revocation fail closed. Document how to start the worker and exercise the slice.
