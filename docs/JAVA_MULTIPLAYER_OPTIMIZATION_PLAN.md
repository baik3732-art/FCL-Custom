# Java Multiplayer Optimization Plan

## Goal

Prioritize Minecraft Java Edition multiplayer between Android devices in different locations. Reuse the existing Terracotta + EasyTier integration. Do not introduce a second VPN client or replace the native networking backend without evidence that it is necessary.

This document records a source audit and an implementation plan. It is not a claim that multiplayer has been fixed or verified on physical devices.

## MCTier-inspired product direction

Use the public MCTier project as a feature and workflow reference only. Do not copy its first-party implementation into FCL-Custom. Keep the existing Terracotta + EasyTier Android networking backend unless tests demonstrate a concrete reason to replace it. The target remains Minecraft Java Edition multiplayer, not a full MCTier collaboration suite.

### Entry-point decision (implemented in this change)

- The launcher home screen has the only launcher-level multiplayer entry: a compact button at the bottom of the home screen.
- Remove the multiplayer item from the left navigation rail.
- Remove the multiplayer action from the in-game FCL floating menu. Multiplayer setup and connection management now begin in the launcher before entering the game.
- Use an original crafting-table launcher icon; do not reuse the FCL icon artwork.

### Features worth adapting

1. **Lobby convenience:** make host/create and guest/join the two obvious primary actions; add QR/invite-link sharing only after the existing invite-code flow is stable.
2. **Connection health:** show separate relay availability, VPN/tunnel state, peer reachability, latency and packet loss when the backend exposes reliable measurements. Never label a Minecraft server as reachable merely because the overlay peer responds.
3. **Minecraft quick connect:** detect the host's LAN world and actual game port where possible; otherwise provide a clear copyable virtual-address:port field. Do not assume port 25565 for LAN-opened worlds.
4. **Recovery:** preserve entered room codes, retry transient relay-list failures, expire stale node metadata, and make reconnect/disconnect state explicit.
5. **Convenience history:** consider recent/favorite rooms after a stable room identity and secure local storage format exist.

Do not add MCTier-only voice, screen sharing, file sharing, public lobby plaza, or remote-control features to this launcher. They are outside the requested Minecraft Java multiplayer scope and would increase permissions, maintenance, and performance costs.

### Implementation status

- [x] Home-only multiplayer entry and removal of duplicate launcher/in-game menu entries.
- [x] Crafting-table adaptive launcher icon.
- [x] Relay-node list cache expires after five minutes; failed fetches are not cached as permanent empty results, so later host/join attempts retry. A previous successful list is used as a temporary fallback during a transient outage.
- [ ] VPN service idempotency and pending-request timeout/rejection paths.
- [ ] Java TCP port reachability diagnostics, distinct from overlay connectivity.
- [ ] Minecraft LAN-world discovery and quick-connect flow.
- [ ] QR/invite-link sharing, recent rooms and favorites.
- [ ] Two-device, different-network verification.

## Current implementation found in ui-redesign

- `FCL/src/main/java/com/tungsten/fcl/ui/multiplayer/MultiplayerUI.java` exposes Terracotta settings, host/guest tutorials, and log export. The EasyTier item currently opens the EasyTier website rather than providing in-app network diagnostics.
- `FCL/src/main/java/com/tungsten/fcl/control/MultiplayerDialog.java` already implements host/guest flows, room-code validation, node-list fetching, state-specific screens, invite-code copy, guest server-address copy, and profile display.
- `FCL/src/main/java/com/tungsten/fcl/terracotta/Terracotta.java` initializes the native Terracotta Android API, requests Android VPN service startup, tracks state, and exposes host/guest/waiting operations.
- `FCL/src/main/java/com/tungsten/fcl/terracotta/TerracottaVPNService.java` establishes the Android VPN interface, maintains a foreground notification, and closes the TUN file descriptor during cleanup.
- `Terracotta/src/main/java/net/burningtnt/terracotta/TerracottaAndroidAPI.java` documents the native EasyTier/Terracotta state API and the VPN request contract. A pending VPN request must be fulfilled or rejected within 30 seconds.
- `FCL/src/main/java/com/tungsten/fcl/terracotta/TerracottaNodeList.java` fetches public relay-node metadata from `https://terracotta.glavo.site/nodes`, filters by region, and caches the first result in a static field.
- The application manifest declares `.terracotta.TerracottaVPNService` as an Android `VpnService` with foreground service types `connectedDevice|dataSync`.
- The Terracotta module includes native `libterracotta.so` files for arm64-v8a, armeabi-v7a, x86, and x86_64.

