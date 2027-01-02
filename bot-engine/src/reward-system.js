'use strict'

// Rewards are computed from authoritative before/after game state, never from model claims.
const RESOURCE_REWARD = 4
const MINERAL_REWARD = 20
const MINERAL_ITEMS = new Set([
  'coal', 'charcoal', 'raw_iron', 'iron_ingot', 'raw_copper', 'copper_ingot',
  'raw_gold', 'gold_ingot', 'diamond', 'emerald', 'lapis_lazuli', 'redstone',
  'quartz', 'netherite_scrap', 'ancient_debris'
])
const CRAFT_REWARD = 10
const EQUIP_REWARD = 8
const WEAPON_HIT_REWARD = 5
const WEAPON_KILL_REWARD = 5
const REWARDABLE_WEAPONS = new Set([
  'wooden_sword', 'stone_sword', 'iron_sword', 'golden_sword', 'diamond_sword', 'netherite_sword',
  'wooden_axe', 'stone_axe', 'iron_axe', 'golden_axe', 'diamond_axe', 'netherite_axe',
  'bow', 'crossbow', 'trident'
])
const MAX_SCORE = 100

function inventoryMap (status) {
  const items = status && status.inventory && Array.isArray(status.inventory.items)
    ? status.inventory.items
    : []
  return new Map(items.map(item => [String(item.name), Number(item.count) || 0]))
}

function equipmentSet (status) {
  return new Set(Array.isArray(status && status.equipment) ? status.equipment.map(String) : [])
}

class RewardTracker {
  constructor () {
    this.score = 0
    this.events = []
    this.rewardedResources = new Set()
    this.rewardedMinerals = new Set()
    this.rewardedCrafts = new Set()
    this.rewardedEquipment = new Set()
    this.rewardedWeaponHits = new Set()
    this.rewardedWeaponKills = new Set()
    this.lastPosition = null
    this.explorationBands = new Set()
  }

  award (kind, points, details = {}) {
    const granted = Math.max(0, Math.min(points, MAX_SCORE - this.score))
    if (granted <= 0) return 0
    this.score += granted
    this.events.push({ kind, points: granted, ...details })
    return granted
  }

  // Call only from combat telemetry that confirms a real damage event / attributed kill.
  // Merely selecting, equipping, swinging, or claiming to use a weapon earns nothing.
  observeWeaponUse ({ weapon, hitConfirmed = false, killConfirmed = false } = {}) {
    const name = String(weapon || '').toLowerCase().replace(/^minecraft:/, '')
    if (!REWARDABLE_WEAPONS.has(name)) return this.snapshot()
    if (hitConfirmed && !this.rewardedWeaponHits.has(name)) {
      this.rewardedWeaponHits.add(name)
      this.award('weapon_first_effective_hit', WEAPON_HIT_REWARD, { weapon: name })
    }
    if (killConfirmed && !this.rewardedWeaponKills.has(name)) {
      this.rewardedWeaponKills.add(name)
      this.award('weapon_first_confirmed_kill', WEAPON_KILL_REWARD, { weapon: name })
    }
    return this.snapshot()
  }

  observeAction ({ action, before, after }) {
    const beforeItems = inventoryMap(before)
    const afterItems = inventoryMap(after)
    const gained = []
    for (const [name, count] of afterItems) {
      const delta = count - (beforeItems.get(name) || 0)
      if (delta > 0) gained.push({ name, count: delta })
    }

    // First acquisition of each mineral is a separate 20-point milestone.
    // Mineral items do not also receive the ordinary 4-point resource award.
    for (const item of gained) {
      if (MINERAL_ITEMS.has(item.name)) {
        if (!this.rewardedMinerals.has(item.name)) {
          this.rewardedMinerals.add(item.name)
          this.rewardedResources.add(item.name)
          this.award('mineral_acquired', MINERAL_REWARD, { item: item.name, count: item.count })
        }
      } else if (!this.rewardedResources.has(item.name)) {
        this.rewardedResources.add(item.name)
        this.award('resource_acquired', RESOURCE_REWARD, { item: item.name, count: item.count })
      }
    }

    // Crafting is rewarded only when the craft tool succeeds AND inventory confirms a real gain.
    if (action && action.name === 'craft_item' && action.status === 'ok') {
      const crafted = gained.find(item => item.name === String(action.args && action.args.item || '').replace(/^minecraft:/, ''))
      const key = crafted && crafted.name
      if (key && !this.rewardedCrafts.has(key)) {
        this.rewardedCrafts.add(key)
        this.award('craft_verified', CRAFT_REWARD, { item: key, count: crafted.count })
      }
    }

    // Equipment points require an actual equipment-state change after the action.
    if (action && action.name === 'equip_item' && action.status === 'ok') {
      const beforeEquipment = equipmentSet(before)
      const afterEquipment = equipmentSet(after)
      const added = [...afterEquipment].filter(name => !beforeEquipment.has(name))
      for (const item of added) {
        if (!this.rewardedEquipment.has(item)) {
          this.rewardedEquipment.add(item)
          this.award('equipment_verified', EQUIP_REWARD, { item })
        }
      }
    }

    return this.snapshot()
  }

  snapshot () {
    return { score: this.score, maxScore: MAX_SCORE, events: this.events.slice() }
  }
}

function finalSurvivalReward ({ health, maxDisplacementBlocks = 0, tracker }) {
  if (!(tracker instanceof RewardTracker)) throw new TypeError('A RewardTracker is required.')
  const healthValue = Number(health)
  if (Number.isFinite(healthValue) && healthValue > 0) {
    tracker.award('survived', healthValue >= 16 ? 15 : healthValue >= 10 ? 10 : 5, { health: healthValue })
  }
  const bands = Math.min(3, Math.floor(Math.max(0, Number(maxDisplacementBlocks) || 0) / 8))
  if (bands > 0 && !tracker.explorationBands.has(bands)) {
    tracker.explorationBands.add(bands)
    tracker.award('exploration_verified', bands * 3, { distanceBands: bands })
  }
  return tracker.snapshot()
}

module.exports = { RewardTracker, finalSurvivalReward, MAX_SCORE }
