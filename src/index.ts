/** Gateway image recovery through the existing durable image/offload projection. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type { ImageOffloadTarget } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { parseRepair } from './protocol.ts'

export const name = 'claude-image-recovery'
export const version: string = String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
export const inject = ['agents', 'sessions', 'llm', 'attachments']
export interface Config { providers: string[] }
export const Config: Schema<Config> = Schema.object({ providers: Schema.array(Schema.string()).required() })

/** Mount recovery for explicitly selected routes; all other errors delegate unchanged. */
export function apply(ctx: Context, config: Config): void {
  if (!Array.isArray(config.providers) || config.providers.some(p => typeof p !== 'string' || !p.trim())) {
    throw new Error('claude-image-recovery: providers must be an explicit array of nonempty provider names')
  }
  const providers = new Set(config.providers)
  ctx.on('agent/request-error', async ({ agent, provider, failure, signal }, next) => {
    if (signal.aborted || !providers.has(provider)) return next()
    const payload = parseRepair(failure.message)
    if (!payload) return next()
    const session = agent.session
    const route = session.requestHeader()?.config
    if (!route || route.provider !== provider || !route.model) return next()
    if (!ctx.sessions.messageProjections.some(p => p.type === 'image/offload')) {
      ctx.logger.warn('claude-image-recovery: image/offload projection missing; original error retained')
      return next()
    }
    const identities = new Set(payload.images.map(i => i.sha256 + ':' + i.mime_type))
    const targets: ImageOffloadTarget[] = []
    try {
      for (const seq of session.surface.nodes) {
        const event = session.eventAt(seq)
        if (!event || (event.type !== 'user/message' && event.type !== 'tool/result')) continue
        const message = session.deriveEventMessage(event)
        if (!message) continue
        const imageIndexes: number[] = []
        let index = 0
        for (const block of message.content) {
          if (block.type !== 'image') continue
          const imageIndex = index++
          if (block.offloaded) continue
          if (signal.aborted) return next()
          const target = ctx.llm.imageRequestTarget(provider, route.model, block.attachment)
          const image = await ctx.attachments.readImageRequest(block.attachment, target, signal)
          if (signal.aborted) return next()
          const hash = createHash('sha256').update(image.data).digest('hex')
          if (identities.has(hash + ':' + image.mediaType)) imageIndexes.push(imageIndex)
        }
        if (imageIndexes.length) targets.push({ seq, imageIndexes })
      }
    } catch (error) {
      void error
      // Do not expose paths, credentials, image bytes or provider error bodies in diagnostics.
      if (!signal.aborted) ctx.logger.warn('claude-image-recovery: request-image read/projection failed; original error retained')
      return next()
    }
    if (signal.aborted || !targets.length || !ctx.sessions.messageProjections.some(p => p.type === 'image/offload')) return next()
    // No await between the final cancellation check and the atomic native projection.
    try {
      session.append('image/offload', { targets })
    } catch (error) {
      void error
      ctx.logger.warn('claude-image-recovery: native offload rejected; original error retained')
      return next()
    }
    return { kind: 'retry' }
  }, { prepend: true })
}
