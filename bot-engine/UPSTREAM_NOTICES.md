# Upstream code and license notices

SYN 2IR reuses and adapts selected open-source Mineflayer agent work. These are code-level references, not endorsements.

## Mindcraft — Pathfinder recovery patch

- Repository: https://github.com/mindcraft-bots/mindcraft
- Source ref: `develop`, file `patches/mineflayer-pathfinder+2.4.5.patch`
- Source blob: `812726956832f79098a33755d7bcbdd8678ef922`
- License: MIT; copyright notice retained in `licenses/Mindcraft-MIT-LICENSE.txt`.
- Reuse: the patch is applied to the pinned `mineflayer-pathfinder@2.4.5` dependency during CI packaging. It the 26 hunks that match the published 2.4.5 package improve partial-search handling, A* state handling, movement/edge/parkour behavior and path recovery. One final swim/trampling/climbable hunk was excluded because its context does not match the published 2.4.5 package; the patch is not force-applied.
- Compatibility note: the patch was developed in Mindcraft's own Mineflayer setup. SYN uses the same Pathfinder package version, but a successful patch/build does not prove in-world behavior on Minecraft Java 26.1 or Android. SYN must retain its own safety checks and complete real-server regression tests.

## Mindcraft — always-on reflex architecture

- Repository: https://github.com/mindcraft-bots/mindcraft
- Source ref: `develop`, file `src/agent/reflexes.js`.
- License: MIT; copyright notice retained in `licenses/Mindcraft-MIT-LICENSE.txt`.
- Reuse/adaptation: SYN adds a CommonJS physics-tick reflex controller for hollow-block escape, close phantom strikes, and emergency lava/fire escape. The module is adapted to SYN's embedded Node runtime and remains separate from the LLM planner; it does not import Mindcraft's desktop viewer, ESM agent stack, or model-generated code execution.
- Compatibility note: this is a selective adaptation of the reflex architecture, not a full Mindcraft runtime port. The upstream project currently documents Minecraft support through 1.21.11, while SYN's pinned Mineflayer runtime targets Java 26.1; upstream game-version assumptions are not copied.

## Minecraft-Agent — navigation and collection recovery patterns

- Repository: https://github.com/XnUnknown/Minecraft-Agent
- Source ref: `master`, files `src/util/navigate.ts`, `src/bot/movement.ts`, and `src/skills/actions/gathering.ts`.
- License: MIT; copyright notice retained in `licenses/Minecraft-Agent-MIT-LICENSE.txt`.
- Reuse/adaptation: distance-scaled long-travel deadlines, no-progress detection, periodic path reissue, jump-only stuck recovery, outward chunk search, per-target collection timeouts, and skipping repeatedly unreachable collection targets.
- These patterns were adapted to SYN's CommonJS Node 24 runtime and AbortSignal-based local executor. ReflexLayer, TypeScript DI, desktop viewer, arbitrary generated-code execution, provider UI, and unrelated task/memory systems were not imported.

## Scope

No third-party project is copied as a complete application. SYN retains its own Android host, authenticated local IPC, planner schema, world observation, action allowlist, model API ownership and PvP policy. All reuse is subject to the license files above.


## Mindcraft — combat decision architecture and skill retrieval

- Repository: https://github.com/mindcraft-bots/mindcraft
- Source ref: `develop`, files `src/agent/combat.js`, `src/agent/library/skill_library.js`, `tests/challenges/courses/combat/README.md`.
- License: MIT; the upstream license is retained in `licenses/Mindcraft-MIT-LICENSE.txt`.
- Reuse/adaptation: SYN adopts the design separation between self-preservation, immediate self-defense and optional aggression; it also adopts the idea of selecting only a small set of context-relevant knowledge entries rather than sending every skill document on every decision. SYN's implementation is a deterministic local signal/tag retriever with a bounded six-entry context. No Mindcraft combat or skill-library source code is copied.
- Validation note: Mindcraft's published combat courses are useful design references, not proof that the same tactics work on SYN's Java 26.1 server/runtime. Real-server testing remains required.

## PrismarineJS — Mineflayer PVP timing and target handling

- Repository: https://github.com/PrismarineJS/mineflayer-pvp
- Source ref: current repository source, files `src/PVP.ts`, `src/TimingSolver.ts`, `src/Cooldown.ts`, and `examples/guard.js`.
- License: MIT.
- Reuse/adaptation: SYN uses these sources as references for attack-range awareness, weapon-dependent attack cooldown, target-loss handling and shield-aware creeper defense. The combat knowledge catalog paraphrases the concepts; it does not copy the upstream plugin implementation or replace the pinned `mineflayer-pvp@1.3.2` runtime dependency.
- Compatibility note: upstream defaults and metadata assumptions are not copied as universal Java 26.1 rules. Live server behavior and the installed plugin remain authoritative.


## PrismarineJS — attack cooldown timing reference

- Repository: https://github.com/PrismarineJS/mineflayer-pvp
- Source ref: current repository source, files `src/TimingSolver.ts`, `src/Cooldown.ts`, `src/AttackSpeeds.json`, and `src/PVP.ts`.
- License: MIT.
- Reuse/adaptation: SYN implements its own timing-solver object against the public `meleeAttackRate.getTicks(bot)` hook and uses the published weapon attack-speed/cooldown concepts to schedule a jump before a full-cooldown attack. SYN does not copy the upstream PVP class or timing-solver source. The separate controller adds bounded left/right strafe bursts and skips critical jumps in unsafe movement states.
- Validation note: a locally estimated falling window is not proof of a server-registered critical hit. Timing, entity physics, latency, terrain and anti-cheat compatibility require real Java 26.1 server testing.


## MineDojo Voyager — learned Minecraft skill references

- Repository: https://github.com/MineDojo/Voyager
- Source ref: `main`, checkpoint directories `skill_library/trial1` and `skill_library/trial2`.
- License: MIT; copyright notice retained in `licenses/Voyager-MIT-LICENSE.txt` and in the imported skill-library metadata.
- Reuse/adaptation: SYN bundles a curated set of 15 skill descriptions and condensed JavaScript-style examples covering wood gathering, crafting progression, mining, cave exploration, food and hostile-mob encounters. The planner retrieves up to three relevant examples locally and adapts them to SYN's validated native actions.
- Important limits: this is a small curated subset, not the full Voyager checkpoint or raw gameplay replay archive. The examples are reference-only and are not executed; Voyager helper APIs, world-version assumptions and task sequences are not directly compatible with SYN's Android runtime. Live Minecraft observations and verified executor results take precedence.
