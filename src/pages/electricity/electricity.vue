<script setup>
import { computed, getCurrentInstance, onMounted, ref, watch } from 'vue'
import { handleGlobalBack, pushPopup, removePopup } from '../../utils/popupStack'
import { onBackPress, onPullDownRefresh } from '@dcloudio/uni-app'
import request from '../../api/request'
import { authState, isAdmin, isLoggedIn } from '../../api/auth'
import { useTheme } from '../../composables/useTheme'
import LoadingMask from '../../components/LoadingMask.vue'
import PanelState from '../../components/PanelState.vue'
import PageTitle from '../../components/PageTitle.vue'
import { usePageFrame } from '../../composables/usePageFrame'
import { useEdgeSwipe } from '../../composables/useEdgeSwipe'
import AppPopup from '../../components/AppPopup.vue'
import {
  SHARE_CARD_CANVAS_ID,
  SHARE_CARD_HEIGHT,
  SHARE_CARD_WIDTH,
  renderShareCard,
} from '../../utils/electricityShareCard'

/*
 * 电费（手机端，2026-11-04）
 *
 * 使用方的要求与决定：
 *   · 手机上看三个东西：汇总 / 分类汇总 / 预提单（矩阵视图与预提分摊不放手机 —— 38 块表 × 30 天横滑没人用）
 *   · 占比用**横向条形**（手机竖屏比饼图清楚，扇区标签也不会叠字）
 *   · 谁看得到金额：所有登录用户能看电量；**只有 admin 能看到电费金额**
 *   · 谁能录入电量：admin 与被 admin 授予「抄表员」的人（后端控制，这里只管入口显隐）
 *
 * 口径（与 PC 完全一致）：总电量 = 1 号高压计量表；四组按使用方 2026-11-04 的定义；
 * 抄表都在早上 08:00，所以跨月的期按"日窗口"折算，7/31 那天归 7 月。
 */

const { themeClass, themeVars } = useTheme()

const view = ref('overview') // overview | monthly | bill

/*
 * 页签手势（2026-11-06）
 * 三个平级页签要能左右滑切换。只做方向感：跟手位移 + 松手吸附，不做弹跳与视差 ——
 * 现场看数字的人需要"我翻了一页"，而不是"内容淡出了"。
 */
const tabDx = ref(0)
const tabDragging = ref(false)
let tabStartX = 0
let tabStartY = 0
let tabLocked = false

/** 滑块位置：索引 × 100%（宽度在 CSS 里按三段算） */
const thumbStyle = computed(() => ({
  transform: `translate3d(${Math.max(0, TABS.findIndex((t) => t.key === view.value)) * 100}%, 0, 0)`,
}))

/** 内容区：拖时无过渡（跟手），松手 240ms 吸附 */
const swipeStyle = computed(() => ({
  transform: `translate3d(${tabDx.value}px, 0, 0)`,
  transition: tabDragging.value ? 'none' : 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)',
}))

function onTabTouchStart(event) {
  const touch = event.touches?.[0]
  if (!touch) return
  tabStartX = touch.clientX
  tabStartY = touch.clientY
  tabDragging.value = true
  tabLocked = false
  tabDx.value = 0
}

function onTabTouchMove(event) {
  const touch = event.touches?.[0]
  if (!touch || !tabDragging.value) return
  const dx = touch.clientX - tabStartX
  const dy = touch.clientY - tabStartY
  // 方向锁：纵向为主就交回页面滚动，不跟页面抢
  if (!tabLocked && Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 8) {
    tabDragging.value = false
    tabDx.value = 0
    return
  }
  if (Math.abs(dx) > 8) {
    /*
     * 横向确认之后才拦默认行为。
     * 以前是模板上写 @touchmove.stop.prevent，等于整块内容区一碰就 preventDefault，
     * 纵向滚动被一起吃掉 —— 页面比屏幕长也滑不动（2026-11-13 使用方报的就是这个）。
     * 现在纵向留给浏览器（.el-swipe 上还有 touch-action: pan-y），
     * 只有确实在横滑时才拦。
     */
    tabLocked = true
    if (typeof event.preventDefault === 'function') event.preventDefault()
  }
  const index = TABS.findIndex((t) => t.key === view.value)
  const atEdge = (index === 0 && dx > 0) || (index === TABS.length - 1 && dx < 0)
  tabDx.value = atEdge ? dx * 0.32 : dx
}

function onTabTouchEnd() {
  if (!tabDragging.value) return
  const width = uni.getSystemInfoSync().windowWidth || 375
  const threshold = width * 0.18
  const index = TABS.findIndex((t) => t.key === view.value)
  const dx = tabDx.value
  tabDragging.value = false
  tabDx.value = 0
  if (dx <= -threshold && index < TABS.length - 1) view.value = TABS[index + 1].key
  else if (dx >= threshold && index > 0) view.value = TABS[index - 1].key
}
const TABS = [
  { key: 'overview', label: '汇总' },
  { key: 'monthly', label: '分类汇总' },
  { key: 'bill', label: '预提单' },
]

/** 本月 YYYY-MM */
function currentMonth() {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  return `${now.getFullYear()}-${month}`
}

const month = ref(currentMonth())
const loading = ref(false)
const errorText = ref('')

const monthly = ref(null)
const bill = ref(null)

/*
 * 国网实际电费（2026-12-04）
 * 一个月一张账单：实际总额只有 admin 能录能看；四组按预提那版比例分。
 * actual = null 表示这个月还没录（不是加载失败）。
 */
const actual = ref(null)
const actualMonths = ref([])

/** 金额只有 admin 能看 */
const showMoney = computed(() => isAdmin())

/** 能否录入电量（入口显隐；真正的判定在后端） */
const canWrite = computed(() => isAdmin() || authState.roleKey === 'meter_clerk')

/** 提示：当前显示的月份不是本月时，说明是自动回退过来的 */
const fallbackHint = ref('')

/** 取某个月的汇总 + 预提单；没有抄表期就抛错，交给上层判断 */
async function fetchMonth(targetMonth) {
  const [monthlyRes, billRes, actualRes] = await Promise.all([
    request.get('/api/electricity/monthly', { params: { month: targetMonth } }),
    request.get('/api/electricity/bill', { params: { month: targetMonth } }),
    // 实际电费只有 admin 能看；失败也当"没录"，不拖垮整页（下面还有预提单要看）
    showMoney.value
      ? request.get('/api/electricity/actual', { params: { month: targetMonth } }).catch(() => null)
      : null,
  ])
  const monthlyBody = monthlyRes.data || {}
  const billBody = billRes.data || {}
  if (monthlyBody.success === false) throw new Error(monthlyBody.msg || '汇总加载失败')
  if (billBody.success === false) throw new Error(billBody.msg || '预提单加载失败')
  const monthlyData = monthlyBody.data || null
  const billData = billBody.data || null
  const actualBody = actualRes?.data || {}
  const actualData = actualBody.success === false ? null : actualBody.data || null
  /*
   * 2026-11-04：只有一期、而且那一期跨月时，按 08:00 日窗口折算后落在本月天数是 0
   * ⇒ 总电量 0，但"月末补"又把整期量补了进来 ⇒ 四组几十万、总电量 0，自相矛盾。
   * 这种月份直接当成"没有数据"，让上层继续往前找。
   */
  const total = Number(monthlyData?.total || 0)
  const estimate = Number(billData?.estimateKwh || 0)
  if (total <= 0 || estimate <= 0) {
    throw new Error('这个月的抄表期不足，算不出当月用量')
  }
  return { monthly: monthlyData, bill: billData, actual: actualData }
}

/**
 * 加载当前选中的月份。
 *
 * 2026-11-04：手机上默认落在本月，而本月往往还没抄表（比如 11 月 4 号只有 10 月的数据），
 * 一进来就报「这段区间里没有抄表期」，观感像坏了。所以本月取不到就**自动往前找**，
 * 最多找 6 个月，找到有数据的那一个月停；找到了会在顶部说明是自动回退的。
 */
