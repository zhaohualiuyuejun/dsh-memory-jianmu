/**
 * lib/due.mjs —— 主动提醒（due）· store + 状态机（年轮子域，v1）
 * =====================================================================
 * 设计依据：plans/2026-11-14-主动提醒-跨层设计.md
 *   §4 抽取输出 / §15 owner 契约 / §5.1 候选查询 / §5.2 G0/G1 闸门
 *
 * 数据：<dataRoot>/year/<personaId>/due/due.jsonl（append-only，latest-wins）
 *
 * 铁律：
 *  - 只写 year/<personaId>/due/；不跨人格、不写根藏、不改 claims schema。
 *  - 没有 dueDate、没有 owner 的记录**整条拒收**（fail-closed，§15）。
 *  - 状态只由显式语句 / 手工改；不自动推断 done。
 *  - 物理删除 = 无；状态变更用 append 覆盖（latest-wins）。
 */
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { ensureDir, readJsonl, appendJsonl } from './fsatomic.mjs'
import { acquireLock } from './lock.mjs'
import { yearDir, assertSafePersonaId } from './paths.mjs'
import { YearError, CODES } from './errors.mjs'

export const DUE_KINDS = ['commit', 'appointment', 'borrow_return', 'deadline', 'renewal']
export const DUE_OWNERS = ['user', 'assistant', 'unknown']
export const DUE_STATUSES = ['open', 'acknowledged', 'done', 'canceled', 'snoozed']

// ── 路径 ────────────────────────────────────────────────────────────────
export function dueDir(dataRoot, personaId) {
  return join(yearDir(dataRoot, personaId), 'due')
}
export function dueFile(dataRoot, personaId) {
  return join(dueDir(dataRoot, personaId), 'due.jsonl')
}

