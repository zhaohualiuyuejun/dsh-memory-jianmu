/**
 * lib/handoff.mjs —— 交接卡（handoff card）v1 · 纯逻辑层（v1.1 · D4 · 2026-11-29）
 * ============================================================================
 * 目标：开新对话时，让模型知道「上次说到哪、什么没做完、你明确说过什么」。
 *
 * 为什么**不做自由总结**（设计稿 2026-11-15 §2.2）：
 *   · 总结是二次生成 → 漂移、丢细节、把推测写成事实；
 *   · 无锚点 → 用户说「我没说过」时无法自证；
 *   · 自指污染 → 上一场的助手话被总结成「事实」，下一场再当事实用。
 *
 * 所以本模块只做「结构化装配」：原料是年轮已经抽好、**每条都带逐字锚点**的 claim，
 * 加上还没关闭的 due。零 LLM 调用、零二次生成；没有锚点的条目一律不入卡。
 *
 * 卡的分桶（3–6 行，每行一个锚点）：
 *   ① 上次在做（1 行）        —— 上个会话最近的 event/conclusion/knowledge/fact
 *   ② 未完成 / 待确认（≤3）    —— 状态仍为 open 的 due
 *   ③ 你明确说过（≤2）        —— 上个会话里 speaker=user 的 preference/boundary
 *
 * 时效：TTL 默认 7 天（上次会话超过 7 天就不交接）；只在会话前 1–2 轮注入。
 * 铁律：本文件只做纯计算，不读盘、不写盘、不抛异常（坏输入 → 空卡）。
 */

/** 卡片版本：改装配规则（分桶/行格式/预算）时必须递增，缓存文件靠它失效 */
export const HANDOFF_VERSION = 3

export const HANDOFF_HEADER = '【交接卡：上次会话留下的线索】'
export const HANDOFF_FOOTER = '（以上都是上次会话的线索、不是事实；拿不准就先问一句再动手，别硬接。）'

/** 三个主桶（顺序 = 注入顺序）+ 补位桶 note */
const BUCKETS = Object.freeze(['doing', 'todo', 'decision', 'note'])
const BUCKET_LABEL = Object.freeze({
  doing: '上次在做：',
  todo: '未完成：',
  decision: '你说过：',
  note: '上次提到：',
})
/** 每条 claim 最多取几个字符（标题本身 ≤120 字，进 prompt 还要再压） */
const CLAIM_TITLE_CHARS = 60
/** 锚点后缀最多几个字符（claimId/dueId 都是长 hex，只放前 8 位） */
const ANCHOR_SHORT = 8

const clip = (text, n) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  const cap = Math.max(1, Number(n) || 1)
  return s.length > cap ? `${s.slice(0, cap - 1)}…` : s
}

const pad = (n) => String(n).padStart(2, '0')

