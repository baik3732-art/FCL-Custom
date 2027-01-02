'use strict'

const policy = require('./policy')
const navigation = require('./navigation')
const { orbitControls, predictProjectileDodge, relativeOrbitStep, selectMultiThreatStep, wrapAngle } = require('./pvp-tactics')

const DANGEROUS_BLOCKS = new Set([
  'air', 'cave_air', 'void_air', 'structure_void', 'barrier', 'bedrock',
  'command_block', 'chain_command_block', 'repeating_command_block'
])
const FUEL_PRIORITY = ['coal', 'charcoal', 'blaze_rod', 'dried_kelp_block', 'bamboo', 'oak_planks']
const COLLECT_ONE_TIMEOUT_MS = 30000

// Mineflayer uses minecraft-data's entity taxonomy, not a single "mob" type.
// In current registries zombies are "hostile", animals "animal", villagers
// "passive", etc. Keep this an allowlist: projectiles, dropped items, objects,
// armor stands, players and unknown entities must never become mob targets.
const ATTACKABLE_ENTITY_TYPES = new Set([
  'mob', 'hostile', 'animal', 'passive', 'water_creature', 'water_ambient', 'ambient'
])
const ATTACKABLE_ENTITY_KINDS = new Set(['Hostile mobs', 'Passive mobs'])
const NON_ATTACKABLE_ENTITY_TYPES = new Set([
  'player', 'projectile', 'other', 'object', 'orb', 'global', 'vehicle', 'living'
])

function registryName (value) {
  const name = String(value || '').trim().toLowerCase()
  return name.startsWith('minecraft:') ? name.slice('minecraft:'.length) : name
}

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

function cancelAndWait (operation, cancel) {
  return () => {
    let cleanup
    try { cleanup = typeof cancel === 'function' ? cancel() : undefined } catch (_) { cleanup = undefined }
    return Promise.all([
      Promise.resolve(cleanup).catch(() => undefined),
      Promise.resolve(operation).catch(() => undefined)
    ])
  }
}

async function withPathDigging (movements, allowDigging, operation) {
  if (!movements || typeof allowDigging !== 'boolean') return operation()
  const previous = movements.canDig
  movements.canDig = allowDigging
  try {
    return await operation()
  } finally {
    movements.canDig = previous
  }
}

/**
 * collectblock 1.6.0 uses safeToBreak for both path digging and harvesting.
 * With SYN's default canDig=false, the plugin silently skips even the selected
 * target. Allow only this target through safeToBreak; other route blocks remain
 * protected from path mining.
 */
async function withTargetBlocksDigging (movements, targets, operation) {
  const blocks = (Array.isArray(targets) ? targets : [targets]).filter(target => target && target.position)
  if (!movements || typeof movements.safeToBreak !== 'function' || blocks.length === 0) {
    return operation()
  }

  const targetKeys = new Set(blocks.map(block => {
    const position = block.position
    return position.x + ',' + position.y + ',' + position.z
  }))
  const originalSafeToBreak = movements.safeToBreak
  const targetAwareSafeToBreak = function (block) {
    const position = block && block.position
    const key = position ? position.x + ',' + position.y + ',' + position.z : ''
    if (!targetKeys.has(key) || this.canDig) return originalSafeToBreak.call(this, block)
    const previousCanDig = this.canDig
    this.canDig = true
    try {
      return originalSafeToBreak.call(this, block)
    } finally {
      this.canDig = previousCanDig
    }
  }
  movements.safeToBreak = targetAwareSafeToBreak

  try {
    return await operation()
  } finally {
    if (movements.safeToBreak === targetAwareSafeToBreak) {
      movements.safeToBreak = originalSafeToBreak
    }
  }
}

async function withTargetBlockDigging (movements, target, operation) {
  return withTargetBlocksDigging(movements, [target], operation)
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
  const lookupName = registryName(key)
  const found = bot.registry.itemsByName && bot.registry.itemsByName[lookupName]
  if (!found || !Number.isInteger(found.id)) throw new Error('Unknown item: ' + key)
  return found
}

function withCombatTacticalControl (options, action, operation) {
  const controller = options && options.combatController
  if (controller && typeof controller.withTacticalAction === 'function') {
    return controller.withTacticalAction(action, operation)
  }
  return operation()
}

function executeAgentStep (bot, step, options = {}) {
  const signal = options.signal
  const home = options.home || null
  if (!bot || !bot.entity || !bot.entity.position) throw new Error('The bot is not in a world.')
  if (signal && signal.aborted) throw new Error('Action cancelled.')

  switch (step.tool) {
    case 'collect':
      return collectBlocks(bot, step, { signal, home, movements: options.movements })
    case 'craft':
      return craftItem(bot, step, signal)
    case 'smelt':
      return smeltItem(bot, step, signal)
    case 'equip':
      return withCombatTacticalControl(options, 'equip_item', () => equipItem(bot, step, signal))
    case 'use':
      return withCombatTacticalControl(options, 'use_item', () => useItem(bot, step, signal))
    case 'use_on_block':
      return withCombatTacticalControl(options, 'use_item_on_block', () => useItemOnBlock(bot, step, signal))
    case 'move':
      return withCombatTacticalControl(options, 'move_to', () => moveTo(bot, step, signal, options.movements))
    case 'place':
      return withCombatTacticalControl(options, 'place_block', () => placeBlock(bot, step, signal))
    case 'attack':
      return options.combatController
        ? options.combatController.engage(step.target)
        : attackMob(bot, step, signal, options.strategyProvider)
    case 'combat_mode':
      if (!options.combatController) throw new Error('Combat controller is unavailable.')
      return options.combatController.applyStrategy(step)
    case 'reposition':
      if (!options.combatController) throw new Error('Combat controller is unavailable.')
      return options.combatController.reposition(step.mode)
    case 'retreat':
      if (!options.combatController) throw new Error('Combat controller is unavailable.')
      return options.combatController.retreat(step.distance)
    case 'consume':
      return options.combatController
        ? options.combatController.consumeAvailableFood(step.item)
        : eatFood(bot, step, signal)
    case 'switch_weapon':
      return withCombatTacticalControl(options, 'switch_weapon', () => equipMeleeWeapon(bot, step.item))
    case 'goto':
      if (!options.combatController) throw new Error('Combat controller is unavailable.')
      return options.combatController.goto(step)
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
    case 'inspect_area':
      return inspectArea(bot, step, signal)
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
    const block = bot.registry.blocksByName && bot.registry.blocksByName[registryName(name)]
    if (!block || !Number.isInteger(block.id)) throw new Error('Unknown block: ' + name)
    return block.id
  })
  const count = step.count
  const radius = step.radius || 48
  const matching = [...new Set(ids)]
  const home = context.home
    ? new bot.entity.position.constructor(context.home.x, context.home.y, context.home.z)
    : null
  // Avoid repeating one target inside this tool invocation, but do not
  // blacklist it across planner turns: the model may change position or method.
  const attempted = new Set()
  const candidateBlocks = () => {
    const positions = bot.findBlocks({ matching, maxDistance: radius, count: 128 }) || []
    const current = bot.entity.position
    return positions.map(position => bot.blockAt(position)).filter(block => {
      if (!block || !block.position || !block.diggable || DANGEROUS_BLOCKS.has(block.name)) return false
      const key = block.position.x + ',' + block.position.y + ',' + block.position.z
      if (attempted.has(key)) return false
      // Adjacent target blocks are valid mining targets (distance is commonly 1.0).
      // Only reject a block whose center is effectively inside the bot's own cell.
      if (block.position.distanceTo(current) < 0.5) return false
      if (home && block.position.distanceTo(home) < 2) return false
      return true
    }).sort((left, right) => left.position.distanceTo(current) - right.position.distanceTo(current))
  }
  let searchedOutward = false
  if (candidateBlocks().length === 0 && radius >= 24) {
    searchedOutward = true
    await navigation.searchOutward(bot, () => candidateBlocks().length > 0, {
      signal: context.signal,
      legDistance: Math.min(28, Math.max(12, Math.floor(radius / 2))),
      legTimeoutMs: 12000
    })
  }
  const inventoryTotal = () => bot.inventory.items().reduce((total, item) => total + item.count, 0)
  const waitForInventoryIncrease = async itemCountBefore => {
    const deadline = Date.now() + 1500
    while (inventoryTotal() <= itemCountBefore && Date.now() < deadline) {
      await delay(50, context.signal)
    }
    return inventoryTotal() > itemCountBefore
  }
  const before = inventoryTotal()
  let collectedBlocks = 0
  let attempts = 0
  const maxAttempts = Math.min(128, Math.max(16, count * 4))
  const failures = []
  while (collectedBlocks < count && attempts < maxAttempts) {
    if (context.signal && context.signal.aborted) throw new Error('Action cancelled.')
    const block = candidateBlocks()[0]
    if (!block) {
      if (!searchedOutward && radius >= 24) {
        searchedOutward = true
        const found = await navigation.searchOutward(bot, () => candidateBlocks().length > 0, {
          signal: context.signal,
          legDistance: Math.min(28, Math.max(12, Math.floor(radius / 2))),
          legTimeoutMs: 12000
        })
        if (found) continue
      }
      break
    }
    const key = block.position.x + ',' + block.position.y + ',' + block.position.z
    attempted.add(key)
    attempts++
    const itemCountBefore = inventoryTotal()
    const operation = bot.collectBlock.collect([block])
    try {
      await withTargetBlockDigging(context.movements, block, () =>
        withPathDigging(context.movements, step.allowDigging, () => bounded(
          operation, COLLECT_ONE_TIMEOUT_MS,
          cancelAndWait(operation, () => {
            try { bot.pathfinder.setGoal(null) } catch (_) {}
            try { return bot.collectBlock.cancelTask() } catch (_) { return undefined }
          }),
          context.signal
        ))
      )
      const inventoryIncreased = await waitForInventoryIncrease(itemCountBefore)
      const remainingBlock = bot.blockAt(block.position)
      const targetRemoved = !remainingBlock || remainingBlock.type !== block.type
      if (inventoryIncreased) {
        // The inventory packet is authoritative. Mineflayer can briefly retain
        // a stale block object after the server has already accepted the dig.
        collectedBlocks++
      } else {
        failures.push(block.name + ' at ' + key + ': ' +
          (targetRemoved
            ? 'target block was removed but its drop did not enter inventory'
            : 'collection plugin completed without breaking target block (check canDig/safeToBreak or reachability)'))
      }
    } catch (error) {
      if (context.signal && context.signal.aborted) throw error
      let inventoryIncreased = false
      try { inventoryIncreased = await waitForInventoryIncrease(itemCountBefore) } catch (waitError) {
        if (context.signal && context.signal.aborted) throw waitError
      }
      const remainingBlock = bot.blockAt(block.position)
      const targetRemoved = !remainingBlock || remainingBlock.type !== block.type
      if (inventoryIncreased) collectedBlocks++
      else failures.push(block.name + ' at ' + key + ': ' + String(error && error.message || error).slice(0, 120))
    }
  }
  const inventoryDelta = Math.max(0, inventoryTotal() - before)
  if (collectedBlocks <= 0) {
    const detail = failures.slice(0, 3).join('; ')
    throw new Error('No matching blocks could be collected after ' + attempts +
      ' individual target attempt(s).' + (detail ? ' Recent failures: ' + detail : ''))
  }
  return {
    tool: 'collect', targets: names, requestedBlocks: count,
    collectedBlocks, attemptedBlocks: attempts,
    skippedUnreachable: failures.length, inventoryDelta
  }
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
  const operation = bot.craft(recipe, craftCount, recipe.requiresTable ? table : null)
  await bounded(operation, 45000, cancelAndWait(operation, () => {
    try { bot.stopDigging() } catch (_) {}
    try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch (_) {}
  }), signal)
  return { tool: 'craft', item: step.item, requested: step.count, crafts: craftCount }
}

