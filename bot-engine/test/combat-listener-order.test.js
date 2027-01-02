'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const Vec3 = require('vec3')
const test = require('node:test')
const { createMinecraftBotEngine } = require('../src/engine')

test('SYN restores lpVec3 knockback after Mineflayer internal velocity parsing', t => {
  const client = new EventEmitter()
  const bot = new EventEmitter()
  const entity = {
    id: 1,
    velocity: {
      x: 0,
      y: 0,
      z: 0,
      update (value) {
        this.x = value.x
        this.y = value.y
        this.z = value.z
      }
    }
  }

  bot._client = client
  bot.entity = entity
  bot.entities = { 1: entity }
  bot.username = 'SynVelTest'
  bot.version = '26.1'
  bot.supportFeature = feature => feature === 'entityVelocityIsLpVec3'
  bot.loadPlugin = () => {}
  bot.quit = () => {}

  const originalLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'mineflayer') {
      return {
        createBot: () => {
          // Mineflayer's plugin loader registers its inject_allowed callback
          // inside createBot, before SYN can register its own callback.
          bot.once('inject_allowed', () => {
            client.on('entity_velocity', packet => {
              if (packet.entityId !== entity.id) return
              // Mineflayer 4.39.1's pre-1.21.9 conversion, reproduced here.
              entity.velocity.update({
                x: packet.velocity.x / 8000,
                y: packet.velocity.y / 8000,
                z: packet.velocity.z / 8000
              })
            })
          })
          return bot
        }
      }
    }
    if (request === 'mineflayer-pathfinder') {
      return { pathfinder: () => {}, Movements: class Movements {} }
    }
    if (request === 'mineflayer-pvp') return { plugin: () => {} }
    if (request === 'mineflayer-collectblock') return { plugin: () => {} }
    if (request === 'mineflayer-tool') return { plugin: () => {} }
    return originalLoad.call(this, request, parent, isMain)
  }
  t.after(() => { Module._load = originalLoad })

  const engine = createMinecraftBotEngine()
  engine.connect({
    host: '127.0.0.1',
    port: 25565,
    username: bot.username,
    version: '26.1',
    serverOfflineModeConfirmed: true
  })

  assert.equal(client.listenerCount('entity_velocity'), 0,
    'SYN must not attach before Mineflayer has injected its internal plugins')

  bot.emit('inject_allowed')

  assert.equal(client.listenerCount('entity_velocity'), 2,
    'Mineflayer must register its parser before SYN installs its correction listener')

  const knockback = { x: -0.218, y: 0.275, z: -0.000061 }
  client.emit('entity_velocity', { entityId: entity.id, velocity: knockback })

  assert.deepEqual(
    { x: entity.velocity.x, y: entity.velocity.y, z: entity.velocity.z },
    knockback,
    'the late Mineflayer conversion must not shrink the server knockback impulse'
  )
  assert.deepEqual(engine.status().combatNetwork.lastVelocityPacket.appliedVelocity, knockback)
})


test('rapid hits are aggregated instead of being dropped during the knockback sample', async t => {
  const client = new EventEmitter()
  const bot = new EventEmitter()
  const entity = {
    id: 1,
    position: new Vec3(0, 0, 0),
    velocity: {
      x: 0,
      y: 0,
      z: 0,
      update (value) {
        this.x = value.x
        this.y = value.y
        this.z = value.z
      }
    },
    onGround: true,
    equipment: []
  }
  const zombie = { id: 2, name: 'zombie', type: 'hostile', position: new Vec3(1, 0, 0) }
  const skeleton = { id: 3, name: 'skeleton', type: 'hostile', position: new Vec3(0, 0, 1) }

  bot._client = client
  bot.entity = entity
  bot.entities = { 1: entity, 2: zombie, 3: skeleton }
  bot.username = 'SynVelTest'
  bot.version = '26.1'
  bot.health = 20
  bot.food = 20
  bot.physicsEnabled = true
  bot.time = { timeOfDay: 6000, day: 1, isDay: true }
  bot.supportFeature = feature => feature === 'entityVelocityIsLpVec3'
  bot.blockAt = () => ({ name: 'stone' })
  bot.loadPlugin = () => {}
  bot.quit = () => {}

  const originalLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'mineflayer') {
      return {
        createBot: () => {
          bot.once('inject_allowed', () => {
            client.on('entity_velocity', packet => {
              if (packet.entityId !== entity.id) return
              entity.velocity.update({
                x: packet.velocity.x / 8000,
                y: packet.velocity.y / 8000,
                z: packet.velocity.z / 8000
              })
            })
          })
          return bot
        }
      }
    }
    if (request === 'mineflayer-pathfinder') {
      return { pathfinder: () => {}, Movements: class Movements {} }
    }
    if (request === 'mineflayer-pvp') return { plugin: () => {} }
    if (request === 'mineflayer-collectblock') return { plugin: () => {} }
    if (request === 'mineflayer-tool') return { plugin: () => {} }
    return originalLoad.call(this, request, parent, isMain)
  }
  t.after(() => { Module._load = originalLoad })

  const engine = createMinecraftBotEngine()
  engine.connect({
    host: '127.0.0.1',
    port: 25565,
    username: bot.username,
    version: '26.1',
    serverOfflineModeConfirmed: true
  })
  bot.emit('inject_allowed')

  client.emit('damage_event', {
    entityId: 1,
    sourceTypeId: 28,
    sourceCauseId: 2,
    sourceDirectId: 2
  })
  for (let i = 0; i < 7; i++) bot.emit('physicsTick')

  client.emit('damage_event', {
    entityId: 1,
    sourceTypeId: 34,
    sourceCauseId: 3,
    sourceDirectId: 3
  })
  for (let i = 0; i < 8; i++) bot.emit('physicsTick')
  await new Promise(resolve => setImmediate(resolve))

  const knockback = engine.status().lastKnockback
  assert.equal(knockback.hitCount, 2)
  assert.deepEqual(knockback.attackers, ['zombie', 'skeleton'])
  assert.equal(knockback.physicsTicks, 8,
    'the sampling window must restart after the second hit')
})
