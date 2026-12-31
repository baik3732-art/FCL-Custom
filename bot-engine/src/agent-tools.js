'use strict'

const policy = require('./policy')

const DANGEROUS_BLOCKS = new Set([
  'air', 'cave_air', 'void_air', 'structure_void', 'barrier', 'bedrock',
  'command_block', 'chain_command_block', 'repeating_command_block'
])
const FUEL_PRIORITY = ['coal', 'charcoal', 'blaze_rod', 'dried_kelp_block', 'bamboo', 'oak_planks']
const FACE_OFFSETS = [
  [0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]
]

function delay (ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('Action cancelled.'))
    const timer = setTimeout(done, ms)
    function done () {
      if (signal) signal.removeEventListener('abort', cancel)
      resolve()
    }
    function cancel () {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      reject(new Error('Action cancelled.'))
    }
    if (signal) signal.addEventListener('abort', cancel, { once: true })
  })
}

function bounded (promise, timeoutMs, onCancel, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    let cancelling = false
    let cancelGuard = null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (cancelGuard) clearTimeout(cancelGuard)
      if (signal) signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve(value)
    }
    const cancelAndFinish = error => {
      if (settled || cancelling) return
      cancelling = true
      let cancellation
      try {
        cancellation = typeof onCancel === 'function' ? onCancel() : undefined
      } catch (_) {
        cancellation = undefined
      }
      // Give Mineflayer plugins a short grace period to finish their own
      // cancellation/cleanup before the next model-authored action can start.
      cancelGuard = setTimeout(() => finish(error), 5000)
      Promise.resolve(cancellation).then(
        () => finish(error),
        () => finish(error)
      )
    }
    const abort = () => cancelAndFinish(new Error('Action cancelled.'))
    const timer = setTimeout(
      () => cancelAndFinish(new Error('Action timed out after ' + timeoutMs + ' ms.')),
      timeoutMs
    )
    if (signal) {
      if (signal.aborted) return abort()
      signal.addEventListener('abort', abort, { once: true })
    }
    Promise.resolve(promise).then(
      value => { if (!cancelling) finish(null, value) },
      error => { if (!cancelling) finish(error) }
    )
  })
}

function integerCoordinate (value) {
  const n = Number(value)
  if (!Number.isFinite(n) || !Number.isInteger(n) || Math.abs(n) > 30000000) {
    throw new Error('World coordinates must be finite integers within the Minecraft world border.')
  }
  return n
}

function itemInfo (bot, name) {
  const key = String(name || '').trim().toLowerCase()
  if (!/^(?:[a-z0-9_.-]+:)?[a-z0-9_.-]{1,64}$/.test(key)) throw new Error('Invalid item or block identifier.')
  const found = bot.registry.itemsByName && bot.registry.itemsByName[key]
  if (!found || !Number.isInteger(found.id)) throw new Error('Unknown item: ' + key)
  return found
}

function executeAgentStep (bot, step, options = {}) {
  const signal = options.signal
  const home = options.home || null
  if (!bot || !bot.entity || !bot.entity.position) throw new Error('The bot is not in a world.')
  if (signal && signal.aborted) throw new Error('Action cancelled.')

  switch (step.tool) {
    case 'collect':
      return collectBlocks(bot, step, { signal, home })
    case 'craft':
      return craftItem(bot, step, signal)
    case 'smelt':
      return smeltItem(bot, step, signal)
    case 'equip':
      return equipItem(bot, step, signal)
    case 'use':
      return useItem(bot, step, signal)
    case 'move':
      return moveTo(bot, step, signal)
    case 'place':
      return placeBlock(bot, step, signal)
    case 'attack':
      return attackMob(bot, step, signal)
    case 'interact':
      return interactBlock(bot, step, signal)
    case 'deposit':
      return depositItems(bot, step, signal)
    case 'withdraw':
      return withdrawItem(bot, step, signal)
    case 'pickup':
      return pickupDrops(bot, step, signal)
    case 'fish':
      return fishForFood(bot, step, signal)
    case 'eat':
      return eatFood(bot, step, signal)
    case 'look':
      return lookAt(bot, step, signal)
    case 'wait':
      return waitFor(step, signal)
    default:
      throw new Error('Unsupported autonomous tool: ' + String(step.tool))
  }
}

