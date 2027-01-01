'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const {
  normalizeDamagePacket,
  normalizeVelocityPacket,
  attachCombatPacketListeners
} = require('../src/combat-network')

function makeBot () {
  const zombie = { id: 7, name: 'zombie', position: { x: 4, y: 64, z: 2 } }
  const arrow = { id: 9, name: 'arrow', position: { x: 3, y: 65, z: 2 } }
  return {
    entity: { id: 1, velocity: { x: 0.4, y: 0.2, z: -0.1 } },
    entities: { 7: zombie, 9: arrow },
    _client: new EventEmitter()
  }
}

test('damage_event maps protocol entity IDs and retains both responsible and direct entities', () => {
  const bot = makeBot()
  const result = normalizeDamagePacket({
    entityId: 1,
    sourceTypeId: 31,
    sourceCauseId: 8,
    sourceDirectId: 10
  }, bot)

  assert.ok(result)
  assert.equal(result.victimEntityId, 1)
  assert.equal(result.sourceCauseEntityId, 7)
  assert.equal(result.sourceDirectEntityId, 9)
  assert.equal(result.sourceEntity, bot.entities[7])
  assert.equal(result.sourceName, 'zombie')
  assert.equal(result.sourceResolved, true)
  assert.equal(result.sourceTypeId, 31)
})

test('damage_event is retained even when the cause and direct source are not loaded', () => {
  const bot = makeBot()
  const result = normalizeDamagePacket({
    entityId: 1,
    sourceTypeId: 4,
    sourceCauseId: 501,
    sourceDirectId: 0
  }, bot)

  assert.ok(result)
  assert.equal(result.sourceEntity, null)
  assert.equal(result.sourceEntityId, 500)
  assert.equal(result.sourceResolved, false)
  assert.equal(result.sourceName, 'entity #500')
})

test('source-less damage events still identify damage to the local player', () => {
  const bot = makeBot()
  const result = normalizeDamagePacket({
    entityId: 1,
    sourceTypeId: 2,
    sourceCauseId: 0,
    sourceDirectId: 0
  }, bot)

  assert.ok(result)
  assert.equal(result.sourceEntity, null)
  assert.equal(result.sourceEntityId, null)
  assert.equal(result.sourceName, 'unknown damage source')
})

test('damage packets for other entities are ignored', () => {
  const bot = makeBot()
  assert.equal(normalizeDamagePacket({
    entityId: 7,
    sourceTypeId: 31,
    sourceCauseId: 8,
    sourceDirectId: 8
  }, bot), null)
})

test('entity_velocity is recognized only for the local player and records applied velocity', () => {
  const bot = makeBot()
  const result = normalizeVelocityPacket({
    entityId: 1,
    velocity: { x: 3200, y: 1600, z: -800 }
  }, bot)

  assert.deepEqual(result.rawVelocity, { x: 3200, y: 1600, z: -800 })
  assert.deepEqual(result.appliedVelocity, { x: 0.4, y: 0.2, z: -0.1 })
  assert.equal(normalizeVelocityPacket({
    entityId: 7,
    velocity: { x: 3200, y: 1600, z: -800 }
  }, bot), null)
})

test('packet listeners deliver only local damage and velocity events and can be detached', () => {
  const bot = makeBot()
  const damage = []
  const velocity = []
  const detach = attachCombatPacketListeners(bot, {
    onDamage: value => damage.push(value),
    onVelocity: value => velocity.push(value)
  })

  bot._client.emit('damage_event', { entityId: 1, sourceTypeId: 31, sourceCauseId: 8, sourceDirectId: 8 })
  bot._client.emit('damage_event', { entityId: 7, sourceTypeId: 31, sourceCauseId: 8, sourceDirectId: 8 })
  bot._client.emit('entity_velocity', { entityId: 1, velocity: { x: 3200, y: 1600, z: 0 } })

  assert.equal(damage.length, 1)
  assert.equal(velocity.length, 1)

  detach()
  bot._client.emit('damage_event', { entityId: 1, sourceTypeId: 31, sourceCauseId: 8, sourceDirectId: 8 })
  bot._client.emit('entity_velocity', { entityId: 1, velocity: { x: 0, y: 0, z: 0 } })
  assert.equal(damage.length, 1)
  assert.equal(velocity.length, 1)
})
