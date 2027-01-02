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


test('damage reflex equips an available shield and briefly blocks a hostile hit', async () => {
  const bot = makeBot()
  const shield = { name: 'shield', type: 442, count: 1 }
  bot.inventory = { items: () => [shield], slots: Array(46).fill(null) }
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.equip = async (item, slot) => { bot.inventory.slots[45] = item; bot.equipped = { item, slot } }
  bot.lookAt = async target => { bot.lookedAt = target }
  bot.activateItem = offHand => { bot.activatedOffhand = offHand }
  bot.deactivateItem = () => { bot.deactivated = true }
  const events = []
  const reflex = installMindcraftReflexes(bot, { onEvent: event => events.push(event) })
  const zombie = {
    id: 19,
    name: 'zombie',
    type: 'hostile',
    kind: 'Hostile mobs',
    height: 1.95,
    position: new TestVec3(2.5, 64, 0.5)
  }

  const blocked = await reflex.onDamage({ sourceEntity: zombie })
  assert.equal(blocked, true)
  assert.deepEqual(bot.equipped, { item: shield, slot: 'off-hand' })
  assert.equal(bot.activatedOffhand, true)
  assert.equal(bot.deactivated, true)
  assert.equal(events.some(event => event.type === 'reflex_shield_block_started'), true)
  assert.equal(events.some(event => event.type === 'reflex_shield_block_released'), true)
  reflex.stop()
})


test('damage reflex defers shield input while the local PVP executor owns combat', async () => {
  const bot = makeBot()
  const shield = { name: 'shield', type: 442, count: 1 }
  const zombie = { id: 61, name: 'zombie', type: 'hostile', kind: 'Hostile mobs', position: new TestVec3(2, 64, 0.5) }
  bot.entities[61] = zombie
  bot.pvp = { target: zombie }
  bot.inventory = { items: () => [shield], slots: Array(46).fill(null) }
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.equip = async () => { throw new Error('shield must not be swapped during PVP ownership') }
  bot.activateItem = () => { bot.activated = true }
  bot.deactivateItem = () => {}
  const events = []
  const reflex = installMindcraftReflexes(bot, { onEvent: event => events.push(event) })

  const result = await reflex.onDamage({ sourceEntity: zombie, sourceName: 'zombie', sourceResolved: true })
  assert.equal(result, false)
  assert.equal(bot.activated, undefined)
  assert.equal(events.some(event => event.type === 'reflex_shield_deferred_to_combat_owner'), true)
  reflex.stop()
})


test('damage reflex pauses a different PVP target and shields a flank attacker without a competing retaliation', async () => {
  const bot = makeBot()
  const shield = { name: 'shield', type: 442, count: 1 }
  const primary = { id: 64, name: 'zombie', type: 'hostile', position: new TestVec3(3, 64, 0.5) }
  const flank = { id: 65, name: 'zombie', type: 'hostile', position: new TestVec3(-2, 64, 0.5) }
  bot.pvp = {
    target: primary,
    forceStop () { this.target = null; bot.pvpPaused = true }
  }
  bot.inventory = { items: () => [shield], slots: Array(46).fill(null) }
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.equip = async (item, slot) => { bot.inventory.slots[45] = item; bot.equipped = { item, slot } }
  bot.lookAt = async target => { bot.lookedAt = target }
  bot.activateItem = offHand => { bot.activatedOffhand = offHand }
  bot.deactivateItem = () => { bot.deactivated = true }
  const events = []
  const reflex = installMindcraftReflexes(bot, {
    onEvent: event => events.push(event),
    shouldDeferShield: attacker => {
      if (bot.pvp.target === attacker) return true
      if (bot.pvp.target) {
        bot.pvp.forceStop()
        return 'pause'
      }
      return false
    }
  })

  const blocked = await reflex.onDamage({ sourceEntity: flank, sourceName: 'zombie', sourceResolved: true })
  assert.equal(blocked, true)
  assert.equal(bot.pvpPaused, true)
  assert.equal(bot.activatedOffhand, true)
  assert.equal(bot.attacked, undefined, 'do not start a second attack while the PVP executor is paused for shield defence')
  assert.equal(events.some(event => event.type === 'reflex_retaliation_deferred_to_combat_resume'), true)
  reflex.stop()
})

