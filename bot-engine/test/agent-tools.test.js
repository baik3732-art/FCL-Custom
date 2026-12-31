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
