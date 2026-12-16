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


## 2A. Verified native lifecycle findings (source inspection)

Source revisions checked on 2026-12-16: Terracotta `694980b02c9ef3c4511f830e6554e3f12b42aef1`; EasyTier `66c82d0a99ae6733463e37eaa3b8c91f584c4689` (`v2.5.0-terracotta.2`).

- The Java API receives a pending `VpnServiceRequest` from native code. The app must call `startVpnService(builder)` or `reject()`; the request times out after 30 seconds.
- The Terracotta Rust source is available upstream. Its `EasyTier` destructor signals the EasyTier stop notifier, and `EasyTierLauncher::drop` joins the underlying worker thread. Dropping an established `HostOk` or `GuestOk` state therefore waits for that EasyTier launcher thread to exit.
- `AppStateContainer::set(AppState::Waiting)` drops the prior state synchronously. However, `set_scanning()` and `set_guesting()` spawn detached startup workers. Their `start_host()` / `start_guest()` paths can construct EasyTier before checking the capture token. A stop during startup can therefore return while a detached startup worker is still unwinding.
- `Terracotta.setWaiting(context, true)` also sends an asynchronous `ACTION_STOP` to `TerracottaVPNService`. The service owns and closes its Java `ParcelFileDescriptor`; the app must wait for that cleanup and for Android to stop reporting the old VPN transport.
- The upstream Terracotta manifest tracked EasyTier's moving `main` branch. The matching EasyTier tag `v2.5.0-terracotta.2` is pinned to commit `66c82d0a99ae6733463e37eaa3b8c91f584c4689`. The upstream Terracotta build workflow demonstrates a four-ABI Android native build.

## 2B. Stop-and-wait implementation gate

The maintenance branch is adding a native `stopAndWait(timeout)` API. It serializes new host/guest startup, changes the state to Waiting, waits for tracked startup workers to finish, and clears pending VPN configuration. A timeout returns failure; it is never permission to proceed with another VPN.

The Java ownership coordinator must also:
1. disable acceptance of new Terracotta VPN requests before stopping;
2. reject pending and late requests, including delayed permission results and delayed service starts;
3. call native `stopAndWait()` from a background thread;
4. wait for `TerracottaVPNService` to close its descriptor and stop; and
5. confirm Android no longer reports an active VPN transport before establishing ChatGPT's TUN.

Do not multiplex or reuse the two TUN descriptors. On timeout, unknown service state or an external VPN conflict, abort ChatGPT VPN startup and leave the other VPN untouched. EasyTier will remain stopped after a ChatGPT VPN session until the user explicitly starts it again.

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


## 2B. Additional source-level lifecycle finding (follow-up)

The application wrapper `FCL/src/main/java/com/tungsten/fcl/terracotta/Terracotta.java` was also inspected. Its `setWaiting(Context, boolean manual)` behavior is important:

- It stops the Terracotta state notification listener and calls `TerracottaAndroidAPI.setWaiting()`.
- It calls `stopTerracottaVpn(context)` only when `manual == true`; when false, it does not request the VPN service to stop.
- `stopTerracottaVpn()` only sends `ACTION_STOP` to the foreground service. The service closes its Java-held `ParcelFileDescriptor` in its cleanup path, but the service stop request is asynchronous.
- Therefore neither the Waiting state nor the return from `setWaiting()` proves that the native EasyTier engine has finished using the TUN descriptor. The existing Java API has no join/acknowledgement that can safely gate sing-box startup.

### Required implementation gate

Before enabling a ChatGPT global-TUN button, the Terracotta/native layer needs a verifiable stop contract, preferably a stop-and-join method that:
1. prevents new VPN requests;
2. stops the EasyTier engine and waits for its worker threads to exit;
3. confirms native use of the TUN descriptor has ended;
4. closes/releases the descriptor exactly once; and
5. reports completion or a bounded failure to the app.

Only after that acknowledgement may the coordinator start sing-box and call `Builder.establish()`. On timeout or unknown state, abort the switch and leave the existing VPN untouched. On sing-box stop, restore EasyTier only through an explicit user action or a previously opted-in restoration setting.

This is a hard safety gate, not a UI inconvenience. Implementing a second VPN service before this contract exists risks pre-empting Android's active VPN and leaving native code with a stale descriptor. No global-VPN implementation or APK should be marked complete until this gate is satisfied and device-tested.

## 9. Current implementation status (2026-12-16)

- Completed: inspection of the Java Terracotta lifecycle, upstream Terracotta Rust source, EasyTier launcher teardown, sing-box Android platform interface and app build/version configuration.
- Completed: first diagnostic commit adds a bounded local startup log and lets the user copy it by long-pressing the ChatGPT node status. It records stages, HTTP status, region/protocol and exception stack frames without recording node addresses, credentials or sing-box config.
- In progress: native `stopAndWait0` source patch, pinned EasyTier dependency and CI rebuild pipeline for all four Android ABIs. CI must prove the native source compiles before Java relies on the new native method.
- Not implemented yet: ChatGPT global TUN routing, ChatGPT VPN permission flow, VPN ownership coordinator, manual region selector and real-device handoff validation.
- App version remains `1.3.8.1` / versionCode `1381` as explicitly requested. PR #17 remains Draft until the complete feature is built, checked and tested on an Android device.
