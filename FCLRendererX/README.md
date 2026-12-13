# FCL Renderer X

FCL Renderer X is an experimental, separately selectable Android GLES backend for FCL-Custom.

## Native implementation

Version 0.1 is **not a clean-room graphics engine**. It builds the full native desktop-OpenGL-to-OpenGL-ES translation implementation from [FCL-Team/MobileGlues](https://github.com/FCL-Team/MobileGlues), pinned at commit `f0b7e9b7f95c66ab67b599ac0762a96e9aadb1eb` on the FCL-maintained `dev-fcl` branch. The binary is compiled as a separate `libfclrendererx.so`, uses its own app-private configuration directory, and applies the native adaptation in `apply_fclrx_patch.py`.

## FCL-specific adaptation

When the user has not configured an explicit GLSL translation cache size, the native backend selects a cache budget using the lower of physical RAM and a readable Android/Linux cgroup memory limit. It checks the process's cgroup v2 `memory.max` or cgroup v1 `memory.limit_in_bytes`; when those interfaces are absent or report no practical limit, it falls back to physical RAM.

| Effective memory budget | Cache budget |
| --- | ---: |
| Up to 4 GiB | 16 MiB |
| Over 4 GiB to 6 GiB | 24 MiB |
| Over 6 GiB to 8 GiB | 32 MiB |
| Over 8 GiB | 48 MiB |

An explicit non-zero `maxGlslCacheSize` remains authoritative. The adaptive cache may reduce repeat shader-translation work and limit unnecessary cache allocation on lower-memory phones; it does **not** guarantee higher average FPS or fix every Minecraft 26.3 rendering issue.

## Runtime profile

The initial FCL profile uses conservative GLES 3 settings. ANGLE, no-error mode, timer-query extras, compute-shader extras, DSA extras and FSR1 are not forced on. The old MobileGlues renderer remains separately selectable as a fallback.

## Android performance profile

The native translation target is compiled with `-O2` for Debug builds as well as the standard Release optimization profile. This avoids benchmarking the experimental renderer with an unoptimized Debug-native library. The adaptive GLSL cache is enabled when no positive cache size is configured; an explicit user cache size is preserved. Cgroup-aware sizing avoids selecting a cache larger than a constrained process memory budget when that limit is exposed by Android. It is a memory-pressure safeguard, not a promise of higher average FPS.

## Build and license

The CI workflow checks out the pinned native source and its submodules, applies the FCL adaptation, copies the upstream LGPL-2.1 license and third-party notice into the Android library assets, then builds the native library for FCL's ABI variants.

Because the native translation core is derived from MobileGlues, its LGPL-2.1 terms and upstream notices remain applicable. The pinned source and the FCL patch script are kept in the repository to make the distributed binary reproducible.
