/**
 * 桌面端关闭链路的「黑匣子」（2026-12-04，1.0.47）。
 *
 * 为什么要有它：车间那台电脑上"点 ✕ 没反应"这个症状，人在现场也说不清是
 * 「点击没到按钮」「IPC 被拒」「收起空转」里的哪一种。Tauri 自己传的
 * additionalBrowserArguments 会盖掉 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`，
 * 所以 DevTools 也接不上（试过，9222 不监听）。
 *
 * 那就把关键几步记进 localStorage —— 它落在
 * `%LOCALAPPDATA%\cloud.hbhnd.hnd-factory\EBWebView\Default\Local Storage\leveldb`，
 * 事后能读出来。只留最近 8 条、只记步骤和布尔值，不碰任何业务数据。
 */
const TRACE_KEY = 'hnd-desktop-close-trace'

/** 记一步。任何异常都吞掉：排障痕迹不该影响关窗本身。 */
export function trace(step) {
  try {
    const raw = localStorage.getItem(TRACE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    const list = Array.isArray(parsed) ? parsed : []
    const stamp = new Date().toISOString().slice(11, 19)
    const next = list.concat(`${stamp} ${step}`).slice(-8)
    localStorage.setItem(TRACE_KEY, JSON.stringify(next))
  } catch {
    /* 存不进去就算了 */
  }
}

/** 读回最近几步（给单测和事后排查用）。 */
export function readTrace() {
  try {
    const raw = localStorage.getItem(TRACE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}