async function smeltItem (bot, step, signal) {
  const input = itemInfo(bot, step.item)
  const furnaceNames = ['furnace', 'blast_furnace', 'smoker']
  const furnaceIds = furnaceNames.map(name => bot.registry.blocksByName && bot.registry.blocksByName[registryName(name)])
    .filter(Boolean).map(block => block.id)
  if (!furnaceIds.length) throw new Error('Furnace blocks are unavailable in this Minecraft registry.')
  const furnaceBlock = bot.findBlock({ matching: furnaceIds, maxDistance: 6, count: 1 })
  if (!furnaceBlock) throw new Error('No furnace or blast furnace is nearby; craft and place one first.')
  const fuel = step.fuel
    ? bot.inventory.items().find(item => item.name === registryName(step.fuel))
    : FUEL_PRIORITY.map(name => bot.inventory.items().find(item => item.name === name)).find(Boolean)
  if (!fuel) throw new Error(step.fuel ? 'Selected furnace fuel is not in inventory: ' + step.fuel : 'No usable furnace fuel is in the inventory.')
  const opening = bot.openFurnace(furnaceBlock)
  const furnace = await bounded(opening, 15000, cancelAndWait(opening, () => {
    try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch (_) {}
  }), signal)
  try {
    const putInput = furnace.putInput(input.id, null, step.count)
    await bounded(putInput, 12000, cancelAndWait(putInput, () => {
      try { bot.closeWindow(furnace) } catch (_) {}
    }), signal)
    const fuelCount = step.fuelCount || Math.max(1, Math.ceil(step.count / 8))
    if (fuel.count < fuelCount) throw new Error('Not enough selected fuel: ' + fuel.name)
    const putFuel = furnace.putFuel(fuel.type, null, fuelCount)
    await bounded(putFuel, 12000, cancelAndWait(putFuel, () => {
      try { bot.closeWindow(furnace) } catch (_) {}
    }), signal)
    const deadline = Date.now() + Math.min(240000, 30000 + step.count * 12000)
    while (Date.now() < deadline) {
      if (signal && signal.aborted) throw new Error('Action cancelled.')
      const remaining = furnace.inputItem()
      if (!remaining) {
        const output = furnace.outputItem()
        if (output) {
          const takeOutput = furnace.takeOutput()
          const result = await bounded(takeOutput, 12000, cancelAndWait(takeOutput, () => {
            try { bot.closeWindow(furnace) } catch (_) {}
          }), signal)
          return { tool: 'smelt', input: step.item, output: result && result.name || null, count: result && result.count || 0 }
        }
      }
      if (!furnace.fuel || furnace.fuel <= 0.001) throw new Error('The furnace ran out of fuel before smelting completed.')
      await delay(1000, signal)
    }
    throw new Error('Smelting did not finish before the action deadline.')
  } finally {
    try { bot.closeWindow(furnace) } catch (_) {}
  }
}

async function equipItem (bot, step, signal) {
  const item = bot.inventory.items().find(entry => entry.name === registryName(step.item))
  if (!item) throw new Error('Item is not in inventory: ' + step.item)
  const operation = bot.equip(item, step.slot || 'hand')
  await bounded(operation, 12000, cancelAndWait(operation), signal)
  return { tool: 'equip', item: step.item, slot: step.slot || 'hand' }
}

async function useItem (bot, step, signal) {
  const wanted = registryName(step.item)
  let item = null
  let offhand = false
  if (String(wanted).includes('shield')) {
    const entityOffhand = bot.entity && Array.isArray(bot.entity.equipment) ? bot.entity.equipment[1] : null
    if (entityOffhand && entityOffhand.name === wanted) {
      item = entityOffhand
      offhand = true
    } else {
      let offhandIndex = -1
      try { offhandIndex = bot.getEquipmentDestSlot('off-hand') } catch (_) {}
      const equipped = Number.isInteger(offhandIndex) && bot.inventory && bot.inventory.slots
        ? bot.inventory.slots[offhandIndex]
        : null
      if (equipped && equipped.name === wanted) {
        item = equipped
        offhand = true
      } else {
        item = bot.inventory.items().find(entry => entry.name === wanted)
        if (item) {
          const equip = bot.equip(item, 'off-hand')
          await bounded(equip, 10000, cancelAndWait(equip), signal)
          offhand = true
        }
      }
    }
  } else {
    item = bot.inventory.items().find(entry => entry.name === wanted)
  }
  if (!item) throw new Error('Item is not in inventory or an available equipment slot: ' + step.item)
  if (!offhand) {
    const equip = bot.equip(item, 'hand')
    await bounded(equip, 10000, cancelAndWait(equip), signal)
  }
  try {
    bot.activateItem(offhand)
    await delay(step.durationMs, signal)
  } finally {
    try { bot.deactivateItem() } catch (_) {}
  }
  return { tool: 'use', item: item.name, slot: offhand ? 'off-hand' : 'hand', durationMs: step.durationMs }
}

