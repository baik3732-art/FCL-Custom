'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { orbitControls, relativeOrbitStep, selectFightStyle, wrapAngle } = require('../src/pvp-tactics')

test('orbit step follows a target-relative tangent and reports the actual polar angle', () => {
  const step = relativeOrbitStep({
    self: { x: 3, z: 0 },
    target: { x: 0, z: 0 },
    side: 1,
    preferredRange: 3
  })
  assert.equal(step.angle, 0)
  assert.equal(step.horizontalDistance, 3)
  assert.ok(Math.abs(step.direction.x) < 1e-9)
  assert.ok(step.direction.z > 0.99)
})

test('orbit direction reverses when the selected side changes', () => {
  const right = relativeOrbitStep({ self: { x: 3, z: 0 }, target: { x: 0, z: 0 }, side: 1 })
  const left = relativeOrbitStep({ self: { x: 3, z: 0 }, target: { x: 0, z: 0 }, side: -1 })
  assert.ok(right.direction.z > 0)
  assert.ok(left.direction.z < 0)
})

test('orbit geometry corrects range without replacing lateral movement', () => {
  const tooFar = relativeOrbitStep({
    self: { x: 5, z: 0 }, target: { x: 0, z: 0 }, side: 1, preferredRange: 2.8
  })
  const tooClose = relativeOrbitStep({
    self: { x: 1.5, z: 0 }, target: { x: 0, z: 0 }, side: 1, preferredRange: 2.8
  })
  assert.ok(tooFar.direction.x < 0, 'too far should bias slightly toward the target')
  assert.ok(tooClose.direction.x > 0, 'too close should bias outward')
  assert.ok(Math.abs(tooFar.direction.z) > Math.abs(tooFar.direction.x))
})

test('orbit direction decomposes into valid movement controls', () => {
  const step = relativeOrbitStep({ self: { x: 3, z: 0 }, target: { x: 0, z: 0 }, side: 1 })
  const controls = orbitControls({ direction: step.direction, yaw: Math.PI / 2 })
  assert.equal(controls.forward, false)
  assert.equal(controls.back, false)
  assert.equal(controls.left || controls.right, true)
})

test('orbit helpers reject missing positions and normalize angle wraparound', () => {
  assert.equal(relativeOrbitStep({ self: null, target: { x: 0, z: 0 } }), null)
  assert.equal(wrapAngle(Math.PI + 0.1), -Math.PI + 0.1)
  assert.equal(wrapAngle(-Math.PI - 0.1), Math.PI - 0.1)
})

test('authorized PvP selects a counter style below ten HP without triggering emergency retreat', () => {
  const result = selectFightStyle({
    health: 8,
    food: 20,
    pvp: { enabled: true, allowedTargets: ['Alex'] },
    nearbyEntities: [{ name: 'Alex', type: 'player', distance: 4 }],
    inventory: { items: [{ name: 'iron_sword' }, { name: 'shield' }] }
  })
  assert.equal(result.style, 'KONTER')
  assert.match(result.guidance, /低于 6 HP/)
})

test('authorized PvP selects ranged, terrain and acrobatic styles only when matching items exist', () => {
  const common = {
    health: 20,
    food: 20,
    pvp: { enabled: true, allowedTargets: ['Alex'] },
    nearbyEntities: [{ name: 'Alex', type: 'player', distance: 8 }]
  }
  assert.equal(selectFightStyle({
    ...common, inventory: { items: [{ name: 'crossbow' }, { name: 'arrow' }] }
  }).style, 'SCHUETZE')
  assert.equal(selectFightStyle({
    ...common, inventory: { items: [{ name: 'cobweb' }, { name: 'water_bucket' }] }
  }).style, 'TUEFTLER')
  assert.equal(selectFightStyle({
    ...common, inventory: { items: [{ name: 'mace' }, { name: 'wind_charge' }] }
  }).style, 'AKROBAT')
})

test('unapproved nearby players never trigger specialized player PvP styles', () => {
  const result = selectFightStyle({
    health: 20,
    food: 20,
    pvp: { enabled: false, allowedTargets: [] },
    nearbyEntities: [{ name: 'Alex', type: 'player', distance: 2 }],
    inventory: { items: [{ name: 'bow' }] }
  })
  assert.equal(result.style, 'ANSTURM')
  assert.match(result.reason, /尚未授权/)
})
