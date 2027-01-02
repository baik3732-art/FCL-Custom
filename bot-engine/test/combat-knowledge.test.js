'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { MAX_CONTEXT_ENTRIES, deriveCombatSignals, retrieveCombatKnowledge } = require('../src/combat-knowledge')
const { createMinecraftBotEngine } = require('../src/engine')

function observation (overrides = {}) {
  return {
    health: 20,
    food: 20,
    heldItem: 'iron_sword',
    equipment: ['iron_chestplate'],
    inventory: { items: [{ name: 'iron_sword', count: 1 }, { name: 'shield', count: 1 }] },
    physics: { inWater: false, inLava: false, onFire: false },
    pvp: { active: false, target: null },
    nearbyEntities: [],
    lastKnockback: null,
    mission: { type: 'idle' },
    ...overrides
  }
}
function ids (result) { return result.entries.map(entry => entry.id) }

test('combat knowledge stays out of ordinary observations with no combat context', () => {
  const result = retrieveCombatKnowledge(observation())
  assert.equal(result.active, false)
  assert.deepEqual(result.signals, [])
  assert.deepEqual(result.entries, [])
})

test('nearby hostile mob retrieves baseline, melee and weapon knowledge', () => {
  const result = retrieveCombatKnowledge(observation({
    nearbyEntities: [{ name: 'zombie', type: 'mob', distance: 2.4 }]
  }))
  assert.equal(result.active, true)
  assert.ok(result.signals.includes('nearby_hostile'))
  assert.ok(ids(result).includes('combat_role_separation'))
  assert.ok(ids(result).includes('combat_survival_first'))
  assert.ok(ids(result).includes('combat_melee_timing'))
  assert.ok(ids(result).includes('combat_critical_hits'))
  assert.ok(ids(result).includes('combat_strafing'))
  assert.ok(ids(result).includes('combat_weapon_choice'))
})

test('close creeper and critical health prioritize escape and available shield advice', () => {
  const result = retrieveCombatKnowledge(observation({
    health: 5,
    nearbyEntities: [{ name: 'creeper', type: 'mob', distance: 2.1 }]
  }))
  assert.ok(result.signals.includes('creeper_close'))
  assert.ok(result.signals.includes('critical_health'))
  assert.ok(ids(result).includes('combat_creeper_avoid'))
  assert.ok(ids(result).includes('combat_creeper_shield'))
  assert.ok(ids(result).includes('combat_critical_state'))
})

test('ranged threats and multiple attackers retrieve cover and crowd tactics', () => {
  const result = retrieveCombatKnowledge(observation({
    nearbyEntities: [
      { name: 'skeleton', type: 'mob', distance: 7 },
      { name: 'zombie', type: 'mob', distance: 4 },
      { name: 'spider', type: 'mob', distance: 6 }
    ]
  }))
  assert.ok(result.signals.includes('ranged_threat'))
  assert.ok(result.signals.includes('multiple_threats'))
  assert.ok(ids(result).includes('combat_ranged_attackers'))
  assert.ok(ids(result).includes('combat_cover_and_position'))
  assert.ok(ids(result).includes('combat_group_threat'))
  assert.ok(!ids(result).includes('combat_creeper_shield'))
})

test('recent knockback retrieves a counterattack-or-retreat decision guide', () => {
  const now = 1000000
  const result = retrieveCombatKnowledge(observation({
    nearbyEntities: [{ name: 'zombie', type: 'mob', distance: 5 }],
    lastKnockback: { observedAt: now - 500, attacker: 'zombie', attackerVisible: true }
  }), { now })
  assert.ok(result.signals.includes('knockback'))
  assert.ok(ids(result).includes('combat_knockback_choice'))
})

test('expired knockback does not create a stale combat context', () => {
  const now = 1000000
  const result = retrieveCombatKnowledge(observation({
    lastKnockback: { observedAt: now - 200000, attacker: 'zombie' }
  }), { now })
  assert.equal(result.active, false)
})

