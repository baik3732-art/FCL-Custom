'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const planner = require('../src/planner')
const { createMinecraftBotEngine } = require('../src/engine')

test('planner accepts an AI-authored multi-step survival plan', () => {
  const parsed = planner.parsePlannerResponse(JSON.stringify({
    action: 'plan',
    mode: 'batch',
    goal: '准备可靠的初期生存装备',
    steps: [
      { tool: 'collect', blocks: ['oak_log', 'birch_log'], count: 5, allowDigging: true },
      { tool: 'craft', item: 'oak_planks', count: 16 },
      { tool: 'craft', item: 'crafting_table', count: 1 },
      { tool: 'place', item: 'crafting_table', x: 12, y: 64, z: -4 },
      { tool: 'craft', item: 'wooden_pickaxe', count: 1 },
      { tool: 'equip', item: 'wooden_pickaxe', slot: 'hand' }
    ],
    reply: '我先准备基础工具，再根据周围环境决定下一步。'
  }))

  assert.equal(parsed.action, 'plan')
  assert.equal(parsed.mode, 'batch')
  assert.equal(parsed.goal, '准备可靠的初期生存装备')
  assert.equal(parsed.steps.length, 6)
  assert.deepEqual(parsed.steps[0].blocks, ['oak_log', 'birch_log'])
  assert.equal(parsed.steps[0].allowDigging, true)
  assert.equal(parsed.steps[4].item, 'wooden_pickaxe')
})

test('planner defaults uncertain plans to experiment mode and accepts targeted item use', () => {
  const parsed = planner.normalizeAutonomousPlan({
    action: 'plan',
    goal: '尝试点燃已搭好的传送门',
    steps: [{ tool: 'use_on_block', item: 'flint_and_steel', x: 12, y: 64, z: -4 }],
    reply: '我先尝试使用打火石，再检查方块状态。'
  })
  assert.equal(parsed.mode, 'experiment')
  assert.deepEqual(parsed.steps[0], {
    tool: 'use_on_block', item: 'flint_and_steel', x: 12, y: 64, z: -4
  })
})

test('planner accepts bounded area inspection and rejects excessive scan sizes', () => {
  const parsed = planner.normalizeAutonomousPlan({
    action: 'plan',
    goal: '检查传送门候选位置的空间',
    steps: [{ tool: 'inspect_area', x: 12, y: 64, z: -4 }],
    reply: ''
  })
  assert.deepEqual(parsed.steps[0], {
    tool: 'inspect_area', x: 12, y: 64, z: -4, radius: 2, verticalRadius: 2
  })
  assert.throws(() => planner.normalizeAutonomousPlan({
    action: 'plan',
    goal: 'oversized scan',
    steps: [{ tool: 'inspect_area', x: 0, y: 64, z: 0, radius: 4 }],
    reply: ''
  }), /radius must be from 1 to 3/i)
})

test('planner rejects invalid experiment modes', () => {
  assert.throws(() => planner.normalizeAutonomousPlan({
    action: 'plan', mode: 'guess', goal: 'bad mode',
    steps: [{ tool: 'wait', seconds: 1 }], reply: ''
  }), /mode must be experiment or batch/i)
})

test('planner accepts fenced JSON returned by common chat gateways', () => {
  const parsed = planner.parsePlannerResponse('\x60\x60\x60json\n{"action":"plan","goal":"准备工具","steps":[{"tool":"collect","blocks":["oak_log"],"count":2}],"reply":"开始收集木材。"}\n\x60\x60\x60')
  assert.equal(parsed.action, 'plan')
  assert.equal(parsed.steps[0].blocks[0], 'oak_log')
})

test('planner extracts one complete JSON object from short gateway wrapper text', () => {
  const parsed = planner.parsePlannerResponse('已生成计划：\n{"action":"plan","goal":"观察周围","steps":[{"tool":"look","x":1,"y":64,"z":2}],"reply":"我先观察环境。"}\n请求完成。')
  assert.equal(parsed.goal, '观察周围')
  assert.equal(parsed.steps[0].tool, 'look')
})

test('planner does not treat invalid JSON or unsupported tools as executable plans', () => {
  assert.throws(() => planner.parsePlannerResponse('{"action":"plan","goal":"bad","steps":[{"tool":"shell","command":"whoami"}],"reply":"x"}'), /unsupported autonomous tool/i)
  assert.throws(() => planner.parsePlannerResponse('Here is a plan but no JSON.'), /complete JSON object/i)
})

test('planner supports broad registry-backed modded identifiers without hard-coded resource lists', () => {
  const parsed = planner.parsePlannerResponse(JSON.stringify({
    action: 'plan',
    goal: '收集当前模组世界里的可用材料',
    steps: [
      { tool: 'collect', blocks: ['create:andesite_alloy', 'mekanism:osmium_ore'], count: 3 }
    ],
    reply: '我会先确认这些方块确实存在。'
  }))
  assert.deepEqual(parsed.steps[0].blocks, ['create:andesite_alloy', 'mekanism:osmium_ore'])
})

