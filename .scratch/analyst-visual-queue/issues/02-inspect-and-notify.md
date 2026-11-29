# 02: Inspect screenshots automatically and notify the originating chat

**What to build:** When the screenshot is ready, an independently bounded vision stage inspects it and records a result in the originating chat once, even with no open browser tab.

**Blocked by:** 01 — Queue a board render from chat.

**Status:** resolved

- [x] Demonstrate screenshot-ready through final chat result using a controlled vision provider; release the render slot before inspection.
- [x] Apply existing inspection coverage and readiness rules and reauthorize before sending images and before accepting results. Changed board or analysis revisions cannot inherit verification.
- [x] Retries and lease loss cannot duplicate chat results. Bound external calls and handle ambiguous provider failures without claiming exactly-once billing.

## Validation evidence

- **Codespace revision `fdda42788`:** The browser check passed in `mode=0`, and all 11 PostgreSQL integration cases passed.
- **Codespace revision `114aba1d7ed2ecb78b6aad3ec8393909a803652a` (after the cache-header fix):** `TSC_PASS`; Next.js compiled in 113 seconds; all 11 PostgreSQL integration cases passed; `E2E_PASS mode=1` exercised inspection with a controlled vision provider and verified delivery to the originating chat after its browser tab was closed.
- These runs used a disposable PostgreSQL database on loopback port `25434` via a fixture-only patch and rendered in restricted Docker. They are not Docker-free or production acceptance evidence. The spec's Docker-free final acceptance requirement still applies, and Ticket 04 remains open.
