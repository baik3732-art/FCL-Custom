'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { attackMob, equipBestMeleeWeapon, runTerrainTactics, selectRangedWeapon } = require('../src/agent-tools')

class Position {
  constructor (x, y, z) { this.x = x; this.y = y; this.z = z }
  offset (x, y, z) { return new Position(this.x + x, this.y + y, this.z + z) }
  clone () { return new Position(this.x, this.y, this.z) }
  distanceTo (other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
}

function createCombatBot (damageSourceId) {
  const bot = new EventEmitter()
  const protocol = new EventEmitter()
  const target = {
    id: 7,
    name: 'zombie',
    type: 'hostile',
    kind: 'Hostile mobs',
    height: 1.9,
    isValid: true,
    position: new Position(0.5, 64, -2.7)
  }

  bot._client = protocol
  bot.entity = { id: 1, position: new Position(0.5, 64, 0.5), yaw: 0, onGround: true }
  bot.entities = { [target.id]: target }
  bot.health = 20
  bot.food = 20
  bot.inventory = { items: () => [{ name: 'iron_sword' }] }
  bot.heldItem = { name: 'iron_sword' }
  bot.controls = {}
  bot.controlHistory = []
  bot.setControlState = (key, value) => {
    bot.controls[key] = value
    bot.controlHistory.push({ key, value, at: Date.now() })
  }
  bot.lookAt = async () => { bot.entity.yaw = 0 }
  bot.blockAt = position => position.y < 64
    ? { name: 'stone', boundingBox: 'block' }
    : { name: 'air', boundingBox: 'empty' }
  bot.pathfinder = { setGoal: goal => { bot.lastGoal = goal } }
  bot.pvp = {
    target: null,
    async attack (entity) {
      this.target = entity
      setTimeout(() => {
        protocol.emit('damage_event', {
          entityId: entity.id,
          sourceCauseId: damageSourceId,
          sourceDirectId: damageSourceId
        })
      }, 120)
      setTimeout(() => {
        delete bot.entities[entity.id]
        this.target = null
        bot.emit('entityDead', entity)
        bot.emit('entityGone', entity)
        bot.emit('stoppedAttacking')
      }, 620)
    },
    forceStop () { this.target = null }
  }
  return { bot, target, protocol }
}

test('W-Tap runs only after a server-confirmed hit caused by the bot while sprinting', async () => {
  const { bot, target } = createCombatBot(1) // raw protocol entity id equals bot.entity.id
  const tactics = []
  bot.on('synCombatTactic', event => tactics.push(event))
  const result = await attackMob(bot, { target: 'zombie' }, new AbortController().signal,
    () => ({ mode: 'auto', range: 2.8 }))

  assert.equal(result.outcome, 'target_killed')
  assert.ok(tactics.some(event => event.tactic === 'confirmed_hit' && event.source === 'server_damage_event'))
  assert.ok(tactics.some(event => event.tactic === 'w_tap'))
  const sprint = bot.controlHistory.filter(entry => entry.key === 'sprint').map(entry => entry.value)
  const release = sprint.findIndex((value, index) => value === false && sprint.slice(0, index).includes(true))
  assert.ok(release >= 0, 'confirmed hit should briefly release sprint')
  assert.ok(sprint.slice(release + 1).includes(true), 'W-Tap should re-accelerate after release')
  assert.equal(bot._client.listenerCount('damage_event'), 0, 'target packet listener must be detached')
})

test('damage from another entity cannot trigger the bot W-Tap sequence', async () => {
  const { bot } = createCombatBot(2) // raw attacker id 2 is not local entity id 1
  const tactics = []
  bot.on('synCombatTactic', event => tactics.push(event))
  const result = await attackMob(bot, { target: 'zombie' }, new AbortController().signal,
    () => ({ mode: 'auto', range: 2.8 }))

  assert.equal(result.outcome, 'target_killed')
  assert.ok(!tactics.some(event => event.tactic === 'w_tap'))
  assert.ok(!tactics.some(event => event.tactic === 'confirmed_hit'))
  assert.equal(bot._client.listenerCount('damage_event'), 0, 'target packet listener must be detached')
})

test('explicitly selected player targets use the same verified-hit and spacing executor', async () => {
  const { bot, target } = createCombatBot(1)
  const player = {
    ...target,
    type: 'player',
    kind: 'Players',
    name: undefined,
    username: 'Alex',
    equipment: []
  }
  bot.entities[player.id] = player
  const tactics = []
  bot.on('synCombatTactic', event => tactics.push(event))

  const result = await attackMob(bot, {
    target: 'Alex',
    targetEntity: player
  }, new AbortController().signal, () => ({ mode: 'auto', range: 2.8 }))

  assert.equal(result.outcome, 'target_killed')
  assert.equal(result.target, 'alex')
  assert.ok(tactics.some(event => event.tactic === 'confirmed_hit'))
  assert.equal(bot._client.listenerCount('damage_event'), 0)
})

test('axe is equipped when a directly targeted player visibly carries a shield', async () => {
  const { bot, target } = createCombatBot(2)
  const ironSword = { name: 'iron_sword', type: 1, count: 1 }
  const ironAxe = { name: 'iron_axe', type: 2, count: 1 }
  bot.inventory.items = () => [ironSword, ironAxe]
  bot.heldItem = ironSword
  const equipped = []
  bot.equip = async item => {
    equipped.push(item.name)
    bot.heldItem = item
  }
  const shieldedPlayer = {
    ...target,
    type: 'player',
    username: 'Alex',
    equipment: [{ name: 'shield' }]
  }

  const selected = await equipBestMeleeWeapon(bot, shieldedPlayer)
  assert.equal(selected, 'iron_axe')
  assert.deepEqual(equipped, ['iron_axe'])
})

test('ranged loadout selection requires real ammunition and prefers loaded weapon classes', () => {
  const createInventoryBot = items => ({ inventory: { items: () => items } })
  assert.equal(selectRangedWeapon(createInventoryBot([{ name: 'bow' } ])), null)
  assert.equal(selectRangedWeapon(createInventoryBot([
    { name: 'bow' }, { name: 'arrow', count: 8 }
  ])).kind, 'bow')
  assert.equal(selectRangedWeapon(createInventoryBot([
    { name: 'bow' }, { name: 'arrow', count: 8 },
    { name: 'crossbow' }, { name: 'firework_rocket', count: 4 }
  ])).kind, 'crossbow')
  assert.equal(selectRangedWeapon(createInventoryBot([{ name: 'trident' }])).kind, 'trident')
})

test('melee spacing reports and evades an incoming arrow instead of blindly circling', async () => {
  const { bot } = createCombatBot(2)
  const arrow = {
    id: 99,
    name: 'arrow',
    type: 'projectile',
    position: new Position(-3.5, 64, 0.5),
    velocity: { x: 0.8, y: 0, z: 0 }
  }
  bot.entities[99] = arrow
  const events = []
  bot.on('synCombatTactic', event => events.push(event))
  bot.pvp.attack = async entity => {
    bot.pvp.target = entity
    setTimeout(() => {
      delete bot.entities[entity.id]
      bot.pvp.target = null
      bot.emit('entityDead', entity)
      bot.emit('entityGone', entity)
      bot.emit('stoppedAttacking')
    }, 600)
  }
  const result = await attackMob(bot, { target: 'zombie' }, new AbortController().signal,
    () => ({ mode: 'auto', range: 2.8 }))
  assert.equal(result.outcome, 'target_killed')
  assert.ok(events.some(event => event.tactic === 'projectile_dodge'))
})

test('TUEFTLER places a cobweb near an opponent under a serialized tactical action', async () => {
  const { bot, target } = createCombatBot(2)
  let placed = false
  let tacticalLock = false
  bot.equip = async item => { bot.heldItem = item }
  bot.placeBlock = async () => { placed = true }
  bot.inventory.items = () => [
    { name: 'cobweb', type: 30, count: 2 },
    { name: 'iron_sword', type: 1, count: 1 }
  ]
  const events = []
  bot.on('synCombatTactic', event => events.push(event))
  const controller = async (name, operation) => {
    assert.equal(name, 'place_block')
    assert.equal(tacticalLock, false)
    tacticalLock = true
    try { return await operation() } finally { tacticalLock = false }
  }
  target.type = 'player'
  target.username = 'Alex'
  await runTerrainTactics(
    bot,
    target,
    () => placed,
    new AbortController().signal,
    () => ({ style: 'TUEFTLER' }),
    controller
  )
  assert.equal(placed, true)
  assert.equal(bot.heldItem.name, 'iron_sword', 'the bot must restore a melee weapon before releasing combat control')
  assert.equal(tacticalLock, false)
  assert.ok(events.some(event => event.tactic === 'cobweb_trap_placed'))
})

test('three hostile targets trigger a measured multi-threat orbit instead of straight backstep only', async () => {
  const { bot, target } = createCombatBot(2)
  target.position = new Position(0.5, 64, -1.2)
  const flankA = {
    id: 8, name: 'zombie', type: 'mob', kind: 'Hostile mobs', isValid: true,
    position: new Position(2.5, 64, 0.5)
  }
  const flankB = {
    id: 9, name: 'zombie', type: 'mob', kind: 'Hostile mobs', isValid: true,
    position: new Position(-1.5, 64, 0.5)
  }
  bot.entities[8] = flankA
  bot.entities[9] = flankB
  const events = []
  bot.on('synCombatTactic', event => events.push(event))
  bot.pvp.attack = async entity => {
    this.target = entity
    bot.pvp.target = entity
    setTimeout(() => {
      delete bot.entities[entity.id]
      bot.pvp.target = null
      bot.emit('entityDead', entity)
      bot.emit('entityGone', entity)
      bot.emit('stoppedAttacking')
    }, 720)
  }

  const result = await attackMob(bot, { target: 'zombie' }, new AbortController().signal,
    () => ({ mode: 'auto', range: 2.8 }))
  assert.equal(result.outcome, 'target_killed')
  assert.ok(events.some(event => event.tactic === 'multi_threat_orbit'))
  assert.ok(bot.controlHistory.some(entry =>
    (entry.key === 'left' || entry.key === 'right') && entry.value === true
  ), 'the multi-threat controller should produce lateral movement')
})