test('conditional neutral mobs are documented but are not automatically treated as hostiles', () => {
  const alone = retrieveCombatKnowledge(observation({
    nearbyEntities: [{ name: 'enderman', type: 'mob', distance: 6 }]
  }))
  assert.equal(alone.active, false)
  const duringOtherCombat = retrieveCombatKnowledge(observation({
    nearbyEntities: [
      { name: 'enderman', type: 'mob', distance: 6 },
      { name: 'zombie', type: 'mob', distance: 4 }
    ]
  }))
  assert.ok(duringOtherCombat.signals.includes('neutral_mob'))
  assert.ok(ids(duringOtherCombat).includes('combat_enderman'))
  assert.ok(ids(duringOtherCombat).includes('combat_neutral_mobs'))
})

test('player PvP knowledge appears only for the active session challenger nearby', () => {
  const challengeNotActive = retrieveCombatKnowledge(observation({
    nearbyEntities: [{ name: 'Alex', type: 'player', distance: 3 }]
  }))
  assert.equal(challengeNotActive.active, false)

  const inactive = retrieveCombatKnowledge(observation({
    pvp: { active: false, target: 'Alex' },
    nearbyEntities: [{ name: 'Alex', type: 'player', distance: 3 }]
  }))
  assert.equal(inactive.active, false)

  const wrongPlayer = retrieveCombatKnowledge(observation({
    pvp: { active: true, target: 'Steve' },
    nearbyEntities: [{ name: 'Alex', type: 'player', distance: 3 }]
  }))
  assert.equal(wrongPlayer.active, false)

  const challenger = retrieveCombatKnowledge(observation({
    pvp: { active: true, target: 'Alex' },
    nearbyEntities: [{ name: 'Alex', type: 'player', distance: 3 }]
  }))
  assert.equal(challenger.active, true)
  assert.ok(challenger.signals.includes('authorized_player_pvp'))
  assert.ok(ids(challenger).includes('combat_pvp_authorization'))
})

test('retriever bounds context size and returns independent compact entries', () => {
  const result = retrieveCombatKnowledge(observation({
    health: 4,
    food: 3,
    physics: { inWater: false, inLava: true, onFire: true },
    nearbyEntities: [
      { name: 'creeper', type: 'mob', distance: 3 },
      { name: 'skeleton', type: 'mob', distance: 5 },
      { name: 'zombie', type: 'mob', distance: 4 },
      { name: 'enderman', type: 'mob', distance: 7 }
    ]
  }), { maxEntries: 4 })
  assert.ok(result.entries.length <= 4)
  assert.ok(result.entries.length <= MAX_CONTEXT_ENTRIES)
  assert.ok(result.entries.every(entry => entry.id && entry.title && entry.guidance && entry.matchedSignals.length))
  result.entries[0].guidance = 'mutated'
  const again = retrieveCombatKnowledge(observation({
    nearbyEntities: [{ name: 'zombie', type: 'mob', distance: 3 }]
  }))
  assert.notEqual(again.entries[0].guidance, 'mutated')
})

test('fire or lava activates emergency knowledge without inventing a nearby enemy', () => {
  const result = retrieveCombatKnowledge(observation({
    physics: { inWater: false, inLava: true, onFire: false }
  }))
  assert.equal(result.active, true)
  assert.ok(ids(result).includes('combat_hazard_escape'))
})


test('engine places the compact knowledge block before large observation fields', () => {
  const engine = createMinecraftBotEngine({ onEvent: () => {} })
  const status = engine.status()
  assert.equal(Object.keys(status)[0], 'combatKnowledge')
  assert.equal(status.combatKnowledge.active, false)
  assert.ok(JSON.stringify(status).slice(0, 9000).includes('"combatKnowledge"'))
})


test('critical-health knowledge is emitted strictly below three hearts', () => {
  const exactlyThree = deriveCombatSignals(observation({
    health: 6,
    nearbyEntities: [{ name: 'zombie', type: 'mob', distance: 3 }]
  }))
  assert.ok(!exactlyThree.includes('critical_health'))
  const belowThree = deriveCombatSignals(observation({
    health: 5.9,
    nearbyEntities: [{ name: 'zombie', type: 'mob', distance: 3 }]
  }))
  assert.ok(belowThree.includes('critical_health'))
})
