# FCL-Custom Launcher Optimization

## Goal

Optimize the launcher-side work that surrounds Minecraft Java runtime, in parallel with Renderer Lab. This is a general Android project: do not hardcode Honor/Xiaomi models or assume one GPU vendor. Keep the current stable branch unchanged.

The success criteria are lower launcher overhead, fewer avoidable background tasks during gameplay, predictable memory use, and measurable improvement in frame-time consistency where launcher-side contention is involved. Do not claim that launcher changes improve GPU rendering unless measurements show that.

## Scope

### A. Gameplay-time workload isolation

- Inventory all scheduled work that can continue after the game Surface/JVM becomes active: update checks, resource-center searches, image loading, repository scans, log polling, FPS/memory overlays, and diagnostics.
- Pause or reduce nonessential work while a game session is active; resume it when the session ends.
- Do not kill user processes or cancel essential game/runtime work.
- Use lifecycle-aware cancellation and avoid creating duplicate polling threads.

### B. Memory and cache discipline

- Audit bitmap/image caches and large temporary buffers.
- Reuse buffers only where ownership and thread-safety are clear.
- Release launcher-only references when the game session starts or the relevant screen is destroyed.
- Avoid arbitrary memory cleaners, forced GC loops, or aggressive cache eviction during gameplay.

### C. File and startup path

- Measure version discovery, library checks, asset extraction, config patching, and JVM preparation separately.
- Keep checksum-based extraction skips; avoid rewriting unchanged config files.
- Move only safe file/network work off the UI thread and preserve ordering for files required before launch.
- Do not change user game options or mod configurations unless the existing compatibility rule explicitly requires it.

### D. JVM/runtime configuration

- Inspect the existing memory and JVM argument builder before changing defaults.
- Any memory recommendation must use Android memory class / available-memory signals and leave headroom for the Android system, native renderer, textures, and mods.
- Do not blindly maximize -Xmx, add experimental GC flags, or force an FPS cap.
- Keep user overrides and per-instance settings intact.

### E. Diagnostics

- Add opt-in local diagnostics for launch-stage timings, memory snapshots, backend selection, and frame-time statistics where available.
- Keep reports on-device by default. Export only after an explicit user action and redact tokens, account data, and private paths.
- Distinguish average FPS from frame-time percentiles and 1% low.

## Source audit findings (initial)

- `JVMActivity` owns the game TextureView/Surface lifecycle and currently requests the highest same-resolution display mode when the in-game setting is enabled. This is a candidate for controlled A/B testing on different Android vendors, not a proven cause of stutter. Preserve the user's setting and provide a safe default; do not repeatedly fight the system refresh-rate policy.
- `JVMActivity.onSurfaceTextureUpdated` calls the magnifier capture hook. The magnifier implementation already returns immediately while hidden and throttles visible captures to approximately 30 captures/second. Do not waste time rewriting this without profiling evidence.
- `GameMenu` FPS and memory overlays use polling threads at one-second intervals when enabled. Audit lifecycle shutdown/restart behavior and avoid duplicate threads; these overlays should remain opt-in.
- `FCLGameLauncher.generateOptionsTxt()` performs per-launch option/config preparation. Its current option fix is narrow (touchscreen and legacy key bindings); do not attribute gameplay stutter to it without evidence.
- `FCLGameLauncher` contains renderer-specific compatibility config patches. Preserve these as compatibility behavior; make writes conditional on actual content changes and never overwrite unrelated user settings.
- Existing built-in JAR checksum generation avoids repeated extraction when files match. Preserve this optimization.
- Renderer selection and native-library packaging are handled by existing FCL components. Launcher optimization must not bypass the established renderer/plugin loading path.

## Implementation order

1. Instrument launch-stage timing and capture a baseline before changing behavior.
2. Audit and fix lifecycle leaks/duplicate polling threads and gameplay-time background work.
3. Profile memory/cache ownership and fix only demonstrated excess allocations or retained references.
4. Profile file/config preparation; skip unchanged work and move safe work off the UI thread.
5. Review JVM memory defaults and renderer interaction; change only with device-class tests.
6. Compare before/after on at least two GPU/driver families and multiple Android versions where available.

## Acceptance criteria

- No change to the stable branch until experimental changes pass validation.
- No regression to game launch, input, Surface recreation, pause/resume, or renderer selection.
- No forced FPS cap, blanket graphics downgrade, aggressive GC loop, or device-brand hardcoding.
- Every claimed optimization has before/after measurements and a reproducible test case.
- The launcher remains useful when optional diagnostics are disabled.
