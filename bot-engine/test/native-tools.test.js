'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { getNativeToolDefinitions, getNativeToolGroups, normalizeNativeToolCall } = require('../src/native-tools')

test('native tool registry exposes bounded Minecraft actions without arbitrary code or player PvP', () => {
  const tools = getNativeToolDefinitions()
  const names = tools.map(tool => tool.function.name)
  assert.ok(names.includes('collect_blocks'))
  assert.ok(names.includes('craft_item'))
  assert.ok(names.includes('attack_mob'))
  assert.ok(names.includes('set_combat_mode'))
  assert.ok(names.includes('reposition'))
  assert.ok(names.includes('retreat'))
  assert.ok(names.includes('consume_item'))
  assert.ok(names.includes('switch_weapon'))
  assert.ok(names.includes('goto'))
  assert.ok(names.includes('inspect_area'))
  assert.ok(!names.includes('execute_code'))
  assert.ok(!names.includes('attack_player'))
  for (const tool of tools) {
    assert.equal(tool.type, 'function')
    assert.equal(tool.function.parameters.type, 'object')
    assert.equal(tool.function.parameters.additionalProperties, false)
  }
})

test('native tool groups partition every registered action and load only the requested group', () => {
  const groups = getNativeToolGroups()
  assert.deepEqual(groups.map(group => group.name), [
    'world', 'gathering', 'crafting', 'combat', 'survival', 'storage'
  ])
  const groupedNames = groups.flatMap(group =>
    getNativeToolDefinitions(group.name).map(tool => tool.function.name)
  )
  const allNames = getNativeToolDefinitions().map(tool => tool.function.name)
  assert.equal(new Set(groupedNames).size, allNames.length)
  assert.deepEqual([...groupedNames].sort(), [...allNames].sort())
  assert.deepEqual(
    getNativeToolDefinitions('combat').map(tool => tool.function.name).sort(),
    ['attack_mob', 'reposition', 'retreat', 'set_combat_mode', 'switch_weapon'].sort()
  )
  assert.throws(() => getNativeToolDefinitions('arbitrary_code'), /Unknown native tool group/)
})

test('native tool calls map to the existing strict planner/executor contract', () => {
  assert.deepEqual(normalizeNativeToolCall('collect_blocks', {
    blocks: ['minecraft:oak_log'], count: 2, radius: 24
  }), {
    tool: 'collect', blocks: ['minecraft:oak_log'], count: 2, radius: 24
  })
  assert.deepEqual(normalizeNativeToolCall('attack_mob', { target: 'zombie' }), {
    tool: 'attack', target: 'zombie'
  })
  assert.deepEqual(normalizeNativeToolCall('set_combat_mode', { mode: 'circle', range: 3.1 }), {
    tool: 'combat_mode', mode: 'circle', range: 3.1
  })
  assert.deepEqual(normalizeNativeToolCall('retreat', {}), {
    tool: 'retreat', distance: 12
  })
  assert.deepEqual(normalizeNativeToolCall('consume_item', {}), { tool: 'consume' })
  assert.deepEqual(normalizeNativeToolCall('switch_weapon', { item: 'iron_sword' }), {
    tool: 'switch_weapon', item: 'iron_sword'
  })
  assert.deepEqual(normalizeNativeToolCall('goto', { x: 10, y: 64, z: -4 }), {
    tool: 'goto', x: 10, y: 64, z: -4, radius: 2
  })
  assert.throws(() => normalizeNativeToolCall('set_combat_mode', { mode: 'teleport' }), /not supported/i)
  assert.throws(() => normalizeNativeToolCall('retreat', { distance: 1000 }), /from 6 to 24/i)
  assert.throws(() => normalizeNativeToolCall('attack_player', { target: 'Player123' }), /not found or disabled/i)
  assert.throws(() => normalizeNativeToolCall('collect_blocks', {
    blocks: ['oak_log'], count: 1, arbitraryCommand: 'op'
  }), /unsupported fields/i)
  assert.throws(() => normalizeNativeToolCall('craft_item', {
    tool: 'attack', item: 'oak_planks', count: 4
  }), /must not contain a tool selector/i)
})

test('native tool schemas keep movement and spatial inspection bounded', () => {
  const tools = getNativeToolDefinitions()
  const movement = tools.find(tool => tool.function.name === 'move_to')
  const inspect = tools.find(tool => tool.function.name === 'inspect_area')
  assert.equal(movement.function.parameters.properties.y.minimum, -64)
  assert.equal(movement.function.parameters.properties.y.maximum, 320)
  assert.equal(inspect.function.parameters.properties.radius.maximum, 3)
  assert.equal(inspect.function.parameters.properties.verticalRadius.maximum, 2)
  const look = tools.find(tool => tool.function.name === 'look_at')
  assert.equal(look.function.parameters.properties.x.type, 'integer')
})
