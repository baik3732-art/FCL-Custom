'use strict'

const STATE = Object.freeze({
  IDLE: 'idle',
  FIGHT: 'fight',
  LOW_HP_ESCAPE: 'low_hp_escape'
})

// These are deliberately not exposed as model tools. Only the local executor
// may turn a high-level attack request into per-tick game actions.
const EXECUTOR_OWNED = new Set([
  'attack', 'aim', 'shoot', 'sprintHit', 'crit',
  'attack_primitive', 'sprint_hit', 'critical_hit'
])

const COMBAT_SCRIPTS = new Set([
  'equip_item', 'use_item', 'use_item_on_block', 'place_block', 'move_to',
  'attack_mob',
  'set_combat_mode',
  'reposition',
  'retreat',
  'consume_item',
  'switch_weapon',
  'goto'
])

const LOW_HP_SCRIPTS = new Set([
  'equip_item', 'use_item',
  'retreat',
  'reposition',
  'consume_item',
  'switch_weapon',
  'goto'
])

const SAFE_COMBAT_EQUIPMENT = /^(?:wooden|stone|iron|golden|diamond|netherite)_(?:sword|axe|helmet|chestplate|leggings|boots)$|^(?:bow|crossbow|shield|trident|spear|mace|elytra|totem_of_undying)$/
const SAFE_COMBAT_USE_ITEMS = new Set([
  'bow', 'crossbow', 'shield', 'trident', 'spear',
  'ender_pearl', 'chorus_fruit', 'wind_charge',
  'golden_apple', 'enchanted_golden_apple'
])
const SAFE_ESCAPE_USE_ITEMS = new Set([
  'ender_pearl', 'chorus_fruit', 'golden_apple',
  'enchanted_golden_apple'
])
const SAFE_TACTICAL_BLOCKS = new Set([
  'cobweb', 'cobblestone', 'stone', 'deepslate', 'cobbled_deepslate',
  'dirt', 'coarse_dirt', 'rooted_dirt', 'oak_planks', 'spruce_planks',
  'birch_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks',
  'mangrove_planks', 'cherry_planks', 'bamboo_planks', 'pale_oak_planks',
  'andesite', 'diorite', 'granite', 'tuff', 'bricks'
])

function itemName (step) {
  return String(step && step.item || '').trim().toLowerCase().replace(/^minecraft:/, '')
}

function safeItemAction (name, step, current) {
  const item = itemName(step)
  if (name === 'equip_item') {
    if (current === STATE.LOW_HP_ESCAPE) {
      return item === 'totem_of_undying' && String(step && step.slot || '').toLowerCase() === 'off-hand' ||
        item === 'shield' && String(step && step.slot || '').toLowerCase() === 'off-hand'
    }
    return SAFE_COMBAT_EQUIPMENT.test(item)
  }
  if (name === 'use_item') {
    return (current === STATE.LOW_HP_ESCAPE ? SAFE_ESCAPE_USE_ITEMS : SAFE_COMBAT_USE_ITEMS).has(item)
  }
  if (name === 'use_item_on_block') return item === 'water_bucket'
  if (name === 'place_block') return SAFE_TACTICAL_BLOCKS.has(item)
  return true
}

class PermissionGate {
  check (toolName, state = STATE.IDLE, step = null, context = {}) {
    const name = String(toolName || '').trim()
    const current = Object.values(STATE).includes(state) ? state : STATE.IDLE

    if (EXECUTOR_OWNED.has(name)) {
      return {
        ok: false,
        mode: 'denied',
        reason: 'executor_owned',
        message: '该动作属于本地战斗执行器，模型不能直接逐帧控制。请改用高层战斗脚本。'
      }
    }

    if (current === STATE.LOW_HP_ESCAPE) {
      if (!LOW_HP_SCRIPTS.has(name)) {
        return {
          ok: false,
          mode: 'denied',
          reason: 'low_hp_restriction',
          message: '机器人处于低血量紧急撤退状态，只允许撤退、食物恢复或已批准的逃生物品；攻击和普通工作已拒绝。'
        }
      }
      if (!safeItemAction(name, step, current)) {
        return {
          ok: false,
          mode: 'denied',
          reason: 'unsafe_escape_item',
          message: '该物品不在低血量逃生白名单中；危险道具不会在紧急撤退时自动使用。'
        }
      }
      return { ok: true, mode: 'script', state: current }
    }

    if (current === STATE.FIGHT) {
      if (!COMBAT_SCRIPTS.has(name)) {
        return {
          ok: false,
          mode: 'denied',
          reason: 'combat_ownership',
          message: '战斗期间普通采集、制作和独立寻路会与战斗控制冲突；只能调用已批准的战斗动作。'
        }
      }
      if (!safeItemAction(name, step, current)) {
        return {
          ok: false,
          mode: 'denied',
          reason: 'unsafe_combat_item',
          message: '该装备或道具不在安全战术白名单中；爆炸物、熔岩桶和未验证物品默认禁止。'
        }
      }
      if (name === 'move_to' || name === 'goto') {
        const position = context && context.position
        const coordinates = step && [step.x, step.y, step.z].map(Number)
        if (!position || !coordinates || !coordinates.every(Number.isFinite)) {
          return {
            ok: false,
            mode: 'denied',
            reason: 'combat_move_requires_position',
            message: '战斗中的移动必须提供当前坐标并限制在近距离安全站位范围内。'
          }
        }
        const distance = Math.hypot(
          coordinates[0] - Number(position.x),
          coordinates[1] - Number(position.y),
          coordinates[2] - Number(position.z)
        )
        if (!Number.isFinite(distance) || distance > 8) {
          return {
            ok: false,
            mode: 'denied',
            reason: 'combat_move_out_of_range',
            message: '战斗中的独立移动仅允许在当前位置 8 格内重新站位；远距离移动必须先结束战斗。'
          }
        }
      }
      return {
        ok: true,
        mode: name === 'attack_mob' ? 'request_only' : 'script',
        state: current
      }
    }

    return {
      ok: true,
      mode: name === 'attack_mob' ? 'request_only' : 'normal',
      state: current
    }
  }
}

module.exports = { COMBAT_SCRIPTS, EXECUTOR_OWNED, LOW_HP_SCRIPTS, PermissionGate, SAFE_COMBAT_EQUIPMENT, SAFE_COMBAT_USE_ITEMS, SAFE_ESCAPE_USE_ITEMS, SAFE_TACTICAL_BLOCKS, STATE }
