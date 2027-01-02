'use strict'

const TARGET_VERSION = '26.1'
const DEFAULT_ORES = Object.freeze([
  'coal_ore', 'deepslate_coal_ore', 'iron_ore', 'deepslate_iron_ore',
  'copper_ore', 'deepslate_copper_ore', 'gold_ore', 'deepslate_gold_ore',
  'redstone_ore', 'deepslate_redstone_ore', 'lapis_ore', 'deepslate_lapis_ore',
  'diamond_ore', 'deepslate_diamond_ore', 'emerald_ore', 'deepslate_emerald_ore',
  'nether_quartz_ore', 'nether_gold_ore'
])

const HOSTILE_MOBS = new Set([
  'blaze', 'bogged', 'breeze', 'cave_spider', 'creeper', 'drowned',
  'elder_guardian', 'endermite', 'evoker', 'ghast', 'guardian', 'hoglin',
  'husk', 'magma_cube', 'phantom', 'piglin_brute', 'pillager', 'ravager',
  'silverfish', 'skeleton', 'slime', 'spider', 'stray', 'vex', 'vindicator', 'witch',
  'wither_skeleton', 'zoglin', 'zombie', 'zombie_villager'
])

const CONDITIONAL_HOSTILE_MOBS = new Set([
  'enderman', 'piglin', 'zombified_piglin', 'bee', 'wolf', 'iron_golem'
])

const MOB_ENTITY_TYPES = new Set([
  'mob', 'hostile', 'animal', 'passive', 'water_creature', 'water_ambient', 'ambient'
])
const NON_MOB_ENTITY_TYPES = new Set([
  'player', 'projectile', 'other', 'object', 'orb', 'global', 'vehicle', 'living'
])
const MOB_ENTITY_KINDS = new Set(['Hostile mobs', 'Passive mobs'])

const RESOURCE_HUNT_TARGETS = Object.freeze({
  ender_pearl: Object.freeze({ entities: Object.freeze(['enderman']) }),
  blaze_rod: Object.freeze({ entities: Object.freeze(['blaze']) }),
  bone: Object.freeze({ entities: Object.freeze(['skeleton', 'stray', 'wither_skeleton']) }),
  string: Object.freeze({ entities: Object.freeze(['spider', 'cave_spider']) }),
  rotten_flesh: Object.freeze({ entities: Object.freeze(['zombie', 'zombie_villager', 'husk', 'drowned', 'zombified_piglin']) })
})

const STORABLE_ITEMS = new Set([
  'coal', 'charcoal', 'raw_iron', 'raw_copper', 'raw_gold',
  'iron_ingot', 'copper_ingot', 'gold_ingot', 'diamond', 'emerald',
  'redstone', 'lapis_lazuli', 'quartz', 'ancient_debris',
  'iron_ore', 'deepslate_iron_ore', 'coal_ore', 'deepslate_coal_ore',
  'copper_ore', 'deepslate_copper_ore', 'gold_ore', 'deepslate_gold_ore',
  'redstone_ore', 'deepslate_redstone_ore', 'lapis_ore', 'deepslate_lapis_ore',
  'diamond_ore', 'deepslate_diamond_ore', 'emerald_ore', 'deepslate_emerald_ore',
  'nether_quartz_ore', 'nether_gold_ore', 'cobblestone', 'cobbled_deepslate',
  'stone', 'deepslate', 'tuff', 'granite', 'diorite', 'andesite',
  'gravel', 'dirt', 'flint', 'netherrack',
  'ender_pearl', 'blaze_rod', 'bone', 'string', 'rotten_flesh'
])

function isWoodItemName (itemName) {
  return /_(?:log|stem|hyphae)$/.test(String(itemName || '').toLowerCase())
}
function countWoodItems (items) {
  if (!Array.isArray(items)) return 0
  return items.reduce((total, item) => total + (isWoodItemName(item && item.name) && Number.isFinite(Number(item.count)) ? Number(item.count) : 0), 0)
}
function isStorableItem (itemName) {
  const name = String(itemName || '').toLowerCase()
  return STORABLE_ITEMS.has(name) || isWoodItemName(name)
}

