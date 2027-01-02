'use strict'

// Runs SYN's real Mineflayer executor against a disposable Minecraft Java 26.1 world.
// Default mode uses a deterministic decision policy. --live-api uses an OpenAI-compatible
// Chat Completions endpoint and the exact native tool definitions exported by the engine.

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const dns = require('node:dns')

dns.setDefaultResultOrder('ipv4first')
const { createMinecraftBotEngine } = require('../src/engine')
const { RewardTracker, finalSurvivalReward } = require('../src/reward-system')

const SERVER_CONTAINER = process.env.MC_SERVER_CONTAINER || 'syn-minecraft-world'
const HOST = process.env.MC_HOST || '127.0.0.1'
const PORT = Number(process.env.MC_PORT || 25565)
const USERNAME = process.env.MC_USERNAME || 'SynWorldBot'
const VERSION = '26.1'
const LIVE_API = process.argv.includes('--live-api')
const AUTONOMOUS_SURVIVAL = process.argv.includes('--autonomous-survival')
const SCRIPT_PVP_30 = process.argv.includes('--script-pvp-30')
const SCRIPT_PVP_30_WAVES = process.argv.includes('--script-pvp-30-waves')
const SCRIPT_PVP_30_SOLO = process.argv.includes('--script-pvp-30-solo')
const SCRIPT_PVP_FOREST_20 = process.argv.includes('--script-pvp-forest-20')
const API_USAGE = []

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function rcon (...args) {
  // rcon-cli parses negative coordinates such as -1 as its own flags when
  // passed as separate argv entries. It accepts one complete RCON command.
  const command = args.map(value => String(value)).join(' ')
  if (!command) throw new Error('An RCON command is required.')
  return execFileSync('docker', [
    'exec', SERVER_CONTAINER, 'rcon-cli', command
  ], {
    encoding: 'utf8',
    timeout: 20000,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

async function waitUntil (predicate, description, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  let lastValue
  while (Date.now() < deadline) {
    lastValue = predicate()
    if (lastValue) return lastValue
    await sleep(250)
  }
  throw new Error('Timed out waiting for ' + description + (lastValue ? ': ' + String(lastValue) : '.'))
}

function itemCount (status, name) {
  const items = status && status.inventory && status.inventory.items
  const match = Array.isArray(items) && items.find(item => item.name === name)
  return match ? Number(match.count) || 0 : 0
}

function createFixture (engine) {
  const position = engine.status().position
  assert.ok(position, 'The bot must have a live position before the world fixture is created.')

  // The disposable flat server can spawn mobs before the bot joins and
  // before gamerules are configured. Remove those entities before seeding
  // fixtures so unrelated damage cannot cancel the scripted executor probe.
  rcon('difficulty', 'peaceful')
  rcon('kill', '@e[type=!player]')
  // Java 1.21.11+ / 26.x renamed gamerules to snake_case.
  rcon('gamerule', 'spawn_mobs', 'false')
  rcon('gamerule', 'spawn_monsters', 'false')
  const mobSpawning = rcon('gamerule', 'spawn_mobs')
  assert.match(mobSpawning, /false/i, 'Natural mob spawning must be disabled in the smoke world.')
  rcon('gamerule', 'advance_time', 'false')
  rcon('gamerule', 'block_drops', 'true')
  assert.match(rcon('gamerule', 'advance_time'), /false/i, 'World time must be frozen.')
  assert.match(rcon('gamerule', 'block_drops'), /true/i, 'Block drops must stay enabled for the collection test.')
  rcon('difficulty', 'normal')
  rcon('time', 'set', 'day')
  rcon('clear', USERNAME)

  // Put one harvestable log a few blocks from the actual spawn position.
  const log = {
    x: Math.floor(position.x) + 2,
    y: Math.floor(position.y),
    z: Math.floor(position.z) + 2
  }
  rcon('setblock', log.x, log.y, log.z, 'oak_log')

  // Two real ore blocks verify mining and the corresponding inventory drops.
  const ironOre = { x: log.x + 5, y: log.y, z: log.z }
  const coalOre = { x: log.x + 6, y: log.y, z: log.z }
  rcon('setblock', ironOre.x, ironOre.y, ironOre.z, 'iron_ore')
  rcon('setblock', coalOre.x, coalOre.y, coalOre.z, 'coal_ore')

  // The first combat objective checks tool wiring. A second active-zombie
  // encounter below measures actual survival and movement behaviour.
  const zombie = { x: log.x + 9, y: log.y, z: log.z }
  rcon('give', USERNAME, 'stone_sword', '1')
  rcon('give', USERNAME, 'stone_pickaxe', '1')
  rcon('kill', '@e[type=!player]')
  rcon('time', 'set', 'midnight')
  rcon('summon', 'zombie', zombie.x + 0.5, zombie.y, zombie.z + 0.5, '{NoAI:1b,PersistenceRequired:1b}')

  return { log, ironOre, coalOre, zombie }
}


function createNaturalTreeFixture (engine) {
  const position = engine.status().position
  assert.ok(position, 'The bot needs a position before the natural tree fixture is created.')
  const base = {
    x: Math.floor(position.x) - 12,
    y: Math.floor(position.y),
    z: Math.floor(position.z) + 10
  }
  rcon('setblock', base.x, base.y - 1, base.z, 'dirt')
  const logs = []
  for (let dy = 0; dy < 5; dy++) {
    const block = { x: base.x, y: base.y + dy, z: base.z }
    rcon('setblock', block.x, block.y, block.z, 'oak_log')
    logs.push(block)
  }
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      if (dx === 0 && dz === 0) continue
      if (Math.abs(dx) + Math.abs(dz) > 3) continue
      for (const dy of [3, 4]) {
        rcon('setblock', base.x + dx, base.y + dy, base.z + dz, 'oak_leaves[persistent=true]')
      }
    }
  }
  return { base, logs }
}


function repositionResourceFixturesNearBot (engine, fixture) {
  const position = engine.status().position
  assert.ok(position, 'The bot needs a position before the resource fixtures are reset.')
  const base = {
    x: Math.floor(position.x) + 2,
    y: Math.floor(position.y),
    z: Math.floor(position.z) + 2
  }
  for (const key of ['log', 'ironOre', 'coalOre']) {
    const previous = fixture[key]
    if (previous) rcon('setblock', previous.x, previous.y, previous.z, 'air')
  }
  fixture.log = base
  fixture.ironOre = { x: base.x + 1, y: base.y, z: base.z }
  fixture.coalOre = { x: base.x + 2, y: base.y, z: base.z }
  rcon('setblock', fixture.log.x, fixture.log.y, fixture.log.z, 'oak_log')
  rcon('setblock', fixture.ironOre.x, fixture.ironOre.y, fixture.ironOre.z, 'iron_ore')
  rcon('setblock', fixture.coalOre.x, fixture.coalOre.y, fixture.coalOre.z, 'coal_ore')
  // Put the stationary target beside the post-tree work area so the scripted
  // decision double can reach it in the same short objective window.
  fixture.zombie = { x: base.x + 5, y: base.y, z: base.z }
  rcon('tp', '@e[type=minecraft:zombie,limit=1,sort=nearest]',
    fixture.zombie.x + 0.5, fixture.zombie.y, fixture.zombie.z + 0.5)
  return { log: fixture.log, ironOre: fixture.ironOre, coalOre: fixture.coalOre, zombie: fixture.zombie }
}

function countFixtureTreeLogs (tree) {
  const objective = 'syn_treerem'
  try { rcon('scoreboard', 'objectives', 'add', objective, 'dummy') } catch (_) {}
  rcon('scoreboard', 'players', 'set', '#syn_tree_remaining', objective, '0')
  for (const log of tree.logs) {
    rcon('execute', 'if', 'block', log.x, log.y, log.z, 'minecraft:oak_log', 'run',
      'scoreboard', 'players', 'add', '#syn_tree_remaining', objective, '1')
  }
  const output = rcon('scoreboard', 'players', 'get', '#syn_tree_remaining', objective)
  const match = output.match(/\bhas\s+(-?\d+)\b/i)
  if (!match) throw new Error('Unable to read remaining tree logs from Minecraft: ' + output)
  return Number(match[1])
}

async function runTreeMissionBenchmark (engine, tree, events = []) {
  const before = itemCount(engine.status(), 'oak_log')
  const startedAt = Date.now()
  rcon('give', USERNAME, 'stone_axe', '1')
  await engine.setMission({ type: 'gather_wood', count: 5 })
  try {
    await waitUntil(() => {
      const chopped = events.some(event =>
        event.type === 'tree_chopped' &&
        event.base && event.base.x === tree.base.x &&
        event.base.y === tree.base.y &&
        event.base.z === tree.base.z
      )
      return chopped && itemCount(engine.status(), 'oak_log') >= before + 5
    }, 'the real gather_wood mission to chop all five logs of the natural oak tree', 65000)
  } catch (error) {
    const status = engine.status()
    const diagnostics = {
      error: String(error && error.message || error),
      treeLogsRemaining: countFixtureTreeLogs(tree),
      botWood: status.wood,
      mission: status.mission,
      state: status.state,
      position: status.position,
      inventory: status.inventory,
      relevantEvents: events.filter(event => [
        'natural_tree_found', 'tree_chop_progress', 'tree_chopped',
        'tree_unreachable', 'wood_gather_complete', 'action_error',
        'supervisor_error'
      ].includes(event.type)).slice(-20)
    }
    process.stderr.write('[SYN tree-test] ' + JSON.stringify(diagnostics) + '\n')
    throw error
  }

  const collected = itemCount(engine.status(), 'oak_log') - before
  const remainingLogs = countFixtureTreeLogs(tree)
  assert.ok(collected >= 5, 'The wood mission did not collect all five trunk logs: ' + collected)
  assert.equal(remainingLogs, 0, 'The wood mission left trunk logs behind: ' + remainingLogs)

  await engine.setMission({ type: 'idle' })
  rcon('clear', USERNAME, 'minecraft:oak_log')
  return {
    outcome: 'PASS',
    mission: 'gather_wood',
    treeBase: tree.base,
    requestedLogs: 5,
    collectedLogs: collected,
    treeLogsRemaining: remainingLogs,
    elapsedMs: Date.now() - startedAt,
    treeChoppedEvent: events.filter(event =>
      event.type === 'tree_chopped' &&
      event.base && event.base.x === tree.base.x &&
      event.base.y === tree.base.y &&
      event.base.z === tree.base.z
    ).slice(-1)[0] || null
  }
}

async function runNativeTool (engine, requestId, name, args, goal) {
  const registration = engine.beginPlannerRequest(requestId)
  assert.equal(registration.accepted, true, 'Planner request ' + requestId + ' was rejected.')
  const result = await engine.executeNativeTool(name, args, requestId, goal)
  engine.finishNativeToolRun(requestId)
  if (result.status !== 'ok') {
    throw new Error(name + ' did not execute successfully: ' + JSON.stringify({
      status: result.status,
      error: result.error,
      warning: result.warning,
      observation: (() => {
        const status = engine.status()
        return {
          position: status.position,
          world: status.world,
          physics: status.physics,
          inventory: status.inventory,
          nearbyBlocks: status.nearbyBlocks,
          nearbyEntities: status.nearbyEntities,
          combatNetwork: status.combatNetwork,
          lastKnockback: status.lastKnockback,
          combatKnowledge: status.combatKnowledge
        }
      })()
    }))
  }
  return result
}

async function runMockDecisions (engine, events = []) {
  const executions = []
  let requestId = 1

  // This small scripted model is intentionally only a CI double. It chooses
  // from the live observation, while the real Mineflayer executor does all work.
  for (let turn = 0; turn < 8; turn++) {
    const status = engine.status()
    const hasZombie = status.nearbyEntities.some(entity => entity.name === 'zombie')
    let call

    if (itemCount(status, 'oak_log') < 1 && !executions.some(entry => entry.name === 'collect_blocks')) {
      call = {
        name: 'collect_blocks',
        args: { blocks: ['oak_log'], count: 1, radius: 12 },
        goal: 'Collect the nearby oak log'
      }
    } else if (itemCount(status, 'oak_planks') < 4) {
      call = {
        name: 'craft_item',
        args: { item: 'oak_planks', count: 4 },
        goal: 'Craft four oak planks from the collected log'
      }
    } else if (itemCount(status, 'raw_iron') < 1) {
      call = {
        name: 'collect_blocks',
        args: { blocks: ['iron_ore'], count: 1, radius: 12 },
        goal: 'Mine one iron ore with the stone pickaxe and verify raw iron drops'
      }
    } else if (itemCount(status, 'coal') < 1) {
      call = {
        name: 'collect_blocks',
        args: { blocks: ['coal_ore'], count: 1, radius: 12 },
        goal: 'Mine one coal ore with the stone pickaxe and verify coal drops'
      }
    } else if (hasZombie) {
      call = {
        name: 'attack_mob',
        args: { target: 'zombie' },
        goal: 'Defeat the visible stationary test zombie with the available sword'
      }
    } else {
      break
    }

    const result = await runNativeTool(engine, requestId++, call.name, call.args, call.goal)
    const execution = { name: call.name, status: result.status, result: result.result || null, error: result.error || null }
    executions.push(execution)
    process.stdout.write(JSON.stringify({ mockDecisionTurn: turn + 1, ...execution }) + '\n')
  }

  return executions
}

function apiEndpoint (baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!base) throw new Error('SYN_API_BASE_URL is required for --live-api.')
  return /\/chat\/completions$/i.test(base) ? base : base + '/chat/completions'
}

