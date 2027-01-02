'use strict'

const { STATE } = require('./combat-permission')
const { createFightStyleDirector, FIGHT_STYLE_MODE } = require('./pvp-tactics')

const HP_ENTER = 6
const HP_EXIT = 16
const FIGHT_ENTER = 16
const FIGHT_EXIT = 32
const SAFE_DISTANCE = 24
const NO_HIT_MS = 4000
const COMBAT_MODES = new Set(['auto', 'aggressive', 'defensive', 'circle', 'kite', 'backstep', 'left', 'right'])
const HOSTILE_ENTITY_NAMES = new Set([
  'blaze', 'breeze', 'cave_spider', 'creeper', 'drowned', 'elder_guardian',
  'enderman', 'endermite', 'evoker', 'ghast', 'guardian', 'hoglin', 'husk',
  'magma_cube', 'phantom', 'piglin_brute', 'pillager', 'ravager', 'shulker',
  'silverfish', 'skeleton', 'slime', 'spider', 'stray', 'vex', 'vindicator',
  'warden', 'witch', 'wither_skeleton', 'zoglin', 'zombie',
  'zombie_villager', 'zombified_piglin'
])

function distanceTo (a, b) {
  if (!a || !b) return Infinity
  const value = typeof a.distanceTo === 'function'
    ? a.distanceTo(b)
    : Math.hypot(Number(a.x) - Number(b.x), Number(a.y) - Number(b.y), Number(a.z) - Number(b.z))
  return Number.isFinite(value) ? value : Infinity
}

function isHostile (entity) {
  if (!entity || entity.username || String(entity.type || '').toLowerCase() === 'player') return false
  const type = String(entity.type || '').toLowerCase()
  const kind = String(entity.kind || '')
  const name = String(entity.name || entity.mobType || '').toLowerCase().replace(/^minecraft:/, '')
  return type === 'hostile' || kind === 'Hostile mobs' || HOSTILE_ENTITY_NAMES.has(name)
}

class CombatController {
  constructor (bot, { runAttack, consumeFood, getCombatState, opponentHistory = [], onEvent = () => {}, now = () => Date.now() } = {}) {
    if (!bot) throw new Error('A Mineflayer bot is required.')
    if (typeof runAttack !== 'function') throw new Error('A combat attack executor is required.')
    this.bot = bot
    this.runAttack = runAttack
    this.consumeFood = typeof consumeFood === 'function' ? consumeFood : null
    this.getCombatState = typeof getCombatState === 'function' ? getCombatState : null
    this.fightStyleDirector = createFightStyleDirector()
    this.restoredOpponentProfiles = this.fightStyleDirector.restore(opponentHistory)
    this.fightStyle = null
    this._fightStyleApplied = false
    this.onEvent = onEvent
    this.now = now
    this.state = STATE.IDLE
    this.strategy = { mode: 'auto', range: 2.8, style: null }
    this.targetName = ''
    this.lastHitAt = 0
    this.escapeStartedAt = 0
    this.escapeDestination = null
    this._sequence = 0
    this._abortController = null
    this._runPromise = null
    this._eating = false
    this._eatPromise = null
    this._tacticalActionDepth = 0
    this._tacticalActionName = ''
    this._ownsNavigation = false
    this.navigationDestination = null
    this._ended = false
  }

  emit (type, detail = {}) {
    try { this.onEvent({ type, at: this.now(), ...detail }) } catch (_) {}
  }

  setState (state, detail = {}) {
    if (this.state === state) return
    const previous = this.state
    this.state = state
    this.emit('combat_state_changed', { previous, state, ...detail })
  }

  ownsControls () {
    return this.state === STATE.FIGHT || this.state === STATE.LOW_HP_ESCAPE || this._ownsNavigation
  }

  isTacticalActionActive () {
    return this._tacticalActionDepth > 0
  }

  isTargetActive (entity) {
    return Boolean(this._runPromise && entity && this._activeTargetEntity &&
      Number(entity.id) === Number(this._activeTargetEntity.id))
  }

