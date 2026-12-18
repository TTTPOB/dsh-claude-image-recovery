import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import sharp from 'sharp'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MemorySessionDataService, mountAgentLoopTestDependencies, replaySessionFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentId, AttachmentStore, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef, ImageRequestTarget, RequestImageAttachment, SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import { LlmAdapter, LlmError, createUserMessage, createToolResultMessage, ToolCallId, projectOffloadedImages, offloadedImageText } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, ImageBlock } from '@deepseek-ai/dsh-llm'
import { type Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import * as offload from '@deepseek-ai/dsh-compaction-image-offload'
import * as recovery from '../src/index.ts'
import { parseRepair } from '../src/protocol.ts'
import { loadRecovery } from './loader.ts'

const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const original = Buffer.from('original-png')
const projected = Buffer.from('request-jpeg')
const other = Buffer.from('unmatched')
const image: ImageBlock = { type: 'image', attachment: { attachmentId: AttachmentId('sha256:' + hash(original)), bytes: original.length, mediaType: 'image/png', width: 9000, height: 1 } }
const different: ImageBlock = { type: 'image', attachment: { ...image.attachment, attachmentId: AttachmentId('sha256:' + hash(other)) } }
const payload = () => ({ version: 1, reason: 'image_dimensions_exceeded', max_dimension_px: 8192, identity_scope: 'gateway_input_bytes', images: [{ sha256: hash(projected), mime_type: 'image/jpeg', width: 9000, height: 1 }] })
const errorText = (value = payload()) => 'image_repair_required: CGW_IMAGE_REPAIR_V1:' + JSON.stringify(value)

class Images extends AttachmentStore {
  readonly imageLimits = { maxImageBytes: 99999, maxImagesPerMessage: 100, maxMessageImageBytes: 999999, maxImagePixels: 999999, maxImageDimension: 99999, mediaTypes: ['image/png'] as const }
  failure = false
  changed = false
  onRead = () => {}
  async validateImage(_input: SaveImageAttachment) {}
  async saveImage(_input: SaveImageAttachment) { return image.attachment }
  async readImage(ref: ImageAttachmentRef) { return { ref, data: original } }
  override async readImageRequest(ref: ImageAttachmentRef, _target: ImageRequestTarget, _signal?: AbortSignal): Promise<RequestImageAttachment> {
    this.onRead()
    if (this.failure) throw new Error('secret local path')
    const data = !this.changed && ref.attachmentId === image.attachment.attachmentId ? projected : other
    return { attachment: ref, variantId: ImageVariantId('sha256:' + hash(data)), data, mediaType: 'image/jpeg', bytes: data.length, width: 9000, height: 1, depth: 'uchar', space: 'srgb', hasAlpha: false }
  }
}
class Adapter extends LlmAdapter {
  requests: GenerateOptions[] = []
  routes: string[][] = []
  message = errorText()
  code: 'INVALID_REQUEST' | 'SERVER' = 'INVALID_REQUEST'
  override imageRequestTarget(provider: string, model: string, ref: ImageAttachmentRef) {
    this.routes.push([provider, model])
    return super.imageRequestTarget(provider, model, ref)
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (this.requests.length === 1) throw new LlmError(this.message, this.code)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
const contexts: Context[] = []
async function replayContext() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(MemorySessionDataService)
  return ctx
}
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })
async function setup(providers = ['klaude-cl'], projection = true) {
  const ctx = new Context(); contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Images)
  if (projection) await ctx.plugin(offload)
  const fiber = await ctx.plugin(recovery, { providers })
  await ctx.plugin(AgentLoop, {})
  const adapter = new Adapter()
  ctx.llm.registerAdapter(['klaude-cl'], adapter)
  const agent = await ctx.agentLoop.create(SessionId('recovery'), { provider: 'klaude-cl', model: 'failed-model' })
  const images = ctx.attachments as Images
  const run = async () => {
    agent.followup(createUserMessage({ content: [image, different, image], source: { kind: 'user' } }))
    await agent.whenIdle()
  }
  return { ctx, adapter, agent, images, run, fiber }
}
const marks = (session: Session) => session.deriveMessages().flatMap(m => m.content.flatMap(b => b.type === 'image' ? [b.offloaded === true] : []))
const decisions = (session: Session) => session.snapshotEvents().filter(e => e.type === 'image/offload')

