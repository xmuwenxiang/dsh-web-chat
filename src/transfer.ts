/**
 * Harness-mode transfer: turn a web-chat transcript into development context.
 *
 * This is the "Continue in Codex" / ChatGPT-mode analog, and like Codex it is
 * a CONTEXT HANDOFF rather than a raw replay: the exploration-phase web
 * conversation is distilled (via the harness LLM) into an executable task
 * brief â€” the execution-phase state representation the agent actually needs â€”
 * and that brief seeds a fresh harness session. The raw transcript is kept as
 * the fallback when distillation is unavailable.
 *
 * Two targets:
 *  - new harness session â€” a COLD persisted session seeded with the distilled
 *    brief (or raw transcript), so it shows up in the GUI list and resumes;
 *  - workspace file â€” the raw transcript rendered to markdown in the target
 *    project directory, so any agent can read it with file tools.
 *
 * Session creation writes directly through the session-persistence backend
 * (`sessionPersistence.create` + `append`), NOT `ctx.sessions.create()`:
 * the store's `create` produces a LIVE session owned by the calling fiber,
 * which the GUI then refuses to resume ("cannot prepare â€¦ while it is live").
 * A cold persisted session is exactly what the GUI's resume path expects.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { LlmRuntime, MessageId } from '@deepseek-ai/dsh-llm'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { Workspace, WorkspaceId, WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import type { TransferMode, WebChatMessage, WebChatTranscript } from './protocol.ts'

/** Role label used in rendered transcripts. */
const ROLE_LABEL: Record<'user' | 'assistant', string> = { user: 'ç”¨æˆ·', assistant: 'DeepSeekï¼ˆç½‘é¡µç«¯ï¼‰' }

/**
 * The dsh 0.2.2 session-persistence handle: `create`/`open` return one of these
 * per session and the log writes go through it (`load`/`append(id, ...)` on the
 * service are gone). Declared locally so the package keeps compiling against the
 * older @deepseek-ai dev types while targeting newer dsh at runtime.
 */
interface SessionHandleApi {
  read(offset?: number, length?: number): Promise<{ events: readonly SessionEvent[] }>
  append(events: readonly SessionEvent[]): Promise<unknown>
  flush(): Promise<void>
  close(): Promise<void>
}

/** The session-persistence service shape this plugin needs (dsh 0.2.2+). */
interface SessionPersistenceApi {
  create(header: SessionHeader): Promise<SessionHandleApi>
  open(id: SessionId, access: 'write'): Promise<SessionHandleApi>
}

/** Narrow `ctx.get('sessionPersistence')` to the handle-based API. */
function persistenceOf(ctx: Context): SessionPersistenceApi | undefined {
  return ctx.get('sessionPersistence') as unknown as SessionPersistenceApi | undefined
}

/**
 * The producer-owned message source dsh 0.2.2 (session format v4) requires.
 * Typed through the legacy `{ kind: 'plugin' }` shape because the pinned
 * @deepseek-ai dev types predate the `plugin:<name>` kinds; the runtime value is
 * what the v4 validator reads.
 */
const PRODUCER_SOURCE = { kind: 'plugin:webchat' } as unknown as { kind: 'plugin'; plugin: string }

