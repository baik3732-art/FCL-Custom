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

test('attack executor restarts a transient PVP pursuit stop until the target is confirmed dead', async () => {
  const { EventEmitter } = require('node:events')
  const { attackMob } = require('../src/agent-tools')
  const bot = new EventEmitter()
  const target = {
    id: 7,
    name: 'zombie',
    type: 'mob',
    kind: 'Hostile mobs',
    isValid: true,
    position: {
      x: 2, y: 64, z: 0,
      distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
    }
  }
  bot.entities = { 7: target }
  bot.entity = {
    position: {
      x: 0, y: 64, z: 0,
      distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
    }
  }
  bot.inventory = { items: () => [{ name: 'iron_sword' }] }
  bot.heldItem = { name: 'iron_sword' }
  bot.pvp = {
    target: null,
    calls: 0,
    async attack (entity) {
      this.calls++
      this.target = entity
      if (this.calls === 1) {
        setTimeout(() => {
          this.target = null
          bot.emit('stoppedAttacking')
        }, 60)
      } else {
        setTimeout(() => {
          bot.emit('entityDead', entity)
          this.target = null
          bot.emit('stoppedAttacking')
        }, 60)
      }
    },
    forceStop () { this.target = null }
  }
  bot.pathfinder = { setGoal () {} }
  const result = await attackMob(bot, { target: 'zombie' }, new AbortController().signal,
    () => ({ mode: 'auto', range: 2.8 }))
  assert.equal(bot.pvp.calls, 2, 'transient stop should be retried by executor without a new model call')
  assert.equal(result.outcome, 'target_killed')
})