test('planner accepts the available autonomous interaction and survival tools', () => {
  const steps = [
    { tool: 'smelt', item: 'raw_iron', count: 8, fuel: 'createaddition:biomass', fuelCount: 3 },
    { tool: 'use', item: 'minecraft:ender_pearl', durationMs: 500 },
    { tool: 'move', x: -22, y: 68, z: 31, radius: 3, allowDigging: true },
    { tool: 'attack', target: 'skeleton' },
    { tool: 'interact', block: 'lever' },
    { tool: 'deposit', items: ['cobblestone', 'dirt'] },
    { tool: 'withdraw', item: 'iron_pickaxe', count: 1 },
    { tool: 'pickup', count: 4 },
    { tool: 'fish', maxWaitSeconds: 90 },
    { tool: 'eat', item: 'farmersdelight:vegetable_soup' },
    { tool: 'look', x: 0, y: 70, z: 0 },
    { tool: 'wait', seconds: 30 }
  ]
  const parsed = planner.normalizeAutonomousPlan({
    action: 'plan',
    goal: '处理装备、环境和补给',
    steps,
    reply: '继续处理。'
  })
  assert.equal(parsed.steps.length, steps.length)
  assert.equal(parsed.steps[1].durationMs, 500)
  assert.equal(parsed.steps[0].tool, 'smelt')
  assert.equal(parsed.steps[2].allowDigging, true)
  assert.equal(parsed.steps[0].fuel, 'createaddition:biomass')
  assert.equal(parsed.steps[0].fuelCount, 3)
  assert.equal(parsed.steps[9].item, 'farmersdelight:vegetable_soup')
  assert.equal(parsed.steps[11].seconds, 30)
})

test('planner rejects raw commands, unknown tools and unsafe player targeting', () => {
  assert.throws(() => planner.parsePlannerResponse(JSON.stringify({
    action: 'plan',
    goal: 'run server command',
    steps: [{ tool: 'command', command: '/op SYN_Bot' }],
    reply: 'done'
  })), /unsupported autonomous tool/i)

  const playerNameIsNotAnEntityType = planner.parsePlannerResponse(JSON.stringify({
    action: 'plan',
    goal: 'attack',
    steps: [{ tool: 'attack', target: 'Alex_01' }],
    reply: 'done'
  }))
  assert.equal(playerNameIsNotAnEntityType.steps[0].target, 'alex_01')

  assert.throws(() => planner.parsePlannerResponse(JSON.stringify({
    action: 'plan',
    goal: 'wait',
    steps: [{ tool: 'wait', seconds: 301 }],
    reply: 'done'
  })), /wait.seconds/i)
})

  assert.throws(() => planner.normalizeAutonomousPlan({
    action: 'plan',
    goal: 'invalid dig policy',
    steps: [{ tool: 'move', x: 1, y: 64, z: 1, allowDigging: 'yes' }],
    reply: ''
  }), /move.allowDigging must be a boolean/i)

test('planner rejects oversized or empty plans', () => {
  assert.throws(() => planner.normalizeAutonomousPlan({
    goal: 'empty', steps: [], reply: ''
  }), /between 1 and 20 steps/i)
  assert.throws(() => planner.normalizeAutonomousPlan({
    goal: 'too many',
    steps: Array(21).fill({ tool: 'eat' }),
    reply: ''
  }), /between 1 and 20 steps/i)
})

test('planner safely normalizes invalid collect radii instead of rejecting the whole plan', () => {
  const radius = value => planner.normalizePlanStep({
    tool: 'collect',
    blocks: ['oak_log'],
    count: 1,
    radius: value
  }).radius

  assert.equal(radius(0), 4)
  assert.equal(radius(3), 4)
  assert.equal(radius(4), 4)
  assert.equal(radius(48), 48)
  assert.equal(radius(96), 96)
  assert.equal(radius(97), 96)
  assert.equal(radius(200), 96)
  assert.equal(radius(4.6), 5)
  assert.equal(radius('not-a-number'), 48)
  assert.equal(radius(null), 48)
  assert.equal(radius(undefined), 48)
})


test('older concurrent planner responses are discarded after a newer request starts', async () => {
  const events = []
  const engine = createMinecraftBotEngine({ onEvent: event => events.push(event) })
  const plan = JSON.stringify({
    action: 'plan',
    goal: '检查周围环境',
    steps: [{ tool: 'look', x: 1, y: 64, z: 2 }],
    reply: '先观察。'
  })
  assert.equal(engine.beginPlannerRequest(1).accepted, true)
  assert.equal(engine.beginPlannerRequest(2).accepted, true)
  const stale = await engine.applyPlannerResponse(plan, 1)
  assert.equal(stale.action, 'stale')
  assert.equal(stale.applied, false)
  assert.equal(events.some(event => event.type === 'planner_applied'), false)
  const current = await engine.applyPlannerResponse(plan, 2)
  assert.equal(current.action, 'plan')
  assert.equal(events.some(event => event.type === 'planner_applied'), true)
})


test('engine defaults model plans to one-action-at-a-time experiment mode', async () => {
  const engine = createMinecraftBotEngine({ onEvent: () => {} })
  const applied = await engine.applyPlannerResponse(JSON.stringify({
    action: 'plan',
    goal: '试验一个未知的方块放置方法',
    steps: [
      { tool: 'place', item: 'obsidian', x: 4, y: 64, z: 4 },
      { tool: 'place', item: 'obsidian', x: 4, y: 65, z: 4 }
    ],
    reply: ''
  }))
  assert.equal(applied.mode, 'experiment')
  const status = engine.status()
  assert.equal(status.autonomous.mode, 'experiment')
  assert.equal(status.autonomous.remainingSteps, 2)
})

test('out-of-order planner request registration rejects the older arrival', () => {
  const engine = createMinecraftBotEngine({ onEvent: () => {} })
  assert.equal(engine.beginPlannerRequest(2).accepted, true)
  assert.equal(engine.beginPlannerRequest(1).accepted, false)
})
