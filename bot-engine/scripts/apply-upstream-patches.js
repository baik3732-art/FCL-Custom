'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.resolve(__dirname, '..')
const target = path.join(root, 'node_modules', 'mineflayer-pathfinder')
const patchFile = path.join(root, 'patches', 'mineflayer-pathfinder+2.4.5.patch')
const gotoFile = path.join(target, 'lib', 'goto.js')

if (!fs.existsSync(gotoFile)) {
  throw new Error('mineflayer-pathfinder is not installed; run npm install first.')
}

const current = fs.readFileSync(gotoFile, 'utf8')
if (current.includes('walkOutTimeouts') && current.includes("results.status === 'partial'")) {
  process.stdout.write('Mindcraft Pathfinder recovery patch is already applied.\n')
  process.exit(0)
}
if (!fs.existsSync(patchFile)) {
  throw new Error('Missing upstream Pathfinder patch: ' + patchFile)
}

const result = spawnSync('patch', ['--batch', '--forward', '-p1', '-i', patchFile], {
  cwd: root,
  encoding: 'utf8'
})
if (result.status !== 0) {
  process.stderr.write(result.stdout || '')
  process.stderr.write(result.stderr || '')
  throw new Error('Failed to apply the pinned Mindcraft Pathfinder patch.')
}
const updated = fs.readFileSync(gotoFile, 'utf8')
if (!updated.includes('walkOutTimeouts') || !updated.includes("results.status === 'partial'")) {
  throw new Error('Pathfinder patch command completed but its expected recovery code was not found.')
}
process.stdout.write('Applied Mindcraft mineflayer-pathfinder 2.4.5 recovery patch.\n')
