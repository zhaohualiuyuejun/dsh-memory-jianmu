/**
 * lib/topic-index.mjs —— 主题描述向量索引（E2/E3，2026-11-26）
 *
 * 目标：**不把 128 行主题索引注入每一轮**，改成「提哪方面就查哪方面」。
 *
 * 设计要点（都有对应教训）：
 *   · 只嵌 key+title+summary（约 60–100 字/条），不嵌正文：
 *     正文 1.5MB 全量重嵌要 40–60 分钟（memsearch 的血泪），描述层一次批量请求就够。
 *   · **增量**：每条按内容 sha256 记 hash，只嵌新增/变更的条目；新增 1 个 topic = 1 条。
 *   · **词法兜底**：嵌入服务不可用（断网/限流/没 Key）时退回本地 bigram 打分，零网络零延迟。
 *     2026-10-27 实测：路径/专名类，词法比向量更准，所以这不是残废方案。
 *   · 任何失败都只返回 {ok:false}，**绝不抛给注入热路径**。
 *
 * 存储：<dataRoot>/persona/topic-index/<scope>.json（原子写）
 * 向量：Float32 → base64；L2 归一化后 cosine = 点积。
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { dshHome } from './paths.mjs'
import { listTopicsInScope, safeMemoryName } from './soulmd.mjs'
import { ensureDir, writeJsonAtomic, readJson } from './fsatomic.mjs'

const DEFAULT_BASE = 'https://api.siliconflow.cn/v1'
export const DEFAULT_MODEL = 'Qwen/Qwen3-Embedding-8B'
export const DEFAULT_DIM = 4096
const INDEX_VERSION = 1
const CHECK_TTL_MS = 60 * 1000
const DIRTY_TTL_MS = 5 * 1000

/** 内存缓存：file → {mtimeMs, size, index} */
const fileCache = new Map()
/** 查询向量缓存：同一句话 10 分钟内复用（防重试/连发重复花嵌入） */
const queryCache = new Map()
/** 每个 scope 的构建中的 promise，避免并发重复嵌 */
const building = new Map()
/** 最近一次「检查新鲜度」时间 */
const checkedAt = new Map()
/** memory_append 后标记脏，5 秒内必刷 */
const dirtyAt = new Map()

// ── 嵌入配置（复用寻枝的 Key，和根藏 auto-ingest 同口径）──────────────────
export function loadEmbeddingConfig() {
  const file = join(dshHome(), 'session-recall', 'config.json')
  if (existsSync(file)) {
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'))
      const key = typeof j?.apiKey === 'string' ? j.apiKey.trim() : ''
      if (key) {
        return {
          ok: true,
          apiKey: key,
          apiBase: (typeof j?.apiBase === 'string' && j.apiBase.trim()) || DEFAULT_BASE,
          source: 'session-recall-config',
          file,
        }
      }
    } catch { /* 配置坏了 = 未配置 */ }
  }
  return { ok: false, code: 'EMBEDDING_NOT_CONFIGURED', apiBase: DEFAULT_BASE, file }
}

function norm(v) {
  let n = 0
  for (let i = 0; i < v.length; i++) n += v[i] * v[i]
  n = Math.sqrt(n) || 1
  const out = new Float32Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n
  return out
}

function b64Of(f32) {
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString('base64')
}
function f32Of(b64) {
  const buf = Buffer.from(String(b64 || ''), 'base64')
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4))
}