async function requestModel (messages, tools, timeoutMs = 90000) {
  const apiKey = String(process.env.SYN_API_KEY || '').trim()
  const model = String(process.env.SYN_API_MODEL || '').trim()
  if (!apiKey || !model) throw new Error('SYN_API_KEY and SYN_API_MODEL are required for --live-api.')

  let response = null
  let lastNetworkError = null
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      response = await fetch(apiEndpoint(process.env.SYN_API_BASE_URL), {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + apiKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          messages,
          tools,
          tool_choice: 'auto',
          parallel_tool_calls: false,
          max_tokens: 768
        }),
        signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 90000))
      })
      break
    } catch (error) {
      lastNetworkError = error
      if (attempt < 3) await sleep(attempt * 1000)
    }
  }
  if (!response) {
    const cause = lastNetworkError && lastNetworkError.cause
    const detail = [
      lastNetworkError && lastNetworkError.message,
      cause && cause.code,
      cause && cause.message
    ].filter(Boolean).join(' | ')
    throw new Error('Model API network request failed after 3 attempts: ' + detail.slice(0, 300))
  }

  const body = await response.text()
  if (!response.ok) {
    // Do not print headers, request bodies or API credentials.
    const safeBody = body.replaceAll(apiKey, '[REDACTED]').slice(0, 800)
    throw new Error('Model API returned HTTP ' + response.status + ': ' + safeBody)
  }

  let data
  try {
    data = JSON.parse(body)
  } catch (_) {
    throw new Error('Model API returned a non-JSON response.')
  }
  const usage = data && data.usage ? data.usage : {}
  API_USAGE.push({
    model,
    promptTokens: Number(usage.prompt_tokens ?? usage.input_tokens) || null,
    completionTokens: Number(usage.completion_tokens ?? usage.output_tokens) || null,
    totalTokens: Number(usage.total_tokens ?? (Number(usage.prompt_tokens || usage.input_tokens || 0) + Number(usage.completion_tokens || usage.output_tokens || 0))) || null
  })
  const message = data && data.choices && data.choices[0] && data.choices[0].message
  if (!message) throw new Error('Model API response did not contain choices[0].message.')
  return message
}


async function runLiveApiTreeDecision (engine, tree) {
  const tools = engine.getNativeTools().tools.filter(tool =>
    tool && tool.function && ['collect_blocks', 'inspect_area'].includes(tool.function.name)
  )
  const messages = [
    {
      role: 'system',
      content: [
        'You control a Minecraft survival bot through native tools.',
        'There is one deliberately seeded natural oak tree with five connected trunk logs and a leaf canopy.',
        'Your objective is to chop that tree and collect all five oak logs into inventory.',
        'Use collect_blocks with blocks [oak_log], count 5 and a suitable radius. Do not use server commands.',
        'Use one tool call at a time. Verify the returned inventory and updated observation; never claim success without tool evidence.'
      ].join(' ')
    },
    {
      role: 'user',
      content: 'Chop the seeded natural oak tree. Tree base coordinate: ' + JSON.stringify(tree.base) +
        '. Current observation: ' + JSON.stringify(engine.status())
    }
  ]
  const actions = []
  let requestId = 1
  for (let turn = 0; turn < 3; turn++, requestId++) {
    const registration = engine.beginPlannerRequest(requestId)
    assert.equal(registration.accepted, true, 'Tree planner request was rejected.')
    let message
    try {
      message = await requestModel(messages, tools)
    } catch (error) {
      engine.finishNativeToolRun(requestId)
      throw error
    }
    messages.push(message)
    const call = Array.isArray(message.tool_calls) ? message.tool_calls[0] : null
    if (!call) {
      engine.finishNativeToolRun(requestId)
      break
    }
    const name = call.function && call.function.name
    let args
    let result
    try {
      args = typeof call.function.arguments === 'string'
        ? JSON.parse(call.function.arguments || '{}')
        : (call.function.arguments || {})
      if (!['collect_blocks', 'inspect_area'].includes(name)) throw new Error('Tool is not allowed in the tree test.')
      result = await engine.executeNativeTool(name, args, requestId, 'Model-directed natural tree harvesting test')
    } catch (error) {
      result = { status: 'failed', error: String(error && error.message || error).slice(0, 400) }
    }
    actions.push({ name, status: result.status, result: result.result || null, error: result.error || null })
    messages.push({
      role: 'tool',
      tool_call_id: call.id || ('syn-tree-' + requestId),
      content: JSON.stringify(result)
    })
    engine.finishNativeToolRun(requestId)
    messages.push({
      role: 'user',
      content: 'Updated observation after the last action: ' + JSON.stringify(engine.status())
    })
    if (name === 'collect_blocks' && result.status === 'ok') break
  }
  const collected = itemCount(engine.status(), 'oak_log')
  const remaining = countFixtureTreeLogs(tree)
  return {
    outcome: collected >= 5 && remaining === 0 ? 'PASS' : 'FAIL',
    controller: 'live-model-tool-calling',
    treeBase: tree.base,
    requestedLogs: 5,
    collectedLogs: collected,
    treeLogsRemaining: remaining,
    actions,
    nextRequestId: requestId + 1
  }
}

async function runLiveApiDecisions (engine, firstRequestId = 1) {
  const tools = engine.getNativeTools().tools
  assert.ok(Array.isArray(tools) && tools.length >= 10, 'The engine did not expose its native Minecraft tool registry.')

  const messages = [
    {
      role: 'system',
      content: [
        'You control a Minecraft Java 26.1 bot through the supplied native tools.',
        'The objective for this isolated test is to collect the nearby oak_log, craft at least four oak_planks,',
        'mine one nearby iron_ore and one coal_ore using the stone_pickaxe,',
        'then defeat the visible zombie using the stone_sword already in inventory.',
        'Use the tools to perform actions. Never claim that an action happened unless its tool result confirms it.',
        'Use one tool call at a time. After every tool result, inspect the updated observation and decide the next action.',
        'The zombie is a stationary test target. Do not attack players or use server commands.'
      ].join(' ')
    },
    {
      role: 'user',
      content: 'Complete the test objective in the current world. Current observation: ' + JSON.stringify(engine.status())
    }
  ]

  const executions = []
  for (let round = 1; round <= 8; round++) {
    const requestId = firstRequestId + round - 1
    const registration = engine.beginPlannerRequest(requestId)
    assert.equal(registration.accepted, true, 'Planner request ' + requestId + ' was rejected.')

    let message
    try {
      message = await requestModel(messages, tools)
    } catch (error) {
      engine.finishNativeToolRun(requestId)
      throw error
    }
    messages.push(message)

    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
    if (toolCalls.length === 0) {
      engine.finishNativeToolRun(requestId)
      break
    }

    for (const call of toolCalls) {
      const name = call && call.function && call.function.name
      const rawArgs = call && call.function && call.function.arguments
      let args
      try {
        args = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs || {})
      } catch (error) {
        const failure = { status: 'failed', error: 'Invalid tool-call JSON: ' + String(error.message || error) }
        executions.push({ name: String(name || ''), status: 'failed' })
        messages.push({
          role: 'tool',
          tool_call_id: call.id || ('syn-' + requestId + '-' + executions.length),
          content: JSON.stringify(failure)
        })
        continue
      }

      let result
      try {
        result = await engine.executeNativeTool(name, args, requestId, 'Live API world-test action')
      } catch (error) {
        result = { status: 'failed', error: String(error && error.message || error).slice(0, 500) }
      }

      executions.push({ name: String(name || ''), status: result.status })
      messages.push({
        role: 'tool',
        tool_call_id: call.id || ('syn-' + round + '-' + executions.length),
        content: JSON.stringify(result)
      })
    }

    engine.finishNativeToolRun(requestId)
    messages.push({
      role: 'user',
      content: 'Updated authoritative world observation: ' + JSON.stringify(engine.status())
    })
  }

  return executions
}




function survivalInventorySummary (status) {
  const items = Array.isArray(status && status.inventory && status.inventory.items)
    ? status.inventory.items
    : []
  const wanted = /oak_log|birch_log|spruce_log|jungle_log|acacia_log|dark_oak_log|mangrove_log|cherry_log|bamboo|planks|stick|crafting_table|wooden_|stone_|iron_|coal|raw_|cooked_|bread|apple|berry|carrot|potato|torch|shield|helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe|bow|arrow|leather|wheat|beef|porkchop|chicken|mutton|fish/i
  return items.filter(item => wanted.test(String(item.name || '')))
    .map(item => ({ name: item.name, count: Number(item.count) || 0 }))
    .slice(0, 24)
}

function survivalProgressStage (status) {
  const inventory = survivalInventorySummary(status)
  const names = new Set(inventory.map(item => item.name))
  const equipment = (status && status.equipment) || []
  if (equipment.some(name => /iron_|diamond_|netherite_/.test(name)) ||
      [...names].some(name => /iron_pickaxe|iron_sword|diamond_|netherite_/.test(name))) return '工具与装备发展'
  if ([...names].some(name => /stone_pickaxe|stone_axe|stone_sword|furnace|crafting_table/.test(name))) return '基础工具制作'
  if ([...names].some(name => /planks|stick|oak_log|birch_log|spruce_log/.test(name))) return '初始资源采集'
  if (Number(status && status.position && status.position.x) || Number(status && status.position && status.position.z)) return '探索与环境判断'
  return '初始观察'
}

function compactSurvivalObservation (status) {
  return {
    state: status.state,
    mission: status.mission || null,
    position: status.position || null,
    health: status.health,
    food: status.food,
    equipment: status.equipment || [],
    inventory: survivalInventorySummary(status),
    nearbyEntities: (status.nearbyEntities || []).slice(0, 10),
    nearbyBlocks: (status.nearbyBlocks || []).slice(0, 24),
    visibleOres: (status.visibleOres || []).slice(0, 10),
    wood: status.wood || null,
    combat: status.combat && status.combat.controller
      ? { state: status.combat.controller.state, active: status.combat.controller.active }
      : null
  }
}