  async withTacticalAction (name, operation) {
    if (typeof operation !== 'function') throw new Error('A tactical action callback is required.')
    if (this.state !== STATE.FIGHT) return operation()
    const actionName = String(name || 'combat_item_action').slice(0, 64)
    const first = this._tacticalActionDepth === 0
    this._tacticalActionDepth++
    this._tacticalActionName = actionName
    if (first) {
      this.emit('combat_tactical_action_started', { action: actionName })
      // Release the low-level PVP follow loop while the selected item action
      // owns the hand or navigation controls. attackMob will re-engage the
      // same still-live target after this lock is released.
      try {
        if (this.bot.pvp && this.bot.pvp.target && this.bot.pvp.forceStop) this.bot.pvp.forceStop()
      } catch (_) {}
    }
    try {
      const result = await operation()
      this.emit('combat_tactical_action_finished', { action: actionName })
      return result
    } catch (error) {
      this.emit('combat_tactical_action_failed', {
        action: actionName,
        message: String(error && error.message || error).slice(0, 180)
      })
      throw error
    } finally {
      this._tacticalActionDepth = Math.max(0, this._tacticalActionDepth - 1)
      if (this._tacticalActionDepth === 0) {
        this._tacticalActionName = ''
        this.emit('combat_tactical_action_released', { action: actionName })
      }
    }
  }

  snapshot () {
    return {
      state: this.state,
      active: Boolean(this._runPromise),
      target: this.targetName || null,
      targetType: this._activeTargetEntity ? 'player' : (this.targetName ? 'mob' : null),
      targetEntityId: this._activeTargetEntity && Number.isSafeInteger(Number(this._activeTargetEntity.id)) ? Number(this._activeTargetEntity.id) : null,
      tacticalActionActive: this.isTacticalActionActive(),
      strategy: { ...this.strategy },
      fightStyle: this.fightStyle,
      styleMemory: this.fightStyleDirector.active,
      lastHitAt: this.lastHitAt || null,
      escapeDestination: this.escapeDestination
    }
  }

  async engage (targetName, targetEntity = null) {
    const name = String(targetName || '').trim().toLowerCase().replace(/^minecraft:/, '')
    if (!/^[a-z0-9_.-]{1,64}$/.test(name)) throw new Error('Combat target name is invalid.')
    if (this._ended) throw new Error('Combat controller has stopped.')
    if (this.state === STATE.LOW_HP_ESCAPE) {
      throw new Error('Attack request rejected while low-health escape is active.')
    }
    if (this._runPromise && this.targetName === name &&
        (!targetEntity || !this._activeTargetEntity || this._activeTargetEntity.id === targetEntity.id)) {
      return { started: true, alreadyActive: true, target: name, strategy: { ...this.strategy }, executorOwned: true }
    }
    if (this._runPromise) this.stopAttack('retarget')

    this._ownsNavigation = false
    this.navigationDestination = null
    this.targetName = name
    this._activeTargetEntity = targetEntity || null
    this.fightStyle = null
    this._fightStyleApplied = false
    if (targetEntity && this.getCombatState) {
      try {
        const styleState = this.getCombatState(targetEntity)
        const style = this.fightStyleDirector.begin(styleState, this.now())
        if (style) {
          this.fightStyle = style.style
          this.strategy.style = style.style
          this.strategy.mode = FIGHT_STYLE_MODE[style.style] || 'auto'
          this._fightStyleApplied = true
          this.emit('combat_style_selected', { ...style, mode: this.strategy.mode })
        }
      } catch (error) {
        this.emit('combat_style_selection_failed', { message: String(error && error.message || error).slice(0, 160) })
      }
    }
    this.setState(STATE.FIGHT, { target: name, targetType: targetEntity ? 'player' : 'mob', fightStyle: this.fightStyle })
    const sequence = ++this._sequence
    const abortController = new AbortController()
    this._abortController = abortController
    const run = Promise.resolve().then(() =>
      this.runAttack(name, abortController.signal, () => ({ ...this.strategy }), targetEntity)
    )
    this._runPromise = run
    run.then(
      result => this.finishAttack(sequence, null, result),
      error => this.finishAttack(sequence, error, null)
    )
    this.emit('combat_attack_started', { target: name, strategy: { ...this.strategy } })
    return { started: true, target: name, strategy: { ...this.strategy }, executorOwned: true }
  }

