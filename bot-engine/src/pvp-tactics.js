'use strict'

const EPSILON = 1e-6

function clamp (value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value))
}

function predictProjectileDodge ({
  botPosition,
  projectilePosition,
  velocity,
  maxTicks = 8,
  hitRadius = 0.9
} = {}) {
  const values = [botPosition, projectilePosition, velocity]
  if (values.some(value => !value ||
      ![value.x, value.y, value.z].every(component => Number.isFinite(Number(component))))) return null

  // Projectile position relative to the bot. The future separation is
  // relative + velocity * ticks; a negative dot product means it is closing.
  const relative = {
    x: Number(projectilePosition.x) - Number(botPosition.x),
    y: Number(projectilePosition.y) - Number(botPosition.y),
    z: Number(projectilePosition.z) - Number(botPosition.z)
  }
  const motion = { x: Number(velocity.x), y: Number(velocity.y), z: Number(velocity.z) }
  const speedSquared = motion.x * motion.x + motion.y * motion.y + motion.z * motion.z
  if (speedSquared < 1e-5) return null

  const timeTicks = -(
    relative.x * motion.x + relative.y * motion.y + relative.z * motion.z
  ) / speedSquared
  if (!Number.isFinite(timeTicks) || timeTicks < 0 || timeTicks > Math.max(1, Number(maxTicks) || 8)) return null

  const miss = {
    x: relative.x + motion.x * timeTicks,
    y: relative.y + motion.y * timeTicks,
    z: relative.z + motion.z * timeTicks
  }
  const closestDistance = Math.hypot(miss.x, miss.y, miss.z)
  if (closestDistance > Math.max(0.3, Number(hitRadius) || 0.9)) return null

  const horizontalSpeed = Math.hypot(motion.x, motion.z)
  let direction
  if (horizontalSpeed > 1e-4) {
    direction = { x: -motion.z / horizontalSpeed, z: motion.x / horizontalSpeed }
  } else {
    const away = Math.hypot(relative.x, relative.z) || 1
    direction = { x: relative.x / away, z: relative.z / away }
  }

  return {
    timeTicks,
    closestDistance,
    direction,
    oppositeDirection: { x: -direction.x, z: -direction.z }
  }
}

function wrapAngle (angle) {
  let value = Number(angle)
  if (!Number.isFinite(value)) return 0
  while (value > Math.PI) value -= Math.PI * 2
  while (value < -Math.PI) value += Math.PI * 2
  return value
}

/**
 * Returns a world-space tangent around the target with a bounded radial
 * correction. Positive side means increasing the bot's polar angle around
 * the target; negative side means decreasing it.
 */
function relativeOrbitStep ({ self, target, side = 1, preferredRange = 2.8 } = {}) {
  if (!self || !target ||
      ![self.x, self.z, target.x, target.z].every(value => Number.isFinite(Number(value)))) {
    return null
  }

  const dx = Number(self.x) - Number(target.x)
  const dz = Number(self.z) - Number(target.z)
  const horizontalDistance = Math.hypot(dx, dz)
  if (horizontalDistance < EPSILON) return null

  const direction = side < 0 ? -1 : 1
  const radial = { x: dx / horizontalDistance, z: dz / horizontalDistance }
  const tangent = { x: -radial.z * direction, z: radial.x * direction }
  const range = Number.isFinite(Number(preferredRange))
    ? clamp(Number(preferredRange), 1.8, 4.5)
    : 2.8
  const rangeError = horizontalDistance - range

  // Too far: add a small component toward the target. Too close: move
  // outward. Tangential movement remains the dominant component.
  const radialCorrection = clamp(rangeError * 0.28, -0.32, 0.32)
  const x = tangent.x - radial.x * radialCorrection
  const z = tangent.z - radial.z * radialCorrection
  const length = Math.hypot(x, z) || 1

  return {
    angle: Math.atan2(dz, dx),
    horizontalDistance,
    radialError: rangeError,
    direction: { x: x / length, z: z / length },
    side: direction
  }
}

/**
 * Decompose a world-space direction into Mineflayer's movement keys. Yaw
 * follows the target, so the tangent normally maps to a lateral key while
 * radial correction can add a small forward/back component.
 */
