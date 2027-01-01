'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const path = require('node:path')
const os = require('node:os')
const test = require('node:test')
const { createMinecraftBotEngine } = require('../src/engine')

test('status is safe while the Mineflayer connection is still waiting for spawn', async t => {
  const bot = new EventEmitter()
  bot.username = 'SynStatusTest'
  bot.loadPlugin = () => {}
  bot.quit = () => {}

  const originalLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'mineflayer') return { createBot: () => bot }
    if (request === 'mineflayer-pathfinder') return {
      pathfinder: () => {},
      Movements: class Movements {}
    }
    if (request === 'mineflayer-pvp') return { plugin: () => {} }
    if (request === 'mineflayer-collectblock') return { plugin: () => {} }
    if (request === 'mineflayer-tool') return { plugin: () => {} }
    return originalLoad.call(this, request, parent, isMain)
  }
  t.after(() => { Module._load = originalLoad })

  const engine = createMinecraftBotEngine()
  t.after(async () => { await engine.disconnect('status test complete') })

  engine.connect({
    host: '127.0.0.1',
    port: 25565,
    username: 'SynStatusTest',
    version: '26.1',
    serverOfflineModeConfirmed: true,
    experienceFile: path.join(os.tmpdir(), 'syn-status-before-spawn-' + process.pid + '.json')
  })

  assert.equal(engine.status().state, 'connecting')
  assert.equal(engine.status().inventory, null)
  assert.deepEqual(engine.status().nearbyEntities, [])
  assert.deepEqual(engine.status().visibleOres, [])
  assert.deepEqual(engine.status().nearbyBlocks, [])
  assert.equal(engine.status().scaffolding, null)
})