// ── 纯函数：标题归一 / dueId / 折叠 ──────────────────────────────────────
export function normalizeTitle(s) {
  return String(s || '').toLowerCase()
    .replace(/[\s，。！？、；：""''（）()\[\]【】《》,.!?;:'"\-—…·]+/g, '')
}

/** dueId = hash(归一标题 + 日级日期)；同日同标题 = 同一件事 */
export function makeDueId(record) {
  const key = `${normalizeTitle(record.title)}|${String(record.dueDate || '')}`
  return 'due_' + createHash('sha256').update(key).digest('hex').slice(0, 16)
}

function dedupeAnchors(list) {
  const out = []
  const seen = new Set()
  for (const a of list || []) {
    if (!a || typeof a !== 'object') continue
    const k = JSON.stringify([a.claimId ?? '', a.quote ?? '', a.turn ?? ''])
    if (seen.has(k)) continue
    seen.add(k)
    out.push(a)
  }
  return out
}

/**
 * 把 append-only 事件行折叠成当前视图。
 *   create: 带完整 due；同 dueId 再 create → latest-wins（anchors 去重累加）
 *   state : 改 status（note / snoozedUntil 可选）
 *   remind: 记 lastRemindedAt / remindCount（注入层用）
 */
export function foldDue(rows) {
  const map = new Map()
  for (const r of rows || []) {
    if (!r || typeof r !== 'object') continue
    if (r.op === 'create' && r.due && r.due.dueId) {
      const prev = map.get(r.due.dueId)
      map.set(r.due.dueId, {
        ...prev,
        ...r.due,
        anchors: dedupeAnchors([...(prev?.anchors || []), ...(r.due.anchors || [])]),
        createdAt: prev?.createdAt || r.due.createdAt || r.at,
        updatedAt: r.at || r.due.updatedAt,
      })
    } else if (r.op === 'state' && r.dueId) {
      const prev = map.get(r.dueId)
      if (!prev) continue
      map.set(r.dueId, {
        ...prev,
        status: r.status,
        updatedAt: r.at || prev.updatedAt,
        ...(r.note ? { lastNote: String(r.note).slice(0, 300) } : {}),
        ...(r.snoozedUntil ? { snoozedUntil: r.snoozedUntil } : {}),
      })
    } else if (r.op === 'remind' && r.dueId) {
      const prev = map.get(r.dueId)
      if (!prev) continue
      map.set(r.dueId, {
        ...prev,
        lastRemindedAt: r.at,
        remindCount: Number(prev.remindCount || 0) + 1,
      })
    }
  }
  return [...map.values()]
}

// ── 校验 ────────────────────────────────────────────────────────────────
function validateRecord(rec) {
  if (!rec || typeof rec !== 'object') return '不是对象'
  if (!rec.title || !String(rec.title).trim()) return '缺 title'
  if (!rec.dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(rec.dueDate))) return '缺合法 dueDate（YYYY-MM-DD）'
  if (!DUE_OWNERS.includes(rec.owner)) return '缺 owner 或 owner 非法（fail-closed，§15）'
  if (!DUE_KINDS.includes(rec.kind)) return 'kind 非法'
  const c = Number(rec.confidence ?? 0.6)
  if (!(c >= 0 && c <= 1)) return 'confidence 越界'
  return null
}

// ── 读 ──────────────────────────────────────────────────────────────────
export async function readDueEvents(dataRoot, personaId) {
  assertSafePersonaId(personaId)
  return readJsonl(dueFile(dataRoot, personaId))
}

/**
 * 列出当前视图。
 * @param {object} o
 * @param {string} [o.status]        只看某状态（open/done/…）
 * @param {string} [o.dueDateFrom]   YYYY-MM-DD，含
 * @param {string} [o.dueDateTo]     YYYY-MM-DD，含
 * @param {number} [o.limit=50]
 * @param {boolean} [o.includeAll=false] 不筛（调试/统计用）
 */
export async function listDue({ dataRoot, personaId, status, dueDateFrom, dueDateTo, limit = 50, includeAll = false }) {
  assertSafePersonaId(personaId)
  const r = await readJsonl(dueFile(dataRoot, personaId))
  let items = foldDue(r.rows)
  const total = items.length
  if (!includeAll) {
    if (status) items = items.filter((d) => d.status === status)
    if (dueDateFrom) items = items.filter((d) => d.dueDate && d.dueDate >= dueDateFrom)
    if (dueDateTo) items = items.filter((d) => d.dueDate && d.dueDate <= dueDateTo)
  }
  items.sort((a, b) => String(a.dueDate || '').localeCompare(String(b.dueDate || ''))
    || Number(b.confidence || 0) - Number(a.confidence || 0))
  return {
    ok: true,
    total,
    matched: items.length,
    items: items.slice(0, Math.max(1, Number(limit) || 50)),
    corrupt: r.corrupt || [],
    tornTail: Boolean(r.tornTail),
  }
}

/** §5.1 候选查询（D4 注入层要用）：到期窗口 + 状态 + 置信度 + 冷却 + snooze */
export async function dueCandidates({
  dataRoot, personaId, nowYmd, windowDays = 1, status = 'open',
  minConfidence = 0.6, limit = 5, cooldownMs = 12 * 3600 * 1000, now = Date.now(),
}) {
  const from = shiftYmd(nowYmd, -1)
  const to = shiftYmd(nowYmd, Math.max(0, Number(windowDays) || 1))
  const cut = Number(now) - Number(cooldownMs || 0)
  // 2026-11-28 修 A3/A4：旧实现把 status='open' 直接交给 listDue，snoozed 项
  // 在状态过滤那一层就被扔掉，下面 snoozedUntil 的放行永远轮不到 → snooze 之后
  // 永久静默。现在 open 语义 = open + snoozed（到期放行）；且**不改 due.jsonl**：
  // 状态只由显式语句改（铁律），snooze 复活只在候选层放行。
  // snoozed 但没有 snoozedUntil 的脏数据也放行（视为未生效的 snooze，不永久静默）。
  const statuses = Array.isArray(status)
    ? status.map(String)
    : (status === 'open' ? ['open', 'snoozed'] : [String(status)])
  const r = await listDue({ dataRoot, personaId, includeAll: true, limit: 1e6 })
  const items = r.items
    .filter((d) => statuses.includes(d.status || 'open'))
    .filter((d) => d.dueDate && d.dueDate >= from && d.dueDate <= to)
    .filter((d) => Number(d.confidence || 0) >= Number(minConfidence))
    .filter((d) => !d.lastRemindedAt || Date.parse(d.lastRemindedAt) < cut)
    .filter((d) => !d.snoozedUntil || Date.parse(d.snoozedUntil) <= Number(now))
  return {
    ok: true, window: { from, to }, statuses,
    matched: items.length,
    items: items.slice(0, Math.max(1, Number(limit) || 5)),
  }
}

// ── 写 ──────────────────────────────────────────────────────────────────
/**
 * 追加一批 due 记录（append-only）。坏记录整条拒收，原因带回来。
 * @returns {{ok, accepted, rejected, dueIds, rejectedItems, lines, corrupt, tornTail}}
 */
export async function appendDue({ dataRoot, personaId, records, runMeta = {}, now = new Date() }) {
  assertSafePersonaId(personaId)
  const list = Array.isArray(records) ? records : []
  if (!list.length) return { ok: true, accepted: 0, rejected: 0, dueIds: [], rejectedItems: [] }
  const dir = dueDir(dataRoot, personaId)
  await ensureDir(dir)
  const lock = await acquireLock(dir, {})
  try {
    if (!lock.ok) throw new YearError(CODES.LOCK_BUSY, `due 写入锁失败：${lock.error?.message || lock.code || ''}`)
    const at = now instanceof Date ? now.toISOString() : String(now)
    // 2026-11-26：重复抽取不能把「已处理」的项复活。
    // create 行是 latest-wins，若同 dueId 已 done/canceled/snoozed/acknowledged，
    // 再 create 会把 status 冲回 open（等于把做完的事重新提出来）。
    // 所以这里先折出现有视图：非 open 的一律跳过（不写、不重置）。
    const before = await readJsonl(dueFile(dataRoot, personaId))
    const existingById = new Map(foldDue(before.rows || []).map((d) => [d.dueId, d]))
    const rows = []
    const accepted = []
    const rejected = []
    const skipped = []
    for (const rec of list) {
      const problem = validateRecord(rec)
      if (problem) { rejected.push({ title: rec?.title ?? '(无标题)', reason: problem }); continue }
      const recId = rec.dueId || makeDueId(rec)
      const cur = existingById.get(recId)
      if (cur && cur.status && cur.status !== 'open') {
        skipped.push({ dueId: recId, title: String(rec.title).slice(0, 80), status: cur.status })
        continue
      }
      const due = {
        dueId: recId,
        kind: rec.kind,
        title: String(rec.title).slice(0, 200),
        ...(rec.detail ? { detail: String(rec.detail).slice(0, 500) } : {}),
        owner: rec.owner,
        ...(rec.dateText ? { dateText: String(rec.dateText).slice(0, 80) } : {}),
        dueDate: String(rec.dueDate),
        datePrecision: rec.datePrecision || 'day',
        confidence: Number(rec.confidence ?? 0.6),
        status: rec.status && DUE_STATUSES.includes(rec.status) ? rec.status : 'open',
        createdAt: at,
        updatedAt: at,
        anchors: dedupeAnchors(Array.isArray(rec.anchors) ? rec.anchors : []),
      }
      rows.push({ op: 'create', at, due, ...(runMeta.runId ? { runId: runMeta.runId } : {}) })
      accepted.push(due)
    }
    if (rows.length) await appendJsonl(dueFile(dataRoot, personaId), rows)
    const back = await readJsonl(dueFile(dataRoot, personaId))
    return {
      ok: true, at,
      accepted: accepted.length, rejected: rejected.length, skipped: skipped.length,
      dueIds: accepted.map((d) => d.dueId),
      rejectedItems: rejected, skippedItems: skipped,
      lines: back.lines, corrupt: back.corrupt || [], tornTail: Boolean(back.tornTail),
    }
  } finally {
    try { await lock.release?.() } catch { /* 忽略 */ }
  }
}

/** 状态迁移（open→acknowledged/done/canceled/snoozed…）；只 append，不物理删 */
export async function setDueState({ dataRoot, personaId, dueId, status, note, snoozedUntil, actor = 'user', now = new Date() }) {
  assertSafePersonaId(personaId)
  if (!dueId) throw new YearError(CODES.DUE_INVALID, '缺 dueId')
  if (!DUE_STATUSES.includes(status)) throw new YearError(CODES.DUE_STATE_INVALID, `非法状态：${status}`)
  const current = await listDue({ dataRoot, personaId, limit: 1e6, includeAll: true })
  const found = current.items.find((d) => d.dueId === dueId)
  if (!found) throw new YearError(CODES.DUE_NOT_FOUND, `找不到 dueId：${dueId}`, { dueId })
  const dir = dueDir(dataRoot, personaId)
  await ensureDir(dir)
  const lock = await acquireLock(dir, {})
  try {
    if (!lock.ok) throw new YearError(CODES.LOCK_BUSY, 'due 写入锁失败')
    const at = now instanceof Date ? now.toISOString() : String(now)
    const row = {
      op: 'state', dueId, status, at, actor,
      ...(note ? { note: String(note).slice(0, 300) } : {}),
      ...(snoozedUntil ? { snoozedUntil } : {}),
    }
    await appendJsonl(dueFile(dataRoot, personaId), [row])
    return { ok: true, dueId, status, at, previous: found.status }
  } finally {
    try { await lock.release?.() } catch { /* 忽略 */ }
  }
}

/** 注入层记一次提醒（冷却计数用） */
export async function recordRemind({ dataRoot, personaId, dueIds, via = 'inject', now = new Date() }) {
  assertSafePersonaId(personaId)
  const ids = (Array.isArray(dueIds) ? dueIds : []).filter(Boolean)
  if (!ids.length) return { ok: true, recorded: 0 }
  const dir = dueDir(dataRoot, personaId)
  await ensureDir(dir)
  const lock = await acquireLock(dir, {})
  try {
    if (!lock.ok) throw new YearError(CODES.LOCK_BUSY, 'due 写入锁失败')
    const at = now instanceof Date ? now.toISOString() : String(now)
    await appendJsonl(dueFile(dataRoot, personaId), ids.map((dueId) => ({ op: 'remind', dueId, at, via })))
    return { ok: true, recorded: ids.length, at }
  } finally {
    try { await lock.release?.() } catch { /* 忽略 */ }
  }
}

// ── 统计 ────────────────────────────────────────────────────────────────
export async function dueStats({ dataRoot, personaId }) {
  assertSafePersonaId(personaId)
  const r = await readJsonl(dueFile(dataRoot, personaId))
  const items = foldDue(r.rows)
  const byStatus = {}
  const byOwner = {}
  for (const d of items) {
    byStatus[d.status || 'open'] = (byStatus[d.status || 'open'] || 0) + 1
    byOwner[d.owner || 'unknown'] = (byOwner[d.owner || 'unknown'] || 0) + 1
  }
  return {
    ok: true,
    file: dueFile(dataRoot, personaId),
    events: r.lines,
    unique: items.length,
    byStatus, byOwner,
    corrupt: r.corrupt || [],
    tornTail: Boolean(r.tornTail),
  }
}

// ── 日期小工具（纯函数，不依赖评测脚本）────────────────────────────────
export function shiftYmd(ymd, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''))
  if (!m) throw new YearError(CODES.DUE_INVALID, `日期格式错：${ymd}`)
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]) + Number(days || 0) * 86400000
  const d = new Date(t)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
}
