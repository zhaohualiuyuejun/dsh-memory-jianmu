#!/usr/bin/env node
/**
 * due-date.mjs — 主动提醒（due）原型 · 确定性日期解析器（零依赖）
 * =====================================================================
 * 设计要点（对应《主动提醒-跨层设计》§4.3）：
 *  1. 基准 = 锚点轮次的本地时间（+08:00），**不是今天**。
 *  2. 只覆盖 2.2 出现的说法；解析不了返回 precision=unknown，**绝不猜**。
 *  3. 农历/节日用固定表（2026–2027，官方日历口径），**不用 Node ICU**：
 *     实测 `Intl zh-CN-u-ca-chinese` 把 2027-02-06 算成腊月三十，而国务院
 *     2027 放假通知（国办发明电〔2026〕10号）明确 2/5 除夕、2/6 正月初一，
 *     ICU 差一天。数据集的 date_math 也全按 2/6 春节，故以固定表为准。
 *  4. 纯函数，可被评测脚本 import；也支持 CLI 自测。
 *
 * CLI:
 *   node due-date.mjs "下周二" "2026-11-14T05:04:36+08:00"
 *   node due-date.mjs --selftest
 */

// ── 基础日期工具（一律按本地日 YYYY-MM-DD 计算，避免 UTC/时区漂移）─────────
const pad = (n) => String(n).padStart(2, '0')
const fmt = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`
const parseYmd = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '').trim())
  if (!m) return null
  return { y: +m[1], m: +m[2], d: +m[3] }
}
const ymdToMs = ({ y, m, d }) => Date.UTC(y, m - 1, d)
const msToYmd = (ms) => {
  const t = new Date(ms)
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }
}
/**
 * 把「基准时间」归一成本机时区的 {y,m,d}。
 * 2026-11-26：年轮 claim 的 anchor.t 是**毫秒时间戳**，旧实现只 parseYmd(String(base))，
 * 数字一律判 bad-base ⇒ 生产抽取的 due 日期全部作废；另外 UTC 字符串（...Z）直接取字面日期，
 * 在北京时区 00:00–07:59 会差一天。规则：
 *   · 数字 / 纯数字串 → 按本机时区取日期（anchor.t 走这条）
 *   · ISO 带 ±hh:mm → 按文中日期（生产者在本地时间上贴的偏移）
 *   · ISO 以 Z 结尾 → 转本机时区再取日期
 *   · 纯 YYYY-MM-DD → 原样
 */
function baseYmdOf(base) {
  if (base === null || base === undefined || base === '') return null
  const s = typeof base === 'string' ? base.trim() : base
  if (typeof s === 'number' || /^\d{9,14}$/.test(String(s))) {
    const n = Number(s)
    const ms = String(Math.trunc(n)).length <= 10 ? n * 1000 : n
    const d = new Date(ms)
    if (Number.isNaN(d.getTime())) return null
    return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() }
  }
  const str = String(s).trim()
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(str)
  if (iso) {
    if (/[+-]\d{2}:?\d{2}$/.test(str)) return { y: +iso[1], m: +iso[2], d: +iso[3] }
    const d = new Date(str.replace(' ', 'T'))
    if (Number.isNaN(d.getTime())) return null
    return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() }
  }
  return parseYmd(str)
}

const addDays = (ymd, n) => msToYmd(ymdToMs(ymd) + n * 86400000)
/** 0=周日 … 6=周六 */
const weekdayOf = (ymd) => new Date(ymdToMs(ymd)).getUTCDay()
const ymdStr = (ymd) => fmt(ymd.y, ymd.m, ymd.d)
const monthDays = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate() // m 为 1-based

// ── 中文数字 ────────────────────────────────────────────────────────────
const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
function cnToNum(s) {
  s = String(s || '').trim()
  if (!s) return null
  if (/^\d+$/.test(s)) return +s
  if (s === '十') return 10
  if (s === '百') return 100
  // 廿X = 2X
  if (/^廿[一二三四五六七八九]$/.test(s)) return 20 + CN_DIGIT[s[1]]
  // 三十 / 二十 / 十二 / 十五 / 初五 ...
  const m = /^([一二两三四五六七八九]?)(十)?([一二三四五六七八九])?$/.exec(s)
  if (m) {
    const [, a, ten, b] = m
    if (ten) {
      const tens = a ? CN_DIGIT[a] : 1
      const ones = b ? CN_DIGIT[b] : 0
      return tens * 10 + ones
    }
    if (a && b === undefined) return CN_DIGIT[a]
  }
  if (/^初[一二三四五六七八九十]$/.test(s)) {
    return s[1] === '十' ? 10 : CN_DIGIT[s[1]]
  }
  return null
}
const WEEK_CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }

// ── 节日固定表（2026–2027，官方放假通知口径）────────────────────────────
// 2027 来源：国办发明电〔2026〕10号（2026-11-05 发布）
const HOLIDAYS = {
  2026: {
    元旦: '2026-01-01', 除夕: '2026-02-16', 春节: '2026-02-17',
    清明: '2026-04-05', 劳动节: '2026-05-01', 端午: '2026-06-19',
    中秋: '2026-09-25', 国庆: '2026-10-01',
  },
  2027: {
    元旦: '2027-01-01', 除夕: '2027-02-05', 春节: '2027-02-06',
    清明: '2027-04-05', 劳动节: '2027-05-01', 端午: '2027-06-09',
    中秋: '2027-09-15', 国庆: '2027-10-01',
  },
}

// ── 农历月首表（农历年 → 12 个农历月初一对应的公历日期）─────────────────
// 2026 农历年：2026-02-17 正月初一 → 2027-02-05 除夕（354 天，**无闰月**，已验算）
//   验算：腊月初一 2027-01-08 → 腊月十二 = 2027-01-19 ✓（数据集 M01-G152）
//        冬月初一 2026-12-09 → 冬月十七 = 2026-12-25 ✓（数据集 M02-G153）
//        八月初一 2026-09-11 → 八月十五 = 2026-09-25 ✓（中秋）
// 2027 农历年：2027-02-06 正月初一（数据集只用到正月）
const LUNAR_MONTH_STARTS = {
  2026: ['2026-02-17', '2026-03-19', '2026-04-17', '2026-05-17', '2026-06-15', '2026-07-14',
         '2026-08-13', '2026-09-11', '2026-10-10', '2026-11-09', '2026-12-09', '2027-01-08'],
  2027: ['2027-02-06', '2027-03-08', '2027-04-07', '2027-05-06', '2027-06-05', '2027-07-04',
         '2027-08-03', '2027-09-01', '2027-09-30', '2027-10-29', '2027-11-28', '2028-01-27'],
}
const LUNAR_MONTH_CN = { 正: 1, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 冬: 11, 十二: 12, 腊: 12 }

/** 求某公历日落在哪个农历年（正月初一 ≤ 该日 < 次年正月初一），未覆盖返回 null */
function lunarYearOf(time) {
  const years = Object.keys(LUNAR_MONTH_STARTS).map(Number).sort((a, b) => a - b)
  for (let i = 0; i < years.length; i++) {
    const s = parseYmd(LUNAR_MONTH_STARTS[years[i]][0])
    const next = years[i + 1] ? parseYmd(LUNAR_MONTH_STARTS[years[i + 1]][0]) : null
    if (ymdToMs(s) <= ymdToMs(time) && (!next || ymdToMs(time) < ymdToMs(next))) return years[i]
  }
  return null
}

/**
 * 农历 X月X日 → 公历（只认 2026/2027 农历年，其余 null）。
 * 规则：先按基准日所属农历年算；若算出的日子早于基准（口语里的"正月初四"在腊月说
 * 通常指下个春节的正月），则顺延到下一农历年。
 */
function lunarToGregorian(monthNum, dayNum, baseTime) {
  if (!monthNum || !dayNum) return null
  const years = Object.keys(LUNAR_MONTH_STARTS).map(Number).sort((a, b) => a - b)
  let owner = lunarYearOf(baseTime)
  if (owner == null) {
    // 基准不在覆盖区间：取两表中任一能算出且不早于基准的日子
    owner = years[0]
  }
  for (const year of [owner, ...years.filter((y) => y > owner)]) {
    const starts = LUNAR_MONTH_STARTS[year]
    if (!starts || monthNum > starts.length) continue
    const start = parseYmd(starts[monthNum - 1])
    if (!start) continue
    const target = addDays(start, dayNum - 1)
    const nextStart = monthNum < starts.length ? parseYmd(starts[monthNum]) : null
    if (nextStart && ymdToMs(target) >= ymdToMs(nextStart)) continue // 日超出该月天数
    if (ymdToMs(target) >= ymdToMs(addDays(baseTime, -200))) return target
  }
  return null
}

// ── 主解析函数 ──────────────────────────────────────────────────────────
/**
 * @param {string} dateText 原文里的日期说法（如「后天」「下周二」「春节前五天」）
 * @param {string} baseISO  锚点轮次时间（如 2026-11-14T05:04:36+08:00）
 * @returns {{date: string|null, precision: 'day'|'unknown', rule: string, note?: string}}
 */
export function parseDueDate(dateText, baseISO) {
  const raw = String(dateText || '').trim()
  const baseTime = baseYmdOf(baseISO)
  if (!baseTime) return { date: null, precision: 'unknown', rule: 'bad-base', note: `基准时间无法解析：${baseISO}` }
  if (!raw) return { date: null, precision: 'unknown', rule: 'empty' }

  // 统一：去掉空白，全角数字转半角
  let t = raw.replace(/\s+/g, '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
  const out = (ymd, rule, note) => ({ date: ymdStr(ymd), precision: 'day', rule, ...(note ? { note } : {}) })
  const unknown = (rule, note) => ({ date: null, precision: 'unknown', rule, ...(note ? { note } : {}) })

  // ① 绝对公历：2027年1月19日 / 1月19日 / 1/19
  let m = /(\d{4})年(\d{1,2})月(\d{1,2})[日号]/.exec(t)
  if (m) {
    const ymd = { y: +m[1], m: +m[2], d: +m[3] }
    return out(ymd, '绝对日期')
  }
  m = /(?:^|[^年\d])(\d{1,2})月(\d{1,2})[日号]/.exec(t)
  if (m) {
    let y = baseTime.y
    const ymd = { y, m: +m[1], d: +m[2] }
    // 若该月日早于基准日超过半年，视为下一年（口语里"1月19日"在 12 月说通常是明年）
    if (ymdToMs(ymd) < ymdToMs(baseTime) - 180 * 86400000) ymd.y += 1
    return out(ymd, '月日')
  }

  // ②.5 中文数字公历月日：二月一号 / 三月十五日（必须在农历规则之前，否则「二月一号」会被误判成农历二月初一）
  m = /([一二三四五六七八九十]{1,2})月([一二三四五六七八九十]{1,3})[号日]/.exec(t)
  if (m) {
    const mo = cnToNum(m[1]); const d = cnToNum(m[2])
    if (mo && d && mo <= 12 && d <= 31) {
      let y = baseTime.y
      const ymd = { y, m: mo, d }
      if (ymdToMs(ymd) < ymdToMs(baseTime) - 180 * 86400000) ymd.y += 1
      return out(ymd, '月日', `${m[1]}月${m[2]}`)
    }
  }

  // ② 农历：腊月十二 / 冬月十七 / 农历正月初四
  m = /(?:农历)?(正|一|二|三|四|五|六|七|八|九|十|十一|十二|冬|腊)月(初[一二三四五六七八九十]|[一二三四五六七八九十]{1,2}|廿[一二三四五六七八九]|三十)/.exec(t)
  if (m) {
    const monthNum = LUNAR_MONTH_CN[m[1]]
    const dayNum = cnToNum(m[2])
    const ymd = lunarToGregorian(monthNum, dayNum, baseTime)
    if (ymd) return out(ymd, '农历', `${m[1]}月${m[2]}`)
    return unknown('农历', `农历表未覆盖：${m[1]}月${m[2]}`)
  }

  // ③ 节日 + 前/后 N 天：春节前五天 / 春节后第三天 / 除夕
  m = /(元旦|除夕|春节|清明|劳动节|端午|中秋|国庆)(前|后)?第?([一二两三四五六七八九十\d]{1,3})?天?/.exec(t)
  if (m) {
    const name = m[1]
    const baseYear = baseTime.y
    // 节日可能跨年：取离基准最近的那个候选年（绝对差最小）
    const cands = []
    for (const y of [baseYear - 1, baseYear, baseYear + 1]) {
      const s = HOLIDAYS[y]?.[name]
      if (s) cands.push(parseYmd(s))
    }
    if (!cands.length) return unknown('节日', `节日表未覆盖：${name}`)
    const target0 = cands.reduce((best, c) => {
      const diff = Math.abs(ymdToMs(c) - ymdToMs(baseTime))
      const bestDiff = Math.abs(ymdToMs(best) - ymdToMs(baseTime))
      return diff < bestDiff ? c : best
    }, cands[0])
    if (!m[2]) return out(target0, '节日', name)
    const n = cnToNum(m[3])
    if (n == null) return unknown('节日', `偏移量无法解析：${m[3]}`)
    const ymd = addDays(target0, m[2] === '前' ? -n : n)
    return out(ymd, '节前/后', `${name}${m[2]}${n}天`)
  }

  // ④ 相对天数（按词长降序，避免「大后天」被「后天」截胡）
  const REL = { 大前天: -3, 前天: -2, 昨天: -1, 今天: 0, 明天: 1, 明儿: 1, 后天: 2, 大后天: 3 }
  for (const [w, n] of Object.entries(REL).sort((a, b) => b[0].length - a[0].length)) {
    if (t.includes(w)) return out(addDays(baseTime, n), '相对', w)
  }
  // 「观察一周」「过一周再看」：口语里等价于 N 天后
  if (/观察[一1]?周|过[一1]?周|隔[一1]?周/.test(t)) return out(addDays(baseTime, 7), 'N天后', '观察一周')
  // 裸「一周 / 一星期 / 7天」（dateText 只抽到"一周"这种）
  if (/^(?:一周|一星期|1周|7天|七天|一个星期)$/.test(t)) return out(addDays(baseTime, 7), 'N天后', t)
  // 「大年初四」「初四」（无月份前缀：仅当基准离春节 ±60 天内才认，否则不猜）
  m = /(?:大年)?初([一二三四五六七八九十])/.exec(t)
  if (m) {
    const dayNum = cnToNum('初' + m[1])
    const cands = []
    for (const y of [baseTime.y - 1, baseTime.y, baseTime.y + 1]) {
      const s = HOLIDAYS[y]?.春节
      if (s) cands.push(parseYmd(s))
    }
    const near = cands
      .filter((c) => Math.abs(ymdToMs(c) - ymdToMs(baseTime)) <= 60 * 86400000)
      .sort((a, b) => Math.abs(ymdToMs(a) - ymdToMs(baseTime)) - Math.abs(ymdToMs(b) - ymdToMs(baseTime)))
    if (near.length && dayNum) return out(addDays(near[0], dayNum - 1), '农历', '正月初' + m[1])
  }
  // 「周末 / 这周末 / 下周末」→ 周六
  m = /(下)?(?:这|本)?周末/.exec(t)
  if (m) {
    const baseWd = weekdayOf(baseTime) || 7
    const monday = addDays(baseTime, -(baseWd - 1))
    let sat = addDays(monday, 5)
    if (m[1]) sat = addDays(sat, 7)
    else if (ymdToMs(sat) < ymdToMs(baseTime)) sat = addDays(sat, 7)
    return out(sat, '星期', '周末')
  }
  // N天后 / N天前 / 再过N天 / N天以后 / N周后 / 一个星期后
  m = /(?:再过)?([一二两三四五六七八九十\d]{1,3})天(?:后|以后|之后)/.exec(t)
  if (m) { const n = cnToNum(m[1]); if (n != null) return out(addDays(baseTime, n), 'N天后') }
  m = /([一二两三四五六七八九十\d]{1,3})天(?:前|以前|之前)/.exec(t)
  if (m) { const n = cnToNum(m[1]); if (n != null) return out(addDays(baseTime, -n), 'N天前') }
  m = /(?:再过)?([一二两三四五六七八九十\d]{1,2})个?星期(?:后|以后|之后)/.exec(t)
  if (m) { const n = cnToNum(m[1]); if (n != null) return out(addDays(baseTime, n * 7), 'N周后') }
  m = /([一二两三四五六七八九十\d]{1,2})个?星期(?:前|以前|之前)/.exec(t)
  if (m) { const n = cnToNum(m[1]); if (n != null) return out(addDays(baseTime, -n * 7), 'N周前') }
  if (/一周后|一星期后/.test(t)) return out(addDays(baseTime, 7), 'N周后')
  if (/半个月后/.test(t)) return out(addDays(baseTime, 15), 'N天后')

  // ⑤ 星期：下下周三 / 下周三 / 这周三 / 本周三 / 周三 / 星期三 / 礼拜三
  m = /(下下下|下下|下|这|本|上)?(?:个)?(?:周|星期|礼拜)([一二三四五六日天])/.exec(t)
  if (m) {
    const prefix = m[1] || ''
    const targetWd = WEEK_CN[m[2]] // 1=周一 … 7=周日
    const baseWd = weekdayOf(baseTime) || 7 // 周日=7
    const monday = addDays(baseTime, -(baseWd - 1)) // 本周一
    if (prefix === '下下下') return out(addDays(monday, 21 + targetWd - 1), '星期')
    if (prefix === '下下') return out(addDays(monday, 14 + targetWd - 1), '星期')
    if (prefix === '下') return out(addDays(monday, 7 + targetWd - 1), '星期')
    if (prefix === '上') return out(addDays(monday, -7 + targetWd - 1), '星期')
    if (prefix === '这' || prefix === '本') return out(addDays(monday, targetWd - 1), '星期')
    // 裸「周三」：取"本周三，若已过则下周三"
    const thisWeek = addDays(monday, targetWd - 1)
    return out(ymdToMs(thisWeek) < ymdToMs(baseTime) ? addDays(thisWeek, 7) : thisWeek, '星期')
  }

  // ⑥ 月份 / 月底
  if (/月底|月末|这个月月底|本月月底/.test(t)) {
    const ymd = { y: baseTime.y, m: baseTime.m, d: monthDays(baseTime.y, baseTime.m) }
    return out(ymd, '月底')
  }
  m = /(下下个?月|下个?月|这个月|本月|这月)([一二两三四五六七八九十\d]{1,2})[号日]/.exec(t)
  if (m) {
    const offset = m[1].startsWith('下下') ? 2 : m[1].startsWith('下') ? 1 : 0
    let y = baseTime.y, mo = baseTime.m + offset
    while (mo > 12) { mo -= 12; y += 1 }
    const d = cnToNum(m[2])
    if (d == null) return unknown('月份日', `日无法解析：${m[2]}`)
    return out({ y, m: mo, d }, '月份日')
  }
  m = /(下下个?月|下个?月|这个月|本月|这月)(?:的)?([一二两三四五六七八九十\d]{1,2})号/.exec(t)
  if (m) {
    const offset = m[1].startsWith('下下') ? 2 : m[1].startsWith('下') ? 1 : 0
    let y = baseTime.y, mo = baseTime.m + offset
    while (mo > 12) { mo -= 12; y += 1 }
    const d = cnToNum(m[2])
    if (d == null) return unknown('月份日')
    return out({ y, m: mo, d }, '月份日')
  }
  // 裸「N号 / N日」：默认本月；若该日已过则顺延到下月（口语「28号去复查」）
  m = /(\d{1,2}|[一二三四五六七八九十]{1,2})[号日]/.exec(t)
  if (m) {
    const d = cnToNum(m[1])
    if (d) {
      let y = baseTime.y, mo = baseTime.m
      let ymd = { y, m: mo, d }
      if (ymdToMs(ymd) < ymdToMs(baseTime)) {
        mo += 1
        if (mo > 12) { mo = 1; y += 1 }
        ymd = { y, m: mo, d }
      }
      if (d <= monthDays(ymd.y, ymd.m)) return out(ymd, '裸号')
    }
  }

  return unknown('未匹配', raw.slice(0, 40))
}

// ── 自测 ────────────────────────────────────────────────────────────────
const TESTS = [
  // [dateText, baseISO, 期望日期 或 null]
  ['今天', '2026-09-27T15:14:00+08:00', '2026-09-27'],
  ['明天', '2026-12-07T05:51:52+08:00', '2026-12-08'],
  ['后天', '2026-09-05T17:45:00+08:00', '2026-09-07'],
  ['大后天', '2026-09-05T17:45:00+08:00', '2026-09-08'],
  ['这周日', '2026-11-05T14:14:59+08:00', '2026-11-08'],
  ['下周二', '2026-11-14T05:04:36+08:00', '2026-11-17'],
  ['下周三', '2026-11-13T15:04:47+08:00', '2026-11-18'],
  ['下周一', '2026-11-20T15:55:50+08:00', '2026-11-23'],
  ['这个月27号', '2026-11-22T23:11:15+08:00', '2026-11-27'],
  ['这个月28号', '2026-11-18T21:55:00+08:00', '2026-11-28'],
  ['月底', '2026-11-24T20:01:44+08:00', '2026-11-30'],
  ['下个月10号', '2026-11-25T17:27:33+08:00', '2026-12-10'],
  ['7天后', '2026-12-08T18:24:17+08:00', '2026-12-15'],
  ['春节前五天', '2027-01-25T08:56:00+08:00', '2027-02-01'],
  ['春节后第三天', '2027-02-01T09:10:21+08:00', '2027-02-09'],
  ['元旦前两天', '2026-12-21T03:03:42+08:00', '2026-12-30'],
  ['除夕', '2027-01-26T12:50:56+08:00', '2027-02-05'],
  ['腊月十二', '2027-01-12T19:35:50+08:00', '2027-01-19'],
  ['冬月十七', '2026-12-08T00:53:28+08:00', '2026-12-25'],
  ['正月初四', '2027-02-01T09:10:21+08:00', '2027-02-09'],
  ['这周六', '2026-12-08T23:13:42+08:00', '2026-12-12'],
  ['1月19日', '2027-01-12T19:35:50+08:00', '2027-01-19'],
  ['28号', '2026-11-23T20:26:53+08:00', '2026-11-28'],
  ['初四', '2027-02-01T09:10:21+08:00', '2027-02-09'],
  ['大年初二', '2027-02-01T00:45:19+08:00', '2027-02-07'],
  ['观察一周', '2026-12-08T18:24:17+08:00', '2026-12-15'],
  ['明儿', '2026-11-16T21:28:42+08:00', '2026-11-17'],
  ['周末', '2026-12-08T23:13:42+08:00', '2026-12-12'],
]

if (process.argv[1] && /due-date\.mjs$/.test(process.argv[1].replace(/\\/g, '/'))) {
  const args = process.argv.slice(2)
  if (args[0] === '--selftest') {
    let pass = 0, fail = 0
    for (const [text, base, want] of TESTS) {
      const r = parseDueDate(text, base)
      const got = r.date
      const ok = want === null ? got === null : got === want
      if (ok) { pass++; console.log(`  ok   ${text} @ ${base} -> ${got} (${r.rule})`) }
      else { fail++; console.log(`  FAIL ${text} @ ${base} -> ${got} (${r.rule}) 期望 ${want}`) }
    }
    // 2026-11-26：基准时间的时区用例（期望值当场按本机时区算，跨时区也能测）
    const ymdLocal = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const plus1 = (ms) => { const d = new Date(ms); d.setDate(d.getDate() + 1); return ymdLocal(d) }
    const dyn = []
    const tMs = Date.UTC(2026, 10, 26, 1, 51, 20) // 北京 2026-11-26 09:51
    dyn.push(['毫秒 anchor.t', '明天', tMs, plus1(tMs)])
    const utcStr = '2026-11-26T23:30:00Z'
    dyn.push(['UTC Z 字符串', '明天', utcStr, plus1(Date.parse(utcStr))])
    dyn.push(['+08 偏移字符串', '明天', '2026-11-27T07:30:00+08:00', '2026-11-28'])
    for (const [name, text, base, want] of dyn) {
      const r = parseDueDate(text, base)
      const ok = r.date === want
      if (ok) { pass++; console.log(`  ok   [${name}] ${text} -> ${r.date} (${r.rule})`) }
      else { fail++; console.log(`  FAIL [${name}] ${text} -> ${r.date} (${r.rule}) 期望 ${want}`) }
    }
    const total = TESTS.length + dyn.length
    console.log(`\n自测：${pass} 过 / ${fail} 败 / 共 ${total}`)
    process.exit(fail ? 1 : 0)
  }
  if (args.length >= 1) {
    const r = parseDueDate(args[0], args[1] || new Date().toISOString())
    console.log(JSON.stringify(r, null, 2))
    process.exit(0)
  }
  console.log('用法: node due-date.mjs "下周二" "2026-11-14T05:04:36+08:00"  |  node due-date.mjs --selftest')
}
