'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const prompt = fs.readFileSync(path.join(__dirname, '..', 'PLANNER_PROMPT.md'), 'utf8')

test('autonomous prompt teaches dynamic tool loading instead of listing every schema', () => {
  assert.match(prompt, /## On-demand native tools/)
  assert.match(prompt, /## Function-calling rules/)
  assert.match(prompt, /load_tool_group\(groups\)/)
  assert.match(prompt, /one Minecraft action may be called per assistant response/i)
  assert.doesNotMatch(prompt, /Return exactly one JSON object/)
  assert.doesNotMatch(prompt, /Return one JSON object with action=plan/)
  assert.doesNotMatch(prompt, /Conversation-only response: \{"action":"reply"/)
})

test('autonomous prompt describes all six capability groups and the optional knowledge tool', () => {
  for (const group of ['world', 'gathering', 'crafting', 'combat', 'survival', 'storage']) {
    assert.ok(prompt.includes('`' + group + '`'), 'prompt is missing group ' + group)
  }
  assert.match(prompt, /minecraft_knowledge_search/)
  assert.match(prompt, /Do not treat group names as a fixed task sequence/)
  assert.match(prompt, /Each load call replaces the active group set/)
})

test('autonomous prompt preserves autonomy, live-state validation and session-scoped PvP boundaries', () => {
  assert.match(prompt, /Do not wait for a player to assign the first task/)
  assert.match(prompt, /no hard-coded rule that the first action must be chopping trees/)
  assert.match(prompt, /SYN handles an explicit in-game challenge locally/)
  assert.match(prompt, /Do not invent items, blocks, entities, recipes/)
})
