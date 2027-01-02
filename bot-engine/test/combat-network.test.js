'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const {
  normalizeDamagePacket,
  normalizeVelocityPacket,
  usesLpVec3EntityVelocity,
  attachCombatPacketListeners
} = require('../src/combat-network')

function makeBot () {
  const zombie = { id: 7, name: 'zombie', position: { x: 4, y: 64, z: 2 } }
  const arrow = { id: 9, name: 'arrow', position: { x: 3, y: 65, z: 2 } }
  return {
    entity: { id: 1, velocity: { x: 0.4, y: 0.2, z: -0.1 } },
    entities: { 7: zombie, 9: arrow },
    supportFeature: () => false,
    _client: new EventEmitter()
  }
}

test('damage_event maps protocol entity IDs and retains both responsible and direct entities', () => {
  const bot = makeBot()
  const result = normalizeDamagePacket({
    entityId: 1,
    sourceTypeId: 31,
    sourceCauseId: 7,
    sourceDirectId: 9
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
    sourceDirectId: -1
  }, bot)

  assert.ok(result)
  assert.equal(result.sourceEntity, null)
  assert.equal(result.sourceEntityId, 501)
  assert.equal(result.sourceResolved, false)
  assert.equal(result.sourceName, 'entity #501')
})

test('source-less damage events still identify damage to the local player', () => {
  const bot = makeBot()
  const result = normalizeDamagePacket({
    entityId: 1,
    sourceTypeId: 2,
    sourceCauseId: -1,
    sourceDirectId: -1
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

test('lpVec3 feature detection covers 1.21.9 and calendar-version Java 26.1', () => {
  const bot = makeBot()
  bot.supportFeature = () => false
  bot.version = '1.21.8'
  assert.equal(usesLpVec3EntityVelocity(bot), false)
  bot.version = '1.21.9'
  assert.equal(usesLpVec3EntityVelocity(bot), true)
  bot.version = '1.22'
  assert.equal(usesLpVec3EntityVelocity(bot), true)
  bot.version = '26.1'
  assert.equal(usesLpVec3EntityVelocity(bot), true)
})

test('26.1 lpVec3 velocity is applied directly instead of being divided by 8000', () => {
  const bot = makeBot()
  bot.supportFeature = feature => feature === 'entityVelocityIsLpVec3'
  // Simulate Mineflayer 4.39.1's earlier entity_velocity listener applying
  // the legacy Notch conversion to a decoded lpVec3 packet.
  bot.entity.velocity = {
    x: -0.21839711896478053 / 8000,
    y: 0.2751632790087286 / 8000,
    z: 0,
    update (value) {
      this.x = value.x
      this.y = value.y
      this.z = value.z
    }
  }

  assert.equal(usesLpVec3EntityVelocity(bot), true)
  const result = normalizeVelocityPacket({
    entityId: 1,
    velocity: { x: -0.21839711896478053, y: 0.2751632790087286, z: 0 }
  }, bot)

  assert.equal(result.velocityEncoding, 'lpVec3_blocks_per_tick')
  assert.deepEqual(result.rawVelocity, { x: -0.21839711896478053, y: 0.2751632790087286, z: 0 })
  assert.deepEqual(result.appliedVelocity, { x: -0.21839711896478053, y: 0.2751632790087286, z: 0 })
  assert.ok(result.appliedVelocity.y > 0.2, 'the upward knockback impulse must not be scaled to near zero')
})

test('lpVec3 velocity correction also fixes non-player entities after Mineflayer parsing', () => {
  const bot = makeBot()
  bot.supportFeature = feature => feature === 'entityVelocityIsLpVec3'
  bot.entities[7].velocity = {
    x: 0, y: 0, z: 0,
    update (value) {
      this.x = value.x
      this.y = value.y
      this.z = value.z
    }
  }

  const result = normalizeVelocityPacket({
    entityId: 7,
    velocity: { x: 0.3, y: 0.1, z: -0.2 }
  }, bot)

  assert.equal(result, null, 'non-player packets are not reported as local-player knockback')
  assert.deepEqual(bot.entities[7].velocity, { x: 0.3, y: 0.1, z: -0.2, update: bot.entities[7].velocity.update })
})

test('legacy Notch velocity remains unchanged when the lpVec3 feature is absent', () => {
  const bot = makeBot()
  bot.supportFeature = () => false
  const result = normalizeVelocityPacket({
    entityId: 1,
    velocity: { x: 3200, y: 1600, z: -800 }
  }, bot)

  assert.equal(usesLpVec3EntityVelocity(bot), false)
  assert.equal(result.velocityEncoding, 'legacy_notch')
  assert.deepEqual(result.rawVelocity, { x: 3200, y: 1600, z: -800 })
  assert.deepEqual(result.appliedVelocity, { x: 0.4, y: 0.2, z: -0.1 })
})

test('raw packet listener restores lpVec3 after Mineflayer legacy scaling runs first', () => {
  const bot = makeBot()
  bot.supportFeature = feature => feature === 'entityVelocityIsLpVec3'
  bot.entity.velocity = {
    x: 0, y: 0, z: 0,
    update (value) {
      this.x = value.x
      this.y = value.y
      this.z = value.z
    }
  }

  // Simulate the Mineflayer 4.39.1 entity_velocity handler registered before
  // SYN's spawn-time listener.
  bot._client.on('entity_velocity', packet => {
    bot.entity.velocity.update({
      x: packet.velocity.x / 8000,
      y: packet.velocity.y / 8000,
      z: packet.velocity.z / 8000
    })
  })

  const seen = []
  attachCombatPacketListeners(bot, { onVelocity: value => seen.push(value) })
  const vector = { x: 0.25, y: 0.3, z: -0.1 }
  bot._client.emit('entity_velocity', { entityId: 1, velocity: vector })

  assert.deepEqual(
    { x: bot.entity.velocity.x, y: bot.entity.velocity.y, z: bot.entity.velocity.z },
    vector
  )
  assert.deepEqual(seen[0].appliedVelocity, vector)
})

test('lpVec3 velocity for non-player entities can be corrected before local player spawn', () => {
  const bot = makeBot()
  bot.entity = null
  bot.supportFeature = feature => feature === 'entityVelocityIsLpVec3'
  bot.entities[7].velocity = {
    x: 0.00004, y: 0.00002, z: -0.00001,
    update (value) {
      this.x = value.x
      this.y = value.y
      this.z = value.z
    }
  }

  const result = normalizeVelocityPacket({
    entityId: 7,
    velocity: { x: 0.32, y: 0.16, z: -0.08 }
  }, bot)

  assert.equal(result, null, 'pre-spawn non-player velocity is not local-player combat telemetry')
  assert.deepEqual(
    { x: bot.entities[7].velocity.x, y: bot.entities[7].velocity.y, z: bot.entities[7].velocity.z },
    { x: 0.32, y: 0.16, z: -0.08 }
  )
})

test('spawn_entity lpVec3 initial velocity is corrected after Mineflayer creates the entity', () => {
  const bot = makeBot()
  bot.supportFeature = feature => feature === 'entityVelocityIsLpVec3'

  // Simulate the Mineflayer spawn_entity handler, which creates the entity and
  // applies the legacy /8000 conversion before later listeners run.
  bot._client.on('spawn_entity', packet => {
    const velocity = {
      x: packet.velocity.x / 8000,
      y: packet.velocity.y / 8000,
      z: packet.velocity.z / 8000,
      update (value) {
        this.x = value.x
        this.y = value.y
        this.z = value.z
      }
    }
    bot.entities[packet.entityId] = { id: packet.entityId, velocity }
  })

  attachCombatPacketListeners(bot)
  const vector = { x: 0.42, y: 0.15, z: -0.31 }
  bot._client.emit('spawn_entity', { entityId: 12, velocity: vector })

  assert.deepEqual(
    {
      x: bot.entities[12].velocity.x,
      y: bot.entities[12].velocity.y,
      z: bot.entities[12].velocity.z
    },
    vector
  )
})

test('packet listeners deliver only local damage and velocity events and can be detached', () => {
  const bot = makeBot()
  const damage = []
  const velocity = []
  const detach = attachCombatPacketListeners(bot, {
    onDamage: value => damage.push(value),
    onVelocity: value => velocity.push(value)
  })

  bot._client.emit('damage_event', { entityId: 1, sourceTypeId: 31, sourceCauseId: 7, sourceDirectId: 7 })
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

test('Java 26.1 damage sources use raw IDs and reserve -1 as the missing-source sentinel', () => {
  const bot = makeBot()
  const result = normalizeDamagePacket({
    entityId: 1,
    sourceTypeId: 31,
    sourceCauseId: 7,
    sourceDirectId: 9
  }, bot)
  assert.equal(result.sourceCauseEntityId, 7)
  assert.equal(result.sourceDirectEntityId, 9)
  assert.equal(result.sourceEntity, bot.entities[7])
  assert.equal(normalizeDamagePacket({
    entityId: 1, sourceTypeId: 2, sourceCauseId: -1, sourceDirectId: -1
  }, bot).sourceEntityId, null)
})