async function load() {
  if (!isLoggedIn()) {
    errorText.value = '请先登录'
    return
  }
  loading.value = true
  errorText.value = ''
  fallbackHint.value = ''
  const original = month.value
  try {
    try {
      const first = await fetchMonth(month.value)
      monthly.value = first.monthly
      bill.value = first.bill
      actual.value = first.actual
    } catch (inner) {
      // 本月没数据 → 往前找最多 6 个月
      let found = null
      let probe = month.value
      for (let step = 0; step < 6; step += 1) {
        const [y, m] = probe.split('-').map(Number)
        const prev = new Date(y, m - 2, 1)
        probe = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`
        try {
          const got = await fetchMonth(probe)
          found = { month: probe, ...got }
          break
        } catch {
          // 继续往前
        }
      }
      if (!found) throw inner
      month.value = found.month
      monthly.value = found.monthly
      bill.value = found.bill
      actual.value = found.actual
      fallbackHint.value = `${original.replace('-', ' 年 ')} 月还没有抄表数据，已自动显示 ${found.month.replace('-', ' 年 ')} 月`
    }
  } catch (e) {
    errorText.value = e?.response?.data?.msg || e?.message || '加载失败'
    monthly.value = null
    bill.value = null
    actual.value = null
  } finally {
    loading.value = false
  }
  // 往月入口与当前月无关，成功拿到数据后再补一次即可（失败不提示，属于附加信息）
  if (!errorText.value) loadActualMonths()
}

onMounted(load)
onPullDownRefresh(async () => {
  await load()
  uni.stopPullDownRefresh()
})

/** 上/下个月 */
function shiftMonth(delta) {
  const [y, m] = month.value.split('-').map(Number)
  const d = new Date(y, m - 1 + delta, 1)
  month.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  load()
}

/* ================= 国网实际电费（2026-12-04） ================= */

/** 已录过的月份（往月入口）：只列有记录的，新的在前 */
async function loadActualMonths() {
  if (!showMoney.value) return
  try {
    const res = await request.get('/api/electricity/actual/months', { params: { limit: 12 } })
    const body = res.data || {}
    actualMonths.value = Array.isArray(body.data) ? body.data : []
  } catch {
    actualMonths.value = []
  }
}

const actualOpen = ref(false)
const actualAmount = ref('')
const actualKwh = ref('')
const actualSaving = ref(false)

function openActual() {
  actualAmount.value = actual.value ? String(actual.value.totalAmount) : ''
  actualKwh.value = actual.value?.totalKwh ? String(actual.value.totalKwh) : ''
  actualOpen.value = true
}

/**
 * 分账预览：用「已锁定的快照」优先，没有才用当前预提单。
 * 算法与后端一致 —— 前三组四舍五入到分，最后一组补差，合计正好等于总额。
 */
const actualShares = computed(() => {
  if (actual.value?.shares?.length) return actual.value.shares
  return bill.value?.shares || []
})

/**
 * 这个月连预提单都没有（四组比例全 0）时不许录：
 * 后端的四组是「前三组按比例、最后一组补差」，比例全 0 会把整笔钱都压到最后一组。
 */
const actualNoRatio = computed(() => {
  const rows = actualShares.value
  if (!rows.length) return true
  return !rows.some((row) => Number(row.ratio || 0) > 0)
})

const actualPreview = computed(() => {
  const total = Number(actualAmount.value)
  const rows = actualShares.value
  if (!rows.length || !Number.isFinite(total) || total <= 0) return ''
  const lines = []
  let allocated = 0
  rows.forEach((row, index) => {
    let amount
    if (index === rows.length - 1) {
      amount = total - allocated
    } else {
      amount = Math.round(total * Number(row.ratio || 0) * 100) / 100
      allocated += amount
    }
    lines.push(`${row.section} ${fmt2(amount)} 元`)
  })
  lines.push(`合计 ${fmt2(total)} 元`)
  return lines.join('\n')
})

async function saveActual() {
  if (actualSaving.value) return
  if (actualNoRatio.value) {
    uni.showToast({ title: '这个月还没抄表，先补抄表再来录', icon: 'none' })
    return
  }
  const total = Number(actualAmount.value)
  if (!Number.isFinite(total) || total <= 0) {
    uni.showToast({ title: '填一个大于 0 的金额', icon: 'none' })
    return
  }
  const kwhText = String(actualKwh.value || '').trim()
  const kwh = kwhText ? Number(kwhText) : null
  if (kwhText && (!Number.isFinite(kwh) || kwh <= 0)) {
    uni.showToast({ title: '电量填大于 0 的数，或留空', icon: 'none' })
    return
  }
  actualSaving.value = true
  try {
    const res = await request.post('/api/electricity/actual', {
      month: month.value,
      totalAmount: total,
      totalKwh: kwh,
    })
    const body = res.data || {}
    if (body.success === false) throw new Error(body.msg || '保存失败')
    actual.value = body.data || null
    actualOpen.value = false
    uni.showToast({ title: '已保存，四组已按比例分好', icon: 'none' })
    loadActualMonths()
  } catch (e) {
    uni.showToast({ title: e?.response?.data?.msg || e?.message || '保存失败，稍后再试', icon: 'none' })
  } finally {
    actualSaving.value = false
  }
}

/* ================= 手填电价（2026-12-24，变更-303） ================= */
/*
 * 使用方原话：「由于电价不是固定的，我希望根据实际情况，我能自己填这个」。
 * 点「命中电价」那一行就能改；按自然月存服务器，没填的月份继续按档位自动算。
 * 留空保存 = 恢复自动档位价；改完立刻重拉预提单，金额跟着重算。
 */
const priceOpen = ref(false)
const priceInput = ref('')
const priceSaving = ref(false)

function openPrice() {
  if (!showMoney.value) return
  priceInput.value = bill.value?.price ? String(bill.value.price) : ''
  priceOpen.value = true
}

/** 保存前先给个结果预览：填这个价，理论电费和万位取整各是多少 */
const pricePreview = computed(() => {
  const raw = String(priceInput.value || '').trim()
  if (!raw) return '留空保存 = 恢复自动档位价'
  const price = Number(raw)
  const advanceKwh = Number(bill.value?.advanceKwh || 0)
  if (!Number.isFinite(price) || price <= 0 || !advanceKwh) return ''
  const amount = Math.round(advanceKwh * price * 100) / 100
  const total = Math.ceil(amount / 10000) * 10000
  return `理论电费 ${fmt2(amount)} 元 → 建议预提 ${fmt(total)} 元`
})

async function savePrice() {
  if (priceSaving.value) return
  const raw = String(priceInput.value || '').trim()
  let price = null
  if (raw) {
    price = Number(raw)
    if (!Number.isFinite(price) || price <= 0) {
      uni.showToast({ title: '填一个大于 0 的单价', icon: 'none' })
      return
    }
    if (price > 10) {
      uni.showToast({ title: '单价太大了，核对一下是不是多打了几位', icon: 'none' })
      return
    }
  }
  priceSaving.value = true
  try {
    const res = await request.post('/api/electricity/price', { month: month.value, price })
    const body = res.data || {}
    if (body.success === false) throw new Error(body.msg || '保存失败')
    priceOpen.value = false
    await load()
    uni.showToast({ title: price === null ? '已恢复自动档位价' : '已按新单价重算', icon: 'none' })
  } catch (e) {
    uni.showToast({ title: e?.response?.data?.msg || e?.message || '保存失败，稍后再试', icon: 'none' })
  } finally {
    priceSaving.value = false
  }
}

/* ========================================================================
 * 分享卡（2026-12-10）：长按卡片存图，或者丢给系统分享面板
 * 为什么走系统分享而不是直连微信：本仓没有配微信开放平台（sdkConfigs 为空），
 * 直连要 AppID + 签名对齐 + 云打包带 SDK，一步不对就是点了没反应；
 * 系统面板零配置，微信和企业微信都能从里面选。
 * 两张卡共用一套画法：预提单给「总额 + 四组分摊」，实际电费给「总额 + 四组」。
 * ====================================================================== */

const instance = getCurrentInstance()?.proxy
const cardBusy = ref(false)

function pad2(value) {
  return String(value).padStart(2, '0')
}

/** 页脚统一口径：出处 + 导出时间，别人拿到图知道是哪套系统什么时候导的 */
function exportStamp() {
  const now = new Date()
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`
}

/** 国网实际电费：组 / 比例 / 实际元 */
function buildActualCardModel() {
  const data = actual.value
  if (!data) return null
  // 没有四组明细的月份画出来是一张空表，宁可提示也不发出去
  if (!(data.shares || []).length) return null
  const meta = []
  if (data.unitPrice) meta.push(`单价 ${data.unitPrice} 元/度`)
  if (data.totalKwh) meta.push(`${fmt(data.totalKwh)} 度`)
  return {
    title: '国网实际电费',
    monthText: `${data.month} 国网账单`,
    amountText: fmt2(data.totalAmount),
    amountUnit: '元',
    metaText: meta.join(' · '),
    columns: [
      { label: '组', role: 'name' },
      { label: '比例', role: 'num' },
      { label: '实际', role: 'money' },
    ],
    rows: (data.shares || []).map((row) => [
      row.section,
      `${Math.round(Number(row.ratio || 0) * 100)}%`,
      `${fmt2(row.actualAmount)} 元`,
    ]),
    sum: ['合计', '', `${fmt2(data.shareTotal)} 元`],
    footerText: `HND 生产助手 · 导出 ${exportStamp()}`,
  }
}

/**
 * 电费预提：只给结论（总额 + 四组分摊），不带区间、算法链、单价。
 * 发给车间和财务的是「这个月预提多少、四组各多少」，算法在系统里能查。
 */
function buildEstimateCardModel() {
  const data = bill.value
  if (!data) return null
  if (!(data.shares || []).length) return null
  return {
    title: '电费预提',
    monthText: `${month.value} 预提单`,
    amountText: fmt(data.advanceTotal),
    amountUnit: '元',
    metaText: `预估电量 ${fmt(data.estimateKwh)} 度`,
    columns: [
      { label: '组', role: 'name' },
      { label: '电量', role: 'num' },
      { label: '比例', role: 'num' },
      { label: '金额', role: 'money' },
    ],
    rows: (data.shares || []).map((row) => [
      row.section,
      `${fmt(row.estimateKwh)} 度`,
      `${Math.round(groupRatio(row))}%`,
      `${fmt(row.amount)} 元`,
    ]),
    // 合计只给金额：四组电量是各自口径，和「预估电量」本来就差几度的取整误差，放出来只会招问题
    sum: ['合计', '', '', `${fmt(data.advanceTotal)} 元`],
    footerText: `HND 生产助手 · 导出 ${exportStamp()}`,
  }
}

async function buildCardImage(kind) {
  const model = kind === 'estimate' ? buildEstimateCardModel() : buildActualCardModel()
  if (!model) {
    throw new Error(kind === 'estimate' ? '这个月还没有预提单，先补抄表' : '这个月还没有实际电费，先录一次再存图')
  }
  const path = await renderShareCard({ instance, model })
  if (!path) throw new Error('图片没生成出来，再点一次')
  return path
}

/* 长按菜单（2026-12-10）：贴着手指出来的小气泡
 * 为什么不用 uni.showActionSheet：它是原生底部菜单，从屏幕底上升起，跟「按住这张卡」
 * 的位置没关系，按住卡却看屏幕底下，视线要跳一次；使用方要的就是手指旁边那一小块。
 * 为什么白底：本页是浅色纸感，深色气泡像从别的 App 借来的，还会和卡里的大数字抢。 */

const MENU_WIDTH = 152
const MENU_HEIGHT = 98

/** 长按自己计时，不用 @longpress（2026-12-10 真机反馈：只震了一下、没出菜单）
 * 为什么不用 @longpress：它是框架合成的事件，卡外面还套着一层横向滑动容器，
 * 真机上它可能被滑动/选中手势吃掉，于是「按住了但什么都没发生」。
 * 自己按下计时、手指一挪就取消，既稳，又能顺手拿到手指坐标。 */
const LONG_PRESS_MS = 380
const PRESS_SLOP = 10

const cardMenu = ref({ visible: false, kind: 'actual', left: 0, top: 0, above: true, arrowX: MENU_WIDTH / 2 })
let pressPoint = { x: 0, y: 0 }
let pressOrigin = null
let pressTimer = null
let menuOpenedAt = 0
let maskArmed = false

function clearPressTimer() {
  if (pressTimer) {
    clearTimeout(pressTimer)
    pressTimer = null
  }
}

/** 手指按下的那一点：记下来，气泡才知道该从哪儿冒出来 */
function onCardPressStart(kind, event) {
  const touch = event?.touches?.[0] || event?.changedTouches?.[0]
  if (!touch) return
  const x = Number(touch.clientX ?? touch.pageX ?? 0)
  const y = Number(touch.clientY ?? touch.pageY ?? 0)
  pressPoint = { x, y }
  pressOrigin = { x, y }
  clearPressTimer()
  pressTimer = setTimeout(() => {
    pressTimer = null
    openCardSheet(kind)
  }, LONG_PRESS_MS)
}

/** 手指挪超过 10px 就算滑动，不是长按 —— 别让人滑页面时突然冒出菜单 */
function onCardPressMove(event) {
  if (!pressTimer || !pressOrigin) return
  const touch = event?.touches?.[0]
  if (!touch) return
  const x = Number(touch.clientX ?? touch.pageX ?? 0)
  const y = Number(touch.clientY ?? touch.pageY ?? 0)
  if (Math.abs(x - pressOrigin.x) > PRESS_SLOP || Math.abs(y - pressOrigin.y) > PRESS_SLOP) clearPressTimer()
}

function onCardPressEnd() {
  clearPressTimer()
}

function openCardSheet(kind) {
  const ready = kind === 'estimate' ? Boolean(bill.value) : Boolean(actual.value)
  if (!ready) return
  // 两条触发线（自己计时 + 框架 longpress）可能前后脚都到，第二次只当补一次位置
  const repeat = cardMenu.value.visible && Date.now() - menuOpenedAt < 400
  const info = uni.getSystemInfoSync() || {}
  const vw = Number(info.windowWidth) || 375
  const vh = Number(info.windowHeight) || 640
  const px = pressPoint.x > 0 && pressPoint.x < vw ? pressPoint.x : vw / 2
  const py = pressPoint.y > 0 && pressPoint.y < vh ? pressPoint.y : vh * 0.45
  // 上面放不下就翻到下面；左右贴边就把气泡整体往里推，箭头仍指着按住的那一点
  const above = py - MENU_HEIGHT - 24 > 56
  const left = Math.min(Math.max(px - MENU_WIDTH / 2, 12), Math.max(12, vw - MENU_WIDTH - 12))
  const wanted = above ? py - MENU_HEIGHT - 14 : py + 16
  // 兜底：不管坐标算出什么，都夹在屏幕里，宁可离手指远一点也不能跑出去
  const top = Math.min(Math.max(wanted, 60), Math.max(60, vh - MENU_HEIGHT - 20))
  cardMenu.value = {
    visible: true,
    kind,
    left,
    top,
    above,
    arrowX: Math.min(Math.max(px - left, 18), MENU_WIDTH - 18),
  }
  menuOpenedAt = Date.now()
  maskArmed = false
  if (repeat) return
  try {
    uni.vibrateShort({ type: 'light' })
  } catch {
    /* 老机器没这段震动，不影响菜单出来 */
  }
}

function closeCardMenu() {
  if (!cardMenu.value.visible) return
  cardMenu.value = { ...cardMenu.value, visible: false }
}

function onMenuMaskTap() {
  /* 关键：气泡是长按那一下冒出来的，抬手的同一次触摸还会补一个 tap 落在蒙层上。
   * 只按「时间」判（原来 260ms）挡不住慢慢抬手的人：按住 0.5 秒再松手就会当场关掉，
   * 表现就是「震了一下，什么都没看见」。改成按「新的触摸」判——蒙层必须再来一次
   * touchstart（也就是用户真的重新点了一下屏幕），这一下才算关闭。 */
  if (!maskArmed) return
  maskArmed = false
  closeCardMenu()
}

function onMenuMaskTouchStart() {
  maskArmed = true
}

function menuSave() {
  const kind = cardMenu.value.kind
  closeCardMenu()
  saveCardImage(kind)
}

function menuShare() {
  const kind = cardMenu.value.kind
  closeCardMenu()
  shareCardImage(kind)
}

function noop() {}

async function saveCardImage(kind = 'actual') {
  if (cardBusy.value) return
  cardBusy.value = true
  uni.showLoading({ title: '正在生成图片…', mask: true })
  let path = ''
  try {
    path = await buildCardImage(kind)
  } catch (e) {
    uni.hideLoading()
    cardBusy.value = false
    uni.showToast({ title: e?.message || '图片没生成出来，再点一次', icon: 'none' })
    return
  }
  uni.hideLoading()
  cardBusy.value = false
  try {
    await saveToAlbum(path)
    uni.showToast({ title: '已存到相册，可以发给好友了', icon: 'none' })
  } catch (e) {
    // 用户要的是把图发出去，卡在权限上没意义：直接换分享，别让他去翻设置
    if (isAlbumPermissionError(e)) {
      uni.showToast({ title: '相册权限没开，改用系统分享', icon: 'none' })
      sharePath(path, kind)
      return
    }
    uni.showToast({ title: '没存进相册，再点一次', icon: 'none' })
  }
}

async function shareCardImage(kind = 'actual') {
  if (cardBusy.value) return
  cardBusy.value = true
  uni.showLoading({ title: '正在生成图片…', mask: true })
  try {
    const path = await buildCardImage(kind)
    uni.hideLoading()
    sharePath(path, kind)
  } catch (e) {
    uni.hideLoading()
    uni.showToast({ title: e?.message || '图片没生成出来，再点一次', icon: 'none' })
  } finally {
    cardBusy.value = false
  }
}

function sharePath(path, kind = 'actual') {
  const summary = kind === 'estimate' ? `${month.value} 电费预提` : `${month.value} 国网实际电费`
  // #ifdef APP-PLUS
  uni.shareWithSystem({
    type: 'image',
    imageUrl: path,
    summary,
    fail: () => fallbackToAlbum(path),
  })
  // #endif
  // #ifndef APP-PLUS
  fallbackToAlbum(path)
  // #endif
}

function fallbackToAlbum(path) {
  saveToAlbum(path)
    .then(() => uni.showToast({ title: '已存到相册', icon: 'none' }))
    .catch(() => uni.showToast({ title: '这里分享不了，先存到相册吧', icon: 'none' }))
}

function saveToAlbum(filePath) {
  // #ifdef H5
  return Promise.reject(new Error('H5 没有相册'))
  // #endif
  return new Promise((resolve, reject) => {
    uni.saveImageToPhotosAlbum({ filePath, success: resolve, fail: reject })
  })
}

function isAlbumPermissionError(error) {
  const message = String(error?.errMsg || error?.message || '')
  return /auth|deny|denied|permission/i.test(message)
}

/** 往月点一下就切到那个月，仍停在预提单页签 */
function jumpToMonth(target) {
  if (!target || target === month.value) return
  month.value = target
  view.value = 'bill'
  load()
}

function fmt(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return Math.round(n).toLocaleString('zh-CN')
}

function fmt2(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** 汇总页的四组（从预提单拿，口径与 PC 一致） */
const groupRows = computed(() => bill.value?.shares || [])

/** 占比条：以四组之和为分母（金额归一的口径） */
function groupRatio(row) {
  const sum = Number(bill.value?.groupSum || 0)
  return sum > 0 ? (Number(row.estimateKwh || 0) / sum) * 100 : 0
}

/*
 * 四组分摊为什么能点开：
 * 负值只有一个来源 —— 「其它」是倒挤项（总电量 − 八项分表）。
 * 所以页面必须让人一眼看到「哪块表把哪一列顶上去」，否则只能反推。
 */
const openGroup = ref('')

function toggleGroup(section) {
  openGroup.value = openGroup.value === section ? '' : section
}

/** 分表列 → 归属组（后端 groupColumns 原样返回） */
function groupColumns(section) {
  return bill.value?.groupColumns?.[section] || []
}

function hasOther(section) {
  return groupColumns(section).includes('其它')
}

/** 本期各表的增量，按绝对值从大到小；跳变 = 单块表增量超过总电量 25% */
function groupMeters(section) {
  const cols = groupColumns(section)
  const total = Number(bill.value?.doneTotal || 0)
  const rows = (bill.value?.lastPeriodMeters || [])
    .filter((m) => cols.includes(m.column))
    .map((m) => {
      const usage = Number(m.usageQty || 0)
      return {
        // 带上 id 与读数：被标黄的那一行要能就地改（改的就是这条读数）
        id: m.id,
        reading: m.reading,
        prevReading: m.prevReading,
        readDate: m.readDate,
        meterNo: m.meterNo,
        meterName: m.meterName || '',
        raw: usage,
        usageText: `${usage > 0 ? '+' : ''}${fmt(usage)} 度`,
        pairText: `${fmt2(m.prevReading)} → ${fmt2(m.reading)}　${m.readDate || ''}`,
        jump: total > 0 && Math.abs(usage) >= total * 0.25,
      }
    })
  return rows.sort((a, b) => Math.abs(b.raw) - Math.abs(a.raw))
}

/** 「其它」本期值（doneByColumn 里就是倒挤出来的那个数） */
const otherValue = computed(() => Number(bill.value?.doneByColumn?.['其它'] ?? 0))

/** 八项分表之和：总电量 − 其它 */
const otherTermsSum = computed(() => Number(bill.value?.doneTotal || 0) - otherValue.value)

const otherFormula = computed(
  () => `总电量 ${fmt(bill.value?.doneTotal)} − 八项分表 ${fmt(otherTermsSum.value)} = ${fmt(otherValue.value)}`,
)

/** 跳得最猛的那块表，用来把负值指到具体表上 */
const worstMeter = computed(() => {
  const list = groupMeters('公用工程').concat(groupMeters('一车间'), groupMeters('二车间'), groupMeters('乙炔车间'))
  const seen = new Set()
  let worst = null
  for (const m of list) {
    if (seen.has(m.meterNo)) continue
    seen.add(m.meterNo)
    if (!worst || Math.abs(m.raw) > Math.abs(worst.raw)) worst = m
  }
  return worst
})

const negativeHint = computed(() => {
  if (otherValue.value >= 0) return ''
  const worst = worstMeter.value
  const who = worst ? `${worst.meterNo} 号表（${worst.meterName}）本期 ${worst.usageText}` : ''
  return `「其它」为负：八项分表加起来 ${fmt(otherTermsSum.value)} 度，比总表 ${fmt(bill.value?.doneTotal)} 度还多，差额只能记成负数。${who ? `先核 ${who} 的读数是否抄错。` : ''}`
})

/**
 * 改一条已抄的读数（2026-11-13）。
 *
 * 为什么要有：13 号表把 6080 抄成了实际 608，页面上就整片变负，
 * 而当时 App 里没有任何地方能改 —— 只能看着错数据算下去。
 * 现在在预提单下钻里直接改：改完后端会连带重算下一条的用量，这里重新拉一遍账单。
 */
const fixTarget = ref(null)
const fixValue = ref('')
const fixSaving = ref(false)

function openFix(m) {
  if (!m?.id) return
  fixTarget.value = m
  fixValue.value = String(m.reading ?? '')
}

function closeFix() {
  fixTarget.value = null
  fixValue.value = ''
}

/** 改完这一行会变成多少度：手感上的即时反馈，不参与计算 */
const fixPreview = computed(() => {
  const m = fixTarget.value
  const next = Number(fixValue.value)
  if (!m || !Number.isFinite(next) || next <= 0) return ''
  const prev = Number(m.prevReading)
  if (!Number.isFinite(prev)) return ''
  const delta = next - prev
  return `本期将记 ${delta >= 0 ? '+' : ''}${fmt2(delta)} 度（表盘差，乘倍率后才是用电量）`
})

async function saveFix() {
  const m = fixTarget.value
  const next = Number(fixValue.value)
  if (!m || !Number.isFinite(next) || next <= 0) {
    uni.showToast({ title: '填一个大于 0 的读数', icon: 'none' })
    return
  }
  if (fixSaving.value) return
  fixSaving.value = true
  try {
    await request.put(`/api/electricity/readings/${m.id}`, { reading: next })
    uni.showToast({ title: '已改，正在重算', icon: 'none' })
    closeFix()
    await load()
  } catch (e) {
    uni.showToast({ title: e?.response?.data?.msg || '改不了，稍后再试', icon: 'none' })
  } finally {
    fixSaving.value = false
  }
}

/** 分类汇总：每期卡片，展示总电量 + 前四列，点开看全部 */
const expandedPeriod = ref('')
function togglePeriod(key) {
  expandedPeriod.value = expandedPeriod.value === key ? '' : key
}

/** 一个期卡片里要展示的列（手机上先给最能看懂的几列） */
const COMPACT_COLUMNS = ['总电量', '公用工程', '乙炔车间', '1#厂房', '2#厂房', '其它']

function columnOf(period, name) {
  return Number(period?.values?.[name] || 0)
}

/** 全部列（详情用） */
const allColumns = computed(() => (monthly.value?.rows || []).filter((r) => !r.viewOnly))

function goRead() {
  uni.navigateTo({ url: '/pages/meterRead/meterRead' })
}

/*
 * 返回手势优先级（2026-11-18）：改读数浮层开着时，边缘内滑只关浮层，不退出页面。
 */
function registerPopup(id, open, close) {
  if (open) pushPopup(id, close)
  else removePopup(id)
}

watch(fixTarget, (target) => registerPopup('elec-fix', !!target, () => { fixTarget.value = null }))
// 长按气泡也是弹窗：返回键先关它，别直接退出电费页
watch(() => cardMenu.value.visible, (open) => registerPopup('elec-menu', open, closeCardMenu))

onBackPress(() => {
  // 统一走全局守卫（2026-11-18 全局化）：有弹窗先关弹窗，没弹窗就交回框架返回上一页
  return handleGlobalBack() !== 'root'
})
// 极简标题（2026-11-18）：顶栏只剩一行居中文字，抽屉入口改为左侧边缘右滑
const { frameStyle } = usePageFrame()
const { onTouchStart: onEdgeStart, onTouchEnd: onEdgeEnd } = useEdgeSwipe(() => uni.navigateBack())

</script>

<template>
  <view :class="['el-page', themeClass]" :style="[themeVars, frameStyle]" @touchstart="onEdgeStart" @touchend="onEdgeEnd">
    <PageTitle title="电费" />
    <LoadingMask v-if="loading" />

    <!-- 顶部：月份切换 -->
    <view class="el-head">
      <view class="el-month">
        <view class="el-month-btn" hover-class="el-tap" @tap="shiftMonth(-1)">‹</view>
        <text class="el-month-text">{{ month }}</text>
        <view class="el-month-btn" :class="{ 'el-month-btn--off': month >= currentMonth() }" hover-class="el-tap" @tap="shiftMonth(1)">
          ›
        </view>
      </view>
      <view v-if="canWrite" class="el-read" hover-class="el-tap" @tap="goRead">去抄表</view>
      <view v-else class="el-read el-read--off">抄表需授权</view>
    </view>

    <!-- 自动回退提示（本月还没抄表时） -->
    <view v-if=fallbackHint class=el-fallback>
      <text class=el-fallback-text>{{ fallbackHint }}</text>
    </view>

    <!-- 页签 -->
    <view class="el-tabs">
      <!-- 滑块（2026-11-06）：位置 = 当前页签索引，切换时平移一格 -->
      <view class="el-tabs-thumb" :style="thumbStyle"></view>
      <view
        v-for="tab in TABS"
        :key="tab.key"
        class="el-tab"
        :class="{ 'el-tab--active': view === tab.key }"
        @tap="view = tab.key"
      >
        {{ tab.label }}
      </view>
    </view>

    <PanelState v-if="errorText" type="error" :title="errorText" description="下拉可重试" />
    <PanelState v-else-if="!loading && !monthly" type="empty" title="这个月还没有抄表数据" description="换个月份，或先在 PC 上录入" />

        <view
      v-else-if="monthly"
      class="el-swipe"
      :style="swipeStyle"
      @touchstart.stop="onTabTouchStart"
      @touchmove.stop="onTabTouchMove"
      @touchend.stop="onTabTouchEnd"
    >

      <!-- ============ 汇总 ============ -->
      <view v-if="view === 'overview'" class="el-body">
        <view class="el-hero">
          <text class="el-hero-label">本月总电量</text>
          <view class="el-hero-value">
            {{ fmt(monthly.total) }}<text class="el-hero-unit">度</text>
          </view>
          <view v-if="showMoney" class="el-hero-sub">
            预估电费 {{ fmt(bill?.advanceTotal) }} 元 · 单价 {{ bill?.price || '—' }} 元/度
          </view>
          <view v-else class="el-hero-sub">约 {{ fmt(monthly.total / 1000) }} 千度</view>
        </view>

        <!-- 四组 + 占比条 -->
        <view class="el-card">
          <view class="el-card-title">四组用量</view>
          <view v-for="row in groupRows" :key="row.section" class="el-bar-row">
            <view class="el-bar-head">
              <text class="el-bar-name">{{ row.section }}</text>
              <text class="el-bar-value">{{ fmt(row.estimateKwh) }} 度</text>
            </view>
            <view class="el-bar-track">
              <view class="el-bar-fill" :style="{ width: Math.max(2, groupRatio(row)) + '%' }"></view>
            </view>
            <view class="el-bar-foot">
              <text class="el-bar-pct">{{ Math.round(groupRatio(row)) }}%</text>
              <text v-if="showMoney" class="el-bar-money">{{ fmt(row.amount) }} 元</text>
            </view>
          </view>
        </view>

        <!-- 分类汇总的一行摘要（点击切到该页签） -->
        <view class="el-card el-link" hover-class="el-tap" @tap="view = 'monthly'">
          <view class="el-card-title">分类汇总</view>
          <view class="el-link-sub">{{ monthly.periods.length }} 期明细，点开看每期各区域用量 ›</view>
        </view>

        <view v-if="bill" class="el-card el-link" hover-class="el-tap" @tap="view = 'bill'">
          <view class="el-card-title">预提单</view>
          <view class="el-link-sub">
            <template v-if="showMoney">建议预提 {{ fmt(bill.advanceTotal) }} 元 ›</template>
            <template v-else>预估 {{ fmt(bill.estimateKwh) }} 度 ›</template>
          </view>
        </view>

        <!--
          抄表入口（2026-11-04）
          使用方是管理员却说「没看到抄表」：原来的入口只有「抽屉最底部一行灰色小字」和
          「右上角一个小按钮」，太隐蔽。这里放一张明显的卡 + 大按钮。
          只有 admin 或被授予「抄表员」的人看到；别人看到的是"需要管理员授权"。
        -->
        <view class="el-card el-read-card">
          <view class="el-card-title">抄表</view>
          <view class="el-read-desc">
            <template v-if="canWrite">
              38 块表（37 块按编号 + 150车间那块不编号）按顺序读，右滑提交、左滑跳过，可以拍照存档
            </template>
            <template v-else>抄表需要管理员授权（我在 PC「电表台账」页底部授权）</template>
          </view>
          <view
            v-if="canWrite"
            class="el-read-btn"
            hover-class="el-tap"
            @tap="goRead"
          >
            开始抄表
          </view>
          <view v-else class="el-read-btn el-read-btn--off">无权限</view>
        </view>
      </view>

      <!-- ============ 分类汇总 ============ -->
      <view v-else-if="view === 'monthly'" class="el-body">
        <view
          v-for="(period, index) in monthly.periods"
          :key="period.from + period.to"
          class="el-period"
        >
          <view class="el-period-head" hover-class="el-tap" @tap="togglePeriod(period.from + period.to)">
            <view>
              <text class="el-period-name">第 {{ index + 1 }} 周</text>
              <text class="el-period-date">{{ period.from.slice(5) }} → {{ period.to.slice(5) }}</text>
            </view>
            <view class="el-period-total">
              <text class="el-period-kwh">{{ fmt(columnOf(period, '总电量')) }}</text>
              <text class="el-period-unit">度</text>
            </view>
          </view>

          <view class="el-period-grid">
            <view v-for="name in COMPACT_COLUMNS" :key="name" class="el-period-cell">
              <text class="el-period-cell-name">{{ name }}</text>
              <text class="el-period-cell-value">{{ fmt(columnOf(period, name)) }}</text>
            </view>
          </view>

          <!-- 展开：全部 9 列（不含两只"只看运转"的空压机） -->
          <view v-if="expandedPeriod === period.from + period.to" class="el-period-all">
            <view v-for="col in allColumns" :key="col.name" class="el-period-all-row">
              <text class="el-period-all-name">{{ col.name }}</text>
              <text class="el-period-all-value">{{ fmt(columnOf(period, col.name)) }}</text>
            </view>
          </view>
        </view>

        <!-- 合计 -->
        <view class="el-total">
          <text class="el-total-label">合计</text>
          <text class="el-total-value">{{ fmt(monthly.total) }} 度</text>
        </view>
      </view>

      <!-- ============ 预提单 ============ -->
      <view v-else-if="view === 'bill' && bill" class="el-body">
        <view class="el-hero el-hero--bill" @touchstart="onCardPressStart('estimate', $event)"
          @touchmove="onCardPressMove" @touchend="onCardPressEnd" @touchcancel="onCardPressEnd"
          @longpress="openCardSheet('estimate')">
          <text class="el-hero-label">
            {{ showMoney ? '建议预提（走 OA 的数）' : '预估总电量' }}
          </text>
          <view class="el-hero-value">
            <template v-if="showMoney">{{ fmt(bill.advanceTotal) }}<text class="el-hero-unit">元</text></template>
            <template v-else>{{ fmt(bill.estimateKwh) }}<text class="el-hero-unit">度</text></template>
          </view>
          <view class="el-hero-sub">
            区间 {{ bill.from }} → {{ bill.to }}<text v-if="bill.headDays > 0 || bill.tailDays > 0">（含<text v-if="bill.headDays > 0">月初补 {{ bill.headDays }} 天</text><text v-if="bill.headDays > 0 && bill.tailDays > 0">、</text><text v-if="bill.tailDays > 0">月末补 {{ bill.tailDays }} 天</text>）</text>
          </view>
          <view v-if="showMoney" class="el-hero-hint">长按可存成图片发给车间或财务</view>
        </view>

        <view class="el-card">
          <view class="el-card-title">算法链</view>
          <view class="el-trace-row">
            <text class="el-trace-name">已抄总电量</text>
            <text class="el-trace-value">{{ fmt(bill.doneTotal) }} 度</text>
          </view>
          <view v-if="bill.headDays > 0" class="el-trace-row">
            <text class="el-trace-name">月初补 {{ bill.headDays }} 天</text>
            <text class="el-trace-value">{{ fmt(bill.headTotal) }} 度</text>
          </view>
          <view v-if="bill.headDays > 0" class="el-trace-sub">
            月初那几天没有抄表记录，按第一期日均补齐，不按更早的长周期
          </view>
          <view class="el-trace-row">
            <text class="el-trace-name">月末补 {{ bill.tailDays }} 天</text>
            <text class="el-trace-value">{{ fmt(bill.tailTotal) }} 度</text>
          </view>
          <view v-if="bill.tailDays > 0" class="el-trace-sub">
            按最后一期日均 {{ fmt2(bill.lastDailyKwh) }} 度 × {{ bill.tailDays }} 天外推
          </view>
          <view class="el-trace-row">
            <text class="el-trace-name">预估总电量</text>
            <text class="el-trace-value">{{ fmt(bill.estimateKwh) }} 度</text>
          </view>
          <view class="el-trace-row">
            <text class="el-trace-name">× 1.05</text>
            <text class="el-trace-value">{{ fmt(bill.advanceKwh) }} 度</text>
          </view>
          <view
            class="el-trace-row"
            :class="{ 'el-trace-row--tap': showMoney }"
            @click="openPrice"
          >
            <text class="el-trace-name">
              命中电价<text v-if="bill.priceManual" class="el-trace-tag">手动</text>
            </text>
            <text class="el-trace-value">
              {{ bill.price }} 元/度<text v-if="showMoney" class="el-trace-edit">改 ›</text>
            </text>
          </view>
          <view v-if="showMoney" class="el-trace-row">
            <text class="el-trace-name">理论电费</text>
            <text class="el-trace-value">{{ fmt2(bill.amount) }} 元</text>
          </view>
          <view v-if="showMoney" class="el-trace-row el-trace-row--strong">
            <text class="el-trace-name">万位向上取整</text>
            <text class="el-trace-value">{{ fmt(bill.advanceTotal) }} 元</text>
          </view>
        </view>

        <view class="el-card">
          <view class="el-card-title">四组分摊</view>
          <view v-for="row in groupRows" :key="row.section">
            <view class="el-share-row" @click="toggleGroup(row.section)">
              <text class="el-share-name">
                {{ row.section }}<text class="el-share-caret">{{ openGroup === row.section ? '▾' : '▸' }}</text>
              </text>
              <text class="el-share-kwh">{{ fmt(row.estimateKwh) }} 度</text>
              <text class="el-share-pct">{{ Math.round(Number(row.ratio) * 100) }}%</text>
              <text v-if="showMoney" class="el-share-money">{{ fmt(row.amount) }} 元</text>
            </view>
            <view v-if="openGroup === row.section" class="el-share-detail">
              <view
                v-for="m in groupMeters(row.section)"
                :key="m.meterNo"
                class="el-detail-row"
                :class="{ 'el-detail-row--jump': m.jump }"
              >
                <view class="el-detail-main">
                  <text class="el-detail-name">{{ m.meterNo }} {{ m.meterName }}</text>
                  <text class="el-detail-usage">{{ m.usageText }}</text>
                  <text v-if="m.id" class="el-detail-fix" @click.stop="openFix(m)">改</text>
                </view>
                <view class="el-detail-sub">{{ m.pairText }}</view>
                <view v-if="m.jump" class="el-detail-flag">读数跳变，先核这块</view>
              </view>
              <view v-if="hasOther(row.section)" class="el-detail-row el-detail-row--other">
                <view class="el-detail-main">
                  <text class="el-detail-name">其它（倒挤）</text>
                  <text class="el-detail-usage">{{ fmt(otherValue) }} 度</text>
                </view>
                <view class="el-detail-sub">{{ otherFormula }}</view>
              </view>
            </view>
          </view>
          <view class="el-share-note">
            公用工程 = 公用工程 + 中控 + 污水 + 办公 + 其它；一车间 = 2# + 4#；二车间 = 1#；乙炔 = 乙炔
          </view>
          <view v-if="negativeHint" class="el-share-warn">{{ negativeHint }}</view>
        </view>

        <!--
          国网实际电费（2026-12-04）
          国网每个月只给一个总额，四组各摊多少要按预提那版比例算。
          所以这里只让人填两个数（总额、电量选填），分账结果当场给出来，
          不用先保存再回去看自己算得对不对。
        -->
        <view v-if="showMoney" class="el-card" @touchstart="onCardPressStart('actual', $event)"
          @touchmove="onCardPressMove" @touchend="onCardPressEnd" @touchcancel="onCardPressEnd"
          @longpress="openCardSheet('actual')">
          <view class="el-card-head">
            <view class="el-card-title">国网实际电费</view>
          </view>

          <template v-if="actual">
            <view class="el-actual-total">
              <text class="el-actual-amount">{{ fmt2(actual.totalAmount) }}</text>
              <text class="el-actual-unit">元</text>
            </view>
            <view class="el-actual-sub">
              <text>{{ actual.month }} 国网账单</text>
              <template v-if="actual.unitPrice">
                <text class="el-actual-dot">·</text>
                <text>单价 {{ actual.unitPrice }} 元/度</text>
              </template>
              <template v-if="actual.totalKwh">
                <text class="el-actual-dot">·</text>
                <text>{{ fmt(actual.totalKwh) }} 度</text>
              </template>
            </view>

            <view class="el-actual-row el-actual-row--head">
              <text class="el-actual-name">组</text>
              <text class="el-actual-pct">比例</text>
              <text class="el-actual-money">实际</text>
            </view>
            <view v-for="row in actual.shares" :key="row.section" class="el-actual-row">
              <text class="el-actual-name">{{ row.section }}</text>
              <text class="el-actual-pct">{{ Math.round(Number(row.ratio) * 100) }}%</text>
              <text class="el-actual-money">{{ fmt2(row.actualAmount) }} 元</text>
            </view>
            <view class="el-actual-row el-actual-row--sum">
              <text class="el-actual-name">合计</text>
              <text class="el-actual-pct"></text>
              <text class="el-actual-money">{{ fmt2(actual.shareTotal) }} 元</text>
            </view>

            <view class="el-actual-note">
              比例锁在 {{ actual.lockedAt }} 那版预提单上；以后改总额也按它分，不会因为改读数变形。
            </view>
            <view class="el-actual-btn el-actual-btn--ghost" hover-class="el-tap" @tap="openActual">改金额</view>
            <view class="el-actual-hint">长按这张卡，可以存成图片发给车间或财务</view>
          </template>

          <template v-else>
            <view class="el-actual-empty">
              这个月的国网电费还没录。填一次总额，四组按上面这版预提比例自动分好，合计不会差一分。
            </view>
            <view class="el-actual-btn" hover-class="el-tap" @tap="openActual">录实际电费</view>
          </template>
        </view>

        <!-- 往月实际：只列录过的月份，点一下切过去，不给第二个列表页 -->
        <view v-if="showMoney && actualMonths.length" class="el-card">
          <view class="el-card-title">往月实际</view>
          <view
            v-for="row in actualMonths"
            :key="row.month"
            class="el-past-row"
            hover-class="el-tap"
            @tap="jumpToMonth(row.month)"
          >
            <text class="el-past-month">{{ row.month }}</text>
            <text class="el-past-money">{{ fmt2(row.totalAmount) }} 元</text>
            <text class="el-past-go">›</text>
          </view>
        </view>

        <view v-if="!showMoney" class="el-hint">
          电费金额只对管理员显示；你看到的是电量与单价，金额请找厂长或财务
        </view>
      </view>
        </view>

  <!--
    改读数（2026-11-13）：抄错的那一条就地改，不用去电脑上找表格。
    表单只有一格输入 —— 现场只需要把正确的表盘数填进来，其余由后端重算。
  -->
  <view v-if="fixTarget" class="el-fix-mask" @click="closeFix">
    <view class="el-fix-sheet" @click.stop>
      <view class="el-fix-head">
        <text class="el-fix-title">改读数</text>
        <text class="el-fix-close" @click="closeFix">关闭</text>
      </view>
      <view class="el-fix-meter">{{ fixTarget.meterNo }} {{ fixTarget.meterName }}</view>
      <view class="el-fix-meta">
        <text>上次 {{ fmt2(fixTarget.prevReading) }}</text>
        <text class="el-fix-dot">·</text>
        <text>{{ fixTarget.readDate || '' }}</text>
        <text class="el-fix-dot">·</text>
        <text>现在是 {{ fmt2(fixTarget.reading) }}</text>
      </view>
      <input
        v-model="fixValue"
        class="el-fix-input"
        type="digit"
        placeholder="填正确的表盘读数"
        :focus="true"
      />
      <view v-if="fixPreview" class="el-fix-preview">{{ fixPreview }}</view>
      <view class="el-fix-actions">
        <view class="el-fix-btn el-fix-btn--ghost" @click="closeFix">取消</view>
        <view class="el-fix-btn el-fix-btn--primary" :class="{ 'is-busy': fixSaving }" @click="saveFix">
          {{ fixSaving ? '保存中…' : '保存' }}
        </view>
      </view>
    </view>
  </view>

  <!--
    长按气泡（2026-12-10）：白色小卡片贴着按住的位置冒出来，箭头指着卡片。
    点气泡外面任意地方、或者按返回键都关掉；只做两件事，不塞第三项。
  -->
  <view v-if="cardMenu.visible" class="el-menu-mask" @touchstart="onMenuMaskTouchStart" @tap="onMenuMaskTap" @touchmove.stop="noop">
    <view
      class="el-menu"
      :class="{ 'el-menu--below': !cardMenu.above }"
      :style="{
        left: cardMenu.left + 'px',
        top: cardMenu.top + 'px',
        transformOrigin: cardMenu.arrowX + 'px ' + (cardMenu.above ? '100%' : '0'),
      }"
      @tap.stop
    >
      <view class="el-menu-arrow" :style="{ left: cardMenu.arrowX + 'px' }"></view>
      <view class="el-menu-item" @tap="menuSave">保存图片</view>
      <view class="el-menu-line"></view>
      <view class="el-menu-item" @tap="menuShare">分享给好友</view>
    </view>
  </view>

  <!--
    手填电价（2026-12-24，变更-303）
    点「命中电价」那一行进来；留空保存 = 恢复自动档位价。
  -->
  <AppPopup
    v-model="priceOpen"
    position="bottom"
    round
    custom-style="background-color: var(--ui-surface);"
    @close="priceOpen = false"
  >
    <view class="el-actual-sheet">
      <view class="el-fix-head">
        <text class="el-fix-title">改电价</text>
        <text class="el-fix-close" @click="priceOpen = false">关闭</text>
      </view>
      <view class="el-actual-sheet-month">{{ month }} 预提单</view>

      <text class="el-actual-label">每度电单价（元/度）</text>
      <input
        v-model="priceInput"
        class="el-fix-input"
        type="digit"
        placeholder="例如 0.9252"
        :focus="true"
      />
      <view class="el-price-hint">
        填这个月的实际电价，预提金额和四组分摊会立刻按它重算。留空保存 = 恢复自动档位价。
      </view>

      <view v-if="pricePreview" class="el-actual-preview">{{ pricePreview }}</view>

      <view class="el-fix-actions">
        <view class="el-fix-btn el-fix-btn--ghost" @click="priceOpen = false">取消</view>
        <view
          class="el-fix-btn el-fix-btn--primary"
          :class="{ 'is-busy': priceSaving }"
          @click="savePrice"
        >
          {{ priceSaving ? '保存中…' : '保存' }}
        </view>
      </view>
    </view>
  </AppPopup>

  <!--
    录实际电费（2026-12-04）
    账单只有一个总额，四组由后端按锁定的预提比例分；这里多给一行"分完是多少"的预览，
    填错一个数字当场就能看出来，不用保存完再回去对。
  -->
  <AppPopup
    v-model="actualOpen"
    position="bottom"
    round
    custom-style="background-color: var(--ui-surface);"
    @close="actualOpen = false"
  >
    <view class="el-actual-sheet">
      <view class="el-fix-head">
        <text class="el-fix-title">{{ actual ? '改实际电费' : '录实际电费' }}</text>
        <text class="el-fix-close" @click="actualOpen = false">关闭</text>
      </view>
      <view class="el-actual-sheet-month">{{ month }} 国网账单</view>

      <text class="el-actual-label">实际电费总额（元）</text>
      <input
        v-model="actualAmount"
        class="el-fix-input"
        type="digit"
        placeholder="照账单填，例如 20346.5"
        :focus="true"
      />

      <text class="el-actual-label">实际总电量（度，选填）</text>
      <input v-model="actualKwh" class="el-fix-input" type="digit" placeholder="填了能算实际单价" />

      <view v-if="actualPreview" class="el-actual-preview">{{ actualPreview }}</view>
      <view v-else-if="actualNoRatio" class="el-actual-preview el-actual-preview--warn">
        这个月还没有抄表数据，算不出四组比例。先补抄表，再回来录实际电费。
      </view>

      <view class="el-fix-actions">
        <view class="el-fix-btn el-fix-btn--ghost" @click="actualOpen = false">取消</view>
        <view
          class="el-fix-btn el-fix-btn--primary"
          :class="{ 'is-busy': actualSaving, 'is-disabled': actualNoRatio }"
          @click="saveActual"
        >
          {{ actualSaving ? '保存中…' : '保存' }}
        </view>
      </view>
    </view>
  </AppPopup>

    <!--
      分享卡画布：屏幕外，只给 canvasToTempFilePath 读像素。
      尺寸固定成卡片尺寸（750 × 660）：uni 的 canvas 像素尺寸在挂载那一刻就定了，
      之后按内容改 style 只会改 CSS 盒子，导出的还是原来那块。
    -->
    <canvas
      :canvas-id="SHARE_CARD_CANVAS_ID"
      :id="SHARE_CARD_CANVAS_ID"
      class="el-share-canvas"
      :style="`width:${SHARE_CARD_WIDTH}px;height:${SHARE_CARD_HEIGHT}px;`"
    ></canvas>
  </view>
</template>

<style scoped>
/*
 * 手机端样式：沿用全站暖纸基底与 --ui-* 变量，
 * 所有颜色都走变量（暗色主题自动跟随），字号用 px（rpx 在平板/大屏会缩得离谱）。
 */
.el-page {
  min-height: 100vh;
  padding-bottom: 24px;
  /*
   * 弥散背景（2026-11-04，使用方：「背景都改成弥散渐变色，当前的都好单调」）
   *
   * 配方与 uni.scss 的 @mixin scene-bg 同源（三团柔光：淡紫 / 暖琥珀 / 灰粉），
   * 这里多铺一团强调色柔光、并把定位从固定 px 换成百分比 ——
   * 手机屏幕宽窄差很大，固定 px 在小屏上会只剩一团。
   */
  background-color: var(--ui-scene-bg);
  background-image:
    radial-gradient(circle at 88% -6%, var(--ui-scene-blob-1) 0%, transparent 58%),
    radial-gradient(circle at 6% 12%, var(--ui-scene-blob-2) 0%, transparent 52%),
    radial-gradient(circle at 92% 62%, var(--ui-scene-blob-3) 0%, transparent 56%),
    radial-gradient(circle at 12% 92%, var(--ui-accent-soft) 0%, transparent 54%);
  background-repeat: no-repeat;
  background-attachment: scroll;
}

/* ===== 入场动画（2026-11-04）=====
 * 卡片轻微上浮 + 淡入，按出现顺序错开；不改变布局高度（只在 transform/opacity 上做）。
 * 系统开启「减少动态效果」时下面有兜底，直接出静态结果。
 */
@keyframes el-rise {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.el-hero,
.el-card,
.el-period,
.el-total,
.el-fallback {
  animation: el-rise 260ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.el-card:nth-of-type(1) {
  animation-delay: 40ms;
}

.el-card:nth-of-type(2) {
  animation-delay: 80ms;
}

.el-card:nth-of-type(3) {
  animation-delay: 120ms;
}

.el-card:nth-of-type(4) {
  animation-delay: 160ms;
}

@media (prefers-reduced-motion: reduce) {
  .el-hero,
  .el-card,
  .el-period,
  .el-total,
  .el-fallback {
    animation: none;
  }
}

.el-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px 8px;
}

.el-month {
  display: flex;
  align-items: center;
  gap: 4px;
}

.el-month-btn {
  width: 28px;
  height: 28px;
  line-height: 26px;
  text-align: center;
  border-radius: 8px;
  color: var(--ui-text-2);
  background: var(--ui-raise);
  border: 1px solid var(--ui-border);
  font-size: 16px;
}

.el-month-btn--off {
  opacity: 0.35;
}

.el-month-text {
  min-width: 84px;
  text-align: center;
  font-size: 15px;
  font-weight: 600;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}

.el-read {
  padding: 5px 12px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--ui-on-accent);
  background: var(--ui-accent);
}

.el-read--off {
  color: var(--ui-text-2);
  background: var(--ui-raise-2);
}

.el-tap {
  opacity: 0.72;
}

.el-fallback {
  margin: 0 16px 8px;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--ui-amber-50);
  border: 1px solid var(--ui-amber-200);
}

.el-fallback-text {
  font-size: 11px;
  line-height: 1.5;
  color: var(--ui-amber-800);
}

/* 页签滑块（2026-11-06） */

.el-tabs-thumb {
    /* 2026-11-06：滑块就是那个蓝色胶囊本身（页签自己不再上色，否则两层叠在一起、还错位） */
    position: absolute;
    top: 0;
    left: 16px;
    width: calc((100% - 32px) / 3);
    height: 32px;
    border-radius: 8px;
    background: var(--ui-accent);
    box-shadow: 0 2px 8px rgba(47, 106, 176, 0.28);
    transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
    pointer-events: none;
  }


/* 内容区手势容器：只让 transform 参与动画
 * touch-action: pan-y —— 纵向滚动交还浏览器，横向留给下面的翻页手势。
 * 不写这条时，Android WebView 会把整块内容当"可拖动区域"，纵向滚动容易被手势吞掉。
 */
.el-swipe {

  will-change: transform;

  touch-action: pan-y;

}


@media (prefers-reduced-motion: reduce) {

  .el-tabs-thumb {

    transition: none;

  }

}


.el-tabs {
    display: flex;
    gap: 0;
    padding: 0 10px 8px;
    position: relative;
    overflow: hidden;
  }

.el-tab {
    position: relative;
    z-index: 1;
    flex: 1;
    height: 32px;
    line-height: 32px;
    text-align: center;
    border-radius: 8px;
    font-size: 13px;
    color: var(--ui-text-2);
    background: transparent;
    transition: color 180ms ease;
  }

.el-tab--active {
    color: var(--ui-on-accent);
    font-weight: 600;
  }

.el-body {
  padding: 0 10px;
}

.el-hero {
  padding: 16px;
  border-radius: 12px;
  /* 2026-11-04：弥散背景下用不透明表面，否则彩光透进来、字发虚 */
  background: var(--ui-surface);
  border: 1px solid var(--ui-border);
  margin-bottom: 10px;
}

.el-hero--bill {
  border-color: var(--ui-accent);
}

.el-hero-hint {
  margin-top: 8px;
  font-size: 11px;
  color: var(--ui-text-3);
}

.el-hero-label {
  font-size: 12px;
  color: var(--ui-text-2);
}

.el-hero-value {
  margin-top: 4px;
  font-size: 30px;
  font-weight: 700;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
}

.el-hero-unit {
  margin-left: 4px;
  font-size: 13px;
  font-weight: 400;
  color: var(--ui-text-2);
}

.el-hero-sub {
  margin-top: 6px;
  font-size: 12px;
  color: var(--ui-text-2);
}

.el-card {
  padding: 14px;
  border-radius: 12px;
  /* 2026-11-04：弥散背景下用不透明表面，否则彩光透进来、字发虚 */
  background: var(--ui-surface);
  border: 1px solid var(--ui-border);
  margin-bottom: 10px;
}

.el-card-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text);
  margin-bottom: 10px;
}