describe('machine protocol', () => {
  it('accepts exact SSE and direct SDK envelopes', () => {
    expect(parseRepair(errorText())).toEqual(payload())
    const json = JSON.stringify({ error: { type: 'invalid_request_error', code: 'image_repair_required', message: 'CGW_IMAGE_REPAIR_V1:' + JSON.stringify(payload()) } })
    expect(parseRepair(json)).toEqual(payload())
    expect(parseRepair('422 ' + json)).toEqual(payload())
  })
  it.each(['Image too large', 'CGW_IMAGE_REPAIR_V1:{}', 'prefix ' + errorText(), errorText() + ' trailing', 'image_repair_required: CGW_IMAGE_REPAIR_V1:{', 'x'.repeat(65537)])('rejects unrecognized text', text => expect(parseRepair(text)).toBeUndefined())
  it('rejects invalid version, scope, target, hash and dimensions', () => {
    for (const patch of [{ version: 2 }, { identity_scope: 'original' }, { images: [] }, { max_dimension_px: 0 }, { images: [{ ...payload().images[0], sha256: 'bad' }] }, { images: [{ ...payload().images[0], width: 1 }] }]) {
      expect(parseRepair('image_repair_required: CGW_IMAGE_REPAIR_V1:' + JSON.stringify({ ...payload(), ...patch }))).toBeUndefined()
    }
  })
})
describe('real AgentLoop, Session and native projection', () => {
  it('keeps real disk attachments intact and replays a disk-serialized event log', async () => {
    const scratch = fileURLToPath(new URL('../.scratch/tests/', import.meta.url))
    await mkdir(scratch, { recursive: true })
    const home = await mkdtemp(join(scratch, 'attachments-'))
    const ctx = new Context(); contexts.push(ctx)
    ctx.effect(() => () => rm(home, { recursive: true, force: true }))
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(LocalAttachmentStore, { dshHome: home })
    await loadRecovery(ctx)
    await ctx.plugin(AgentLoop, {})
    const source = await sharp({ create: { width: 64, height: 32, channels: 3, background: { r: 12, g: 34, b: 56 } } }).png().toBuffer()
    const ref = await ctx.attachments.saveImage({ data: source, mediaType: 'image/png' })
    const target = { width: 22, height: 11, maxImageBytes: 4096, imageTargetBytes: 2048 }
    const request = await ctx.attachments.readImageRequest(ref, target)
    expect(hash(request.data)).not.toBe(hash(source))
    const adapter = new Adapter()
    adapter.imageRequestTarget = () => target
    adapter.message = errorText({ ...payload(), max_dimension_px: 10, images: [{ sha256: hash(request.data), mime_type: request.mediaType, width: request.width, height: request.height }] })
    ctx.llm.registerAdapter(['klaude-cl'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('disk'), { provider: 'klaude-cl', model: 'vision' })
    agent.followup(createUserMessage({ content: [{ type: 'image', attachment: ref }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    expect(marks(agent.session)).toEqual([true])
    expect(await readFile(ctx.attachments.imageHostPath(ref)!)).toEqual(source)
    const log = join(home, 'events.json')
    await writeFile(log, JSON.stringify(agent.session.snapshotEvents()))
    const replay = replaySessionFixture(await replayContext(), {
      id: agent.id, header: agent.session.header, events: JSON.parse(await readFile(log, 'utf8')),
      inheritedEventCount: SessionLogOffset(0), eventState: 'detached', projections: ctx.sessions.messageProjections,
    })
    expect(marks(replay)).toEqual([true])
  })
  it('Loader YAML prioritizes repair over an earlier ordinary retry plugin', async () => {
    const ctx = new Context(); contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Images)
    await loadRecovery(ctx)
    await ctx.plugin(AgentLoop, {})
    const adapter = new Adapter(); adapter.code = 'SERVER'
    ctx.llm.registerAdapter(['klaude-cl'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('loader'), { provider: 'klaude-cl', model: 'failed-model' })
    agent.followup(createUserMessage({ content: [image], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    expect(decisions(agent.session)).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(e => e.type === 'llm/retry')).toHaveLength(0)
  })
  it('matches request bytes and MIME across all user/tool occurrences and replays the serialized log', async () => {
    const h = await setup()
    h.agent.session.append('tool/result', { turn: 0, step: 0, message: createToolResultMessage({ callId: ToolCallId('tool'), content: [image, different], isError: false }) }, { surfaceOp: 'append' })
    await h.run()
    expect(h.adapter.requests).toHaveLength(2)
    expect(h.adapter.routes.every(r => r[0] === 'klaude-cl' && r[1] === 'failed-model')).toBe(true)
    expect(marks(h.agent.session)).toEqual([true, false, true, false, true])
    expect(decisions(h.agent.session)[0]?.data.targets.map(t => t.imageIndexes)).toEqual([[0], [0, 2]])
    const raw = h.agent.session.snapshotEvents()
    expect(JSON.stringify(raw.filter(e => e.type === 'user/message' || e.type === 'tool/result'))).not.toContain('offloaded')
    const replay = replaySessionFixture(await replayContext(), {
      id: h.agent.id, header: h.agent.session.header, events: JSON.parse(JSON.stringify(raw)),
      inheritedEventCount: SessionLogOffset(0), eventState: 'detached', projections: h.ctx.sessions.messageProjections,
    })
    expect(marks(replay)).toEqual(marks(h.agent.session))
    expect((await h.images.readImage(image.attachment)).data).toEqual(original)
    const outgoing = projectOffloadedImages(h.adapter.requests[1]!.messages, offloadedImageText)
    expect(outgoing.flatMap(m => m.content).filter(b => b.type === 'image')).toHaveLength(2)
    expect(outgoing.flatMap(m => m.content).filter(b => b.type === 'text').map(b => b.text)).toContain(offloadedImageText(image.attachment))
  })
  it.each(['ordinary', 'unallowed', 'malformed', 'empty', 'hash', 'mime', 'changed', 'projection', 'read', 'cancel', 'cancel-before', 'route-mismatch', 'disposed'])('does not repair %s', async mode => {
    const h = await setup(mode === 'unallowed' ? [] : ['klaude-cl'], mode !== 'projection')
    if (mode === 'ordinary') h.adapter.message = 'ordinary network error'
    if (mode === 'malformed') h.adapter.message = errorText().slice(0, -2)
    if (mode === 'empty') h.adapter.message = errorText({ ...payload(), images: [] })
    if (mode === 'hash') h.adapter.message = errorText({ ...payload(), images: [{ ...payload().images[0]!, sha256: 'a'.repeat(64) }] })
    if (mode === 'mime') h.adapter.message = errorText({ ...payload(), images: [{ ...payload().images[0]!, mime_type: 'image/png' }] })
    if (mode === 'changed') h.images.changed = true
    if (mode === 'read') h.images.failure = true
    if (mode === 'cancel') h.images.onRead = () => h.agent.cancel({ kind: 'user' })
    if (mode === 'cancel-before') h.ctx.on('agent/request-error', ({ agent }, next) => { agent.cancel({ kind: 'user' }); return next() }, { prepend: true })
    if (mode === 'route-mismatch') h.ctx.on('agent/request-error', ({ agent }, next) => { agent.session.append('request/header', { header: { config: { provider: 'another-provider', model: 'other-model' } }, reason: 'change' }); return next() }, { prepend: true })
    if (mode === 'disposed') await h.fiber.dispose()
    const warn = vi.spyOn(h.ctx.logger, 'warn')
    await h.run()
    expect(h.adapter.requests).toHaveLength(1)
    expect(decisions(h.agent.session)).toHaveLength(0)
    if (mode === 'read') {
      expect(warn).toHaveBeenCalled()
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret local path')
      expect(h.agent.session.snapshotEvents().find(e => e.type === 'turn/end')?.data).toMatchObject({ reason: { kind: 'error', error: { message: h.adapter.message } } })
    }
  })
  it('does not combine the digest of one reported image with the MIME type of another', async () => {
    const h = await setup()
    const item = payload().images[0]!
    h.adapter.message = errorText({ ...payload(), images: [
      { ...item, mime_type: 'image/png' }, { ...item, sha256: hash(original) },
    ] })
    await h.run()
    expect(h.adapter.requests).toHaveLength(1)
    expect(decisions(h.agent.session)).toHaveLength(0)
    expect(marks(h.agent.session)).toEqual([false, false, false])
  })
  it('does not retry an already offloaded target on a repeated gateway failure', async () => {
    const h = await setup()
    await h.run()
    h.adapter.requests = []
    h.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'again' }], source: { kind: 'user' } }))
    await h.agent.whenIdle()
    expect(h.adapter.requests).toHaveLength(1)
    expect(decisions(h.agent.session)).toHaveLength(1)
  })
  it('unregisters the previous listener on unload and reinstalls cleanly once', async () => {
    const h = await setup(['klaude-cl'])
    const readSpy = vi.spyOn(h.images, 'readImageRequest')
    await h.fiber.dispose()
    const disabled = await h.ctx.plugin(recovery, { providers: [] })
    await h.run()
    expect(h.adapter.requests).toHaveLength(1)
    expect(decisions(h.agent.session)).toHaveLength(0)
    expect(readSpy).toHaveBeenCalledTimes(0)
    await disabled.dispose()
    await h.ctx.plugin(recovery, { providers: ['klaude-cl'] })
    h.adapter.requests = []
    await h.run()
    expect(h.adapter.requests).toHaveLength(2)
    expect(decisions(h.agent.session)).toHaveLength(1)
    // Both turns remain on the surface (3 non-offloaded images each = 6 reads for one handler).
    expect(readSpy).toHaveBeenCalledTimes(6)
  })
  it('coexists with another prepend request-error handler scoped to a different provider', async () => {
    const h = await setup(['klaude-cl'])
    const agyCalls: string[] = []
    const claudeRead = vi.spyOn(h.images, 'readImageRequest')
    h.ctx.on('agent/request-error', async ({ provider }, next) => {
      if (provider !== 'agy-gateway') return next()
      agyCalls.push(provider)
      return { kind: 'retry' }
    }, { prepend: true })
    await h.run()
    expect(agyCalls).toEqual([])
    expect(claudeRead).toHaveBeenCalledTimes(3)
    expect(decisions(h.agent.session)).toHaveLength(1)
  })
})
