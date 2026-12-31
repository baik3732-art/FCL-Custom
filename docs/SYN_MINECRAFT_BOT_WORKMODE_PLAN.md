# SYN Minecraft Server Bot in Work Mode

## Product boundary

The Minecraft bot is a capability inside SYN AI Work Mode, not a standalone Android application. It shares SYN's settings, encrypted AI API credential, chat workspace, notification conventions and task-control surface. Its Minecraft network session is nevertheless owned by a dedicated Android foreground service and does not occupy the existing single SYN Agent task slot.

The first iteration is intentionally narrow: an independent Minecraft Java player session, status and chat. It does not yet play the game autonomously.

## Initial protocol and authentication

The current implementation uses GeyserMC MCProtocolLib's `protocol:26.1-1` artifact and targets Minecraft Java 26.1. MCProtocolLib is MIT-licensed. The bot currently uses the offline-profile constructor only. SYN requires an explicit confirmation that the target server administrator has set `online-mode=false`. An offline username is not a way to access an online-mode server, bypass Microsoft authentication, whitelist, ban, or other server access rules.

Microsoft online-mode support would require a separate user-owned Minecraft account sign-in and secure token storage. It is not part of this iteration. Do not reuse the user's primary game account.

## Android lifecycle

`SynMinecraftBotService` is a dedicated foreground service with a persistent notification and an explicit Stop action. It reconnects with bounded exponential backoff while the saved bot session is active. Leaving the AI Activity does not intentionally stop the bot.

Foreground service execution is not a promise of permanent uptime. Force-stop, process termination, vendor battery management, network loss and server maintenance may interrupt the session. Status is stored locally so the user can inspect the last known state. There is no automatic replay of gameplay actions after a process restart.

## Player chat and quota policy

Supported local commands:
- `!syn help`
- `!syn status`
- `!syn name <nickname>` (the first valid nickname is accepted and then locked)
- `!syn ask <question>`
- `@<bot-name> <question>`

Messages beginning with the bot's display name or account name (with or without an @ prefix), plus !syn ask commands, are sent to the configured AI endpoint. Unaddressed public chat stays local. The bot has a short per-player context, a five-second request cooldown, a maximum of 24 requests per hour and a small response token cap. The bot prompt does not provide server command, OP or arbitrary tool capabilities.

Recent chat is capped and stored locally. API credentials are read from the existing Android Keystore-backed `ApiKeyStore`; this feature does not embed API keys or persist server passwords.

## Work Mode integration

The plus menu exposes a Server Bot panel only when Work Mode is active. Connection configuration remains a user action rather than an AI tool. The Work Mode tool registry can inspect bot status, read recent local chat, send ordinary chat text, and disconnect the bot. Sending slash-prefixed commands is rejected.

The bot's own chat response loop is independent from SYN's general Work Mode Agent loop. It does not consume the Agent loop budget or tool registry slots.

## Staged roadmap

1. **Connection/chat MVP:** Java 26.1 offline-mode session, notifications, reconnection, manual chat, addressed AI replies and on-device chat history.
2. **Protocol and server matrix:** test actual HONOR Android 15 networking, packet compatibility, chat signatures, server implementations, reconnect and foreground service stability. Add explicit supported version selection before broadening protocol support.
3. **Local behavior engine:** only after a working protocol baseline, implement a local state machine for bounded actions such as look, move, follow, eat, inventory inspection and safe stop. These high-frequency actions must not call the model every tick.
4. **AI planner:** ask the model for high-level goals or recovery decisions, then pass typed goals to the local executor. Never let model output raw packets or arbitrary server commands.
5. **Advanced gameplay:** pathfinding, collecting, mining, inventory and storage require individual safety constraints, world/server policy review and device validation.

## Validation required before release

- Build and focused JVM policy tests pass on CI.
- Android 15 install and launch succeeds on HONOR BRP-AN00.
- Connection and login work on an owned/test offline-mode server with the exact target protocol.
- Chat send and receive work with the server's secure-chat configuration.
- Disconnect, reconnect, network loss, notification Stop and process recovery behave predictably.
- The Xishu model receives requests only after an explicit bot mention, with rate limits observed.
- API key and chat transcript do not appear in logs.

Keep the feature PR Draft until CI and device/server validation pass.


## Autonomous gameplay engine prototype (2026-12-31)

A separate experimental package now exists at `bot-engine/`. It is not packaged in the Android APK and is not yet connected to `SynMinecraftBotService`.

### Engine choice

The prototype uses Mineflayer 4.39.1, which currently documents Minecraft Java 26.1 support and requires Node.js 22+. It composes:
- Mineflayer for the Java player session, entity/world state, inventory and actions.
- mineflayer-pathfinder for navigation.
- mineflayer-pvp for local combat.
- mineflayer-collectblock for tool selection, pathfinding, block breaking and item collection.

The local behavior loop is deliberately separate from the LLM. It checks survival state, attacks only a conservative hostile-mob whitelist, retreats from close creepers, eats known food items, pauses on a nearly full inventory, searches configured ore blocks and follows a named player. Ordinary public chat does not trigger model requests.

### PvP policy

PvP is off by default. The Android host must explicitly enable PvP and approve an exact player name before calling the attack method. No name prefixes, substring matches, or general "attack everyone" behavior are accepted. The server's PvP settings and rules still govern whether damage is possible. Unknown entity types are ignored.

### Low-cost model policy

The future Android host should call the selected low-cost model only when a natural-language request must be converted to a typed mission, a task is blocked and needs replanning, or a player explicitly addresses the bot. Movement, pathfinding, routine PVE, food, mining and pickup must stay local. Model output must become a validated typed mission, never raw packets or server commands.

### Android runtime gate

Mineflayer requires Node.js 22+, so the Node.js Mobile 18 runtime is not sufficient for the current pinned Mineflayer release. A Node.js 24 mobile build is being evaluated. The first engine CI install exposed that mineflayer-collectblock 1.7.0 exists on GitHub master but is not published to npm; pin the published 1.6.0 release until a reviewed source build is deliberately packaged. The surfaced Node 24 mobile build recipe is a third-party fork and its repository does not declare a single SPDX license; do not redistribute its prebuilt release binary until source, patch provenance and license obligations have been reviewed. Prefer building from pinned source in CI, then verify ABI, 16 KB page compatibility, runtime memory and app size.

The mobile runtime must run as one embedded Node instance in the SYN app process, with no child-process dependency. The Android service will own startup and shutdown; Node storage paths must be inside app-private directories, with explicit TMPDIR/HOME and a memory cap. A private local IPC channel with an ephemeral token will connect Kotlin to Node. The existing MCProtocolLib MVP remains the fallback until device/server tests pass.

### Prototype status and limitations

The prototype currently covers a narrow first behavior set, not a complete autonomous player. Inventory-full pauses and reports; automatic chest finding/depositing, crafting, equipment repair, safe exploration, base construction and persistent persona memory are not implemented. The Android bridge, embedded Node runtime, package lockfile, APK packaging, HONOR Android 15 test and actual Java 26.1 server test remain release gates. Keep this PR Draft.
