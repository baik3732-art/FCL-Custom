# SYN 2IR 1.3.12.6 — Basic Movement Scaffolding

## Changes
- Re-enable Mineflayer Pathfinder's inventory-backed block placement for one-block towers, steps and supported gap-crossing routes.
- Keep route digging disabled; the bot will not dig arbitrary terrain to force a path.
- Restrict scaffold materials to common expendable blocks: dirt, cobblestone, cobbled deepslate, stone/deepslate variants, netherrack, tuff, granite, diorite and andesite.
- Replenish a small scaffold reserve during mining/hunting when common source blocks are nearby.
- Preserve a combined total of eight scaffold blocks across all scaffold material types while depositing surplus mining materials at the saved base.
- Expose the current scaffold block count and reserve in engine status.

## Current Scope and Limits
This closes the basic movement gap where the bot could reach an ore or leave a one-block ledge only if a natural route existed. It can now use the pathfinder's supported block-placement moves when it has suitable blocks.

This does **not** add arbitrary construction, a blueprint executor, a tree farm builder or redstone automation. Route digging remains disabled. If there are no safe scaffold blocks in inventory and no nearby common blocks to collect, it cannot build its way out.

PvP behavior is unchanged: disabled by default, requiring SYN-side explicit enablement, an exact allowlisted username and a separate attack command. It does not automatically retaliate against players.

## Validation
Source changes and unit tests are committed to PR #31. CI must pass before calling this build-verified. Android 15 device and owned Java 26.1 server testing are still required.
