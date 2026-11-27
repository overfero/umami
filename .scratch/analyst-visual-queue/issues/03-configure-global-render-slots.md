# 03: Configure deployment-wide render concurrency

**What to build:** Operators can configure active renders across worker replicas, defaulting to two overall and one per user. An admitted job holds its slot from query preparation through render cleanup, not during inspection.

**Blocked by:** 01 — Queue a board render from chat.

**Status:** ready-for-agent

- [ ] Exercise at least two workers against the same PostgreSQL queue and show that neither total nor per-user limits can be oversubscribed, while eligible work can progress.
- [ ] Test a configured override and invalid settings, and demonstrate safe behavior when workers fail or lose leases. Document multi-worker configuration, limits, and rollback.
