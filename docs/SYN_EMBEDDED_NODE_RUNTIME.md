# SYN Embedded Node Runtime

The autonomous Mineflayer engine is packaged only for `arm64-v8a` in the first Android experiment. Other ABIs retain the existing MCProtocolLib chat backend.

The build uses Node.js 24.22.1 LTS source through the `fogtape/nodejs-mobile` recipe release `v24.22.1-0`. The mobile archive is a prerelease build and is pinned by SHA-256:
`87ac319660b9dbff1c3a878d5dec2e15560a42f04d7660c8ddaf87c24627ac82`.

Source provenance:
- Official Node.js v24.22.1 commit: `ce7aaf1cee78b8cf0ce17364260535c418d3ed26`.
- Mobile recipe commit: `d4aedf536d035bf4eeab7a7a6e18b73d154d0ea5`.
- Android package flavor: lite.
- Minecraft protocol target: Java 26.1.

CI verifies the archive checksum, selects exactly one AArch64 `libnode.so`, verifies the exported `node::Start` symbol, preserves the license/notice files, and builds the Mineflayer production dependency bundle. The APK job stages the runtime before Gradle's external CMake build. CMake only adds `libsyn_node_bridge.so` when the arm64 Node runtime is present.

The Node bridge runs in the existing app process on a dedicated Java worker thread. It does not use `child_process`, Shell, Termux or a TCP listening port. The intended Kotlin IPC transport is a filesystem-domain local socket under the app's private cache directory with a per-run 256-bit token. All Node writable paths are app-private.

The runtime is experimental until the Android service integration, device ABI checks, startup/shutdown, Android 15 background behavior, memory/thermal measurements, and a real Java 26.1 server session have passed.

## Kotlin transport prototype

`SynMinecraftBotNodeClient` stages the APK-bundled JS dependency archive into `filesDir` only after SHA-256 verification, rejects zip path traversal, caps expanded bytes, and starts the embedded Node entrypoint on a dedicated Java worker thread. It connects to the Node process over an authenticated Android filesystem local socket and uses bounded newline-delimited JSON messages. The service still needs to own the lifecycle, AI planner requests, and reconnect logic before this transport becomes user-facing.