async function collectBlocks (bot, step, context) {
  const names = step.blocks
  const ids = names.map(name => {
    const block = bot.registry.blocksByName && bot.registry.blocksByName[name]
    if (!block || !Number.isInteger(block.id)) throw new Error('Unknown block: ' + name)
    return block.id
  })
  const count = step.count
  const radius = step.radius || 48
  const positions = bot.findBlocks({ matching: [...new Set(ids)], maxDistance: radius, count: Math.min(128, count * 4) }) || []
  const origin = bot.entity.position
  const home = context.home
    ? new origin.constructor(context.home.x, context.home.y, context.home.z)
    : null
  const blocks = []
  for (const position of positions) {
    const block = bot.blockAt(position)
    if (!block || !block.diggable || DANGEROUS_BLOCKS.has(block.name)) continue
    if (block.position.distanceTo(origin) < 1.5) continue
    if (home && block.position.distanceTo(home) < 2) continue
    if (blocks.some(existing => existing.position.equals(block.position))) continue
    blocks.push(block)
    if (blocks.length >= count) break
  }
  if (!blocks.length) throw new Error('No reachable matching blocks were found in the observed area.')
  const before = bot.inventory.items().reduce((total, item) => total + (names.includes(item.name) ? item.count : 0), 0)
  await bounded(
    bot.collectBlock.collect(blocks),
    90000,
    () => {
      try { bot.pathfinder.setGoal(null) } catch (_) {}
      try { return bot.collectBlock.cancelTask() } catch (_) { return undefined }
    },
    context.signal
  )
  const after = bot.inventory.items().reduce((total, item) => total + (names.includes(item.name) ? item.count : 0), 0)
  return { tool: 'collect', targets: names, requestedBlocks: count, inventoryDelta: Math.max(0, after - before) }
}

async function craftItem (bot, step, signal) {
  const item = itemInfo(bot, step.item)
  const tableId = bot.registry.blocksByName && bot.registry.blocksByName.crafting_table
    ? bot.registry.blocksByName.crafting_table.id
    : null
  const table = Number.isInteger(tableId)
    ? bot.findBlock({ matching: tableId, maxDistance: 5, count: 1 })
    : null
  let recipes = bot.recipesFor(item.id, null, step.count, table || null)
  if (!recipes.length && table) recipes = bot.recipesFor(item.id, null, step.count, null)
  if (!recipes.length) throw new Error('No available recipe for ' + step.item + ' with current inventory and nearby crafting table.')
  const recipe = recipes[0]
  const outputPerCraft = Math.max(1, Number(recipe.result && recipe.result.count) || 1)
  const craftCount = Math.max(1, Math.ceil(step.count / outputPerCraft))
  await bounded(bot.craft(recipe, craftCount, recipe.requiresTable ? table : null), 45000, () => {
    try { bot.stopDigging() } catch (_) {}
  }, signal)
  return { tool: 'craft', item: step.item, requested: step.count, crafts: craftCount }
}

async function smeltItem (bot, step, signal) {
  const input = itemInfo(bot, step.item)
  const furnaceNames = ['furnace', 'blast_furnace']
  const furnaceIds = furnaceNames.map(name => bot.registry.blocksByName && bot.registry.blocksByName[name])
    .filter(Boolean).map(block => block.id)
  if (!furnaceIds.length) throw new Error('Furnace blocks are unavailable in this Minecraft registry.')
  const furnaceBlock = bot.findBlock({ matching: furnaceIds, maxDistance: 6, count: 1 })
  if (!furnaceBlock) throw new Error('No furnace or blast furnace is nearby; craft and place one first.')
  const fuel = step.fuel
    ? bot.inventory.items().find(item => item.name === step.fuel)
    : FUEL_PRIORITY.map(name => bot.inventory.items().find(item => item.name === name)).find(Boolean)
  if (!fuel) throw new Error(step.fuel ? 'Selected furnace fuel is not in inventory: ' + step.fuel : 'No usable furnace fuel is in the inventory.')
  const furnace = await bounded(bot.openFurnace(furnaceBlock), 15000, () => {
    try { bot.closeWindow() } catch (_) {}
  }, signal)
  try {
    await bounded(furnace.putInput(input.id, null, step.count), 12000, () => {}, signal)
    await bounded(furnace.putFuel(fuel.type, null, Math.max(1, Math.ceil(step.count / 8))), 12000, () => {}, signal)
    const deadline = Date.now() + Math.min(240000, 30000 + step.count * 12000)
    while (Date.now() < deadline) {
      if (signal && signal.aborted) throw new Error('Action cancelled.')
      const remaining = furnace.inputItem()
      if (!remaining) {
        const output = furnace.outputItem()
        if (output) {
          const result = await bounded(furnace.takeOutput(), 12000, () => {}, signal)
          return { tool: 'smelt', input: step.item, output: result && result.name || null, count: result && result.count || 0 }
        }
      }
      if (!furnace.fuel || furnace.fuel <= 0.001) throw new Error('The furnace ran out of fuel before smelting completed.')
      await delay(1000, signal)
    }
    throw new Error('Smelting did not finish before the action deadline.')
  } finally {
    try { furnace.close() } catch (_) {}
  }
}