async function moveTo (bot, step, signal, movements) {
  const x = integerCoordinate(step.x)
  const y = integerCoordinate(step.y)
  const z = integerCoordinate(step.z)
  if (y < -64 || y > 320) throw new Error('The requested Y coordinate is outside the supported world height.')
  const radius = step.radius || 2
  const result = await withPathDigging(movements, step.allowDigging, () => navigation.walkToward(
    bot, () => ({ x, y, z }), radius,
    { signal, timeoutMs: 45000, longTravelBlocks: 48, noProgressMs: 20000, maxTravelMs: 600000, pollMs: 300 }
  ))
  return { tool: 'move', position: { x, y, z }, arrivedDistance: result.distance, elapsedMs: result.elapsedMs }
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
  const item = bot.inventory.items().find(entry => entry.name === registryName(step.item))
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
  const equip = bot.equip(item, 'hand')
  await bounded(equip, 10000, cancelAndWait(equip), signal)
  const placement = bot.placeBlock(reference, face)
  await bounded(placement, 15000, cancelAndWait(placement, () => {
    try { bot.clearControlStates() } catch (_) {}
  }), signal)
  return { tool: 'place', item: step.item, position: { x, y, z } }
}

const WEAPON_TIER = Object.freeze({
  wooden: 1, gold: 1, stone: 2, iron: 3, diamond: 4, netherite: 5
})

function meleeWeaponScore (name) {
  const normalized = String(name || '').toLowerCase()
  const match = normalized.match(/^(wooden|gold|golden|stone|iron|diamond|netherite)_(sword|axe)$/)
  if (match) {
    const tier = match[1] === 'golden' ? WEAPON_TIER.gold : (WEAPON_TIER[match[1]] || 0)
    return tier * 10 + (match[2] === 'sword' ? 2 : 1)
  }
  if (normalized === 'mace') return 38
  if (normalized === 'trident') return 36
  if (normalized === 'spear') return 35
  return 0
}

function targetHasShield (target) {
  const equipment = Array.isArray(target && target.equipment) ? target.equipment : []
  return equipment.some(item => item && String(item.name || '').toLowerCase().includes('shield'))
}

async function equipBestMeleeWeapon (bot, target = null) {
  if (!bot || !bot.inventory) return null
  const items = bot.inventory.items()
  const shieldedTarget = targetHasShield(target)
  const candidates = items.filter(item => meleeWeaponScore(item.name) > 0)
  const axes = shieldedTarget ? candidates.filter(item => /_axe$/.test(item.name)) : []
  const pool = axes.length ? axes : candidates
  const best = pool.sort((a, b) => meleeWeaponScore(b.name) - meleeWeaponScore(a.name))[0]
  if (!best) return null
  if (bot.heldItem && (!shieldedTarget || /_axe$/.test(bot.heldItem.name)) && meleeWeaponScore(bot.heldItem.name) >= meleeWeaponScore(best.name)) {
    return bot.heldItem.name
  }
  await bot.equip(best, 'hand')
  return best.name
}

async function equipMeleeWeapon (bot, requestedItem) {
  if (requestedItem == null || String(requestedItem).trim() === '') {
    const equipped = await equipBestMeleeWeapon(bot)
    if (!equipped) throw new Error('No usable melee weapon is available.')
    return { tool: 'switch_weapon', item: equipped }
  }
  const requested = registryName(requestedItem)
  const item = bot && bot.inventory && bot.inventory.items()
    .find(entry => registryName(entry.name) === requested)
  if (!item) throw new Error('Requested weapon is not in inventory: ' + requested)
  if (meleeWeaponScore(item.name) <= 0) throw new Error('Requested item is not a supported melee weapon.')
  if (!bot.heldItem || registryName(bot.heldItem.name) !== registryName(item.name)) {
    await bot.equip(item, 'hand')
  }
  return { tool: 'switch_weapon', item: item.name }
}

function isAttackableMobEntity (entity, bot) {
  if (!entity || entity === (bot && bot.entity)) return false
  if (entity.type === 'player' || entity.username) return false
  if (NON_ATTACKABLE_ENTITY_TYPES.has(String(entity.type || '').toLowerCase())) return false
  const type = String(entity.type || '').toLowerCase()
  const kind = String(entity.kind || '')
  return ATTACKABLE_ENTITY_TYPES.has(type) || ATTACKABLE_ENTITY_KINDS.has(kind)
}

function hasEquippedOffhandShield (bot) {
  try {
    if (!bot) return false
    const entityOffhand = bot.entity && Array.isArray(bot.entity.equipment) ? bot.entity.equipment[1] : null
    if (entityOffhand && String(entityOffhand.name || '').toLowerCase().includes('shield')) return true
    if (!bot.inventory || typeof bot.getEquipmentDestSlot !== 'function') return false
    const slot = bot.getEquipmentDestSlot('off-hand')
    const item = bot.inventory.slots && bot.inventory.slots[slot]
    return Boolean(item && String(item.name || '').toLowerCase().includes('shield'))
  } catch (_) {
    return false
  }
}

function waitForPvpTargetEnd (bot, target) {
  let settled = false
  let targetGone = false
  let targetDead = false
  let finish = () => {}
  let detach = () => {}
  const promise = new Promise(resolve => {
    finish = outcome => {
      if (settled) return
      settled = true
      detach()
      resolve(outcome)
    }
    const isTarget = entity => entity === target || Boolean(entity && target && entity.id != null && entity.id === target.id)
    const onDead = entity => {
      if (isTarget(entity)) targetDead = true
    }
    const onGone = entity => {
      if (isTarget(entity)) targetGone = true
      // Entity disappearance alone is not proof of a kill: it can also mean
      // despawn, chunk unload or loss of tracking.
    }
    const onStopped = () => finish(targetDead ? 'target_killed' : targetGone ? 'target_lost' : 'pursuit_stopped')
    detach = () => {
      bot.removeListener('entityDead', onDead)
      bot.removeListener('entityGone', onGone)
      bot.removeListener('stoppedAttacking', onStopped)
    }
    bot.on('entityDead', onDead)
    bot.on('entityGone', onGone)
    bot.on('stoppedAttacking', onStopped)

    // The target can change between attack() resolving and these listeners
    // being attached. Absence without an entityDead event remains unconfirmed.
    if (!bot.pvp || bot.pvp.target !== target) {
      const absentFromWorld = target.isValid === false ||
        (target.id != null && bot.entities && bot.entities[target.id] !== target)
      queueMicrotask(() => finish(absentFromWorld ? 'target_lost' : 'pursuit_stopped'))
    }
  })
  return {
    promise,
    cancel: () => {
      if (settled) return
      try { bot.pvp.forceStop() } catch (_) {}
      if (!bot.pvp || bot.pvp.target !== target) finish('pursuit_stopped')
    }
  }
}


function safeCombatStand (bot, position) {
  if (!bot || typeof bot.blockAt !== 'function' || !position) return false
  const below = bot.blockAt(position.offset(0, -1, 0))
  const feet = bot.blockAt(position)
  const head = bot.blockAt(position.offset(0, 1, 0))
  if (!below || !feet || !head || below.boundingBox !== 'block') return false
  if (/magma|campfire|cactus/.test(String(below.name || ''))) return false
  for (const block of [feet, head]) {
    if (block.boundingBox === 'block') return false
    if (/lava|water|fire|cactus|sweet_berry|wither_rose|powder_snow|cobweb/.test(String(block.name || ''))) return false
  }
  return true
}

function releaseCombatControls (bot) {
  if (!bot || typeof bot.setControlState !== 'function') return
  for (const key of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) {
    try { bot.setControlState(key, false) } catch (_) {}
  }
}

// The model chooses whether to attack. While that action is active, the PVP
// plugin owns target tracking and attack cooldown; this layer adds safe
// spacing and lateral movement instead of walking straight into the target.
function selectRangedWeapon (bot) {
  if (!bot || !bot.inventory || typeof bot.inventory.items !== 'function') return null
  const items = bot.inventory.items()
  const hasArrow = items.some(item => ['arrow', 'spectral_arrow', 'tipped_arrow'].includes(String(item.name || '').toLowerCase()))
  const hasRocket = items.some(item => String(item.name || '').toLowerCase() === 'firework_rocket')
  const crossbow = items.find(item => String(item.name || '').toLowerCase() === 'crossbow')
  const bow = items.find(item => String(item.name || '').toLowerCase() === 'bow')
  const trident = items.find(item => String(item.name || '').toLowerCase() === 'trident')
  const spear = items.find(item => String(item.name || '').toLowerCase() === 'spear')
  if (crossbow && (hasArrow || hasRocket)) return { kind: 'crossbow', item: crossbow }
  if (bow && hasArrow) return { kind: 'bow', item: bow }
  if (trident) return { kind: 'trident', item: trident }
  if (spear) return { kind: 'spear', item: spear }
  return null
}