test('damage reflex defers shield movement while the combat controller owns retreat', async () => {
  const bot = makeBot()
  const shield = { name: 'shield', type: 442, count: 1 }
  const zombie = { id: 62, name: 'zombie', type: 'hostile', kind: 'Hostile mobs', position: new TestVec3(2, 64, 0.5) }
  bot.entities[62] = zombie
  bot.inventory = { items: () => [shield], slots: Array(46).fill(null) }
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.equip = async () => { throw new Error('shield must not be swapped during retreat ownership') }
  bot.activateItem = () => { bot.activated = true }
  bot.deactivateItem = () => {}
  const events = []
  const reflex = installMindcraftReflexes(bot, {
    onEvent: event => events.push(event),
    shouldDeferShield: () => true
  })

  const result = await reflex.onDamage({ sourceEntity: zombie, sourceName: 'zombie', sourceResolved: true })
  assert.equal(result, false)
  assert.equal(bot.activated, undefined)
  assert.equal(events.some(event => event.type === 'reflex_shield_deferred_to_combat_owner'), true)
  assert.equal(reflex.isMovementLocked(), false)
  reflex.stop()
})


test('damage reflex resolves an unlinked hostile packet to the nearest zombie', async () => {
  const bot = makeBot()
  const shield = { name: 'shield', type: 442, count: 1 }
  const zombie = {
    id: 24, name: 'zombie', type: 'hostile', kind: 'Hostile mobs',
    position: new TestVec3(2.5, 64, 0.5), height: 1.95
  }
  bot.entities[24] = zombie
  bot.inventory = { items: () => [shield], slots: Array(46).fill(null) }
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.equip = async (item, slot) => { bot.inventory.slots[45] = item; bot.equipped = { item, slot } }
  bot.lookAt = async target => { bot.lookedAt = target }
  bot.activateItem = offHand => { bot.activatedOffhand = offHand }
  bot.deactivateItem = () => { bot.deactivated = true }
  const events = []
  const reflex = installMindcraftReflexes(bot, { onEvent: event => events.push(event) })

  const blocked = await reflex.onDamage({
    sourceEntity: null,
    sourceEntityId: 24,
    sourceName: 'zombie',
    sourcePosition: { x: 2.5, y: 64, z: 0.5 }
  })
  assert.equal(blocked, true)
  assert.deepEqual(bot.equipped, { item: shield, slot: 'off-hand' })
  assert.equal(bot.activatedOffhand, true)
  assert.equal(events.some(event => event.type === 'reflex_damage_source_fallback'), true)
  reflex.stop()
})


test('damage reflex performs one close-range retaliation when no PVP action is active', async () => {
  const bot = makeBot()
  const zombie = {
    id: 25, name: 'zombie', type: 'hostile', kind: 'Hostile mobs',
    position: new TestVec3(2.4, 64, 0.5), height: 1.95
  }
  bot.entities[25] = zombie
  bot.heldItem = { name: 'iron_sword' }
  bot.attack = target => { bot.attacked = target }
  bot.pvp = { target: null }
  const events = []
  const reflex = installMindcraftReflexes(bot, { onEvent: event => events.push(event) })
  await reflex.onDamage({ sourceEntity: zombie, sourceName: 'zombie', sourceResolved: true })
  assert.equal(bot.attacked, zombie)
  assert.equal(events.some(event => event.type === 'reflex_retaliation'), true)
  reflex.stop()
})




