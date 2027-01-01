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

On spawn, the bot sends a live world and inventory observation to the Android host and asks the model to choose its own first goal. The supervisor observes world changes and interrupts/re-requests a decision for nearby threats, confirmed damage, critical health and hunger; it no longer locally decides that every nearby hostile must be attacked, that every hit must be answered with melee, or that low health always means returning home. The remaining Mindcraft-inspired reflex layer is limited to immediate physical hazard escape (lava/fire and hollow-block recovery) plus a narrow point-blank phantom strike. It does not choose general mob combat tactics or player-PvP strategy. Ordinary public chat is never forwarded; only a direct mention or !syn ask produces an ai_request event for the Android host.

The default planner mode is experimental. It executes one model-selected action, records the real result and before/after state, refreshes the observation and asks the model what to try next. The app-private experience journal persists across bot sessions and is retrieved by relevance to the current player request or autonomous goal. Failed attempts are preserved as useful evidence. The model may choose batch mode only when the journal supports reusing a method that has repeatedly worked in similar conditions. This is episodic experience retrieval, not model fine-tuning and not a guarantee that every recorded action is universally reliable.

Tree recognition remains an optional observation aid; the model chooses whether, where and how to harvest. All model-selected collect steps use the general collectblock action again. There is no ground-only tree collector, forced tree route or automatic starter harvest. The same general tool approach applies to exploration, building, interacting with blocks and survival rather than predefining one progression sequence.

## Low-token design

The Android host owns the API key and calls the configured model for autonomous decisions and explicitly addressed conversation. The experiment mode intentionally returns to the model after each action so the agent can observe what actually happened before trying the next step. Batch mode can reduce requests when the experience journal shows a comparable method repeatedly succeeded. Pathfinding, block placement/collection, item use, inventory and combat plugins remain local execution tools; they do not decide the agent's overall goal.

## Model-led combat and PvP

The previous deterministic combat-movement controller has been removed. SYN no longer forces a jump on a predicted critical-hit tick or alternates left/right strafing on a fixed timer. Any server-reported damage source with a live entity position (including unknown/modded mobs and projectiles) produces a measured knockback observation; it is not filtered through the vanilla hostile-mob whitelist. The model chooses whether to attack, retreat, reposition, equip or resume its previous goal. Nearby threats, low health and hunger are decision triggers, not hard-coded tactical outcomes.

Mineflayer PVP remains as a low-level combat executor for model-selected mob attacks and explicitly authorized player PvP. Player PvP remains disabled by default and requires an exact target approved by SYN. The model can use generic movement, equipment and combat actions to build a response; the current runtime does not claim competitive player-level PvP skill or server-confirmed critical-hit timing.

## Local combat knowledge

The runtime bundles a curated combat catalog in `src/combat-knowledge-data.json`. `src/combat-knowledge.js` selects at most six relevant entries from live observations (nearby hostile/conditional mobs, crowd size, ranged threats, health/food, available weapons/shield, hazards, recent knockback and explicitly allowlisted PvP context). The engine attaches the compact result to `status().combatKnowledge`, which travels with normal planner observations. Retrieval is local, deterministic and does not call the model or add an API request. The entries are tactical guidance, not hard-coded action sequences; live world state and the executor remain authoritative.

## Android integration status

The arm64 APK build embeds a pinned Node.js Mobile 24.22.1 runtime archive and the Mineflayer application bundle. CI verifies the runtime archive checksum, AArch64 ELF identity, exported Node entry symbol and license notices before staging the runtime assets and native library into the APK. The Kotlin host starts the embedded runtime on a dedicated worker thread, uses a token-authenticated filesystem-domain socket, keeps writable paths inside the app sandbox and caps the runtime heap at 384 MiB.

The runtime packaging and source-level integration are present, but Android 15 device behavior and an owned Java 26.1 server session remain unverified. The MCProtocolLib connection path remains available when autonomous mode is disabled; do not describe either path as field-tested until the device/server validation gates pass.

## Known limitations

- Mob attack and retreat choices are model-led from live observations. The engine does not automatically attack every nearby hostile or automatically retaliate with melee after damage.
- Resource hunting currently supports ender pearls, blaze rods, bones, string and rotten flesh. Search is limited to entities loaded within 48 blocks; cross-dimension travel and mob spawning are not implemented.
- PvP only targets an exact username explicitly approved by SYN. Server rules still apply.
- Creepers and other hazards are presented to the planner as live threats; no universal retreat script is imposed.
- When inventory space is low and a home is saved, the engine returns to a nearby chest/barrel and deposits only whitelisted mined materials and drops. It never drops overflow items onto the ground. Automatic container crafting/placement and full storage sorting are not implemented.
- Return-home navigates to a saved position.
- General block placement and targeted item-on-block actions are available, but a full blueprint executor, structure verifier and cross-dimension portal workflow still require live testing.
- If no safe scaffold blocks are in inventory and none can be gathered nearby, the pathfinder cannot build a tower; it will continue only along a reachable non-building route.
- This package has not been run on Android and does not prove long-duration background stability.
- It is experimental until package locking, the embedded runtime, Android bridge, device tests and owned-server tests pass.


## Compact AI planner contract

