'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { installMindcraftReflexes } = require('../src/mindcraft-reflexes')

class TestVec3 {
  constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
  offset (dx, dy, dz) { return new TestVec3(this.x + dx, this.y + dy, this.z + dz) }
  distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
}
function makeBot () {
  const bot = new EventEmitter()
  bot.entity = { position: new TestVec3(0.5, 64, 0.5), isInLava: false, isOnFire: false }
  bot.health = 20
  bot.entities = {}
  bot.registry = {}
  bot.world = {}
  bot.controls = {}
  bot.setControlState = (name, value) => { bot.controls[name] = value }
  bot.look = () => {}
  bot.attack = entity => { bot.attacked = entity }
  bot.blockAt = () => ({ name: 'air', boundingBox: 'empty' })
  return bot
}

test('reflex layer attacks a nearby swooping phantom without an AI request', () => {
  const bot = makeBot()
  const phantom = { name: 'phantom', id: 7, position: new TestVec3(0.5, 65, 1), isValid: true }
  bot.entities[7] = phantom
  installMindcraftReflexes(bot)
  for (let i = 0; i < 5; i++) bot.emit('physicsTick')
  assert.equal(bot.attacked, phantom)
})

test('reflex layer jumps and walks out of a hollow block', () => {
  const bot = makeBot()
  bot.blockAt = pos => ({
    name: pos.x === 0 && pos.y === 64 && pos.z === 0 ? 'composter' : 'air',
    boundingBox: pos.x === 0 && pos.y === 64 && pos.z === 0 ? 'block' : 'empty'
  })
  installMindcraftReflexes(bot)
  bot.emit('physicsTick')
  assert.equal(bot.controls.jump, true)
  assert.equal(bot.controls.forward, true)
})

test('reflex layer releases its controls after leaving a hollow block', () => {
  const bot = makeBot()
  let inside = true
  bot.blockAt = pos => ({
    name: inside && pos.x === 0 && pos.y === 64 && pos.z === 0 ? 'composter' : 'air',
    boundingBox: inside && pos.x === 0 && pos.y === 64 && pos.z === 0 ? 'block' : 'empty'
  })
  installMindcraftReflexes(bot)
  bot.emit('physicsTick')
  inside = false
  bot.emit('physicsTick')
  assert.equal(bot.controls.jump, false)
  assert.equal(bot.controls.forward, false)
})
