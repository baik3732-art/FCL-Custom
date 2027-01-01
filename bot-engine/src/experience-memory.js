'use strict'

const fs = require('node:fs')
const path = require('node:path')

const MAX_RECORDS = 120
const MAX_FILE_BYTES = 256 * 1024
const MAX_TEXT = 240
let sequence = 0

function cleanText (value, max = MAX_TEXT) {
  return String(value == null ? '' : value).replace(/[\r\n\t\u0000-\u001f]+/g, ' ').trim().slice(0, max)
}

function compactValue (value, max = 1600) {
  try {
    const json = JSON.stringify(value == null ? null : value)
    return JSON.parse(json.length > max ? json.slice(0, max) : json)
  } catch (_) {
    return null
  }
}

function createExperienceMemory (filePath) {
  const target = typeof filePath === 'string' && path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : ''
  let records = []

  if (target) {
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'))
      if (parsed && parsed.version === 1 && Array.isArray(parsed.records)) {
        records = parsed.records.filter(entry => entry && typeof entry === 'object').slice(-MAX_RECORDS)
      }
    } catch (_) {}
  }

  function persist () {
    if (!target) return false
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      let payload = JSON.stringify({ version: 1, records: records.slice(-MAX_RECORDS) })
      while (Buffer.byteLength(payload, 'utf8') > MAX_FILE_BYTES && records.length > 1) {
        records.shift()
        payload = JSON.stringify({ version: 1, records })
      }
      const temporary = target + '.tmp'
      fs.writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(temporary, target)
      return true
    } catch (_) {
      return false
    }
  }

  function record (entry = {}) {
    const outcome = ['action_succeeded', 'action_failed', 'interrupted'].includes(entry.outcome)
      ? entry.outcome
      : 'interrupted'
    const saved = {
      id: String(Date.now()) + '-' + (++sequence),
      at: Date.now(),
      goal: cleanText(entry.goal, 180),
      mode: entry.mode === 'batch' ? 'batch' : 'experiment',
      step: compactValue(entry.step, 900),
      outcome,
      result: compactValue(entry.result, 1200),
      error: cleanText(entry.error, 220),
      before: compactValue(entry.before, 1200),
      after: compactValue(entry.after, 1200),
      note: 'This is an observed action outcome, not proof that the overall goal or a reusable skill succeeded.'
    }
    records.push(saved)
    while (records.length > MAX_RECORDS) records.shift()
    persist()
    return saved
  }

  function context (query = '', limit = 6) {
    const terms = cleanText(query, 180).toLowerCase().split(/[^a-z0-9_:\u4e00-\u9fff]+/).filter(term => term.length >= 2)
    const ranked = records.map((entry, index) => {
      const haystack = [
        entry.goal,
        entry.step && entry.step.tool,
        entry.step && entry.step.item,
        ...(entry.step && Array.isArray(entry.step.blocks) ? entry.step.blocks : []),
        entry.error
      ].join(' ').toLowerCase()
      const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0)
      return { entry, score, index }
    }).sort((a, b) => b.score - a.score || b.index - a.index)
    const selected = ranked.slice(0, Math.max(1, Math.min(10, Number(limit) || 6))).map(value => value.entry)
    const successfulActions = records.filter(entry => entry.outcome === 'action_succeeded').length
    const failedActions = records.filter(entry => entry.outcome === 'action_failed').length
    return {
      persistent: Boolean(target),
      totalAttempts: records.length,
      successfulActions,
      failedActions,
      recent: selected
    }
  }

  return {
    record,
    context,
    get size () { return records.length },
    get persistent () { return Boolean(target) }
  }
}

module.exports = { createExperienceMemory, MAX_RECORDS, MAX_FILE_BYTES }