.el-link-sub {
  font-size: 12px;
  color: var(--ui-text-2);
}

/* 横向条形 */
.el-bar-row {
  margin-bottom: 12px;
}

.el-bar-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  margin-bottom: 5px;
}

.el-bar-name {
  font-size: 13px;
  color: var(--ui-text);
}

.el-bar-value {
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}

.el-bar-track {
  height: 8px;
  border-radius: 4px;
  background: var(--ui-raise-2);
  overflow: hidden;
}

.el-bar-fill {
  height: 100%;
  border-radius: 4px;
  background: linear-gradient(90deg, var(--ui-accent), var(--ui-accent-2, var(--ui-accent)));
  /* 宽度变化有过渡：数据加载完是"长出来"，不是"啪"地出现（2026-11-04） */
  transition: width 500ms cubic-bezier(0.22, 1, 0.36, 1);
}

@media (prefers-reduced-motion: reduce) {
  .el-bar-fill {
    transition: none;
  }
}

.el-bar-foot {
  display: flex;
  justify-content: space-between;
  margin-top: 4px;
}

.el-bar-pct,
.el-bar-money {
  font-size: 11px;
  color: var(--ui-text-2);
  font-variant-numeric: tabular-nums;
}

/* 分类汇总：每期一张卡 */
.el-period {
  border-radius: 12px;
  /* 2026-11-04：弥散背景下用不透明表面，否则彩光透进来、字发虚 */
  background: var(--ui-surface);
  border: 1px solid var(--ui-border);
  margin-bottom: 10px;
  overflow: hidden;
}

