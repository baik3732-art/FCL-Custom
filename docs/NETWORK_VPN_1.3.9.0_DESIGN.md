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

Do not register a second independent VPN provider. Android exposes one active VPN interface per user/profile, and a second provider can pre-empt the first.

The implementation must introduce a single app-level VPN ownership/coordinator layer. Before implementation, inspect the Terracotta module and its native dependency/API to determine whether:
1. Terracotta can expose a controlled suspend/resume lifecycle and release its TUN descriptor before sing-box starts; or
2. a single VpnService host can safely multiplex the two engines (only if both engines expose compatible TUN file-descriptor ownership and routing contracts).

Do not assume that two independent TUN engines can be merged. If neither option is technically supported, present an explicit mutual-exclusion workflow: ask the user before stopping Terracotta/EasyTier, retain its configuration/session, and provide a clear restart action after ChatGPT VPN stops. Never stop another VPN silently.

Preferred initial delivery: ChatGPT global VPN can run only after the user confirms any active Terracotta/EasyTier session will be paused. On disconnect, restore only the services this app itself paused, and only if the user enabled that restoration behavior.


## 2A. Verified Terracotta API constraints (source inspection)

The bundled `Terracotta/src/main/java/net/burningtnt/terracotta/TerracottaAndroidAPI.java` was inspected directly:

- Terracotta's native Rust backend calls the Java callback when it needs a VPN interface. The callback exposes one pending `VpnServiceRequest`; the app must either call `startVpnService(builder)` or `reject()`.
- The native request waits synchronously for the returned file descriptor and times out after 30 seconds. Leaving a request unresolved blocks Terracotta/EasyTier progress.
- `startVpnService(builder)` applies Terracotta-specific IPv4 address, DNS servers (223.5.5.5 and 114.114.114.114) and CIDR routes, calls `Builder.establish()`, and returns the resulting `ParcelFileDescriptor` to the native backend.
- The API contract says the app must close the descriptor after EasyTier exits. The Java wrapper exposes no public method to retrieve the live descriptor, hand it to another engine, or explicitly stop/release the native VPN engine.
- `Terracotta.setWaiting()` changes the native state, but the inspected public API does not document a dedicated stop-and-join operation or a TUN descriptor handoff contract.
- Terracotta's VPN service owns its own notification, descriptor and cleanup path. Its `onRevoke()` calls back into Terracotta and closes the descriptor.

Engineering consequence: **do not attempt TUN multiplexing or descriptor reuse in this project based on the currently exposed API.** It is not proven safe. The first implementation should use explicit mutual exclusion: reject any pending Terracotta VPN request only as part of a confirmed user-driven pause flow, and do not start sing-box until the Terracotta engine is demonstrably no longer using its descriptor. If the native engine cannot be proven stopped through an observable state/log/API, fail closed and tell the user that the two modes cannot yet be switched safely. A proper pause/stop API in the Terracotta native layer may be required before automatic handoff can be implemented.

This finding supersedes the earlier possibility of assuming that `setWaiting()` alone is sufficient to release the Terracotta tunnel. That behavior must be proven before relying on it.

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

Target version: 1.3.9.0. Bump versionCode above 1381 and update changelog, build metadata and APK naming consistently.

This work remains a Draft PR until CI, unit tests, ABI packaging inspection and Android device validation are complete. A successful build is not proof of working global VPN. Do not merge or publish a formal release before the user has tested the candidate.
