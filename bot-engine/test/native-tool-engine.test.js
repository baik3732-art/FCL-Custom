'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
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
