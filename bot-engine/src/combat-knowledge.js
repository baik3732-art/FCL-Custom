'use strict'

const catalog = require('./combat-knowledge-data.json')
const { selectFightStyle } = require('./pvp-tactics')

const MAX_CONTEXT_ENTRIES = 6
const KNOCKBACK_MEMORY_MS = 120000

const HOSTILE_MOBS = new Set([
  'blaze', 'bogged', 'breeze', 'cave_spider', 'creeper', 'drowned', 'elder_guardian',
  'endermite', 'evoker', 'ghast', 'guardian', 'hoglin', 'husk', 'magma_cube',
  'phantom', 'piglin_brute', 'pillager', 'ravager', 'silverfish', 'skeleton', 'slime',
  'spider', 'stray', 'vex', 'vindicator', 'witch', 'wither_skeleton', 'zoglin',
  'zombie', 'zombie_villager'
])
const CONDITIONAL_MOBS = new Set(['enderman', 'piglin', 'zombified_piglin', 'bee', 'wolf', 'iron_golem'])
const RANGED_MOBS = new Set(['skeleton', 'stray', 'bogged', 'pillager', 'witch', 'blaze', 'ghast', 'drowned'])

function itemNames (state) {
  const names = new Set()
  if (state.heldItem) names.add(String(state.heldItem).toLowerCase().replace(/^minecraft:/, ''))
  for (const item of Array.isArray(state.equipment) ? state.equipment : []) {
    const name = typeof item === 'string' ? item : item && item.name
    if (name) names.add(String(name).toLowerCase().replace(/^minecraft:/, ''))
  }
  const items = state.inventory && Array.isArray(state.inventory.items) ? state.inventory.items : []
  for (const item of items) if (item && item.name) names.add(String(item.name).toLowerCase().replace(/^minecraft:/, ''))
  return names
}