const FOOD_ITEMS = new Set([
  'apple', 'baked_potato', 'bread', 'carrot', 'cooked_beef', 'cooked_chicken',
  'cooked_cod', 'cooked_mutton', 'cooked_porkchop', 'cooked_rabbit',
  'cooked_salmon', 'golden_carrot', 'melon_slice'
])

// Common, expendable blocks only. The pathfinder may place these as temporary
// steps/towers while navigating; valuable construction materials are excluded.
const SCAFFOLDING_ITEMS = Object.freeze([
  'dirt', 'cobblestone', 'cobbled_deepslate', 'stone', 'deepslate',
  'netherrack', 'tuff', 'granite', 'diorite', 'andesite'
])
const SCAFFOLDING_ITEM_SET = new Set(SCAFFOLDING_ITEMS)
const SCAFFOLDING_SOURCE_BLOCKS = Object.freeze([...SCAFFOLDING_ITEMS])
const SCAFFOLDING_RESERVE_COUNT = 8

function isScaffoldingItem (itemName) {
  return SCAFFOLDING_ITEM_SET.has(String(itemName || '').toLowerCase())
}

function countScaffoldingItems (items) {
  if (!Array.isArray(items)) return 0
  return items.reduce((total, item) => {
    if (!isScaffoldingItem(item && item.name)) return total
    const count = Number(item.count)
    return total + (Number.isFinite(count) && count > 0 ? count : 0)
  }, 0)
}

function configureScaffolding (movements, registry) {
  if (!movements || !registry || !registry.itemsByName) {
    throw new Error('Pathfinder movements and item registry are required.')
  }
  const ids = SCAFFOLDING_ITEMS
    .map(name => registry.itemsByName[name] && registry.itemsByName[name].id)
    .filter(Number.isInteger)
  movements.scafoldingBlocks = [...new Set(ids)]
  movements.allow1by1towers = movements.scafoldingBlocks.length > 0
  return movements.scafoldingBlocks.slice()
}

function getStorageDepositPlan (items, excludedNames = []) {
  const excluded = new Set(excludedNames.map(name => String(name || '').toLowerCase()))
  const grouped = new Map()
  for (const item of Array.isArray(items) ? items : []) {
    const name = String(item && item.name || '').toLowerCase()
    const type = item && item.type
    const count = Number(item && item.count)
    if (!name || !Number.isInteger(type) || !Number.isFinite(count) || count <= 0 ||
        !isStorableItem(name) || excluded.has(name)) continue
    const current = grouped.get(type) || { type, name, count: 0 }
    current.count += count
    grouped.set(type, current)
  }

  let reserveLeft = Math.min(
    SCAFFOLDING_RESERVE_COUNT,
    countScaffoldingItems([...grouped.values()])
  )
  const plan = []
  for (const item of grouped.values()) {
    const keep = isScaffoldingItem(item.name) ? Math.min(item.count, reserveLeft) : 0
    if (isScaffoldingItem(item.name)) reserveLeft -= keep
    const depositCount = item.count - keep
    if (depositCount > 0) plan.push({ type: item.type, name: item.name, count: depositCount })
  }
  return plan
}