function selectMultiThreatStep ({
  self,
  target,
  hostiles = [],
  safeStep = () => true,
  preferredRange = 2.8,
  stepDistance = 0.85
} = {}) {
  if (!self || !target ||
      ![self.x, self.z, target.x, target.z].every(value => Number.isFinite(Number(value)))) return null
  const threats = hostiles.filter(entity => entity && entity.position &&
    [entity.position.x, entity.position.z].every(value => Number.isFinite(Number(value))) &&
    Math.hypot(Number(entity.position.x) - Number(self.x), Number(entity.position.z) - Number(self.z)) <= 8)
  if (threats.length < 2) return null

  const targetRange = Number.isFinite(Number(preferredRange))
    ? clamp(Number(preferredRange), 2.2, 4.2)
    : 2.8
  const amount = clamp(Number(stepDistance) || 0.85, 0.5, 1.2)
  const radialX = Number(self.x) - Number(target.x)
  const radialZ = Number(self.z) - Number(target.z)
  const radialLength = Math.hypot(radialX, radialZ) || 1
  const tangent = { x: -radialZ / radialLength, z: radialX / radialLength }
  const candidates = []
  for (let sector = 0; sector < 24; sector++) {
    const angle = sector * Math.PI * 2 / 24
    const direction = { x: Math.cos(angle), z: Math.sin(angle) }
    if (!safeStep(direction, amount)) continue
    const next = { x: Number(self.x) + direction.x * amount, z: Number(self.z) + direction.z * amount }
    const clearances = threats.map(entity =>
      Math.hypot(next.x - Number(entity.position.x), next.z - Number(entity.position.z)))
    const nearestClearance = Math.min(...clearances)
    const meanClearance = clearances.reduce((sum, value) => sum + value, 0) / clearances.length
    const nextTargetRange = Math.hypot(next.x - Number(target.x), next.z - Number(target.z))
    // Do not turn this into a full retreat: keep the current target within
    // close melee distance while maximizing the clearance from the whole pack.
    if (nextTargetRange > 4.2) continue
    const rangePenalty = Math.abs(nextTargetRange - targetRange)
    const lateralCommitment = Math.abs(direction.x * tangent.x + direction.z * tangent.z)
    // Prefer a genuine orbit/tangent step over another straight backstep.
    // This is the behavior missing from the previous multi-zombie trial.
    const score = nearestClearance * 10 + meanClearance * 1.5 -
      rangePenalty * 4 + lateralCommitment * 18
    candidates.push({ direction, angle, score, nearestClearance, meanClearance, nextTargetRange, lateralCommitment })
  }
  candidates.sort((a, b) => b.score - a.score)
  return candidates.length ? { ...candidates[0], threatCount: threats.length } : null
}

function orbitControls ({ direction, yaw = 0, threshold = 0.34 } = {}) {
  if (!direction || ![direction.x, direction.z].every(Number.isFinite)) {
    return { forward: false, back: false, left: false, right: false }
  }

  const safeYaw = Number.isFinite(Number(yaw)) ? Number(yaw) : 0
  const ahead = { x: -Math.sin(safeYaw), z: -Math.cos(safeYaw) }
  const right = { x: -ahead.z, z: ahead.x }
  const forwardAmount = direction.x * ahead.x + direction.z * ahead.z
  const rightAmount = direction.x * right.x + direction.z * right.z
  const gate = clamp(Number(threshold) || 0.34, 0.15, 0.8)

  return {
    forward: forwardAmount > gate,
    back: forwardAmount < -gate,
    left: rightAmount < -gate,
    right: rightAmount > gate
  }
}

function stateItemNames (state = {}) {
  const names = new Set()
  const addName = value => {
    const name = String(value || '').toLowerCase().replace(/^minecraft:/, '')
    if (name) names.add(name)
  }
  addName(state.heldItem)
  for (const item of Array.isArray(state.equipment) ? state.equipment : []) {
    addName(typeof item === 'string' ? item : item && item.name)
  }
  const items = state.inventory && Array.isArray(state.inventory.items) ? state.inventory.items : []
  for (const item of items) if (item && item.name) addName(item.name)
  return names
}

