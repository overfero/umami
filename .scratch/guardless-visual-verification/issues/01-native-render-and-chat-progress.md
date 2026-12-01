# 01: Render visual tanpa guard dan tampilkan progres di chat

**Status:** ready-for-agent

**Blocked by:** None (can start immediately).

**What to build:** In `native-managed`, render saved boards in CML without compiling or running a guard binary. Keep the Assistant turn open for a bounded render wait and show queued, rendering, and inspecting as distinct statuses. A saved board remains available when visual verification fails. The render tool hands screenshots to the Assistant in the same turn; the Assistant uses its conversation context to assess them. No background inspector for new chat jobs. The existing bounded model turn and gateway deadlines still apply.

- [ ] Native setup and launch work without Docker, Landlock, seccomp or a guard binary. Other modes keep their existing contracts.
- [ ] A claimed native render gets at most 60 seconds. On timeout, mark it failed, request teardown, and retain the cleanup fence if Chromium exit was not confirmed. No global limit on active renders; preserve per-user admission, the existing bounded retained-job backlog, and existing authorization.
- [ ] Chat waits up to 60 seconds from enqueue for the render outcome, then reports pending if still queued/rendering. Stream queued/rendering status, deliver bounded PNGs as image tool output after authority and build-bound image capability checks, and let the Assistant respond using the images and chat context. If render fails or no images were received, do not claim visual verification. Rendering alone is not inspection.
- [ ] Closing chat does not retract a durable job; queued work still revalidates authority. Reopening shows progress and the saved Assistant response if the turn completed; it does not replay screenshots or launch vision automatically. Gateway deadlines remain bounded.
- [ ] Verify launcher/queue failure paths, Assistant progress, and a synthetic desktop/mobile proof. CML target qualification remains separate.
