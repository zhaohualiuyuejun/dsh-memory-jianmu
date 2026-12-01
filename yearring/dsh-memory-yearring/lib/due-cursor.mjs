/**
 * lib/due-cursor.mjs —— due 抽取游标（年轮子域，v1.1 · D1）
 * =====================================================================
 * 设计依据：plans/2026-11-27-1.1推迟一周-施工计划.md §3.2/§3.3
 *
 * 要解决的问题（A2）：
 *   due_run 旧实现用 slice(-limit) 取「最近 N 条」，会被当天技术流水挤占，
 *   同一批 claims 反复抽、反复花钱，而真正的老承诺永远轮不到。
 *
 * 文件：<dataRoot>/year/<personaId>/due/cursor.json
 *   { schemaVersion, lastCreatedAt, lastClaimId, lastRunId?, updatedAt }
 *
 * 铁律：
 *  - 只写 year/<personaId>/due/，原子写（writeJsonAtomic）。
 *  - 坏游标 / 缺字段 → 当作「不存在」并回传 corrupt=true，由调用方写日志；
 *    **绝不因为游标坏了就不提醒**（最坏是从头再抽一趟，limit 封顶）。
 *  - claims 必须显式排序：latestByGroup 的 Map 顺序是「claimId 首次出现」，
 *    不是 createdAt；拿它当有序用会漏抽/重抽。
 *  - 抽取失败不推进游标：推进动作由调用方在成功之后显式调用。
 */
import { join } from 'node:path'
import { readJson, writeJsonAtomic } from './fsatomic.mjs'
import { yearDir, assertYearWrite, assertSafePersonaId } from './paths.mjs'

export const CURSOR_SCHEMA = 1

export function dueCursorFile(dataRoot, personaId) {
  return join(yearDir(dataRoot, personaId), 'due', 'cursor.json')
}

/** claim 的 createdAt（毫秒）；缺失/非法一律 0（排最前，游标之后不会再选中） */
export function claimCreatedAt(claim) {
  const n = Number(claim?.createdAt)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * claim 相对游标的位置：>0 在游标之后（未处理），0 = 就是游标那条，<0 已处理。
 * 同一毫秒用 claimId 字典序做 tie-break，保证游标是全序、可精确推进。
 */
export function compareClaimToCursor(claim, cursor) {
  const at = claimCreatedAt(claim)
  const curAt = Number(cursor?.lastCreatedAt) || 0
  if (at !== curAt) return at > curAt ? 1 : -1
  const id = String(claim?.claimId || '')
  const curId = String(cursor?.lastClaimId || '')
  if (id === curId) return 0
  return id > curId ? 1 : -1
}

/** createdAt 升序 + claimId tie-break（返回新数组，不改入参） */
export function sortClaimsByCreatedAt(claims) {
  return (Array.isArray(claims) ? claims.filter((c) => c && c.claimId) : [])
    .slice()
    .sort((a, b) => {
      const d = claimCreatedAt(a) - claimCreatedAt(b)
      if (d !== 0) return d
      return String(a.claimId).localeCompare(String(b.claimId))
    })
}

/**
 * 读游标。永远 ok:true —— 坏文件只是「没有游标」，不是失败。
 * @returns {{ok, exists, file, cursor|null, corrupt, code?, error?}}
 */
export async function readDueCursor({ dataRoot, personaId }) {
  assertSafePersonaId(personaId)
  const file = dueCursorFile(dataRoot, personaId)
  const r = await readJson(file)
  if (!r.ok) {
    if (r.code === 'ENOENT') return { ok: true, exists: false, file, cursor: null, corrupt: false }
    return { ok: true, exists: false, file, cursor: null, corrupt: true, code: r.code, error: r.error }
  }
  const v = r.value
  const raw = v && typeof v === 'object' ? v.lastCreatedAt : undefined
  const at = typeof raw === 'number' ? raw : Number(raw)
  if (!v || typeof v !== 'object' || !Number.isFinite(at) || at < 0) {
    return {
      ok: true, exists: false, file, cursor: null, corrupt: true,
      code: 'CURSOR_INVALID',
      error: { code: 'CURSOR_INVALID', message: `游标字段不合法（${file}）` },
    }
  }
  return {
    ok: true, exists: true, file, corrupt: false,
    cursor: {
      lastCreatedAt: at,
      lastClaimId: String(v.lastClaimId || ''),
      lastRunId: v.lastRunId ? String(v.lastRunId) : null,
      updatedAt: v.updatedAt ? String(v.updatedAt) : null,
    },
  }
}

/** 推进游标（原子写）。失败会抛，调用方自己兜。 */
export async function writeDueCursor({
  dataRoot, personaId, lastCreatedAt, lastClaimId, lastRunId = null, now = new Date(),
}) {
  assertSafePersonaId(personaId)
  const file = dueCursorFile(dataRoot, personaId)
  assertYearWrite(dataRoot, personaId, file)
  const at = now instanceof Date ? now.toISOString() : String(now)
  const value = {
    schemaVersion: CURSOR_SCHEMA,
    lastCreatedAt: Math.max(0, Number(lastCreatedAt) || 0),
    lastClaimId: String(lastClaimId || ''),
    ...(lastRunId ? { lastRunId: String(lastRunId) } : {}),
    updatedAt: at,
  }
  await writeJsonAtomic(file, value)
  return { ok: true, file, cursor: value }
}

/**
 * 游标选材：createdAt 升序取「游标之后」的前 limit 条（追平语义，最老的先抽）。
 * cursor 为 null → 从最早开始（首跑 / 坏游标）。
 */
export function selectClaimsByCursor({ claims, cursor, limit = 200 }) {
  const list = sortClaimsByCreatedAt(claims)
  const cap = Math.max(1, Number(limit) || 200)
  const cur = cursor && typeof cursor === 'object' ? cursor : null
  const pending = cur ? list.filter((c) => compareClaimToCursor(c, cur) > 0) : list
  const selected = pending.slice(0, cap)
  return {
    ok: true,
    claims: selected,
    pending: pending.length,
    total: list.length,
    hasMore: pending.length > selected.length,
    cursorUsed: Boolean(cur),
  }
}