function deriveCombatSignals (state = {}, now = Date.now()) {
  const signals = new Set()
  const entities = Array.isArray(state.nearbyEntities) ? state.nearbyEntities : []
  const mobs = entities.filter(entity => entity && HOSTILE_MOBS.has(String(entity.name || '').toLowerCase().replace(/^minecraft:/, '')))
  const conditionalMobs = entities.filter(entity => entity && CONDITIONAL_MOBS.has(String(entity.name || '').toLowerCase().replace(/^minecraft:/, '')))
  const distance = entity => entity && entity.distance != null && Number.isFinite(Number(entity.distance)) ? Number(entity.distance) : Infinity
  const nearbyHostiles = mobs.filter(entity => distance(entity) <= 14)
  const closeHostiles = mobs.filter(entity => distance(entity) <= 10)
  const names = itemNames(state)
  const hasMeleeWeapon = [...names].some(name => /(?:^|_)(?:sword|axe)$/.test(name))
  const hasAnyCombatWeapon = [...names].some(name => /(?:sword|axe|bow|crossbow|trident)$/.test(name))
  const hasRangedWeapon = [...names].some(name => /(?:bow|crossbow|trident|spear)$/.test(name))
  const hasShield = [...names].some(name => name.includes('shield'))
  const physics = state.physics || {}
  const knockback = state.lastKnockback
  const knockbackAt = knockback && knockback.observedAt != null ? Number(knockback.observedAt) : NaN
  const recentKnockback = Number.isFinite(knockbackAt) && now >= knockbackAt && now - knockbackAt <= KNOCKBACK_MEMORY_MS
  const players = entities.filter(entity => entity && String(entity.type || '').toLowerCase() === 'player')
  const allowed = new Set((state.pvp && Array.isArray(state.pvp.allowedTargets) ? state.pvp.allowedTargets : []).map(name => String(name).toLowerCase()))
  const authorizedPlayerNearby = Boolean(state.pvp && state.pvp.enabled === true && players.some(player => allowed.has(String(player.name || '').toLowerCase())))

  if (nearbyHostiles.length) signals.add('nearby_hostile')
  if (mobs.some(entity => distance(entity) <= 4.5)) signals.add('melee_engagement')
  if (closeHostiles.length >= 2) signals.add('multiple_threats')
  if (mobs.some(entity => String(entity.name).toLowerCase().replace(/^minecraft:/, '') === 'creeper' && distance(entity) <= 8)) signals.add('creeper_close')
  if (mobs.some(entity => RANGED_MOBS.has(String(entity.name).toLowerCase().replace(/^minecraft:/, '')) && distance(entity) <= 32)) signals.add('ranged_threat')
  if (mobs.some(entity => String(entity.name).toLowerCase().replace(/^minecraft:/, '') === 'phantom' && distance(entity) <= 24)) signals.add('phantom')
  if (conditionalMobs.some(entity => String(entity.name).toLowerCase().replace(/^minecraft:/, '') === 'enderman' && distance(entity) <= 24)) signals.add('enderman')
  if (conditionalMobs.some(entity => distance(entity) <= 14)) signals.add('neutral_mob')
  const explicitHunt = Boolean(state.mission && state.mission.type === 'hunt' && conditionalMobs.length > 0)
  if (recentKnockback) signals.add('knockback')
  if (physics.inLava === true || physics.onFire === true || state.inLava === true || state.onFire === true) signals.add('hazard')
  if (state.health != null && Number.isFinite(Number(state.health)) && Number(state.health) < 6) signals.add('critical_health')
  if (state.food != null && Number.isFinite(Number(state.food)) && Number(state.food) <= 6) signals.add('critical_food')
  if (hasMeleeWeapon) signals.add('melee_weapon_available')
  if (hasAnyCombatWeapon) signals.add('weapon_available')
  if (hasRangedWeapon) signals.add('ranged_weapon_available')
  if (hasShield) signals.add('shield_available')
  if ([...names].some(name => /_axe$/.test(name))) signals.add('axe_available')
  if (names.has('mace') && names.has('wind_charge') || names.has('elytra')) signals.add('mobility_kit_available')
  if (['cobweb', 'lava_bucket', 'water_bucket'].some(name => names.has(name))) signals.add('terrain_control_items_available')
  if (['golden_apple', 'enchanted_golden_apple', 'potion', 'splash_potion'].some(name => names.has(name))) signals.add('healing_items_available')
  if (!hasAnyCombatWeapon) signals.add('no_weapon_available')
  if (authorizedPlayerNearby) signals.add('authorized_player_pvp')

  const active = signals.has('nearby_hostile') || signals.has('knockback') || signals.has('hazard') ||
    signals.has('critical_health') && nearbyHostiles.length > 0 || authorizedPlayerNearby || explicitHunt
  if (active) signals.add('combat')
  return [...signals]
}

function retrieveCombatKnowledge (state = {}, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const maxEntries = Number.isInteger(options.maxEntries)
    ? Math.max(1, Math.min(MAX_CONTEXT_ENTRIES, options.maxEntries))
    : MAX_CONTEXT_ENTRIES
  const signals = deriveCombatSignals(state, now)
  if (!signals.includes('combat')) {
    return { version: catalog.version, active: false, signals: [], entries: [] }
  }

  const signalSet = new Set(signals)
  const selected = catalog.entries
    .map(entry => {
      const matched = entry.triggers.filter(trigger => signalSet.has(trigger))
      const required = Array.isArray(entry.requires) ? entry.requires : []
      if (!matched.length || !required.every(signal => signalSet.has(signal))) return null
      const score = entry.priority + matched.length * 4 + required.length * 2
      return { entry, matched: [...matched, ...required], score }
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
    .slice(0, maxEntries)
    .map(({ entry, matched }) => ({
      id: entry.id,
      topic: entry.topic,
      title: entry.title,
      guidance: entry.guidance,
      matchedSignals: matched,
      source: entry.source
    }))

  const selectedStyle = selectFightStyle(state)
  return {
    version: catalog.version,
    active: true,
    signals,
    selectedStyle: {
      ...selectedStyle,
      targetType: signals.includes('authorized_player_pvp') ? 'authorized_player_pvp' : 'mob_pve',
      styleSwitchLimit: 2,
      switchOnlyWhenEvidenceShowsDisadvantage: true
    },
    entries: selected
  }
}

module.exports = { MAX_CONTEXT_ENTRIES, deriveCombatSignals, retrieveCombatKnowledge }
