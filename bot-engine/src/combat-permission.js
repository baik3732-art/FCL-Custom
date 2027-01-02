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
  'attack_mob',
  'set_combat_mode',
  'reposition',
  'retreat',
  'consume_item',
  'switch_weapon',
  'goto'
])

const LOW_HP_SCRIPTS = new Set([
  'retreat',
  'reposition',
  'consume_item',
  'switch_weapon',
  'goto'
])

class PermissionGate {
  check (toolName, state = STATE.IDLE) {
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
          message: '机器人处于低血量撤退状态，只允许 retreat、reposition、consume_item、switch_weapon 和 goto；攻击请求已拒绝。'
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
          message: '战斗期间移动和攻击由 CombatController 管理。模型仍可调用战斗策略脚本，但不能启动冲突的普通任务。'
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

module.exports = { COMBAT_SCRIPTS, EXECUTOR_OWNED, LOW_HP_SCRIPTS, PermissionGate, STATE }
