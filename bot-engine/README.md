# SYN Minecraft Bot Engine (experimental)

This package is the first local gameplay-engine prototype for SYN 2IR Work Mode. It is NOT yet wired into the Android foreground service or included in APK builds.

## Engine choice

Mineflayer 4.39.1 advertises Minecraft Java 26.1 support and requires Node.js 22 or newer. The engine pins the 26.1 target and uses the Mineflayer ecosystem for movement, combat and collection rather than asking the model to emit low-level packets.

- mineflayer: Java protocol session, world/entity knowledge, movement and inventory.
- mineflayer-pathfinder: navigation.
- mineflayer-pvp: PVE combat and explicitly authorized PvP.
- mineflayer-collectblock: path to blocks, select a harvesting tool, dig and collect drops.

## Prototype API

createMinecraftBotEngine({ onEvent }) exposes:

- connect(config): Java 26.1 and explicit confirmation that the server uses online-mode=false.
- setMission({ type: "mine", ores?: [...] }): search nearby loaded chunks and collect configured ores.
- setMission({ type: "follow", player }): follow a visible player.
- setMission({ type: "survive" }): run local survival checks.
- setHome() and setMission({ type: "return_home" }): save the current base position and navigate back.
- setPvpPolicy(true, ["ExactPlayerName"]) plus attackPlayer(name): PvP is off by default and requires an exact target approved by SYN.
- sendChat(message), status(), disconnect().

The local supervisor handles whitelisted hostile mobs, close creeper retreat, food and inventory checks, ore collection and follow tasks. It does not call an LLM in its action loop. Ordinary public chat is never forwarded; only a direct mention or !syn ask produces an ai_request event for the Android host.

## Low-token design

The intended Android host owns the API key and calls the cheapest configured model only for natural-language mission parsing, material replanning when blocked, or explicitly addressed conversation. Movement, pathfinding, mining, pickup, eating and routine PVE decisions remain local. The model is not called every tick or for each block.

## Android integration status

The Node.js runtime is NOT yet embedded. Android integration still requires a source-pinned Node.js Mobile build, JNI lifecycle control, private local IPC, cache/data directory setup, memory limits, shutdown and ABI packaging. Do not add an experimental third-party prebuilt runtime directly to a release APK. Prefer a reviewed source build with recorded upstream Node commit, mobile patch commits, licenses and checksums.

The existing MCProtocolLib connection implementation remains in Android as the fallback MVP until the Node runtime is integrated and verified. Do not remove it before Android 15 / Java 26.1 connection and gameplay tests pass.

## Known limitations

- The PVE whitelist is conservative; unknown mob types are ignored.
- PvP only targets an exact username explicitly approved by SYN. Server rules still apply.
- Close creepers trigger retreat rather than melee combat.
- Inventory-full pauses collection and reports status; chest discovery and depositing are not implemented yet.
- Return-home navigates to a saved position; automatic storage sorting is not implemented.
- This package has not been run on Android and does not prove long-duration background stability.
- It is experimental until package locking, the embedded runtime, Android bridge, device tests and owned-server tests pass.


## Compact AI planner contract

`src/planner.js` validates a small JSON response from the selected low-cost model. The schema is in `planner.schema.json`, with a short prompt in `PLANNER_PROMPT.md`. A natural-language task becomes one typed mission; a normal conversation becomes a reply and leaves the active mission unchanged. Stop becomes the local idle mission. Raw server commands and model-supplied PvP targets are rejected. The Android host should send only a compact current status plus a small recent-chat window, not the full server transcript.

## Android private IPC entrypoint

`android-entry.js` exposes the engine over one authenticated filesystem-domain socket. Kotlin must send the 256-bit startup token in the initial auth line. Requests are newline-delimited JSON with typed request names and numeric IDs; events are returned on the same private socket. The server accepts a single local client, caps each line at 64 KiB and never binds a TCP/network port. The Node process is expected to shut down by disconnecting the bot and closing the socket/server so the embedded event loop can drain; do not call `process.exit()` from the embedded process.

## Autonomous ore prospecting

When no target ore is visible within 48 blocks, the local engine now walks a bounded 40-point prospecting route around the saved base or the spawn location. Destinations are on five rings (24–88 blocks). General pathfinding has digging disabled, so it navigates only through reachable terrain and never mines a tunnel just to reach a prospecting point. A blocked target is abandoned after 45 seconds. At each new area the ore scan resumes; this is exploratory mining, not yet a fully engineered branch-mining tunnel or automatic chest-storage system.

## Base storage loop

When a mine mission has one or fewer empty inventory slots and a base position has been saved, the local engine returns to that position and searches within 8 blocks for a chest, trapped chest or barrel. It deposits only an explicit mined-material whitelist (ores, raw materials, common mined blocks and drops). Food, armor, tools, weapons and unknown items are never deposited. A missing/full container pauses the mission and reports the reason; it never throws items on the ground. After successful storage with free slots available, ore scanning and prospecting resume from the base. Automatic chest crafting/placement is not included.
