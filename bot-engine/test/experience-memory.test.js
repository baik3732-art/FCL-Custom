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

test('experience memory stays bounded and does not claim a completed goal', () => {
  const memory = createExperienceMemory('')
  for (let index = 0; index < MAX_RECORDS + 8; index++) {
    memory.record({ goal: 'test', step: { tool: 'wait', seconds: 1 }, outcome: 'action_succeeded' })
  }
  const context = memory.context('test')
  assert.equal(context.totalAttempts, MAX_RECORDS)
  assert.match(context.recent[0].note, /not proof that the overall goal/i)
})