.el-period-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 14px;
  border-bottom: 1px solid var(--ui-border);
}

.el-period-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text);
}

.el-period-date {
  margin-left: 8px;
  font-size: 11px;
  color: var(--ui-text-2);
  font-variant-numeric: tabular-nums;
}

.el-period-total {
  display: flex;
  align-items: baseline;
  gap: 2px;
}

.el-period-kwh {
  font-size: 17px;
  font-weight: 700;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}

.el-period-unit {
  font-size: 11px;
  color: var(--ui-text-2);
}

.el-period-grid {
  display: flex;
  flex-wrap: wrap;
  padding: 8px 8px 4px;
}

.el-period-cell {
  width: 33.33%;
  padding: 4px 6px;
  box-sizing: border-box;
}

.el-period-cell-name {
  display: block;
  font-size: 11px;
  color: var(--ui-text-2);
}

.el-period-cell-value {
  display: block;
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}

.el-period-all {
  border-top: 1px dashed var(--ui-border);
  padding: 6px 14px 10px;
}

.el-period-all-row {
  display: flex;
  justify-content: space-between;
  padding: 3px 0;
}

.el-period-all-name {
  font-size: 12px;
  color: var(--ui-text-2);
}

.el-period-all-value {
  font-size: 12px;
  font-weight: 600;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}