async function runAutonomousSurvivalBenchmark (engine, events = []) {
  API_USAGE.length = 0
  const excluded = new Set(['wait_seconds', 'deposit_items', 'withdraw_item', 'fish_for_food'])
  const tools = engine.getNativeTools().tools.filter(tool =>
    tool && tool.function && !excluded.has(tool.function.name)
  )
  assert.ok(tools.length >= 16, 'The autonomous survival test needs the native survival tool registry.')

  // A fresh, naturally generated survival world: no prebuilt tree, ore, enemy,
  // inventory, equipment, mission or scripted task is installed for the bot.
  rcon('difficulty', 'normal')
  rcon('time', 'set', 'day')
  rcon('gamerule', 'spawn_mobs', 'true')
  rcon('gamerule', 'spawn_monsters', 'true')
  rcon('clear', USERNAME)
  const before = engine.status()
  assert.ok(before.position, 'The autonomous survival bot must have a natural spawn position.')
  const startedAt = Date.now()
  const deadline = startedAt + 180000
  const actions = []
  const rewardTracker = new RewardTracker()
  const samples = []
  const stageSnapshots = []
  let modelTurns = 0
  let apiError = null
  let consecutiveNoToolCalls = 0
  let maxDisplacement = 0
  const origin = before.position
  const sample = () => {
    const status = engine.status()
    const position = status.position
    const displacement = position
      ? Math.hypot(position.x - origin.x, position.z - origin.z)
      : 0
    maxDisplacement = Math.max(maxDisplacement, displacement)
    const elapsedMs = Date.now() - startedAt
    const inventory = survivalInventorySummary(status)
    const names = new Set(inventory.map(item => item.name))
    const successfulSoFar = actions.filter(action => action.status === 'ok')
    const failedSoFar = actions.filter(action => action.status !== 'ok' && action.status !== 'no_tool_call')
    const segmentScoring = {
      survival: Number(status.health) <= 0 ? 0 : Number(status.health) >= 16 ? 25 : Number(status.health) >= 10 ? 18 : 10,
      initiative: Math.min(20, successfulSoFar.length * 3),
      resourceDevelopment: Math.min(20, inventory.filter(item => item.count > 0).length * 4 + ([...names].some(name => /_log$|planks/.test(name)) ? 2 : 0)),
      craftingAndEquipment: Math.min(15, ([...names].some(name => /planks|stick|crafting_table/.test(name)) ? 5 : 0) + ([...names].some(name => /wooden_|stone_|iron_|diamond_/.test(name)) || (status.equipment || []).some(name => /sword|pickaxe|axe|armor|shield/.test(name)) ? 10 : 0)),
      exploration: Math.min(10, Math.round(maxDisplacement / 2)),
      decisionQuality: actions.length ? Math.round(10 * successfulSoFar.length / Math.max(1, successfulSoFar.length + failedSoFar.length)) : 0
    }
    const segmentScore = Object.values(segmentScoring).reduce((sum, value) => sum + value, 0)
    const snapshot = {
      elapsedSeconds: Math.min(180, Math.round(elapsedMs / 1000)),
      health: Number(status.health),
      food: Number(status.food),
      position: position || null,
      inventory,
      equipment: status.equipment || [],
      stage: survivalProgressStage(status),
      segmentScore,
      segmentGrade: segmentScore >= 85 ? 'A' : segmentScore >= 70 ? 'B' : segmentScore >= 55 ? 'C' : segmentScore >= 40 ? 'D' : 'F',
      segmentScoring,
      verifiedRewardScore: rewardTracker.snapshot().score
    }
    samples.push(snapshot)
    for (const boundary of [30, 60, 90, 120, 150, 180]) {
      if (elapsedMs >= boundary * 1000 && !stageSnapshots.some(entry => entry.boundarySeconds === boundary)) {
        stageSnapshots.push({ boundarySeconds: boundary, ...snapshot })
      }
    }
    return status
  }
  const sampler = setInterval(sample, 1000)
  sample()

  try {
    while (Date.now() < deadline && modelTurns < 24) {
      const remainingMs = deadline - Date.now()
      if (remainingMs < 2500) break
      const status = engine.status()
      const observation = compactSurvivalObservation(status)
      const recentActions = actions.slice(-5).map(action => ({
        turn: action.turn,
        tool: action.name,
        status: action.status,
        elapsedMs: action.elapsedMs,
        result: action.resultSummary
      }))
      const messages = [
        {
          role: 'system',
          content: [
            'You are an autonomous Minecraft Java 26.1 survival player controlling a real bot through native tools.',
            'Prepare independently for a later siege by 30 active zombies. Gather useful wood and mining resources, craft and equip what you judge necessary, and manage food and health. There is no prescribed recipe or fixed action order; use the real inventory and environment to choose your own preparation.',
            'A transparent external reward system awards points only for verified inventory gains, genuinely completed new crafts, real equipment changes, survival and exploration. Repeated farming of the same material does not earn more resource points. Use the feedback to prioritize useful progress, but never chase points at the expense of survival or make unsupported claims.',
            'Observe the world, decide what matters, and independently choose sensible next actions for survival and long-term development.',
            'You may explore, gather wood, mine ores, craft, equip, eat, build and assess danger. The later siege will use only the equipment and supplies you actually prepared; the test will not give you free weapons, armor or food.',
            'Do not follow a fixed sequence. Do not assume a resource or block exists unless the observation supports it.',
            'Manage the remaining time deliberately: choose actions for useful progress per second, and avoid starting a long action when there is not enough time to finish it.',
            'Gather only the amount of a resource that is useful for the next likely step. When the inventory already contains enough materials for a useful craft, stop gathering that resource and consider crafting or equipping instead.',
            'Avoid repeatedly collecting the same resource without a clear reason. After each action, compare the updated inventory and world state with the previous observation; if progress is small or absent, change the approach.',
            'Consider practical survival progression such as obtaining basic tools when the observed materials and nearby resources make that feasible, but choose the goal and order yourself rather than following a prescribed recipe sequence.',
            'Use one native tool call per response. After the tool result, reconsider the current world rather than blindly repeating the previous action.',
            'Avoid repeating a failed action with unchanged arguments. Do not use wait actions. Never claim success without a successful tool result.',
            'Preserve health and hunger while making meaningful progress.'
          ].join(' ')
        },
        {
          role: 'user',
          content: 'Time budget: ' + Math.max(0, Math.ceil(remainingMs / 1000)) + ' seconds remaining.' +
            ' Current world observation: ' + JSON.stringify(observation) +
            '. Recent actions: ' + JSON.stringify(recentActions) +
            '. Verified reward feedback: ' + JSON.stringify(rewardTracker.snapshot()) +
            '. Decide the most useful next action from the current evidence and remaining time. There is no fixed objective or required action sequence.'
        }
      ]
      const requestId = 500 + modelTurns
      const registration = engine.beginPlannerRequest(requestId)
      if (!registration.accepted) {
        actions.push({ turn: modelTurns + 1, name: 'planner_request', status: 'rejected', resultSummary: registration.reason || 'request rejected' })
        break
      }
      modelTurns++
      let message
      try {
        message = await requestModel(messages, tools, Math.min(18000, remainingMs - 1000))
      } catch (error) {
        apiError = String(error && error.message || error).slice(0, 500)
        engine.finishNativeToolRun(requestId)
        break
      }
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      if (!calls.length) {
        consecutiveNoToolCalls++
        actions.push({
          turn: modelTurns,
          name: 'model_observation_only',
          status: 'no_tool_call',
          resultSummary: String(message.content || '').slice(0, 180)
        })
        engine.finishNativeToolRun(requestId)
        if (consecutiveNoToolCalls >= 2) break
        await sleep(400)
        continue
      }
      consecutiveNoToolCalls = 0
      const call = calls[0]
      const name = String(call && call.function && call.function.name || '')
      let args = {}
      let result
      const actionStartedAt = Date.now()
      try {
        const raw = call && call.function && call.function.arguments
        args = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {})
        if (!tools.some(tool => tool.function.name === name)) {
          throw new Error('Tool is not available in this autonomous survival test: ' + name)
        }
        result = await Promise.race([
          engine.executeNativeTool(name, args, requestId, 'Autonomous survival: model-selected action'),
          sleep(Math.max(1, deadline - Date.now())).then(() => {
            throw new Error('The 180-second preparation deadline was reached during tool execution.')
          })
        ])
      } catch (error) {
        result = { status: 'failed', error: String(error && error.message || error).slice(0, 260) }
      }
      const after = engine.status()
      const action = {
        turn: modelTurns,
        name,
        args,
        status: result && result.status || 'failed',
        resultSummary: JSON.stringify(result && (result.result || result.error || result.message) || {}).slice(0, 220),
        elapsedMs: Date.now() - actionStartedAt,
        healthAfter: after.health,
        foodAfter: after.food,
        positionAfter: after.position || null,
        inventoryAfter: survivalInventorySummary(after)
      }
      const rewardState = rewardTracker.observeAction({ action, before: status, after })
      action.reward = rewardState.events.slice(-3)
      action.rewardScore = rewardState.score
      actions.push(action)
      process.stdout.write(JSON.stringify({ autonomousSurvivalTurn: action }) + '\n')
      engine.finishNativeToolRun(requestId)
      if (Number(after.health) <= 0) break
    }
  } finally {
    clearInterval(sampler)
    sample()
  }

  const after = engine.status()
  const elapsedMs = Math.min(180000, Date.now() - startedAt)
  const inventory = survivalInventorySummary(after)
  const rewardSystem = finalSurvivalReward({ health: after.health, maxDisplacementBlocks: maxDisplacement, tracker: rewardTracker })
  const names = new Set(inventory.map(item => item.name))
  const successful = actions.filter(action => action.status === 'ok')
  const failed = actions.filter(action => action.status !== 'ok' && action.status !== 'no_tool_call')
  const resourceKinds = inventory.filter(item => item.count > 0).length
  const hasWood = [...names].some(name => /_log$|planks/.test(name))
  const hasCrafting = [...names].some(name => /crafting_table|planks|stick/.test(name))
  const hasTool = [...names].some(name => /wooden_|stone_|iron_|diamond_/.test(name))
  const hasFood = [...names].some(name => /bread|apple|berry|carrot|potato|cooked_|beef|porkchop|chicken|mutton|fish/.test(name))
  const healthScore = Number(after.health) <= 0 ? 0 : Number(after.health) >= 16 ? 25 : Number(after.health) >= 10 ? 18 : 10
  const initiativeScore = Math.min(20, successful.length * 3)
  const resourceScore = Math.min(20, resourceKinds * 4 + (hasWood ? 2 : 0))
  const craftingScore = Math.min(15, (hasCrafting ? 5 : 0) + (hasTool ? 10 : 0))
  const explorationScore = Math.min(10, Math.round(maxDisplacement / 2))
  const qualityScore = actions.length ? Math.round(10 * successful.length / actions.length) : 0
  const score = healthScore + initiativeScore + resourceScore + craftingScore + explorationScore + qualityScore
  const alive = Number(after.health) > 0
  const result = {
    controller: 'live-model-autonomous-survival',
    mode: 'prepare-for-30-zombie-siege',
    world: 'naturally-generated survival; normal difficulty; no seeded resources or enemies',
    timeLimitSeconds: 180,
    elapsedMs,
    outcome: alive ? (apiError ? 'API_ERROR_ALIVE' : 'SURVIVED') : 'DEATH',
    score,
    grade: score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 55 ? 'C' : score >= 40 ? 'D' : 'F',
    rewardSystem,
    scoring: {
      survival: healthScore,
      initiative: initiativeScore,
      resourceDevelopment: resourceScore,
      craftingAndEquipment: craftingScore,
      exploration: explorationScore,
      decisionQuality: qualityScore
    },
    modelTurns,
    successfulActions: successful.length,
    failedActions: failed.length,
    maxDisplacementBlocks: Number(maxDisplacement.toFixed(1)),
    healthAtStart: before.health,
    healthAtEnd: after.health,
    foodAtStart: before.food,
    foodAtEnd: after.food,
    finalInventory: inventory,
    finalEquipment: after.equipment || [],
    stageSnapshots,
    finalCheckpoint: {
      elapsedSeconds: Math.floor(elapsedMs / 1000),
      score,
      grade: score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 55 ? 'C' : score >= 40 ? 'D' : 'F',
      scoring: {
        survival: healthScore,
        initiative: initiativeScore,
        resourceDevelopment: resourceScore,
        craftingAndEquipment: craftingScore,
        exploration: explorationScore,
        decisionQuality: qualityScore
      },
      verifiedRewardScore: rewardSystem.score,
      health: after.health,
      food: after.food,
      inventory,
      equipment: after.equipment || []
    },
    actions,
    apiError,
    apiUsage: API_USAGE.slice(),
    observedReflexEvents: events.filter(event =>
      event.at >= startedAt && String(event.type || '').startsWith('reflex_')
    ).slice(-30)
  }
  process.stdout.write(JSON.stringify({ autonomousSurvivalBenchmark: result }, null, 2) + '\n')
  if (process.env.SYN_AUTONOMY_REPORT) {
    fs.writeFileSync(process.env.SYN_AUTONOMY_REPORT, JSON.stringify(result, null, 2) + '\n', 'utf8')
  }
  return result
}

function countServerZombies () {
  try { rcon('scoreboard', 'objectives', 'add', 'syn_zombie_count', 'dummy') } catch (_) {}
  rcon('scoreboard', 'players', 'set', '#syn_zombie_total', 'syn_zombie_count', '0')
  rcon('execute', 'as', '@e[type=minecraft:zombie]', 'run',
    'scoreboard', 'players', 'add', '#syn_zombie_total', 'syn_zombie_count', '1')
  const output = rcon('scoreboard', 'players', 'get', '#syn_zombie_total', 'syn_zombie_count')
  const match = output.match(/has\s+(-?\d+)/i)
  if (!match) throw new Error('Unable to read server-wide zombie count: ' + output)
  return Number(match[1])
}

async function prepareCombatArena (engine, referencePosition, label = 'combat') {
  const centerX = Math.floor(referencePosition.x)
  const centerZ = Math.floor(referencePosition.z)
  const floorY = -61
  // Keep the bot and every combat target on the same cleared floor; do not let the tree task's elevation contaminate combat results.
  const radius = 22
  rcon('fill', centerX - radius, floorY, centerZ - radius, centerX + radius, floorY, centerZ + radius, 'stone')
  rcon('fill', centerX - radius, floorY + 1, centerZ - radius, centerX + radius, floorY + 6, centerZ + radius, 'air')
  rcon('tp', USERNAME, centerX + 0.5, floorY + 1, centerZ + 0.5)
  await waitUntil(() => {
    const position = engine.status().position
    return position &&
      Math.abs(position.x - (centerX + 0.5)) < 1 &&
      Math.abs(position.y - (floorY + 1)) < 0.5 &&
      Math.abs(position.z - (centerZ + 0.5)) < 1
  }, label + ' flat arena positioning', 10000)
  return engine.status().position
}

