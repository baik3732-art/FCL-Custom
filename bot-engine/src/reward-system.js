'use strict'

// Rewards are computed from authoritative before/after game state, never from model claims.
const RESOURCE_REWARD = 4
const CRAFT_REWARD = 10
const EQUIP_REWARD = 8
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
    this.rewardedCrafts = new Set()
    this.rewardedEquipment = new Set()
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

  observeAction ({ action, before, after }) {
    const beforeItems = inventoryMap(before)
    const afterItems = inventoryMap(after)
    const gained = []
    for (const [name, count] of afterItems) {
      const delta = count - (beforeItems.get(name) || 0)
      if (delta > 0) gained.push({ name, count: delta })
    }

    // A material type is rewarded once per run; repeated farming cannot be used to grind points.
    for (const item of gained) {
      if (!this.rewardedResources.has(item.name)) {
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