.el-total {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--ui-raise-2);
  border: 1px solid var(--ui-border);
}

.el-total-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text);
}

.el-total-value {
  font-size: 17px;
  font-weight: 700;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}

/* 预提单：算法链 */
.el-trace-row {
  display: flex;
  justify-content: space-between;
  padding: 5px 0;
  border-bottom: 1px dashed var(--ui-border);
}

/* 能点的那一行（命中电价）：整行可点，右边给个「改 ›」 */
.el-trace-row--tap {
  cursor: pointer;
}

.el-trace-tag {
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--ui-accent-soft, var(--ui-raise-2));
  color: var(--ui-accent);
  font-size: 11px;
}

.el-trace-edit {
  margin-left: 6px;
  color: var(--ui-accent);
  font-size: 12px;
}

/* 一行注脚：把「这个数是怎么外推出来的」写在算式下面，少一次心算 */
.el-trace-sub {
  padding: 2px 0 6px;
  font-size: 11px;
  color: var(--ui-text-3);
  border-bottom: 1px dashed var(--ui-border);
}

.el-trace-row:last-child {
  border-bottom: 0;
}

.el-trace-row--strong .el-trace-name,
.el-trace-row--strong .el-trace-value {
  color: var(--ui-text);
  font-weight: 700;
}