  finishAttack (sequence, error, result) {
    if (sequence !== this._sequence) return
    this._runPromise = null
    this._abortController = null
    const target = this.targetName
    const targetEntity = this._activeTargetEntity
    const targetType = targetEntity ? 'player' : (target ? 'mob' : null)
    this.targetName = ''
    this._activeTargetEntity = null
    this.fightStyle = null
    this._fightStyleApplied = false
    if (targetType === 'player') {
      this.strategy.style = null
      this.strategy.mode = 'auto'
    }
    if (error) {
      this.emit('combat_attack_failed', {
        target,
        targetType,
        targetEntityId: targetEntity && targetEntity.id != null ? Number(targetEntity.id) : null,
        message: String(error && error.message || error).slice(0, 240)
      })
    } else {
      this.emit('combat_attack_finished', { target, targetType, targetEntityId: targetEntity && targetEntity.id != null ? Number(targetEntity.id) : null, result })
    }
    if (this.state === STATE.FIGHT) this.setState(STATE.IDLE, { target })
  }

  applyStrategy ({ mode, range, style } = {}) {
    if (style != null) {
      const normalizedStyle = String(style).trim().toUpperCase()
      if (!FIGHT_STYLE_MODE[normalizedStyle]) throw new Error('Unsupported PvP fight style.')
      this.fightStyle = normalizedStyle
      this.strategy.style = normalizedStyle
      if (mode == null) mode = FIGHT_STYLE_MODE[normalizedStyle]
    }
    if (mode != null) {
      const normalized = String(mode).trim().toLowerCase()
      if (!COMBAT_MODES.has(normalized)) throw new Error('Unsupported combat mode.')
      this.strategy.mode = normalized
    }
    if (range != null) {
      const value = Number(range)
      if (!Number.isFinite(value) || value < 2 || value > 4.2) {
        throw new Error('Combat range must be between 2 and 4.2 blocks.')
      }
      this.strategy.range = value
    }
    if (this.bot.pvp) {
      const preferredRange = this.strategy.range
      const mode = this.strategy.mode
      this.bot.pvp.followRange = mode === 'aggressive'
        ? Math.max(1.2, preferredRange - 1.1)
        : mode === 'defensive' || mode === 'kite'
          ? Math.min(3.6, preferredRange - 0.2)
          : Math.max(1.6, preferredRange - 0.6)
      this.bot.pvp.attackRange = Math.min(4.2, Math.max(2.7, preferredRange + 0.2))
      const target = this.bot.pvp.target
      if (target && !this._runPromise && this.bot.pathfinder && typeof this.bot.pathfinder.setGoal === 'function') {
        try {
          const { goals } = require('mineflayer-pathfinder')
          this.bot.pathfinder.setGoal(new goals.GoalFollow(target, this.bot.pvp.followRange), true)
        } catch (_) {}
      }
    }
    this.emit('combat_strategy_changed', { strategy: { ...this.strategy } })
    return { strategy: { ...this.strategy }, active: Boolean(this._runPromise) }
  }

  reposition (mode = 'circle') {
    const normalized = String(mode || 'circle').trim().toLowerCase()
    if (!['circle', 'backstep', 'left', 'right', 'kite'].includes(normalized)) {
      throw new Error('Unsupported reposition mode.')
    }
    if (this.state === STATE.LOW_HP_ESCAPE) {
      const escape = this.startRetreat(12)
      return { reposition: normalized, state: this.state, escape }
    }
    this.applyStrategy({ mode: normalized })
    return { reposition: normalized, state: this.state }
  }

  onDamage (damage) {
    this.lastHitAt = this.now()
    const attacker = damage && damage.sourceEntity
    this.emit('combat_damage_observed', {
      source: String(damage && damage.sourceName || attacker && attacker.name || 'unknown'),
      sourceResolved: Boolean(damage && damage.sourceResolved)
    })
    if (Number.isFinite(this.bot.health) && this.bot.health < HP_ENTER &&
        this.state !== STATE.LOW_HP_ESCAPE) {
      this.enterLowHealthEscape('critical_health')
    }
  }

