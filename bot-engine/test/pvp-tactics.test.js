'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { orbitControls, relativeOrbitStep, createFightStyleDirector, predictProjectileDodge, selectFightStyle, selectMultiThreatStep, wrapAngle } = require('../src/pvp-tactics')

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
    health: 5.9,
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

function directorState (equipment = [{ name: 'bow' }], targetY = 64, velocity = { x: 0, y: 0, z: 0 }) {
  const target = {
    id: 42,
    username: 'Alex',
    name: undefined,
    type: 'player',
    position: { x: 0, y: targetY, z: 5 },
    velocity,
    equipment
  }
  return {
    health: 20,
    food: 20,
    heldItem: 'iron_sword',
    equipment: [{ name: 'shield' }],
    inventory: { items: [
      { name: 'iron_sword' },
      { name: 'iron_axe' },
      { name: 'shield' },
      { name: 'bow' },
      { name: 'arrow' }
    ] },
    pvp: { enabled: true, allowedTargets: ['Alex'] },
    selfPosition: { x: 0, y: 64, z: 0 },
    targetEntity: target,
    nearbyEntities: [{ name: 'Alex', type: 'player', distance: 5 }]
  }
}

test('fight style director waits for repeated evidence and a 160-tick hold before switching', () => {
  const director = createFightStyleDirector()
  let now = 1000
  const state = directorState([{ name: 'bow' }])
  const initial = director.begin(state, now)
  assert.equal(initial.style, 'SCHUETZE')

  let latest
  for (let i = 1; i <= 31; i++) {
    now = 1000 + i * 250
    latest = director.observe(state, now)
  }
  assert.equal(latest.style, 'SCHUETZE')
  assert.equal(latest.changed, false)

  now = 9000
  latest = director.observe(state, now)
  assert.equal(latest.style, 'KONTER')
  assert.equal(latest.changed, true)
  assert.equal(latest.switches, 1)
  assert.equal(latest.previousStyle, 'SCHUETZE')
})

test('fight style director remembers opponent patterns and never switches more than twice', () => {
  const director = createFightStyleDirector()
  let now = 1000
  let state = directorState([{ name: 'bow' }])
  director.begin(state, now)

  for (let i = 1; i <= 32; i++) {
    now = 1000 + i * 250
    director.observe(state, now)
  }
  assert.equal(director.active.style, 'KONTER')

  state = directorState([], 67)
  for (let i = 1; i <= 32; i++) {
    now = 9000 + i * 250
    director.observe(state, now)
  }
  assert.equal(director.active.style, 'SCHUETZE')
  assert.equal(director.active.switches, 2)

  state = directorState([{ name: 'shield' }], 64)
  for (let i = 1; i <= 32; i++) {
    now = 17000 + i * 250
    director.observe(state, now)
  }
  assert.equal(director.active.style, 'SCHUETZE')
  assert.equal(director.active.switches, 2)
  assert.ok(director.active.rememberedPatterns.some(pattern => pattern.name === 'opponent_ranged_weapon'))
})

test('opponent movement and high ground are identified from observed positions and velocity', () => {
  const high = directorState([], 67)
  const highSignals = require('../src/pvp-tactics').inferOpponentCounter(high, 'ANSTURM')
  assert.ok(highSignals.signals.includes('opponent_high_ground'))
  assert.equal(highSignals.style, 'SCHUETZE')

  const retreating = directorState([], 64, { x: 0, y: 0, z: 0.1 })
  const retreatSignals = require('../src/pvp-tactics').inferOpponentCounter(retreating, 'ANSTURM')
  assert.ok(retreatSignals.signals.includes('opponent_retreating'))
  assert.equal(retreatSignals.style, 'SCHUETZE')
})

test('projectile trajectory predicts an incoming arrow that intersects the player', () => {
  const prediction = predictProjectileDodge({
    botPosition: { x: 0, y: 64, z: 0 },
    projectilePosition: { x: -4, y: 64, z: 0 },
    velocity: { x: 0.8, y: 0, z: 0 },
    maxTicks: 8,
    hitRadius: 0.8
  })
  assert.ok(prediction)
  assert.ok(prediction.timeTicks > 4.8 && prediction.timeTicks < 5.1)
  assert.ok(prediction.closestDistance < 0.01)
  assert.equal(Math.abs(prediction.direction.z), 1)
})

test('projectile trajectory ignores arrows that miss or are moving away', () => {
  const miss = predictProjectileDodge({
    botPosition: { x: 0, y: 64, z: 0 },
    projectilePosition: { x: -4, y: 64, z: 3 },
    velocity: { x: 0.8, y: 0, z: 0 },
    maxTicks: 8,
    hitRadius: 0.8
  })
  const away = predictProjectileDodge({
    botPosition: { x: 0, y: 64, z: 0 },
    projectilePosition: { x: -4, y: 64, z: 0 },
    velocity: { x: -0.8, y: 0, z: 0 },
    maxTicks: 8,
    hitRadius: 0.8
  })
  assert.equal(miss, null)
  assert.equal(away, null)
})

test('multi-threat step selects a safe lateral opening while keeping the primary target in melee reach', () => {
  const result = selectMultiThreatStep({
    self: { x: 0, z: 0 },
    target: { x: 2, z: 0 },
    hostiles: [
      { position: { x: 2, z: 0 } },
      { position: { x: -2, z: 0 } },
      { position: { x: 0, z: 2 } }
    ],
    safeStep: () => true,
    preferredRange: 2.8,
    stepDistance: 0.85
  })
  assert.ok(result)
  assert.equal(result.threatCount, 3)
  assert.ok(result.nextTargetRange <= 4.2)
  assert.ok(result.nearestClearance > 1.0)
  assert.ok(Math.abs(result.direction.x) + Math.abs(result.direction.z) > 0.99)
})

test('multi-threat step returns null for a single attacker or unsafe surroundings', () => {
  assert.equal(selectMultiThreatStep({
    self: { x: 0, z: 0 }, target: { x: 2, z: 0 },
    hostiles: [{ position: { x: 2, z: 0 } }]
  }), null)
  assert.equal(selectMultiThreatStep({
    self: { x: 0, z: 0 }, target: { x: 2, z: 0 },
    hostiles: [{ position: { x: 2, z: 0 } }, { position: { x: -2, z: 0 } }],
    safeStep: () => false
  }), null)
})

test('fight style director restores public opponent patterns from persistent experience records', () => {
  const director = createFightStyleDirector()
  const restored = director.restore([{
    goal: 'PvP opponent tactical memory',
    result: {
      opponent: 'alex',
      rememberedPatterns: [
        { name: 'opponent_ranged_weapon', count: 7 },
        { name: 'opponent_high_ground', count: 3 }
      ]
    }
  }])
  assert.equal(restored, 1)
  const state = directorState([{ name: 'bow' }])
  const profile = director.begin(state, 1000)
  assert.equal(profile.opponent, 'alex')
  assert.equal(profile.baselineStyle, 'SCHUETZE')
  assert.equal(profile.style, 'KONTER',
    'a repeated, currently observed ranged threat should use the previously learned counter on the next encounter')
  assert.ok(profile.rememberedPatterns.some(item =>
    item.name === 'opponent_ranged_weapon' && item.count === 7
  ))
  assert.ok(director.exportMemory().some(item => item.opponent === 'alex'))
})
