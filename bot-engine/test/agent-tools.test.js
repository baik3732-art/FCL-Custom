'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { executeAgentStep } = require('../src/agent-tools')

test('attack tool never targets a player entity even when its name matches the plan', async () => {
  const bot = {
    entity: { position: { distanceTo: () => 2 } },
    entities: {
      1: {
        id: 1,
        type: 'player',
        name: 'Alex_01',
        position: { distanceTo: () => 2 },
        isValid: true
      }
    },
    pvp: {
      attack: async () => { throw new Error('must never attack a player') }
    }
  }

  await assert.rejects(
    executeAgentStep(bot, { tool: 'attack', target: 'alex_01' }),
    /No matching mob is currently visible/
  )
})

test('attack tool only accepts visible mobs', async () => {
  let attacked = null
  const mob = {
    id: 2,
    type: 'mob',
    name: 'skeleton',
    position: { distanceTo: () => 3 },
    isValid: true
  }
  const bot = {
    entity: { position: { distanceTo: () => 0 } },
    entities: { 2: mob },
    pvp: { attack: async entity => { attacked = entity } }
  }

  const result = await executeAgentStep(bot, { tool: 'attack', target: 'skeleton' })
  assert.equal(attacked, mob)
  assert.equal(result.target, 'skeleton')
})


test('eat tool accepts a model-selected modded food without a vanilla food whitelist', async () => {
  const selected = { name: 'farmersdelight:vegetable_soup', type: 701, count: 1 }
  let equipped = null
  let consumed = false
  const bot = {
    entity: { position: { distanceTo: () => 0 } },
    inventory: { items: () => [selected] },
    equip: async item => { equipped = item },
    consume: async () => { consumed = true; bot.food = 20 },
    deactivateItem: () => {},
    food: 8
  }

  const result = await executeAgentStep(bot, {
    tool: 'eat',
    item: 'farmersdelight:vegetable_soup'
  })

  assert.equal(equipped, selected)
  assert.equal(consumed, true)
  assert.equal(result.item, 'farmersdelight:vegetable_soup')
  assert.equal(result.food, 20)
})


test('use tool equips and activates an AI-selected inventory item, then releases it', async () => {
  const selected = { name: 'minecraft:ender_pearl', type: 368, count: 2 }
  let equipped = null
  let activated = false
  let deactivated = false
  const bot = {
    entity: { position: { distanceTo: () => 0 } },
    inventory: { items: () => [selected] },
    equip: async item => { equipped = item },
    activateItem: () => { activated = true },
    deactivateItem: () => { deactivated = true }
  }

  const result = await executeAgentStep(bot, {
    tool: 'use',
    item: 'minecraft:ender_pearl',
    durationMs: 100
  })

  assert.equal(equipped, selected)
  assert.equal(activated, true)
  assert.equal(deactivated, true)
  assert.equal(result.item, 'minecraft:ender_pearl')
})


test('use action releases the active item when its session is cancelled', async () => {
  const controller = new AbortController()
  let activated = false
  let deactivated = false
  const item = { name: 'minecraft:bow', type: 261, count: 1 }
  const bot = {
    entity: { position: { distanceTo: () => 0 } },
    inventory: { items: () => [item] },
    equip: async () => {},
    activateItem: () => { activated = true },
    deactivateItem: () => { deactivated = true }
  }

  const action = executeAgentStep(bot, {
    tool: 'use',
    item: 'minecraft:bow',
    durationMs: 5000
  }, { signal: controller.signal })
  setTimeout(() => controller.abort(), 25)

  await assert.rejects(action, /Action cancelled/)
  assert.equal(activated, true)
  assert.equal(deactivated, true)
})

test('move action stops the pathfinder goal and waits for cancellation', async () => {
  const controller = new AbortController()
  let rejectPath
  let goalCleared = false
  let controlsCleared = false
  let canDigWhenPathStarted = null
  const movements = { canDig: false }
  const pathPromise = new Promise((resolve, reject) => { rejectPath = reject })
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    pathfinder: {
      goto: () => {
        canDigWhenPathStarted = movements.canDig
        return pathPromise
      },
      setGoal: goal => {
        if (goal == null) {
          goalCleared = true
          rejectPath(new Error('Pathfinder goal cancelled'))
        }
      }
    },
    clearControlStates: () => { controlsCleared = true }
  }

  const action = executeAgentStep(bot, {
    tool: 'move',
    x: 24,
    y: 64,
    z: -8,
    allowDigging: true
  }, { signal: controller.signal, movements })
  setTimeout(() => controller.abort(), 25)

  await assert.rejects(action, /Action cancelled/)
  assert.equal(goalCleared, true)
  assert.equal(controlsCleared, true)
  assert.equal(canDigWhenPathStarted, true)
  assert.equal(movements.canDig, false)
})


test('the collectblock auto-tool dependency is installed and exposes a Mineflayer plugin', () => {
  const packageInfo = require('../package.json')
  assert.equal(packageInfo.dependencies['mineflayer-tool'], '1.2.0')
  const toolPlugin = require('mineflayer-tool').plugin
  assert.equal(typeof toolPlugin, 'function')
})