/** 本地日期 YYYY-MM-DD（与 dueRecall 同口径，不用 UTC，避免差一天） */
export function ymdOf(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * claim 的锚点列表：服务层（apiClaims）给的是 `anchors`，
 * 直读 claims.jsonl 的原始记录给的是 `derivedFrom`——两种都认。
 */
export function anchorsOf(claim) {
  const a = claim?.anchors || claim?.derivedFrom
  return Array.isArray(a) ? a.filter((x) => x && (x.chunkId || x.quote || x.session)) : []
}

/** claim 的「证据时间」：优先锚点 t（真实消息时间），退回 createdAt */
export function claimTime(claim) {
  const a = anchorsOf(claim)[0] || {}
  const t = Number(a.t)
  if (Number.isFinite(t) && t > 0) return t
  const c = Number(claim?.createdAt)
  return Number.isFinite(c) && c > 0 ? c : 0
}

/** 按锚点 session 分组（保持每组按证据时间升序） */
export function groupBySession(claims) {
  const out = new Map()
  for (const c of Array.isArray(claims) ? claims : []) {
    if (!c) continue
    const a = anchorsOf(c)[0]
    const sid = String(a?.session || '')
    if (!sid) continue // 没有 session 锚点就无法判断「哪个会话」，宁可不入卡
    if (!out.has(sid)) out.set(sid, [])
    out.get(sid).push(c)
  }
  for (const [sid, list] of out) {
    list.sort((x, y) => claimTime(x) - claimTime(y))
    out.set(sid, list)
  }
  return out
}

/** 会话 id 归一化：锚点里是 `session-<uuid>`，会话目录名可能是 `<uuid>` 或 `session-<uuid>`，统一去前缀再比较。 */
export function normalizeSessionId(s) {
  return String(s || '').replace(/^session-/, '')
}

/**
 * 工作区比较键：大小写、分隔符（\\ 与 /）、尾斜杠都不算差异。
 * 盘符在 Windows 不区分大小写，所以统一小写只用于比较，不用于展示。
 */
export function wsKey(p) {
  const s = String(p ?? '').trim()
  if (!s) return ''
  return s.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 是否同一个工作区：任一侧为空 → false（空 ≠ 任意；方案 A 的「宁缺毋滥」） */
export function sameWorkspace(a, b) {
  const x = wsKey(a)
  const y = wsKey(b)
  return Boolean(x) && Boolean(y) && x === y
}

/**
 * 选「上一次会话」：不是当前会话、最近一条证据在 TTL 内、claim 数够多（≥minClaims）的**最新**那个。
 * @param {Set<string>|null} [opts.sessionFilter] 只接受这些会话（已归一化）；null=不过滤。
 *   B 止血（2026-11-29）：交接卡原料必须与当前工作区相同——由调用方按会话目录反查出同工作区会话集传进来。
 * @param {string} [opts.workspace] D5.5 方案 A（2026-11-30）：数据层根治。
 *   传了就只接受 `claim.ws` 与它同工作区的 claim；**没有 ws 的旧 claim 一律不参与**（宁缺毋滥）。
 *   不传 = 不过滤（纯逻辑测试/历史调用保持原行为）。
 * @returns {{ok:boolean, sessionId:string|null, claims:object[], lastAt:number, total:number, code:string, wsFiltered:number}}
 */
export function pickPreviousSession(claims, { currentSessionId = '', ttlDays = 7, minClaims = 3, now = Date.now(), sessionFilter = null, workspace = '' } = {}) {
  const out = { ok: false, sessionId: null, claims: [], lastAt: 0, total: 0, code: 'NO_SESSION', wsFiltered: 0 }
  try {
    const cur = normalizeSessionId(currentSessionId)
    const ttlMs = Math.max(1, Number(ttlDays) || 7) * 24 * 3600 * 1000
    const min = Math.max(1, Number(minClaims) || 1)
    const allowed = sessionFilter instanceof Set ? sessionFilter : null
    // D5.5 方案 A：先在原料层按工作区过滤，再按会话分组
    let pool = Array.isArray(claims) ? claims.filter(Boolean) : []
    if (String(workspace || '').trim()) {
      const keep = []
      for (const c of pool) {
        if (sameWorkspace(c?.ws, workspace)) keep.push(c)
        else out.wsFiltered += 1
      }
      pool = keep
      // 有原料、但全被工作区挡掉 → 说清楚是「没有 ws 标记」，别报成「没有上一次会话」
      if (!pool.length && out.wsFiltered > 0) { out.code = 'NO_WS_CLAIMS'; return out }
    }
    const groups = groupBySession(pool)
    let best = null
    for (const [sid, list] of groups) {
      if (normalizeSessionId(sid) === cur) continue
      if (allowed && !allowed.has(normalizeSessionId(sid))) continue
      if (list.length < min) continue
      const lastAt = claimTime(list[list.length - 1])
      if (!lastAt || Number(now) - lastAt > ttlMs) continue
      if (!best || lastAt > best.lastAt) best = { sessionId: sid, claims: list, lastAt, total: list.length, ok: true, code: 'OK' }
    }
    if (!best) {
      out.code = 'NO_PREV_SESSION'
      return out
    }
    return { ...best, code: 'OK', wsFiltered: out.wsFiltered }
  } catch {
    return out
  }
}

const DOING_KINDS = new Set(['event', 'fact'])
const DOING_FALLBACK_KINDS = new Set(['conclusion', 'knowledge'])
const DECISION_KINDS = new Set(['preference', 'boundary'])

function dueLineFrom(due) {
  if (!due || !due.title) return null
  const a = (Array.isArray(due.anchors) ? due.anchors : [])[0] || {}
  // 铁律：无锚点不入卡。dueId 只是 due 自己的身份，不算「对话里说过」的证据；
  // 必须能指回 claim/chunk（预览里点得开原话）才行。
  const anchorId = String(a.claimId || a.chunkId || '')
  if (!anchorId) return null
  const md = due.dueDate ? String(due.dueDate).slice(5) : ''
  return {
    bucket: 'todo',
    text: `${md ? `${md} ` : ''}${clip(due.title, CLAIM_TITLE_CHARS)}`,
    anchor: {
      kind: 'due', id: String(due.dueId || anchorId), claimId: String(a.claimId || '') || null,
      short: anchorId.slice(0, ANCHOR_SHORT),
      quote: clip(a.quote || '', 60) || null,
    },
  }
}

function claimLineFrom(claim, bucket) {
  const a = anchorsOf(claim)[0]
  if (!a) return null // 无锚点不入卡
  const anchorId = String(claim.claimId || a.chunkId || a.session || '')
  if (!anchorId) return null
  const time = claimTime(claim)
  return {
    bucket,
    text: clip(claim.title || claim.body || '', CLAIM_TITLE_CHARS),
    anchor: {
      kind: 'claim',
      id: String(claim.claimId || ''),
      short: anchorId.slice(0, ANCHOR_SHORT),
      session: String(a.session || '') || null,
      seq: Number.isFinite(Number(a.seq)) ? Number(a.seq) : null,
      at: time ? new Date(time).toISOString() : null,
      quote: clip(a.quote || '', 60) || null,
    },
  }
}

/**
 * 装配交接卡（纯函数）。
 * @param {object} p
 * @param {object[]} p.claims     上一次会话的 claims（**按证据时间升序**最好；内部会再排一次）
 * @param {object[]} p.dueItems   状态仍为 open 的 due
 * @param {string}   p.prevSession
 * @param {number}   p.maxLines   3–6
 * @returns {{version:number, prevSession:string, lastAt:number, lines:object[], chars:number}}
 */
export function buildHandoffCard({ claims = [], dueItems = [], prevSession = '', maxLines = 6, now = Date.now() } = {}) {
  const card = { version: HANDOFF_VERSION, prevSession: String(prevSession || ''), lastAt: 0, generatedAt: Number(now) || Date.now(), lines: [] }
  try {
    const cap = Math.min(6, Math.max(3, Number(maxLines) || 6))
    const list = (Array.isArray(claims) ? claims : []).filter(Boolean).slice().sort((a, b) => claimTime(a) - claimTime(b))
    if (list.length) card.lastAt = claimTime(list[list.length - 1])

    // ① 上次在做：最近的「事/事实」1 条；没有再退到结论/知识，最后才用最后一条。
    //    （「上次在做」要的是动作，不是教训：「搜索结果会漂移」这种结论放 ④ 更合适）
    const tail = list.slice().reverse()
    const doingClaim = tail.find((c) => DOING_KINDS.has(String(c.kind || '')))
      || tail.find((c) => DOING_FALLBACK_KINDS.has(String(c.kind || '')))
      || tail[0]
    if (doingClaim) {
      const line = claimLineFrom(doingClaim, 'doing')
      if (line && line.text) card.lines.push(line)
    }

    // ② 未完成/待确认：open 状态的 due（按到期日近的优先）
    const dues = (Array.isArray(dueItems) ? dueItems : [])
      .filter((d) => d && String(d.status || 'open') === 'open')
      .slice()
      .sort((a, b) => String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999'))
        || (Number(b.confidence) || 0) - (Number(a.confidence) || 0))
    for (const d of dues) {
      if (card.lines.filter((l) => l.bucket === 'todo').length >= 3) break
      if (card.lines.length >= cap) break
      const line = dueLineFrom(d)
      if (line) card.lines.push(line)
    }

    // ③ 你明确说过：上个会话里 user 的 preference/boundary（最近的优先）
    const decisions = tail.filter((c) => String(c.speaker || '') === 'user' && DECISION_KINDS.has(String(c.kind || '')))
    for (const c of decisions) {
      if (card.lines.filter((l) => l.bucket === 'decision').length >= 2) break
      if (card.lines.length >= cap) break
      const line = claimLineFrom(c, 'decision')
      if (line && line.text) card.lines.push(line)
    }

    // ④ 补位：上面三桶凑不满 3 行时，用同一会话里其余「结论/知识/边界/事件」补到 3–6 行。
    //    理由（2026-11-29 真机）：真实上一个会话经常全是 assistant 的结论与事实，
    //    只按 ①②③ 装会得到 1 行卡，等于没交接；这些 claim 本身已带逐字锚点，补位不引入漂移。
    //    排序：conclusion > knowledge > boundary > 其它，同档内取最近的。
    //    补位只补到「最低 3 行」：主桶已经够 3 行就一条都不加（不为凑字数灌噪音）。
    if (card.lines.length < Math.min(3, cap)) {
      const used = new Set(card.lines.map((l) => l.anchor?.id).filter(Boolean))
      const rank = { conclusion: 0, knowledge: 1, boundary: 2, event: 3, fact: 4 }
      const need = Math.min(3, cap)
      const pool = list
        .filter((c) => !used.has(String(c.claimId || '')))
        .slice()
        .sort((a, b) => (rank[String(a.kind || '')] ?? 9) - (rank[String(b.kind || '')] ?? 9)
          || claimTime(b) - claimTime(a))
      for (const c of pool) {
        if (card.lines.length >= need) break
        if (card.lines.filter((l) => l.bucket === 'note').length >= 3) break
        // doing 用过的 claim 不再重复（按 id + 文本双保险）
        if (card.lines.some((l) => l.anchor?.id && l.anchor.id === String(c.claimId || ''))) continue
        const line = claimLineFrom(c, 'note')
        if (line && line.text && !card.lines.some((l) => l.text === line.text)) card.lines.push(line)
      }
    }

    // 只保留 3–6 行（去重同文本）
    const seen = new Set()
    card.lines = card.lines.filter((l) => {
      const k = `${l.bucket}|${l.text}`
      if (!l.text || seen.has(k)) return false
      seen.add(k)
      return true
    }).slice(0, cap)
    card.chars = renderHandoffBlock(card, { maxChars: 100000 }).length
    return card
  } catch {
    return card
  }
}

/** 一行渲染：`- 上次在做：xxx 〔#abcd1234〕` */
export function renderHandoffLine(line) {
  if (!line || !line.text) return ''
  const label = BUCKET_LABEL[line.bucket] || ''
  const short = line.anchor?.short ? `〔#${line.anchor.short}〕` : ''
  return `- ${label}${line.text}${short}`
}

/**
 * 渲染注入块（含头尾）；放不下整行就跳过，绝不截半行。
 * @returns {string} 空卡 → ''
 */
export function renderHandoffBlock(card, { maxChars = 400 } = {}) {
  const lines = Array.isArray(card?.lines) ? card.lines : []
  if (!lines.length) return ''
  const budget = Math.max(1, Number(maxChars) || 400)
  const rows = []
  let used = HANDOFF_HEADER.length + 1
  for (const line of lines) {
    const text = renderHandoffLine(line)
    if (!text) continue
    // 头部 + 本行 + 尾部（尾部只在至少有一行时才加，先预留）
    if (used + text.length + 1 + HANDOFF_FOOTER.length + 1 > budget) continue
    rows.push(text)
    used += text.length + 1
  }
  if (!rows.length) return ''
  return [HANDOFF_HEADER, ...rows, HANDOFF_FOOTER].join('\n')
}

/** FNV-1a：只在缓存文件里做「会话有没有新 claim」的廉价指纹 */
export function fingerprintIds(claims) {
  let h = 0x811c9dc5
  const s = (Array.isArray(claims) ? claims : []).map((c) => String(c?.claimId || '')).join(',')
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

/**
 * 会话级状态机（交接卡专用）：
 *   每个 agent/inbox/claimed = 一「轮」。beginTurn 计数；只有前 maxTurns 轮允许注入；
 *   预取只在第 1 轮做一次（不重复花钱/不重复读盘）。
 */
export function createHandoffState({ getTtlMs = () => 2 * 3600 * 1000, getMaxTurns = () => 2, maxSessions = 128 } = {}) {
  const states = new Map()
  const get = (sid, create = false) => {
    if (!sid) return null
    let s = states.get(sid)
    if (!s && create) {
      s = { turns: 0, status: 'idle', block: '', blockAt: 0, pending: null, waited: false, meta: null, fetchedAt: 0 }
      states.set(sid, s)
      if (states.size > maxSessions) states.delete(states.keys().next().value)
    }
    return s || null
  }
  return {
    /** 新回合：turn 从 1 开始（宿主同一回合可能多次 claimed，由调用方用 turn 字段去重） */
    beginTurn(sid, { turn = null } = {}) {
      const s = get(sid, true)
      if (!s) return { ok: false, code: 'NO_SESSION' }
      const t = Number(turn)
      s.turns = Number.isFinite(t) && t > 0 ? Math.max(s.turns, t) : s.turns + 1
      return { ok: true, turn: s.turns }
    },
    turnOf(sid) { return get(sid)?.turns || 0 },
    /** 只在第 1 轮预取；返回 false 表示本轮不用做 */
    shouldFetch(sid) {
      const s = get(sid)
      if (!s) return false
      if (s.turns > Math.max(1, Number(getMaxTurns()) || 2)) return false
      return s.turns === 1 && s.fetchedAt === 0
    },
    attach(sid, promise) {
      const s = get(sid)
      if (!s) return false
      s.pending = promise
      s.fetchedAt = Date.now()
      s.waited = false
      return true
    },
    resolve(sid, { block = '', meta = null, code = null } = {}) {
      const s = get(sid)
      if (!s || s.status === 'done') return false
      s.pending = null
      s.block = String(block || '')
      s.blockAt = Date.now()
      s.meta = { ...(meta || {}), code }
      s.status = s.block ? 'ready' : 'miss'
      return true
    },
    async waitFor(sid, maxWaitMs = 0) {
      const s = get(sid)
      if (!s || !s.pending || s.waited) return false
      const ms = Math.max(0, Number(maxWaitMs) || 0)
      if (!ms) return false
      s.waited = true
      const p = s.pending
      await Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))])
      return true
    },
    /** 取本回合要注入的块：只在会话前 maxTurns 轮、且未过 TTL 才给；同一块每轮都给（它就是上下文） */
    render(sid, now = Date.now()) {
      const s = get(sid)
      if (!s || s.status !== 'ready' || !s.block) return ''
      if (s.turns > Math.max(1, Number(getMaxTurns()) || 2)) return ''
      if (now - s.blockAt > Math.max(1, Number(getTtlMs()) || 120000)) {
        s.status = 'expired'
        s.block = ''
        return ''
      }
      return s.block
    },
    cancel(sid) {
      const s = get(sid)
      if (s) { s.status = 'idle'; s.block = ''; s.pending = null }
    },
    dispose(sid) { states.delete(sid) },
    peek(sid) {
      const s = get(sid)
      if (!s) return null
      return { turns: s.turns, status: s.status, blockChars: s.block.length, meta: s.meta, fetchedAt: s.fetchedAt }
    },
    size() { return states.size },
  }
}

