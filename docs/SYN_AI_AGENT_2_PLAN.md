# SYN AI Agent 2.0 — autonomous diagnosis and controlled repair

## Direction

SYN should provide the model with the broadest practical access to the launcher's own capabilities, not unrestricted access to the phone. The launcher remains the authority for file access, validation, backups, launch operations and rollback. The model plans and selects tools; SYN executes only registered, typed tools.

## Phase 1 — implemented in 1.3.9.6

The fault-analysis flow is a bounded Tool Calling agent rather than a single completion. During a fault-analysis session with a persisted user-granted FCL tree, the model can call:

- `inspect_fcl_logs`: rescan accessible Minecraft/FCL logs and crash reports.
- `read_fcl_file`: read a specific relative-path text log or config file.
- `inspect_local_mod_inventory`: inspect the locally generated mod metadata inventory.
- `inspect_runtime_environment`: inspect Android version, device model, ABI, available memory, low-memory state, app version, all-files-access state, app process names/importance/PSS, game-session state and Android thermal status. FCL's `:jvm` is the installer service process; this snapshot is not a Minecraft JVM thread dump.
- `inspect_launch_trace`: read the latest 80 local launch-stage events. The trace records stage timestamps and game-session boundaries, not thread stacks.
- `request_launch_test`: when the user explicitly requested a real launch test, stage a request that is shown in a native confirmation dialog; on approval SYN calls FCL's existing `Versions.launch(...)` for the selected profile/version.

Security properties:

- The folder is selected through Android's Storage Access Framework; the agent cannot choose an arbitrary filesystem root.
- File reads are restricted to relative paths inside that granted tree. Path traversal and absolute paths are rejected.
- Only text-oriented extensions are accepted. JARs, saves, binaries and credentials are not exposed as raw files.
- Existing redaction is applied locally before file text is sent to the model.
- Diagnostic tool outputs are kept in the active API request only. Raw logs and tool results are not added to persistent chat history.
- Tool rounds/calls, traversal depth, file count and byte/character budgets remain bounded.
- No Shell, Root, arbitrary URL fetch or arbitrary file write is exposed.

## Phase 2 — controlled repair mode (implemented in 1.3.9.7)

The agent can now enumerate real mod JARs from SYN's local inventory, propose quarantine or restoration, and execute the approved batch through SYN's native confirmation dialog.

Implemented tools:

- `list_local_mod_files`: return validated file IDs from the current local mod scan; no absolute paths are sent to the model.
- `propose_mod_quarantine`: stage an evidence-backed request to isolate a scanned JAR.
- `list_quarantine_backups`: list persistent backup records.
- `propose_restore_mod`: stage restoration of a selected backup.
- `request_launch_test`: when the user explicitly asked for a real launch test, stage a native confirmation that calls FCL `Versions.launch(...)` after successful repairs.

After approval, SYN moves only a scanned JAR out of its `mods` directory into a sibling `SYN_AI_Quarantine` folder, verifies SHA-256, and stores a local backup index plus audit record. Restore checks that the original path is free and re-verifies the backup hash. Each batch is limited to three operations and each JAR to 256 MiB. The GameService session flag blocks quarantine/restore while Minecraft is running. Failed repair operations prevent a chained launch test.

Repair safety requirements:

1. Default state remains read-only until the user confirms a staged batch.
2. Every change is shown in a native confirmation dialog with a reason.
3. Every quarantined file is hash-verified and indexed for rollback.
4. Never mutate worlds, accounts, API keys, launcher binaries, native libraries, Java runtimes or files outside the scanned mods directories.
5. No model-provided arbitrary path can reach a file operation.

Not yet implemented: arbitrary config patches, version replacement, session-level auto-approval, live in-game monitoring and automated multi-run comparison.

## Phase 3 — startup trace and live diagnostics

Instrument SYN's existing launch path rather than inventing a second launcher:

- Record timestamped stages for profile resolution, Java selection, native library preparation, JVM creation, renderer initialization, game entry and process exit.
- Capture process memory and CPU where Android exposes them; capture thermal state through supported Android APIs.
- Determine whether the Minecraft JVM runs in the launcher process or the dedicated `:jvm` process before designing thread dumps.
- A Java thread dump must be collected inside the target JVM or through a runtime-supported mechanism. The launcher must not pretend that its own `ThreadMXBean` can inspect another process.
- Distinguish a slow launch from a frozen launch using progress/log freshness and multiple samples; a timeout alone is not proof of a hang.

## Phase 4 — autonomous validation

The agent may request a launch test only through SYN's existing launch API and only after explicit user approval:

1. Snapshot the current profile/mod set.
2. Apply one reversible change.
3. Start Minecraft using the normal launch path.
4. Observe stage progress, log freshness, process state and exit/crash information.
5. Compare against the baseline.
6. Keep the change only after a successful validation or roll it back automatically after a failed test, subject to the user's approval policy.

## Acceptance criteria

- The model can gather additional local evidence without asking the user to export logs manually.
- The model can propose a precise repair tied to a real file and observed evidence.
- SYN validates every operation locally and can restore the original state.
- A launch test uses the same FCL launch path as a normal user launch.
- Tool Calling incompatibility is reported honestly; no keyword-only imitation of an agent.
- Android sandbox boundaries remain intact.
- The selected Xishu model and HONOR Android 15 device are validated separately from CI.
