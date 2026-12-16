# FCL-Custom 1.3.9.0 — Global VPN and Network Diagnostics Design

Status: engineering design / implementation plan. This document does not claim that global VPN support is implemented or tested.

## 1. Existing architecture findings

- `FCL/src/main/java/com/tungsten/fcl/terracotta/TerracottaVPNService.java` already extends Android `VpnService`.
- Terracotta obtains its TUN descriptor from `TerracottaAndroidAPI.VpnServiceRequest.startVpnService(builder)`. It owns the existing Terracotta/EasyTier tunnel lifecycle and must not be silently replaced or stopped.
- `FCL/src/main/java/com/tungsten/fcl/ai/ChatGPTProxyService.kt` currently runs sing-box as an ordinary local proxy; it is not a `VpnService` and explicitly rejects `openTun`.
- `FCL/src/main/java/com/tungsten/fcl/ai/ChatGPTProxyManager.java` binds a loopback proxy on 127.0.0.1:20808 and applies an AndroidX WebView proxy override. This is not device-wide routing.
- The app currently depends on `com.github.singbox-android:libbox:1.14.7`.
- Current app version on the inspected branch is versionCode 1381 / versionName 1.3.8.1.
- Manifest declares TerracottaVPNService with the VpnService intent action and BIND_VPN_SERVICE permission.

## 2. Architecture decision

Do not multiplex the two TUN descriptors. Keep the two VPN backends behind one app-level ownership coordinator. A ChatGPT session may start only after EasyTier's native workers have stopped, its service has closed its descriptor, and Android reports no active VPN transport. EasyTier is never automatically restarted when ChatGPT disconnects; both modes remain user-controlled.

The implementation must introduce a single app-level VPN ownership/coordinator layer. Before implementation, inspect the Terracotta module and its native dependency/API to determine whether:
1. Terracotta can expose a controlled suspend/resume lifecycle and release its TUN descriptor before sing-box starts; or
2. a single VpnService host can safely multiplex the two engines (only if both engines expose compatible TUN file-descriptor ownership and routing contracts).

Do not assume that two independent TUN engines can be merged. If neither option is technically supported, present an explicit mutual-exclusion workflow: ask the user before stopping Terracotta/EasyTier, retain its configuration/session, and provide a clear restart action after ChatGPT VPN stops. Never stop another VPN silently.

Preferred initial delivery: ChatGPT global VPN can run only after the user confirms any active Terracotta/EasyTier session will be paused. On disconnect, restore only the services this app itself paused, and only if the user enabled that restoration behavior.


## 2A. Verified native lifecycle findings (source inspection)

Source revisions checked on 2026-12-16: Terracotta `694980b02c9ef3c4511f830e6554e3f12b42aef1`; EasyTier `66c82d0a99ae6733463e37eaa3b8c91f584c4689` (`v2.5.0-terracotta.2`).

- The Java API receives a pending `VpnServiceRequest` from native code. The app must call `startVpnService(builder)` or `reject()`; the request times out after 30 seconds.
- The Terracotta Rust source is available upstream. Its `EasyTier` destructor signals the EasyTier stop notifier, and `EasyTierLauncher::drop` joins the underlying worker thread. Dropping an established `HostOk` or `GuestOk` state therefore waits for that EasyTier launcher thread to exit.
- `AppStateContainer::set(AppState::Waiting)` drops the prior state synchronously. The upstream `set_scanning()` / `set_guesting()` workers call `start_host()` / `start_guest()`, which then spawn separate detached session-monitor loops. The native patch moves those monitor loops inline onto the tracked worker so the stop barrier can observe their exit after the capture token is invalidated.
- `Terracotta.setWaiting(context, true)` also sends an asynchronous `ACTION_STOP` to `TerracottaVPNService`. The service owns and closes its Java `ParcelFileDescriptor`; the app must wait for that cleanup and for Android to stop reporting the old VPN transport.
- The upstream Terracotta Cargo manifest tracked EasyTier's moving `main` branch. The matching EasyTier tag `v2.5.0-terracotta.2` is pinned to commit `66c82d0a99ae6733463e37eaa3b8c91f584c4689`. The upstream Terracotta build workflow demonstrates a four-ABI Android native build.

