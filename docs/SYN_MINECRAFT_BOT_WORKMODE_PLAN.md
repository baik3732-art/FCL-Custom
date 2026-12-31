# SYN 2IR Minecraft Autonomous Player — implementation direction

The default behavior is autonomous development, not observation-only and not a fixed startup script.

The model owns the strategic decisions: what goal matters now, which capabilities to use, their order, whether a particular `move` or `collect` action may dig through terrain, when to change approach, and what to pursue after a goal completes. The engine exposes general Minecraft operations and current world state; it does not force a tree-first, mine-first or other mandatory progression route.

## Decision / execution loop

1. On spawn or respawn, collect a fresh status snapshot and request a model-authored objective.
2. The model returns a short ordered action plan based on the actual state.
3. Mineflayer executes one action at a time through general capabilities.
4. Report each completed action and any failure, with a refreshed world snapshot.
5. Continue the remaining plan when valid; on failure, interruption or goal completion, ask the model to re-plan.
6. Player requests may influence priorities, but the player does not have to micromanage routine survival.

## Current general actions

- collect blocks and pickups using registry names and inventory verification;
- craft available recipes, smelt items with AI-selected fuel in furnaces/blast furnaces/smokers, and equip tools/armor;
- navigate to coordinates and place blocks with a real support face;
- interact with blocks, deposit to or retrieve from storage, pick up dropped items, fish, eat model-selected foods, use inventory items, look and wait;
- fight visible mobs. Player PvP remains separately disabled by default and requires explicit allowlist approval.

## Execution reliability

Use bounded single-action timeouts, cancellation, actual-world existence checks, inventory/result verification and recovery reporting. These controls prevent stale or impossible operations. They must not encode a mandatory survival sequence or substitute a finite task script for model reasoning.

The model may propose plans repeatedly for the entire server session. The per-plan action batch is bounded so it can be validated and observed, but there is no lifetime mission count or fixed progression list.

## Release gates

Node engine tests and Android CI must pass. The APK must install and start on HONOR BRP-AN00 / Android 15; then connect to an authorized Minecraft Java 26.1 test server. Verify that the model receives spawn observations, proposes and executes actions, re-plans after failures and completed goals, stops promptly, and does not attack players without explicit SYN authorization. Keep PR #31 Draft and do not merge until device/server validation succeeds.
