# SYN AI Agent 2.0 — autonomous diagnosis and controlled repair

## Direction

SYN should provide the model with the broadest practical access to the launcher's own capabilities, not unrestricted access to the phone. The launcher remains the authority for file access, validation, backups, launch operations and rollback. The model plans and selects tools; SYN executes only registered, typed tools.

## Phase 1 — implemented in 1.3.9.6

The fault-analysis flow is a bounded Tool Calling agent rather than a single completion. During a fault-analysis session with a persisted user-granted FCL tree, the model can call:

- `inspect_fcl_logs`: rescan accessible Minecraft/FCL logs and crash reports.
- `read_fcl_file`: read a specific relative-path text log or config file.
- `inspect_local_mod_inventory`: inspect the locally generated mod metadata inventory.
- `inspect_runtime_environment`: inspect Android version, device model, ABI, available memory, low-memory state, app version and Android thermal status.
- `request_launch_test`: when the user explicitly requested a real launch test, stage a request that is shown in a native confirmation dialog; on approval SYN calls FCL's existing `Versions.launch(...)` for the selected profile/version.

Security properties:

- The folder is selected through Android's Storage Access Framework; the agent cannot choose an arbitrary filesystem root.
- File reads are restricted to relative paths inside that granted tree. Path traversal and absolute paths are rejected.
- Only text-oriented extensions are accepted. JARs, saves, binaries and credentials are not exposed as raw files.
- Existing redaction is applied locally before file text is sent to the model.
- Diagnostic tool outputs are kept in the active API request only. Raw logs and tool results are not added to persistent chat history.
- Tool rounds/calls, traversal depth, file count and byte/character budgets remain bounded.
- No Shell, Root, arbitrary URL fetch or arbitrary file write is exposed.

## Phase 2 — controlled repair mode

Implement a separate, explicit repair-mode consent gate. Do not silently convert a read-only grant into write access. The user must grant read/write access through Android's folder picker and enable repair mode.

Planned tools:

- `list_mod_files`: enumerate candidate mod JARs under known FCL profile mods directories and return stable, validated file IDs plus relative paths.
- `inspect_mod_metadata`: read only supported metadata entries from a selected JAR locally; never upload the JAR itself.
- `propose_mod_quarantine`: stage a request to isolate a selected JAR, including exact path, size, hash, reason and destination.
- `quarantine_mod`: after native user approval, copy the JAR into a timestamped SYN backup/quarantine folder, verify byte count and SHA-256, then remove the original. If verification or deletion fails, preserve the original and report the partial state.
- `restore_backup`: restore a previously quarantined file only after checking destination conflicts and verifying the backup hash.
- `apply_config_patch`: accept a bounded diff for an explicitly allow-listed text config, create and verify a backup first, then apply atomically where the provider supports it.
- `compare_launches`: compare pre/post launch traces, log signatures and mod sets.

Repair safety requirements:

1. Default state is read-only.
2. Each mutation is previewed with the exact target and reason.
3. First-time use requires a native confirmation. A session-level auto-approve option may later be added for reversible, narrowly scoped actions only.
4. Every mutation creates a backup and an append-only local operation record.
5. The operation result includes before/after hashes and a rollback reference.
6. Never mutate worlds, accounts, API keys, launcher binaries, native libraries, Java runtimes or files outside the granted FCL tree.
7. Do not allow a model-provided path or URL to bypass local validation.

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