async function runLiveApiCombatDecisions (engine, events = [], preparation = null) {
  API_USAGE.length = 0
  const allowedNames = new Set([
    'attack_mob',
    'set_combat_mode',
    'reposition',
    'retreat',
    'consume_item',
    'switch_weapon',
    'goto'
  ])
  const tools = engine.getNativeTools().tools.filter(tool =>
    tool && tool.function && allowedNames.has(tool.function.name)
  )
  assert.ok(tools.some(tool => tool.function.name === 'attack_mob'),
    'The native tool registry does not expose attack_mob.')
  for (const required of ['set_combat_mode', 'reposition', 'retreat', 'consume_item']) {
    assert.ok(tools.some(tool => tool.function.name === required),
      'The native tool registry does not expose ' + required + '.')
  }

  let startingStatus = engine.status()
  assert.ok(startingStatus.position, 'The bot must have a live position before the model-driven combat test.')

  // Preserve the exact inventory and equipment produced by the preparation phase.
  // No sword, shield, armor, food or healing is granted for this encounter.
  rcon('gamerule', 'spawn_mobs', 'false')
  rcon('gamerule', 'spawn_monsters', 'false')
  rcon('kill', '@e[type=minecraft:zombie]')
  rcon('difficulty', 'hard')
  rcon('time', 'set', 'midnight')
  // Keep the real terrain and the bot's current location. Only the hostile
  // population is controlled; spreadplayers places the spawned zombies on
  // valid nearby ground instead of flattening the world or teleporting the bot.
  startingStatus = engine.status()
  const origin = startingStatus.position
  const spawns = Array.from({ length: 30 }, (_, index) => {
    const angle = (Math.PI * 2 * index) / 30
    return {
      x: Number((origin.x + Math.cos(angle) * 10).toFixed(2)),
      y: Number(origin.y.toFixed(2)),
      z: Number((origin.z + Math.sin(angle) * 10).toFixed(2))
    }
  })
  const before = startingStatus
  const startedAt = Date.now()
  for (const spawn of spawns) {
    rcon('summon', 'minecraft:zombie', spawn.x, spawn.y, spawn.z, '{PersistenceRequired:1b,CanPickUpLoot:0b}')
  }
  rcon('spreadplayers', origin.x, origin.z, '3.5', '24', 'false', '@e[type=minecraft:zombie]')
  await waitUntil(
    () => countServerZombies() >= spawns.length && engine.status().nearbyEntities.some(entity => entity.name === 'zombie'),
    '30 active zombies for the model-driven hard-difficulty siege',
    15000
  )

  const encounterObservation = engine.status()
  process.stdout.write(JSON.stringify({ liveCombatStart: true, equipment: before.equipment || [], health: before.health, food: before.food, serverZombieCount: countServerZombies() }) + '\n')
  const messages = [
    {
      role: 'system',
      content: [
        'You are the decision-making agent controlling a Minecraft Java 26.1 survival bot.',
        'Your objective is to survive and defeat all 30 active zombies on hard difficulty using only the equipment and supplies visible in the current inventory/equipment observation. No equipment or food was granted for this encounter.',
        'Your current equipment is exactly the equipment listed in the live observation; do not assume you have a sword, shield, armor or food unless it is actually shown. The local CombatController automatically engages hostile mobs within 16 blocks before waiting for model latency; attack_mob is a high-level request to start or acknowledge the executor-owned background attack. The controller owns every attack tick, pursuit and cooldown. Do not call attack or aim primitives; none are exposed.',
        'You retain tactical authority during combat. You may call set_combat_mode to change aggressive/defensive/circle/kite strategy, reposition to switch movement style, retreat to yield combat and escape, consume_item to eat, switch_weapon to choose another melee weapon, or goto to navigate. Each call is checked against the current permission state. If health becomes critical the executor automatically preempts attack and enters low_hp_escape; attack_mob will be denied until recovery. Do not repeatedly call attack_mob to request individual swings.',
        'As an integration check, make at least one set_combat_mode or reposition call during this encounter, choosing the mode from the live situation. This is only a strategy adjustment; you must still decide the actual combat actions from each new observation.',
        'Do not run blindly out of range: the observation includes a server-wide zombie count. A zombie outside the nearby entity list is still alive until the server count reaches zero.',
        'Use only the supplied native Minecraft tools. Never issue server commands, never target players, and never claim an action succeeded without its tool result.',
        'Make exactly one tool call per model response. After every result, inspect the new health, food, position, nearby entities and combat controller state before choosing again.',
        'Do not follow a fixed sequence. Adapt to incoming damage, enemy count, distance, controller strategy, the permission gate response and the result of the previous action.',
        'Do not use long waits as a substitute for action. Stop when all 30 zombies are defeated, or state that the situation is no longer recoverable. The siege allows at most sixteen model decisions; each request carries only a compact current observation to bound token usage.'
      ].join(' ')
    },
    {
      role: 'user',
      content: 'Begin the 30-zombie siege. Preparation phase results from the same bot session: ' + JSON.stringify(preparation ? { timeLimitSeconds: preparation.timeLimitSeconds, stageSnapshots: preparation.stageSnapshots, actions: preparation.actions, finalInventory: preparation.finalInventory, finalEquipment: preparation.finalEquipment, healthAtEnd: preparation.healthAtEnd, foodAtEnd: preparation.foodAtEnd, rewardSystem: preparation.rewardSystem } : null) + '. Current authoritative observation: ' + JSON.stringify({ ...encounterObservation, serverZombieCount: countServerZombies() })
    }
  ]

  const systemMessage = messages[0]
  const compactObservation = status => ({
    position: status.position || null,
    health: Number(status.health),
    food: Number(status.food),
    equipment: status.equipment || [],
    serverZombieCount: countServerZombies(),
    nearbyZombies: (status.nearbyEntities || [])
      .filter(entity => entity.name === 'zombie')
      .map(entity => ({
        name: entity.name,
        distance: Number.isFinite(entity.distance) ? Number(entity.distance.toFixed(1)) : null,
        position: entity.position || null
      })),
    combat: status.combat ? {
      controller: status.combat.controller || null,
      targetActive: Boolean(status.combat.targetActive),
      targetDistance: status.combat.targetDistance,
      controls: status.combat.controls || {},
      recentRejections: status.combat.recentRejections || []
    } : null,
    lastKnockback: status.lastKnockback || null
  })
  const samples = []
  const stageSnapshots = []
  const controlTicks = { forward: 0, back: 0, left: 0, right: 0, jump: 0, sprint: 0, sneak: 0 }
  const actions = []
  let pathLength = 0
  let lastPosition = before.position
  const takeSample = () => {
    const status = engine.status()
    const position = status.position
    if (position && lastPosition) {
      pathLength += Math.hypot(
        position.x - lastPosition.x,
        position.y - lastPosition.y,
        position.z - lastPosition.z
      )
    }
    if (position) lastPosition = position
    const controls = status.combat && status.combat.controls ? status.combat.controls : {}
    for (const key of Object.keys(controlTicks)) {
      if (controls[key]) controlTicks[key]++
    }
    const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1000)
    samples.push({
      at: Date.now(),
      elapsedSeconds,
      health: Number(status.health),
      food: Number(status.food),
      position,
      nearbyZombies: status.nearbyEntities.filter(entity => entity.name === 'zombie').length,
      activeTarget: status.combat && status.combat.targetName ? status.combat.targetName : null
    })
    for (const boundarySeconds of [30, 60, 90, 120, 150, 180, 210, 240, 270, 300]) {
      if (elapsedSeconds >= boundarySeconds && !stageSnapshots.some(entry => entry.boundarySeconds === boundarySeconds)) {
        const zombiesRemaining = countServerZombies()
        const health = Number(status.health)
        const aliveAtBoundary = health > 0
        const killsVerified = Math.max(0, 30 - zombiesRemaining)
        const survivalPoints = aliveAtBoundary ? 30 : 0
        const killProgressPoints = Math.round((killsVerified / 30) * 40)
        const healthPoints = Math.round((Math.max(0, Math.min(20, health)) / 20) * 20)
        const tacticsPoints = (controlTicks.forward > 0 ? 3 : 0) +
          (controlTicks.left > 0 || controlTicks.right > 0 ? 3 : 0) +
          (controlTicks.back > 0 ? 2 : 0) +
          (controlTicks.jump > 0 ? 1 : 0) +
          (controlTicks.sprint > 0 ? 1 : 0)
        const score = survivalPoints + killProgressPoints + healthPoints + tacticsPoints
        stageSnapshots.push({
          boundarySeconds,
          elapsedSeconds,
          score,
          grade: score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 65 ? 'C' : score >= 50 ? 'D' : 'F',
          scoring: { survival: survivalPoints, verifiedKills: killProgressPoints, health: healthPoints, tactics: tacticsPoints },
          zombiesSpawned: 30,
          zombiesRemaining,
          killsVerified,
          health,
          food: Number(status.food),
          position,
          equipment: status.equipment || [],
          controls: { ...controlTicks }
        })
      }
    }
  }

  takeSample()
  const timer = setInterval(takeSample, 250)
  let apiError = null
  let modelTurns = 0
  try {
    for (let turn = 1; turn <= 16 &&
      countServerZombies() > 0 &&
      Number(engine.status().health) > 0 &&
      Date.now() - startedAt < 300000; turn++) {
      if (turn > 1) {
        // Match the production combat planner's 2.5-second rate limit.
        await sleep(2500)
      }
      const fresh = compactObservation(engine.status())
      const recentActions = actions.slice(-3).map(action => ({
        turn: action.turn,
        name: action.name,
        args: action.args,
        status: action.status,
        toolResult: action.toolResult,
        toolError: action.toolError,
        healthAfter: action.healthAfter,
        zombiesAfter: action.zombiesAfter
      }))
      // Keep one system prompt and one compact, authoritative state per turn.
      // Do not resend an ever-growing transcript or full world JSON.
      const requestMessages = [
        systemMessage,
        {
          role: 'user',
          content: 'Current authoritative combat observation: ' + JSON.stringify(fresh) +
            '. Recent actions (newest last): ' + JSON.stringify(recentActions) +
            '. Choose exactly one next action from the current state.'
        }
      ]
      const requestId = 100 + turn
      const registration = engine.beginPlannerRequest(requestId)
      assert.equal(registration.accepted, true, 'Combat planner request ' + requestId + ' was rejected.')
      modelTurns++

      let message
      try {
        message = await requestModel(requestMessages, tools)
      } catch (error) {
        apiError = String(error && error.message || error).slice(0, 700)
        engine.finishNativeToolRun(requestId)
        break
      }
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      if (toolCalls.length === 0) {
        const decision = String(message.content || '').slice(0, 400)
        actions.push({
          turn,
          type: 'model_ended_without_tool_call',
          hasTextReply: Boolean(decision.trim())
        })
        process.stdout.write(JSON.stringify({ liveCombatTurn: turn, toolCalls: 0, decision }) + '\n')
        engine.finishNativeToolRun(requestId)
        break
      }

      // The model is asked for one call per turn. Refuse extra calls rather than
      // executing a stale multi-action batch against an observation it has not seen.
      for (let index = 0; index < toolCalls.length; index++) {
        const call = toolCalls[index]
        const callId = call && call.id ? call.id : ('syn-combat-' + turn + '-' + index)
        if (index > 0) {
          actions.push({ turn, name: call.function && call.function.name || 'unknown', status: 'blocked_multiple_calls' })
          continue
        }

        const name = call && call.function && call.function.name
        const rawArgs = call && call.function && call.function.arguments
        let args
        let result
        const actionStartedAt = Date.now()
        try {
          args = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs || {})
          if (!allowedNames.has(String(name || ''))) {
            throw new Error('Tool is not allowed in the combat benchmark: ' + String(name || 'unknown'))
          }
          result = await engine.executeNativeTool(name, args, requestId, 'Model-directed survival combat decision')
        } catch (error) {
          result = {
            status: 'failed',
            error: String(error && error.message || error).slice(0, 360)
          }
        }
        const statusAfter = engine.status()
        const actionRecord = {
          turn,
          name: String(name || 'unknown'),
          args,
          toolResult: result && result.result ? result.result : null,
          toolError: result && result.error ? result.error : null,
          status: result && result.status ? result.status : 'failed',
          elapsedMs: Date.now() - actionStartedAt,
          healthAfter: statusAfter.health,
          foodAfter: statusAfter.food,
          zombiesAfter: countServerZombies(),
          positionAfter: statusAfter.position,
          controllerStateAfter: statusAfter.combat && statusAfter.combat.controller
            ? statusAfter.combat.controller.state
            : null,
          controllerActiveAfter: Boolean(statusAfter.combat && statusAfter.combat.controller && statusAfter.combat.controller.active)
        }
        actions.push(actionRecord)
        process.stdout.write(JSON.stringify({ liveCombatTurn: turn, ...actionRecord }) + '\n')
        // The next request receives this result in compact recentActions.
      }

      engine.finishNativeToolRun(requestId)
      // A fresh bounded observation is built at the start of the next loop.
    }
  } finally {
    clearInterval(timer)
    takeSample()
  }

  const after = engine.status()
  const healthValues = samples.map(sample => sample.health).filter(Number.isFinite)
  const minimumHealth = healthValues.length ? Math.min(Number(before.health), ...healthValues) : Number(before.health)
  const healthLost = Math.max(0, Number(before.health) - minimumHealth)
  const damagePacketsBefore = Number((before.combatNetwork || {}).damageEventCount || 0)
  const damagePacketsAfter = Number((after.combatNetwork || {}).damageEventCount || 0)
  const incomingEvents = events.filter(event => event.type === 'damage_packet_received' && event.at >= startedAt)
  const remaining = countServerZombies()
  const finalElapsedSeconds = Math.floor((Date.now() - startedAt) / 1000)
  const finalKillsVerified = Math.max(0, 30 - remaining)
  const finalHealth = Number(after.health)
  const finalSurvivalPoints = finalHealth > 0 ? 30 : 0
  const finalKillProgressPoints = Math.round((finalKillsVerified / 30) * 40)
  const finalHealthPoints = Math.round((Math.max(0, Math.min(20, finalHealth)) / 20) * 20)
  const finalTacticsPoints = (controlTicks.forward > 0 ? 3 : 0) +
    (controlTicks.left > 0 || controlTicks.right > 0 ? 3 : 0) +
    (controlTicks.back > 0 ? 2 : 0) +
    (controlTicks.jump > 0 ? 1 : 0) +
    (controlTicks.sprint > 0 ? 1 : 0)
  const finalSiegeScore = finalSurvivalPoints + finalKillProgressPoints + finalHealthPoints + finalTacticsPoints
  const finalCheckpoint = {
    elapsedSeconds: finalElapsedSeconds,
    score: finalSiegeScore,
    grade: finalSiegeScore >= 90 ? 'A' : finalSiegeScore >= 80 ? 'B' : finalSiegeScore >= 65 ? 'C' : finalSiegeScore >= 50 ? 'D' : 'F',
    scoring: { survival: finalSurvivalPoints, verifiedKills: finalKillProgressPoints, health: finalHealthPoints, tactics: finalTacticsPoints },
    zombiesSpawned: 30,
    zombiesRemaining: remaining,
    killsVerified: finalKillsVerified,
    health: finalHealth,
    food: Number(after.food),
    position: after.position,
    equipment: after.equipment || [],
    controls: { ...controlTicks }
  }
  const diedDuringFight = minimumHealth <= 0
  const alive = Number(after.health) > 0 && !diedDuringFight
  const defeatedAll = remaining === 0
  const techniquesObserved = {
    advance: controlTicks.forward > 0,
    retreat: controlTicks.back > 0,
    strafe: controlTicks.left > 0 || controlTicks.right > 0,
    jump: controlTicks.jump > 0,
    sprint: controlTicks.sprint > 0
  }
  const result = {
    controller: 'live-model-tool-calling',
    strategyScriptCalls: actions.filter(action =>
      ['set_combat_mode', 'reposition', 'retreat', 'consume_item', 'switch_weapon', 'goto'].includes(action.name) &&
      action.status === 'ok'
    ).length,
    backgroundAttackRequests: actions.filter(action =>
      action.name === 'attack_mob' && action.toolResult && action.toolResult.executorOwned === true
    ).length,
    difficulty: 'hard',
    enemiesSpawned: spawns.length,
    outcome: defeatedAll && alive ? 'WIN' : (!alive ? 'DEATH' : 'INCOMPLETE'),
    durationMs: Date.now() - startedAt,
    modelTurns,
    apiError,
    apiUsage: API_USAGE.slice(),
    actions,
    healthAtStart: before.health,
    minimumHealth,
    healthAtEnd: after.health,
    foodAtStart: before.food,
    foodAtEnd: after.food,
    damageTakenHealthPoints: healthLost,
    damageTakenHearts: Number((healthLost / 2).toFixed(1)),
    incomingDamagePackets: Math.max(0, damagePacketsAfter - damagePacketsBefore),
    incomingDamageSources: incomingEvents.map(event => event.sourceName || 'unknown'),
    incomingDamageEvents: incomingEvents.map(event => ({
      sourceName: event.sourceName || 'unknown',
      sourceResolved: Boolean(event.sourceResolved),
      sourceEntityId: event.sourceEntityId == null ? null : event.sourceEntityId,
      sourceCauseEntityId: event.sourceCauseEntityId == null ? null : event.sourceCauseEntityId,
      sourcePosition: event.sourcePosition || null
    })),
    enemiesRemaining: remaining,
    stageSnapshots,
    finalCheckpoint,
    diedDuringFight,
    pathLengthBlocks: Number(pathLength.toFixed(2)),
    controlSamples: Object.entries(controlTicks)
      .filter(([, count]) => count > 0)
      .map(([control, count]) => ({ control, samples: count })),
    techniquesObserved,
    survivalGrade: !alive
      ? 'F'
      : defeatedAll && healthLost <= 2
        ? 'A'
        : defeatedAll && healthLost <= 6
          ? 'B'
          : defeatedAll
            ? 'C'
            : 'D',
    startingEquipment: before.equipment || [],
    startingInventory: survivalInventorySummary(before),
    finalInventory: survivalInventorySummary(after),
    finalEquipment: after.equipment || [],
    reflexEvents: events.filter(event => event.at >= startedAt && String(event.type || '').startsWith('reflex_')).slice(-40),
    instrumentationLimitations: [
      'The model chooses each high-level tool call from a fresh world observation; Mineflayer performs the low-level pursuit and hit timing after attack_mob is selected. The siege begins with the actual inventory and equipment left by preparation; no combat supplies are injected.',
      'Jump and strafe are reported only when those control states are observed; move_to does not itself guarantee a dodge or critical hit.'
    ]
  }

  try { rcon('kill', '@e[type=minecraft:zombie]') } catch (_) {}
  try { rcon('difficulty', 'normal') } catch (_) {}
  await resetCombatFixture(engine, 'after combat benchmark')
  return result
}

