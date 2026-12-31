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

Only explicitly addressed questions are sent to the configured Xishu Chat Completions endpoint. Ordinary public chat stays local. The bot has a short per-player context, a five-second request cooldown, a maximum of 24 requests per hour and a small response token cap. The bot prompt does not provide server command, OP or arbitrary tool capabilities.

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