  tick () {
    if (this._ended || !this.bot.entity || !this.bot.entity.position) return
    const health = Number(this.bot.health)
    const nearestThreat = this.nearestHostile()
    if (this.state !== STATE.LOW_HP_ESCAPE && Number.isFinite(health) &&
        health < HP_ENTER &&
        (this.state === STATE.FIGHT || nearestThreat.distance <= SAFE_DISTANCE)) {
      this.enterLowHealthEscape('critical_health')
      return
    }
    if (this._ownsNavigation && this.navigationDestination) {
      const navigationDistance = distanceTo(this.bot.entity.position, this.navigationDestination)
      if (navigationDistance <= this.navigationDestination.radius + 0.5) {
        this._ownsNavigation = false
        this.navigationDestination = null
        this.emit('combat_goto_completed')
      }
    }
    if (this.state === STATE.FIGHT && this._activeTargetEntity && this.getCombatState) {
      this.updateFightStyle()
    }
    if (this.state === STATE.IDLE && nearestThreat.entity &&
        nearestThreat.distance <= FIGHT_ENTER && Number.isFinite(health) && health > HP_ENTER) {
      const targetName = String(nearestThreat.entity.name || nearestThreat.entity.mobType || '')
        .replace(/^minecraft:/, '')
      if (targetName) {
        this.emit('combat_auto_engage_triggered', {
          target: targetName,
          distance: nearestThreat.distance
        })
        void this.engage(targetName).catch(error => this.emit('combat_auto_engage_failed', {
          target: targetName,
          message: String(error && error.message || error).slice(0, 180)
        }))
      }
      return
    }
    if (this.state === STATE.FIGHT && nearestThreat.distance > FIGHT_EXIT &&
        !this.targetName && !this._runPromise) {
      this.setState(STATE.IDLE, { reason: 'hostiles_out_of_range' })
    }
    if (this.state !== STATE.LOW_HP_ESCAPE) return

    const nearest = this.nearestHostile()
    const noHit = this.now() - this.lastHitAt >= NO_HIT_MS
    const healed = Number.isFinite(health) && health >= HP_EXIT
    if (healed && noHit && nearest.distance > SAFE_DISTANCE) {
      this.clearEscapeGoal()
      this.escapeDestination = null
      this.setState(STATE.IDLE, { reason: 'safe_recovered', health, nearestDistance: nearest.distance })
      this.emit('combat_escape_completed', { health, nearestDistance: nearest.distance })
    }
  }

  updateFightStyle () {
    if (!this._activeTargetEntity || !this.getCombatState || this.state !== STATE.FIGHT) return null
    try {
      const state = this.getCombatState(this._activeTargetEntity)
      const decision = this.fightStyleDirector.observe(state, this.now())
      if (!decision) return null
      if (!this._fightStyleApplied) {
        this._fightStyleApplied = true
        this.fightStyle = decision.style
        this.strategy.style = decision.style
        const mode = FIGHT_STYLE_MODE[decision.style] || 'auto'
        this.applyStrategy({ mode })
        this.emit('combat_style_selected', { ...decision, mode })
      } else if (decision.changed) {
        this.fightStyle = decision.style
        this.strategy.style = decision.style
        const mode = FIGHT_STYLE_MODE[decision.style] || 'auto'
        this.applyStrategy({ mode })
        this.emit('combat_style_changed', {
          ...decision,
          mode,
          reason: 'repeated_opponent_pattern',
          maximumSwitches: 2
        })
      }
      return decision
    } catch (error) {
      this.emit('combat_style_observation_failed', { message: String(error && error.message || error).slice(0, 160) })
      return null
    }
  }

  nearestHostile () {
    const position = this.bot.entity && this.bot.entity.position
    let best = { entity: null, distance: Infinity }
    for (const entity of Object.values(this.bot.entities || {})) {
      if (!isHostile(entity) || !entity.position || entity.isValid === false) continue
      const distance = distanceTo(entity.position, position)
      if (distance < best.distance) best = { entity, distance }
    }
    return best
  }

  enterLowHealthEscape (reason = 'critical_health') {
    if (this.state === STATE.LOW_HP_ESCAPE || this._ended) return
    this.setState(STATE.LOW_HP_ESCAPE, { reason })
    this.escapeStartedAt = this.now()
    this.lastHitAt = Math.max(this.lastHitAt, this.escapeStartedAt)
    this.stopAttack('low_health_escape', true)
    this.startRetreat(12)
    void this.consumeAvailableFood().catch(() => {})
    this.emit('combat_low_health_escape_started', { health: this.bot.health, reason })
  }

  async retreat (distance = 12) {
    if (this._ended) throw new Error('Combat controller has stopped.')
    this.setState(STATE.LOW_HP_ESCAPE, { reason: 'model_requested_retreat' })
    this.escapeStartedAt = this.now()
    this.lastHitAt = Math.max(this.lastHitAt, this.escapeStartedAt)
    this.stopAttack('model_requested_retreat', true)
    const result = this.startRetreat(distance)
    void this.consumeAvailableFood().catch(() => {})
    this.emit('combat_retreat_requested', result)
    return result
  }

