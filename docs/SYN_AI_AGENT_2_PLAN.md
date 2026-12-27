# SYN AI Agent — Phase 1 implementation notes

## Implemented in PR #30 follow-up (1.3.9.9)

- Chat requests, diagnostics and user-approved repairs now run from a process-scoped task owner and a same-process Android foreground service rather than ChatGPTActivity's lifecycleScope.
- The service posts an ongoing notification with a return-to-chat action and a stop action. It holds a bounded partial wake lock only while Agent work is active.
- HTTP cancellation disconnects the active HttpURLConnection when possible. Repair batches check coroutine cancellation between files.
- If the process is killed, the next app launch reports an interrupted task rather than silently replaying an HTTP call or file operation.
- Download and mod-repair confirmation surfaces are deferred until SYN returns to the foreground.
- Mod inventory, file listing, quarantine, restore, and the optional recoverable-delete tool are available in regular chat after the local inventory is ready.
- “Allow AI to delete mods” is a separate permission, default OFF. The model can only propose operations against scanned file IDs. Deletion means moving a JAR to SYN_AI_Quarantine, verifying SHA-256, and keeping a restorable index record; it is not permanent unlink.
- Multi-file quarantine/delete/restore accepts ID arrays. Operations are bounded to 256 items, 256 MiB per JAR and 2 GiB total per batch. Execution is sequential and stops after the first failed item.
- FCL log and text-config reads still require an explicit SAF tree permission and the existing diagnostic consent flow. Android all-files access is still gated by the OS settings screen.
- Notification permission and battery optimization settings can be opened from the Agent permission panel.

## Android permissions and limits

The Agent foreground service uses the dataSync foreground-service type. The service and process task owner only keep work alive while a user-requested task is active. The wake lock is bounded and released when the service stops.

These controls cannot prevent Android force-stop, process death, OEM task managers, or network disconnection. A lost in-flight API request is reported as interrupted and is not automatically repeated. Target SDK is currently 34; future target SDK upgrades must continue to account for newer Android foreground-service time limits.

Android app storage remains sandboxed. MANAGE_EXTERNAL_STORAGE and a user-granted SAF tree do not grant access to another application's private /data directory, Root-only files, account tokens, worlds or unrelated app-private data.

## First-stage work still requiring device verification / follow-up

- Confirm foreground notification visibility and permission flow on HONOR Android 15.
- Confirm service survival when the chat Activity is closed, app task is swiped from Recents, screen is locked, and the user returns through the notification.
- Confirm Stop interrupts an active streamed request promptly through connection disconnect, including provider fallback.
- Exercise 4+ file batch proposals, byte limits, partial failures, delete-off rejection, delete-on approval, and restore.
- Add typed, backed-up settings tools for JVM arguments, renderer, performance profile and selected per-mod configuration only after the corresponding FCL settings APIs and rollback paths are audited.
- Add persistent checkpoints for tool-call loops if resumable continuation after process death is required; the current version reports interruption and does not replay a partially executed model turn.

## Validation status

This branch is a Draft PR. CI is being rerun after these changes. No HONOR Android 15 runtime test has been performed yet; do not merge or publish as a release until the device checks pass.
