'use strict'

const policy = require('./policy')
const navigation = require('./navigation')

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

/**
 * Start collectblock only after the temporary target-only digging permission
 * is installed. Route digging remains disabled unless the selected action opts in.
 */
async function collectWithTargetPermissions (bot, targets, movements, allowDigging = false) {
  return withTargetBlocksDigging(movements, targets, () =>
    withPathDigging(movements, allowDigging, () => bot.collectBlock.collect(targets)))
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
      return equipItem(bot, step, signal)
    case 'use':
      return useItem(bot, step, signal)
    case 'use_on_block':
      return useItemOnBlock(bot, step, signal)
    case 'move':
      return moveTo(bot, step, signal, options.movements)
    case 'place':
      return placeBlock(bot, step, signal)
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
      return equipMeleeWeapon(bot, step.item)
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
  const attempted = new Set()
  const blockKey = block => block.position.x + ',' + block.position.y + ',' + block.position.z
  const candidateBlocks = () => {
    const positions = bot.findBlocks({ matching, maxDistance: radius, count: 128 }) || []
    const current = bot.entity.position
    return positions.map(position => bot.blockAt(position)).filter(block => {
      if (!block || !block.position || !block.diggable || DANGEROUS_BLOCKS.has(block.name)) return false
      if (attempted.has(blockKey(block))) return false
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
  const collectTargets = async targets => {
    const operation = collectWithTargetPermissions(bot, targets, context.movements, step.allowDigging)
    const timeoutMs = Math.min(90000, Math.max(COLLECT_ONE_TIMEOUT_MS, targets.length * 8000))
    await bounded(operation, timeoutMs, cancelAndWait(operation, () => {
      try { bot.pathfinder.setGoal(null) } catch (_) {}
      try { return bot.collectBlock.cancelTask() } catch (_) { return undefined }
    }), context.signal)
  }
  const before = inventoryTotal()
  let collectedBlocks = 0
  let attempts = 0
  let attemptedVeinBatch = false
  const maxAttempts = Math.min(128, Math.max(16, count * 4))
  const failures = []
  while (collectedBlocks < count && attempts < maxAttempts) {
    if (context.signal && context.signal.aborted) throw new Error('Action cancelled.')
    const candidates = candidateBlocks()
    const block = candidates[0]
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

    // One collectblock call can process a connected vein in distance order.
    // If the batch cannot finish cleanly, remaining blocks fall back to the
    // individual path so one unreachable block cannot sink the whole request.
    if (!attemptedVeinBatch && collectedBlocks < count &&
        bot.collectBlock && typeof bot.collectBlock.findFromVein === 'function') {
      attemptedVeinBatch = true
      const availableKeys = new Set(candidates.map(blockKey))
      let vein = []
      try {
        vein = bot.collectBlock.findFromVein(
          block, Math.min(16, count - collectedBlocks), 8, 1
        ) || []
      } catch (_) {}
      const batch = vein
        .filter(target => target && target.position && availableKeys.has(blockKey(target)))
        .slice(0, count - collectedBlocks)
      if (batch.length > 1) {
        for (const target of batch) attempted.add(blockKey(target))
        attempts += batch.length
        const itemCountBefore = inventoryTotal()
        let batchFailure = null
        try {
          await collectTargets(batch)
        } catch (error) {
          if (context.signal && context.signal.aborted) throw error
          batchFailure = String(error && error.message || error).slice(0, 160)
        }

        let removed = batch.filter(target => {
          const remaining = bot.blockAt(target.position)
          return !remaining || remaining.type !== target.type
        })
        if (removed.length > 0) {
          try {
            await waitForInventoryIncrease(itemCountBefore)
          } catch (error) {
            if (context.signal && context.signal.aborted) throw error
          }
          removed = batch.filter(target => {
            const remaining = bot.blockAt(target.position)
            return !remaining || remaining.type !== target.type
          })
        }
        const gained = Math.max(0, inventoryTotal() - itemCountBefore)
        const confirmed = Math.min(removed.length, gained)
        collectedBlocks += confirmed

        const removedKeys = new Set(removed.map(blockKey))
        for (const target of batch) {
          if (!removedKeys.has(blockKey(target))) attempted.delete(blockKey(target))
        }
        if (confirmed < removed.length) {
          failures.push(removed.length - confirmed +
            ' vein block(s) were removed without a confirmed inventory increase')
        }
        if (batchFailure && removed.length === 0) {
          failures.push('vein batch failed: ' + batchFailure)
        }
        continue
      }
    }

    const key = blockKey(block)
    attempted.add(key)
    attempts++
    const itemCountBefore = inventoryTotal()
    try {
      await collectTargets([block])
      const inventoryIncreased = await waitForInventoryIncrease(itemCountBefore)
      const remainingBlock = bot.blockAt(block.position)
      const targetRemoved = !remainingBlock || remainingBlock.type !== block.type
      if (inventoryIncreased) {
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
  const match = String(name || '').toLowerCase().match(/^(wooden|gold|stone|iron|diamond|netherite)_(sword|axe)$/)
  if (!match) return 0
  const tier = WEAPON_TIER[match[1]] || 0
  // Prefer swords for sustained combat; use an axe when no sword is available.
  return tier * 10 + (match[2] === 'sword' ? 2 : 1)
}

function chooseCombatWeapon (bot, target, mode = 'auto') {
  if (!bot || !bot.inventory) return null
  const position = bot.entity && bot.entity.position
  // Do not impose a default weapon when there is no concrete combat context.
  // Keep the currently held weapon; the next target-aware decision may switch it.
  if (!target || !target.position || !position) {
    const held = bot.heldItem
    return held && meleeWeaponScore(held.name) > 0 ? held : null
  }
  const items = bot.inventory.items().filter(item => meleeWeaponScore(item.name) > 0)
  if (!items.length) return null
  // Count nearby hostiles across a wider engagement radius. A one-at-a-time
  // wave rewards a high-impact single-target axe; clustered enemies favor the
  // sword's faster cadence and sweep damage.
  const nearby = Object.values(bot.entities || {}).filter(entity =>
    entity && entity !== bot.entity && entity.position && entity.isValid !== false &&
    (entity.type === 'hostile' || entity.kind === 'Hostile mobs' ||
      /zombie|skeleton|spider|creeper|witch|pillager|vindicator|ravager|piglin|warden|slime|phantom|enderman/i.test(String(entity.name || ''))) &&
    entity.position.distanceTo(position) <= 8
  )
  const clustered = nearby.length >= 2
  const distance = target.position.distanceTo(position)
  const targetName = String(target && (target.name || target.username) || '').toLowerCase()
  const shieldOpponent = Boolean(target && (target.username || target.type === 'player') &&
    (target.usingHeldItem || target.isBlocking || target.blocking))
  const preferSword = clustered
  const preferAxe = shieldOpponent || mode === 'kite' || mode === 'backstep' || !clustered
  const score = item => {
    const name = String(item.name || '').toLowerCase()
    const axe = name.endsWith('_axe')
    const sword = name.endsWith('_sword')
    const tier = WEAPON_TIER[name.split('_')[0]] || 0
    const maxDurability = Number(item.maxDurability) || 0
    const durability = Number(item.durabilityUsed) || 0
    const remaining = maxDurability > 0 ? Math.max(0, (maxDurability - durability) / maxDurability) : 1
    let value = tier * 10 + remaining * 1.5
    if (preferSword && sword) value += 8
    if (preferAxe && axe) value += 8
    if (shieldOpponent && axe) value += 12
    if (clustered && axe) value -= 5
    if (targetName.includes('creeper') && axe) value -= 2
    return value
  }
  return items.sort((a, b) => score(b) - score(a))[0] || null
}

async function equipBestMeleeWeapon (bot, target = null, mode = 'auto') {
  if (!bot || !bot.inventory) return null
  const best = chooseCombatWeapon(bot, target, mode)
  if (!best) return null
  if (bot.heldItem && registryName(bot.heldItem.name) === registryName(best.name)) return bot.heldItem.name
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

// The model may nominate a target, but close-range combat decisions stay local:
// this loop reassesses weapon choice and spacing without a model/API round trip.
// The PVP plugin retains target tracking and vanilla cooldown-aware attack execution.
async function runMeleeSpacing (bot, target, shouldStop, signal, strategyProvider, isMovementLocked = () => false) {
  if (!target || !target.position ||
      ![target.position.x, target.position.y, target.position.z].every(Number.isFinite) ||
      !bot.entity || !bot.entity.position || typeof bot.setControlState !== 'function' ||
      typeof bot.lookAt !== 'function' || !bot.pathfinder ||
      typeof bot.pathfinder.setGoal !== 'function') return
  const { goals } = require('mineflayer-pathfinder')
  let directMode = false
  let lastPvpTargetActive = Boolean(bot.pvp && bot.pvp.target === target)
  let side = 1
  let nextSideSwitch = Date.now() + 700
  let lastTargetHitAt = 0
  let sprintResetUntil = 0
  let lastWeaponDecisionAt = 0
  let weaponSwitchPending = false
  let nextCriticalJumpAt = 0
  let criticalJumpActive = false
  let criticalJumpLeftGround = false
  const triggerSprintReset = () => {
    let locked = false
    try { locked = typeof isMovementLocked === 'function' && isMovementLocked() === true } catch (_) { locked = true }
    if (locked) return
    const at = Date.now()
    if (at - lastTargetHitAt < 180) return
    lastTargetHitAt = at
    sprintResetUntil = at + 60
    try { bot.setControlState('forward', false) } catch (_) {}
    try { bot.setControlState('sprint', false) } catch (_) {}
    try { bot.emit('synSprintReset', { target: String(target.name || target.type || 'unknown'), at }) } catch (_) {}
  }
  const onTargetHurt = (entity, source) => {
    if (entity === target && source === bot.entity) triggerSprintReset()
  }
  // Newer Minecraft protocols expose the authoritative damage_event packet;
  // entityHurt is not consistently emitted by Mineflayer on every version.
  const client = bot._client
  const onDamagePacket = packet => {
    if (!packet || Number(packet.entityId) !== Number(target.id)) return
    const cause = Number(packet.sourceCauseId)
    const direct = Number(packet.sourceDirectId)
    const selfId = Number(bot.entity.id)
    if (cause === selfId || direct === selfId) triggerSprintReset()
  }
  if (typeof bot.on === 'function') bot.on('entityHurt', onTargetHurt)
  if (client && typeof client.on === 'function') client.on('damage_event', onDamagePacket)
  let lastPosition = bot.entity.position.clone ? bot.entity.position.clone() : null
  let stuckSince = 0
  const movementLocked = () => {
    try { return typeof isMovementLocked === 'function' && isMovementLocked() === true } catch (_) { return true }
  }
  try {
    while (!shouldStop() && !(signal && signal.aborted) &&
      bot.entities && bot.entities[target.id] === target && target.isValid !== false) {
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
        // close-range movement lane before issuing manual strafe controls.
        bot.pathfinder.setGoal(null)
      }
      lastPvpTargetActive = pvpTargetActive
      const strategy = typeof strategyProvider === 'function' ? strategyProvider() || {} : {}
      const mode = String(strategy.mode || 'auto').toLowerCase()
      // Re-evaluate weapon choice locally during combat. Swords are favored when
      // multiple hostiles are clustered (vanilla sweep value); axes are favored
      // for isolated targets, kite spacing, and shield-bearing player targets.
      // A switch cooldown prevents inventory thrashing.
      if (!weaponSwitchPending && now - lastWeaponDecisionAt >= 650) {
        lastWeaponDecisionAt = now
        const desired = chooseCombatWeapon(bot, target, mode)
        if (desired && (!bot.heldItem || registryName(bot.heldItem.name) !== registryName(desired.name))) {
          weaponSwitchPending = true
          Promise.resolve(bot.equip(desired, 'hand')).then(() => {
            try { bot.emit('combat_weapon_selected', {
              weapon: desired.name,
              reason: mode === 'kite' || mode === 'backstep'
                ? 'spacing_tactic'
                : desired.name.endsWith('_axe') ? 'isolated_single_target_burst' : 'clustered_target_sweep',
              nearbyHostiles: Object.values(bot.entities || {}).filter(entity =>
                entity && entity !== bot.entity && entity.position && entity.isValid !== false &&
                (entity.type === 'hostile' || entity.kind === 'Hostile mobs') &&
                entity.position.distanceTo(bot.entity.position) <= 8
              ).length
            }) } catch (_) {}
          }).catch(() => {}).finally(() => { weaponSwitchPending = false })
        }
      }
      const requestedRange = Number(strategy.range)
      const baseRange = Number.isFinite(requestedRange) ? Math.max(2, Math.min(4.2, requestedRange)) : 2.8
      const pluginAttackRange = Number(bot.pvp && bot.pvp.attackRange)
      const attackReach = Number.isFinite(pluginAttackRange) && pluginAttackRange > 0
        ? pluginAttackRange
        : 3.0
      // Defensive spacing must remain inside the PVP plugin's actual attack
      // reach. Holding at 3.2 blocks while the default plugin only swings at <=3.0.
      const attackReadyRange = Math.max(2.2, attackReach - 0.35)
      const preferredRange = mode === 'aggressive'
        ? Math.min(baseRange, 2.65, attackReadyRange)
        : Math.min(baseRange, attackReadyRange)
      const farRange = preferredRange + 0.25
      const closeRange = preferredRange - 0.35

      // A* handles obstacles and elevation changes while the target is distant.
      if (distance > Math.max(4.0, preferredRange + 1.2) || vertical > 1.25) {
        // Only release manual controls when handing movement back to A*.
        // Doing this every loop would fight Pathfinder's own key states.
        if (directMode) {
          releaseCombatControls(bot)
          bot.pathfinder.setGoal(new goals.GoalFollow(target, 2.6), true)
          directMode = false
        }
        await delay(80, signal)
        continue
      }

      // In melee range, take movement away from GoalFollow. The PVP plugin
      // remains active and continues its cooldown-aware physics-tick attacks.
      if (!directMode) {
        releaseCombatControls(bot)
        bot.pathfinder.setGoal(null)
        directMode = true
      }
      await bot.lookAt(target.position.offset(0, (Number(target.height) || 1.8) * 0.8, 0), true)
      const yaw = Number(bot.entity.yaw) || 0
      const ahead = { x: -Math.sin(yaw), z: -Math.cos(yaw) }
      const right = { x: -ahead.z, z: ahead.x }
      const makePosition = (x, z) => new me.constructor(x, me.y, z)
      const canStep = (direction, amount) => safeCombatStand(bot,
        makePosition(me.x + direction.x * amount, me.z + direction.z * amount))
      let forward = false, back = false, left = false, strafeRight = false, sprint = false, jump = false

      const reverse = { x: -ahead.x, z: -ahead.z }
      const leftVector = { x: -right.x, z: -right.z }
      if (mode === 'left' && canStep(leftVector, 0.75)) {
        left = true
      } else if (mode === 'right' && canStep(right, 0.75)) {
        strafeRight = true
      } else if (mode === 'backstep' && distance < 4.6 && canStep(reverse, 0.7)) {
        back = true
      } else if (distance > farRange) {
        forward = canStep(ahead, 0.8)
        sprint = mode === 'aggressive' && distance > 3.65 && forward
      } else if (distance < closeRange) {
        if (canStep(reverse, 0.7) && canStep(reverse, 1.35)) back = true
        else if (canStep(right, 0.7)) strafeRight = true
        else if (canStep(leftVector, 0.7)) left = true
      } else {
        if (now >= nextSideSwitch) {
          side *= -1
          nextSideSwitch = now + (mode === 'aggressive' ? 450 : mode === 'defensive' || mode === 'kite' ? 520 : 650)
        }
        if (side > 0 && canStep(right, 0.75)) strafeRight = true
        else if (side < 0 && canStep(leftVector, 0.75)) left = true
        else if (canStep(reverse, 0.7)) back = true
      }

      // W-Tap is hit-triggered: release forward+sprint briefly after a confirmed
      // hit, then re-press sprint on the next safe approach step. Never run it
      // from a blind timer or while another controller owns movement.
      if (sprintResetUntil && now < sprintResetUntil) {
        forward = false
        sprint = false
      } else if (sprintResetUntil && now <= sprintResetUntil + 220) {
        // A W-Tap must re-press forward as well as sprint. This short, safe
        // re-entry also works when the normal spacing choice was a strafe.
        if (distance > 2.2 && canStep(ahead, 0.6)) {
          forward = true
          back = false
          left = false
          strafeRight = false
          sprint = true
        }
        sprintResetUntil = 0
      } else if (sprintResetUntil) sprintResetUntil = 0

      // Create occasional vanilla critical-hit windows: start a short jump only
      // at melee range, then release jump and sprint while descending. The PVP
      // plugin still owns attack cooldown/timing; this is an opportunity, not a
      // claim that the next hit is guaranteed to be critical.
      const verticalVelocity = Number(bot.entity.velocity && bot.entity.velocity.y)
      const canAttemptCritical = distance >= 2.45 && distance <= 3.25 &&
        Number(bot.health) > 8 && !bot.entity.isInWater && !bot.entity.isInLava &&
        !bot.entity.isClimbing && !bot.entity.isInWeb && !bot.entity.vehicle
      if (criticalJumpActive) {
        sprint = false
        if (!bot.entity.onGround) criticalJumpLeftGround = true
        else if (criticalJumpLeftGround) {
          criticalJumpActive = false
          criticalJumpLeftGround = false
        }
      }
      if (!criticalJumpActive && canAttemptCritical && bot.entity.onGround && now >= nextCriticalJumpAt &&
          !back && !isMovementLocked()) {
        criticalJumpActive = true
        criticalJumpLeftGround = false
        nextCriticalJumpAt = now + 1150
        jump = true
        sprint = false
        try {
          bot.emit('synCriticalJumpStarted', {
            target: String(target.name || target.type || 'unknown'),
            distance: Number(distance.toFixed(2)),
            at: now
          })
        } catch (_) {}
      } else if (criticalJumpActive && !bot.entity.onGround) {
        // Never sprint during the airborne phase; falling is required for a
        // vanilla melee critical hit. Keep ordinary lateral movement available.
        sprint = false
        jump = false
      }

      const moved = lastPosition &&
        Math.hypot(me.x - lastPosition.x, me.z - lastPosition.z) > 0.06
      if (forward && !moved) {
        if (!stuckSince) stuckSince = now
        jump = Boolean(bot.entity.onGround && now - stuckSince > 300)
      } else stuckSince = 0

      bot.setControlState('forward', forward)
      bot.setControlState('back', back)
      bot.setControlState('left', left)
      bot.setControlState('right', strafeRight)
      bot.setControlState('sprint', sprint)
      bot.setControlState('jump', jump)
      if (me.clone) lastPosition = me.clone()
      await delay(50, signal)
    }
  } catch (error) {
    if (!(signal && signal.aborted) && !shouldStop()) throw error
  } finally {
    if (typeof bot.removeListener === 'function') bot.removeListener('entityHurt', onTargetHurt)
    if (client && typeof client.removeListener === 'function') client.removeListener('damage_event', onDamagePacket)
    // An aborted attack may have been superseded by CombatController's
    // emergency retreat or another owner. Never clear its new path/keys.
    if (!(signal && signal.aborted) && !movementLocked()) releaseCombatControls(bot)
  }
}

async function attackMob (bot, step, signal, strategyProvider, isMovementLocked = () => false) {
  const targetName = registryName(step.target)
  const target = Object.values(bot.entities || {})
    .filter(entity => isAttackableMobEntity(entity, bot) &&
      registryName(entity.name) === registryName(targetName) &&
      entity.position && entity.isValid !== false)
    .map(entity => ({ entity, distance: entity.position.distanceTo(bot.entity.position) }))
    .filter(value => Number.isFinite(value.distance) && value.distance <= 48)
    .sort((a, b) => a.distance - b.distance)[0]
  if (!target) throw new Error('No matching mob is currently visible: ' + targetName)
  if (targetName === 'creeper' && !hasEquippedOffhandShield(bot)) {
    throw new Error('Melee pursuit of a creeper is disabled unless a shield is equipped in the off-hand; choose a ranged action or retreat.')
  }
  // Wait for a temporary defensive reflex to release movement/item control.
  while (isMovementLocked()) await delay(50, signal)
  if (signal && signal.aborted) throw new Error('Action cancelled.')
  await equipBestMeleeWeapon(bot, target.entity, 'auto')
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
  const spacingTask = runMeleeSpacing(
    bot,
    target.entity,
    () => stopSpacing,
    signal,
    strategyProvider,
    isMovementLocked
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
    if (bot.entities && bot.entities[target.entity.id] !== target.entity) {
      outcome = 'target_lost'
      break
    }
    if (!bot.pvp.target) {
      // A flank-hit shield reflex may temporarily stop PVP so the bot can
      // face and block the attacker. Do not restart the swing loop until the
      // shield reflex releases its item/movement lock.
      while (isMovementLocked()) await delay(50, signal)
      if (signal && signal.aborted) throw new Error('Action cancelled.')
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
    await spacingTask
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

module.exports = { attackMob, chooseCombatWeapon, collectWithTargetPermissions, executeAgentStep, equipBestMeleeWeapon, equipMeleeWeapon, runMeleeSpacing, withTargetBlocksDigging }
