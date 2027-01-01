# SYN Minecraft Bot Engine (experimental)

This package is the local gameplay engine for SYN 2IR Work Mode's autonomous bot path. The arm64 Android build workflow packages the pinned Node.js Mobile runtime and Mineflayer dependencies; SynMinecraftBotService starts it through SynMinecraftBotNodeClient over an authenticated app-private filesystem socket. The MCProtocolLib path remains the non-autonomous chat fallback.

## Engine choice

Mineflayer 4.39.1 advertises Minecraft Java 26.1 support and requires Node.js 22 or newer. The engine pins the 26.1 target and uses the Mineflayer ecosystem for movement, combat and collection rather than asking the model to emit low-level packets.

- mineflayer: Java protocol session, world/entity knowledge, movement and inventory.
- mineflayer-pathfinder: navigation, with inventory-backed block placement for safe one-block towers, steps and supported gap-crossing routes.
- mineflayer-pvp: PVE combat and explicitly authorized PvP.
- mineflayer-collectblock: path to blocks, select a harvesting tool, dig and collect drops.

## Prototype API

createMinecraftBotEngine({ onEvent }) exposes:

- connect(config): Java 26.1 and explicit confirmation that the server uses online-mode=false.
- setMission({ type: "mine", ores?: [...] }): search nearby loaded chunks and collect configured ores.
- setMission({ type: "hunt", resource: "ender_pearl", count?: 1 }): hunt a whitelisted mob for a specific drop, then restore the previous mission.
- setMission({ type: "follow", player }): optionally follow a visible player only after an explicit request; this is never the default mode.
- setMission({ type: "survive" }): run local survival checks.
- setHome() and setMission({ type: "return_home" }): save the current base position and navigate back.
- setPvpPolicy(true, ["ExactPlayerName"]) plus attackPlayer(name): PvP is off by default and requires an exact target approved by SYN.
- sendChat(message), status(), disconnect().

On spawn, the bot starts in observation-only idle state. It sends a compact world, inventory, nearby-entity and visible-ore snapshot to the Android host for a model decision and does not prospect or mine by default. A bounded model decision is requested at five-minute intervals during supervision; local safety defence remains active. Any player may address it by its account/display name. Follow is an optional explicit task only. The planner may decline requests, and the engine prevents a new request from silently replacing an already accepted active task. Bounded resource hunts and return-home requests suspend and then restore the independent mission.

The local supervisor handles whitelisted hostile mobs, confirmed-damage retaliation from a separate conditional-neutral whitelist, close creeper retreat, food and inventory checks, ore collection, resource hunting, optional follow tasks and scaffold-material replenishment. Pathfinder may place only a curated set of common blocks (dirt, cobblestone, stone variants and netherrack) for movement; the storage loop preserves a combined reserve of eight blocks across all scaffold material types. Legacy supervisor traversal keeps route digging disabled; the AI planner may opt into digging for individual `move` or `collect` actions when required. A neutral mob is not attacked merely because it is nearby; retaliation requires Mineflayer's damage event to identify that mob as the source. Players are never retaliated against automatically. Resource hunts are limited to an explicit item-to-mob map, stop at the requested inventory quota and restore the suspended mission. Routine behavior does not call an LLM in its action loop. Ordinary public chat is never forwarded; only a direct mention or !syn ask produces an ai_request event for the Android host.

The local skill set now includes bounded natural-tree detection and wood gathering. It rejects stripped decorative logs and suspicious large log clusters, checks for a leaf canopy and soil-supported trunk, collects connected trunk logs from a verified ground-level approach through mineflayer-collectblock, disables parkour and terrain digging during tree collection, skips upper logs outside normal ground reach, and verifies inventory progress. Simple chat commands such as “砍树” are routed locally without an LLM request. On spawn, the engine starts a bounded eight-log bootstrap task when fewer than eight logs are held and a nearby natural tree is confirmed. This is not yet a full Minecraft progression agent: recipe-driven crafting, tool progression, equipment repair, portal construction and cross-dimension planning are not implemented.

