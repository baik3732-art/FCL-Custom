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
  assert.match(prompt, /Decide what to do from spawn onward/)
  assert.match(prompt, /no mandatory opening sequence or fixed gather\/craft\/mine script/)
  assert.match(prompt, /SYN accepts an explicit in-game challenge locally/)
  assert.match(prompt, /Do not invent items, blocks, entities, recipes/)
})

test('autonomous planner prompt stays compact without dropping core player behavior', () => {
  assert.ok(prompt.length < 13_000, 'planner prompt should remain below 13k characters')
  assert.match(prompt, /continue developing without waiting for new player prompts/i)
  assert.match(prompt, /persistent records of your own attempts/)
  assert.match(prompt, /Never execute or copy its JavaScript/)
  assert.match(prompt, /health or hunger/i)
  assert.match(prompt, /Knockback/)
})
