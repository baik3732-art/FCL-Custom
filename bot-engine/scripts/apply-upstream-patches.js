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
    process.stdout.write(description + ' is already applied.\\n')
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
  process.stdout.write('Applied ' + description + '.\\n')
}

ensurePatch({
  target: path.join('node_modules', 'mineflayer-pathfinder', 'lib', 'goto.js'),
  patchFile: 'mineflayer-pathfinder+2.4.5.patch',
  description: 'SYN Pathfinder partial-route recovery patch',
  verify: content => content.includes('walkOutTimeouts') && content.includes("results.status === 'partial'")
})

ensurePatch({
  target: path.join('node_modules', 'mineflayer-pvp', 'lib', 'PVP.js'),
  patchFile: 'mineflayer-pvp+1.3.2.patch',
  description: 'Mineflayer PVP physicsTick compatibility patch',
  verify: content => content.includes("this.bot.on('physicsTick', () => this.update())") &&
    !content.includes("this.bot.on('physicTick', () => this.update())")
})