const FIGHT_STYLE_GUIDANCE = Object.freeze({
  ANSTURM: '近战压迫：利用安全接近、服务器确认命中后的 W-Tap 和目标相对绕侧；不要直线追入熔岩、悬崖或多人包围。',
  SCHUETZE: '远程压制：只有背包真实拥有弓、弩、三叉戟或长矛时才保持射程并使用对应武器；侧移躲避弹道，利用掩体，不要假装拥有弹药。',
  KONTER: '稳健反击：优先保持盾牌可用、处理食物与生命值，以安全站位和反击为主；低于 6 HP 时交由本地紧急撤退控制器接管。',
  TUEFTLER: '地形战术：只有确实携带蜘蛛网、水桶或熔岩桶且场地安全时才做区域控制；末地水晶、重生锚和 TNT 矿车只允许在明确授权的决斗/测试场景使用。',
  AKROBAT: '机动高低差：只有实际携带锤、风弹或鞘翅等装备，并确认头顶空间与落点安全时，才使用腾空下落攻击；不要为了空中招式跳入危险地形。'
})

function selectFightStyle (state = {}) {
  const inventory = stateItemNames(state)

  const players = Array.isArray(state.nearbyEntities)
    ? state.nearbyEntities.filter(entity => entity && String(entity.type || '').toLowerCase() === 'player')
    : []
  const allowed = new Set((state.pvp && Array.isArray(state.pvp.allowedTargets) ? state.pvp.allowedTargets : [])
    .map(name => String(name).toLowerCase()))
  const authorized = Boolean(state.pvp && state.pvp.enabled === true &&
    players.some(player => allowed.has(String(player.name || '').toLowerCase())))
  const health = Number(state.health)
  const food = Number(state.food)
  const nearbyThreats = (Array.isArray(state.nearbyEntities) ? state.nearbyEntities : [])
    .filter(entity => entity && Number.isFinite(Number(entity.distance)) && Number(entity.distance) <= 10).length
  const hasShield = [...inventory].some(name => name.includes('shield'))
  const hasRanged = [...inventory].some(name => /(?:bow|crossbow|trident|spear)$/.test(name))
  const hasCombatWeapon = [...inventory].some(name => /(?:sword|axe|bow|crossbow|trident|spear|mace)$/.test(name))
  const hasMobility = inventory.has('mace') && inventory.has('wind_charge')
  const hasTrap = ['cobweb', 'water_bucket'].some(name => inventory.has(name))
  const hasCombatKit = hasCombatWeapon || hasMobility || hasTrap

  if (authorized && (Number.isFinite(health) && health < 6 || Number.isFinite(food) && food < 8 || nearbyThreats >= 3 || !hasCombatKit)) {
    return { style: 'KONTER', reason: '低资源或多威胁下优先盾牌与低风险反击', guidance: FIGHT_STYLE_GUIDANCE.KONTER }
  }
  if (authorized && hasMobility) {
    return { style: 'AKROBAT', reason: '库存包含机动攻击装备', guidance: FIGHT_STYLE_GUIDANCE.AKROBAT }
  }
  if (authorized && hasTrap) {
    return { style: 'TUEFTLER', reason: '库存包含可用于控制地形的物品', guidance: FIGHT_STYLE_GUIDANCE.TUEFTLER }
  }
  if (authorized && hasRanged) {
    return { style: 'SCHUETZE', reason: '库存存在远程武器', guidance: FIGHT_STYLE_GUIDANCE.SCHUETZE }
  }
  return {
    style: 'ANSTURM',
    reason: authorized ? '没有检测到可用的专用远程/地形/机动套装' : '普通怪物近战或尚未授权玩家 PvP',
    guidance: FIGHT_STYLE_GUIDANCE.ANSTURM
  }
}


const FIGHT_STYLE_MODE = Object.freeze({
  ANSTURM: 'aggressive',
  SCHUETZE: 'kite',
  KONTER: 'defensive',
  TUEFTLER: 'circle',
  AKROBAT: 'aggressive'
})