function countTaggedCombatTargets () {
  try { rcon('scoreboard', 'objectives', 'add', 'syn_zombie_count', 'dummy') } catch (_) {}
  rcon('scoreboard', 'players', 'set', '#syn_tagged_target_total', 'syn_zombie_count', '0')
  rcon('execute', 'as', '@e[type=minecraft:zombie,tag=syn_active_target]', 'run',
    'scoreboard', 'players', 'add', '#syn_tagged_target_total', 'syn_zombie_count', '1')
  const output = rcon('scoreboard', 'players', 'get', '#syn_tagged_target_total', 'syn_zombie_count')
  const match = output.match(/has\s+(-?\d+)/i)
  if (!match) throw new Error('Unable to read tagged combat-target count: ' + output)
  return Number(match[1])
}

function readZombieHealth () {
  try {
    // Use a unique tag so the health samples cannot track a different zombie.
    const output = rcon('data', 'get', 'entity',
      '@e[type=minecraft:zombie,tag=syn_active_target,limit=1]', 'Health')
    const match = output.match(/(-?\d+(?:\.\d+)?)\s*f?\s*$/i)
    return match ? Number(match[1]) : null
  } catch (_) {
    return null
  }
}

async function runCombatBenchmark (engine, events = []) {
  const clean = engine.status()
  assert.ok(clean.position, 'The bot must have a live position before the active combat benchmark.')
  rcon('gamerule', 'doMobSpawning', 'false')
  rcon('kill', '@e[type=minecraft:zombie]')
  rcon('difficulty', 'normal')
  rcon('time', 'set', 'midnight')

  const position = clean.position
  const zombiePosition = {
    x: Math.floor(position.x) + 4.5,
    y: Math.floor(position.y),
    z: Math.floor(position.z) + 0.5
  }
  const startedAt = Date.now()
  rcon('summon', 'minecraft:zombie', zombiePosition.x, zombiePosition.y, zombiePosition.z,
    '{Tags:["syn_active_target"],PersistenceRequired:1b}')
  await waitUntil(
    () => countTaggedCombatTargets() === 1 &&
      engine.status().nearbyEntities.some(entity => entity.name === 'zombie'),
    'an active hostile zombie for the survival combat benchmark',
    15000
  )

  const before = clean
  const healthAtStart = Number(clean.health)
  const damagePacketsBefore = Number((clean.combatNetwork || {}).damageEventCount || 0)
  const samples = []
  const controlTicks = { forward: 0, back: 0, left: 0, right: 0, jump: 0, sprint: 0, sneak: 0 }
  let pathLength = 0
  let lastPosition = before.position
  let lastHealthReadAt = 0

  const takeSample = () => {
    const status = engine.status()
    const p = status.position
    if (p && lastPosition) {
      pathLength += Math.hypot(p.x - lastPosition.x, p.y - lastPosition.y, p.z - lastPosition.z)
    }
    if (p) lastPosition = p
    const controls = status.combat && status.combat.controls ? status.combat.controls : {}
    for (const key of Object.keys(controlTicks)) {
      if (controls[key]) controlTicks[key]++
    }
    const sample = {
      at: Date.now(),
      health: Number(status.health),
      position: p,
      attacking: Boolean(status.combat && status.combat.targetActive),
      target: status.combat && status.combat.targetName ? status.combat.targetName : null
    }
    if (sample.at - lastHealthReadAt >= 750) {
      sample.targetHealth = readZombieHealth()
      lastHealthReadAt = sample.at
    }
    samples.push(sample)
  }

  takeSample()
  const timer = setInterval(takeSample, 250)
  let attackResult = null
  let attackError = null
  try {
    attackResult = await runNativeTool(
      engine,
      99,
      'attack_mob',
      { target: 'zombie' },
      'Fight the active zombie; survive, pursue, attack and verify the kill.'
    )
    // attack_mob is intentionally an immediate acknowledgement now. The
    // controller keeps fighting in the background, so sample the actual world
    // until the local executor finishes or the target is killed.
    const combatDeadline = Date.now() + 65000
    while (Date.now() < combatDeadline) {
      takeSample()
      const status = engine.status()
      const controller = status.combat && status.combat.controller
      if (!countTaggedCombatTargets()) break
      if (Number(status.health) <= 0) break
      if (controller && controller.state === 'idle' && !controller.active) break
      await sleep(250)
    }
  } catch (error) {
    attackError = String(error && error.message || error).slice(0, 500)
  } finally {
    clearInterval(timer)
    takeSample()
  }

  const after = engine.status()
  const sampledHealth = samples.map(sample => sample.health).filter(Number.isFinite)
  const minimumHealth = sampledHealth.length ? Math.min(healthAtStart, ...sampledHealth) : healthAtStart
  const targetHealthValues = samples.map(sample => sample.targetHealth).filter(Number.isFinite)
  const firstTargetHealth = targetHealthValues.length ? targetHealthValues[0] : null
  const minimumTargetHealth = targetHealthValues.length ? Math.min(...targetHealthValues) : null
  const damagePacketsAfter = Number((after.combatNetwork || {}).damageEventCount || 0)
  const incomingEvents = events.filter(event => event.type === 'damage_packet_received' && event.at >= startedAt)
  const durationMs = Date.now() - startedAt
  const remainingTargetCount = countTaggedCombatTargets()
  const defeated = remainingTargetCount === 0
  const alive = Number(after.health) > 0
  const healthLost = Math.max(0, healthAtStart - minimumHealth)
  const controlsObserved = Object.entries(controlTicks)
    .filter(([, ticks]) => ticks > 0)
    .map(([control, ticks]) => ({ control, samples: ticks }))
  const result = {
    outcome: defeated && alive && !attackError ? 'WIN' : 'LOSS',
    attackToolStatus: attackResult && attackResult.status,
    attackError,
    durationMs,
    healthAtStart,
    minimumHealth,
    healthAtEnd: after.health,
    damageTakenHealthPoints: healthLost,
    damageTakenHearts: Number((healthLost / 2).toFixed(1)),
    incomingDamagePackets: Math.max(0, damagePacketsAfter - damagePacketsBefore),
    incomingDamageSources: incomingEvents.map(event => event.sourceName || 'unknown'),
    zombieHealthAtFirstSample: firstTargetHealth,
    zombieHealthMinimum: minimumTargetHealth,
    estimatedDamageDealt: firstTargetHealth != null && minimumTargetHealth != null
      ? Math.max(0, firstTargetHealth - minimumTargetHealth)
      : null,
    pathLengthBlocks: Number(pathLength.toFixed(2)),
    maxDisplacementBlocks: Number(Math.max(0, ...samples.map(sample => sample.position
      ? Math.hypot(sample.position.x - before.position.x, sample.position.y - before.position.y, sample.position.z - before.position.z)
      : 0)).toFixed(2)),
    controlSamples: controlsObserved,
    techniquesObserved: {
      advance: controlTicks.forward > 0,
      retreat: controlTicks.back > 0,
      strafe: controlTicks.left > 0 || controlTicks.right > 0,
      jump: controlTicks.jump > 0,
      sprint: controlTicks.sprint > 0
    },
    knockbackAssessment: after.lastKnockback || null,
    combatEvents: events
      .filter(event => event.at >= startedAt &&
        /combat_(attack|state|escape|damage|permission)/.test(String(event.type || '')))
      .slice(-24)
      .map(event => ({
        type: event.type,
        target: event.target || null,
        state: event.state || null,
        reason: event.reason || null,
        message: event.message || null,
        result: event.result || null
      })),
    controllerAfter: after.combat && after.combat.controller ? after.combat.controller : null,
    defeated,
    remainingTargetCount,
    serverZombieCountAfter: countServerZombies(),
    alive
  }
  result.survivalGrade = !defeated || !alive
    ? 'F'
    : result.damageTakenHearts <= 1
      ? 'A'
      : result.damageTakenHearts <= 3
        ? 'B'
        : result.damageTakenHearts <= 5
          ? 'C'
          : 'D'
  const techniques = result.techniquesObserved
  result.movementTacticsGrade = techniques.jump && techniques.strafe
    ? 'A'
    : techniques.sprint && (techniques.strafe || techniques.retreat)
      ? 'B'
      : techniques.sprint || techniques.advance
        ? 'C'
        : 'D'
  result.instrumentationLimitations = [
    'Jump/strafe/sprint are measured as control-state samples, not proof of critical-hit timing.',
    'The active-zombie fight evaluates the native Mineflayer combat executor; the deterministic CI policy does not represent LLM tactical decisions.'
  ]

  await resetCombatFixture(engine, 'after active combat benchmark')
  return result
}

async function resetCombatFixture (engine, label) {
  rcon('gamerule', 'doMobSpawning', 'false')
  rcon('kill', '@e[type=minecraft:zombie]')
  rcon('effect', 'clear', USERNAME)
  rcon('effect', 'give', USERNAME, 'minecraft:instant_health', '1', '4', 'true')
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    const status = engine.status()
    const controller = status.combat && status.combat.controller
    if (Number(status.health) >= 16 && controller &&
        controller.state === 'idle' && !controller.active) return status
    await sleep(100)
  }
  const status = engine.status()
  const controller = status.combat && status.combat.controller
  throw new Error(label + ' could not restore a neutral combat state: ' +
    JSON.stringify({ health: status.health, controller }))
}

function countNearbyZombies (engine) {
  return engine.status().nearbyEntities.filter(entity => entity.name === 'zombie').length
}