/** 观测行：只有元数据（不写卡片正文，避免把上次会话内容落进日志） */
export function renderHandoffLogRow({ sid = null, outcome = 'unknown', turn = null, n = null, chars = null, prevSession = null, ms = null, cache = null, reason = null, personaId = null } = {}) {
  return {
    t: Date.now(),
    source: 'handoff',
    sid: sid ? String(sid).slice(-12) : null,
    turn: Number.isFinite(Number(turn)) ? Number(turn) : null,
    outcome: String(outcome || 'unknown'),
    n: Number.isFinite(Number(n)) ? Number(n) : null,
    chars: Number.isFinite(Number(chars)) ? Number(chars) : null,
    prev: prevSession ? String(prevSession).slice(-12) : null,
    cache: cache || null,
    ms: Number.isFinite(Number(ms)) ? Number(ms) : null,
    ...(reason ? { reason: String(reason).slice(0, 200) } : {}),
    ...(personaId ? { personaId: String(personaId) } : {}),
  }
}

/** 卡片缓存文件的结构（落盘只是为了「同一上次会话的新开对话能命中缓存」） */
export function handoffCacheRecord({ personaId, card, claims = [], ttlDays = 7 }) {
  return {
    version: HANDOFF_VERSION,
    personaId: String(personaId || ''),
    prevSession: String(card?.prevSession || ''),
    generatedAt: Number(card?.generatedAt) || Date.now(),
    ttlDays: Math.max(1, Number(ttlDays) || 7),
    lastAt: Number(card?.lastAt) || 0,
    claimsFingerprint: fingerprintIds(claims),
    claims: Array.isArray(claims) ? claims.length : 0,
    lines: Array.isArray(card?.lines) ? card.lines : [],
    block: String(card?.block || ''),
  }
}

