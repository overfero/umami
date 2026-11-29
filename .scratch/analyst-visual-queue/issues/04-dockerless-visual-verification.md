# 04: Run visual verification without Docker

**What to build:** Run the restricted Chromium worker natively on Linux with no Docker daemon or image dependency. Prove the complete background render and inspection path using native PostgreSQL (or managed PostgreSQL) and the Docker-free worker. Reuse the existing render evidence and vision inspection rules.

**Blocked by:** 01 for implementation; 02 and 03 for integrated acceptance.

**Status:** ready-for-agent

- [ ] Provide an explicit trusted Linux launcher that fails closed if host isolation is unavailable; never fall back to a plain browser or Docker in this mode.
- [ ] Prove worker file, secret, process and network isolation, resource bounds and cancellation cleanup on a supported host. Keep privileged setup outside the application; do not weaken shared host security policy to get a passing test.
- [ ] Demonstrate the 12-widget board renders and its images are inspected and recorded in the originating chat, with the configured parallel render cap, without Docker. Document install, diagnostics, and limits. Codespace compatibility is a separate check and a system limitation is not a pass.
