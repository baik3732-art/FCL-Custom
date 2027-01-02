'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createMinecraftBotEngine } = require('../src/engine')

test('native tool runs are serialized and expose their active request in status', () => {
  const engine = createMinecraftBotEngine({ onEvent: () => {} })
  assert.equal(engine.status().nativeToolRun.active, false)

  assert.equal(engine.beginPlannerRequest(41).accepted, true)
  assert.deepEqual(engine.status().nativeToolRun, { active: true, requestId: 41 })

  assert.equal(engine.finishNativeToolRun(40).stale, true)
  assert.equal(engine.status().nativeToolRun.active, true)

  assert.equal(engine.finishNativeToolRun(41).finished, true)
  assert.deepEqual(engine.status().nativeToolRun, { active: false, requestId: null })
})

test('native engine returns only the selected native tool group and exposes chat filter counters', () => {
  const engine = createMinecraftBotEngine({ onEvent: () => {} })
  const combat = engine.getNativeTools('combat')
  assert.deepEqual(combat.tools.map(tool => tool.function.name).sort(), [
    'attack_mob', 'reposition', 'retreat', 'set_combat_mode', 'switch_weapon'
  ].sort())
  assert.equal(engine.getNativeTools().tools.length, 24)
  assert.deepEqual(engine.status().pvp, { active: false, target: null })
  assert.deepEqual(
    engine.setPvpPolicy(true, ['Alex']),
    { active: false, target: null },
    'legacy global allowlist must not authorize player PvP'
  )
  assert.deepEqual(engine.status().pvp, { active: false, target: null })
  assert.deepEqual(engine.status().chatFilter, {
    received: 0, routed: 0, handled: 0, ignored: 0,
    lastDecision: null, lastReason: null, lastPlayer: null, lastAt: null
  })
})

test('native tool execution rejects stale request IDs before touching the world', async () => {
  const engine = createMinecraftBotEngine({ onEvent: () => {} })
  engine.beginPlannerRequest(8)
  await assert.rejects(
    engine.executeNativeTool('collect_blocks', { blocks: ['oak_log'], count: 1 }, 7),
    /stale/i
  )
})

test('native tool execution rejects unknown or unauthorized functions before world access', async () => {
  const engine = createMinecraftBotEngine({ onEvent: () => {} })
  engine.beginPlannerRequest(9)
  await assert.rejects(
    engine.executeNativeTool('attack_player', { target: 'Player123' }, 9),
    /not found or disabled/i
  )
})


test('native action cleanup releases pathfinding, digging and held movement controls', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'engine.js'), 'utf8')
  const start = source.indexOf('function releaseNativeActionControls () {')
  const end = source.indexOf('\n  }', start)
  assert.ok(start >= 0 && end > start, 'native action cleanup helper should be present')
  const cleanup = source.slice(start, end)
  assert.ok(cleanup.includes('bot.pathfinder.setGoal(null)'))
  assert.ok(cleanup.includes('bot.stopDigging()'))
  assert.ok(cleanup.includes('bot.clearControlStates()'))
  assert.ok(cleanup.includes('bot.pvp.forceStop()'))
  assert.ok(source.includes('releaseNativeActionControls()\n      mining = false'),
    'native action finally block must always release controls')
})

test('local combat reflex runs before an active model tool yields; proximity does not start a second model request', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'engine.js'), 'utf8')
  const start = source.indexOf('async function supervise () {')
  const end = source.indexOf('\n  async function disconnect', start)
  assert.ok(start >= 0 && end > start, 'supervisor implementation should be present')
  const supervisor = source.slice(start, end)

  const localCombatTick = supervisor.indexOf('combatController.tick()')
  const damageCheck = supervisor.indexOf('observeConfirmedDamageSource()')
  const activeToolGuard = supervisor.indexOf('if (nativeToolRunActive) return')
  const proximityModelRequest = supervisor.indexOf("requestUrgentReplan('nearby_hostile_mob')")
  const pvpCleanup = supervisor.indexOf('await stopCombat()', supervisor.indexOf('else if (bot.pvp.target'))

  assert.ok(localCombatTick >= 0 && localCombatTick < activeToolGuard,
    'the local combat controller must keep running while a model tool is active')
  assert.ok(damageCheck >= 0 && damageCheck < activeToolGuard,
    'confirmed damage must still be handled before yielding to the active tool')
  assert.ok(activeToolGuard > 0 && activeToolGuard < proximityModelRequest,
    'an active tool must not be replaced by a second proximity-only model request')
  assert.ok(activeToolGuard < pvpCleanup,
    'the active tool guard must run before supervisor PVP cleanup can stop the chosen target')
})
