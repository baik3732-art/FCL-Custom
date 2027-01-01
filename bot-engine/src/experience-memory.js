'use strict'

const fs = require('node:fs')
const path = require('node:path')

const MAX_RECORDS = 120
const MAX_FILE_BYTES = 256 * 1024
const MAX_TEXT = 240
const VOYAGER_LIBRARY_PATH = path.join(__dirname, 'voyager-skill-library.json')
let sequence = 0

function loadVoyagerSkillLibrary () {
  try {
    const parsed = JSON.parse(fs.readFileSync(VOYAGER_LIBRARY_PATH, 'utf8'))
    if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.skills)) {
      return parsed.skills.filter(skill => skill && typeof skill.name === 'string' && typeof skill.description === 'string')
    }
  } catch (_) {}
  return []
}

const voyagerSkillLibrary = loadVoyagerSkillLibrary()

function cleanText (value, max = MAX_TEXT) {
  return String(value == null ? '' : value).replace(/[\r\n\t\u0000-\u001f]+/g, ' ').trim().slice(0, max)
}

function compactValue (value, max = 1600) {
  try {
    const json = JSON.stringify(value == null ? null : value)
    if (json.length <= max) return JSON.parse(json)
    if (value && typeof value === 'object' && Array.isArray(value.cells)) {
      // Spatial scans can contain hundreds of cells. Preserve bounds and state
      // counts plus a small non-air sample instead of losing the result entirely
      // when it exceeds the journal's per-field budget.
      return {
        tool: value.tool || 'inspect_area',
        center: value.center || null,
        bounds: value.bounds || null,
        cellCount: Number(value.cellCount) || value.cells.length,
        counts: value.counts || null,
        sampledCells: value.cells.filter(cell => cell && cell.state !== 'air').slice(0, 8),
        truncated: true
      }
    }
    if (Array.isArray(value)) return value.slice(0, 8).map(item => compactValue(item, 180))
    if (value && typeof value === 'object') {
      const compact = {}
      for (const [key, item] of Object.entries(value).slice(0, 16)) {
        if (Array.isArray(item)) compact[key] = item.slice(0, 8).map(entry => compactValue(entry, 120))
        else if (typeof item === 'string') compact[key] = item.slice(0, 180)
        else if (item && typeof item === 'object') compact[key] = compactValue(item, 240)
        else compact[key] = item
      }
      return compact
    }
    return null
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

  function searchTerms (value) {
    const normalized = cleanText(value, 180).toLowerCase()
    const terms = new Set(normalized.split(/[^a-z0-9_]+/).filter(term => term.length >= 2))
    // Chinese prompts commonly paraphrase a goal. Add overlapping bigrams and
    // trigrams so "帮我建一个下界的传送门" can retrieve "搭建下界传送门".
    const phrases = normalized.match(/[\\u4e00-\\u9fff]{2,}/g) || []
    const aliases = [
      [/砍树|木头|原木|树木/, ['wood', 'log', 'tree', 'collect']],
      [/挖矿|矿石|铁矿|煤矿|钻石/, ['mine', 'ore', 'iron', 'coal', 'diamond']],
      [/僵尸/, ['zombie', 'combat', 'fight']],
      [/蜘蛛/, ['spider', 'combat', 'fight']],
      [/末影人|小黑/, ['enderman', 'combat', 'fight']],
      [/战斗|打怪|攻击|怪物/, ['combat', 'fight', 'kill', 'mob']],
      [/制作|合成|工具|镐子|剑|盾牌/, ['craft', 'pickaxe', 'sword', 'shield']],
      [/食物|吃饭|饥饿|羊肉/, ['food', 'eat', 'mutton']],
      [/洞穴|矿洞|探索/, ['cave', 'explore', 'gather']]
    ]
    for (const [pattern, values] of aliases) {
      if (pattern.test(normalized)) for (const value of values) terms.add(value)
    }
    for (const phrase of phrases) {
      if (phrase.length <= 4) terms.add(phrase)
      for (let size = 2; size <= 3; size++) {
        for (let index = 0; index + size <= phrase.length; index++) {
          terms.add(phrase.slice(index, index + size))
        }
      }
    }
    return [...terms]
  }

  function context (query = '', limit = 6) {
    const terms = searchTerms(query)
    const ranked = records.map((entry, index) => {
      const haystack = [
        entry.goal,
        entry.step && entry.step.tool,
        entry.step && entry.step.item,
        ...(entry.step && Array.isArray(entry.step.blocks) ? entry.step.blocks : []),
        entry.error
      ].join(' ').toLowerCase()
      const haystackTerms = new Set(searchTerms(haystack))
      const score = terms.reduce((sum, term) => sum + (haystackTerms.has(term) ? 1 : 0), 0)
      return { entry, score, index }
    }).sort((a, b) => b.score - a.score || b.index - a.index)
    const selected = ranked.slice(0, Math.max(1, Math.min(10, Number(limit) || 6))).map(value => value.entry)
    const voyagerRanked = voyagerSkillLibrary.map(skill => {
      const haystack = [skill.name, skill.description, skill.source].join(' ').toLowerCase()
      const skillTerms = new Set(searchTerms(haystack))
      const score = terms.reduce((sum, term) => sum + (skillTerms.has(term) ? 1 : 0), 0)
      return { skill, score }
    }).filter(value => value.score > 0)
      .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))
      .slice(0, 3)
      .map(value => ({
        source: 'MineDojo/Voyager',
        trial: value.skill.trial,
        name: value.skill.name,
        description: value.skill.description,
        sourceCode: value.skill.source
      }))
    const successfulActions = records.filter(entry => entry.outcome === 'action_succeeded').length
    const failedActions = records.filter(entry => entry.outcome === 'action_failed').length
    return {
      persistent: Boolean(target),
      totalAttempts: records.length,
      successfulActions,
      failedActions,
      recent: selected,
      voyagerSkillLibrary: { available: voyagerSkillLibrary.length > 0, totalSkills: voyagerSkillLibrary.length, matches: voyagerRanked }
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
