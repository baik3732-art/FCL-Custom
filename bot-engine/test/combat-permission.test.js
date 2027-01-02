'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { PermissionGate, STATE } = require('../src/combat-permission')

test('idle state keeps normal planning actions while attack remains a high-level request', () => {
  const gate = new PermissionGate()
  assert.equal(gate.check('collect_blocks', STATE.IDLE).ok, true)
  assert.deepEqual(gate.check('attack_mob', STATE.IDLE), {
    ok: true, mode: 'request_only', state: STATE.IDLE
  })
})

test('low-level attack primitives are executor-owned in every state', () => {
  const gate = new PermissionGate()
  for (const state of Object.values(STATE)) {
    for (const primitive of ['attack', 'aim', 'shoot', 'sprintHit', 'crit']) {
      const result = gate.check(primitive, state)
      assert.equal(result.ok, false, primitive + ' must not be model-executable in ' + state)
      assert.equal(result.reason, 'executor_owned')
    }
  }
})

test('fight state permits only the approved combat strategy scripts', () => {
  const gate = new PermissionGate()
  for (const name of ['attack_mob', 'set_combat_mode', 'reposition', 'retreat', 'consume_item', 'switch_weapon']) {
    assert.equal(gate.check(name, STATE.FIGHT).ok, true, name + ' should be allowed')
  }
  assert.equal(gate.check('goto', STATE.FIGHT,
    { x: 4, y: 64, z: 0 }, { position: { x: 0, y: 64, z: 0 } }).ok, true,
  'goto should be allowed for nearby high-ground repositioning')
  for (const name of ['collect_blocks', 'craft_item', 'move_to', 'place_block', 'wait_seconds']) {
    assert.equal(gate.check(name, STATE.FIGHT).ok, false, name + ' must not take conflicting movement ownership')
  }
  assert.equal(gate.check('attack_mob', STATE.FIGHT).mode, 'request_only')
})

test('low-health escape rejects all attack and ordinary work while preserving escape scripts', () => {
  const gate = new PermissionGate()
  for (const name of ['retreat', 'reposition', 'consume_item', 'switch_weapon', 'goto']) {
    assert.equal(gate.check(name, STATE.LOW_HP_ESCAPE).ok, true, name + ' should remain available')
  }
  for (const name of ['attack_mob', 'set_combat_mode', 'collect_blocks', 'craft_item', 'move_to']) {
    assert.equal(gate.check(name, STATE.LOW_HP_ESCAPE).ok, false, name + ' must be blocked during escape')
  }
})

test('unknown states fail open only to idle policy, never to low-level primitives', () => {
  const gate = new PermissionGate()
  assert.equal(gate.check('collect_blocks', 'unknown').ok, true)
  assert.equal(gate.check('attack', 'unknown').ok, false)
})

test('fight state accepts safe equipment, consumables, shields, and tactical blocks only', () => {
  const gate = new PermissionGate()
  for (const [name, step] of [
    ['equip_item', { item: 'iron_axe', slot: 'hand' }],
    ['equip_item', { item: 'shield', slot: 'off-hand' }],
    ['use_item', { item: 'golden_apple', durationMs: 500 }],
    ['use_item', { item: 'ender_pearl', durationMs: 500 }],
    ['use_item', { item: 'bow', durationMs: 1000 }],
    ['use_item_on_block', { item: 'water_bucket', x: 0, y: 64, z: 0 }],
    ['place_block', { item: 'cobweb', x: 1, y: 64, z: 0 }]
  ]) {
    assert.equal(gate.check(name, STATE.FIGHT, step).ok, true, name + ' ' + step.item)
  }
  for (const [name, step] of [
    ['equip_item', { item: 'tnt', slot: 'hand' }],
    ['equip_item', { item: 'apple', slot: 'hand' }],
    ['use_item', { item: 'lava_bucket', durationMs: 500 }],
    ['use_item', { item: 'tnt', durationMs: 500 }],
    ['use_item', { item: 'splash_potion', durationMs: 500 }],
    ['use_item_on_block', { item: 'lava_bucket', x: 0, y: 64, z: 0 }],
    ['place_block', { item: 'tnt', x: 1, y: 64, z: 0 }],
    ['place_block', { item: 'end_crystal', x: 1, y: 64, z: 0 }]
  ]) {
    const result = gate.check(name, STATE.FIGHT, step)
    assert.equal(result.ok, false, name + ' ' + step.item + ' must remain blocked')
    assert.equal(result.reason, 'unsafe_combat_item')
  }
})

test('fight repositioning is local and requires a measured current position', () => {
  const gate = new PermissionGate()
  const position = { x: 0, y: 64, z: 0 }
  assert.equal(gate.check('move_to', STATE.FIGHT,
    { tool: 'move', x: 4, y: 64, z: 0 }, { position }).ok, true)
  assert.equal(gate.check('move_to', STATE.FIGHT,
    { tool: 'move', x: 9, y: 64, z: 0 }, { position }).reason, 'combat_move_out_of_range')
  assert.equal(gate.check('move_to', STATE.FIGHT,
    { tool: 'move', x: 4, y: 64, z: 0 }).reason, 'combat_move_requires_position')
})

test('low-health escape allows only healing or safe escape items, not offensive actions', () => {
  const gate = new PermissionGate()
  assert.equal(gate.check('equip_item', STATE.LOW_HP_ESCAPE,
    { item: 'totem_of_undying', slot: 'off-hand' }).ok, true)
  assert.equal(gate.check('equip_item', STATE.LOW_HP_ESCAPE,
    { item: 'netherite_sword', slot: 'hand' }).ok, false)
  for (const item of ['golden_apple', 'enchanted_golden_apple', 'ender_pearl', 'chorus_fruit']) {
    assert.equal(gate.check('use_item', STATE.LOW_HP_ESCAPE, { item }).ok, true, item)
  }
  for (const item of ['bow', 'crossbow', 'wind_charge', 'totem_of_undying', 'lava_bucket', 'tnt']) {
    const result = gate.check('use_item', STATE.LOW_HP_ESCAPE, { item })
    assert.equal(result.ok, false, item)
    assert.equal(result.reason, 'unsafe_escape_item')
  }
})
