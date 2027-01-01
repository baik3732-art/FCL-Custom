'use strict'

function canonical (value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
  }
  const result = JSON.stringify(value)
  return result === undefined ? 'undefined' : result
}

function fingerprint (snapshot) {
  if (!snapshot) return ''
  const totals = new Map()
  for (const item of Array.isArray(snapshot.inventory) ? snapshot.inventory : []) {
    if (!item || !item.name) continue
    totals.set(item.name, (totals.get(item.name) || 0) + (Number(item.count) || 0))
  }
  const position = snapshot.position
  return canonical({
    position: position && [Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)],
    inventory: [...totals].sort(([a], [b]) => a.localeCompare(b)),
    health: snapshot.health,
    food: snapshot.food,
    dimension: snapshot.dimension
  })
}

class NativeToolStallGuard {
  constructor () {
    this.reset()
  }

  reset () {
    this.failures = new Map()
  }

  signature (name, args) {
    return canonical({ name: String(name || ''), args: args || {} })
  }

  check (name, args, snapshot) {
    const prefix = this.signature(name, args) + '\n' + fingerprint(snapshot) + '\n'
    for (const [key, value] of this.failures) {
      if (key.startsWith(prefix) && value.count >= 2) {
        return {
          blocked: true,
          error: '同一工具调用在相同位置、背包和生存状态下已经连续失败两次。不要原样重试；请改变目标、移动位置、选择其他工具，或向玩家说明阻碍。',
          previousError: value.error,
          count: value.count
        }
      }
    }
    return { blocked: false }
  }

  record (name, args, status, error, before, after) {
    if (status === 'cancelled') return { warning: null, progressed: false, count: 0 }
    const beforeState = fingerprint(before)
    const afterState = fingerprint(after)
    if (beforeState !== afterState) {
      this.reset()
      return { warning: null, progressed: true, count: 0 }
    }
    if (status !== 'failed') return { warning: null, progressed: false, count: 0 }

    const key = this.signature(name, args) + '\n' + beforeState + '\n' + String(error || 'unknown failure')
    const entry = this.failures.get(key) || { count: 0, error: String(error || 'unknown failure') }
    entry.count++
    this.failures.set(key, entry)
    const warning = entry.count === 2
      ? '同一工具调用已在相同世界状态下失败两次。不要原样重复；请改变目标、路径、参数或工具，或者告知玩家当前阻碍。'
      : null
    return { warning, progressed: false, count: entry.count }
  }
}

module.exports = { NativeToolStallGuard }
