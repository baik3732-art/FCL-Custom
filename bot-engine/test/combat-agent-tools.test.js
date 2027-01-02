'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { executeAgentStep } = require('../src/agent-tools')

test('model attack intent is routed to CombatController and does not call a raw attack primitive', async () => {
  const bot = {
    entity: { position: { distanceTo: () => 1 } },
    pvp: { attack: async () => { throw new Error('raw attack must remain executor-owned') } }
  }
  let received = null
  const combatController = {
    engage: async target => {
      received = target
      return { started: true, target, executorOwned: true }
    }
  }
  const result = await executeAgentStep(bot, { tool: 'attack', target: 'zombie' }, { combatController })
  assert.equal(received, 'zombie')
  assert.deepEqual(result, { started: true, target: 'zombie', executorOwned: true })
})
