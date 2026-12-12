# FCL-Custom Renderer Lab

## Project goal

Build a general-purpose Android renderer integration and optimization layer for FCL-Custom. The project is intended for public distribution across devices with different GPU vendors, Android versions, OpenGL ES implementations, CPU ABIs, memory limits, and driver quality.

The primary objective is measurable performance and frame-pacing improvement without sacrificing compatibility or image quality unnecessarily. A higher average FPS alone is not a success criterion.

This work is isolated on the `renderer-lab` branch. It must not replace or destabilize the current stable branch.

## Product decisions

- Distribution: renderer components are packaged inside the FCL-Custom installation package.
- Selection: automatic device-aware selection by default, with manual selection available to users.
- Fallback: preserve the existing renderer path and make it possible to recover from a failed renderer initialization or first launch.
- Audience: general Android users, not a single phone model or GPU family.
- Privacy: device diagnostics remain local by default; exporting a report is user-initiated.

## Architecture

### 1. Renderer Manager

A renderer manager coordinates detection, capability matching, configuration, launch, health checks, and fallback. It must not perform continuous game-frame rendering itself.

Responsibilities:
- discover installed/bundled renderer backends;
- validate backend ABI and required graphics capabilities;
- select a conservative compatible backend automatically;
- expose supported backends for manual selection;
- apply backend-specific environment/configuration without leaking settings across profiles;
- remember the last known-good backend;
- recover after failed initialization or repeated startup crashes.

### 2. Device capability profile

Collect only capabilities needed for compatibility:
- CPU ABI and packaged native-library availability;
- GPU vendor, renderer and driver strings;
- OpenGL ES version and relevant extensions;
- Android API level;
- available memory class and runtime memory pressure signals where supported.

Do not classify devices by brand alone. Honor and Xiaomi devices are initial test examples, not special-cased targets. Adreno, Mali, PowerVR, and other implementations must be handled through capability checks and verified compatibility profiles.

### 3. Backend strategy

Initial investigation targets:
- MobileGlues as the primary optimization candidate, subject to source, license, ABI, and compatibility audit;
- NG-GL4ES / GL4ES as a comparison and possible fallback path, subject to the same audit;
- the existing FCL renderer path as the baseline and recovery option.

Do not assume one backend is universally fastest or compatible. Do not make Vulkan a baseline requirement. A Vulkan-dependent path such as Zink is not a default candidate for devices with limited Vulkan support.

### 4. Automatic selection

Selection order:
1. reject a backend if its ABI, GLES version, required extensions, or known driver constraints are not met;
2. prefer a backend with a verified profile for the detected capability set;
3. otherwise choose the most conservative eligible backend;
4. run first-use validation and promote it to last-known-good only after successful initialization;
5. on failure, record a local diagnostic and fall back to the previous known-good or existing renderer.

Manual selection must show only backends that pass basic capability checks. Advanced overrides may be offered later, with a clear warning and an easy recovery path.

### 5. Performance modes

Offer Power Saving, Balanced, and Performance presets only where each setting has a known effect. Presets must not silently force a Minecraft FPS cap, disable visual features, or change unrelated game settings. Users retain control over Minecraft's own graphics settings.

## Performance work

Prioritize measurable changes:
- frame-time distribution, P95/P99 frame time, and 1% low measurements;
- shader compilation stalls and cache hit rate;
- redundant GL state changes and calls;
- texture upload behavior and resource lifetime;
- buffer allocation/reuse and memory pressure;
- render-scale options only where supported and visually validated.

Use one change at a time with reproducible A/B tests. Do not claim an optimization is successful from average FPS alone.

## Diagnostics and privacy

- Keep device capability reports and runtime logs on-device by default.
- Provide an explicit user action to export a diagnostic bundle.
- Avoid automatic telemetry or uploading device identifiers.
- Redact account names, file paths, tokens, and other personal data from exported logs.

## Packaging

- Bundle only native libraries matching the selected APK ABI where the build system supports ABI splits.
- Verify arm64-v8a, armeabi-v7a, x86, and x86_64 independently before claiming support.
- If a backend is unavailable for an ABI, hide it from selection rather than allowing a load-time crash.
- Track APK size and native-library duplication.
- Preserve upstream notices, license texts, and corresponding source availability obligations for every bundled component.

## Validation matrix

Test by actual GPU/driver capability, not brand label alone:
- Adreno, Mali, PowerVR, and other available GPU families;
- GLES 3.0, 3.1, and 3.2 capability tiers where hardware is available;
- multiple Android API levels;
- arm64 first, then arm32 and x86 variants;
- vanilla Minecraft and selected loader/mod combinations;
- no shaders and representative shader workloads.

Emulators can assist basic integration tests but do not replace physical-device validation.

## Milestones

1. Audit current FCL renderer loading, plugin integration, native library packaging, and upstream licenses.
2. Add capability detection and a renderer inventory without changing the default renderer.
3. Integrate one candidate backend behind an experimental opt-in.
4. Add automatic selection, first-use validation, last-known-good tracking, and fallback.
5. Add frame-time instrumentation and run reproducible baseline comparisons.
6. Expand ABI/GPU coverage and only then consider enabling automatic selection by default.
7. Merge into the stable branch only after regression tests and multi-device validation.

## Non-goals for the first milestone

- writing a new graphics engine from scratch;
- promising support for every Android phone;
- hardcoding optimizations for one Honor or Xiaomi model;
- replacing the stable renderer before the experimental path is proven;
- using Vulkan as a mandatory dependency;
- collecting telemetry without user action.

## Acceptance criteria

The first public-ready release must:
- keep the current stable renderer available;
- detect unsupported backend requirements before loading native libraries;
- recover from a failed experimental backend;
- expose the active backend and basic capability report;
- demonstrate repeatable frame-time or stability improvements on more than one GPU/driver family;
- pass license and packaging checks for all distributed native components.