function crossbowItemKey (item) {
  return String(item && (item.slot != null ? item.slot : item.type != null ? item.type : item.name))
}

function isCrossbowLoaded (item) {
  try {
    const data = JSON.stringify(item && (item.nbt || item.components) || {})
    return /charged_projectiles/i.test(data) ||
      /["']Charged["']\s*:\s*(?:1|true)/i.test(data)
  } catch (_) {
    return false
  }
}

async function waitForRangedWindow (durationMs, signal, isTacticalActionActive) {
  const deadline = Date.now() + durationMs
  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw new Error('Action cancelled.')
    if (isTacticalActionActive()) return false
    await delay(Math.min(50, Math.max(1, deadline - Date.now())), signal)
  }
  return !isTacticalActionActive()
}

async function runRangedTactics (bot, target, shouldStop, signal, strategyProvider, isTacticalActionActive = () => false) {
  if (!target || !(target.type === 'player' || target.username) ||
      !bot.inventory || typeof bot.equip !== 'function' ||
      typeof bot.activateItem !== 'function' || typeof bot.deactivateItem !== 'function') return
  const crossbowStates = new Map()
  let nextShotAt = 0
  let lastNoAmmoNoticeAt = 0
  let lastStyle = null

  while (!shouldStop() && !(signal && signal.aborted) &&
      bot.entities && bot.entities[target.id] === target && target.isValid !== false) {
    if (isTacticalActionActive()) {
      await delay(50, signal)
      continue
    }
    const strategy = typeof strategyProvider === 'function' ? strategyProvider() || {} : {}
    const style = String(strategy.style || '').toUpperCase()
    if (lastStyle === 'SCHUETZE' && style !== 'SCHUETZE') {
      await equipBestMeleeWeapon(bot, target)
    }
    lastStyle = style
    const distance = target.position
      ? Math.hypot(target.position.x - bot.entity.position.x,
        target.position.y - bot.entity.position.y,
        target.position.z - bot.entity.position.z)
      : Infinity
    const rangedEnabled = style === 'SCHUETZE' && distance >= 4.8 && distance <= 32
    if (!rangedEnabled) {
      if (style === 'SCHUETZE' && distance < 4.8 && distance >= 2.8) {
        await equipBestMeleeWeapon(bot, target)
      }
      await delay(120, signal)
      continue
    }

    const selected = selectRangedWeapon(bot)
    if (!selected) {
      const now = Date.now()
      if (now - lastNoAmmoNoticeAt > 3000) {
        lastNoAmmoNoticeAt = now
        try {
          bot.emit('synCombatTactic', {
            target: String(target.username || target.name || 'player'),
            targetId: target.id,
            tactic: 'ranged_fallback',
            reason: 'no_ranged_weapon_or_ammunition'
          })
        } catch (_) {}
      }
      await delay(350, signal)
      continue
    }
    if (Date.now() < nextShotAt) {
      await delay(Math.min(120, nextShotAt - Date.now()), signal)
      continue
    }

    await bot.equip(selected.item, 'hand')
    if (signal && signal.aborted) throw new Error('Action cancelled.')
    await bot.lookAt(target.position.offset(0, (Number(target.height) || 1.8) * 0.82, 0), true)
    if (selected.kind === 'crossbow') {
      const key = crossbowItemKey(selected.item)
      const loaded = crossbowStates.has(key)
        ? crossbowStates.get(key)
        : isCrossbowLoaded(selected.item)
      await bot.activateItem()
      let completed = false
      try {
        // A charged crossbow fires on activation; an uncharged one must be
        // held long enough to complete its loading animation.
        completed = await waitForRangedWindow(loaded ? 100 : 1400, signal, isTacticalActionActive)
      } finally {
        try { bot.deactivateItem() } catch (_) {}
      }
      if (!completed) continue
      crossbowStates.set(key, !loaded)
      nextShotAt = Date.now() + (loaded ? 900 : 350)
      try {
        bot.emit('synCombatTactic', {
          target: String(target.username || target.name || 'player'),
          targetId: target.id,
          tactic: loaded ? 'crossbow_fired' : 'crossbow_loaded'
        })
      } catch (_) {}
    } else {
      await bot.activateItem()
      let completed = false
      try {
        completed = await waitForRangedWindow(selected.kind === 'bow' ? 1050 : 700, signal, isTacticalActionActive)
        if (completed && target.position && bot.entities[target.id] === target) {
          await bot.lookAt(target.position.offset(0, (Number(target.height) || 1.8) * 0.82, 0), true)
        }
      } finally {
        try { bot.deactivateItem() } catch (_) {}
      }
      if (!completed) continue
      nextShotAt = Date.now() + (selected.kind === 'bow' ? 1250 : 1800)
      try {
        bot.emit('synCombatTactic', {
          target: String(target.username || target.name || 'player'),
          targetId: target.id,
          tactic: selected.kind === 'bow' ? 'bow_shot' : selected.kind + '_thrown'
        })
      } catch (_) {}
    }
  }
}

async function runTerrainTactics (bot, target, shouldStop, signal, strategyProvider, withTacticalAction = null) {
  if (!target || !(target.type === 'player' || target.username) ||
      !bot.inventory || typeof bot.inventory.items !== 'function') return
  let lastWebAt = 0
  let lastFailureAt = 0
  while (!shouldStop() && !(signal && signal.aborted) &&
      bot.entities && bot.entities[target.id] === target && target.isValid !== false) {
    const strategy = typeof strategyProvider === 'function' ? strategyProvider() || {} : {}
    const style = String(strategy.style || '').toUpperCase()
    const items = bot.inventory.items()
    const web = items.find(item => String(item.name || '').toLowerCase() === 'cobweb')
    if (style === 'TUEFTLER' && web && target.position && bot.entity && bot.entity.position) {
      const distance = target.position.distanceTo(bot.entity.position)
      const now = Date.now()
      if (distance >= 2.2 && distance <= 4.8 && now - lastWebAt >= 2200) {
        lastWebAt = now
        const step = {
          item: 'cobweb',
          x: Math.floor(target.position.x),
          y: Math.floor(target.position.y),
          z: Math.floor(target.position.z)
        }
        const action = async () => {
          const result = await placeBlock(bot, step, signal)
          // placeBlock equips the cobweb in the main hand. Restore a real
          // melee weapon before releasing the lock so re-engagement never
          // swings the trap item at the opponent.
          await equipBestMeleeWeapon(bot, target)
          return result
        }
        try {
          if (typeof withTacticalAction === 'function') {
            await withTacticalAction('place_block', action)
          } else {
            await action()
          }
          try {
            bot.emit('synCombatTactic', {
              target: String(target.username || target.name || 'player'),
              targetId: target.id,
              tactic: 'cobweb_trap_placed',
              position: { x: step.x, y: step.y, z: step.z }
            })
          } catch (_) {}
        } catch (error) {
          if (now - lastFailureAt > 2500) {
            lastFailureAt = now
            try {
              bot.emit('synCombatTactic', {
                target: String(target.username || target.name || 'player'),
                targetId: target.id,
                tactic: 'terrain_trap_failed',
                reason: String(error && error.message || error).slice(0, 120)
              })
            } catch (_) {}
          }
        }
      }
    }
    await delay(180, signal)
  }
}

