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
  for (const name of ['attack_mob', 'set_combat_mode', 'reposition', 'retreat', 'consume_item', 'switch_weapon', 'goto']) {
    assert.equal(gate.check(name, STATE.FIGHT).ok, true, name + ' should be allowed')
  }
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