`src/planner.js` validates a JSON plan from the model. Plan mode is either `experiment` (the default: execute one action, observe and replan) or `batch` (reuse a method supported by relevant repeated successful experiences). The schema is in `planner.schema.json`; the behavioral contract is in `PLANNER_PROMPT.md`. Raw server commands and arbitrary code are rejected, and player PvP still requires the separate SYN allowlist. The Android host passes the current player request into experience retrieval and supplies the compact relevant journal entries with the current world status.

## Android private IPC entrypoint

`android-entry.js` exposes the engine over one authenticated filesystem-domain socket. Kotlin must send the 256-bit startup token in the initial auth line. Requests are newline-delimited JSON with typed request names and numeric IDs; events are returned on the same private socket. The server accepts a single local client, caps each line at 64 KiB and never binds a TCP/network port. The Node process is expected to shut down by disconnecting the bot and closing the socket/server so the embedded event loop can drain; do not call `process.exit()` from the embedded process.

## Autonomous ore prospecting

When no target ore is visible within 48 blocks, the local engine now walks a bounded 40-point prospecting route around the saved base or the spawn location. Destinations are on five rings (24–88 blocks). The legacy bounded prospecting route keeps digging disabled; model-authored movement and collection actions can opt into digging through their own `allowDigging` field when the selected goal requires it. A blocked target is abandoned after 45 seconds. At each new area the ore scan resumes; this is exploratory mining, not yet a fully engineered branch-mining tunnel or automatic chest-storage system.

## Base storage loop

When a mine mission has one or fewer empty inventory slots and a base position has been saved, the local engine returns to that position and searches within 8 blocks for a chest, trapped chest or barrel. It deposits only an explicit mined-material whitelist (ores, raw materials, common mined blocks and drops). Food, armor, tools, weapons and unknown items are never deposited. A missing/full container pauses the mission and reports the reason; it never throws items on the ground. After successful storage with free slots available, ore scanning and prospecting resume from the base. Automatic chest crafting/placement is not included.


## Experience-driven autonomous player (1.3.12.22)

The bot starts a model decision immediately after spawn and respawn. It receives current world state plus relevant experience records, then selects its own next goal. For an unfamiliar task it returns one experimental action. The engine logs the action, execution result and before/after observations to an app-private JSON journal, and the planner is invoked again with the updated state. The model can revise a failed attempt rather than simply repeating the previous plan.

The general action surface includes collect, craft, smelt, equip, use, use_on_block, inspect_area, move, place, attack mobs, interact, deposit, withdraw, pickup, fish, eat, look and wait. The generic bounded inspect_area tool returns exact local block coordinates and cell states (including air and unloaded/unknown cells), so construction and interaction can be based on an actual spatial observation instead of an assumed surface. Targeted item use on a block is a generic operation (for example, using flint and steel on a selected block); it does not hard-code a Nether portal recipe or assume the portal was successfully lit. The model must verify the resulting world state.

The journal is bounded and survives bot disconnects/restarts through Android app-private storage. It records action-level episodes, not model weights. Repeated observed success can inform a later batch plan, but the current implementation is an initial experience-retrieval loop rather than a complete automatically abstracted Voyager-style skill library. Autonomous gameplay, portal construction, learned-skill reliability, combat performance, background stability and server compatibility still require real Android/server testing.


## Upstream navigation and recovery reuse (1.3.12.13)

SYN now applies the MIT Mindcraft Pathfinder 2.4.5 recovery patch during CI packaging. The Node engine also adapts the long-travel progress loop, no-progress watchdog, jump/repath recovery and per-target collection timeout patterns from XnUnknown/Minecraft-Agent. Provenance and license notices are in [UPSTREAM_NOTICES.md](UPSTREAM_NOTICES.md).

Long trips no longer fail merely because they exceed one flat 90-second action window. The navigation helper scales the deadline with distance, watches actual distance progress, refreshes the current goal once after a prolonged stall, and fails with a concrete reason only after recovery makes no progress. The collection executor works target-by-target so an unreachable log is skipped rather than blocking the entire collection request. The global Pathfinder profile enables sprint, parkour and door use but keeps terrain digging disabled by default; only an individual model-selected action can opt into digging.

These changes still require play testing on an authorized Java 26.1 server and the target Android device.

## Real Minecraft world validation

The previous Node test suite covers mocked engine and policy behavior. It does not, by itself, prove that a bot can act successfully in a live Minecraft world. The separate world harness uses the production Mineflayer engine against an isolated Minecraft Java 26.1 server:

- `npm run test:world` uses a deterministic decision double but executes the real SYN Mineflayer tools. It seeds a nearby oak log and a stationary zombie, then verifies collection, crafting and combat against the actual world/inventory state.
- `npm run test:world:api` uses the same world but asks a configured OpenAI-compatible Chat Completions API to select native Minecraft tools. Set `SYN_API_BASE_URL`, `SYN_API_MODEL` and `SYN_API_KEY` in the environment first. The base URL may include `/v1`; the harness appends `/chat/completions` unless that path is already present.
- GitHub Actions workflow `.github/workflows/syn-minecraft-world-test.yml` provisions a disposable vanilla Java 26.1 server and runs the no-key test on pull requests. The real-API test is an explicit manual workflow option and reads its values only from repository Actions secrets with the same names.

The deterministic test validates the SYN executor and world-state feedback, not model intelligence. The optional API test validates the model/provider's Chat Completions tool-call path; it does not validate the Android service bridge, Responses API, Android background execution, or long-session stability. Keep the PR in Draft until the workflow and then an Android 15 device/server session have been checked.