function entityItemNames (entity) {
  const names = new Set()
  if (!entity) return names
  if (entity.heldItem && entity.heldItem.name) names.add(String(entity.heldItem.name).toLowerCase().replace(/^minecraft:/, ''))
  for (const item of Array.isArray(entity.equipment) ? entity.equipment : []) {
    if (item && item.name) names.add(String(item.name).toLowerCase().replace(/^minecraft:/, ''))
  }
  return names
}

function inferOpponentCounter (state = {}, baselineStyle = 'ANSTURM') {
  const target = state.targetEntity || null
  if (!target) return { style: baselineStyle, signals: [] }

  const ownItems = stateItemNames(state)
  const enemyItems = entityItemNames(target)
  const self = state.selfPosition || null
  const enemyPosition = target.position || null
  const signals = []
  const ownHasShield = [...ownItems].some(name => name.includes('shield'))
  const ownHasAxe = [...ownItems].some(name => /_axe$/.test(name))
  const ownHasRanged = [...ownItems].some(name => /(?:bow|crossbow|trident|spear)$/.test(name))
  const ownHasMaceWind = ownItems.has('mace') && ownItems.has('wind_charge')
  const enemyShield = [...enemyItems].some(name => name.includes('shield'))
  const enemyRanged = [...enemyItems].some(name => /(?:bow|crossbow|trident|spear)$/.test(name))
  if (enemyShield) signals.push('opponent_shield')
  if (enemyRanged) signals.push('opponent_ranged_weapon')

  let highGround = false
  if (self && enemyPosition && Number.isFinite(Number(self.y)) && Number.isFinite(Number(enemyPosition.y))) {
    highGround = Number(enemyPosition.y) - Number(self.y) >= 2
  }
  if (highGround) signals.push('opponent_high_ground')

  let retreating = false
  if (self && enemyPosition && target.velocity &&
      [target.velocity.x, target.velocity.z].every(value => Number.isFinite(Number(value)))) {
    const dx = Number(enemyPosition.x) - Number(self.x)
    const dz = Number(enemyPosition.z) - Number(self.z)
    const distance = Math.hypot(dx, dz)
    if (distance > 0.01) {
      retreating = (Number(target.velocity.x) * dx + Number(target.velocity.z) * dz) / distance > 0.035
    }
  }
  if (retreating) signals.push('opponent_retreating')
  const airborne = target.onGround === false ||
    (target.velocity && Number(target.velocity.y) > 0.12)
  if (airborne) signals.push('opponent_airborne')

  if (highGround && ownHasMaceWind) return { style: 'AKROBAT', signals }
  if (highGround && ownHasRanged) return { style: 'SCHUETZE', signals }
  if (enemyRanged && ownHasShield) return { style: 'KONTER', signals }
  if (enemyShield && ownHasAxe) return { style: 'ANSTURM', signals }
  if (retreating && ownHasRanged) return { style: 'SCHUETZE', signals }
  return { style: baselineStyle, signals }
}

/**
 * Per-opponent, bounded style adaptation. It observes public equipment,
 * relative elevation and movement vectors. It never decides to attack or
 * performs controls itself; the CombatController applies the selected mode.
 */