/** Remove the collapsible R1 reasoning block(s) from reply markdown. */
function stripThinking(markdown: string): string {
  return markdown
    .replace(/<details>\s*<summary>.*?<\/summary>[\s\S]*?<\/details>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Render the message list of a transcript (no header) to markdown. */
export function renderMessagesMarkdown(messages: WebChatMessage[], options?: { excludeThinking?: boolean }): string {
  const excludeThinking = options?.excludeThinking ?? false
  const lines: string[] = []
  for (const message of messages) {
    if (message.role === 'assistant' && message.streaming) continue
    const content = (excludeThinking ? stripThinking(message.content) : message.content).trim()
    lines.push(`## ${ROLE_LABEL[message.role]}`)
    lines.push('')
    lines.push(content === '' ? 'ï¼ˆæ— å†…å®¹ï¼‰' : content)
    if (message.attachments !== undefined && message.attachments.length > 0) {
      lines.push('')
      lines.push(`> ðŸ“Ž å›¾ç‰‡é™„ä»¶ï¼š${message.attachments.join('ã€')}`)
    }
    if (message.error !== undefined) {
      lines.push('')
      lines.push(`> âš ï¸ è¯¥æ¡å›žå¤å¯èƒ½ä¸å®Œæ•´ï¼š${message.error}`)
    }
    lines.push('')
  }
  return lines.join('\n').trim()
}

/** Render one transcript to markdown for harness consumption. */
export function renderTranscriptMarkdown(transcript: WebChatTranscript, options?: { excludeThinking?: boolean }): string {
  const lines: string[] = []
  lines.push(`# ç½‘é¡µç«¯å¯¹è¯è®°å½•ï¼š${transcript.title}`)
  lines.push('')
  lines.push(`- æ¥æºï¼šDeepSeek ç½‘é¡µç«¯ï¼ˆchat.deepseek.comï¼‰Â· æ¨¡åž‹ ${transcript.model}`)
  lines.push(`- å¼€å§‹æ—¶é—´ï¼š${new Date(transcript.createdAt).toLocaleString()}`)
  lines.push(`- æ¶ˆæ¯æ•°ï¼š${transcript.messages.length}`)
  lines.push('')
  lines.push('> ä»¥ä¸‹å†…å®¹ç”± dsh-webchat æ’ä»¶ä»Ž DeepSeek ç½‘é¡µç«¯ä¼šè¯å¯¼å‡ºã€‚')
  lines.push('')
  const body = renderMessagesMarkdown(transcript.messages, options)
  if (body !== '') lines.push(body)
  return lines.join('\n').trim() + '\n'
}

/**
 * Framing that turns the distilled brief into established context for the
 * agent â€” the analog of Codex's "another model started to solve this problem
 * and produced a summary; use it to build on the work already done".
 */
export const HANDOFF_PREAMBLE = 'è¿™æ˜¯ä¸€æ¬¡ä»Ž DeepSeek ç½‘é¡µç«¯ä¼šè¯ï¼ˆchat.deepseek.comï¼‰è½¬æ¥çš„ä¸Šä¸‹æ–‡äº¤æŽ¥ã€‚ä¸‹é¢çš„ä»»åŠ¡ç®€æŠ¥å·²æŠŠè¯¥å¯¹è¯æç‚¼ä¸ºå¯æ‰§è¡Œçš„ä»»åŠ¡ä¸Šä¸‹æ–‡â€”â€”æŠŠå®ƒå½“ä½œæ—¢å®šç›®æ ‡ä¸ŽèƒŒæ™¯ï¼Œç›´æŽ¥åœ¨å…¶åŸºç¡€ä¸Šç»§ç»­ï¼Œä¸è¦å¤è¿°ã€‚'

/**
 * The distillation directive. Delivered as the final user message after the
 * raw transcript so the model condenses the exploration phase into the
 * execution-phase state representation. Mirrors Codex's handoff and DSH's
 * compaction checkpoint structure, tuned for "web chat â†’ coding task".
 */
const DISTILL_INSTRUCTION = [
  'You are distilling a web-chat conversation (a user exploring and planning with a DeepSeek web model) into an executable task brief for a coding agent that will resume this work in a FRESH session WITHOUT the raw conversation.',
  '',
  'Output EXACTLY the Markdown structure below â€” every section, in order, terse bullets, "(none)" for an empty section:',
  '',
  '## Objective',
  '- [the concrete goal/task to execute; quote the user\'s exact wording where it matters]',
  '',
  '## Established Context',
  '- [decisions, constraints, requirements, and facts already settled]',
  '',
  '## Current State',
  '- [what has been designed, decided, or produced so far]',
  '',
  '## Next Steps',
  '- [concrete ordered actions the coding agent should take]',
  '',
  '## Open Questions & Risks',
  '- [anything unresolved, uncertain, or risky]',
  '',
  'Rules:',
  '- Terse, concrete engineering prose. Preserve exact identifiers, paths, commands, error strings, code snippets, and numeric values.',
  '- Do not invent facts; mark uncertainty explicitly.',
  '- Do not mention this distillation request or the web-chat source.',
  '- Output only the brief.',
].join('\n')

/** Transfer distillation settings (resolved from the plugin config surface). */
export interface DistillConfig {
  /** When true (default), distill the transcript into a task brief via ctx.llm. */
  distill: boolean
  /** Provider route for the distillation call; empty = auto-detect. */
  provider: string
  /** Model id for the distillation call; empty = auto-detect. */
  model: string
  /** Output-token cap for the final brief (single-shot / reduce). Default 4096. */
  maxTokens?: number
  /** Output-token cap for each per-chunk map summary. Default 1024. */
  chunkTokens?: number
}

/** Default output-token cap for the final distillation brief. */
export const DEFAULT_TRANSFER_MAX_TOKENS = 4_096
/** Default output-token cap for one chunk summary in the map phase. */
export const DEFAULT_TRANSFER_CHUNK_TOKENS = 1_024
/** Character budget per chunk when splitting a long transcript for map-reduce. */
export const CHUNK_CHAR_BUDGET = 12_000

/** A successful distillation result. */
export interface DistillResult {
  brief: string
  provider: string
  model: string
}

/** Pick a provider/model for the one-shot distillation call. */
async function resolveDistillTarget(llm: LlmRuntime, provider: string, model: string): Promise<{ provider: string; model: string } | undefined> {
  if (provider !== '' && model !== '') return { provider, model }
  const providers = llm.listProviders()
  if (providers.length === 0) return undefined
  const baseProvider = provider !== ''
    ? provider
    : (providers.find(entry => entry.id.toLowerCase().includes('deepseek')) ?? providers[0]).id
  if (model !== '') return { provider: baseProvider, model }
  const models = await llm.listModels(baseProvider)
  const picked = models.find(entry => entry.id.toLowerCase().includes('chat')) ?? models[0]
  return picked === undefined ? undefined : { provider: baseProvider, model: picked.id }
}

/**
 * Split a transcript's messages into chunks of at most `budget` characters
 * (sum of `message.content.length`), never splitting a single message: a
 * message larger than the budget becomes its own (oversized) chunk. Streaming
 * assistant messages are skipped (they were never completed).
 */
export function chunkTranscript(transcript: WebChatTranscript, budget: number = CHUNK_CHAR_BUDGET): WebChatMessage[][] {
  const chunks: WebChatMessage[][] = []
  let current: WebChatMessage[] = []
  let size = 0
  for (const message of transcript.messages) {
    if (message.role === 'assistant' && message.streaming) continue
    const messageSize = Math.max(1, message.content.length)
    if (current.length > 0 && size + messageSize > budget) {
      chunks.push(current)
      current = []
      size = 0
    }
    current.push(message)
    size += messageSize
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/**
 * The map-phase directive: condense one slice of a long conversation into
 * dense notes a later synthesis step merges. Terse, factual, uncertainty-marked.
 */
const CHUNK_SUMMARY_INSTRUCTION = [
  'You are condensing one slice of a long web-chat conversation (a user exploring and planning with a DeepSeek web model) into dense notes that a later synthesis step will merge into a task brief.',
  '',
  'Preserve exactly, and do not invent:',
  '- decisions, constraints, requirements, and settled facts',
  '- exact identifiers, paths, commands, error strings, code snippets, and numeric values',
  '- anything still open, uncertain, or risky',
  '',
  'Output compact markdown notes. Mark uncertainty explicitly. Do not mention this summarization request or the source. Output only the notes.',
].join('\n')

/** Run one LLM distillation call and return the assembled text (undefined on failure). */
async function runDistillCall(llm: LlmRuntime, target: { provider: string; model: string }, instruction: string, maxTokens: number): Promise<string | undefined> {
  const assembler = new BlockAssembler()
  try {
    for await (const chunk of llm.stream({
      provider: target.provider,
      model: target.model,
      messages: [createUserMessage({
        content: [{ type: 'text', text: instruction }],
        source: PRODUCER_SOURCE,
      })],
      maxTokens,
      purpose: 'compaction',
    })) {
      assembler.push(chunk)
    }
  } catch {
    return undefined
  }
  const finish = assembler.finish
  if (finish.kind !== 'stop' && finish.kind !== 'max-tokens') return undefined
  const text = assembler.blocks()
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('\n')
    .trim()
  return text === '' ? undefined : text
}

/**
 * Distill a web transcript into an executable task brief via the harness LLM.
 * Long transcripts are distilled with map-reduce: each chunk is summarized
 * (map, capped at `chunkTokens`), then the summaries are merged into the final
 * brief (reduce, capped at `maxTokens`). Short transcripts take a single shot.
 * Returns undefined (so callers fall back to the raw transcript) when the LLM
 * service, a provider/model, or a clean completion is unavailable.
 */
export async function distillTranscriptToBrief(ctx: Context, transcript: WebChatTranscript, config: DistillConfig): Promise<DistillResult | undefined> {
  const llm = ctx.get('llm') as LlmRuntime | undefined
  if (llm === undefined) return undefined
  const target = await resolveDistillTarget(llm, config.provider, config.model).catch(() => undefined)
  if (target === undefined) return undefined

  const maxTokens = config.maxTokens !== undefined && config.maxTokens > 0 ? config.maxTokens : DEFAULT_TRANSFER_MAX_TOKENS
  const chunkTokens = config.chunkTokens !== undefined && config.chunkTokens > 0 ? config.chunkTokens : DEFAULT_TRANSFER_CHUNK_TOKENS
  const chunks = chunkTranscript(transcript)

  let source: string
  if (chunks.length <= 1) {
    // Single shot: distill the whole transcript directly.
    source = `${DISTILL_INSTRUCTION}\n\n--- ç½‘é¡µå¯¹è¯è®°å½• ---\n\n${renderTranscriptMarkdown(transcript, { excludeThinking: true })}`
  } else {
    // Map: summarize each chunk; a failed map falls back to a truncated raw
    // excerpt so no information is silently dropped.
    const summaries: string[] = []
    for (let i = 0; i < chunks.length; i++) {
      const chunkMarkdown = renderMessagesMarkdown(chunks[i], { excludeThinking: true })
      const summary = await runDistillCall(
        llm,
        target,
        `${CHUNK_SUMMARY_INSTRUCTION}\n\n--- ç‰‡æ®µ ${i + 1} / ${chunks.length} ---\n\n${chunkMarkdown}`,
        chunkTokens,
      )
      summaries.push(summary ?? `ï¼ˆç‰‡æ®µ ${i + 1} æ‘˜è¦å¤±è´¥ï¼Œæˆªå–åŽŸæ–‡ï¼‰\n${chunkMarkdown.slice(0, CHUNK_CHAR_BUDGET)}`)
    }
    source = `${DISTILL_INSTRUCTION}\n\n--- ç½‘é¡µå¯¹è¯ç‰‡æ®µæ‘˜è¦ï¼ˆå…± ${chunks.length} æ®µï¼Œå·²æŒ‰æ®µæ‘˜è¦ï¼‰ ---\n\n${summaries.join('\n\n---\n\n')}`
  }

  const brief = await runDistillCall(llm, target, source, maxTokens)
  if (brief === undefined) return undefined
  return { brief, provider: target.provider, model: target.model }
}

/** Build a user-message surface event carrying the handoff text at a given seq. */
export function transcriptUserMessageEvent(markdown: string, seq: number): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq,
    time: Date.now(),
    // Surface events must declare how they entered the ordered surface; a
    // seeded user prompt appends to the tail.
    surfaceOp: 'append',
    data: {
      id: randomUUID() as MessageId,
      role: 'user',
      content: [{ type: 'text', text: markdown }],
      // dsh 0.2.2 (session format v4) requires a producer-owned source kind.
      source: PRODUCER_SOURCE,
    },
  }
}

/** Build the seed user-message event carrying the handoff text (seq 0). */
export function transcriptSeedEvent(markdown: string): SessionEvent<'user/message'> {
  return transcriptUserMessageEvent(markdown, 0)
}

/**
 * Sanitize a web-chat title into a safe single-line session title (the host
 * session-title service strips control characters and collapses whitespace;
 * mirror that lightly so a transferred title never overflows the fold).
 */
function normalizeSessionTitleText(text: string): string {
  const cleaned = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return Array.from(cleaned).slice(0, 80).join('')
}

/**
 * Build the durable `session/title` event that pins the transferred session's
 * display name to the web chat's title. The `session/title` type is a
 * plugin-merged extension of `SessionEventMap` (from dsh-session-title), so it
 * is not in this package's compiled `SessionEvent` union â€” cast through
 * `unknown`. `source.kind: 'user'` pins the title against auto-regeneration.
 */
function transcriptTitleEvent(title: string, seq: number, time: number): SessionEvent {
  return {
    type: 'session/title',
    seq,
    time,
    data: {
      title: normalizeSessionTitleText(title),
      messageSeqs: [],
      source: { kind: 'user' },
    },
  } as unknown as SessionEvent
}

/** Validate/normalize a workspace directory (must be absolute). */
function normalizeCwd(cwd: string | undefined): string {
  const resolved = cwd === undefined || cwd === '' ? process.cwd() : cwd
  if (!resolved.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(resolved)) {
    throw new Error(`cwd å¿…é¡»æ˜¯ç»å¯¹è·¯å¾„ï¼Œæ”¶åˆ°: ${resolved}`)
  }
  return resolved
}

export interface TransferWorkspaceTarget {
  /** Stable workspace id (from the registry / GUI picker); wins over `path`. */
  workspaceId?: string
  /** Directory path to use as the session cwd (optionally resolves to a workspace). */
  path?: string
}

export interface TransferToSessionInput {
  transcript: WebChatTranscript
  cwd?: string
  /** Target workspace; when set, the session is grouped under it (attached). */
  workspace?: TransferWorkspaceTarget
  /**
   * Existing harness session to CONTINUE instead of creating a new one. When
   * set, the distilled brief (or raw transcript) is appended as a fresh user
   * message to that session rather than seeding a new session.
   */
  targetSessionId?: string
}

/** Resolved transfer destination: the session cwd plus an optional owning workspace. */
export interface ResolvedTransferTarget {
  cwd: string
  workspace?: Workspace
}

/** The result of creating a transferred harness session. */
export interface TransferToSessionResult {
  sessionId: string
  distilled: boolean
  /** True when the session was attached to a workspace; false = ungrouped. */
  attached: boolean
  /** Workspace id the session landed in, when attached. */
  workspaceId?: string
}

/** Access the optional workspace registry without a hard service dependency. */
function workspaceRegistryOf(ctx: Context): WorkspaceRegistry | undefined {
  return ctx.get('workspaceRegistry') as WorkspaceRegistry | undefined
}

/**
 * Resolve the transfer destination. A `workspace.workspaceId` is validated
 * BEFORE the session is persisted so an unknown id fails fast instead of
 * leaving an orphan ungrouped session; `workspace.path` is realpath-canonicalized
 * (an existing directory) and opportunistically resolved to a workspace; with
 * no workspace the existing `cwd` behavior applies unchanged.
 */
async function resolveTransferTarget(ctx: Context, input: TransferToSessionInput): Promise<ResolvedTransferTarget> {
  const registry = workspaceRegistryOf(ctx)
  const target = input.workspace

  if (target?.workspaceId !== undefined && target.workspaceId !== '') {
    if (registry === undefined) {
      throw new Error(`æ— æ³•å½’å…¥å·¥ä½œåŒº ${target.workspaceId}ï¼šå½“å‰éƒ¨ç½²æœªæŒ‚è½½å·¥ä½œåŒºæœåŠ¡`)
    }
    const workspace = registry.get(target.workspaceId as WorkspaceId)
    if (workspace === undefined) {
      throw new Error(`å·¥ä½œåŒº ${target.workspaceId} ä¸å­˜åœ¨æˆ–å·²åˆ é™¤`)
    }
    return { cwd: workspace.path, workspace }
  }

  if (target?.path !== undefined && target.path !== '') {
    let cwd: string
    try {
      cwd = await realpath(target.path)
    } catch {
      throw new Error(`å·¥ä½œåŒºè·¯å¾„ä¸å¯ç”¨ï¼ˆä¸å­˜åœ¨æˆ–ä¸æ˜¯ç›®å½•ï¼‰ï¼š${target.path}`)
    }
    const workspace = registry === undefined ? undefined : await registry.resolveByPath(cwd).catch(() => undefined)
    return { cwd, workspace }
  }

  return { cwd: normalizeCwd(input.cwd) }
}

/**
 * Continue an EXISTING harness session by appending the handoff as a fresh
 * user message â€” the "same task, another web round" resume path. The session's
 * stored log is loaded (which also durably closes any crash-orphaned turn) to
 * learn the next contiguous seq and turn number, then an open turn is appended
 * carrying the message; the resume loop closes the open turn and claims the
 * message as pending input, exactly like a queued user prompt. No new session
 * or header is created, so the target keeps its cwd/title/workspace.
 */
async function appendToExistingSession(ctx: Context, sessionId: string, markdown: string, distilled: boolean): Promise<TransferToSessionResult> {
  const persistence = persistenceOf(ctx)
  if (persistence === undefined) {
    throw new Error('æœªæ‰¾åˆ°ä¼šè¯æŒä¹…åŒ–åŽç«¯ï¼Œæ— æ³•å»¶ç»­å·²æœ‰ä¼šè¯')
  }
  const id = SessionId(sessionId)
  // dsh 0.2.2: persistence returns a per-session handle (open/read/append/close);
  // the service itself no longer exposes load()/append(id, ...).
  const handle = await persistence.open(id, 'write')
  let inspection: Awaited<ReturnType<typeof handle.read>>
  try {
    inspection = await handle.read()
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }

  let nextSeq = 0
  let maxTurn = 0
  for (const event of inspection.events) {
    if (event.seq >= nextSeq) nextSeq = event.seq + 1
    const turn = (event as { data?: { turn?: number } }).data?.turn
    if (typeof turn === 'number' && turn > maxTurn) maxTurn = turn
  }
  const turn = maxTurn + 1
  const now = Date.now()

  // Open a turn + step and enter the user message, leaving both open so the
  // resume path closes them (`turn/end` interrupted) and claims the message.
  const appended: SessionEvent[] = [
    { type: 'turn/start', seq: nextSeq, time: now, data: { turn } },
    { type: 'step/start', seq: nextSeq + 1, time: now, data: { turn, step: 1 } },
    transcriptUserMessageEvent(markdown, nextSeq + 2),
  ]
  try {
    await handle.append(appended)
    await handle.flush()
  } finally {
    await handle.close().catch(() => undefined)
  }

  return { sessionId, distilled, attached: false }
}

/**
 * Create a new COLD harness session seeded with a distilled task brief (or the
 * raw transcript when the user chooses 'raw' / distillation is unavailable),
 * written straight through the session-persistence backend so the GUI lists it
 * and can resume it later (no live-store ownership). When `input.workspace`
 * names a registered workspace, the session's cwd is set to that workspace's
 * canonical path and the session is attached to the workspace's account, so
 * the GUI groups it under that workspace instead of "ungrouped".
 *
 * `mode` is the user's explicit choice; when undefined the plugin config
 * default (`transferDistill`) applies.
 */
export async function transferToHarnessSession(ctx: Context, input: TransferToSessionInput, config: DistillConfig, mode?: TransferMode): Promise<TransferToSessionResult> {
  const rawMarkdown = renderTranscriptMarkdown(input.transcript, { excludeThinking: true })

  const shouldDistill = mode === 'distill' ? true : mode === 'raw' ? false : config.distill
  let seedMarkdown = `${HANDOFF_PREAMBLE}\n\n${rawMarkdown}`
  let distilled = false
  if (shouldDistill) {
    const result = await distillTranscriptToBrief(ctx, input.transcript, config)
    if (result !== undefined) {
      seedMarkdown = `${HANDOFF_PREAMBLE}\n\n${result.brief}\n\n> ï¼ˆå·²ç”± ${result.provider}/${result.model} ä»Žç½‘é¡µå¯¹è¯è’¸é¦ç”Ÿæˆï¼‰`
      distilled = true
    }
  }

  // Continue an existing session instead of creating a new one.
  if (input.targetSessionId !== undefined && input.targetSessionId !== '') {
    return appendToExistingSession(ctx, input.targetSessionId, seedMarkdown, distilled)
  }

  const target = await resolveTransferTarget(ctx, input)
  const id = SessionId(`session-${randomUUID()}`)
  const createdAt = Date.now()
  // dsh 0.2.2 requires isSeeded on a v4 header (unseeded: events are appended after).
  const header = { version: SESSION_FORMAT_VERSION, id, createdAt, cwd: target.cwd, isSeeded: false, delegationDepth: 0 } as unknown as SessionHeader

  // Seed the handoff message, then pin the display name to the web chat's
  // title (seq 1, immediately after the seed) so the GUI list shows the chat
  // title instead of falling back to the cwd basename or the raw session id.
  const seedEvent = transcriptSeedEvent(seedMarkdown)
  const title = normalizeSessionTitleText(input.transcript.title)
  const events: SessionEvent[] = [seedEvent]
  if (title !== '') events.push(transcriptTitleEvent(title, seedEvent.seq + 1, seedEvent.time))

  const persistence = persistenceOf(ctx)
  if (persistence !== undefined) {
    // Cold path: create the stored session, then append the seed + title events.
    // `append`'s contiguous-seq contract starts at 0 for a fresh session,
    // matching the seed event's seq. `session/end-seed` is re-added on resume,
    // so it is not written here.
    const handle = await persistence.create(header)
    try {
      await handle.append(events)
      await handle.flush()
    } finally {
      await handle.close().catch(() => undefined)
    }
  } else {
    // No persistence backend mounted (the deployment has no resume path).
    ctx.sessions.create(id, { meta: { cwd: target.cwd }, seed: events })
  }

  let attached = false
  if (target.workspace !== undefined) {
    try {
      await target.workspace.attachSession(id)
      attached = true
    } catch {
      // Non-fatal: the session is already persisted; it simply stays ungrouped.
      attached = false
    }
  }
  const workspaceId = attached && target.workspace !== undefined ? target.workspace.id : undefined
  return { sessionId: id, distilled, attached, workspaceId }
}

export interface ExportTranscriptInput {
  transcript: WebChatTranscript
  cwd?: string
}

/** Write the transcript markdown into the target directory; returns the path. */
export function exportTranscriptFile(input: ExportTranscriptInput): { filePath: string } {
  const cwd = normalizeCwd(input.cwd)
  const slug = input.transcript.title.replace(/[^\w\u4e00-\u9fa5-]+/g, '-').replace(/-+/g, '-').slice(0, 60) || 'webchat'
  const fileName = `webchat-${slug}-${input.transcript.id.slice(-6)}.md`
  const filePath = join(cwd, fileName)
  mkdirSync(cwd, { recursive: true })
  writeFileSync(filePath, renderTranscriptMarkdown(input.transcript), 'utf8')
  return { filePath: basename(filePath) }
}