/**
 * 判断缓存文件还能不能用（纯函数，不读盘）：
 *   · 版本一致 · 同一个上次会话 · 未过 TTL · claims 指纹一致（否则上次会话又说了新话，要重算）
 */
export function cacheUsable(record, { personaId, prevSession, claimsFingerprint, ttlDays = 7, now = Date.now(), minLines = 1 } = {}) {
  if (!record || typeof record !== 'object') return { ok: false, code: 'NO_CACHE' }
  if (Number(record.version) !== HANDOFF_VERSION) return { ok: false, code: 'STALE_VERSION' }
  if (personaId && String(record.personaId || '') !== String(personaId)) return { ok: false, code: 'OTHER_PERSONA' }
  if (!record.prevSession || String(record.prevSession) !== String(prevSession || '')) return { ok: false, code: 'OTHER_SESSION' }
  if (!String(record.block || '').trim()) return { ok: false, code: 'EMPTY_BLOCK' }
  if (!Array.isArray(record.lines) || record.lines.length < Number(minLines || 1)) return { ok: false, code: 'EMPTY_LINES' }
  const ttlMs = Math.max(1, Number(ttlDays) || 7) * 24 * 3600 * 1000
  if (Number(now) - Number(record.generatedAt || 0) > ttlMs) return { ok: false, code: 'TTL_EXPIRED' }
  if (String(record.claimsFingerprint || '') !== String(claimsFingerprint || '')) return { ok: false, code: 'CLAIMS_CHANGED' }
  return { ok: true, code: 'HIT' }
}