function validateConnection (config) {
  if (!config || typeof config !== 'object') return 'Missing connection configuration.'
  const host = String(config.host || '').trim()
  if (!host || host.length > 253 || /[\s/\\@?#]/.test(host) || host.includes('://')) return 'Invalid server host.'
  const port = Number(config.port || 25565)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'Invalid server port.'
  if (!/^[A-Za-z0-9_]{3,16}$/.test(String(config.username || ''))) return 'Invalid offline account name.'
  if (config.version !== TARGET_VERSION) return 'This engine is pinned to Minecraft Java 26.1.'
  if (config.serverOfflineModeConfirmed !== true) {
    return 'Offline login requires explicit confirmation that the server uses online-mode=false.'
  }
  return null
}

function normalizeMission (input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Mission must be an object.')
  const type = String(input.type || '').trim().toLowerCase()
  const allowedKeys = {
    idle: ['type'],
    gather_wood: ['type', 'count', 'autonomous'],
    mine: ['type', 'ores', 'autoDefend', 'autonomous'],
    hunt: ['type', 'resource', 'count'],
    follow: ['type', 'player'],
    return_home: ['type'],
    survive: ['type', 'autoDefend']
  }[type]
  if (!allowedKeys) throw new Error('Unsupported mission type.')
  if (Object.keys(input).some(key => !allowedKeys.includes(key))) {
    throw new Error('Mission contains unsupported fields.')
  }
  if (type === 'gather_wood') {
    if (input.autonomous != null && typeof input.autonomous !== 'boolean') throw new Error('autonomous must be a boolean.')
    const count = input.count == null ? 8 : Number(input.count)
    if (!Number.isInteger(count) || count < 1 || count > 64) throw new Error('Wood-gathering count must be an integer from 1 to 64.')
    const mission = { type, count }
    if (input.autonomous === true) mission.autonomous = true
    return mission
  }
  if (type === 'mine') {
    if (input.ores != null && !Array.isArray(input.ores)) {
      throw new Error('Invalid ore target list.')
    }
    if (input.autoDefend != null && typeof input.autoDefend !== 'boolean') {
      throw new Error('autoDefend must be a boolean.')
    }
    if (input.autonomous != null && typeof input.autonomous !== 'boolean') {
      throw new Error('autonomous must be a boolean.')
    }
    const source = Array.isArray(input.ores) ? input.ores : DEFAULT_ORES
    // Bound raw model input before deduplication so repeated entries cannot bypass the cap.
    if (source.length === 0 || source.length > 24) throw new Error('Invalid ore target list.')
    const ores = [...new Set(source.map(value => String(value).trim().toLowerCase()))]
    if (ores.length === 0 || ores.some(value => !/^[a-z0-9_]{1,48}$/.test(value))) {
      throw new Error('Invalid ore target list.')
    }
    const mission = { type, ores, autoDefend: input.autoDefend !== false }
    if (input.autonomous === true) mission.autonomous = true
    return mission
  }
  if (type === 'hunt') {
    const resource = String(input.resource || '').trim().toLowerCase()
    if (!Object.prototype.hasOwnProperty.call(RESOURCE_HUNT_TARGETS, resource)) {
      throw new Error('Unsupported resource hunt target.')
    }
    const count = input.count == null ? 1 : Number(input.count)
    if (!Number.isInteger(count) || count < 1 || count > 64) {
      throw new Error('Resource hunt count must be an integer from 1 to 64.')
    }
    return { type, resource, count }
  }
  if (type === 'follow') {
    const player = String(input.player || '').trim()
    if (!/^[A-Za-z0-9_]{3,16}$/.test(player)) throw new Error('Invalid player name.')
    return { type, player }
  }
  if (type === 'survive') {
    if (input.autoDefend != null && typeof input.autoDefend !== 'boolean') {
      throw new Error('autoDefend must be a boolean.')
    }
    return { type, autoDefend: input.autoDefend !== false }
  }
  return { type }
}

const ADDRESS_CONTINUATION_STARTS = new Set(Array.from('你我他在干吗嘛呢会能可怎为帮请去来回看听跟挖砍伐打做找吃拿给问说有没想要别快这那'))
const ADDRESS_SEPARATORS = /^[\s，,:：、。！？!?；;+~*>\-]+/u
const ADDRESS_TRAILING_SEPARATORS = /[\s，,:：、。！？!?；;]+$/u

/**
 * A direct call is recognized when the bot's name appears at the start of a
 * line or after chat punctuation/spacing. @ remains optional for compatibility.
 * Incidental mentions inside ordinary words or sentences are ignored.
 */
function extractAddressedPrompt (username, displayName, message) {
  const text = String(message || '').trim()
  const command = text.match(/^!syn\s+ask\s+([\s\S]+)$/i)
  if (command && command[1].trim()) return command[1].trim()

  const names = [...new Set([displayName, username]
    .map(value => String(value || '').trim())
    .filter(Boolean))].sort((a, b) => b.length - a.length)
  const prefixBoundary = /[\s，,:：、。！？!?；;@+~*>\-]/u
  const suffixBoundary = /[\s，,:：、。！？!?；;+~*>\-]/u
  const normalized = text.toLocaleLowerCase()

  for (const name of names) {
    const wanted = name.toLocaleLowerCase()
    let searchFrom = 0
    while (searchFrom < text.length) {
      const index = normalized.indexOf(wanted, searchFrom)
      if (index < 0) break
      const before = index > 0 ? Array.from(text.slice(0, index)).pop() : ''
      const after = Array.from(text.slice(index + name.length))[0]
      const startsCall = index === 0 || (before && prefixBoundary.test(before))
      const endsCall = !after || suffixBoundary.test(after) || ADDRESS_CONTINUATION_STARTS.has(after)
      if (startsCall && endsCall) {
        const removeStart = before === '@' ? index - 1 : index
        const combined = text.slice(0, removeStart) + text.slice(index + name.length)
        const remainder = combined.replace(ADDRESS_SEPARATORS, '').trim()
        return remainder || '有人呼唤了我的名字，请自然回应。'
      }
      searchFrom = index + Math.max(1, name.length)
    }
  }
  return null
}

function isActiveChatFollowUp (activePlayer, expiresAt, player, now = Date.now()) {
  const active = String(activePlayer || '').trim().toLowerCase()
  const sender = String(player || '').trim().toLowerCase()
  const expiry = Number(expiresAt)
  return Boolean(active && sender && active === sender && Number.isFinite(expiry) && now < expiry)
}

function isExplicitPvpChallenge (prompt) {
  const text = String(prompt || '').trim()
  if (!text) return false
  if (/(?:\b(?:don't|do not|not|no|stop|cancel|avoid)\b|不要|别|不想|停止|取消)/i.test(text)) return false
  return /(?:\b(?:fight me|duel me|pvp me|pvp with me|duel with me|let'?s pvp|can we pvp|want to pvp|challenge me)\b|\bchallenge\b.{0,24}\bpvp\b|(?:(?:和|跟)我(?:打|pvp|决斗)|我(?:想|要)?(?:跟你|和你)(?:打|pvp|决斗)|来(?:(?:和|跟)我)?(?:打|pvp|决斗)))/i.test(text)
}

function parseLocalWoodMission (prompt) {
  const original = String(prompt || '').trim().replace(/[，,。！？!?；;]+/g, ' ').replace(/\s+/g, ' ')
  if (!original || original.length > 120) return null

  // Strip imperative wrappers, but never turn questions or negative statements
  // such as "你会砍树吗" or "我不会砍树" into gameplay tasks.
  const command = original
    .replace(/^(?:(?:我们|我)\s*(?:要求|希望|叫|让|要)\s*(?:你|他|她|它|机器人)?|(?:你\s*(?:应该|需要|得)|请你|请|麻烦你|麻烦|帮我|给我|你|现在|马上|立刻|赶紧|去)\s*)+/u, '')
    .replace(/(?:一下|吧|谢谢)$/u, '')
    .trim()

  const chop = command.match(/^(?:(?:去\s*)?(?:(?:把|将)\s*)?(?:附近的?\s*)?(?:树木?|树)(?:砍掉|砍了|砍下来)|(?:去\s*)?(?:砍树|伐木|砍伐树木|找树砍|chop(?:\s+trees?)?|cut\s+down\s+trees?))(?:\s*(\d{1,2})\s*(?:个|根|块|棵)?(?:原木|木头|木材|树|trees?|logs?|wood)?)?$/iu)
  if (chop) {
    const count = chop[1] == null ? 8 : Number(chop[1])
    return Number.isInteger(count) && count >= 1 && count <= 64 ? { type: 'gather_wood', count } : null
  }

  const collect = command.match(/^(?:(?:收集|采集|collect)(?:\s*(\d{1,2})\s*(?:个|根|块)?\s*(?:原木|木头|木材|wood|logs?)|\s*(?:原木|木头|木材|wood|logs?)(?:\s*(\d{1,2}))?))$/iu)
  if (!collect) return null
  const count = collect[1] == null ? (collect[2] == null ? 8 : Number(collect[2])) : Number(collect[1])
  return Number.isInteger(count) && count >= 1 && count <= 64 ? { type: 'gather_wood', count } : null
}

function isMobEntity (entity) {
  if (!entity || entity.username) return false
  const type = String(entity.type || '').toLowerCase()
  if (NON_MOB_ENTITY_TYPES.has(type)) return false
  return MOB_ENTITY_TYPES.has(type) || MOB_ENTITY_KINDS.has(String(entity.kind || ''))
}

function isHostileMob (entity) {
  if (!isMobEntity(entity)) return false
  const name = String(entity.name || '').toLowerCase()
  if (CONDITIONAL_HOSTILE_MOBS.has(name)) return false
  // Prefer minecraft-data's current entity classification so new vanilla or
  // modded hostile mobs are not silently ignored by an old name whitelist.
  return HOSTILE_MOBS.has(name) ||
    String(entity.type || '').toLowerCase() === 'hostile' ||
    String(entity.kind || '') === 'Hostile mobs'
}

// Used to identify known threats from Mineflayer entity observations.
// The raw damage_event path separately preserves unknown/custom sources so
// they still reach the model even when no static category can classify them.
function isMobThreat (entity) {
  if (!isMobEntity(entity)) return false
  const name = String(entity.name || '').toLowerCase()
  return HOSTILE_MOBS.has(name) ||
    CONDITIONAL_HOSTILE_MOBS.has(name) ||
    String(entity.type || '').toLowerCase() === 'hostile' ||
    String(entity.kind || '') === 'Hostile mobs'
}

function isResourceHuntTarget (resource, entityName) {
  const targets = RESOURCE_HUNT_TARGETS[String(resource || '').toLowerCase()]
  return Boolean(targets && targets.entities.includes(String(entityName || '').toLowerCase()))
}

// The player is independent, not owned by a particular server user. It may accept
// work while doing its own routine, but will not silently abandon an explicitly
// accepted ongoing task. Resource hunts are bounded and resume that task.
function canAcceptPlayerMission (currentMission, nextMission) {
  if (!nextMission || !nextMission.type || nextMission.type === 'idle') return false
  if (!currentMission || currentMission.type === 'idle' || currentMission.type === 'survive' || currentMission.autonomous === true) {
    return true
  }
  if (nextMission.type === 'hunt') return true
  return currentMission.type === 'mine' && nextMission.type === 'mine'
}


const PROSPECTING_DIRECTIONS = Object.freeze([
  [0, -1], [1, -1], [1, 0], [1, 1],
  [0, 1], [-1, 1], [-1, 0], [-1, -1]
])

/**
 * Deterministic, bounded surface/cave prospecting around the mission origin.
 * It chooses reachable nearby landmarks; it never instructs Pathfinder to dig terrain.
 */
function prospectingTarget (origin, index) {
  if (!origin || !Number.isFinite(origin.x) || !Number.isFinite(origin.z)) {
    throw new Error('A valid prospecting origin is required.')
  }
  const boundedIndex = ((Math.trunc(Number(index) || 0) % 40) + 40) % 40
  const ring = Math.floor(boundedIndex / PROSPECTING_DIRECTIONS.length)
  const direction = PROSPECTING_DIRECTIONS[boundedIndex % PROSPECTING_DIRECTIONS.length]
  const radius = 24 + ring * 16
  return {
    x: Math.round(origin.x + direction[0] * radius),
    z: Math.round(origin.z + direction[1] * radius),
    radius,
    nextIndex: (boundedIndex + 1) % 40
  }
}

function summarizeKnockback (startPosition, endPosition, peakVelocity, finalVelocity, physicsTicks = 0) {
  const validVector = value => value && [value.x, value.y, value.z].every(component => Number.isFinite(Number(component)))
  const start = validVector(startPosition)
    ? { x: Number(startPosition.x), y: Number(startPosition.y), z: Number(startPosition.z) }
    : null
  const end = validVector(endPosition)
    ? { x: Number(endPosition.x), y: Number(endPosition.y), z: Number(endPosition.z) }
    : null
  const peak = validVector(peakVelocity)
    ? { x: Number(peakVelocity.x), y: Number(peakVelocity.y), z: Number(peakVelocity.z) }
    : { x: 0, y: 0, z: 0 }
  const final = validVector(finalVelocity)
    ? { x: Number(finalVelocity.x), y: Number(finalVelocity.y), z: Number(finalVelocity.z) }
    : null
  const displacement = start && end
    ? { x: end.x - start.x, y: end.y - start.y, z: end.z - start.z }
    : null
  const horizontalDisplacement = displacement ? Math.hypot(displacement.x, displacement.z) : null
  const peakHorizontalSpeed = Math.hypot(peak.x, peak.z)
  return {
    startPosition: start,
    endPosition: end,
    displacement,
    horizontalDisplacement: horizontalDisplacement == null ? null : Number(horizontalDisplacement.toFixed(3)),
    verticalDisplacement: displacement ? Number(displacement.y.toFixed(3)) : null,
    peakVelocity: { x: Number(peak.x.toFixed(3)), y: Number(peak.y.toFixed(3)), z: Number(peak.z.toFixed(3)) },
    peakHorizontalSpeed: Number(peakHorizontalSpeed.toFixed(3)),
    finalVelocity: final ? { x: Number(final.x.toFixed(3)), y: Number(final.y.toFixed(3)), z: Number(final.z.toFixed(3)) } : null,
    physicsTicks: Math.max(0, Math.trunc(Number(physicsTicks) || 0)),
    knockbackObserved: Boolean((horizontalDisplacement != null && horizontalDisplacement >= 0.08) || peakHorizontalSpeed >= 0.08 || Math.abs(peak.y) >= 0.08)
  }
}

function survivalPriority ({ health, food, emptySlots, creeperDistance, hostileDistance, mission }) {
  if (Number.isFinite(health) && health <= 8) return 'retreat'
  if (Number.isFinite(creeperDistance) && creeperDistance <= 6) return 'retreat'
  if (Number.isFinite(hostileDistance) && hostileDistance <= 9) return 'defend'
  if (Number.isFinite(food) && food <= 12) return 'eat'
  if (Number.isFinite(emptySlots) && emptySlots <= 1) return 'inventory_full'
  if (mission && ['mine', 'gather_wood', 'survive'].includes(mission.type)) return 'work'
  return 'idle'
}

module.exports = {
  DEFAULT_ORES, FOOD_ITEMS, STORABLE_ITEMS, TARGET_VERSION, RESOURCE_HUNT_TARGETS,
  SCAFFOLDING_ITEMS, SCAFFOLDING_RESERVE_COUNT, SCAFFOLDING_SOURCE_BLOCKS,
  canAcceptPlayerMission, configureScaffolding, countScaffoldingItems, countWoodItems, extractAddressedPrompt, isActiveChatFollowUp,
  getStorageDepositPlan, isExplicitPvpChallenge, isMobEntity, isHostileMob, isMobThreat, isResourceHuntTarget,
  isScaffoldingItem, isStorableItem, isWoodItemName, normalizeMission, parseLocalWoodMission, prospectingTarget, summarizeKnockback, survivalPriority, validateConnection
}