## 2B. Stop-and-wait implementation gate

The native patch adds `stopAndWait(timeout)`. It serializes new host/guest sessions, changes the state to Waiting, and waits for the tracked host/guest worker loops to exit. The timeout bounds this worker-drain phase. Dropping an established EasyTier state still performs the upstream synchronous native join and may take additional time; the caller must run off the main thread.

The Java ownership coordinator must:
1. disable acceptance of new Terracotta VPN requests before stopping;
2. reject pending and late VPN requests, including delayed permission results;
3. call native `stopAndWait()` from a background thread;
4. keep the Terracotta VPN service and its `ParcelFileDescriptor` alive until native shutdown returns;
5. only then stop the Terracotta service, wait for descriptor closure, and confirm Android no longer reports an active VPN transport; and
6. fail closed on timeout, unknown service state, or an external VPN conflict.

The host/guest monitor loops are moved onto the tracked session worker itself. The parallel public-node feed fetch is also registered as a session worker. The Minecraft scanner, fake LAN server and guest client-session worker retain their JoinHandles and join during Drop, so the state transition waits for those sockets and threads to close before the VPN descriptor is released. Do not multiplex or reuse TUN descriptors. On ChatGPT VPN stop, EasyTier remains stopped until the user explicitly starts it again.

## 3. VPN lifecycle requirements

- Use Android `VpnService.prepare()` and handle first-time permission, denial, revocation and re-authorization.
- Run the VPN as a foreground service with a truthful persistent notification.
- Establish the TUN with explicit IPv4/IPv6 and DNS policy, MTU and routes; avoid accidental DNS leaks.
- Protect the sing-box outbound transport sockets from routing back into its own TUN.
- Track service process, sing-box core, TUN descriptor and end-to-end health separately. Preferences alone are never proof of a live connection.
- Make start, stop and reset idempotent. Clean up on `onRevoke()`, `onDestroy()`, failures and task removal.
- Recover stale persisted state on next launch. A forced reset must clear both UI state and real service/TUN resources.
- Handle network handover between Wi-Fi and mobile data, and distinguish loss of network from node failure.
- Do not claim that a reachable proxy node guarantees ChatGPT login or service availability.

## 4. Diagnostics model

Every measurement must carry a timestamp, duration, outcome and failure stage. Record independently:
- network transport (Wi-Fi / cellular / other) and available link metadata;
- DNS resolution duration and error;
- subscription request DNS/connect/TLS/TTFB/body duration, HTTP status, bytes and source;
- candidate node protocol and non-secret identifier;
- sing-box core startup and outbound handshake duration;
- Android VPN permission and TUN establishment duration;
- first successful HTTPS request through the tunnel, including RTT and HTTP status;
- optional ChatGPT homepage reachability and first-byte duration (not login success unless a real authenticated flow is explicitly tested);
- sampled upload/download throughput with sampling interval and byte counters;
- total tunnel bytes, uptime, reconnect count and disconnect reasons;
- app version, Android version, ABI, network type and sanitized exception class/message.

Do not label a single HTTP request as sustained bandwidth. Throughput must be measured over a defined transfer/sample window and clearly named.

## 5. Privacy and export

- Never store account passwords, OAuth tokens, node credentials, private keys, full sing-box configs or traffic contents in reports.
- Do not persist raw public IP by default. If an exit-IP/country check is offered, make it user-triggered and disclose what is queried; default to masked IP or country-only output.
- Strip URL query strings, authorization headers, cookies and credential-like fields from diagnostics.
- Provide human-readable TXT and machine-readable JSON export.
- Show a preview of included fields before sharing; offer redaction.
- Keep reports local unless the user explicitly shares them.

## 6. UI and user workflow

Account / Network section:
- Connect / Reconnect
- Force disconnect / Reset
- Current state and active network
- Explicit warning when another VPN provider is active
- Explain that ChatGPT global VPN and Terracotta/EasyTier may be mutually exclusive
- Ask for confirmation before pausing an existing Terracotta session
- Diagnostics: quick health check, full diagnostic run, live traffic and report history
- Export TXT / JSON

## 7. Validation matrix

