'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createExperienceMemory, MAX_RECORDS } = require('../src/experience-memory')

test('experience memory persists observed successes and failures between sessions', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-experience-'))
  const file = path.join(directory, 'experiences.json')
  try {
    const first = createExperienceMemory(file)
    first.record({
      goal: '搭建下界传送门',
      mode: 'experiment',
      step: { tool: 'place', item: 'obsidian', x: 4, y: 64, z: 4 },
      outcome: 'action_succeeded',
      result: { placed: true },
      before: { obsidian: 10 },
      after: { obsidian: 9 }
    })
    first.record({
      goal: '搭建下界传送门',
      mode: 'experiment',
      step: { tool: 'use_on_block', item: 'flint_and_steel', x: 4, y: 64, z: 4 },
      outcome: 'action_failed',
      error: 'Target block was not interactable.'
    })

    const resumed = createExperienceMemory(file)
    const context = resumed.context('下界传送门')
    assert.equal(resumed.persistent, true)
    assert.equal(context.totalAttempts, 2)
    assert.equal(context.successfulActions, 1)
    assert.equal(context.failedActions, 1)
    assert.equal(context.recent[0].goal, '搭建下界传送门')
    assert.equal(context.recent.some(entry => entry.error.includes('not interactable')), true)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('experience memory retrieves Chinese goals when the next prompt paraphrases them', () => {
  const memory = createExperienceMemory('')
  memory.record({
    goal: '搭建下界传送门',
    step: { tool: 'place', item: 'obsidian' },
    outcome: 'action_failed',
    error: 'No solid adjacent block can support placement.'
  })
  const context = memory.context('帮我去建一个下界的传送门')
  assert.equal(context.recent[0].goal, '搭建下界传送门')
})

test('experience memory keeps a bounded sample of large spatial scans', () => {
  const memory = createExperienceMemory('')
  const cells = Array.from({ length: 245 }, (_, index) => ({
    x: index % 7,
    y: 64 + Math.floor(index / 49),
    z: Math.floor(index / 7) % 7,
    name: index % 5 === 0 ? 'obsidian' : 'air',
    state: index % 5 === 0 ? 'solid' : 'air'
  }))
  memory.record({
    goal: '检查建造空间',
    step: { tool: 'inspect_area', x: 0, y: 64, z: 0 },
    outcome: 'action_succeeded',
    result: {
      tool: 'inspect_area',
      center: { x: 0, y: 64, z: 0 },
      bounds: { min: { x: -3, y: 62, z: -3 }, max: { x: 3, y: 66, z: 3 } },
      cellCount: cells.length,
      counts: { air: 196, solid: 49 },
      cells
    }
  })
  const record = memory.context('检查建造空间').recent[0]
  assert.equal(record.result.tool, 'inspect_area')
  assert.equal(record.result.cellCount, 245)
  assert.equal(record.result.truncated, true)
  assert.ok(record.result.sampledCells.length <= 8)
})

test('experience memory stays bounded and does not claim a completed goal', () => {
  const memory = createExperienceMemory('')
  for (let index = 0; index < MAX_RECORDS + 8; index++) {
    memory.record({ goal: 'test', step: { tool: 'wait', seconds: 1 }, outcome: 'action_succeeded' })
  }
  const context = memory.context('test')
  assert.equal(context.totalAttempts, MAX_RECORDS)
  assert.match(context.recent[0].note, /not proof that the overall goal/i)
})


test('experience memory retrieves imported Voyager skill references for Chinese gameplay requests', () => {
  const memory = createExperienceMemory('')
  const context = memory.context('僵尸战斗')
  assert.equal(context.voyagerSkillLibrary.available, true)
  assert.ok(context.voyagerSkillLibrary.totalSkills >= 10)
  assert.equal(context.voyagerSkillLibrary.matches.some(skill => skill.name === 'killOneZombie'), true)
})