async function runMeleeSpacing (bot, target, shouldStop, signal, strategyProvider, isMovementLocked = () => false, isTacticalActionActive = () => false) {
  if (!target || !target.position ||
      ![target.position.x, target.position.y, target.position.z].every(Number.isFinite) ||
      !bot.entity || !bot.entity.position || typeof bot.setControlState !== 'function' ||
      typeof bot.lookAt !== 'function' || !bot.pathfinder ||
      typeof bot.pathfinder.setGoal !== 'function') return
  const { goals } = require('mineflayer-pathfinder')
  let directMode = false
  let lastFollowRange = null
  let lastPvpTargetActive = Boolean(bot.pvp && bot.pvp.target === target)
  let tacticalLockWasActive = false
  let orbitSide = 1
  let previousOrbitAngle = null
  let lastOrbitProgressAt = Date.now()
  let lastPosition = bot.entity.position.clone ? bot.entity.position.clone() : null
  let stuckSince = 0
  let lastSprintCommand = false
  let lastSprintCommandAt = 0
  let lastConfirmedHitAt = 0
  let confirmedHitCount = 0
  let wTapReleaseUntil = 0
  let wTapResumeUntil = 0
  let wTapCooldownUntil = 0
  let projectileEvasionUntil = 0
  let projectileEvasionDirection = null
  let lastProjectileDodgeAt = 0
  let lastMultiThreatTacticAt = 0

  const movementLocked = () => {
    try { return typeof isMovementLocked === 'function' && isMovementLocked() === true } catch (_) { return true }
  }
  const emitTactic = detail => {
    try {
      if (typeof bot.emit === 'function') bot.emit('synCombatTactic', {
        target: String(target.username || target.name || target.type || 'unknown'),
        targetId: target.id == null ? null : target.id,
        ...detail
      })
    } catch (_) {}
  }
  const protocolClient = bot._client && typeof bot._client.on === 'function' ? bot._client : null
  // Java 26.1 damage_event stores entity IDs directly as VarInts.
  // -1 is the protocol sentinel for an absent source, not an offset.
  const decodeEntityId = value => {
    const entityId = Number(value)
    return Number.isSafeInteger(entityId) && entityId >= 0 ? entityId : null
  }
  const onTargetDamage = packet => {
    if (!packet || Number(packet.entityId) !== Number(target.id)) return
    const localId = Number(bot.entity && bot.entity.id)
    if (!Number.isSafeInteger(localId)) return
    const causeId = decodeEntityId(packet.sourceCauseId)
    const directId = decodeEntityId(packet.sourceDirectId)
    if (causeId !== localId && directId !== localId) return

    const now = Date.now()
    if (now - lastConfirmedHitAt < 90) return
    lastConfirmedHitAt = now
    confirmedHitCount++
    emitTactic({ tactic: 'confirmed_hit', confirmedHitCount, source: 'server_damage_event' })

    // Only a confirmed melee hit can trigger W-Tap. Projectile damage can
    // also report the bot as its owner, but resetting sprint after a bow shot
    // would be unrelated and can fight the ranged movement controller.
    const currentStyle = typeof strategyProvider === 'function' ? strategyProvider() || {} : {}
    const isRangedStyle = String(currentStyle.style || '').toUpperCase() === 'SCHUETZE'
    if (!isRangedStyle && lastSprintCommand &&
        now - lastSprintCommandAt <= 350 && now >= wTapCooldownUntil) {
      wTapReleaseUntil = now + 70
      wTapResumeUntil = now + 230
      wTapCooldownUntil = now + 320
      emitTactic({
        tactic: 'w_tap',
        phase: 'release_then_reaccelerate',
        confirmedHitCount,
        releaseMs: 70,
        resumeMs: 160
      })
    }
  }
  if (protocolClient) protocolClient.on('damage_event', onTargetDamage)

  try {
    while (!shouldStop() && !(signal && signal.aborted) &&
      bot.entities && bot.entities[target.id] === target && target.isValid !== false) {
      if (isTacticalActionActive()) {
        // Release direct-combat keys once; do not repeatedly clear controls
        // while Pathfinder is executing a bounded high-ground reposition.
        if (!tacticalLockWasActive) releaseCombatControls(bot)
        tacticalLockWasActive = true
        await delay(50, signal)
        continue
      }
      tacticalLockWasActive = false
      if (movementLocked()) {
        await delay(50, signal)
        continue
      }
      const now = Date.now()
      const me = bot.entity.position
      const deltaX = target.position.x - me.x
      const deltaZ = target.position.z - me.z
      const vertical = Math.abs(target.position.y - me.y)
      // Match PVP's 3D attack-range check; horizontal-only spacing can strand
      // the bot just outside melee range on stairs or uneven terrain.
      const distance = Math.hypot(deltaX, target.position.y - me.y, deltaZ)
      if (!Number.isFinite(distance)) break
      const pvpTargetActive = Boolean(bot.pvp && bot.pvp.target === target)
      if (directMode && pvpTargetActive && !lastPvpTargetActive) {
        // A transient PVP stop/restart can reinstall GoalFollow; reclaim the
        // close-range movement lane before issuing manual movement controls.
        bot.pathfinder.setGoal(null)
      }
      lastPvpTargetActive = pvpTargetActive
      const strategy = typeof strategyProvider === 'function' ? strategyProvider() || {} : {}
      const mode = String(strategy.mode || 'auto').toLowerCase()
      const requestedRange = Number(strategy.range)
      const baseRange = Number.isFinite(requestedRange) ? Math.max(2, Math.min(4.2, requestedRange)) : 2.8
      const rangedMode = Boolean((target.type === 'player' || target.username) &&
        String(strategy.style || '').toUpperCase() === 'SCHUETZE' && selectRangedWeapon(bot))
      const preferredRange = rangedMode ? 8 : (mode === 'aggressive'
        ? Math.min(baseRange, 2.65)
        : (mode === 'defensive' || mode === 'kite' ? Math.max(baseRange, 3.2) : baseRange))
      const followRange = rangedMode ? 7 : (mode === 'aggressive'
        ? Math.max(1.2, preferredRange - 1.1)
        : mode === 'defensive' || mode === 'kite'
          ? Math.min(3.6, preferredRange - 0.2)
          : Math.max(1.6, preferredRange - 0.6))
      if (bot.pvp) {
        bot.pvp.followRange = followRange
        bot.pvp.attackRange = rangedMode ? 0.5 : 3.0
      }
      const farRange = preferredRange + 0.25
      const closeRange = preferredRange - 0.35

      // A* handles obstacles and elevation changes while the target is distant.
      if (distance > Math.max(4.0, preferredRange + 1.2) || vertical > 1.25) {
        // Only release manual controls when handing movement back to A*.
        // Doing this every loop would fight Pathfinder's own key states.
        if (directMode) {
          releaseCombatControls(bot)
          bot.pathfinder.setGoal(new goals.GoalFollow(target, followRange), true)
          lastFollowRange = followRange
          directMode = false
        } else if (lastFollowRange == null || Math.abs(lastFollowRange - followRange) > 0.15) {
          bot.pathfinder.setGoal(new goals.GoalFollow(target, followRange), true)
          lastFollowRange = followRange
        }
        await delay(80, signal)
        continue
      }

      // In melee range, take movement away from GoalFollow. The PVP plugin
      // remains authoritative for cooldown-aware attacks; SYN controls only
      // safe positioning and confirmed-hit sprint resets.
      if (!directMode) {
        releaseCombatControls(bot)
        bot.pathfinder.setGoal(null)
        lastFollowRange = null
        directMode = true
      }
      await bot.lookAt(target.position.offset(0, (Number(target.height) || 1.8) * 0.8, 0), true)
      const yaw = Number(bot.entity.yaw) || 0
      const ahead = { x: -Math.sin(yaw), z: -Math.cos(yaw) }
      const reverse = { x: -ahead.x, z: -ahead.z }
      const right = { x: -ahead.z, z: ahead.x }
      const leftVector = { x: -right.x, z: -right.z }
      const makePosition = (x, z) => new me.constructor(x, me.y, z)
      const canStep = (direction, amount) => safeCombatStand(bot,
        makePosition(me.x + direction.x * amount, me.z + direction.z * amount))
      let forward = false, back = false, left = false, strafeRight = false, sprint = false, jump = false

      const allowSprint = mode !== 'defensive' && mode !== 'kite' &&
        (!Number.isFinite(Number(bot.health)) || Number(bot.health) >= 6) &&
        (!Number.isFinite(Number(bot.food)) || Number(bot.food) >= 8)

      if (mode === 'left' && canStep(leftVector, 0.75)) {
        left = true
      } else if (mode === 'right' && canStep(right, 0.75)) {
        strafeRight = true
      } else if (mode === 'backstep' && distance < 4.6 && canStep(reverse, 0.7)) {
        back = true
      } else if (distance > farRange) {
        forward = canStep(ahead, 0.8)
        sprint = allowSprint && forward
      } else if (distance < closeRange && canStep(reverse, 0.7) && canStep(reverse, 1.35)) {
        back = true
      } else {
        const orbitAngle = Math.atan2(me.z - target.position.z, me.x - target.position.x)
        if (previousOrbitAngle != null) {
          const angleDelta = wrapAngle(orbitAngle - previousOrbitAngle)
          if (Math.abs(angleDelta) > 0.002 && angleDelta * orbitSide > 0) {
            lastOrbitProgressAt = now
          }
        }
        previousOrbitAngle = orbitAngle

        // Switch sides only when measured angular progress stalls. This is
        // target-relative orbiting, not a timer that blindly alternates keys.
        if (now - lastOrbitProgressAt >= 850) {
          orbitSide *= -1
          lastOrbitProgressAt = now
          emitTactic({ tactic: 'orbit_direction_changed', side: orbitSide, reason: 'no_measured_angular_progress' })
        }

        let orbit = relativeOrbitStep({
          self: me,
          target: target.position,
          side: orbitSide,
          preferredRange
        })
        let orbitKey = orbit && orbitControls({ direction: orbit.direction, yaw })
        let orbitSafe = Boolean(orbit && canStep(orbit.direction, 0.75))
        if (!orbitSafe) {
          orbitSide *= -1
          lastOrbitProgressAt = now
          orbit = relativeOrbitStep({
            self: me,
            target: target.position,
            side: orbitSide,
            preferredRange
          })
          orbitKey = orbit && orbitControls({ direction: orbit.direction, yaw })
          orbitSafe = Boolean(orbit && canStep(orbit.direction, 0.75))
          emitTactic({ tactic: 'orbit_direction_changed', side: orbitSide, reason: 'blocked_step' })
        }
        if (orbitSafe && orbitKey) {
          forward = orbitKey.forward && canStep(ahead, 0.45)
          back = orbitKey.back && canStep(reverse, 0.45)
          left = orbitKey.left && canStep(leftVector, 0.45)
          strafeRight = orbitKey.right && canStep(right, 0.45)
        } else if (canStep(reverse, 0.7)) {
          back = true
        }
      }

      // When two or more hostiles are close, the ordinary close-range
      // backstep branch can pin the bot into a straight retreat. Pick a safe
      // lateral opening against the whole pack while preserving melee reach
      // to the selected target. Attacking remains owned by mineflayer-pvp.
      const nearbyHostiles = Object.values(bot.entities || {}).filter(entity =>
        entity && entity !== target && entity.position &&
        (String(entity.type || '').toLowerCase() === 'mob' ||
          String(entity.type || '').toLowerCase() === 'hostile' ||
          String(entity.kind || '') === 'Hostile mobs') &&
        Math.hypot(entity.position.x - me.x, entity.position.z - me.z) <= 8
      )
      if (nearbyHostiles.length + 1 >= 2) {
        const multiStep = selectMultiThreatStep({
          self: me,
          target: target.position,
          hostiles: [target, ...nearbyHostiles],
          safeStep: canStep,
          preferredRange,
          stepDistance: 0.85
        })
        if (multiStep) {
          const multiKeys = orbitControls({ direction: multiStep.direction, yaw })
          forward = multiKeys.forward
          back = multiKeys.back
          left = multiKeys.left
          strafeRight = multiKeys.right
          sprint = allowSprint && forward
          if (now - lastMultiThreatTacticAt >= 500) {
            lastMultiThreatTacticAt = now
            emitTactic({
              tactic: 'multi_threat_orbit',
              threatCount: multiStep.threatCount,
              nearestClearance: Number(multiStep.nearestClearance.toFixed(2)),
              targetRange: Number(multiStep.nextTargetRange.toFixed(2)),
              direction: {
                x: Number(multiStep.direction.x.toFixed(2)),
                z: Number(multiStep.direction.z.toFixed(2))
              }
            })
          }
        }
      }

      // A confirmed hit briefly releases forward+sprint, then accelerates
      // toward the displaced target again. This override is deliberately
      // local to the active attack and never survives an abort/higher owner.
      if (now < wTapReleaseUntil) {
        forward = false
        sprint = false
        back = false
        left = false
        strafeRight = false
      } else if (now < wTapResumeUntil && distance > 1.8) {
        forward = canStep(ahead, 0.7)
        back = false
        left = false
        strafeRight = false
        sprint = allowSprint && forward
      }

      // Predict whether a nearby arrow/trident/fireball is on a collision
      // course with the bot. Dodge only when the projected miss distance is
      // inside the player's hit radius; do not zig-zag for distant projectiles.
      const projectileNames = new Set([
        'arrow', 'spectral_arrow', 'trident', 'fireball', 'small_fireball',
        'snowball', 'egg', 'shulker_bullet', 'wind_charge', 'dragon_fireball'
      ])
      let incoming = null
      if (now - lastProjectileDodgeAt >= 120) {
        for (const projectile of Object.values(bot.entities || {})) {
          if (!projectile || !projectile.position || !projectile.velocity ||
              !projectileNames.has(String(projectile.name || '').toLowerCase())) continue
          const prediction = predictProjectileDodge({
            botPosition: me,
            projectilePosition: projectile.position,
            velocity: projectile.velocity,
            maxTicks: 7,
            hitRadius: 0.95
          })
          if (!prediction) continue
          incoming = { projectile, prediction }
          break
        }
      }
      if (incoming) {
        const directions = [
          incoming.prediction.direction,
          incoming.prediction.oppositeDirection
        ]
        const targetAway = {
          x: me.x - target.position.x,
          z: me.z - target.position.z
        }
        let selected = null
        for (const direction of directions) {
          if (!canStep(direction, 0.9)) continue
          const score = direction.x * targetAway.x + direction.z * targetAway.z
          if (!selected || score > selected.score) selected = { direction, score }
        }
        if (selected) {
          projectileEvasionDirection = selected.direction
          projectileEvasionUntil = now + 220
          lastProjectileDodgeAt = now
          emitTactic({
            tactic: 'projectile_dodge',
            projectile: String(incoming.projectile.name),
            projectileId: incoming.projectile.id == null ? null : incoming.projectile.id,
            timeToImpactTicks: Number(incoming.prediction.timeTicks.toFixed(2)),
            predictedMissDistance: Number(incoming.prediction.closestDistance.toFixed(2))
          })
        }
      }
      if (projectileEvasionDirection && now < projectileEvasionUntil) {
        const dodgeKeys = orbitControls({ direction: projectileEvasionDirection, yaw })
        forward = dodgeKeys.forward
        back = dodgeKeys.back
        left = dodgeKeys.left
        strafeRight = dodgeKeys.right
        sprint = false
        jump = false
      } else {
        projectileEvasionDirection = null
      }

      const moved = lastPosition &&
        Math.hypot(me.x - lastPosition.x, me.z - lastPosition.z) > 0.06
      if ((forward || left || strafeRight) && !moved) {
        if (!stuckSince) stuckSince = now
        jump = Boolean(bot.entity.onGround && now - stuckSince > 300 && forward)
      } else stuckSince = 0

      bot.setControlState('forward', forward)
      bot.setControlState('back', back)
      bot.setControlState('left', left)
      bot.setControlState('right', strafeRight)
      bot.setControlState('sprint', sprint)
      bot.setControlState('jump', jump)
      lastSprintCommand = Boolean(sprint && forward)
      if (lastSprintCommand) lastSprintCommandAt = now
      if (me.clone) lastPosition = me.clone()
      await delay(50, signal)
    }
  } catch (error) {
    if (!(signal && signal.aborted) && !shouldStop()) throw error
  } finally {
    if (protocolClient) {
      try { protocolClient.removeListener('damage_event', onTargetDamage) } catch (_) {}
    }
    // An aborted attack may have been superseded by CombatController's
    // emergency retreat or another owner. Never clear its new path/keys.
    if (!(signal && signal.aborted) && !movementLocked() && !isTacticalActionActive()) releaseCombatControls(bot)
  }
}

