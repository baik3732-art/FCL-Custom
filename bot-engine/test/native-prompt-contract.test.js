'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const prompt = fs.readFileSync(path.join(__dirname, '..', 'PLANNER_PROMPT.md'), 'utf8')

test('autonomous prompt requires real native function calls instead of legacy JSON plans', () => {
  assert.match(prompt, /## General game actions — native function tools/)
  assert.match(prompt, /## Native function-calling contract/)
  assert.match(prompt, /one Minecraft action function call per assistant response/i)
  assert.doesNotMatch(prompt, /Return exactly one JSON object/)
  assert.doesNotMatch(prompt, /Return one JSON object with action=plan/)
  assert.doesNotMatch(prompt, /Conversation-only response: \{"action":"reply"/)
})

test('autonomous prompt names the registered gameplay and knowledge tools', () => {
  for (const name of [
    'collect_blocks', 'craft_item', 'smelt_item', 'equip_item',
    'use_item', 'use_item_on_block', 'move_to', 'place_block',
    'inspect_area', 'attack_mob', 'interact_block', 'deposit_items',
    'withdraw_item', 'pickup_drops', 'fish_for_food', 'eat_food',
    'look_at', 'wait_seconds', 'minecraft_knowledge_search'
  ]) {
    assert.ok(prompt.includes(name), 'prompt is missing tool ' + name)
  }
})

test('autonomous prompt preserves autonomy and explicit PvP boundaries', () => {
  assert.match(prompt, /Do not wait for a player to assign the first task/)
  assert.match(prompt, /no hard-coded rule that the first action must be chopping trees/)
  assert.match(prompt, /Player PvP authorization is enforced separately by SYN/)
  assert.match(prompt, /Do not invent items, blocks, entities, recipes/)
})
