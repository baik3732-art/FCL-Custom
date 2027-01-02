'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { RewardTracker, finalSurvivalReward, MAX_SCORE } = require('../src/reward-system')

function status (items = [], equipment = [], health = 20) {
  return { inventory: { items: items.map(([name, count]) => ({ name, count })) }, equipment, health }
}

test('rewards a newly acquired material only once, not repeated farming', () => {
  const tracker = new RewardTracker()
  tracker.observeAction({ action: { name: 'collect_blocks', status: 'ok' }, before: status(), after: status([['oak_log', 3]]) })
  tracker.observeAction({ action: { name: 'collect_blocks', status: 'ok' }, before: status([['oak_log', 3]]), after: status([['oak_log', 8]]) })
  assert.equal(tracker.score, 4)
  assert.equal(tracker.events.length, 1)
})

test('craft reward requires a successful tool result and inventory delta', () => {
  const tracker = new RewardTracker()
  tracker.observeAction({ action: { name: 'craft_item', args: { item: 'oak_planks' }, status: 'ok' }, before: status([['oak_log', 1]]), after: status([['oak_log', 1], ['oak_planks', 4]]) })
  tracker.observeAction({ action: { name: 'craft_item', args: { item: 'stick' }, status: 'failed' }, before: status(), after: status() })
  tracker.observeAction({ action: { name: 'craft_item', args: { item: 'stick' }, status: 'ok' }, before: status(), after: status() })
  assert.equal(tracker.score, 14)
  assert.equal(tracker.events.filter(event => event.kind === 'craft_verified').length, 1)
})

test('equipment reward requires a real equipment change', () => {
  const tracker = new RewardTracker()
  tracker.observeAction({ action: { name: 'equip_item', status: 'ok' }, before: status([], []), after: status([], ['wooden_pickaxe']) })
  tracker.observeAction({ action: { name: 'equip_item', status: 'ok' }, before: status([], ['wooden_pickaxe']), after: status([], ['wooden_pickaxe']) })
  assert.equal(tracker.score, 8)
})

test('final survival and exploration rewards are bounded by 100', () => {
  const tracker = new RewardTracker()
  const result = finalSurvivalReward({ health: 20, maxDisplacementBlocks: 24, tracker })
  assert.equal(result.score, 24)
  for (let i = 0; i < 20; i++) tracker.award('test', 10)
  assert.equal(tracker.score, MAX_SCORE)
})

test('first acquisition of each mineral grants 20 points independently and only once', () => {
  const tracker = new RewardTracker()
  tracker.observeAction({
    action: { name: 'collect_blocks', status: 'ok' },
    before: status([['oak_log', 2]]),
    after: status([['oak_log', 2], ['raw_iron', 3]])
  })
  tracker.observeAction({
    action: { name: 'collect_blocks', status: 'ok' },
    before: status([['oak_log', 2], ['raw_iron', 3]]),
    after: status([['oak_log', 2], ['raw_iron', 5]])
  })
  tracker.observeAction({
    action: { name: 'collect_blocks', status: 'ok' },
    before: status([['oak_log', 2], ['raw_iron', 5]]),
    after: status([['oak_log', 2], ['raw_iron', 5], ['diamond', 1]])
  })
  assert.equal(tracker.score, 40)
  assert.equal(tracker.events.filter(event => event.kind === 'mineral_acquired').length, 2)
  assert.deepEqual(tracker.events.filter(event => event.kind === 'mineral_acquired').map(event => event.item), ['raw_iron', 'diamond'])
})

test('first confirmed effective hit and kill with each supported weapon earn one-time exploration rewards', () => {
  const tracker = new RewardTracker()
  tracker.observeWeaponUse({ weapon: 'minecraft:iron_sword', hitConfirmed: true })
  tracker.observeWeaponUse({ weapon: 'iron_sword', hitConfirmed: true })
  tracker.observeWeaponUse({ weapon: 'iron_sword', killConfirmed: true })
  tracker.observeWeaponUse({ weapon: 'iron_sword', killConfirmed: true })
  tracker.observeWeaponUse({ weapon: 'bow', hitConfirmed: true, killConfirmed: true })
  assert.equal(tracker.score, 20)
  assert.deepEqual(tracker.events.map(event => [event.kind, event.weapon, event.points]), [
    ['weapon_first_effective_hit', 'iron_sword', 5],
    ['weapon_first_confirmed_kill', 'iron_sword', 5],
    ['weapon_first_effective_hit', 'bow', 5],
    ['weapon_first_confirmed_kill', 'bow', 5]
  ])
})

test('weapon rewards ignore unsupported weapons and unconfirmed swings', () => {
  const tracker = new RewardTracker()
  tracker.observeWeaponUse({ weapon: 'iron_sword' })
  tracker.observeWeaponUse({ weapon: 'diamond_pickaxe', hitConfirmed: true, killConfirmed: true })
  assert.equal(tracker.score, 0)
  assert.equal(tracker.events.length, 0)
})
