'use strict'

const EPSILON = 1e-6

function clamp (value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value))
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

const FIGHT_STYLE_GUIDANCE = Object.freeze({
  ANSTURM: '近战压迫：利用安全接近、服务器确认命中后的 W-Tap 和目标相对绕侧；不要直线追入熔岩、悬崖或多人包围。',
  SCHUETZE: '远程压制：只有背包真实拥有弓、弩、三叉戟或长矛时才保持射程并使用对应武器；侧移躲避弹道，利用掩体，不要假装拥有弹药。',
  KONTER: '稳健反击：优先保持盾牌可用、处理食物与生命值，以安全站位和反击为主；低于 6 HP 时交由本地紧急撤退控制器接管。',
  TUEFTLER: '地形战术：只有确实携带蜘蛛网、水桶或熔岩桶且场地安全时才做区域控制；末地水晶、重生锚和 TNT 矿车只允许在明确授权的决斗/测试场景使用。',
  AKROBAT: '机动高低差：只有实际携带锤、风弹或鞘翅等装备，并确认头顶空间与落点安全时，才使用腾空下落攻击；不要为了空中招式跳入危险地形。'
})

function selectFightStyle (state = {}) {
  const inventory = new Set()
  const addName = value => {
    const name = String(value || '').toLowerCase().replace(/^minecraft:/, '')
    if (name) inventory.add(name)
  }
  addName(state.heldItem)
  for (const item of Array.isArray(state.equipment) ? state.equipment : []) {
    addName(typeof item === 'string' ? item : item && item.name)
  }
  const items = state.inventory && Array.isArray(state.inventory.items) ? state.inventory.items : []
  for (const item of items) if (item && item.name) addName(item.name)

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
  const hasCombatKit = hasCombatWeapon || hasMobility || hasTrap
  const hasMobility = inventory.has('mace') && inventory.has('wind_charge')
  const hasTrap = ['cobweb', 'water_bucket'].some(name => inventory.has(name))

  if (authorized && (Number.isFinite(health) && health < 10 || Number.isFinite(food) && food < 8 || nearbyThreats >= 3 || !hasCombatKit)) {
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

module.exports = { FIGHT_STYLE_GUIDANCE, orbitControls, relativeOrbitStep, selectFightStyle, wrapAngle }
