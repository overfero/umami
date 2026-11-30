# 04: Run visual verification without Docker

**What to build:** Run the restricted Chromium worker natively on Linux with no Docker daemon or image dependency. Prove the complete background render and inspection path using native PostgreSQL (or managed PostgreSQL) and the Docker-free worker. Reuse the existing render evidence and vision inspection rules.

**Blocked by:** 01 for implementation; 02 and 03 for integrated acceptance.

**Status:** resolved

- [x] Provide an explicit trusted Linux launcher that fails closed; never fall back to a plain browser or Docker in this mode.
- [x] Prove Landlock file and secret restrictions, seccomp network and process-control restrictions, and cancellation and expiry cleanup on a supported host. The approved `landlock-platform` mode leaves aggregate resource bounds to the enclosing platform (no per-render cgroup); PIDs remain visible. No host policy was weakened.
- [x] Demonstrate full 12-widget render and controlled inspection without Docker, one durable result in the originating chat visible after reopening, concurrent progress for two authorized users, and one active verification per user through cleanup and inspection. Document host requirements and unsupported platforms.

## Answer

The final disposable Linux run used `c35155260` plus the accompanying fixture-only chat selector fix. PostgreSQL 16 applied migrations on a fresh schema (`schemaOnly: false`). The Landlock host proof returned five bounded PNGs for the synthetic canvas and passed isolation and cleanup canaries. The built browser fixture exercised two native replicas and complete controlled-provider inspection, reopened the exact originating chat without replaying a turn, and rejected a stale revision. All 12 same-schema PostgreSQL cases passed, `LOCAL_E2E_PASS` was emitted, and the temporary database stopped. The earlier Codespace run also confirmed overlap, but not the final history-reopen step.

Altare blocked `PR_SET_DUMPABLE`; neither Altare nor Cloudera/CML is qualified. Controlled-provider evidence does not qualify a live provider. No production deployment was performed.
