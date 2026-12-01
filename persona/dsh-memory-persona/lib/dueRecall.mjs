/**
 * lib/dueRecall.mjs —— 主动提醒（due）注入段（镜台侧，v1）
 * =====================================================================
 * 责任边界（刻意做窄）：
 *   · 只负责「把年轮查到的 due 渲染成一段文本」+ 观测日志
 *   · 查询 / 落盘 / 状态都归年轮（ctx.get('jianmuYear')）
 *   · 任何异常由调用方吞掉，**绝不影响人格段 / 记忆段**
 */
export const DUE_HEADER = '【到期提醒】'

const pad = (n) => String(n).padStart(2, '0')

/** 本地日期 YYYY-MM-DD（不用 UTC，避免跨时区差一天） */
export function ymdOf(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function ownerPrefix(owner) {
  if (owner === 'assistant') return '我答应过：'
  return ''
}

/**
 * 渲染到期提醒段。空 → 返回 ''（调用方据此不加段）。
 * 格式：
 *   【到期提醒】
 *   - 12-12 把田恬的软木瑜伽砖还回去
 *   - 12-25 我答应过：桐桐生日，送积木
 */
export function renderDueBlock(items, { maxItems = 2, maxChars = 300 } = {}) {
  const list = Array.isArray(items) ? items.filter((d) => d && d.dueDate && d.title) : []
  if (!list.length) return ''
  const cap = Math.max(1, Number(maxItems) || 2)
  const budget = Math.max(40, Number(maxChars) || 300)
  const lines = []
  let used = DUE_HEADER.length + 1
  for (const d of list.slice(0, cap)) {
    const md = String(d.dueDate).slice(5) // MM-DD
    const line = `- ${md} ${ownerPrefix(d.owner)}${String(d.title).slice(0, 70)}`
    if (used + line.length + 1 > budget) break
    lines.push(line)
    used += line.length + 1
  }
  if (!lines.length) return ''
  return `${DUE_HEADER}\n${lines.join('\n')}`
}
