'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.resolve(__dirname, '..')

function ensurePatch ({ target, patchFile, description, verify }) {
  const targetPath = path.join(root, target)
  const patchPath = path.join(root, 'patches', patchFile)
  if (!fs.existsSync(targetPath)) {
    throw new Error(description + ' target is missing; run npm install first.')
  }

  const current = fs.readFileSync(targetPath, 'utf8')
  if (verify(current)) {
    process.stdout.write(description + ' is already applied.\n')
    return
  }
  if (!fs.existsSync(patchPath)) {
    throw new Error('Missing pinned upstream patch: ' + patchPath)
  }

  const result = spawnSync('patch', ['--batch', '--forward', '-p1', '-i', patchPath], {
    cwd: root,
    encoding: 'utf8'
  })
  if (result.status !== 0) {
    process.stderr.write(result.stdout || '')
    process.stderr.write(result.stderr || '')
    throw new Error('Failed to apply ' + description + '.')
  }

  const updated = fs.readFileSync(targetPath, 'utf8')
  if (!verify(updated)) {
    throw new Error(description + ' patch command completed but its expected code was not found.')
  }
  process.stdout.write('Applied ' + description + '.\n')
}

function ensurePvpPhysicsTick () {
  const targetPath = path.join(root, 'node_modules', 'mineflayer-pvp', 'lib', 'PVP.js')
  if (!fs.existsSync(targetPath)) {
    throw new Error('mineflayer-pvp is not installed; run npm install first.')
  }

  const current = fs.readFileSync(targetPath, 'utf8')
  const legacyEvent = /\.on\(\s*(['"])physicTick\1\s*,/
  const modernEvent = /\.on\(\s*(['"])physicsTick\1\s*,/
  if (modernEvent.test(current) && !legacyEvent.test(current)) {
    process.stdout.write('Mineflayer PVP physicsTick compatibility patch is already applied.\n')
    return
  }

  const matches = current.match(/\.on\(\s*(['"])physicTick\1\s*,/g) || []
  if (matches.length !== 1) {
    const found = current.split(/\r?\n/).filter(line => /physicTick|physicsTick/.test(line)).join('\n')
    throw new Error('Expected exactly one legacy Mineflayer PVP physicTick listener; found ' + matches.length + '. ' + found)
  }

  const updated = current.replace(legacyEvent, match => match.replace('physicTick', 'physicsTick'))
  fs.writeFileSync(targetPath, updated, 'utf8')
  const verified = fs.readFileSync(targetPath, 'utf8')
  if (legacyEvent.test(verified) || !modernEvent.test(verified)) {
    throw new Error('Mineflayer PVP event patch did not produce the expected physicsTick listener.')
  }
  process.stdout.write('Applied Mineflayer PVP physicsTick compatibility patch.\n')
}

ensurePatch({
  target: path.join('node_modules', 'mineflayer-pathfinder', 'lib', 'goto.js'),
  patchFile: 'mineflayer-pathfinder+2.4.5.patch',
  description: 'SYN Pathfinder partial-route recovery patch',
  verify: content => content.includes('walkOutTimeouts') && content.includes("results.status === 'partial'")
})

ensurePvpPhysicsTick()
