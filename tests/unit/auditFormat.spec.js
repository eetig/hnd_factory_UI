import { describe, it, expect } from 'vitest'
import {
  eventBadgeClass,
  eventLabel,
  fmtAgo,
  fmtPath,
  fmtStamp,
  fmtTime,
  resultLabel,
} from '../../src/utils/auditFormat'

/*
 * 管控日志的显示规则（变更-296）。
 *
 * 这些函数同时喂两块界面：左边流水的每一行、右边详情面板的每一栏。它们最容易
 * 出的错不是崩溃，是**两处口径漂移** —— 列表上写 09:41、详情里写 2026-12-09 09:41:07，
 * 或者一边说「被拒」一边说「失败」。所以这里逐条钉死，改口径必须同时改两处。
 */
describe('auditFormat', () => {
  it('时间只到分钟，T 换成空格', () => {
    expect(fmtTime('2026-12-09T14:05:33')).toBe('2026-12-09 14:05')
    expect(fmtTime('')).toBe('—')
    expect(fmtTime(null)).toBe('—')
  })

  it('时间戳按本地时区显示（不走 UTC，否则会少 8 小时）', () => {
    const ms = new Date(2026, 11, 9, 15, 30).getTime()
    expect(fmtStamp(ms)).toBe('2026-12-09 15:30')
    expect(fmtStamp(0)).toBe('—')
    expect(fmtStamp('bad')).toBe('—')
  })

  it('相对时间四档：刚刚 / 分钟 / 小时 / 天', () => {
    const now = Date.now()
    expect(fmtAgo(now - 10_000)).toBe('刚刚')
    expect(fmtAgo(now - 12 * 60_000)).toBe('12 分钟前')
    expect(fmtAgo(now - 3 * 3600_000)).toBe('3 小时前')
    expect(fmtAgo(now - 5 * 86400_000)).toBe('5 天前')
    expect(fmtAgo(null)).toBe('—')
  })

  it('接口路径翻成人话，不认识的原样返回', () => {
    expect(fmtPath('/api/purchase/save')).toBe('采购/save')
    expect(fmtPath('/api/todo/create')).toBe('/api/todo/create')
    expect(fmtPath('')).toBe('')
  })

  it('事件名有中文就翻，没有就原样显示', () => {
    expect(eventLabel('write_denied')).toBe('写操作被拒')
    expect(eventLabel('custom_event')).toBe('custom_event')
    expect(eventLabel(undefined)).toBe('—')
  })

  it('结果只有两种说法：被拒 / 成功', () => {
    expect(resultLabel('denied')).toBe('被拒')
    expect(resultLabel('ok')).toBe('成功')
    expect(resultLabel(undefined)).toBe('成功')
  })

  it('徽章：只有被拒用警示色，登录用品牌浅底，其余中性', () => {
    expect(eventBadgeClass('write_denied')).toContain('text-rose-700')
    expect(eventBadgeClass('login')).toContain('text-brand-ink')
    const neutral = eventBadgeClass('write_ok')
    expect(neutral).toContain('text-slate-600')
    expect(neutral).not.toContain('rose')
  })
})