## Low-token design

The Android host owns the API key and calls the configured model for natural-language mission parsing, periodic world-state decisions and explicitly addressed conversation. Decisions are rate-limited; movement, pathfinding, mining, pickup, eating and routine PVE execution remain local. Movement, pathfinding, mining, pickup, eating and routine PVE decisions remain local. The model is not called every tick or for each block.

## Local critical-hit timing and combat movement

`src/combat-movement.js` installs a local physics-tick controller while Mineflayer PVP has an active target. It reuses the PVP plugin's public `meleeAttackRate.getTicks(bot)` timing hook with the same weapon attack-speed/cooldown table, then schedules a short jump so a full-cooldown melee hit is expected during descent. It suppresses sprint during that window because sprinting invalidates Java critical hits. It also alternates left/right movement in short bursts at safe close range; creepers and unsafe movement states are excluded. The controller does not add model calls or dependencies and restores the original timing solver when stopped.

This is timing and movement assistance, not proof that the server registered a critical hit. The engine emits an estimated critical-window event from local airborne/falling/sprint state. Server-side damage/critical confirmation and tuning against moving player targets, mobs, latency, terrain and anti-cheat still require real-world testing. If the geometry or movement state is unsafe, the controller skips the jump/strafe rather than forcing it.

## Local combat knowledge

The runtime bundles a curated combat catalog in `src/combat-knowledge-data.json`. `src/combat-knowledge.js` selects at most six relevant entries from live observations (nearby hostile/conditional mobs, crowd size, ranged threats, health/food, available weapons/shield, hazards, recent knockback and explicitly allowlisted PvP context). The engine attaches the compact result to `status().combatKnowledge`, which travels with normal planner observations. Retrieval is local, deterministic and does not call the model or add an API request. The entries are tactical guidance, not hard-coded action sequences; live world state and the executor remain authoritative.

## Android integration status

The arm64 APK build embeds a pinned Node.js Mobile 24.22.1 runtime archive and the Mineflayer application bundle. CI verifies the runtime archive checksum, AArch64 ELF identity, exported Node entry symbol and license notices before staging the runtime assets and native library into the APK. The Kotlin host starts the embedded runtime on a dedicated worker thread, uses a token-authenticated filesystem-domain socket, keeps writable paths inside the app sandbox and caps the runtime heap at 384 MiB.

The runtime packaging and source-level integration are present, but Android 15 device behavior and an owned Java 26.1 server session remain unverified. The MCProtocolLib connection path remains available when autonomous mode is disabled; do not describe either path as field-tested until the device/server validation gates pass.

## Known limitations

- The unconditional PVE whitelist is conservative; unknown mob types are ignored. Conditional-neutral mobs (enderman, piglin, zombified piglin, bee, wolf and iron golem) are attacked only after a verified damage-source event.
- Resource hunting currently supports ender pearls, blaze rods, bones, string and rotten flesh. Search is limited to entities loaded within 48 blocks; cross-dimension travel and mob spawning are not implemented.
- PvP only targets an exact username explicitly approved by SYN. Server rules still apply.
- Close creepers trigger retreat rather than melee combat.
- When inventory space is low and a home is saved, the engine returns to a nearby chest/barrel and deposits only whitelisted mined materials and drops. It never drops overflow items onto the ground. Automatic container crafting/placement and full storage sorting are not implemented.
- Return-home navigates to a saved position.
- Scaffold placement is limited to pathfinder movement recovery; the bot does not yet expose a general-purpose place-any-block building API or blueprint executor.
- If no safe scaffold blocks are in inventory and none can be gathered nearby, the pathfinder cannot build a tower; it will continue only along a reachable non-building route.
- This package has not been run on Android and does not prove long-duration background stability.
- It is experimental until package locking, the embedded runtime, Android bridge, device tests and owned-server tests pass.


