'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { NativeToolStallGuard } = require('../src/native-tool-stall-guard')

const snapshot = (x = 0, count = 0) => ({
  position: { x: x + 0.5, y: 64, z: 0.5 },
  inventory: count ? [{ name: 'oak_log', count }] : [],
  health: 20,
  food: 20,
  dimension: 'overworld'
})

test('warns after the second identical failure and blocks the third attempt', () => {
  const guard = new NativeToolStallGuard()
  const before = snapshot()
  const call = { name: 'collect_blocks', args: { blocks: ['oak_log'], count: 1 } }
  assert.equal(guard.check(call.name, call.args, before).blocked, false)
  assert.equal(guard.record(call.name, call.args, 'failed', 'No path to block', before, before).warning, null)
  assert.equal(guard.record(call.name, call.args, 'failed', 'No path to block', before, before).warning.includes('失败两次'), true)
  const blocked = guard.check(call.name, call.args, before)
  assert.equal(blocked.blocked, true)
  assert.match(blocked.error, /不要原样重试/)
})

test('a new position or inventory change resets identical failure history', () => {
  const guard = new NativeToolStallGuard()
  const before = snapshot()
  const call = { name: 'craft_item', args: { item: 'iron_pickaxe', count: 1 } }
  guard.record(call.name, call.args, 'failed', 'Missing ingredients', before, before)
  guard.record(call.name, call.args, 'failed', 'Missing ingredients', before, before)
  assert.equal(guard.check(call.name, call.args, snapshot(3)).blocked, false)
  assert.equal(guard.record(call.name, call.args, 'failed', 'Missing ingredients', before, snapshot(3)).progressed, true)
  assert.equal(guard.check(call.name, call.args, snapshot()).blocked, false)
  guard.record(call.name, call.args, 'failed', 'Missing ingredients', before, before)
  guard.record(call.name, call.args, 'failed', 'Missing ingredients', before, before)
  assert.equal(guard.check(call.name, call.args, snapshot(0, 1)).blocked, false)
})

test('different parameters and cancelled actions are not blacklisted', () => {
  const guard = new NativeToolStallGuard()
  const before = snapshot()
  guard.record('collect_blocks', { blocks: ['oak_log'], count: 1 }, 'failed', 'No path', before, before)
  guard.record('collect_blocks', { blocks: ['oak_log'], count: 1 }, 'failed', 'No path', before, before)
  assert.equal(guard.check('collect_blocks', { blocks: ['birch_log'], count: 1 }, before).blocked, false)
  assert.equal(guard.record('collect_blocks', { blocks: ['oak_log'], count: 1 }, 'cancelled', '', before, before).count, 0)
})


test('failure history persists across separate model decision rounds until world progress', () => {
  const guard = new NativeToolStallGuard()
  const before = snapshot()
  const args = { blocks: ['oak_log'], count: 1 }
  guard.record('collect_blocks', args, 'failed', 'No path to block', before, before)
  assert.equal(guard.check('collect_blocks', args, before).blocked, false)
  // A new model response is not itself progress and must not clear the guard.
  assert.equal(guard.record('collect_blocks', args, 'failed', 'No path to block', before, before).warning.includes('失败两次'), true)
  assert.equal(guard.check('collect_blocks', args, before).blocked, true)
  // Moving or changing inventory is actual progress, so the same action may be retried.
  assert.equal(guard.record('move_to', { x: 3, y: 64, z: 0 }, 'ok', '', before, snapshot(3)).progressed, true)
  assert.equal(guard.check('collect_blocks', args, snapshot(3)).blocked, false)
})
