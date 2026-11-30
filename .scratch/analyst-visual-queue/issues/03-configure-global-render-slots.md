# 03: Configure deployment-wide render concurrency

**What to build:** Operators can configure active renders across worker replicas, defaulting to two overall and one per user. An admitted job holds its slot from query preparation through render cleanup, not during inspection.

**Blocked by:** 01 — Queue a board render from chat.

**Status:** resolved

**Superseded requirement:** Ticket 03 validated the original global-limit design. The operator subsequently replaced it with one active visual verification per authenticated user across render and inspection, with no global active limit. The Docker-free integration work implements and validates the new rule; the evidence below remains historical.

- [x] Exercise at least two workers against the same PostgreSQL queue and show that neither total nor per-user limits can be oversubscribed, while eligible work can progress.
- [x] Test a configured override and invalid settings, and demonstrate safe behavior when workers fail or lose leases. Document multi-worker configuration, limits, and rollback.

## Validation evidence

- **Tested revision `369ae9c291326fb0a77670f7e451806fd74f30e6`:** The reported Codespace retry log `validation-369ae9c2.log` emitted `E2E_PASS`. Next.js built in 100 seconds, and all seven PostgreSQL integration cases passed. The browser ran in restricted Docker. The test-only PostgreSQL fixture used loopback port `25433` to keep the live database isolated.
- **Implementation revision `5879b1533`:** TypeScript passed at this revision. The final fix changed only the integration test fixture.
- This closes only deployment-wide render concurrency. It is not Docker-free or production acceptance. The Docker-free final acceptance requirement and Ticket 04 remain open.