test('damage reflex retargets an active shield and refreshes its hold for a second attacker', async () => {
  const bot = makeBot()
  const firstZombie = {
    id: 41, name: 'zombie', type: 'hostile', kind: 'Hostile mobs',
    position: new TestVec3(2.4, 64, 0.5), height: 1.95
  }
  const secondZombie = {
    id: 42, name: 'zombie', type: 'hostile', kind: 'Hostile mobs',
    position: new TestVec3(0.5, 64, 2.4), height: 1.95
  }
  bot.entities[41] = firstZombie
  bot.entities[42] = secondZombie
  bot.heldItem = { name: 'iron_sword' }
  bot.entity.equipment = [{ name: 'iron_sword' }, { name: 'shield' }]
  bot.inventory = { slots: Array(46).fill(null), items: () => [] }
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.equip = async () => { throw new Error('shield is already equipped') }
  bot.blockAt = position => Math.floor(position.y) === 63
    ? { name: 'stone', boundingBox: 'block' }
    : { name: 'air', boundingBox: 'empty' }
  const lookedAt = []
  bot.lookAt = async position => { lookedAt.push(position) }
  let activations = 0
  bot.activateItem = offhand => { if (offhand) activations++ }
  bot.deactivateItem = () => { bot.deactivated = true }
  bot.pvp = { target: null }
  const events = []
  const reflex = installMindcraftReflexes(bot, { onEvent: event => events.push(event) })
  const firstBlock = reflex.onDamage({ sourceEntity: firstZombie, sourceName: 'zombie', sourceResolved: true })
  await new Promise(resolve => setTimeout(resolve, 40))
  const secondResult = await reflex.onDamage({ sourceEntity: secondZombie, sourceName: 'zombie', sourceResolved: true })
  assert.equal(secondResult, false)
  assert.equal(activations, 1)
  assert.ok(lookedAt.length >= 2)
  assert.ok(events.some(event => event.type === 'reflex_shield_retargeted' && event.attackerId === 42))
  await firstBlock
  assert.equal(bot.deactivated, true)
  reflex.stop()
})

test('damage reflex finds an off-hand shield from entity equipment when inventory slot is empty', async () => {
  const bot = makeBot()
  const zombie = {
    id: 29, name: 'zombie', type: 'hostile', kind: 'Hostile mobs',
    position: new TestVec3(2.4, 64, 0.5), height: 1.95
  }
  bot.entities[29] = zombie
  bot.heldItem = { name: 'iron_sword' }
  bot.entity.equipment = [{ name: 'iron_sword' }, { name: 'shield' }]
  bot.inventory = { slots: Array(46).fill(null), items: () => [] }
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.equip = async () => { throw new Error('entity equipment already confirms the shield is equipped') }
  const actionOrder = []
  const sprintChanges = []
  bot.getControlState = control => control === 'sprint'
  bot.setControlState = (control, value) => { if (control === 'sprint') sprintChanges.push(value) }
  bot.lookAt = async () => { actionOrder.push('look') }
  bot.activateItem = offhand => { bot.activatedOffhand = offhand; actionOrder.push('activate') }
  bot.deactivateItem = () => { bot.deactivated = true }
  bot.pvp = { target: null }
  const reflex = installMindcraftReflexes(bot)
  const blocked = await reflex.onDamage({ sourceEntity: zombie, sourceName: 'zombie', sourceResolved: true })
  assert.equal(blocked, true)
  assert.equal(bot.activatedOffhand, true)
  assert.equal(bot.deactivated, true)
  reflex.stop()
})