async function attackMob (bot, step, signal, strategyProvider, isMovementLocked = () => false, isTacticalActionActive = () => false, withTacticalAction = null) {
  const explicitEntity = step && step.targetEntity
  const requestedName = step && step.target
    ? step.target
    : (explicitEntity && (explicitEntity.username || explicitEntity.name))
  const targetName = registryName(requestedName)
  const target = explicitEntity
    ? (explicitEntity.position && explicitEntity.isValid !== false &&
      bot.entities && bot.entities[explicitEntity.id] === explicitEntity
        ? { entity: explicitEntity, distance: explicitEntity.position.distanceTo(bot.entity.position) }
        : null)
    : Object.values(bot.entities || {})
      .filter(entity => isAttackableMobEntity(entity, bot) &&
        registryName(entity.name) === registryName(targetName) &&
        entity.position && entity.isValid !== false)
      .map(entity => ({ entity, distance: entity.position.distanceTo(bot.entity.position) }))
      .filter(value => Number.isFinite(value.distance) && value.distance <= 48)
      .sort((a, b) => a.distance - b.distance)[0]
  if (!target) throw new Error('No matching mob is currently visible or the explicitly selected player is no longer tracked: ' + targetName)
  const isPlayerTarget = explicitEntity && (explicitEntity.type === 'player' || Boolean(explicitEntity.username))
  if (isPlayerTarget && !explicitEntity.username) throw new Error('An explicit player target must include a verified username.')
  if (!isPlayerTarget && targetName === 'creeper' && !hasEquippedOffhandShield(bot)) {
    throw new Error('Melee pursuit of a creeper is disabled unless a shield is equipped in the off-hand; choose a ranged action or retreat.')
  }
  // A bounded tactical item action may start at the same time as a fight.
  // Do not begin/restart pursuit until it has released item and movement control.
  while (isMovementLocked() || isTacticalActionActive()) await delay(50, signal)
  if (signal && signal.aborted) throw new Error('Action cancelled.')
  await equipBestMeleeWeapon(bot, target.entity)
  while (isTacticalActionActive()) await delay(50, signal)
  if (signal && signal.aborted) throw new Error('Action cancelled.')
  const startOperation = Promise.resolve(bot.pvp.attack(target.entity)).then(value => {
    // PVP.attack() may be waiting for a previous target to stop. If this
    // action was cancelled during that wait, do not let its late completion
    // install a new pursuit after the planner has already moved on.
    if (signal && signal.aborted) {
      try { bot.pvp.forceStop() } catch (_) {}
      throw new Error('Action cancelled.')
    }
    return value
  })
  await bounded(startOperation, 10000, cancelAndWait(startOperation, () => {
    try { bot.pvp.forceStop() } catch (_) {}
    try { bot.pathfinder.setGoal(null) } catch (_) {}
  }), signal)

  if (bot.pvp.target !== target.entity) {
    throw new Error('PVP plugin did not retain the selected target after starting the attack.')
  }

  // mineflayer-pvp 1.3.2 attack() installs a GoalFollow and returns; its
  // actual attacks happen on physics ticks. Keep this local action active
  // until the target dies, tracking is lost, cancellation occurs or the
  // bounded combat window expires. PVP owns attack timing; SYN's spacing
  // controller exclusively owns movement near the target, then hands it back
  // to Pathfinder when knockback moves the target out of melee range.
  // PVP owns attack timing and hit packets on physicsTick. SYN's spacing
  // loop owns movement only at close range; Pathfinder follows at long range.
  let outcome = null
  let attempts = 0
  let stopSpacing = false
  let stopRanged = false
  const rangedTask = runRangedTactics(
    bot,
    target.entity,
    () => stopRanged || stopSpacing,
    signal,
    strategyProvider,
    isTacticalActionActive
  ).catch(() => {})
  const terrainTask = runTerrainTactics(
    bot,
    target.entity,
    () => stopRanged || stopSpacing,
    signal,
    strategyProvider,
    withTacticalAction
  ).catch(() => {})
  const spacingTask = runMeleeSpacing(
    bot,
    target.entity,
    () => stopSpacing,
    signal,
    strategyProvider,
    isMovementLocked,
    isTacticalActionActive
  ).catch(() => {
    // Optional strafe failure must not cancel a valid attack. Fall back to
    // the PVP plugin's ordinary follow goal if the target is still present.
    if (!(signal && signal.aborted) && bot.entities && bot.entities[target.entity.id] === target.entity) {
      try {
        const { goals } = require('mineflayer-pathfinder')
        bot.pathfinder.setGoal(new goals.GoalFollow(target.entity, 2.6), true)
      } catch (_) {}
    }
  })
  const combatDeadline = Date.now() + 60000
  try {
    while (!(signal && signal.aborted) && Date.now() < combatDeadline) {
    if (isTacticalActionActive()) {
      await delay(50, signal)
      continue
    }
    if (bot.entities && bot.entities[target.entity.id] !== target.entity) {
      outcome = 'target_lost'
      break
    }
    if (!bot.pvp.target) {
      const strategy = typeof strategyProvider === 'function' ? strategyProvider() || {} : {}
      const mode = String(strategy.mode || 'auto').toLowerCase()
      const preferredRange = Number.isFinite(Number(strategy.range))
        ? Math.max(2, Math.min(4.2, Number(strategy.range)))
        : 2.8
      bot.pvp.followRange = mode === 'aggressive'
        ? Math.max(1.2, preferredRange - 1.1)
        : mode === 'defensive' || mode === 'kite'
          ? Math.min(3.6, preferredRange - 0.2)
          : Math.max(1.6, preferredRange - 0.6)
      bot.pvp.attackRange = Math.min(4.2, Math.max(2.7, preferredRange + 0.2))
      const startOperation = Promise.resolve(bot.pvp.attack(target.entity)).then(value => {
        // Prevent a late pathfinder start from resurrecting pursuit after an
        // emergency retreat or a newer planner request has cancelled this run.
        if (signal && signal.aborted) {
          try { bot.pvp.forceStop() } catch (_) {}
          throw new Error('Action cancelled.')
        }
        return value
      })
      await bounded(startOperation, 10000, cancelAndWait(startOperation, () => {
        try { bot.pvp.forceStop() } catch (_) {}
      }), signal)
      if (bot.pvp.target !== target.entity) {
        throw new Error('PVP plugin did not retain the selected target after starting the attack.')
      }
    }
    const completion = waitForPvpTargetEnd(bot, target.entity)
    try {
      outcome = await bounded(
        completion.promise,
        Math.max(1000, combatDeadline - Date.now()),
        cancelAndWait(completion.promise, () => {
          completion.cancel()
          try { bot.pvp.forceStop() } catch (_) {}
        }),
        signal
      )
    } catch (error) {
      if (signal && signal.aborted) throw error
      if (Date.now() >= combatDeadline) throw error
      throw error
    }
    if (outcome === 'target_killed') break
    const targetStillTracked = Boolean(
      target.entity.isValid !== false &&
      bot.entities &&
      bot.entities[target.entity.id] === target.entity
    )
    if (!targetStillTracked || attempts >= 4) break
    attempts++
    // Recover transient pathfinder/PVP stops without asking the model to
    // resend attack_mob. Re-engage only while the same live target is tracked.
    await new Promise(resolve => setTimeout(resolve, 180))
    }
  } finally {
    stopSpacing = true
    stopRanged = true
    await Promise.all([spacingTask, rangedTask, terrainTask])
  }
  // Cancellation means a higher-priority controller may already own the
  // path (for example, low-health retreat). Only clean up our own controls
  // after a natural completion, never after an abort handoff.
  if (!(signal && signal.aborted)) {
    try { if (bot.pathfinder) bot.pathfinder.setGoal(null) } catch (_) {}
    try { releaseCombatControls(bot) } catch (_) {}
  }
  if (outcome !== 'target_killed') {
    throw new Error('Attack pursuit ended without a confirmed target death (' + String(outcome || 'timeout') +
      '); automatic pursuit restarts=' + attempts + '. Reassess the visible target and choose another tactic.')
  }

  return {
    tool: 'attack',
    target: targetName,
    distance: Number(target.distance.toFixed(1)),
    outcome
  }
}