## Compact AI planner contract

`src/planner.js` validates a small JSON response from the selected low-cost model. The schema is in `planner.schema.json`, with a short prompt in `PLANNER_PROMPT.md`. A natural-language task becomes one typed mission; a normal conversation becomes a reply and leaves the active mission unchanged. Stop becomes the local idle mission. Raw server commands and model-supplied PvP targets are rejected. The Android host should send only a compact current status plus a small recent-chat window, not the full server transcript.

## Android private IPC entrypoint

`android-entry.js` exposes the engine over one authenticated filesystem-domain socket. Kotlin must send the 256-bit startup token in the initial auth line. Requests are newline-delimited JSON with typed request names and numeric IDs; events are returned on the same private socket. The server accepts a single local client, caps each line at 64 KiB and never binds a TCP/network port. The Node process is expected to shut down by disconnecting the bot and closing the socket/server so the embedded event loop can drain; do not call `process.exit()` from the embedded process.

## Autonomous ore prospecting

When no target ore is visible within 48 blocks, the local engine now walks a bounded 40-point prospecting route around the saved base or the spawn location. Destinations are on five rings (24–88 blocks). The legacy bounded prospecting route keeps digging disabled; model-authored movement and collection actions can opt into digging through their own `allowDigging` field when the selected goal requires it. A blocked target is abandoned after 45 seconds. At each new area the ore scan resumes; this is exploratory mining, not yet a fully engineered branch-mining tunnel or automatic chest-storage system.

## Base storage loop

When a mine mission has one or fewer empty inventory slots and a base position has been saved, the local engine returns to that position and searches within 8 blocks for a chest, trapped chest or barrel. It deposits only an explicit mined-material whitelist (ores, raw materials, common mined blocks and drops). Food, armor, tools, weapons and unknown items are never deposited. A missing/full container pauses the mission and reports the reason; it never throws items on the ground. After successful storage with free slots available, ore scanning and prospecting resume from the base. Automatic chest crafting/placement is not included.


## AI-led autonomous player (1.3.12.10)

The bot starts a model decision immediately after spawn and respawn. The model chooses the survival or development goal from the live world state, then submits a short sequence of general Mineflayer actions. The engine does not hard-code a starter tree/mining route.

Available capabilities are exposed as general actions (collect blocks, craft, smelt with model-selected fuel in furnaces/blast furnaces/smokers, equip, use any inventory item, move, place, attack mobs, interact, deposit, withdraw, pick up dropped items, fish, eat model-selected food, look and wait). Each action uses the current registry and observed world; the result or failure is emitted back to SYN so the model can re-plan. The plan queue is continuously replenished after a goal completes. Action cancellation, per-action timeouts and entity checks are execution reliability measures, not a fixed survival progression.

This is still an experimental agent capability. Real gameplay quality, long sessions, food acquisition, safe navigation, crafting-table/furnace placement, storage use, server anti-cheat compatibility and device resource use require testing in an authorized Java 26.1 world.


## Upstream navigation and recovery reuse (1.3.12.13)

SYN now applies the MIT Mindcraft Pathfinder 2.4.5 recovery patch during CI packaging. The Node engine also adapts the long-travel progress loop, no-progress watchdog, jump/repath recovery and per-target collection timeout patterns from XnUnknown/Minecraft-Agent. Provenance and license notices are in [UPSTREAM_NOTICES.md](UPSTREAM_NOTICES.md).

Long trips no longer fail merely because they exceed one flat 90-second action window. The navigation helper scales the deadline with distance, watches actual distance progress, refreshes the current goal once after a prolonged stall, and fails with a concrete reason only after recovery makes no progress. The collection executor works target-by-target so an unreachable log is skipped rather than blocking the entire collection request. The global Pathfinder profile enables sprint, parkour and door use but keeps terrain digging disabled by default; only an individual model-selected action can opt into digging.

These changes still require play testing on an authorized Java 26.1 server and the target Android device.
