'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const {
  attackCooldownTicks,
  canJumpCrit,
  installCombatMovement
} = require('../src/combat-movement')

function vector (x, y, z) {
  return { x, y, z, offset: (dx, dy, dz) => vector(x + dx, y + dy, z + dz) }
}

function fakeBot (targetName = 'zombie') {
  const bot = new EventEmitter()
  bot.controlState = { left: false, right: false, jump: false, sprint: true, sneak: false }
  bot.setControlState = (name, value) => { bot.controlState[name] = Boolean(value) }
  bot.entity = {
    position: vector(0, 64, 0),
    velocity: { x: 0, y: 0, z: 0 },
    onGround: true,
    yaw: 0,
    isInWater: false,
    isInLava: false,
    isInWeb: false,
    isOnLadder: false,
    vehicle: null
  }
  bot.blockAt = position => position.y < 64 ? { boundingBox: 'block' } : { boundingBox: 'empty' }
  bot.heldItem = { name: 'iron_sword' }
  bot.pvp = {
    attackRange: 3,
    target: {
      name: targetName,
      type: 'mob',
      position: vector(2.4, 64, 0)
    },
    meleeAttackRate: { getTicks: () => 12 }
  }
  return bot
}

test('weapon cooldown follows the Mineflayer PVP attack-speed table', () => {
  assert.equal(attackCooldownTicks('iron_sword'), 12)
  assert.equal(attackCooldownTicks('diamond_axe'), 20)
  assert.equal(attackCooldownTicks('minecraft:iron_axe'), 22)
  assert.equal(attackCooldownTicks(''), 5)
})

test('critical jump starts late enough to reach descent at the scheduled full-cooldown hit', () => {
  const bot = fakeBot()
  const events = []
  const controller = installCombatMovement(bot, { onEvent: event => events.push(event) })
  bot.emit('physicsTick') // First tick adopts the target before a cooldown cycle is scheduled.
  const ticks = bot.pvp.meleeAttackRate.getTicks(bot)
  assert.equal(ticks, 12)

  bot.emit('physicsTick')
  bot.emit('physicsTick')
  assert.equal(bot.controlState.jump, false)
  bot.emit('physicsTick')
  assert.equal(bot.controlState.jump, true)
  assert.equal(bot.controlState.sprint, false)

  bot.emit('physicsTick')
  assert.equal(bot.controlState.jump, false)
  for (let i = 0; i < 8; i++) bot.emit('physicsTick')
  bot.entity.onGround = false
  bot.entity.velocity.y = -0.18
  bot.emit('attackedTarget')

  const estimate = events.find(event => event.type === 'combat_crit_window_estimated')
  assert.ok(estimate)
  assert.equal(estimate.likelyCriticalWindow, true)
  controller.stop()
})

test('critical jumps are skipped in water, lava and while airborne', () => {
  for (const patch of [
    { isInWater: true },
    { isInLava: true },
    { onGround: false }
  ]) {
    const bot = fakeBot()
    Object.assign(bot.entity, patch)
    const controller = installCombatMovement(bot)
    bot.pvp.meleeAttackRate.getTicks(bot)
    for (let i = 0; i < 5; i++) bot.emit('physicsTick')
    assert.equal(bot.controlState.jump, false)
    controller.stop()
  }
})

test('fast weapons do not delay ready attacks for an impossible jump-critical window', () => {
  const bot = fakeBot()
  bot.heldItem = { name: 'iron_hoe' }
  const controller = installCombatMovement(bot)
  bot.emit('physicsTick')
  assert.equal(bot.pvp.meleeAttackRate.getTicks(bot), 6)
  for (let i = 0; i < 10; i++) bot.emit('physicsTick')
  assert.equal(bot.controlState.jump, false)
  controller.stop()
})

test('strafe alternates sides around ordinary targets but avoids creepers', () => {
  const bot = fakeBot('zombie')
  const controller = installCombatMovement(bot)
  for (let i = 0; i < 7; i++) bot.emit('physicsTick')
  assert.equal(bot.controlState.right, true)
  assert.equal(bot.controlState.left, false)
  bot.emit('physicsTick')
  assert.equal(bot.controlState.left, true)
  assert.equal(bot.controlState.right, false)
  controller.stop()
  assert.equal(bot.controlState.left, false)
  assert.equal(bot.controlState.right, false)

  const creeperBot = fakeBot('creeper')
  const creeperController = installCombatMovement(creeperBot)
  creeperBot.pvp.meleeAttackRate.getTicks(creeperBot)
  for (let i = 0; i < 12; i++) creeperBot.emit('physicsTick')
  assert.equal(creeperBot.controlState.left, false)
  assert.equal(creeperBot.controlState.right, false)
  assert.equal(creeperBot.controlState.jump, false)
  creeperController.stop()

  const edgeBot = fakeBot('zombie')
  edgeBot.blockAt = () => null
  const edgeController = installCombatMovement(edgeBot)
  for (let i = 0; i < 10; i++) edgeBot.emit('physicsTick')
  assert.equal(edgeBot.controlState.left, false)
  assert.equal(edgeBot.controlState.right, false)
  edgeController.stop()
})

test('controller restores the original attack timing solver on stop', () => {
  const bot = fakeBot()
  const original = bot.pvp.meleeAttackRate
  const controller = installCombatMovement(bot)
  assert.notEqual(bot.pvp.meleeAttackRate, original)
  controller.stop()
  assert.equal(bot.pvp.meleeAttackRate, original)
})

test('critical eligibility rejects water, lava, webs, ladders and vehicles', () => {
  const bot = fakeBot()
  assert.equal(canJumpCrit(bot), true)
  for (const patch of [
    { isInWater: true },
    { isInLava: true },
    { isInWeb: true },
    { isOnLadder: true },
    { vehicle: {} }
  ]) {
    Object.assign(bot.entity, patch)
    assert.equal(canJumpCrit(bot), false)
    Object.assign(bot.entity, {
      isInWater: false, isInLava: false, isInWeb: false, isOnLadder: false, vehicle: null
    })
  }
})