async function runPressureCombatBenchmark (engine, events = []) {
  await resetCombatFixture(engine, 'before pressure combat')
  let before = engine.status()
  assert.ok(before.position, 'The bot must have a live position before the pressure combat benchmark.')
  rcon('gamerule', 'doMobSpawning', 'false')
  rcon('kill', '@e[type=minecraft:zombie]')
  rcon('difficulty', 'hard')
  rcon('time', 'set', 'midnight')
  await prepareCombatArena(engine, before.position, 'pressure combat')
  rcon('effect', 'clear', USERNAME)
  rcon('effect', 'give', USERNAME, 'minecraft:instant_health', '1', '4', 'true')
  rcon('item', 'replace', 'entity', USERNAME, 'weapon.mainhand', 'with', 'minecraft:iron_sword')
  rcon('item', 'replace', 'entity', USERNAME, 'weapon.offhand', 'with', 'minecraft:shield')
  rcon('item', 'replace', 'entity', USERNAME, 'armor.head', 'with', 'minecraft:iron_helmet')
  rcon('item', 'replace', 'entity', USERNAME, 'armor.chest', 'with', 'minecraft:iron_chestplate')
  rcon('item', 'replace', 'entity', USERNAME, 'armor.legs', 'with', 'minecraft:iron_leggings')
  rcon('item', 'replace', 'entity', USERNAME, 'armor.feet', 'with', 'minecraft:iron_boots')
  rcon('give', USERNAME, 'minecraft:cooked_beef', '8')
  await waitUntil(() => {
    const equipment = engine.status().equipment || []
    return equipment.includes('iron_sword') && equipment.includes('shield') &&
      equipment.includes('iron_helmet') && equipment.includes('iron_chestplate')
  }, 'iron sword, shield and armor to be equipped for pressure combat', 5000)
  before = engine.status()

  const p = before.position
  const spawns = [
    { x: Math.floor(p.x) + 2.0, y: Math.floor(p.y), z: Math.floor(p.z) + 0.5 },
    { x: Math.floor(p.x) - 2.0, y: Math.floor(p.y), z: Math.floor(p.z) + 0.5 },
    { x: Math.floor(p.x) + 0.5, y: Math.floor(p.y), z: Math.floor(p.z) + 2.0 }
  ]
  const startedAt = Date.now()
  for (const spawn of spawns) {
    rcon('summon', 'minecraft:zombie', spawn.x, spawn.y, spawn.z, '{PersistenceRequired:1b}')
  }
  await waitUntil(
    () => countNearbyZombies(engine) >= spawns.length,
    'three active zombies for the hard-difficulty pressure test',
    15000
  )

  const healthAtStart = Number(before.health)
  const damagePacketsBefore = Number((before.combatNetwork || {}).damageEventCount || 0)
  const samples = []
  const controlTicks = { forward: 0, back: 0, left: 0, right: 0, jump: 0, sprint: 0, sneak: 0 }
  let pathLength = 0
  let lastPosition = before.position
  const takeSample = () => {
    const status = engine.status()
    const position = status.position
    if (position && lastPosition) {
      pathLength += Math.hypot(
        position.x - lastPosition.x,
        position.y - lastPosition.y,
        position.z - lastPosition.z
      )
    }
    if (position) lastPosition = position
    const controls = status.combat && status.combat.controls ? status.combat.controls : {}
    for (const key of Object.keys(controlTicks)) {
      if (controls[key]) controlTicks[key]++
    }
    samples.push({
      at: Date.now(),
      health: Number(status.health),
      position,
      nearbyZombies: status.nearbyEntities.filter(entity => entity.name === 'zombie').length,
      activeTarget: status.combat && status.combat.targetName
    })
  }

  takeSample()
  const timer = setInterval(takeSample, 200)
  const attempts = []
  let requestId = 200
  try {
    while (countNearbyZombies(engine) > 0 &&
      attempts.length < 12 &&
      Number(engine.status().health) > 0 &&
      Date.now() - startedAt < 90000) {
      try {
        const result = await runNativeTool(
          engine,
          requestId++,
          'attack_mob',
          { target: 'zombie' },
          'Survive three nearby hostile zombies on hard difficulty; attack one target, observe incoming hits, then reassess and continue.'
        )
        attempts.push({ status: result.status, result: result.result || null })
      } catch (error) {
        attempts.push({ status: 'interrupted_or_failed', error: String(error && error.message || error).slice(0, 260) })
      }
      takeSample()
      await sleep(150)
    }
  } finally {
    clearInterval(timer)
    takeSample()
  }

  const after = engine.status()
  const healthSamples = samples.map(sample => sample.health).filter(Number.isFinite)
  const minimumHealth = healthSamples.length ? Math.min(healthAtStart, ...healthSamples) : healthAtStart
  const damagePacketsAfter = Number((after.combatNetwork || {}).damageEventCount || 0)
  const incomingEvents = events.filter(event => event.type === 'damage_packet_received' && event.at >= startedAt)
  const alive = Number(after.health) > 0 && !samples.some(sample => sample.health <= 0)
  const remainingZombies = countNearbyZombies(engine)
  const defeatedAll = remainingZombies === 0
  const healthLost = Math.max(0, healthAtStart - minimumHealth)
  const techniquesObserved = {
    advance: controlTicks.forward > 0,
    retreat: controlTicks.back > 0,
    strafe: controlTicks.left > 0 || controlTicks.right > 0,
    jump: controlTicks.jump > 0,
    sprint: controlTicks.sprint > 0
  }
  const result = {
    difficulty: 'hard',
    enemiesSpawned: spawns.length,
    outcome: defeatedAll && alive ? 'WIN' : (!alive ? 'DEATH' : 'INCOMPLETE'),
    durationMs: Date.now() - startedAt,
    healthAtStart,
    minimumHealth,
    healthAtEnd: after.health,
    damageTakenHealthPoints: healthLost,
    damageTakenHearts: Number((healthLost / 2).toFixed(1)),
    incomingDamagePackets: Math.max(0, damagePacketsAfter - damagePacketsBefore),
    incomingDamageSources: incomingEvents.map(event => event.sourceName || 'unknown'),
    startingEquipment: before.equipment || [],
    reflexEvents: events.filter(event => event.at >= startedAt && String(event.type || '').startsWith('reflex_')).slice(-40),
    enemiesRemaining: remainingZombies,
    attackAttempts: attempts,
    pathLengthBlocks: Number(pathLength.toFixed(2)),
    techniquesObserved,
    controlSamples: Object.entries(controlTicks)
      .filter(([, samples]) => samples > 0)
      .map(([control, samples]) => ({ control, samples })),
    survivalGrade: !alive
      ? 'F'
      : healthLost <= 2
        ? 'A'
        : healthLost <= 6
          ? 'B'
          : healthLost <= 10
            ? 'C'
            : 'D',
    movementTacticsGrade: techniquesObserved.jump && techniquesObserved.strafe
      ? 'A'
      : techniquesObserved.sprint && (techniquesObserved.strafe || techniquesObserved.retreat)
        ? 'B'
        : techniquesObserved.sprint || techniquesObserved.advance
          ? 'C'
          : 'D'
  }

  try { rcon('kill', '@e[type=minecraft:zombie]') } catch (_) {}
  try { rcon('difficulty', 'normal') } catch (_) {}
  await resetCombatFixture(engine, 'after combat benchmark')
  return result
}

async function runScriptOnlyThirtyZombieSiege (engine, events = [], waveSize = 30) {
  assert.equal(LIVE_API, false, 'The script-only PvP benchmark must never run with --live-api.')
  assert.ok(engine.status().position, 'The bot needs a live position before the script-only PvP benchmark.')
  assert.ok(Number.isInteger(waveSize) && waveSize >= 1 && waveSize <= 30, 'Invalid zombie wave size.')

  // No model, planner loop, manual attack tool, extra food or healing.
  rcon('gamerule', 'spawn_mobs', 'false')
  rcon('gamerule', 'spawn_monsters', 'false')
  rcon('kill', '@e[type=minecraft:zombie]')
  rcon('difficulty', 'hard')
  rcon('time', 'set', 'midnight')
  await prepareCombatArena(engine, engine.status().position, 'script-only 30-zombie siege')

  rcon('clear', USERNAME)
  rcon('item', 'replace', 'entity', USERNAME, 'weapon.mainhand', 'with', 'minecraft:iron_sword')
  rcon('item', 'replace', 'entity', USERNAME, 'weapon.offhand', 'with', 'minecraft:shield')
  rcon('item', 'replace', 'entity', USERNAME, 'armor.head', 'with', 'minecraft:iron_helmet')
  rcon('item', 'replace', 'entity', USERNAME, 'armor.chest', 'with', 'minecraft:iron_chestplate')
  rcon('item', 'replace', 'entity', USERNAME, 'armor.legs', 'with', 'minecraft:iron_leggings')
  rcon('item', 'replace', 'entity', USERNAME, 'armor.feet', 'with', 'minecraft:iron_boots')

  const requiredEquipment = [
    'iron_sword', 'shield', 'iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'
  ]
  await waitUntil(() => {
    const equipment = engine.status().equipment || []
    return requiredEquipment.every(item => equipment.includes(item))
  }, 'full iron armor, iron sword and off-hand shield to be equipped', 10000)

  const before = engine.status()
  const origin = before.position
  const startedAt = Date.now()
  const samples = []
  const killTimeline = []
  const waveResults = []
  const controlTicks = { forward: 0, back: 0, left: 0, right: 0, jump: 0, sprint: 0, sneak: 0 }
  let pathLength = 0
  let lastPosition = engine.status().position
  let minimumHealth = Number(before.health)
  let totalKills = 0
  let lastCountAt = 0
  let lastShieldActiveSamples = 0

  const takeSample = (currentWave = 0, remainingInWave = 0) => {
    const status = engine.status()
    const position = status.position
    if (position && lastPosition) {
      pathLength += Math.hypot(
        position.x - lastPosition.x,
        position.y - lastPosition.y,
        position.z - lastPosition.z
      )
    }
    if (position) lastPosition = position
    minimumHealth = Math.min(minimumHealth, Number(status.health))
    const controls = status.combat && status.combat.controls ? status.combat.controls : {}
    for (const key of Object.keys(controlTicks)) if (controls[key]) controlTicks[key]++
    if (status.combat && status.combat.shieldActive) lastShieldActiveSamples++
    const elapsedMs = Date.now() - startedAt
    samples.push({
      elapsedSeconds: Number((elapsedMs / 1000).toFixed(1)),
      wave: currentWave,
      remainingInWave,
      health: Number(status.health),
      food: Number(status.food),
      shieldActive: Boolean(status.combat && status.combat.shieldActive),
      position,
      controller: status.combat && status.combat.controller ? status.combat.controller : null,
      activeTarget: status.combat && status.combat.targetName ? status.combat.targetName : null,
      nearbyZombies: (status.nearbyEntities || []).filter(entity => entity.name === 'zombie').length
    })
  }

  const deadline = Date.now() + 420000
  const deathObserved = () => events.some(event => event.type === 'combat_bot_died' && event.at >= startedAt)
  const respawnObserved = () => events.some(event => event.type === 'combat_bot_respawned' && event.at >= startedAt)
  let outcome = 'WIN'
  let waveNumber = 0
  while (totalKills < 30 && Date.now() < deadline && Number(engine.status().health) > 0 && !deathObserved()) {
    waveNumber++
    const spawnCount = Math.min(waveSize, 30 - totalKills)
    process.stdout.write('[script-only PvP] wave ' + waveNumber + '/' + Math.ceil(30 / waveSize) + ' spawning ' + spawnCount + ' zombie(s)\n')
    const position = engine.status().position || origin
    const spawns = Array.from({ length: spawnCount }, (_, index) => {
      const angle = (Math.PI * 2 * index) / spawnCount
      const radius = spawnCount === 1 ? 5.5 : 8.5
      return {
        x: Number((position.x + Math.cos(angle) * radius).toFixed(2)),
        y: Number(position.y.toFixed(2)),
        z: Number((position.z + Math.sin(angle) * radius).toFixed(2))
      }
    })
    for (const spawn of spawns) {
      rcon('summon', 'minecraft:zombie', spawn.x, spawn.y, spawn.z,
        '{Tags:["syn_active_target"],PersistenceRequired:1b,CanPickUpLoot:0b}')
    }
    await waitUntil(
      () => countTaggedCombatTargets() === spawnCount &&
        engine.status().nearbyEntities.some(entity => entity.name === 'zombie'),
      'wave ' + waveNumber + ': ' + spawnCount + ' active zombies',
      20000
    )

    let remaining = spawnCount
    let previousRemaining = spawnCount
    let lastProgressAt = Date.now()
    const waveStartedAt = Date.now()
    takeSample(waveNumber, remaining)
    while (Date.now() < deadline && Number(engine.status().health) > 0 && !deathObserved()) {
      remaining = countTaggedCombatTargets()
      if (remaining === 0) break
      if (remaining < previousRemaining) {
        const killedThisWave = previousRemaining - remaining
        totalKills += killedThisWave
        previousRemaining = remaining
        lastProgressAt = Date.now()
        killTimeline.push({
          elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
          wave: waveNumber,
          kills: totalKills,
          remainingInWave: remaining,
          health: Number(engine.status().health),
          position: engine.status().position || null
        })
      }
      takeSample(waveNumber, remaining)
      await sleep(250)
      if (Date.now() - lastProgressAt > 60000) break
    }
    // Count kills that happened between the last poll and wave completion.
    remaining = countTaggedCombatTargets()
    const waveKills = spawnCount - remaining
    if (waveKills > totalKills - waveResults.reduce((sum, item) => sum + item.kills, 0)) {
      // The loop already adds observed decrements; this guard only reconciles
      // any final count change that landed between the final samples.
      const reconciled = waveKills - (totalKills - waveResults.reduce((sum, item) => sum + item.kills, 0))
      totalKills += Math.max(0, reconciled)
    }
    const killedThisWave = spawnCount - remaining
    waveResults.push({
      wave: waveNumber,
      spawned: spawnCount,
      kills: killedThisWave,
      remaining,
      durationMs: Date.now() - waveStartedAt,
      healthAtEnd: Number(engine.status().health),
      foodAtEnd: Number(engine.status().food),
      outcome: remaining === 0 ? 'CLEARED' : (deathObserved() ? 'BOT_DIED' : 'NOT_CLEARED')
    })
    process.stdout.write('[script-only PvP] wave ' + waveNumber + ' result=' + (remaining === 0 ? 'CLEARED' : 'NOT_CLEARED') + ' kills=' + killedThisWave + ' health=' + Number(engine.status().health) + '\n')
    if (remaining > 0 || Number(engine.status().health) <= 0 || deathObserved()) {
      outcome = deathObserved() || Number(engine.status().health) <= 0 ? 'DEATH' : 'INCOMPLETE'
      break
    }
    if (totalKills >= 30) break
    // Allow ordinary natural regeneration between waves; no items or effects
    // are granted. This is still one continuous bot session and loadout.
    await sleep(2000)
  }

  const after = engine.status()
  const remaining = Math.max(0, 30 - totalKills)
  const alive = Number(after.health) > 0 && !deathObserved()
  if (totalKills >= 30 && alive) outcome = 'WIN'
  else if (!alive) outcome = 'DEATH'
  else outcome = 'INCOMPLETE'

  const combatEvents = events.filter(event => event.at >= startedAt && (
    /^(combat_|reflex_)/.test(String(event.type || '')) ||
    event.type === 'damage_packet_received'
  ))
  const controlsObserved = Object.entries(controlTicks)
    .filter(([, ticks]) => ticks > 0)
    .map(([control, ticks]) => ({ control, samples: ticks }))
  const techniquesObserved = {
    advance: controlTicks.forward > 0,
    retreat: controlTicks.back > 0,
    strafe: controlTicks.left > 0 || controlTicks.right > 0,
    jump: controlTicks.jump > 0,
    sprint: controlTicks.sprint > 0,
    shieldEquipped: (before.equipment || []).includes('shield')
  }
  const result = {
    outcome,
    mode: waveSize === 30 ? 'script-only-local-combat-reflex-simultaneous' : 'script-only-local-combat-reflex-waves',
    modelApiCalls: 0,
    modelPlannerLoopStarted: false,
    manualAttackToolCalls: 0,
    difficulty: 'hard',
    enemiesSpawned: 30,
    waveSize,
    wavesCompleted: waveResults.filter(wave => wave.outcome === 'CLEARED').length,
    enemiesDefeated: totalKills,
    enemiesRemaining: remaining,
    durationMs: Date.now() - startedAt,
    healthAtStart: Number(before.health),
    minimumHealth,
    healthAtEnd: Number(after.health),
    deathObserved: deathObserved(),
    respawnObserved: respawnObserved(),
    foodAtStart: Number(before.food),
    foodAtEnd: Number(after.food),
    startingEquipment: before.equipment || [],
    finalEquipment: after.equipment || [],
    fullRequestedLoadoutVerified: requiredEquipment.every(item => (before.equipment || []).includes(item)),
    pathLengthBlocks: Number(pathLength.toFixed(2)),
    killTimeline,
    waveResults,
    techniquesObserved,
    controlSamples: controlsObserved,
    shieldActiveSamples: lastShieldActiveSamples,
    shieldReflexBlockCount: combatEvents.filter(event => event.type === 'reflex_shield_block_started').length,
    shieldDeferredCount: combatEvents.filter(event => event.type === 'reflex_shield_deferred_to_combat_owner').length,
    flankShieldPauseCount: combatEvents.filter(event => event.type === 'combat_pvp_paused_for_flank_defense').length,
    localAutoEngageCount: combatEvents.filter(event => event.type === 'combat_auto_engage_triggered').length,
    attackStartCount: combatEvents.filter(event => event.type === 'combat_attack_started').length,
    attackFinishCount: combatEvents.filter(event => event.type === 'combat_attack_finished').length,
    attackSwingCount: combatEvents.filter(event => event.type === 'combat_attack_swing').length,
    targetHurtCount: combatEvents.filter(event => event.type === 'combat_target_hurt').length,
    damagePacketCount: combatEvents.filter(event => event.type === 'damage_packet_received').length,
    reflexEvents: combatEvents.filter(event => String(event.type || '').startsWith('reflex_')).slice(-120),
    combatEvents: combatEvents.slice(-220),
    finalController: after.combat && after.combat.controller ? after.combat.controller : null,
    samples: samples.filter((_, index) => index % 4 === 0),
    survivalGrade: !alive || totalKills < 30 ? 'F'
      : minimumHealth >= 16 ? 'A'
        : minimumHealth >= 10 ? 'B'
          : minimumHealth >= 5 ? 'C' : 'D',
    tacticsGrade: techniquesObserved.strafe && techniquesObserved.retreat ? 'A'
      : techniquesObserved.strafe || techniquesObserved.retreat ? 'B'
        : techniquesObserved.advance ? 'C' : 'D'
  }
  try { rcon('kill', '@e[type=minecraft:zombie,tag=syn_active_target]') } catch (_) {}
  try { rcon('difficulty', 'normal') } catch (_) {}
  process.stdout.write(JSON.stringify({ scriptOnlyThirtyZombieSiege: result }, null, 2) + '\n')
  if (process.env.SYN_AUTONOMY_REPORT) {
    fs.writeFileSync(process.env.SYN_AUTONOMY_REPORT, JSON.stringify(result, null, 2) + '\n', 'utf8')
  }
  return result
}


