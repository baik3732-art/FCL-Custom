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
