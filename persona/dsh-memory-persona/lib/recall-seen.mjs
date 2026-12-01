/**
 * lib/recall-seen.mjs —— 自动召回的「已提过」持久化去重（v1.1 · L2 · 2026-11-28）
 * =====================================================================
 * 为什么需要：`createAutoRecallState` 的去重是 **内存 + 整块指纹 + 10 分钟**，
 * 重启/跨会话就忘 → 同一段旧记忆隔几天又冒出来，用户会觉得 AI 失忆或复读。
 * 这一层按**单条 hit** 记指纹，落盘 <dataRoot>/persona/_logs/auto-recall-seen.jsonl，
 * TTL 默认 7 天（autoRecallSeenTtlHours 可调）。
 *
 * 铁律：
 *  - 只存指纹 + 时间 + 短 sid，**绝不存正文**（日志就是隐私面）。
 *  - 任何 IO 失败只影响去重，绝不影响注入（调用方 try/catch 兜住）。
 *  - maxRows 超限按时间淘汰最老的一半；启动时顺手 prune。
 */
import { appendJsonl, readJsonl } from './fsatomic.mjs'

export const SEEN_TTL_MS = 7 * 24 * 3600 * 1000

export function createRecallSeenStore({ file = '', ttlMs = SEEN_TTL_MS, maxRows = 4000 } = {}) {
  const map = new Map() // fp -> ms（最后一次被提的时间）
  const prune = (now = Date.now()) => {
    for (const [fp, t] of map) if (!(t > 0) || now - t > ttlMs) map.delete(fp)
  }
  return {
    /** 启动时读回（不阻塞挂载；失败静默） */
    async load(now = Date.now()) {
      if (!file) return { ok: true, rows: 0, skipped: 'no-file' }
      try {
        const r = await readJsonl(file)
        for (const row of r.rows || []) {
          const fp = String(row?.fp || '')
          const t = Number(row?.t) || 0
          if (fp && t > 0) map.set(fp, t)
        }
        prune(now)
        return { ok: true, rows: map.size, corrupt: (r.corrupt || []).length, tornTail: Boolean(r.tornTail) }
      } catch (e) {
        return { ok: false, rows: 0, error: String(e?.message || e) }
      }
    },
    /** 这条 hit 的指纹在 TTL 内是否已被提过 */
    has(fp, now = Date.now()) {
      const key = String(fp || '')
      if (!key) return false
      const t = Number(map.get(key)) || 0
      return t > 0 && now - t <= ttlMs
    },
    /** 记一次「已提」（内存先落，落盘异步等） */
    async add(fp, extra = {}, now = Date.now()) {
      const key = String(fp || '')
      if (!key) return false
      map.set(key, now)
      if (map.size > maxRows) {
        const sorted = [...map.entries()].sort((a, b) => a[1] - b[1])
        for (const [k] of sorted.slice(0, Math.floor(sorted.length / 2))) map.delete(k)
      }
      if (!file) return true
      const sid = extra?.sid ? String(extra.sid).slice(-12) : null
      try {
        await appendJsonl(file, [{ t: now, fp: key, ...(sid ? { sid } : {}) }])
        return true
      } catch {
        return false // 落盘失败不影响本次注入
      }
    },
    size() { return map.size },
    /** 测试用：清空内存（不动文件） */
    reset() { map.clear() },
  }
}