Required automated/static checks:
- Manifest service declaration, foreground-service permissions and notification behavior.
- Unit tests for state transitions, stale-state recovery, report redaction, timing aggregation and throughput calculation.
- Tests for permission granted/denied/revoked, duplicate start/stop, process death, service destruction and network handover.
- Validate IPv4-only, IPv6-capable and dual-stack networks.
- Confirm no TUN loop, DNS routing behavior and correct descriptor cleanup.
- Verify Terracotta/EasyTier can be paused and restored without corrupting its session state.
- Build all supported ABIs; inspect APK contents, native libraries, package ID, version and signature.
- Device testing remains mandatory for actual VPN routing, notification, network switching and Android OEM background restrictions.

## 8. Versioning and release gates

Maintenance build requirement: retain APK versionName `1.3.8.1` and versionCode `1381` unchanged for this work. Do not bump the app version or rewrite the changelog for these maintenance commits.

This work remains a Draft PR until CI, unit tests, ABI packaging inspection and Android device validation are complete. A successful build is not proof of working global VPN. Do not merge or publish a formal release before the user has tested the candidate.


## 9. Current implementation status (2026-12-16)

- Completed: inspection of the Java Terracotta lifecycle, upstream Terracotta Rust source, EasyTier launcher teardown, sing-box Android platform interface and app build/version configuration.
- Completed: first diagnostic commit adds a bounded local startup log and lets the user copy it by long-pressing the ChatGPT node status. It records stages, HTTP status, region/protocol and exception stack frames without recording node addresses, credentials or sing-box config.
- Completed: the first native `stopAndWait0` implementation, pinned EasyTier dependency, and successful compilation plus ELF/JNI verification for all four Android ABIs.
- In progress: a second native refinement now keeps host/guest monitor loops on the tracked worker and joins the Minecraft scanner, fake LAN server and guest client-session threads during Drop; this refinement still needs a fresh four-ABI build. Two Java diagnostic-call arity errors were also found in the APK compile and have been corrected, pending rebuild.
- Not implemented yet: ChatGPT global TUN routing, ChatGPT VPN permission flow, VPN ownership coordinator, manual region selector and real-device handoff validation.
- Not implemented yet: ChatGPT global TUN routing, ChatGPT VPN permission flow, VPN ownership coordinator, manual region selector and real-device handoff validation.
- App version remains `1.3.8.1` / versionCode `1381` as explicitly requested. PR #17 remains Draft until the complete feature is built, checked and tested on an Android device.


## 8. Confirmed product scope (2026-12-16)

The user confirmed that ChatGPT networking should behave like a conventional device-wide VPN, not a WebView-only proxy. The intended use includes Minecraft/game traffic so remote game services see the selected VPN exit IP where the game's traffic is routed through the tunnel. This is a normal privacy/routing objective, not a promise of anonymity or anti-cheat bypass.

- Use a single Android VpnService/TUN owner for the ChatGPT global VPN mode.
- Route device IPv4 and IPv6 traffic through the selected sing-box node, with explicit DNS handling and protection against tunnel loops. The app's own tunnel transport must be excluded/protected appropriately.
- Keep the feature user-initiated; no automatic connection on app launch or navigation.
- Provide manually selectable country/region entries, initially targeting US, JP, SG, HK, KR, TW, CA, AU, DE, NL, GB and FR. These are desired regions, not a guarantee that public nodes in every region are available or trustworthy. Show availability/latency/failure status and never silently label an unverified endpoint as healthy.
- Target ordinary, usable performance and reliable reconnect/stop behavior rather than maximum throughput.
- Clearly warn that public community nodes can observe metadata and may be unsuitable for sensitive traffic. Do not promise that every game supports VPN routing or that a VPN guarantees anonymity; validate Minecraft traffic on-device.
- Keep EasyTier as a separate manually started mode. Enforce exclusive VPN ownership; do not forcibly or silently stop an active EasyTier session. If a safe stop barrier cannot be confirmed, refuse the handoff and explain why.
- Preserve the current app version number during this requested repair unless the user later explicitly changes that instruction.

Implementation is not complete until the actual VpnService permission flow, TUN establishment, sing-box routing, DNS/IPv6 behavior, process-death recovery, and on-device Minecraft connectivity have been validated. A successful compile or CI artifact alone is insufficient.