function createFightStyleDirector ({
  sampleIntervalMs = 250,
  observationWindowMs = 10000,
  minimumStyleHoldMs = 8000,
  minimumEvidence = 3,
  maximumSwitches = 2,
  maximumProfiles = 64
} = {}) {
  const profiles = new Map()
  const rememberedMemory = new Map()
  let active = null

  function targetKey (state) {
    const target = state && state.targetEntity
    if (!target) return ''
    const name = String(target.username || target.name || '').toLowerCase()
    return name || (target.id == null ? '' : 'entity:' + String(target.id))
  }

  function snapshot (profile, candidateStyle = null, candidateCount = 0, signals = []) {
    if (!profile) return null
    const rememberedPatterns = Object.entries(profile.memory)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([name, count]) => ({ name, count }))
    return {
      opponent: profile.key,
      style: profile.style,
      baselineStyle: profile.baselineStyle,
      candidateStyle,
      candidateEvidence: candidateCount,
      switches: profile.switches,
      switchLimit: maximumSwitches,
      observations: profile.samples.length,
      signals,
      rememberedPatterns
    }
  }

  function begin (state = {}, now = Date.now()) {
    const key = targetKey(state)
    if (!key) {
      active = null
      return null
    }
    const baseline = selectFightStyle(state).style
    const previous = profiles.get(key)
    const memory = previous ? previous.memory : (rememberedMemory.get(key) || Object.create(null))
    const learnedCounter = inferOpponentCounter(state, baseline)
    const hasRepeatedKnownPattern = learnedCounter.signals.some(signal => Number(memory[signal]) >= minimumEvidence)
    const openingStyle = hasRepeatedKnownPattern ? learnedCounter.style : baseline
    active = {
      key,
      style: openingStyle,
      baselineStyle: baseline,
      styleSince: now,
      lastObservedAt: -Infinity,
      switches: 0,
      samples: [],
      memory
    }
    profiles.set(key, active)
    while (profiles.size > maximumProfiles) profiles.delete(profiles.keys().next().value)
    return snapshot(active)
  }

  function observe (state = {}, now = Date.now()) {
    const key = targetKey(state)
    if (!key) return null
    if (!active || active.key !== key) begin(state, now)
    const profile = active
    const inferred = inferOpponentCounter(state, profile.baselineStyle)
    if (now - profile.lastObservedAt < sampleIntervalMs) return snapshot(profile, inferred.style, 0, inferred.signals)
    profile.lastObservedAt = now

    for (const signal of inferred.signals) {
      profile.memory[signal] = Math.min(1000, (profile.memory[signal] || 0) + 1)
    }
    profile.samples.push({ at: now, style: inferred.style, signals: inferred.signals })
    profile.samples = profile.samples.filter(sample => now - sample.at <= observationWindowMs)

    const candidateCount = profile.samples.filter(sample => sample.style === inferred.style).length
    let changed = false
    let previousStyle = profile.style
    if (inferred.style !== profile.style &&
        candidateCount >= minimumEvidence &&
        now - profile.styleSince >= minimumStyleHoldMs &&
        profile.switches < maximumSwitches) {
      profile.style = inferred.style
      profile.styleSince = now
      profile.switches++
      changed = true
    }
    const result = snapshot(profile, inferred.style, candidateCount, inferred.signals)
    return { ...result, changed, previousStyle: changed ? previousStyle : null, reason: changed ? 'repeated_opponent_pattern' : null }
  }

  function restore (records = []) {
    let restored = 0
    for (const record of Array.isArray(records) ? records : []) {
      const result = record && record.result
      const opponent = String(result && result.opponent || '').trim().toLowerCase()
      if (!opponent) continue
      const memory = Object.create(null)
      for (const entry of Array.isArray(result.rememberedPatterns) ? result.rememberedPatterns : []) {
        const name = String(entry && entry.name || '')
        const count = Number(entry && entry.count)
        if (name && Number.isFinite(count) && count > 0) memory[name] = Math.min(1000, count)
      }
      if (Object.keys(memory).length) {
        rememberedMemory.set(opponent, memory)
        restored++
      }
    }
    while (rememberedMemory.size > maximumProfiles) rememberedMemory.delete(rememberedMemory.keys().next().value)
    return restored
  }

  function exportMemory () {
    const output = []
    for (const [opponent, memory] of rememberedMemory) {
      output.push({
        opponent,
        rememberedPatterns: Object.entries(memory)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 6)
          .map(([name, count]) => ({ name, count }))
      })
    }
    if (active && !rememberedMemory.has(active.key)) {
      output.push({
        opponent: active.key,
        rememberedPatterns: Object.entries(active.memory)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 6)
          .map(([name, count]) => ({ name, count }))
      })
    } else if (active) {
      rememberedMemory.set(active.key, active.memory)
    }
    return output
  }

  return {
    begin,
    observe,
    restore,
    exportMemory,
    get active () { return active ? snapshot(active) : null },
    get profileCount () { return profiles.size }
  }
}

module.exports = { selectMultiThreatStep, FIGHT_STYLE_GUIDANCE, FIGHT_STYLE_MODE, createFightStyleDirector, inferOpponentCounter, stateItemNames, orbitControls, predictProjectileDodge, relativeOrbitStep, selectFightStyle, wrapAngle }
