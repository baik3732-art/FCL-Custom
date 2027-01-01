'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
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
  bot.username = 'SynVelocityOrderTest'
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