  startRetreat (distance = 12) {
    const bot = this.bot
    const position = bot.entity && bot.entity.position
    if (!position || !bot.pathfinder || typeof bot.pathfinder.setGoal !== 'function') {
      return { started: false, reason: 'pathfinder_unavailable' }
    }

    const nearby = Object.values(bot.entities || {}).filter(entity =>
      isHostile(entity) && entity.position && entity.isValid !== false &&
      distanceTo(entity.position, position) <= 64
    )
    const safeCandidates = []
    const baseDistance = Math.max(8, Math.min(32, Number(distance) || 12))

    // Score a full ring instead of summing flee vectors. When enemies surround
    // the bot symmetrically, vector sums cancel and can select an arbitrary
    // direction directly toward one of them. Maximize the nearest-enemy
    // clearance first, then the total clearance, while rejecting unsafe feet.
    for (let sector = 0; sector < 16; sector++) {
      const angle = sector * Math.PI * 2 / 16
      const direction = { x: Math.cos(angle), z: Math.sin(angle) }
      for (const radius of [baseDistance, baseDistance + 4, baseDistance + 8]) {
        const candidate = {
          x: Math.floor(position.x + direction.x * radius),
          y: Math.floor(position.y),
          z: Math.floor(position.z + direction.z * radius)
        }
        if (!this.safeStandAt(candidate)) continue
        const clearances = nearby.map(entity => distanceTo(entity.position, candidate))
        const nearestClearance = clearances.length ? Math.min(...clearances) : 64
        const totalClearance = clearances.reduce((sum, value) => sum + value, 0)
        const score = nearestClearance * 100 + totalClearance
        safeCandidates.push({ candidate, score, nearestClearance, totalClearance, radius, angle })
      }
    }

    safeCandidates.sort((a, b) => b.score - a.score)
    let selected = safeCandidates[0] || null
    if (!selected) {
      // No known safe landing cell: use the best direction opposite the
      // nearest threat as a fallback and let Pathfinder resolve obstacles.
      let nearest = null
      for (const entity of nearby) {
        const d = distanceTo(entity.position, position)
        if (!nearest || d < nearest.distance) nearest = { entity, distance: d }
      }
      let angle
      if (nearest && nearest.entity.position) {
        angle = Math.atan2(position.z - nearest.entity.position.z, position.x - nearest.entity.position.x)
      } else {
        angle = (Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0) + Math.PI / 2
      }
      selected = {
        candidate: {
          x: Math.floor(position.x + Math.cos(angle) * (baseDistance + 8)),
          y: Math.floor(position.y),
          z: Math.floor(position.z + Math.sin(angle) * (baseDistance + 8))
        },
        score: null,
        nearestClearance: null,
        totalClearance: null,
        radius: baseDistance + 8,
        angle,
        safeStand: false
      }
    }

    const destination = selected.candidate
    try {
      const { goals } = require('mineflayer-pathfinder')
      bot.pathfinder.setGoal(new goals.GoalNear(destination.x, destination.y, destination.z, 2), true)
      this.escapeDestination = destination
      this.emit('combat_escape_path_started', {
        destination,
        hostileCount: nearby.length,
        safeStand: selected.safeStand !== false,
        nearestClearance: selected.nearestClearance,
        totalClearance: selected.totalClearance,
        directionRadians: Number(selected.angle.toFixed(3))
      })
      return {
        started: true,
        destination,
        hostileCount: nearby.length,
        nearestClearance: selected.nearestClearance,
        safeStand: selected.safeStand !== false
      }
    } catch (error) {
      this.emit('combat_escape_path_failed', {
        message: String(error && error.message || error).slice(0, 180)
      })
      return { started: false, reason: 'pathfinder_goal_failed' }
    }
  }