.el-trace-name {
  font-size: 12px;
  color: var(--ui-text-2);
}

.el-trace-value {
  font-size: 13px;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}

.el-share-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 0;
  border-bottom: 1px dashed var(--ui-border);
}

.el-share-row:last-of-type {
  border-bottom: 0;
}

/* 展开后这一组的分表清单：口径写在行内，不另开弹层 */
.el-share-detail {
  padding: 2px 0 8px;
  border-bottom: 1px dashed var(--ui-border);
}

.el-share-caret {
  margin-left: 6px;
  font-size: 10px;
  color: var(--ui-text-3);
}

.el-detail-row {
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--ui-raise-2);
}

.el-detail-row + .el-detail-row {
  margin-top: 4px;
}

.el-detail-row--other {
  background: transparent;
  border: 1px dashed var(--ui-border);
}

.el-detail-row--jump {
  background: var(--ui-amber-50);
}

.el-detail-main {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
}

.el-detail-name {
  flex: 1;
  font-size: 12px;
  color: var(--ui-text);
}

.el-detail-usage {
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text);
}

/* 「改」：只在有读数 id 的行出现；手指可点的最小块 32px 高 */
.el-detail-fix {
  margin-left: 2px;
  padding: 6px 10px;
  border-radius: 999px;
  background: var(--ui-raise);
  font-size: 12px;
  line-height: 1.2;
  color: var(--ui-accent);
}

