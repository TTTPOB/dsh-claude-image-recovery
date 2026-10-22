import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { harness } from './source-root.mjs'
const { standardDecoratorPlugin, vitestExecArgv } = await import(/* @vite-ignore */ resolve(harness, 'vitest.shared.ts'))

const path = relative => fileURLToPath(new URL(relative, import.meta.url))
const ts = createRequire(resolve(harness, 'package.json'))('typescript')
const config = ts.readConfigFile(resolve(harness, 'tsconfig.base.json'), ts.sys.readFile)
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))

// Static source aliases apply to sibling-repository importers as well as Harness importers.
// These are deliberately NOT used by plainNode artifact/peer-installation checks.
const sourceAliases = Object.entries(config.config.compilerOptions.paths).map(([name, targets]) => {
  const target = resolve(harness, targets[0])
  const escaped = name.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.*)')
  return { find: new RegExp('^' + escaped + '$'), replacement: target.replace('*', '$1') }
})

export default {
  root: harness,
  cacheDir: path('../.scratch/vite/'),
  plugins: [standardDecoratorPlugin()],
  resolve: {
    alias: [
      { find: /^vitest$/, replacement: resolve(harness, 'node_modules/vitest/dist/index.js') },
      { find: /^recovery-harness\/(.*)$/, replacement: resolve(harness, '$1') },
      ...sourceAliases,
    ],
  },
  test: {
    include: [
      path('./**/*.spec.ts'),
    ],
    execArgv: vitestExecArgv,
    pool: 'forks',
    maxWorkers: 1,
    testTimeout: 15_000,
    hookTimeout: 15_000,
    watch: false,
  },
}