async function useItemOnBlock (bot, step, signal) {
  const item = bot.inventory.items().find(entry => entry.name === registryName(step.item))
  if (!item) throw new Error('Required item is not in inventory: ' + step.item)
  const x = integerCoordinate(step.x)
  const y = integerCoordinate(step.y)
  const z = integerCoordinate(step.z)
  const position = new bot.entity.position.constructor(x, y, z)
  if (position.distanceTo(bot.entity.position) > 5.5) throw new Error('Move closer before using this item on a block.')
  const block = bot.blockAt(position)
  if (!block || block.name === 'air' || block.boundingBox !== 'block') {
    throw new Error('The target block is not a solid interactable block.')
  }
  const equip = bot.equip(item, 'hand')
  await bounded(equip, 10000, cancelAndWait(equip), signal)
  const operation = bot.activateBlock(block)
  await bounded(operation, 12000, cancelAndWait(operation, () => {
    try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch (_) {}
  }), signal)
  return { tool: 'use_on_block', item: step.item, block: block.name, position: { x, y, z } }
}

async function interactBlock (bot, step, signal) {
  const blockInfo = bot.registry.blocksByName && bot.registry.blocksByName[registryName(step.block)]
  if (!blockInfo || !Number.isInteger(blockInfo.id)) throw new Error('Unknown block to interact with: ' + step.block)
  const block = bot.findBlock({ matching: blockInfo.id, maxDistance: 6, count: 1 })
  if (!block) throw new Error('The requested block is not nearby: ' + step.block)
  const operation = bot.activateBlock(block)
  await bounded(operation, 12000, cancelAndWait(operation, () => {
    try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch (_) {}
  }), signal)
  return { tool: 'interact', block: step.block }
}