/*
 * 改读数弹层（2026-11-13）
 * 现场只有一只手：底部弹出、一格输入、两个按钮；不用居中对话框（键盘弹起会顶到看不见）。
 */
.el-fix-mask {
  position: fixed;
  left: 0;
  right: 0;
  top: 0;
  bottom: 0;
  z-index: 60;
  display: flex;
  align-items: flex-end;
  background: rgba(28, 26, 24, 0.38);
}

.el-fix-sheet {
  width: 100%;
  padding: 12px 10px calc(12px + env(safe-area-inset-bottom, 0px));
  border-radius: 18px 18px 0 0;
  background: var(--ui-surface);
}

.el-fix-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.el-fix-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--ui-text);
}

.el-fix-close {
  padding: 4px 2px;
  font-size: 13px;
  color: var(--ui-text-3);
}

.el-fix-meter {
  margin-top: 10px;
  font-size: 14px;
  color: var(--ui-text);
}

.el-fix-meta {
  margin-top: 4px;
  font-size: 12px;
  color: var(--ui-text-3);
}

.el-fix-dot {
  margin: 0 6px;
}

.el-fix-input {
  margin-top: 12px;
  height: 46px;
  padding: 0 12px;
  border-radius: 10px;
  border: 2rpx solid var(--ui-border);
  background: var(--ui-raise-2);
  font-size: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text);
}