  safeStandAt (candidate) {
    const bot = this.bot
    if (!candidate || typeof bot.blockAt !== 'function' || !bot.entity || !bot.entity.position) return false
    const origin = bot.entity.position
    const feet = bot.blockAt(new origin.constructor(candidate.x, candidate.y, candidate.z), false)
    const head = bot.blockAt(new origin.constructor(candidate.x, candidate.y + 1, candidate.z), false)
    const floor = bot.blockAt(new origin.constructor(candidate.x, candidate.y - 1, candidate.z), false)
    if (!feet || !head || !floor || feet.boundingBox === 'block' || head.boundingBox === 'block' || floor.boundingBox !== 'block') return false
    return !/lava|fire|magma|cactus|powder_snow|cobweb|sweet_berry/.test(String(floor.name || '') + ' ' + String(feet.name || '') + ' ' + String(head.name || ''))
  }

  consumeAvailableFood (item) {
    if (this._eating) return this._eatPromise || Promise.resolve({ alreadyEating: true })
    if (!this.consumeFood || this._ended) return Promise.resolve({ consumed: false, reason: 'unavailable' })
    this._eating = true
    this._eatPromise = Promise.resolve()
      .then(() => this.consumeFood(item))
      .then(result => {
        this.emit('combat_escape_food_used', { result })
        return result
      })
      .catch(error => {
        this.emit('combat_escape_food_failed', {
          message: String(error && error.message || error).slice(0, 160)
        })
        throw error
      })
      .finally(() => {
        this._eating = false
        this._eatPromise = null
      })
    return this._eatPromise
  }

  clearEscapeGoal () {
    if (!this.escapeDestination || !this.bot.pathfinder) return
    try { this.bot.pathfinder.setGoal(null) } catch (_) {}
  }

  goto ({ x, y, z, radius = 2 } = {}) {
    const values = [x, y, z].map(Number)
    if (!values.every(Number.isInteger) || values.some(value => Math.abs(value) > 30000000)) {
      throw new Error('goto requires integer world coordinates.')
    }
    if (values[1] < -64 || values[1] > 320) throw new Error('goto Y coordinate is outside the supported world height.')
    const safeRadius = Number(radius)
    if (!Number.isInteger(safeRadius) || safeRadius < 1 || safeRadius > 8) {
      throw new Error('goto radius must be between 1 and 8.')
    }
    if (this.state === STATE.FIGHT) this.stopAttack('model_requested_goto')
    if (this.state !== STATE.LOW_HP_ESCAPE) this.setState(STATE.IDLE, { reason: 'model_requested_goto' })
    if (!this.bot.pathfinder || typeof this.bot.pathfinder.setGoal !== 'function') {
      throw new Error('Pathfinder is unavailable.')
    }
    const { goals } = require('mineflayer-pathfinder')
    this.bot.pathfinder.setGoal(new goals.GoalNear(values[0], values[1], values[2], safeRadius), true)
    this._ownsNavigation = true
    this.navigationDestination = { x: values[0], y: values[1], z: values[2], radius: safeRadius }
    return { started: true, destination: { x: values[0], y: values[1], z: values[2] }, radius: safeRadius }
  }

  stopAttack (reason = 'stopped', keepState = false) {
    this._sequence++
    if (this._abortController) this._abortController.abort()
    this._abortController = null
    this._runPromise = null
    const stoppedPlayerTarget = Boolean(this._activeTargetEntity)
    this.targetName = ''
    this._activeTargetEntity = null
    if (stoppedPlayerTarget) {
      this.fightStyle = null
      this._fightStyleApplied = false
      this.strategy.style = null
      this.strategy.mode = 'auto'
    }
    try {
      const target = this.bot.pvp && this.bot.pvp.target
      if (target && this.bot.pvp.forceStop) this.bot.pvp.forceStop()
    } catch (_) {}
    try { if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null) } catch (_) {}
    try {
      if (typeof this.bot.setControlState === 'function') {
        for (const key of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) this.bot.setControlState(key, false)
      }
    } catch (_) {}
    if (!keepState && this.state === STATE.FIGHT) this.setState(STATE.IDLE, { reason })
    this.emit('combat_attack_stopped', { reason })
  }

  stop () {
    this._ended = true
    this.stopAttack('controller_stopped')
    this._ownsNavigation = false
    this.navigationDestination = null
    this.clearEscapeGoal()
    if (this.state !== STATE.IDLE) this.setState(STATE.IDLE, { reason: 'controller_stopped' })
  }
}

module.exports = { CombatController, COMBAT_MODES, FIGHT_ENTER, FIGHT_EXIT, HP_ENTER, HP_EXIT, NO_HIT_MS, SAFE_DISTANCE }