async function depositItems (bot, step, signal) {
  const chestNames = ['chest', 'trapped_chest', 'barrel']
  const chestIds = chestNames.map(name => bot.registry.blocksByName && bot.registry.blocksByName[registryName(name)])
    .filter(Boolean).map(block => block.id)
  const chest = chestIds.length ? bot.findBlock({ matching: chestIds, maxDistance: 6, count: 1 }) : null
  if (!chest) throw new Error('No nearby chest or barrel is available.')
  const opening = bot.openContainer(chest)
  const container = await bounded(opening, 12000, cancelAndWait(opening, () => {
    try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch (_) {}
  }), signal)
  const selected = new Set(step.items.map(registryName))
  let deposited = 0
  try {
    for (const item of bot.inventory.items()) {
      if (signal && signal.aborted) throw new Error('Action cancelled.')
      if (selected.size ? !selected.has(item.name) : !policy.isStorableItem(item.name)) continue
      const operation = container.deposit(item.type, item.metadata, item.count)
      await bounded(operation, 12000, cancelAndWait(operation, () => {
        try { bot.closeWindow(container) } catch (_) {}
      }), signal)
      deposited += item.count
    }
  } finally {
    try { bot.closeWindow(container) } catch (_) {}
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
  const inventoryDelta = Math.max(0, after - before)
  if (inventoryDelta <= 0) throw new Error('The nearby item drops were not added to the inventory.')
  return { tool: 'pickup', drops: drops.length, inventoryDelta }
}

async function withdrawItem (bot, step, signal) {
  const chestNames = ['chest', 'trapped_chest', 'barrel']
  const chestIds = chestNames.map(name => bot.registry.blocksByName && bot.registry.blocksByName[registryName(name)])
    .filter(Boolean).map(block => block.id)
  const chest = chestIds.length ? bot.findBlock({ matching: chestIds, maxDistance: 6, count: 1 }) : null
  if (!chest) throw new Error('No nearby chest or barrel is available.')
  const item = itemInfo(bot, step.item)
  const opening = bot.openContainer(chest)
  const container = await bounded(opening, 12000, cancelAndWait(opening, () => {
    try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch (_) {}
  }), signal)
  try {
    const operation = container.withdraw(item.id, null, step.count)
    const result = await bounded(operation, 12000, cancelAndWait(operation, () => {
      try { bot.closeWindow(container) } catch (_) {}
    }), signal)
    return { tool: 'withdraw', item: step.item, count: result && result.count ? result.count : step.count }
  } finally {
    try { bot.closeWindow(container) } catch (_) {}
  }
}

async function fishForFood (bot, step, signal) {
  const rod = bot.inventory.items().find(item => item.name === 'fishing_rod')
  if (!rod) throw new Error('A fishing rod is not available in inventory.')
  const equip = bot.equip(rod, 'hand')
  await bounded(equip, 10000, cancelAndWait(equip), signal)
  const before = bot.inventory.items().reduce((total, item) => total + item.count, 0)
  const timeout = Math.max(15000, Math.min(180000, step.maxWaitSeconds * 1000))
  const operation = bot.fish()
  await bounded(operation, timeout, cancelAndWait(operation, () => {
    try { bot.deactivateItem() } catch (_) {}
    try { bot.clearControlStates() } catch (_) {}
  }), signal)
  const gained = bot.inventory.items().reduce((total, item) => total + item.count, 0) - before
  if (gained <= 0) throw new Error('Fishing completed without adding a catch to the inventory.')
  return { tool: 'fish', inventoryDelta: gained, caught: bot.inventory.items().map(item => item.name) }
}

async function eatFood (bot, step, signal) {
  if (Number.isFinite(bot.food) && bot.food >= 18) {
    return { tool: 'eat', skipped: 'hunger_satisfied', food: bot.food, consumed: false }
  }
  const food = step.item
    ? bot.inventory.items().find(item => item.name === registryName(step.item))
    : bot.inventory.items().find(item => policy.FOOD_ITEMS.has(item.name))
  if (!food) throw new Error(step.item ? 'Selected food is not in inventory: ' + step.item : 'No known food item is available in inventory.')
  const equip = bot.equip(food, 'hand')
  await bounded(equip, 10000, cancelAndWait(equip), signal)
  const operation = bot.consume()
  await bounded(operation, 20000, cancelAndWait(operation, () => {
    try { bot.deactivateItem() } catch (_) {}
  }), signal)
  return { tool: 'eat', item: food.name, food: bot.food }
}

function inspectArea (bot, step, signal) {
  const x = integerCoordinate(step.x)
  const y = integerCoordinate(step.y)
  const z = integerCoordinate(step.z)
  const radius = step.radius == null ? 2 : Number(step.radius)
  const verticalRadius = step.verticalRadius == null ? 2 : Number(step.verticalRadius)
  if (!Number.isInteger(radius) || radius < 1 || radius > 3) {
    throw new Error('inspect_area.radius must be from 1 to 3.')
  }
  if (!Number.isInteger(verticalRadius) || verticalRadius < 1 || verticalRadius > 2) {
    throw new Error('inspect_area.verticalRadius must be from 1 to 2.')
  }
  if (y - verticalRadius < -64 || y + verticalRadius > 320) {
    throw new Error('The requested inspection area is outside the supported world height.')
  }
  const center = new bot.entity.position.constructor(x, y, z)
  if (center.distanceTo(bot.entity.position) > 16) {
    throw new Error('Move closer before inspecting this area.')
  }

  const airNames = new Set(['air', 'cave_air', 'void_air', 'structure_void'])
  const liquidNames = new Set(['water', 'flowing_water', 'lava', 'flowing_lava'])
  const hazardNames = new Set([
    'fire', 'soul_fire', 'magma_block', 'cactus', 'sweet_berry_bush',
    'powder_snow', 'pointed_dripstone'
  ])
  const counts = { air: 0, solid: 0, passable: 0, liquid: 0, hazard: 0, unknown: 0, other: 0 }
  const cells = []
  for (let cy = y - verticalRadius; cy <= y + verticalRadius; cy++) {
    for (let cz = z - radius; cz <= z + radius; cz++) {
      for (let cx = x - radius; cx <= x + radius; cx++) {
        if (signal && signal.aborted) throw new Error('Action cancelled.')
        const block = bot.blockAt(new center.constructor(cx, cy, cz), false)
        let state = 'unknown'
        if (block) {
          if (airNames.has(block.name)) state = 'air'
          else if (liquidNames.has(block.name)) state = 'liquid'
          else if (hazardNames.has(block.name)) state = 'hazard'
          else if (block.boundingBox === 'block') state = 'solid'
          else if (block.boundingBox === 'empty') state = 'passable'
          else state = 'other'
        }
        counts[state]++
        cells.push({
          x: cx,
          y: cy,
          z: cz,
          name: block ? block.name : null,
          state,
          boundingBox: block ? block.boundingBox || null : null
        })
      }
    }
  }

  return {
    tool: 'inspect_area',
    center: { x, y, z },
    radius,
    verticalRadius,
    bounds: {
      min: { x: x - radius, y: y - verticalRadius, z: z - radius },
      max: { x: x + radius, y: y + verticalRadius, z: z + radius }
    },
    cellCount: cells.length,
    counts,
    cells
  }
}

async function lookAt (bot, step, signal) {
  const x = Number(step.x)
  const y = Number(step.y)
  const z = Number(step.z)
  if (![x, y, z].every(Number.isFinite)) throw new Error('Look target must contain finite coordinates.')
  const target = new bot.entity.position.constructor(x, y, z)
  const operation = bot.lookAt(target, true)
  await bounded(operation, 10000, cancelAndWait(operation), signal)
  return { tool: 'look', position: { x, y, z } }
}

async function waitFor (step, signal) {
  await delay(step.seconds * 1000, signal)
  return { tool: 'wait', seconds: step.seconds }
}

module.exports = { attackMob, executeAgentStep, equipBestMeleeWeapon, equipMeleeWeapon, runRangedTactics, runTerrainTactics, selectRangedWeapon, withTargetBlocksDigging }