test('damage reflex raises the off-hand shield before its close-range counterstrike', async () => {
  const bot = makeBot()
  const zombie = {
    id: 26, name: 'zombie', type: 'hostile', kind: 'Hostile mobs',
    position: new TestVec3(2.4, 64, 0.5), height: 1.95
  }
  bot.entities[26] = zombie
  bot.heldItem = { name: 'iron_sword' }
  bot.inventory = { slots: Array(46).fill(null), items: () => [] }
  bot.inventory.slots[45] = { name: 'shield', count: 1 }
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.equip = async () => { throw new Error('equipped shield should not be swapped') }
  const actionOrder = []
  const sprintChanges = []
  const evasiveChanges = []
  bot.getControlState = control => control === 'sprint' ? true : false
  bot.setControlState = (control, value) => {
    if (control === 'sprint') sprintChanges.push(value)
    if (['back', 'left', 'right'].includes(control)) evasiveChanges.push([control, value])
  }
  bot.blockAt = position => Math.floor(position.y) === 63
    ? { name: 'stone', boundingBox: 'block' }
    : { name: 'air', boundingBox: 'empty' }
  bot.lookAt = async () => { actionOrder.push('look') }
  bot.activateItem = offhand => { bot.activatedOffhand = offhand; actionOrder.push('activate') }
  bot.deactivateItem = () => { bot.deactivated = true }
  bot.pvp = { target: null }
  bot.attack = target => { bot.attacked = target }
  const events = []
  const reflex = installMindcraftReflexes(bot, { onEvent: event => events.push(event) })

  const blocked = await reflex.onDamage({ sourceEntity: zombie, sourceName: 'zombie', sourceResolved: true })
  assert.equal(blocked, true)
  assert.equal(bot.activatedOffhand, true)
  assert.equal(bot.deactivated, true)
  assert.ok(actionOrder.indexOf('activate') < actionOrder.indexOf('look'))
  assert.equal(sprintChanges[0], false)
  assert.equal(sprintChanges[sprintChanges.length - 1], true)
  assert.ok(evasiveChanges.some(([, value]) => value === true))
  assert.ok(evasiveChanges.some(([control, value], index) => value === true && evasiveChanges.slice(index + 1).some(([laterControl, laterValue]) => laterControl === control && laterValue === false)))
  assert.equal(bot.attacked, zombie)
  assert.ok(events.some(event => event.type === 'reflex_shield_block_started'))
  assert.ok(events.some(event => event.type === 'reflex_retaliation'))
  reflex.stop()
})

test('damage reflex never activates a shield for player damage', async () => {
  const bot = makeBot()
  const shield = { name: 'shield', type: 442, count: 1 }
  bot.inventory = { items: () => [shield], slots: Array(46).fill(null) }
  bot.getEquipmentDestSlot = () => 45
  bot.equip = async () => { throw new Error('must not equip against a player') }
  bot.activateItem = () => { bot.activated = true }
  bot.deactivateItem = () => {}
  const reflex = installMindcraftReflexes(bot)
  const result = await reflex.onDamage({
    sourceEntity: { id: 2, name: 'Alex', type: 'player', username: 'Alex', position: new TestVec3(1, 64, 1) }
  })
  assert.equal(result, false)
  assert.equal(bot.activated, undefined)
  reflex.stop()
})

test('damage reflex finds an equipped shield at a protocol-specific equipment index', async () => {
  const bot = makeBot()
  const zombie = {
    id: 48, name: 'zombie', type: 'hostile', kind: 'Hostile mobs',
    position: new TestVec3(2.4, 64, 0.5), height: 1.95
  }
  bot.entities[48] = zombie
  bot.heldItem = { name: 'iron_sword' }
  bot.entity.equipment = [{ name: 'iron_sword' }, null, null, null, null, { name: 'shield' }]
  bot.inventory = { slots: Array(46).fill(null), items: () => [] }
  bot.getEquipmentDestSlot = slot => slot === 'off-hand' ? 45 : 36
  bot.equip = async () => { throw new Error('entity equipment already contains the off-hand shield') }
  bot.lookAt = async () => {}
  bot.activateItem = offhand => { bot.activatedOffhand = offhand }
  bot.deactivateItem = () => { bot.deactivated = true }
  bot.pvp = { target: null }
  const events = []
  const reflex = installMindcraftReflexes(bot, { onEvent: event => events.push(event) })
  const blocked = await reflex.onDamage({ sourceEntity: zombie, sourceName: 'zombie', sourceResolved: true })
  assert.equal(blocked, true)
  assert.equal(bot.activatedOffhand, true)
  assert.equal(events.some(event => event.type === 'reflex_shield_unavailable'), false)
  reflex.stop()
})
