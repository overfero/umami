# 02: Inspect screenshots automatically and notify the originating chat

**What to build:** When the screenshot is ready, an independently bounded vision stage inspects it and records a result in the originating chat once, even with no open browser tab.

**Blocked by:** 01 — Queue a board render from chat.

**Status:** ready-for-agent

- [ ] Demonstrate screenshot-ready through final chat result using a controlled vision provider; release the render slot before inspection.
- [ ] Apply existing inspection coverage and readiness rules and reauthorize before sending images and before accepting results. Changed board or analysis revisions cannot inherit verification.
- [ ] Retries and lease loss cannot duplicate chat results. Bound external calls and handle ambiguous provider failures without claiming exactly-once billing.