async function equipItem (bot, step, signal) {
  const item = bot.inventory.items().find(entry => entry.name === step.item)
  if (!item) throw new Error('Item is not in inventory: ' + step.item)
  await bounded(bot.equip(item, step.slot || 'hand'), 12000, () => {}, signal)
  return { tool: 'equip', item: step.item, slot: step.slot || 'hand' }
}

async function useItem (bot, step, signal) {
  const item = bot.inventory.items().find(entry => entry.name === step.item)
  if (!item) throw new Error('Item is not in inventory: ' + step.item)
  await bounded(bot.equip(item, 'hand'), 10000, () => {}, signal)
  try {
    bot.activateItem()
    await delay(step.durationMs, signal)
  } finally {
    try { bot.deactivateItem() } catch (_) {}
  }
  return { tool: 'use', item: item.name, durationMs: step.durationMs }
}

async function moveTo (bot, step, signal) {
  const x = integerCoordinate(step.x)
  const y = integerCoordinate(step.y)
  const z = integerCoordinate(step.z)
  if (y < -64 || y > 320) throw new Error('The requested Y coordinate is outside the supported world height.')
  const { GoalNear } = require('mineflayer-pathfinder').goals
  const radius = step.radius || 2
  const goal = new GoalNear(x, y, z, radius)
  await bounded(bot.pathfinder.goto(goal), 90000, () => {
    try { bot.pathfinder.setGoal(null) } catch (_) {}
    try { bot.clearControlStates() } catch (_) {}
  }, signal)
  return { tool: 'move', position: { x, y, z } }
}

async function placeBlock (bot, step, signal) {
  const x = integerCoordinate(step.x)
  const y = integerCoordinate(step.y)
  const z = integerCoordinate(step.z)
  if (y < -64 || y > 320) throw new Error('The requested Y coordinate is outside the supported world height.')
  const target = new bot.entity.position.constructor(x, y, z)
  if (target.distanceTo(bot.entity.position) > 6) throw new Error('Move closer before placing this block.')
  const targetBlock = bot.blockAt(target)
  if (!targetBlock || (targetBlock.name !== 'air' && targetBlock.boundingBox !== 'empty')) {
    throw new Error('The target position is not empty.')
  }
  const item = bot.inventory.items().find(entry => entry.name === step.item)
  if (!item) throw new Error('Building item is not in inventory: ' + step.item)
  let reference = null
  let face = null
  for (const [dx, dy, dz] of FACE_OFFSETS) {
    const candidate = bot.blockAt(new target.constructor(x - dx, y - dy, z - dz))
    if (!candidate || candidate.name === 'air' || candidate.boundingBox !== 'block') continue
    reference = candidate
    face = new target.constructor(dx, dy, dz)
    break
  }
  if (!reference || !face) throw new Error('No solid adjacent block can support placement.')
  await bounded(bot.equip(item, 'hand'), 10000, () => {}, signal)
  await bounded(bot.placeBlock(reference, face), 15000, () => {
    try { bot.clearControlStates() } catch (_) {}
  }, signal)
  return { tool: 'place', item: step.item, position: { x, y, z } }
}

async function attackMob (bot, step, signal) {
  const targetName = String(step.target || '').toLowerCase()
  const target = Object.values(bot.entities || {})
    .filter(entity => entity && entity.type === 'mob' && entity.name === targetName && entity.position && entity.isValid !== false)
    .map(entity => ({ entity, distance: entity.position.distanceTo(bot.entity.position) }))
    .filter(value => Number.isFinite(value.distance) && value.distance <= 48)
    .sort((a, b) => a.distance - b.distance)[0]
  if (!target) throw new Error('No matching mob is currently visible: ' + targetName)
  if (targetName === 'creeper' && target.distance <= 8) throw new Error('A creeper is too close for a melee approach; retreat first.')
  await bounded(bot.pvp.attack(target.entity), 60000, () => {
    try { bot.pvp.stop() } catch (_) {}
    try { bot.pvp.forceStop() } catch (_) {}
    try { bot.pathfinder.setGoal(null) } catch (_) {}
  }, signal)
  return { tool: 'attack', target: targetName, distance: Number(target.distance.toFixed(1)) }
}

async function interactBlock (bot, step, signal) {
  const blockInfo = bot.registry.blocksByName && bot.registry.blocksByName[step.block]
  if (!blockInfo || !Number.isInteger(blockInfo.id)) throw new Error('Unknown block to interact with: ' + step.block)
  const block = bot.findBlock({ matching: blockInfo.id, maxDistance: 6, count: 1 })
  if (!block) throw new Error('The requested block is not nearby: ' + step.block)
  await bounded(bot.activateBlock(block), 12000, () => {}, signal)
  return { tool: 'interact', block: step.block }
}