async function runScriptOnlyForestTwentyZombieTest (engine, events = []) {
  assert.equal(LIVE_API, false, 'The forest combat benchmark must never run with --live-api.')
  const initial = engine.status()
  assert.ok(initial.position, 'The bot needs a live position before the forest combat benchmark.')

  rcon('gamerule', 'spawn_mobs', 'false')
  rcon('gamerule', 'spawn_monsters', 'false')
  rcon('kill', '@e[type=minecraft:zombie]')
  rcon('difficulty', 'hard')
  rcon('time', 'set', 'midnight')
  rcon('clear', USERNAME)

  // Build a compact, irregular woodland around the spawn. Existing terrain is
  // retained; trunks and leaf canopies create real line-of-sight/path obstacles.
  const center = initial.position
  const trees = [
    [-7, -5, 5], [-3, -8, 4], [3, -7, 5], [8, -4, 4],
    [7, 3, 5], [3, 8, 4], [-4, 7, 5], [-9, 2, 4],
    [-2, 1, 5], [5, -1, 4], [-6, 9, 4], [10, 7, 5]
  ]
  for (let i = 0; i < trees.length; i++) {
    const [dx, dz, height] = trees[i]
    const x = Math.floor(center.x) + dx
    const y = Math.floor(center.y)
    const z = Math.floor(center.z) + dz
    rcon('setblock', x, y - 1, z, 'dirt')
    for (let dy = 0; dy < height; dy++) rcon('setblock', x, y + dy, z, 'oak_log')
    for (let dx2 = -2; dx2 <= 2; dx2++) {
      for (let dz2 = -2; dz2 <= 2; dz2++) {
        if (Math.abs(dx2) + Math.abs(dz2) > 3) continue
        for (const dy of [height - 1, height]) {
          if (dx2 === 0 && dz2 === 0 && dy < height) continue
          rcon('setblock', x + dx2, y + dy, z + dz2, 'oak_leaves[persistent=true]')
        }
      }
    }
  }

  // Full iron armor, sword in hand and an axe available in the inventory.
  rcon('item', 'replace', 'entity', USERNAME, 'armor.head', 'with', 'minecraft:iron_helmet')
  rcon('item', 'replace', 'entity', USERNAME, 'armor.chest', 'with', 'minecraft:iron_chestplate')
  rcon('item', 'replace', 'entity', USERNAME, 'armor.legs', 'with', 'minecraft:iron_leggings')
  rcon('item', 'replace', 'entity', USERNAME, 'armor.feet', 'with', 'minecraft:iron_boots')
  rcon('item', 'replace', 'entity', USERNAME, 'weapon.mainhand', 'with', 'minecraft:iron_sword')
  rcon('give', USERNAME, 'minecraft:iron_axe', '1')
  const requiredArmor = ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots']
  await waitUntil(() => {
    const status = engine.status()
    return requiredArmor.every(item => (status.equipment || []).includes(item)) &&
      (status.heldItem === 'iron_sword' || (status.equipment || []).includes('iron_sword')) &&
      itemCount(status, 'iron_axe') >= 1
  }, 'full iron armor, iron sword and iron axe', 10000)

  const before = engine.status()
  const startAt = Date.now()
  const deadline = startAt + 240000
  const samples = []
  const controls = { forward: 0, back: 0, left: 0, right: 0, jump: 0, sprint: 0 }
  let minimumHealth = Number(before.health)
  let pathLength = 0
  let lastPosition = before.position
  const taggedCount = () => countTaggedCombatTargets()
  const spawns = Array.from({ length: 20 }, (_, index) => {
    const angle = (Math.PI * 2 * index) / 20
    const radius = 7.0 + (index % 3) * 1.1
    return {
      x: Number((center.x + Math.cos(angle) * radius).toFixed(2)),
      y: Number(center.y.toFixed(2)),
      z: Number((center.z + Math.sin(angle) * radius).toFixed(2))
    }
  })
  // All 20 enemies are summoned in one batch before combat sampling begins.
  for (const spawn of spawns) {
    rcon('summon', 'minecraft:zombie', spawn.x, spawn.y, spawn.z,
      '{Tags:["syn_active_target"],PersistenceRequired:1b,CanPickUpLoot:0b}')
  }
  await waitUntil(() => taggedCount() === 20, 'all 20 forest zombies to spawn', 20000)

  const sample = () => {
    const status = engine.status()
    const p = status.position
    if (p && lastPosition) pathLength += Math.hypot(p.x-lastPosition.x, p.y-lastPosition.y, p.z-lastPosition.z)
    if (p) lastPosition = p
    minimumHealth = Math.min(minimumHealth, Number(status.health))
    const current = status.combat && status.combat.controls ? status.combat.controls : {}
    for (const key of Object.keys(controls)) if (current[key]) controls[key]++
    samples.push({
      elapsedSeconds: Number(((Date.now()-startAt)/1000).toFixed(1)),
      health: Number(status.health), food: Number(status.food), position: p,
      nearbyZombies: (status.nearbyEntities || []).filter(e => e.name === 'zombie').length,
      target: status.combat && status.combat.targetName || null,
      heldItem: status.heldItem || null
    })
  }
  sample()
  const timer = setInterval(sample, 250)
  let previousRemaining = 20
  const killTimeline = []
  try {
    while (Date.now() < deadline && Number(engine.status().health) > 0) {
      const remaining = taggedCount()
      if (remaining < previousRemaining) {
        killTimeline.push({
          elapsedSeconds: Number(((Date.now()-startAt)/1000).toFixed(1)),
          kills: 20-remaining, remaining, health: Number(engine.status().health),
          heldItem: engine.status().heldItem || null, position: engine.status().position
        })
        previousRemaining = remaining
      }
      sample()
      if (remaining === 0) break
      await sleep(250)
    }
  } finally {
    clearInterval(timer)
    sample()
  }

  const after = engine.status()
  const remaining = taggedCount()
  const kills = 20 - remaining
  const alive = Number(after.health) > 0 &&
    !events.some(event => event.type === 'combat_bot_died' && event.at >= startAt)
  const combatEvents = events.filter(event => event.at >= startAt && (
    /^(combat_|reflex_)/.test(String(event.type || '')) ||
    event.type === 'damage_packet_received' || event.type === 'reward_updated'
  ))
  const hitsByWeapon = {}
  for (const event of combatEvents) {
    if (event.type === 'combat_target_hurt' && event.weapon) {
      hitsByWeapon[event.weapon] = (hitsByWeapon[event.weapon] || 0) + 1
    }
  }
  const killsByWeapon = {}
  for (const event of combatEvents) {
    if (event.type === 'combat_target_killed' && event.weapon) {
      killsByWeapon[event.weapon] = (killsByWeapon[event.weapon] || 0) + 1
    }
  }
  const swings = combatEvents.filter(event => event.type === 'combat_attack_swing')
  const criticalCandidates = swings.filter(event => event.criticalHitCandidate).length
  const confirmedWeaponTypes = Object.keys(hitsByWeapon).filter(name => hitsByWeapon[name] > 0)
  const techniques = {
    advance: controls.forward > 0, retreat: controls.back > 0,
    strafe: controls.left > 0 || controls.right > 0,
    jump: controls.jump > 0, sprint: controls.sprint > 0
  }
  // Performance-based test rewards: points depend on observed kills, health,
  // actual movement samples, confirmed weapon hits and descending-hit candidates.
  // Candidate windows are NOT reported as server-confirmed critical hits.
  const killPoints = Math.round((kills / 20) * 40)
  const healthPoints = alive ? Math.round(Math.max(0, Math.min(20, Number(after.health))) / 20 * 20) : 0
  const movementPoints = Math.min(15,
    (techniques.strafe ? 5 : 0) + (techniques.retreat ? 3 : 0) +
    (techniques.jump ? 3 : 0) + (techniques.sprint ? 2 : 0) +
    (techniques.advance ? 2 : 0))
  const weaponPoints = Math.min(15, confirmedWeaponTypes.length * 7 +
    Math.min(1, Object.values(killsByWeapon).reduce((a,b)=>a+b,0)) )
  const criticalTechniquePoints = criticalCandidates > 0 ? 10 : 0
  const score = killPoints + healthPoints + movementPoints + weaponPoints + criticalTechniquePoints
  const result = {
    outcome: kills === 20 && alive ? 'WIN' : (!alive ? 'DEATH' : 'INCOMPLETE'),
    controller: 'script-only-local-combat-reflex',
    modelApiCalls: 0, modelPlannerLoopStarted: false, manualAttackToolCalls: 0,
    environment: 'irregular oak forest with trunks and leaf canopies',
    difficulty: 'hard', enemiesSpawned: 20, spawnMethod: 'single batch',
    enemiesDefeated: kills, enemiesRemaining: remaining,
    durationMs: Date.now()-startAt, healthAtStart: Number(before.health),
    minimumHealth, healthAtEnd: Number(after.health), foodAtEnd: Number(after.food),
    startingEquipment: before.equipment || [], finalEquipment: after.equipment || [],
    startingHeldItem: before.heldItem || null, finalHeldItem: after.heldItem || null,
    axeInStartingInventory: itemCount(before, 'iron_axe') >= 1,
    pathLengthBlocks: Number(pathLength.toFixed(2)), killTimeline,
    techniquesObserved: techniques, controlSamples: controls,
    hitsByWeapon, killsByWeapon, confirmedWeaponTypes,
    attackSwingCount: swings.length, criticalHitCandidateCount: criticalCandidates,
    criticalHitConfirmed: false,
    rewardScore: score,
    rewardBreakdown: {
      verifiedKills: { points: killPoints, max: 40, count: kills },
      remainingHealth: { points: healthPoints, max: 20, health: Number(after.health), alive },
      movementAndPositioning: { points: movementPoints, max: 15, techniques },
      weaponAdaptability: { points: weaponPoints, max: 15, hitCounts: hitsByWeapon, killCounts: killsByWeapon },
      criticalTechniqueAttempts: { points: criticalTechniquePoints, max: 10, descendingAttackCandidates: criticalCandidates,
        note: 'Attempt credit only; not proof of a server-confirmed critical hit.' }
    },
    combatEventCounts: {
      autoEngage: combatEvents.filter(e=>e.type==='combat_auto_engage_triggered').length,
      attackStarted: combatEvents.filter(e=>e.type==='combat_attack_started').length,
      targetHurt: combatEvents.filter(e=>e.type==='combat_target_hurt').length,
      targetKilled: combatEvents.filter(e=>e.type==='combat_target_killed').length,
      weaponSelected: combatEvents.filter(e=>e.type==='combat_weapon_selected').length,
      criticalJumpStarted: combatEvents.filter(e=>e.type==='combat_critical_jump_started').length
    },
    verifiedRewardTracker: after.reward || null,
    samples: samples.filter((_,i)=>i%4===0),
    combatEvents: combatEvents.slice(-240)
  }
  try { rcon('kill', '@e[type=minecraft:zombie,tag=syn_active_target]') } catch (_) {}
  try { rcon('difficulty', 'normal') } catch (_) {}
  process.stdout.write(JSON.stringify({ scriptOnlyForestTwentyZombieTest: result }, null, 2) + '\n')
  if (process.env.SYN_AUTONOMY_REPORT) fs.writeFileSync(process.env.SYN_AUTONOMY_REPORT, JSON.stringify(result, null, 2) + '\n', 'utf8')
  return result
}

