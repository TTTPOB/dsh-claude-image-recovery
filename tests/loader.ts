import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as retry from '@deepseek-ai/dsh-llm-retry'
import * as offload from '@deepseek-ai/dsh-compaction-image-offload'
import * as recovery from '../src/index.ts'

export async function loadRecovery(ctx: Context) {
  const scratch = fileURLToPath(new URL('../.scratch/tests/', import.meta.url))
  await mkdir(scratch, { recursive: true })
  const root = await mkdtemp(join(scratch, 'loader-'))
  ctx.effect(() => () => rm(root, { recursive: true, force: true }))
  const yaml = join(root, 'cordis.yml')
  await writeFile(yaml, `- name: cordis:retry
- name: cordis:offload
- name: cordis:recovery
  config:
    providers: [klaude-cl]
`)
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, { include: Include, retry, offload, recovery })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(yaml).href } })
  await ctx.loader.await()
  if ([...ctx.loader.entries()].some(entry => !entry.disabled && entry.fiber === undefined)) throw new Error('Loader entry did not activate')
}
