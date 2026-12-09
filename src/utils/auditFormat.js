/*
 * 管控日志的显示规则（2026-12-09，变更-296）。
 *
 * 原来这些函数长在 `AuditLogView.vue` 里。这一版把「一条日志怎么念」抽出来，
 * 是因为列表行和右侧详情面板都要用同一套念法 —— 抄一份过去，就会出现
 * 「列表上写 09:41、详情里写 2026-12-09 09:41:07」这种对不上的小账。
 */

export const EVENT_LABEL = {
  login: '登录',
  logout: '退出',
  register: '注册',
  write_ok: '写操作',
  write_denied: '写操作被拒',
  locked_clicked: '点锁定功能',
}

export function eventLabel(event) {
  return EVENT_LABEL[event] || event || '—'
}

/** 徽章配色：只有"被拒"用警示色，登录用一点点品牌色，其余走中性
 *  —— 满屏彩色等于没有重点。 */
export function eventBadgeClass(event) {
  if (event === 'write_denied') return 'border-rose-200 bg-rose-50 text-rose-700'
  if (event === 'login') return 'border-brand-100 bg-brand-50 text-brand-ink'
  return 'border-line bg-region text-slate-600'
}

/** 时间只显示到分钟：审计看的是"什么时候"，秒没有意义还占宽 */
export function fmtTime(value) {
  if (!value) return '—'
  return String(value).replace('T', ' ').slice(0, 16)
}

/** 毫秒时间戳 → 本地「2026-12-09 15:30」。
 *  不能走 toISOString()：那是 UTC，会平白少 8 小时，管理员一对时间就以为
 *  设备是半夜登的。 */
export function fmtStamp(ms) {
  if (!ms) return '—'
  const d = new Date(Number(ms))
  if (Number.isNaN(d.getTime())) return '—'
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 「刚刚 / 12 分钟前 / 3 小时前 / 5 天前」：看的是"多久没动静" */
export function fmtAgo(ms) {
  if (!ms) return '—'
  const diff = Date.now() - Number(ms)
  if (!Number.isFinite(diff) || diff < 0) return '刚刚'
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour} 小时前`
  return `${Math.floor(hour / 24)} 天前`
}

/** 把 /api/xxx/yyy 翻成人话一点；翻不出来就原样显示 */
export function fmtPath(path) {
  if (!path) return ''
  const map = [
    ['/api/tank-level', '储罐液位'],
    ['/api/attendance', '考勤'],
    ['/api/material-master', '物料主数据'],
    ['/api/movement', '领料 / 投料'],
    ['/api/work-order', '工单'],
    ['/api/equipment', '设备'],
    ['/api/archive', '资料归档'],
    ['/api/purchase', '采购'],
    ['/api/user', '账号'],
    ['/api/audit', '管控'],
  ]
  for (const [prefix, label] of map) {
    if (path.startsWith(prefix)) return label + path.slice(prefix.length)
  }
  return path
}

export function resultLabel(result) {
  return result === 'denied' ? '被拒' : '成功'
}