async function depositItems (bot, step, signal) {
  const chestNames = ['chest', 'trapped_chest', 'barrel']
  const chestIds = chestNames.map(name => bot.registry.blocksByName && bot.registry.blocksByName[name])
    .filter(Boolean).map(block => block.id)
  const chest = chestIds.length ? bot.findBlock({ matching: chestIds, maxDistance: 6, count: 1 }) : null
  if (!chest) throw new Error('No nearby chest or barrel is available.')
  const container = await bounded(bot.openContainer(chest), 12000, () => {}, signal)
  const selected = new Set(step.items)
  let deposited = 0
  try {
    for (const item of bot.inventory.items()) {
      if (signal && signal.aborted) throw new Error('Action cancelled.')
      if (selected.size ? !selected.has(item.name) : !policy.isStorableItem(item.name)) continue
      await bounded(container.deposit(item.type, item.metadata, item.count), 12000, () => {}, signal)
      deposited += item.count
    }
  } finally {
    try { container.close() } catch (_) {}
  }
  return { tool: 'deposit', deposited }
}

async function pickupDrops (bot, step, signal) {
  const drops = Object.values(bot.entities || {})
    .filter(entity => entity && entity.position &&
      (entity.name === 'item' || entity.objectType === 'Item') &&
      entity.isValid !== false)
    .map(entity => ({ entity, distance: entity.position.distanceTo(bot.entity.position) }))
    .filter(value => Number.isFinite(value.distance) && value.distance <= 32)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, step.count)
    .map(value => value.entity)
  if (!drops.length) throw new Error('No visible item drops were found nearby.')
  const before = bot.inventory.items().reduce((total, item) => total + item.count, 0)
  await bounded(bot.collectBlock.collect(drops), 45000, () => {
    try { bot.pathfinder.setGoal(null) } catch (_) {}
    try { return bot.collectBlock.cancelTask() } catch (_) { return undefined }
  }, signal)
  const after = bot.inventory.items().reduce((total, item) => total + item.count, 0)
  return { tool: 'pickup', drops: drops.length, inventoryDelta: Math.max(0, after - before) }
}

async function withdrawItem (bot, step, signal) {
  const chestNames = ['chest', 'trapped_chest', 'barrel']
  const chestIds = chestNames.map(name => bot.registry.blocksByName && bot.registry.blocksByName[name])
    .filter(Boolean).map(block => block.id)
  const chest = chestIds.length ? bot.findBlock({ matching: chestIds, maxDistance: 6, count: 1 }) : null
  if (!chest) throw new Error('No nearby chest or barrel is available.')
  const item = itemInfo(bot, step.item)
  const container = await bounded(bot.openContainer(chest), 12000, () => {}, signal)
  try {
    const result = await bounded(container.withdraw(item.id, null, step.count), 12000, () => {}, signal)
    return { tool: 'withdraw', item: step.item, count: result && result.count ? result.count : step.count }
  } finally {
    try { container.close() } catch (_) {}
  }
}

async function fishForFood (bot, step, signal) {
  const rod = bot.inventory.items().find(item => item.name === 'fishing_rod')
  if (!rod) throw new Error('A fishing rod is not available in inventory.')
  await bounded(bot.equip(rod, 'hand'), 10000, () => {}, signal)
  const timeout = Math.max(15000, Math.min(180000, step.maxWaitSeconds * 1000))
  await bounded(bot.fish(), timeout, () => {
    try { bot.deactivateItem() } catch (_) {}
    try { bot.clearControlStates() } catch (_) {}
  }, signal)
  return { tool: 'fish', food: bot.inventory.items().filter(item => /^(?:cod|salmon|tropical_fish|pufferfish)$/.test(item.name)).reduce((total, item) => total + item.count, 0) }
}

async function eatFood (bot, step, signal) {
  const food = step.item
    ? bot.inventory.items().find(item => item.name === step.item)
    : bot.inventory.items().find(item => policy.FOOD_ITEMS.has(item.name))
  if (!food) throw new Error(step.item ? 'Selected food is not in inventory: ' + step.item : 'No known food item is available in inventory.')
  await bounded(bot.equip(food, 'hand'), 10000, () => {}, signal)
  await bounded(bot.consume(), 20000, () => {
    try { bot.deactivateItem() } catch (_) {}
  }, signal)
  return { tool: 'eat', item: food.name, food: bot.food }
}

async function lookAt (bot, step, signal) {
  const x = Number(step.x)
  const y = Number(step.y)
  const z = Number(step.z)
  if (![x, y, z].every(Number.isFinite)) throw new Error('Look target must contain finite coordinates.')
  const target = new bot.entity.position.constructor(x, y, z)
  await bounded(bot.lookAt(target, true), 10000, () => {}, signal)
  return { tool: 'look', position: { x, y, z } }
}

async function waitFor (step, signal) {
  await delay(step.seconds * 1000, signal)
  return { tool: 'wait', seconds: step.seconds }
}

module.exports = { executeAgentStep }