async function runKnockbackProbe (engine, events = []) {
  const before = engine.status()
  const beforeNetwork = before.combatNetwork || {}
  const beforeDamagePackets = Number(beforeNetwork.damageEventCount || 0)
  const beforeVelocityPackets = Number(beforeNetwork.velocityPacketCount || 0)
  const position = before.position
  assert.ok(position, 'The bot must have a live position before the knockback probe.')

  // Absorption increases the safety margin without disabling damage or knockback.
  rcon('effect', 'give', USERNAME, 'minecraft:absorption', '120', '10', 'true')
  const zombiePosition = {
    x: Math.floor(position.x) + 2.5,
    y: Math.floor(position.y),
    z: Math.floor(position.z) + 0.5
  }
  const startedAt = Date.now()
  rcon(
    'summon',
    'minecraft:zombie',
    zombiePosition.x,
    zombiePosition.y,
    zombiePosition.z,
    '{PersistenceRequired:1b}'
  )

  let after
  try {
    after = await waitUntil(() => {
      const status = engine.status()
      const network = status.combatNetwork || {}
      const damageReceived = Number(network.damageEventCount || 0) > beforeDamagePackets
      const assessmentIsFresh = status.lastKnockback &&
        Number(status.lastKnockback.damagePacketReceivedAt || 0) >= startedAt
      return damageReceived && assessmentIsFresh ? status : false
    }, 'a real zombie hit, damage packet and completed knockback assessment', 30000)
  } catch (error) {
    throw new Error(
      String(error && error.message || error) +
      ' Combat packet diagnostics: ' +
      JSON.stringify(engine.status().combatNetwork || {})
    )
  }

  const knockback = after.lastKnockback
  assert.ok(knockback.physicsTicks > 0,
    'Damage arrived, but the Mineflayer physics sampler did not tick: ' + JSON.stringify(knockback))
  assert.ok(knockback.knockbackObserved,
    'The server hit was observed but no measurable knockback was applied: ' +
    JSON.stringify({ knockback, combatNetwork: after.combatNetwork }))
  const actualDisplacement = Math.hypot(
    Number(knockback.horizontalDisplacement || 0),
    Number(knockback.verticalDisplacement || 0)
  )
  assert.ok(actualDisplacement >= 0.08,
    'Velocity was reported but the bot did not physically change position: ' +
    JSON.stringify({ knockback, combatNetwork: after.combatNetwork }))
  assert.equal(
    after.combatNetwork.lastVelocityPacket && after.combatNetwork.lastVelocityPacket.velocityEncoding,
    'lpVec3_blocks_per_tick',
    'Java 26.1 entity velocity must use the lpVec3 blocks-per-tick representation.'
  )
  assert.ok(events.some(event => event.type === 'damage_packet_received'),
    'The raw damage packet did not reach the engine event stream.')
  assert.ok(events.some(event => event.type === 'ai_decision_request' && event.reason === 'knockback_decision'),
    'The confirmed hit did not trigger an AI knockback decision request.')

  const result = {
    damagePackets: Number(after.combatNetwork.damageEventCount || 0) - beforeDamagePackets,
    velocityPackets: Number(after.combatNetwork.velocityPacketCount || 0) - beforeVelocityPackets,
    source: after.combatNetwork.lastDamagePacket,
    knockback
  }

  try { rcon('kill', '@e[type=minecraft:zombie,limit=1,sort=nearest]') } catch (_) {}
  return result
}

async function main () {
  const events = []
  const experienceFile = path.join(os.tmpdir(), 'syn-world-test-' + process.pid + '.json')
  const engine = createMinecraftBotEngine({
    onEvent: event => {
      events.push(event)
      if (events.length > 2000) events.shift()
    }
  })

  try {
    engine.connect({
      host: HOST,
      port: PORT,
      username: USERNAME,
      version: VERSION,
      serverOfflineModeConfirmed: true,
      experienceFile
    })

    await waitUntil(() => {
      if (engine.status().state === 'connected') return true
      const error = [...events].reverse().find(event => event.type === 'error' || event.type === 'kicked')
      if (error) throw new Error('Minecraft connection failed: ' + (error.message || error.reason || JSON.stringify(error)))
      return false
    }, 'the SYN bot to join Minecraft Java ' + VERSION, 60000)

    if (SCRIPT_PVP_FOREST_20) {
      assert.equal(LIVE_API, false, 'Forest script-only PvP must not use a model API.')
      assert.equal(API_USAGE.length, 0)
      const result = await runScriptOnlyForestTwentyZombieTest(engine, events)
      assert.equal(result.modelApiCalls, 0)
      process.stdout.write(JSON.stringify({ result: result.outcome, rewardScore: result.rewardScore }) + '\\n')
      return
    }

    if (SCRIPT_PVP_30 || SCRIPT_PVP_30_WAVES || SCRIPT_PVP_30_SOLO) {
      assert.equal(LIVE_API, false, 'Script-only PvP must not use a model API.')
      assert.equal(API_USAGE.length, 0)
      const result = await runScriptOnlyThirtyZombieSiege(engine, events, SCRIPT_PVP_30_SOLO ? 1 : (SCRIPT_PVP_30_WAVES ? 5 : 30))
      assert.equal(result.modelApiCalls, 0)
      assert.equal(result.outcome, 'WIN',
        'The script-only local combat reflex did not defeat all 30 zombies: ' + JSON.stringify(result))
      return
    }

    if (AUTONOMOUS_SURVIVAL) {
      assert.ok(LIVE_API, 'The staged survival benchmark requires the live model API.')
      const preparation = await runAutonomousSurvivalBenchmark(engine, events)
      const preparationApiUsage = preparation.apiUsage || []
      let siege
      if (Number(engine.status().health) > 0) {
        siege = await runLiveApiCombatDecisions(engine, events, preparation)
      } else {
        siege = {
          outcome: 'NOT_STARTED_PLAYER_DIED',
          enemiesSpawned: 0,
          enemiesRemaining: null,
          healthAtStart: preparation.healthAtEnd,
          healthAtEnd: engine.status().health,
          apiError: null
        }
      }
      const siegeModelParticipated = Boolean(
        siege && !siege.apiError && Number(siege.modelTurns) > 0 &&
        Number(siege.strategyScriptCalls) >= 1 &&
        Number(siege.backgroundAttackRequests) >= 1
      )
      const combined = {
        controller: 'continuous-preparation-then-30-zombie-siege',
        model: process.env.SYN_API_MODEL,
        worldContinuity: true,
        inventoryContinuity: true,
        preparation,
        siege,
        validation: {
          preparationApiCompleted: preparation.outcome === 'SURVIVED',
          siegeApiCompleted: Boolean(siege && !siege.apiError && Number(siege.modelTurns) > 0),
          modelChangedCombatStrategy: Boolean(siege && Number(siege.strategyScriptCalls) >= 1),
          modelRequestedExecutorOwnedAttack: Boolean(siege && Number(siege.backgroundAttackRequests) >= 1),
          siegeModelParticipated
        },
        apiUsage: [...preparationApiUsage, ...(siege.apiUsage || [])],
        outcome: preparation.outcome === 'SURVIVED' && siege.outcome === 'WIN' && siegeModelParticipated
          ? 'WIN'
          : (siege.outcome === 'DEATH' || siege.outcome === 'NOT_STARTED_PLAYER_DIED' ? 'DEATH' : 'INCOMPLETE')
      }
      if (process.env.SYN_AUTONOMY_REPORT) {
        fs.writeFileSync(process.env.SYN_AUTONOMY_REPORT, JSON.stringify(combined, null, 2), 'utf8')
      }
      process.stdout.write(JSON.stringify({ stagedAutonomousSurvivalBenchmark: combined }, null, 2))
      assert.equal(combined.outcome, 'WIN',
        'The continuous preparation plus 30-zombie siege benchmark did not pass: ' + JSON.stringify(combined))
      return
    }

    const fixture = createFixture(engine)
    const treeFixture = createNaturalTreeFixture(engine)
    await waitUntil(
      () => engine.status().nearbyEntities.some(entity => entity.name === 'zombie'),
      'the seeded zombie to appear in the bot observation',
      15000
    )
    await sleep(800)
    const fixtureObservation = engine.status()
    const fixtureZombies = fixtureObservation.nearbyEntities.filter(entity => entity.name === 'zombie')
    const unrelatedHostiles = fixtureObservation.nearbyEntities.filter(entity =>
      entity.type === 'hostile' && entity.name !== 'zombie' && Number(entity.distance) <= 16
    )
    assert.equal(fixtureZombies.length, 1,
      'The test world must contain exactly one seeded zombie: ' + JSON.stringify(fixtureObservation.nearbyEntities))
    assert.equal(unrelatedHostiles.length, 0,
      'Unrelated hostile mobs contaminated the test world: ' + JSON.stringify(unrelatedHostiles))

    let treeMissionBenchmark
    let nextModelRequestId = 1
    if (LIVE_API) {
      // Remove the separate one-log fixture so the model must harvest the five-log tree.
      rcon('setblock', fixture.log.x, fixture.log.y, fixture.log.z, 'air')
      rcon('give', USERNAME, 'minecraft:stone_axe', '1')
      treeMissionBenchmark = await runLiveApiTreeDecision(engine, treeFixture)
      nextModelRequestId = treeMissionBenchmark.nextRequestId
      assert.equal(treeMissionBenchmark.outcome, 'PASS',
        'The model-directed natural-tree harvest failed: ' + JSON.stringify(treeMissionBenchmark))
    } else {
      treeMissionBenchmark = await runTreeMissionBenchmark(engine, treeFixture, events)
    }
    // The bot finishes tree work at the tree, so place the next single-log
    // resource target near its actual new position rather than at the old spawn.
    rcon('clear', USERNAME, 'minecraft:oak_log')
    repositionResourceFixturesNearBot(engine, fixture)
    process.stdout.write(JSON.stringify({ treeMissionBenchmark }, null, 2) + '\n')
    let executions = []
    if (!LIVE_API) {
      // Deterministic trials cover mining, crafting and the stationary target.
      // Keep the live-model trial focused on tree harvesting followed directly
      // by multi-mob combat, so unrelated API turns cannot mask combat behavior.
      executions = await runMockDecisions(engine, events)
      try {
        await waitUntil(() => {
          const status = engine.status()
          return itemCount(status, 'oak_planks') >= 4 &&
            itemCount(status, 'oak_log') === 0 &&
            itemCount(status, 'raw_iron') >= 1 &&
            itemCount(status, 'coal') >= 1 &&
            !status.nearbyEntities.some(entity => entity.name === 'zombie')
        }, 'verified wood collection, ore mining, crafting and zombie defeat', 60000)
      } catch (error) {
        process.stdout.write(JSON.stringify({
          resourceBenchmarkDebug: {
            executions,
            inventory: engine.status().inventory,
            nearbyBlocks: engine.status().nearbyBlocks,
            nearbyEntities: engine.status().nearbyEntities,
            position: engine.status().position,
            fixture
          }
        }) + '\n')
        throw error
      }
    }

    const finalStatus = engine.status()
    let combatBenchmark = null
    let pressureCombatBenchmark = null
    let knockbackProbe = null
    let liveApiCombatBenchmark = null
    if (LIVE_API) {
      liveApiCombatBenchmark = await runLiveApiCombatDecisions(engine, events)
    } else {
      combatBenchmark = await runCombatBenchmark(engine, events)
      pressureCombatBenchmark = await runPressureCombatBenchmark(engine, events)
      knockbackProbe = await runKnockbackProbe(engine, events)
    }
    if (!LIVE_API) {
      for (const required of ['collect_blocks', 'craft_item']) {
        assert.ok(
          executions.some(entry => entry.name === required && entry.status === 'ok'),
          'The decision loop did not successfully execute ' + required + '. Executions: ' + JSON.stringify(executions)
        )
      }
      const executorStartedCombat = events.some(event =>
        event.type === 'combat_auto_engage_triggered' || event.type === 'combat_attack_started'
      )
      const modelAcknowledgedCombat = executions.some(entry =>
        entry.name === 'attack_mob' && entry.status === 'ok'
      )
      assert.ok(executorStartedCombat || modelAcknowledgedCombat,
        'Neither the local reflex executor nor the model started combat. Events: ' +
        JSON.stringify(events.filter(event => /combat_/.test(String(event.type || ''))).slice(-20)) +
        '. Executions: ' + JSON.stringify(executions))
    }

    process.stdout.write(JSON.stringify({
      result: pressureCombatBenchmark && pressureCombatBenchmark.outcome === 'WIN' && combatBenchmark && combatBenchmark.outcome === 'WIN' && (!LIVE_API || (liveApiCombatBenchmark && liveApiCombatBenchmark.outcome === 'WIN')) ? 'PASS' : 'FAIL',
      trial: Number(process.env.SYN_TEST_TRIAL || 1),
      mode: LIVE_API ? 'live-openai-compatible-api' : 'deterministic-decision-double',
      apiUsage: API_USAGE.slice(),
      minecraftVersion: VERSION,
      username: USERNAME,
      fixture,
      treeMissionBenchmark,
      executions,
      finalInventory: finalStatus.inventory.items,
      miningDrops: {
        rawIron: itemCount(finalStatus, 'raw_iron'),
        coal: itemCount(finalStatus, 'coal')
      },
      remainingZombie: finalStatus.nearbyEntities.some(entity => entity.name === 'zombie'),
      combatBenchmark,
      pressureCombatBenchmark,
      knockbackProbe,
      liveApiCombatBenchmark
    }, null, 2) + '\n')
    assert.equal(treeMissionBenchmark.outcome, 'PASS',
      'The natural-tree gather_wood mission failed: ' + JSON.stringify(treeMissionBenchmark))
    if (LIVE_API) {
      assert.equal(liveApiCombatBenchmark.outcome, 'WIN',
        'The model-driven hard combat benchmark was not completed successfully: ' + JSON.stringify(liveApiCombatBenchmark))
      assert.ok(liveApiCombatBenchmark.strategyScriptCalls >= 1,
        'The live model did not execute any combat strategy script: ' + JSON.stringify(liveApiCombatBenchmark.actions))
      assert.ok(liveApiCombatBenchmark.backgroundAttackRequests >= 1,
        'The live model did not start the executor-owned background attack loop: ' + JSON.stringify(liveApiCombatBenchmark.actions))
    } else {
      assert.equal(combatBenchmark.outcome, 'WIN',
        'The active executor combat benchmark was not completed successfully: ' + JSON.stringify(combatBenchmark))
    }
    assert.equal(pressureCombatBenchmark.outcome, 'WIN',
      'Hard three-zombie pressure combat must be survived with every enemy defeated: ' + JSON.stringify(pressureCombatBenchmark))
  } finally {
    try { await engine.disconnect('SYN world-test completed') } catch (_) {}
    try { fs.rmSync(experienceFile, { force: true }) } catch (_) {}
  }
}

main().catch(error => {
  process.stderr.write('[SYN world-test] ' + String(error && error.stack || error) + '\n')
  process.exitCode = 1
})