/** 批量嵌入；任何一块失败就整体失败（不写半截索引） */
export async function embedTexts(texts, cfg, { model = DEFAULT_MODEL, batch = 16, timeoutMs = 15000 } = {}) {
  if (!cfg?.ok) throw new Error(cfg?.code || 'EMBEDDING_NOT_CONFIGURED')
  const endpoint = `${String(cfg.apiBase || DEFAULT_BASE).replace(/\/+$/, '')}/embeddings`
  const out = []
  for (let i = 0; i < texts.length; i += batch) {
    const part = texts.slice(i, i + batch)
    let lastErr = null
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const ac = new AbortController()
        const t = setTimeout(() => ac.abort(), timeoutMs)
        let res
        try {
          res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
            body: JSON.stringify({ model, input: part.map((s) => String(s || '').slice(0, 8000)) }),
            signal: ac.signal,
          })
        } finally { clearTimeout(t) }
        if (!res.ok) {
          const text = await res.text().catch(() => '')
          const err = new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`)
          err.status = res.status
          throw err
        }
        const j = await res.json()
        const data = Array.isArray(j?.data) ? j.data : []
        if (data.length !== part.length) throw new Error(`embedding 数量不符：期望 ${part.length}，得 ${data.length}`)
        const rows = data.slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
        for (const row of rows) {
          const arr = Array.isArray(row?.embedding) ? row.embedding : null
          if (!arr || !arr.length) throw new Error('embedding 为空')
          out.push(norm(Float32Array.from(arr)))
        }
        lastErr = null
        break
      } catch (e) {
        lastErr = e
        const retryable = !e.status || e.status === 429 || e.status >= 500
        if (!retryable || attempt === 3) throw e
        await new Promise((r) => setTimeout(r, 700 * attempt))
      }
    }
    if (lastErr) throw lastErr
  }
  return out
}

const hashOf = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex').slice(0, 16)
const textOf = (t) => [t.key, t.title, t.summary].filter(Boolean).join('\n')

export function indexPath(dataRoot, scope) {
  return join(dataRoot, 'persona', 'topic-index', `${safeMemoryName(scope, 'global')}.json`)
}

/** 读索引（带 mtime/size 缓存） */
export function loadIndex(file) {
  try {
    const st = statSync(file)
    const hit = fileCache.get(file)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.index
    const j = JSON.parse(readFileSync(file, 'utf8'))
    const index = {
      model: j.model || DEFAULT_MODEL,
      dim: Number(j.dim) || DEFAULT_DIM,
      builtAt: Number(j.builtAt) || 0,
      entries: Array.isArray(j.entries) ? j.entries : [],
    }
    for (const e of index.entries) e.v = f32Of(e.v)
    fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, index })
    return index
  } catch { return null }
}

/** topics 目录最大 mtime：内容改动不改变父目录 mtime，所以逐个 stat */
function topicsMtime(memoryRoot, scope) {
  const dir = join(memoryRoot, safeMemoryName(scope, 'global'), 'topics')
  let max = 0
  try {
    for (const name of readdirSync(dir)) {
      if (!name.toLowerCase().endsWith('.md')) continue
      try { max = Math.max(max, statSync(join(dir, name)).mtimeMs) } catch { /* 刚被删 */ }
    }
  } catch { /* 没有 topics 目录 */ }
  return max
}

/**
 * 建/刷索引：只嵌 hash 变了的条目。
 * @returns {{ok:boolean, code?:string, file?:string, entries?:number, embedded?:number, reused?:number, ms?:number}}
 */
export async function refreshTopicIndex({ dataRoot, memoryRoot, scope, cfg = null, force = false }) {
  const key = `${dataRoot}\0${scope}`
  if (building.has(key)) return building.get(key)
  const job = (async () => {
    const t0 = Date.now()
    const embCfg = cfg && cfg.ok ? cfg : loadEmbeddingConfig()
    if (!embCfg.ok) return { ok: false, code: 'EMBEDDING_NOT_CONFIGURED', ms: Date.now() - t0 }
    const file = indexPath(dataRoot, scope)
    const old = loadIndex(file)
    const topics = listTopicsInScope(scope, memoryRoot)
    if (!topics.length) return { ok: false, code: 'NO_TOPICS', ms: Date.now() - t0 }

    const oldByKey = new Map((old?.entries || []).map((e) => [e.key, e]))
    const sameModel = old && old.model === DEFAULT_MODEL
    const entries = []
    const pending = []
    let reused = 0
    for (const t of topics) {
      const hash = hashOf(textOf(t))
      const prev = oldByKey.get(t.key)
      if (!force && sameModel && prev && prev.hash === hash && prev.v) {
        entries.push({ key: t.key, title: t.title, summary: t.summary, hash, v: prev.v })
        reused += 1
      } else {
        const row = { key: t.key, title: t.title, summary: t.summary, hash }
        entries.push(row)
        pending.push(row)
      }
    }
    if (pending.length) {
      const vecs = await embedTexts(pending.map(textOf), embCfg)
      pending.forEach((row, i) => { row.v = vecs[i] })
    }
    const payload = {
      v: INDEX_VERSION,
      model: DEFAULT_MODEL,
      dim: DEFAULT_DIM,
      builtAt: Date.now(),
      scope: String(scope),
      srcMaxMtime: topicsMtime(memoryRoot, scope),
      entries: entries.map((e) => ({
        key: e.key, title: e.title, summary: e.summary, hash: e.hash, v: b64Of(e.v),
      })),
    }
    await ensureDir(join(dataRoot, 'persona', 'topic-index'))
    await writeJsonAtomic(file, payload)
    fileCache.delete(file)
    dirtyAt.delete(scope)
    checkedAt.set(key, Date.now())
    return { ok: true, file, entries: entries.length, embedded: pending.length, reused, ms: Date.now() - t0 }
  })().catch((e) => ({ ok: false, code: 'BUILD_FAILED', reason: String(e?.message || e).slice(0, 200) }))
  building.set(key, job)
  try { return await job } finally { building.delete(key) }
}

/** 标记该 scope 有新写入（memory_append 后调用），5 秒内允许刷新 */
export function markDirty(scope) {
  dirtyAt.set(String(scope || ''), Date.now())
}

/** 启动时后台预热（不阻塞挂载） */
export function warmup({ dataRoot, memoryRoot, scopes = [], log = () => {} }) {
  const cfg = loadEmbeddingConfig()
  if (!cfg.ok) { log(`主题向量索引跳过：${cfg.code}（词法兜底仍可用）`); return }
  for (const scope of scopes) {
    refreshTopicIndex({ dataRoot, memoryRoot, scope, cfg })
      .then((r) => {
        if (r.ok) log(`主题向量索引就绪：${scope} ${r.entries} 条（新嵌 ${r.embedded} / 复用 ${r.reused}，${r.ms}ms）`)
        else log(`主题向量索引未就绪：${scope} ${r.code || ''} ${r.reason || ''}`)
      })
      .catch(() => {})
  }
}

/**
 * 语义检索：一次 query 嵌入 + 本地余弦。
 * 索引不在/过期 → 同步刷新（首次最多几秒；调用方给死线）。
 * @returns {{ok:boolean, code?:string, hits?:object[], ms?:number, built?:object}}
 */
export async function searchTopicsSemantic({ dataRoot, memoryRoot, scope, query, topN = 3, minScore = 0.5, timeoutMs = 5000 }) {
  const t0 = Date.now()
  const q = String(query || '').trim()
  if (!q) return { ok: false, code: 'EMPTY_QUERY', ms: 0 }
  const cfg = loadEmbeddingConfig()
  if (!cfg.ok) return { ok: false, code: cfg.code || 'EMBEDDING_NOT_CONFIGURED', ms: 0 }
  const file = indexPath(dataRoot, scope)
  const key = `${dataRoot}\0${scope}`
  let index = loadIndex(file)
  const now = Date.now()
  const dirty = dirtyAt.has(String(scope)) && now - dirtyAt.get(String(scope)) > DIRTY_TTL_MS
  const stale = !index || dirty
    || (now - (checkedAt.get(key) || 0) > CHECK_TTL_MS && topicsMtime(memoryRoot, scope) > (index?.builtAt || 0))
  let built = null
  if (stale) {
    built = await Promise.race([
      refreshTopicIndex({ dataRoot, memoryRoot, scope, cfg }),
      new Promise((r) => { const t = setTimeout(() => r({ ok: false, code: 'BUILD_TIMEOUT' }), Math.max(1500, timeoutMs)); if (t?.unref) t.unref() }),
    ])
    if (!built.ok) {
      const still = loadIndex(file)
      if (!still) return { ok: false, code: built.code || 'NO_INDEX', ms: Date.now() - t0 }
      index = still
    } else {
      checkedAt.set(key, Date.now())
      index = loadIndex(file)
    }
  }
  if (!index || !index.entries.length) return { ok: false, code: 'NO_INDEX', ms: Date.now() - t0 }
  let qv
  try {
    // 同一句话短时间重复问（重试/连发）不重复花嵌入：LRU 64 条 / 10 分钟
    const cached = queryCache.get(q)
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
      qv = cached.vec
      queryCache.delete(q)
      queryCache.set(q, cached)
    } else {
      qv = (await embedTexts([q], cfg, { timeoutMs }))[0]
      queryCache.set(q, { vec: qv, at: Date.now() })
      while (queryCache.size > 64) queryCache.delete(queryCache.keys().next().value)
    }
  } catch (e) {
    return { ok: false, code: 'EMBED_FAILED', reason: String(e?.message || e).slice(0, 160), ms: Date.now() - t0 }
  }
  const scored = []
  for (const e of index.entries) {
    let s = 0
    const v = e.v
    if (!v || v.length !== qv.length) continue
    for (let i = 0; i < v.length; i++) s += v[i] * qv[i]
    scored.push({ key: e.key, title: e.title, summary: e.summary, score: Math.round(s * 1000) / 1000 })
  }
  scored.sort((a, b) => b.score - a.score)
  const hits = scored.filter((h) => h.score >= Number(minScore)).slice(0, Math.max(1, Number(topN) || 3))
  return { ok: true, hits, ms: Date.now() - t0, built, scoredTotal: scored.length }
}

// ── 词法兜底：中文 bigram + 英文词；零网络 ────────────────────────────────
function tokensOf(query) {
  const s = String(query || '').toLowerCase()
  const out = new Set()
  for (const w of s.match(/[a-z0-9_.\\/-]{2,}/g) || []) out.add(w)
  for (const run of s.match(/[\u4e00-\u9fff]+/g) || []) {
    if (run.length === 1) out.add(run)
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2))
  }
  return [...out]
}

/**
 * 本地词法排序。
 * @param {Array<{key,title,summary,archived?}>} topics
 * @param {string} query
 * @param {{limit?:number, bodyOf?:(topic)=>string, includeArchived?:boolean}} opts
 */
export function lexicalRank(topics, query, { limit = 8, bodyOf = null, includeArchived = true } = {}) {
  const q = String(query || '').trim().toLowerCase()
  const toks = tokensOf(q)
  const out = []
  for (const t of topics) {
    if (!includeArchived && t.archived) continue
    const key = String(t.key || '').toLowerCase()
    const title = String(t.title || '').toLowerCase()
    const summary = String(t.summary || '').toLowerCase()
    const body = bodyOf ? String(bodyOf(t) || '').toLowerCase().slice(0, 4000) : ''
    let score = 0
    if (q && (key.includes(q) || title.includes(q) || summary.includes(q))) score += 20
    for (const tok of toks) {
      if (key.includes(tok)) score += 5
      if (title.includes(tok)) score += 3
      if (summary.includes(tok)) score += 2
      if (body.includes(tok)) score += 1
    }
    if (score > 0) out.push({ key: t.key, title: t.title, summary: t.summary, archived: Boolean(t.archived), score })
  }
  out.sort((a, b) => b.score - a.score || String(a.key).localeCompare(String(b.key), 'en'))
  return out.slice(0, Math.max(1, Number(limit) || 8))
}

const clip = (s, n) => {
  const v = String(s ?? '').replace(/\s+/g, ' ').trim()
  return v.length <= n ? v : v.slice(0, Math.max(1, n - 1)) + '…'
}

/** 渲染自动预取块（**总长度**不超过 maxChars；行内摘要按预算裁剪，保证至少能出 1 条） */
export function renderTopicPrefetch(hits, { maxChars = 150, minScore = 0.5 } = {}) {
  const HEADER = '【可能相关的记忆主题（自动预取，仅供参考；用 jianmu_persona_memory_read 读全文）】'
  const FOOTER = '（与当前问题无关就忽略，别主动提起。）'
  const cap = Math.max(60, Number(maxChars) || 150)
  const overhead = HEADER.length + 1 + FOOTER.length + 1
  const rowCap = Math.max(30, cap - overhead)
  const rows = []
  let chars = 0
  for (const h of hits || []) {
    if (!h || !h.key) continue
    if (Number(h.score) < Number(minScore)) continue
    const room = rowCap - chars
    if (room < 24) break
    const titleRoom = Math.min(18, Math.max(0, room - String(h.key).length - 4))
    const title = h.title && h.title !== h.key ? clip(h.title, titleRoom) : ''
    let line = `- \`${h.key}\`${title ? ` — ${title}` : ''}`
    const bodyRoom = room - line.length - 1
    if (bodyRoom >= 8 && h.summary && h.summary !== h.title) line += `：${clip(h.summary, bodyRoom)}`
    if (line.length > room) line = clip(line, room)
    rows.push(line)
    chars += line.length + 1
  }
  if (!rows.length) return ''
  return [HEADER, ...rows, FOOTER].join('\n')
}