## Findings and risks to investigate

1. **Relay-node retry behavior:** `TerracottaNodeList.fetch()` caches an empty list after a request failure. Because the cache has no expiry or refresh method, a temporary network outage can leave the process with no relay nodes for the rest of its lifetime. Add bounded retry/refresh and distinguish “no nodes returned” from “fetch failed.”
2. **VPN service idempotency:** `TerracottaVPNService.onStartCommand()` sets a static running flag and handles start requests by establishing a new VPN interface. Review repeated START requests and service recreation so an existing descriptor is not overwritten or leaked. Make start/stop transitions idempotent and synchronize lifecycle state.
3. **VPN request timeout/error handling:** The native API requires each pending VPN request to be started or rejected within 30 seconds. Ensure permission cancellation, service startup failure, and exceptions always resolve the pending request exactly once and return the UI to a recoverable state.
4. **State polling and battery use:** `Terracotta.initialize()` currently runs a daemon loop that calls native `getState()` and parks for 500,000 ns between checks. Measure CPU/battery impact on Android; investigate a lower-frequency or event-driven state update if the native API supports it. Do not change polling blindly without checking state latency and native API constraints.
5. **Dialog and connection lifecycle:** The multiplayer dialog can be dismissed independently of the tunnel. Define explicit “leave room/disconnect” behavior and make it clear whether dismissing the dialog keeps the tunnel alive. Ensure the user can recover from stuck loading states and does not accidentally leave a background tunnel running.
6. **Node fetch/UI resilience:** Host and guest flows fetch nodes asynchronously, but failures currently mainly log and hide the spinner. Surface actionable messages, retry, and preserve the user's entered room code.
7. **Java Edition connection diagnostics:** Do not treat EasyTier node visibility or ICMP ping as proof that Minecraft can connect. For Java Edition, separately validate the guest's assigned server address and the actual TCP game port. Respect custom server ports; do not hard-code 25565 as the only possibility. Show distinct results for overlay connectivity, address/port reachability, and Minecraft server readiness.
8. **Diagnostics and privacy:** Provide a one-tap diagnostic bundle containing app/Terracotta/EasyTier versions, state transitions, relay fetch result, VPN lifecycle, and connectivity checks. Redact invite codes, player identifiers, and other secrets before sharing logs.

## Implementation phases

### Phase 1 — Reliability fixes
- Add explicit node-list cache expiry and retry with bounded backoff.
- Make VPN service start/stop/revoke/restart paths idempotent.
- Ensure pending VPN requests are always fulfilled or rejected exactly once.
- Add timeout handling to UI operations so progress indicators cannot remain indefinitely.
- Add regression tests for state transitions and service lifecycle where Android test infrastructure permits.

### Phase 2 — Java multiplayer diagnostics
- Add a diagnostics panel for relay status, VPN permission/service status, local virtual address, peer reachability, and Java server TCP port.
- Parse the address returned by Terracotta without assuming a fixed port.
- Clearly distinguish “peer reachable” from “Minecraft server reachable.”
- Add retry and copy/share diagnostic output.

### Phase 3 — Better host/guest experience
- Simplify create-room and join-room flows.
- Preserve room code and connection state through transient failures.
- Add a deliberate disconnect action and a clear background-tunnel indicator.
- Keep invite-code and server-address copy actions prominent and accessible.

### Phase 4 — Real-device verification
- Test two Android devices on different networks (for example, Wi-Fi vs mobile data).
- Verify host creation, guest join, virtual address, Java TCP port reachability, joining from Minecraft Java, reconnect after network changes, VPN permission denial, app backgrounding, and clean disconnect.
- Capture logs for failures and only mark a scenario passed after it succeeds on devices.

## Acceptance criteria

- A transient relay-list fetch failure can recover without reinstalling or restarting the app.
- Repeated start/stop and Android VPN revoke/recreate events do not leak descriptors or leave stale “connected” UI.
- Every pending VPN permission request resolves within the native API's 30-second limit.
- The UI distinguishes relay availability, overlay peer reachability, and Minecraft Java TCP server reachability.
- A user can explicitly disconnect and confirm the VPN/tunnel has stopped.
- Two Android devices on different networks can join the same Java Edition world in a real-device test.