.el-fix-preview {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--ui-text-2);
}

.el-fix-actions {
  display: flex;
  gap: 10px;
  margin-top: 16px;
}

.el-fix-btn {
  flex: 1;
  height: 46px;
  line-height: 46px;
  text-align: center;
  border-radius: 999px;
  font-size: 15px;
}

.el-fix-btn--ghost {
  color: var(--ui-text-2);
  background: var(--ui-raise-2);
}

.el-fix-btn--primary {
  font-weight: 600;
  color: var(--ui-on-accent);
  background: var(--ui-accent);
}

.el-fix-btn--primary.is-busy {
  opacity: 0.7;
}

.el-detail-sub {
  margin-top: 2px;
  font-size: 11px;
  color: var(--ui-text-3);
}

.el-detail-flag {
  margin-top: 3px;
  font-size: 11px;
  color: var(--ui-amber-800);
}

.el-share-warn {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--ui-amber-800);
  background: var(--ui-amber-50);
}

.el-share-name {
  flex: 1;
  font-size: 13px;
  color: var(--ui-text);
}

.el-share-kwh,
.el-share-pct,
.el-share-money {
  font-size: 12px;
  color: var(--ui-text-2);
  font-variant-numeric: tabular-nums;
  margin-left: 10px;
}

.el-share-money {
  min-width: 76px;
  text-align: right;
  color: var(--ui-text);
  font-weight: 600;
}

.el-share-note {
  margin-top: 10px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--ui-text-2);
}

/* 抄表卡：这是给现场用的入口，必须显眼 */
.el-read-card {
  border-color: var(--ui-accent);
}

.el-read-desc {
  font-size: 12px;
  line-height: 1.6;
  color: var(--ui-text-2);
  margin-bottom: 12px;
}

.el-read-btn {
  height: 44px;
  line-height: 44px;
  text-align: center;
  border-radius: 10px;
  font-size: 15px;
  font-weight: 600;
  color: var(--ui-on-accent);
  background: var(--ui-accent);
}

.el-read-btn--off {
  color: var(--ui-text-2);
  background: var(--ui-raise-2);
}

.el-hint {
  padding: 10px 14px;
  border-radius: 10px;
  background: var(--ui-raise-2);
  font-size: 11px;
  line-height: 1.6;
  color: var(--ui-text-2);
}

/* ================= 国网实际电费（2026-12-04） ================= */
.el-actual-total {
  display: flex;
  align-items: baseline;
  gap: 4px;
}

.el-actual-amount {
  font-size: 30px;
  font-weight: 700;
  line-height: 1.15;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}

.el-actual-unit {
  font-size: 13px;
  color: var(--ui-text-2);
}

.el-actual-sub {
  margin-top: 2px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--ui-text-2);
  font-variant-numeric: tabular-nums;
}

.el-actual-dot {
  margin: 0 5px;
  color: var(--ui-text-3);
}

.el-actual-row {
  display: flex;
  align-items: center;
  padding: 6px 0;
  border-bottom: 1px dashed var(--ui-border);
}

.el-actual-row--head {
  margin-top: 8px;
  padding: 0 0 4px;
  border-bottom: 0;
}

.el-actual-row--head .el-actual-name,
.el-actual-row--head .el-actual-pct,
.el-actual-row--head .el-actual-money {
  font-size: 11px;
  color: var(--ui-text-3);
}

.el-actual-row--sum {
  border-bottom: 0;
  padding-top: 8px;
}

.el-actual-row--sum .el-actual-name,
.el-actual-row--sum .el-actual-money {
  font-weight: 700;
  color: var(--ui-text);
}

.el-actual-name {
  flex: 1;
  font-size: 13px;
  color: var(--ui-text);
}

.el-actual-pct {
  min-width: 46px;
  text-align: right;
  font-size: 12px;
  color: var(--ui-text-2);
  font-variant-numeric: tabular-nums;
}

.el-actual-money {
  min-width: 92px;
  text-align: right;
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}

.el-actual-note {
  margin-top: 10px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--ui-text-2);
}

.el-actual-empty {
  font-size: 12px;
  line-height: 1.65;
  color: var(--ui-text-2);
}

/* 标题行：标题占满，右边不再挂图标（2026-12-10 使用方否掉图标，只留长按） */
.el-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.el-actual-hint {
  margin-top: 10px;
  text-align: center;
  font-size: 11px;
  color: var(--ui-text-3);
}

/* 导出用画布：不参与布局，也别挡住点击 */
.el-share-canvas {
  position: fixed;
  top: 0;
  left: -10000px;
  pointer-events: none;
}

/* 长按气泡（2026-12-10）：白底 + 细边 + 浅影，料和页面里的卡片一样；
   箭头指着按住的那一点，贴边时气泡整体往里推，箭头跟着手指走，不会跑出屏幕。
   只做两件高频事，不塞第三项 —— 菜单越短，越不容易被误点。 */
.el-menu-mask {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 900;
  background: transparent;
}

/* 两张卡都关掉文字选中：安卓长按文字会先弹系统选中并震一下，和我们的气泡抢手势 */
.el-hero,
.el-card {
  -webkit-user-select: none;
  user-select: none;
}

.el-menu {
  position: fixed;
  width: 152px;
  padding: 4px;
  border-radius: 12px;
  background: var(--ui-surface);
  border: 1px solid rgba(20, 22, 28, 0.1);
  box-shadow: 0 14px 34px rgba(20, 22, 28, 0.18), 0 1px 3px rgba(20, 22, 28, 0.1);
  animation: el-menu-in 0.16s cubic-bezier(0.2, 0.9, 0.3, 1);
}

.el-menu-arrow {
  position: absolute;
  bottom: -5px;
  width: 10px;
  height: 10px;
  margin-left: -5px;
  background: var(--ui-surface);
  border-right: 1px solid rgba(20, 22, 28, 0.1);
  border-bottom: 1px solid rgba(20, 22, 28, 0.1);
  transform: rotate(45deg);
}

.el-menu--below .el-menu-arrow {
  top: -5px;
  bottom: auto;
  border-right: 0;
  border-bottom: 0;
  border-left: 1px solid rgba(20, 22, 28, 0.1);
  border-top: 1px solid rgba(20, 22, 28, 0.1);
}

.el-menu-item {
  height: 44px;
  line-height: 44px;
  border-radius: 8px;
  text-align: center;
  font-size: 15px;
  color: var(--ui-text);
}

.el-menu-line {
  height: 1px;
  margin: 0 10px;
  background: var(--ui-border);
}

@keyframes el-menu-in {
  from {
    opacity: 0;
    transform: scale(0.9);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

/* 两个按钮都按 44px 高：一只手在车间也点得中 */
.el-actual-btn {
  margin-top: 12px;
  height: 44px;
  line-height: 44px;
  text-align: center;
  border-radius: 10px;
  font-size: 15px;
  font-weight: 600;
  color: var(--ui-on-accent);
  background: var(--ui-accent);
}

.el-actual-btn--ghost {
  color: var(--ui-accent);
  background: var(--ui-raise-2);
}

/* 往月：一行一个月，整行可点 */
.el-past-row {
  display: flex;
  align-items: center;
  min-height: 44px;
  padding: 6px 0;
  border-bottom: 1px dashed var(--ui-border);
}

.el-past-row:last-child {
  border-bottom: 0;
}

.el-past-month {
  flex: 1;
  font-size: 13px;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}

.el-past-money {
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}

.el-past-go {
  margin-left: 8px;
  font-size: 15px;
  color: var(--ui-text-3);
}

/* 录入弹层 */
.el-actual-sheet {
  padding: 12px 14px calc(14px + env(safe-area-inset-bottom, 0px));
}

.el-actual-sheet-month {
  margin-top: 10px;
  font-size: 13px;
  color: var(--ui-text-2);
  font-variant-numeric: tabular-nums;
}

.el-actual-label {
  display: block;
  margin-top: 14px;
  font-size: 12px;
  color: var(--ui-text-2);
}

.el-price-hint {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--ui-text-3);
}

.el-actual-preview {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--ui-raise-2);
  font-size: 12px;
  line-height: 1.7;
  color: var(--ui-text-2);
  font-variant-numeric: tabular-nums;
  white-space: pre-line;
}

.el-actual-preview--warn {
  background: var(--ui-amber-50);
  color: var(--ui-amber-800);
  white-space: normal;
}

.el-fix-btn.is-disabled {
  opacity: 0.45;
}

</style>
