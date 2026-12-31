# SYN 2IR 1.3.12.5 — Independent Bot Behavior

## Changes
- Enter an independent ore-prospecting/mining routine after joining; do not wait for a player to assign the first task.
- No owner binding and no default follow target. Follow is available only after an explicit player request.
- A player may ask for a task, but the bot evaluates whether it is safe and within its supported abilities; it can briefly decline.
- A conflicting request does not silently replace an already accepted active task. Bounded resource hunts may suspend and restore the previous task.
- Return-home restores the suspended task after reaching the saved base.
- The stop-task action returns the bot to its independent routine.
- Keep ordinary server replies brief, normally under 20 Chinese characters.

## Current Scope
The autonomous default uses the currently implemented local skills: nearby ore prospecting/mining, food checks, hostile-mob defence and confirmed-damage retaliation. It is not yet full Minecraft progression. Automatic wood gathering, complete crafting chains, equipment repair, portal construction and cross-dimension planning remain future work.

## Validation
Source-level changes are committed for PR #31. Engine tests and the Android APK build must pass before this version is considered build-verified; Android 15 device and Java 26.1 server tests remain required.
