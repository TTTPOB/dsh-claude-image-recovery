import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const archive = root + '.scratch/release/' + pkg.name + '-' + pkg.version + '.tgz'
const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n').sort()
assert.deepEqual(entries, [
  'package/README.md', 'package/cordis.patch.yml', 'package/dist/index.d.ts', 'package/dist/index.js',
  'package/dist/protocol.d.ts', 'package/dist/protocol.js',
  'package/examples/cordis.patch.yml', 'package/package.json',
].sort())
const packed = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json'], { encoding: 'utf8' }))
assert.equal(packed.name, pkg.name)
assert.equal(packed.version, pkg.version)
assert.equal(packed.dsh?.bundle?.patch, './cordis.patch.yml')
const patch = execFileSync('tar', ['-xOf', archive, 'package/cordis.patch.yml'], { encoding: 'utf8' })
assert.match(patch, /id:\s*claude-image-recovery/)
assert.match(patch, /providers:\s*\[\]/)
assert.ok(Object.values(packed.devDependencies).every(value => !value.startsWith('link:')))
assert.equal(execFileSync('tar', ['-xOf', archive, 'package/dist/index.js'], { encoding: 'utf8' }), await readFile(new URL('../dist/index.js', import.meta.url), 'utf8'))
const plugin = await import('../dist/index.js')
assert.equal(plugin.name, 'claude-image-recovery')
assert.equal(plugin.version, pkg.version)
assert.deepEqual(plugin.inject, ['agents', 'sessions', 'llm', 'attachments'])
assert.equal(typeof plugin.apply, 'function')
assert.equal(plugin.default, undefined)
console.log('Packed file allowlist, artifact contents and native ESM plugin exports verified.')
