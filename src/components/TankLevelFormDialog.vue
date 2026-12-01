<script setup>
import { computed, getCurrentInstance, ref, watch } from 'vue'
import AppPopup from './AppPopup.vue'
import { useMessage, useToast } from 'wot-design-uni'
import dayjs from 'dayjs'
import DateField from './DateField.vue'
import PhotoGrid from './PhotoGrid.vue'
import { hasPerm } from '../api/auth'
import { uploadFile } from '../api/upload'
import { useEquipmentLedger } from '../composables/useEquipmentLedger'
import { useKeyboardLift } from '../composables/useKeyboardLift'
import { chooseImages } from '../utils/chooseImages'
import {
  TANK_LEVEL_LOCATIONS,
  buildTankLevelDraft,
  useTankLevelData,
} from '../composables/useTankLevelData'
import { useTankLevelImages } from '../composables/useTankLevelImages'
import { buildStampLines, CANVAS_EDGE, watermarkPhoto } from '../utils/photoWatermark'

/**
 * 月底储罐液位记录的新增 / 编辑表单（底部弹层）。
 *
 * <p>为什么不是电脑端那种行内编辑：手机上录一条要填 5 个字段（含日期），
 * 行内编辑得在横向滚动的表格里拖着填，误触概率高；弹层表单一次把字段铺开，
 * 与「图片解析」「物料选择」两处弹层的观感也统一。
 *
 * <p>一份弹层兼两用：有 `tank_level:edit` 权限时是可编辑表单，
 * 没有权限时同一层退化成只读详情（点行看详情不该被权限挡住）。
 *
 * <p>**所属 / 物料 / 容器编号三个字段不在界面上**（电脑端已按使用方要求撤掉这三栏），
 * 但草稿里原样带着并在提交时回传 —— 不带回去等于把库里这三列清成 NULL
 * （见 useTankLevelData 的 buildTankLevelDraft）。
 *
 * <p>变更-015（随电脑端 变更-012）在本文件上改了三处：
 *   ① 属地、容器名称改成「可填可选」——候选在同一弹层里**下钻**显示；
 *   ② 新增行可以先选照片，点一次「保存」即落库 + 传图；
 *   ③ 保存时若图没传上，只警告不报失败（数据已经存进去了）。
 */
const props = defineProps({
  modelValue: { type: Boolean, default: false },
  // 要编辑的记录；null = 新增
  record: { type: Object, default: null },
})

const emit = defineEmits(['update:modelValue'])

const toast = useToast()
const message = useMessage()

const {
  saveTankLevelRecord,
  deleteTankLevelRecord,
  fetchTankLevelRecords,
  fetchTankLevelSuggestions,
  tankLevelSuggestions,
  tankLevelTableData,
  fetchLastLocationByTank,
} = useTankLevelData()
const { uploadImagesForRecord, openImageDialog } = useTankLevelImages()
const {
  equipmentOptions,
  equipmentSearching,
  fetchEquipmentSuggestions,
  cancelEquipmentSearch,
} = useEquipmentLedger()

// 只挡按钮显隐与输入框可编辑，不是安全边界 —— 后端每个写接口各自鉴权
const canEdit = computed(() => hasPerm('tank_level:edit'))
const canDelete = computed(() => hasPerm('tank_level:delete'))
const readOnly = computed(() => !canEdit.value)

const isNew = computed(() => !props.record)

/*
 * 编辑态的张数：列表接口把图据一起带下来了（useTankLevelData 里 normalizeImageList 过），
 * 这里只读它的长度给「N 张」用；真正的看图 / 补拍交给页面级图据弹层，
 * 免得把水印、上传、删除的逻辑在表单里再抄一遍。
 */
const imageCount = computed(() => props.record?.images?.length || 0)

/** 编辑态进图据：这行本来就有 id，弹层直接用，不用等保存 */
function openRecordImages() {
  if (!props.record?.id) return
  openImageDialog(props.record)
}

const draft = ref(buildTankLevelDraft(null))
const saving = ref(false)
const deleting = ref(false)

/*
 * 「保存后继续录」(2026-10-21 使用方要求)：新增保存后**不关弹层**，清空液位与图据，
 * 停在表单里接着录下一个罐。停着不动必须给反馈，否则人会怀疑到底存没存 ——
 * 所以记两个数：本次已录入几条、刚保存的是哪台罐多少液位。
 *
 * 注意「本次」不是「今天」：真正的当日条数要额外查一次接口，这里不为了一个数字多打一次；
 * 本次会话内连续录几条是这个场景真正关心的量。
 */
const savedCount = ref(0)
const lastSavedText = ref('')

const title = computed(() => {
  if (isNew.value) return '新增液位记录'
  return readOnly.value ? '记录详情' : '编辑液位记录'
})

// 弹层里输入框会被软键盘盖住：弹层是 position: fixed 的，
// uni 的 adjust-position 只滚页面、对 fixed 元素无效（同物料选择弹层）
const {
  keyboardHeight: liftHeight,
  start: startKeyboardLift,
  stop: stopKeyboardLift,
} = useKeyboardLift()

const popupStyle = computed(() => {
  /*
   * height 必须是 86vh（不能只写 max-height）：弹层里中间那块 scroll-view 内部是
   * `height: 100%`，只有父级高度"确定"时才解析得出来；父级只有 max-height 时高度仍是
   * auto，内层就退化成内容高度、clientHeight == scrollHeight —— 表现是内容区被算成 0
   * （2026-11-18「只剩标题和底部按钮」）或者滚不动（2026-11-30「录第二条时卡住」），
   * 都是同一个原因。所以这里钉死 86vh，键盘弹起那条分支也必须有确定高度。
   */
  const base =
    'height: 86vh; max-height: 86vh; display: flex; flex-direction: column; background-color: var(--ui-sheet-fill); overscroll-behavior: contain;'
  const kb = liftHeight.value
  if (!kb) return base

  /*
   * 2026-10-21 修（使用方截图）：输入时键盘弹出，卡片被"挤到上面去"，标题行看不见。
   *
   * 原来的算法是「bottom = 键盘高度 + height = 100vh - 键盘高度 - 12px」——
   * 代入一下，顶边正好落在 12px。而状态栏（含刘海/挖孔）有 24~44px，
   * 于是弹层的头部（标题 + 关闭）被状态栏压住，看起来就是"卡片被顶到屏幕外"。
   *
   * 现在改成上下都钉：底边贴键盘上沿，顶边贴安全区下方。中间高度由两者相减得出，
   * 不再自己算 —— 算什么高度都会在某种机型上算错，而钉两条边在各平台都对。
   */
  /*
   * top 写两遍是有意的：老 Android WebView（< 69）不认 env()，整条声明会被丢弃，
   * 于是退回到前一条 56px（状态栏常见高度）。认识 env() 的机型走第二条，精确避让刘海。
   * CSS 的"无效声明整条忽略"在这里正好当成 fallback 用。
   */
  /*
   * height 也写两遍、并且必须写（2026-11-30）：
   * 光靠 top + bottom 钉出来的高度对盒子是对的，但对子级来说 height 仍是 auto，
   * scroll-view 的 100% 照样解析不出来 —— 也就是键盘开着时一样滚不动。
   * 这里把"两条边相减"的结果显式写出来，得到的才是确定高度；数值与 top 的两条 fallback 对齐。
   */
  return `${base} bottom: ${kb}px; top: 56px; top: calc(env(safe-area-inset-top, 0px) + 12px); height: calc(100vh - ${kb}px - 56px); height: calc(100vh - ${kb}px - env(safe-area-inset-top, 0px) - 12px); max-height: none; padding-bottom: 0;`
})

// ===== 输入即查的候选（2026-10-20 改版：取消「选择」按钮）=====
//
// 旧做法是「输入框 + 选择按钮 → 下钻到一个候选层」，一次选择要点三次：
// 点选择、找条目、点条目。使用方要求改成**聚焦即列全部、打字即收窄、点中即回填**，
// 少一层、少两次点击（原话：「输入的时候自动查询，不需要后面的选择」）。
//
// 候选直接铺在字段下方（跟着内容往下推），不做浮层：
//   · 浮层要 position: fixed/absolute + 遮挡判断，而弹层里的祖先带 transform 时会被钉住
//     （本仓踩过多次，见 DateField / DropdownMenu 的注释）；
//   · 弹层里可滚，候选再多也只是往下长，不存在被裁切的问题。
/*
 * 每次打开弹层都把"本次已录入"清零 —— 否则上一次会话的 3 条会带进来，
 * 让人以为这一轮也录过了。新增才需要这个计数，编辑（readOnly/编辑）不显示。
 */
watch(
  () => props.modelValue,
  (open) => {
    if (open && isNew.value) {
      savedCount.value = 0
      lastSavedText.value = ''
    }
  },
)

const activeField = ref('') // '' | 'location' | 'equipment'

// 失焦到点击命中之间有约 220ms 的窗口：手指点在候选上时，blur 先于 click 触发，
// 立刻收起列表会让这一下点空（手机上尤其明显）。所以延迟收，点中候选时再取消。
let blurTimer = null
const SUGGEST_HIDE_DELAY = 220

/** 属地候选：**库里出现过的** + 固定罐组字典（2026-10-20 起会记住手打过的属地） */
const locationCandidatePool = computed(() => {
  const merged = [...tankLevelSuggestions.value.locations, ...TANK_LEVEL_LOCATIONS]
  return merged.filter((item, index) => item && merged.indexOf(item) === index)
})

/** 属地候选：固定字典，按已输入的片段做包含匹配 */
const locationSuggestions = computed(() => {
  const keyword = String(draft.value.location ?? '').trim()
  if (!keyword) return locationCandidatePool.value
  return locationCandidatePool.value.filter((item) => item.includes(keyword))
})

/**
 * 容器名称候选 = 设备台账（后端按关键字查，带规格）+ **库里录过的名称**（可手打的新罐）。
 *
 * <p>两条来源缺一不可（2026-10-20，变更-129）：
 *   · 只有台账 → 现场临时编号/新装罐（台账还没录）打完下次就没了；
 *   · 只有历史 → 第一次录某台设备时没有任何候选。
 *
 * <p>空关键字时的排序是**刻意的**：台账前 5 条 + 只出现在历史里的名称。
 * 全按台账排的话，一屏 8 条全是台账，刚手打过的「171产品」永远在 8 条之外 ——
 * 使用方要的正是"下次能搜到/看到我自己打的那个名字"。
 */
const EQUIPMENT_SUGGEST_LIMIT = 8
/** 空关键字时台账占前几条（其余名额给历史里独有的名称） */
const EQUIPMENT_LEDGER_HEAD = 5

const equipmentCandidateNames = computed(() => {
  const keyword = String(draft.value.tankName ?? '').trim()
  const ledgerNames = equipmentOptions.value.map((option) => option.name).filter(Boolean)
  const historyOnly = tankLevelSuggestions.value.tankNames
    .filter((name) => !ledgerNames.includes(name))

  if (keyword) {
    const pool = [...ledgerNames, ...historyOnly]
      .filter((name, index, all) => all.indexOf(name) === index)
    return pool.filter((name) => name.includes(keyword))
  }

  return [...ledgerNames.slice(0, EQUIPMENT_LEDGER_HEAD), ...historyOnly]
})

const equipmentSuggestions = computed(() => {
  const current = String(draft.value.tankName ?? '').trim()
  return equipmentCandidateNames.value
    .filter((name) => name !== current)
    .slice(0, EQUIPMENT_SUGGEST_LIMIT)
    .map((name) => ({
      name,
      spec: equipmentOptions.value.find((option) => option.name === name)?.spec || '',
    }))
})

const equipmentMoreHint = computed(() => {
  const current = String(draft.value.tankName ?? '').trim()
  const hidden = equipmentCandidateNames.value.filter((name) => name !== current).length
    - equipmentSuggestions.value.length
  return hidden > 0 ? `还有 ${hidden} 个，继续输入可缩小范围` : ''
})

/** 聚焦：属地列全量；容器名称按当前输入立刻查一次（空关键字 = 全部） */
function showSuggestions(field) {
  clearTimeout(blurTimer)
  activeField.value = field
  if (field === 'equipment') fetchEquipmentSuggestions(String(draft.value.tankName ?? ''))
}

function hideSuggestionsSoon() {
  clearTimeout(blurTimer)
  blurTimer = setTimeout(() => {
    activeField.value = ''
  }, SUGGEST_HIDE_DELAY)
}

function pickLocation(location) {
  draft.value.location = location
  activeField.value = ''
  // 用户自己选了属地：从此不再被他那边自动覆盖
  locationAutoFilled.value = false
  lastLocationHint.value = ''
}

/*
 * 「填了容器名称就自动带出属地」（2026-10-21 使用方要求）。
 *
 * 数据来源：该容器**最近一条**液位记录的属地 —— 不用设备台账，因为台账的
 * 「车间/装置」（三甲车间、罐区）与液位记录的属地（1#4L、4#3L）不是同一个口径。
 *
 * 两条规矩（都是防"越权改用户输入"）：
 *   ① **只在属地为空、或属地是系统刚自动填进去的那一次**才覆盖；
 *      用户手打过属地（哪怕只是删了一个字）就再也不覆盖 —— 手填优先。
 *   ② 取不到就什么也不做，不弹错。这是辅助输入，不该打断填表。
 */
const locationAutoFilled = ref(false)
const lastLocationHint = ref('')
let locationLookupTimer = null
let locationLookupSeq = 0

async function fillLocationFromHistory(tankName) {
  const name = String(tankName ?? '').trim()
  if (!name) return

  const seq = ++locationLookupSeq
  const found = await fetchLastLocationByTank(name)
  // 期间又改了名字 / 关掉了弹层：这次结果作废
  if (seq !== locationLookupSeq || !props.modelValue) return
  if (!found) return
  if (String(draft.value.tankName ?? '').trim() !== name) return
  if (found === draft.value.location) {
    locationAutoFilled.value = true
    lastLocationHint.value = `属地沿用上次记录：${found}`
    return
  }

  const current = String(draft.value.location ?? '').trim()
  if (current && !locationAutoFilled.value) return // 手填过，不覆盖

  draft.value.location = found
  locationAutoFilled.value = true
  lastLocationHint.value = `属地按上次记录自动填：${found}（改了就以你填的为准）`
}

/*
 * ===== 图片识别容器名称（2026-10-21）=====
 *
 * 复用 myocr 的 `/api/ocr/recognize`（单据结构化接口）—— **不做服务端改造**。
 * 实测（生产，真罐体照）：它会把罐体上的字塞进 `items[].materialName`：
 *   {"items":[{"materialName":{"value":"三氯氢硅储罐B"}}]}
 * 字段名不对，但**字是准的**。于是：把返回里所有字符串抠出来 → 跟"名册"做模糊匹配
 * → 给候选列表让人点。名册 = 历史录过的容器名 + 设备台账，都是库里真实存在的写法。
 *
 * 为什么必须给候选而不是直接填第一名：罐名几百个，OCR 常错一两个字（"三氯氢硅"
 * vs "三氯氢硅"），直接填错的名字会污染数据，而且现场还得回头改。
 */
const ocrBusy = ref(false)
const ocrRawText = ref('')
const ocrCandidates = ref([]) // [{ name, score }]
/** 认过一次（成功或失败）才谈得上"没认出来"，否则一打开就报失败会很吵 */
const ocrTried = ref(false)

/** 名册：历史录过的容器名 + 设备台账里搜出来的（都去重） */
const tankNameRegistry = computed(() => {
  const set = new Set()
  for (const name of tankLevelSuggestions.value?.tankNames || []) {
    if (name) set.add(String(name).trim())
  }
  for (const option of equipmentOptions.value || []) {
    if (option?.name) set.add(String(option.name).trim())
  }
  return [...set]
})

/**
 * 「最近录过」的设备名（2026-12-01 使用方：认不出时别让人重新打字）。
 *
 * <p>顺序取两路：当前页记录（接口按录入时间倒序回来，最近的在最前）→ 库里出现过的全部容器名。
 * 两路都只在"辅助输入"里用，取不到就空着，不报错。
 */
const recentTankNameOptions = computed(() => {
  const out = []
  const seen = new Set()
  const push = (value) => {
    const name = String(value ?? '').trim()
    const key = normalizeName(name)
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(name)
  }
  for (const record of tankLevelTableData.value || []) push(record?.tankName)
  for (const name of tankLevelSuggestions.value?.tankNames || []) push(name)
  return out
})

/** 认不出时给的兜底候选：最近用过的 6 个，点一下就填 */
const ocrFallbackNames = computed(() => recentTankNameOptions.value.slice(0, 6))

/**
 * 罐名下面那三个"点一下即填"（2026-12-01 使用方：我录过几乎所有设备，从里面挑就行）。
 *
 * <p>只取 3 个：一眼扫完不用选；剩下的仍在识别兜底列表里。当前已填的那个排最前，
 * 这样"上次录的这台罐"永远在第一个位置。
 */
const quickTankNames = computed(() => {
  const current = String(draft.value.tankName ?? '').trim()
  const all = recentTankNameOptions.value
  if (!current) return all.slice(0, 3)
  const rest = all.filter((name) => normalizeName(name) !== normalizeName(current))
  return [all.find((name) => normalizeName(name) === normalizeName(current)) || current, ...rest].slice(0, 3)
})

/** 归一化：去所有空白、全角空格、统一大写 —— OCR 常在名字中间插空格 */
function normalizeName(value) {
  return String(value ?? '')
    .replace(/[\s\u3000]+/g, '')
    .toUpperCase()
}

/** 编辑距离，用于"认错一个字"的相似度 */
function distance(a, b) {
  const m = a.length
  const n = b.length
  if (!m) return n
  if (!n) return m
  let prev = Array.from({ length: n + 1 }, (_, i) => i)
  for (let i = 1; i <= m; i++) {
    const cur = [i]
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[n]
}

function similarity(a, b) {
  const x = normalizeName(a)
  const y = normalizeName(b)
  if (!x || !y) return 0
  if (x === y) return 1
  const maxLen = Math.max(x.length, y.length)
  const base = 1 - distance(x, y) / maxLen
  /*
   * 一边包含另一边（"171精蒸再沸器A" vs "精蒸再沸器A"）：给个下限，别被长度差压死。
   * 但下限不能是固定值（2026-12-01）：OCR 常只读到 3 个字（"二甲氨"、"平瓦"），
   * 固定 0.82 会让一堆罐名并列第一。改成按"覆盖了多少"算 —— 短的那方占得越满，分越高。
   * 两字及以下的碎片不参与包含命中（能命中半页罐名，等于噪声）。
   */
  if (x.includes(y) || y.includes(x)) {
    const shorter = Math.min(x.length, y.length)
    if (shorter >= 3) return Math.max(base, 0.6 + (0.4 * shorter) / maxLen)
  }
  return base
}

/** 从 OCR 返回体里抠出所有像"名字"的字符串 */
function collectOcrTexts(data) {
  const out = []
  const skip = /^(不存在|无|null|undefined|—|-)?$/
  const walk = (node) => {
    if (!node) return
    if (typeof node === 'string') {
      const value = node.trim()
      if (!skip.test(value) && !/^\d+(\.\d+)?$/.test(value) && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        out.push(value)
      }
      return
    }
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    if (typeof node === 'object') {
      Object.entries(node).forEach(([key, value]) => {
        // confidence / costMillis / engine 这些不是识别文本
        if (key === 'confidence' || key === 'costMillis' || key === 'engine') return
        walk(value)
      })
    }
  }
  walk(data)
  return [...new Set(out)]
}

/** 拿一张图去识别，结果落到候选列表 */
async function recognizeTankName(filePath, fileName) {
  if (!filePath || ocrBusy.value) return
  ocrBusy.value = true
  ocrTried.value = false
  ocrCandidates.value = []
  ocrRawText.value = ''

  try {
    /*
     * 走**本服务转发**，不是 myocr 的 /api/ocr/recognize：
     * 公网 443 前面还有一道 relay，它的 /api/ocr 上游是死的（实测 502）；
     * 而 /api/ocr-proxy/** 是新前缀，relay 按 /api 通配转发，由后端用容器名去访问 myocr。
     * 见 hnd_factory 的 OcrProxyService。
     */
    const res = await uploadFile({
      url: '/api/ocr-proxy/recognize',
      filePath,
      name: 'file',
      /*
       * tiles=3（2026-11-02）：让服务端切 3×3、每块放大 3 倍再识别。
       * 使用方站远处拍整台罐时，标牌只占画面 1.5%，直接识别会被读成「三用瓶组」；
       * 分块后含标牌的那块能稳定读出「三甲粗品罐」。代价是多几次 OCR、慢 1~2 秒。
       */
      formData: { fileName: fileName || 'tank.jpg', tiles: '3' },
    })

    const body = res.data || {}
    // 两种情况都要认：本服务的 {code,msg,data} 与 myocr 的 {code,message,data}
    if (body.code !== undefined && body.code !== 200) {
      throw new Error(body.msg || body.message || '识别失败')
    }
    if (body.success === false) {
      throw new Error(body.msg || '识别失败')
    }

    const texts = collectOcrTexts(body.data)
    ocrRawText.value = texts.join(' / ').slice(0, 80)

    const registry = tankNameRegistry.value
    const scored = []
    for (const text of texts) {
      for (const name of registry) {
        const score = similarity(text, name)
        if (score >= 0.5) scored.push({ name, score })
      }
    }
    /*
     * 2026-12-01 使用方截图：候选里全是「领料单 / 生产一部 / 张三 / M-001 / 钢板Q235」——
     * 那是**单据识别模板自带的示例字段**，不是罐体上的字。老代码把 OCR 原文无条件也塞进
     * 候选（`scored.push({ name: text, score: 0.5 })`），这些垃圾就以 50% 的分数排在最前面，
     * 真正对的「R54006 / 华耐德」反而被挤到看不见的位置。
     *
     * 所以候选**只从名册里出**：名册是他自己录过的容器名 + 设备台账，都是库里真实存在的写法，
     * 认错一个字也能对上（similarity 容错）。完全认不出（新罐）就走下面的兜底列表让人点选，
     * 不再拿 OCR 原文冒充候选 —— 宁可少给，不给错。
     */

    const seen = new Map()
    for (const item of scored) {
      const key = normalizeName(item.name)
      if (!seen.has(key) || seen.get(key).score < item.score) seen.set(key, item)
    }
    ocrCandidates.value = [...seen.values()].sort((a, b) => b.score - a.score).slice(0, 5)
  } catch (error) {
    toast.error(friendlyOcrError(error))
  } finally {
    ocrBusy.value = false
    ocrTried.value = true
  }
}

/**
 * 把后端的失败翻成一句人话。
 *
 * <p>2026-10-21 实测踩过：网关返回 **502 的 HTML 页面**，老代码直接把
 * `error.response.data.message` 弹出来 —— 手机上是一大段 `<html><head><title>502…`
 * （使用方截图报的正是这个）。所以这里先判断响应是不是 JSON，不是就按状态码给话。
 */
function friendlyOcrError(error) {
  const data = error?.response?.data
  if (data && typeof data === 'object') {
    const message = data.msg || data.message
    if (message) return String(message).slice(0, 80)
  }

  const status = error?.response?.status
  if (status === 502 || status === 503 || status === 504) {
    return '识别服务暂时不可用，请稍后重试（或直接手填）'
  }
  if (status === 401 || status === 403) {
    return '登录已过期或没有权限，请重新登录后再试'
  }
  if (status === 413) {
    return '图片太大，换一张再试'
  }
  if (error?.isNetworkError) {
    return '网络不通，请检查信号后重试'
  }
  const text = String(error?.message || '')
  // 兜底：任何像 HTML 的东西都不往界面上弹
  if (/<\/?[a-z][^>]*>/i.test(text) || text.length > 100) {
    return '识别失败，请稍后重试（或直接手填）'
  }
  return text || '识别失败，请稍后重试'
}

/** 识别面板里直接拍照/选图：拍到的图**同时进图据**（本来就是这张罐体照） */
function pickPhotoForOcr(source) {
  // 只认"名称牌"这一张，所以一次只要一张；多选反而要人再挑，没必要
  const options = {
    count: 1,
    sizeType: ['compressed'],
    sourceType: [source],
    success: (res) => {
      const paths = res.tempFilePaths || []
      if (!paths.length) return
      pendingPhotos.value = [...pendingPhotos.value, ...paths]
      recognizeTankName(paths[0], 'tank.jpg')
    },
  }
  // 相册这一支在 App 端要起手机自带相册（框架自绘的选图界面使用方不要），见 utils/chooseImages
  if (source === 'album') chooseImages(options)
  else uni.chooseImage(options)
}

/** 用户点了某个候选：填进容器名称，并顺带把属地填上（复用"填了容器名就带属地"） */
function applyOcrCandidate(name) {
  draft.value.tankName = name
  ocrCandidates.value = []
  ocrRawText.value = ''
  toast.success(`已填：${name}`)
  void fillLocationFromHistory(name)
}

/** 手输容器名称：停手 400ms 再查一次，避免每敲一个字都打接口 */
function scheduleLocationLookup() {
  clearTimeout(locationLookupTimer)
  locationLookupTimer = setTimeout(() => {
    const name = String(draft.value.tankName ?? '').trim()
    if (name.length >= 2) fillLocationFromHistory(name)
  }, 400)
}

function pickEquipment(option) {
  draft.value.tankName = option.name
  activeField.value = ''
  cancelEquipmentSearch()
  // 点选候选是明确动作，立刻查，不等防抖
  clearTimeout(locationLookupTimer)
  void fillLocationFromHistory(option.name)
}

/** 容器名称边打边查（useEquipmentLedger 自带 300ms 防抖 + 过期响应丢弃） */
function onTankNameInput() {
  if (activeField.value !== 'equipment') activeField.value = 'equipment'
  fetchEquipmentSuggestions(String(draft.value.tankName ?? ''))
  scheduleLocationLookup()
}

// ===== 新增行里先选好的照片 =====
// 记录还没保存就没有 id，而图据接口挂在 record id 上，所以照片只能先攥在手里，
// 等保存拿到新 id 后立刻传上去 —— 用户只点一次「保存」，不用「先存数据再补图」两步。
//
// 编辑已有行不走这条路：那种行本来就有 id，图据弹窗直接可用，不必等保存。
const pendingPhotos = ref([]) // uni.chooseImage 给的临时路径

// 水印画布（隐藏节点）：**尺寸固定**为 CANVAS_EDGE。
// 不能按图片尺寸动态改 —— uni-canvas 的像素尺寸在挂载时定死，改 style 只改盒子，
// 导出会得到"左上角一小块 + 大片白"（2026-10-20 实测）。详见 utils/photoWatermark。
const WATERMARK_CANVAS_ID = 'tlf-watermark'

/**
 * 拍照 / 从相册选。
 *
 * ⚠️ 一次只给一个 sourceType：两个都给的话，App / 小程序会先弹平台自带的
 *    「拍摄 / 从相册选择」ActionSheet（系统 UI，样式改不了，各机型还不一样），
 *    所以摆成两个入口，各自带单一来源（同图据弹层、图片解析页的做法）。
 *
 * <p>走 utils/chooseImages：「相册」这一支在 App 端去起手机自带的相册（见该文件），
 * 拍照与 H5 / 小程序原样走框架。
 *
 * <p>**只有「拍照」加水印**（2026-10-20 使用方要求）：现场取证要能自证"何时何地"。
 * 相册里的旧图不加 —— 那张照片不是此刻拍的，盖一个当前时间反而在伪造证据。
 */
async function pickPhotos(source) {
  chooseImages({
    count: 3,
    sizeType: ['original', 'compressed'],
    sourceType: [source],
    success: async (res) => {
      const paths = res.tempFilePaths || []
      if (!paths.length) return

      const finalPaths = source === 'camera'
        ? await Promise.all(paths.map((path) => stampOne(path)))
        : paths

      // 按路径去重：同一个临时路径进来两次，网格的 :key 会撞车（相册里连点两下就会）
      const merged = [...pendingPhotos.value, ...finalPaths]
      pendingPhotos.value = merged.filter((path, i) => merged.indexOf(path) === i)
    },
  })
}

/** 给一张刚拍的照片盖章；失败自动退回原图（见 utils/photoWatermark 的取舍） */
function stampOne(path) {
  return watermarkPhoto({
    path,
    lines: buildStampLines({
      time: dayjs().format('YYYY-MM-DD HH:mm'),
      location: draft.value.location,
      tankName: draft.value.tankName,
    }),
    canvasId: WATERMARK_CANVAS_ID,
    instance: getCurrentInstance()?.proxy,
  })
}

/** 网格里勾了一批点「移除」：事件带回的是选中的临时路径 */
function removePhotos(paths) {
  const removing = new Set(paths)
  pendingPhotos.value = pendingPhotos.value.filter((path) => !removing.has(path))
}

function clearPendingPhotos() {
  pendingPhotos.value = []
}

/** 草稿按「要编辑的那条记录」重建：每次打开都重来一份，不复用上一次的输入 */
function syncDraft() {
  draft.value = buildTankLevelDraft(props.record)
  clearPendingPhotos()
  clearTimeout(locationLookupTimer)
  ocrCandidates.value = []
  ocrRawText.value = ''
  ocrBusy.value = false
  ocrTried.value = false
  locationAutoFilled.value = false
  lastLocationHint.value = ''
  locationLookupSeq += 1 // 让在途的属地查询作废
  clearTimeout(blurTimer)
  activeField.value = ''
  cancelEquipmentSearch()
  // 每次打开都重取候选：刚录过的属地/容器名称要能立刻出现在下一次的候选里
  fetchTankLevelSuggestions()
}

watch(
  () => props.modelValue,
  (visible) => {
    if (visible) {
      syncDraft()
      startKeyboardLift()
    } else {
      stopKeyboardLift()
      cancelEquipmentSearch()
      activeField.value = ''
    }
  },
)

// 弹层开着的时候换了目标记录（比如没关表单就去点了另一行）：草稿要跟着换，
// 否则显示的还是上一条的值，一保存就把改过的内容写到另一条记录上
watch(
  () => props.record,
  () => {
    if (props.modelValue) syncDraft()
  },
)

function close() {
  emit('update:modelValue', false)
}

/**
 * 保存一次；碰到「同一天同一容器已存在」先问一句，用户点了「仍要保存」再重提。
 *
 * <p>为什么把确认放在这里而不是各调用点：确认的是**这次保存**，与表单状态无关，
 * 放调用点会让"取消后要不要关弹层"散成两处判断。返回 null 表示用户主动取消。
 *
 * <p>为什么不是前端先查当天列表自己拦：同一天同一容器的判定要"去空白后比对名称"，
 * 那是一份规则；而规则一旦两端各写一份就会漂移（本项目在物料匹配上已经吃过一次）。
 * 所以判定只在后端（TankLevelRecordServiceImpl.requireNoSameDayTank），
 * 前端只负责"看到 409 就问一句"（2026-10-20，变更-127）。
 */
async function saveWithDuplicateConfirm() {
  try {
    return await saveTankLevelRecord(draft.value)
  } catch (error) {
    if (!error?.needsConfirm) throw error

    try {
      await message.confirm({
        title: '同一天已记过这台容器',
        msg: error.message,
        confirmButtonText: '仍要保存',
        cancelButtonText: '取消',
      })
    } catch {
      return null // 用户取消：本次不保存，也不算失败
    }

    return await saveTankLevelRecord(draft.value, { confirmDuplicate: true })
  }
}

async function handleSave() {
  if (saving.value) return

  saving.value = true
  const creating = isNew.value
  // 图得等保存拿到 id 才能传。先拷一份：保存成功后会清空 pendingPhotos
  const photosToUpload = creating ? [...pendingPhotos.value] : []

  try {
    // 校验交给后端（TankLevelValidator 只返回首条错误，且文案就是给用户看的），
    // 前端不再抄一份规则 —— 抄了迟早和后端漂移
    const saved = await saveWithDuplicateConfirm()
    // null = 用户在「同一天已记过这台容器」那里点了取消
    if (!saved) return

    /*
     * 编辑：保存即关闭（使用方 2026-10-21：只有新增停留）。
     * 编辑是"改一条"，停留没意义；而且列表此刻已经刷新，停在表单上容易看花。
     */
    if (!creating) {
      close()
    } else {
      /*
       * 新增：**不关闭**，停在表单里接着录下一个罐（使用方原话：
       * 「保存一天记录后，不要关闭这个窗体，液位和图片清空」）。
       *
       * 清空：容器液位 + 理论质量 + 图据
       * 保留：记录日期 + 属地 + **容器名称**（使用方 Q1 明确"不清"）
       *   —— 同一天连录同属地的几个罐时省一次选择；误录重复会被后端
       *      「同一天已记过这台容器」拦下来问一次，不会悄悄产生重复行。
       */
      savedCount.value += 1
      lastSavedText.value = [
        draft.value.location,
        draft.value.tankName,
        draft.value.levelValue ? `${draft.value.levelValue}mm` : '',
      ]
        .filter(Boolean)
        .join(' · ')
      clearPendingPhotos()
      draft.value.levelValue = ''
      draft.value.theoreticalWeight = ''
      /*
       * 识别结果也一起清掉（2026-12-01）：保存后容器名保留着，上一轮认出的候选已经过期，
       * 留着它挡在名称/液位之间，第二次录入时还得先划过去把它按掉。
       */
      ocrCandidates.value = []
      ocrRawText.value = ''
      ocrTried.value = false
    }

    if (!photosToUpload.length) {
      toast.success(creating ? '新增成功' : '保存成功')
      return
    }

    // 照片这一段单独兜错：数据已经落库了，图没传上不能报成「保存失败」——
    // 记录是好的，图还能在该行的图据弹窗里补。含糊地报失败会让人以为整条没存进去，
    // 再存一次就多出一条重复记录
    try {
      await uploadImagesForRecord(saved?.id, photosToUpload)
      // 保存时刷的那一次还没有图，这里要再刷一次：列表要画首张缩略图与张数角标
      await fetchTankLevelRecords({ keepPage: true })
      toast.success(`新增成功，已上传 ${photosToUpload.length} 张照片`)
    } catch (error) {
      toast.warning(
        `数据已保存，但照片没传上：${error?.message || '请稍后重试。'}可在该行的图据里补传。`,
      )
    }
  } catch (error) {
    toast.error(error?.message || '保存失败，请稍后重试。')
  } finally {
    saving.value = false
  }
}

async function handleDelete() {
  if (deleting.value || isNew.value) return

  try {
    await message.confirm({
      title: '确认删除记录',
      msg: `确定删除「${draft.value.recordDate} ${draft.value.tankName || draft.value.location}」这条记录吗？删除后不可恢复。`,
      confirmButtonText: '确认删除',
      cancelButtonText: '取消',
    })
  } catch {
    return // 用户点了取消
  }

  deleting.value = true

  try {
    await deleteTankLevelRecord(draft.value.id)
    toast.success('删除成功')
    close()
  } catch (error) {
    toast.error(error?.message || '删除失败，请稍后重试。')
  } finally {
    deleting.value = false
  }
}
</script>

<template>
  <AppPopup
    :model-value="modelValue"
    position="bottom"
    round
    safe-area-inset-bottom
    :custom-style="popupStyle"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <view class="tlf">
      <view class="tlf__grabber"></view>

      <!-- 水印画布：不参与布局（挪到屏幕外），只给 canvasToTempFilePath 读像素。
           尺寸固定成 CANVAS_EDGE，导出时只取绘制区域（见 utils/photoWatermark）。 -->
      <canvas
        :canvas-id="WATERMARK_CANVAS_ID"
        :id="WATERMARK_CANVAS_ID"
        class="tlf__watermark"
        :style="`width:${CANVAS_EDGE}px;height:${CANVAS_EDGE}px;`"
      ></canvas>

      <view class="tlf__head">
        <text class="tlf__title">{{ title }}</text>
        <view class="tlf__close" @click="close">
          <wd-icon name="close" size="17px" />
        </view>
      </view>

      <!-- 保存后停留时的反馈。2026-12-01 起压成一行：录下一条时它只是"存进去了"的确认，
           不该占掉三行把表单往下推。 -->
      <view v-if="isNew && savedCount > 0" class="tlf__saved">
        <text class="tlf__saved-title">已存 {{ savedCount }} 条</text>
        <text v-if="lastSavedText" class="tlf__saved-detail">· {{ lastSavedText }}</text>
      </view>

      <scroll-view class="tlf__body" scroll-y>
        <!-- 只读详情：无编辑权限时把值按行铺出来，不做成灰掉的输入框
             （灰输入框点不动又像是坏了，不如直接给文本） -->
        <view v-if="readOnly" class="tlf__ro">
          <view class="tlf__line">
            <text class="tlf__line-label">记录日期</text>
            <text class="tlf__line-value">{{ draft.recordDate || '/' }}</text>
          </view>
          <view class="tlf__line">
            <text class="tlf__line-label">属地</text>
            <text class="tlf__line-value">{{ draft.location || '/' }}</text>
          </view>
          <view class="tlf__line">
            <text class="tlf__line-label">容器名称</text>
            <text class="tlf__line-value">{{ draft.tankName || '/' }}</text>
          </view>
          <view class="tlf__line">
            <text class="tlf__line-label">容器液位 (mm)</text>
            <text class="tlf__line-value">{{ draft.levelValue || '/' }}</text>
          </view>
          <view class="tlf__line">
            <text class="tlf__line-label">理论质量 (kg)</text>
            <text class="tlf__line-value">{{ draft.theoreticalWeight || '/' }}</text>
          </view>
          <view class="tlf__line">
            <text class="tlf__line-label">图据</text>
            <text class="tlf__line-value">{{ imageCount ? `${imageCount} 张` : '/' }}</text>
          </view>
          <view v-if="imageCount" class="tlf__row-link" @click="openRecordImages">
            <text class="tlf__row-link-text">看大图 / 补拍 / 删除</text>
            <text class="tlf__row-link-arrow">›</text>
          </view>
        </view>

        <!-- ===== 编辑态：按干活的顺序排三块 ===== -->
        <view v-else class="tlf__form">
          <!-- 日期：默认今天，绝大多数时候不用动，所以压成一行小字 -->
          <view class="tlf__meta">
            <text class="tlf__meta-label">记录日期</text>
            <DateField v-model="draft.recordDate" variant="inline" />
          </view>

          <!-- ① 是哪个罐 -->
          <view class="tlf__block">
            <view class="tlf__block-head">
              <text class="tlf__label">是哪个罐</text>
              <text class="tlf__label-hint">点名字即填</text>
            </view>

            <view class="tlf__name-row" :class="{ 'is-focus': activeField === 'equipment' }">
              <input
                v-model="draft.tankName"
                class="tlf__name-input"
                :adjust-position="false"
                type="text"
                placeholder="写罐名，或拍名字牌"
                placeholder-class="ui-placeholder"
                @focus="showSuggestions('equipment')"
                @blur="hideSuggestionsSoon"
                @input="onTankNameInput"
              />
              <view class="tlf__name-cam" @click="pickPhotoForOcr('camera')">
                <wd-icon name="camera" size="18px" />
              </view>
            </view>

            <!-- 最近录过的三个：点一下直接填（使用方：我录过几乎所有设备，从里面挑就行） -->
            <view v-if="quickTankNames.length" class="tlf__chips">
              <view
                v-for="name in quickTankNames"
                :key="name"
                class="tlf__chip"
                :class="{ 'is-on': name === draft.tankName }"
                @click="applyOcrCandidate(name)"
              >
                {{ name }}
              </view>
            </view>

            <!-- 打字时给台账候选（台账里没有的罐照样能手打进去） -->
            <view
              v-if="activeField === 'equipment' && (equipmentSuggestions.length || equipmentSearching || equipmentMoreHint)"
              class="tlf__list"
            >
              <text v-if="equipmentSearching && !equipmentSuggestions.length" class="tlf__list-empty">
                正在读取设备台账…
              </text>
              <view
                v-for="item in equipmentSuggestions"
                :key="item.name"
                class="tlf__list-item"
                @click="pickEquipment(item)"
              >
                <text class="tlf__list-name">{{ item.name }}</text>
                <text v-if="item.spec" class="tlf__list-sub">{{ item.spec }}</text>
              </view>
              <text v-if="equipmentMoreHint" class="tlf__list-hint">{{ equipmentMoreHint }}</text>
              <text v-else-if="!equipmentSearching && !equipmentSuggestions.length" class="tlf__list-empty">
                没有匹配的设备，可直接手打名称。
              </text>
            </view>

            <!-- 认名字的三态：识别中 / 认出来了 / 没认出来 -->
            <view v-if="ocrBusy" class="tlf__list">
              <text class="tlf__list-empty">识别中…（约 2~4 秒）</text>
            </view>
            <view v-else-if="ocrCandidates.length" class="tlf__list">
              <text class="tlf__list-hint">是这个罐吗？点一下填入：</text>
              <view
                v-for="item in ocrCandidates"
                :key="item.name"
                class="tlf__list-item"
                @click="applyOcrCandidate(item.name)"
              >
                <text class="tlf__list-name">{{ item.name }}</text>
                <text class="tlf__list-arrow">›</text>
              </view>
              <text class="tlf__list-hint">都不对？直接在框里改。</text>
            </view>
            <view v-else-if="ocrTried" class="tlf__list">
              <text class="tlf__list-hint">这张没认出名字。下面是最近录过的，点一下填入：</text>
              <view
                v-for="name in ocrFallbackNames"
                :key="name"
                class="tlf__list-item"
                @click="applyOcrCandidate(name)"
              >
                <text class="tlf__list-name">{{ name }}</text>
                <text class="tlf__list-arrow">›</text>
              </view>
              <text v-if="!ocrFallbackNames.length" class="tlf__list-empty">
                还没有录过的容器名，直接在框里手打即可。
              </text>
            </view>

            <!-- 属地：填了罐名就自动带出来，改了以填的为准 -->
            <view class="tlf__sub-row" :class="{ 'is-focus': activeField === 'location' }">
              <text class="tlf__sub-label">属地</text>
              <input
                v-model="draft.location"
                class="tlf__sub-input"
                :adjust-position="false"
                type="text"
                placeholder="不填也行"
                placeholder-class="ui-placeholder"
                @focus="showSuggestions('location')"
                @blur="hideSuggestionsSoon"
                @input="locationAutoFilled = false; lastLocationHint = ''"
              />
            </view>
            <text v-if="lastLocationHint" class="tlf__hint">{{ lastLocationHint }}</text>

            <view v-if="activeField === 'location' && locationSuggestions.length" class="tlf__list">
              <view
                v-for="item in locationSuggestions"
                :key="item"
                class="tlf__list-item"
                @click="pickLocation(item)"
              >
                <text class="tlf__list-name">{{ item }}</text>
                <text v-if="item === draft.location" class="tlf__list-flag">当前</text>
              </view>
              <text class="tlf__list-hint">列表里没有的属地，直接打在框里即可。</text>
            </view>
          </view>

          <!-- ② 液位：这一步只有一个数，给足字号 -->
          <view class="tlf__block">
            <view class="tlf__block-head">
              <text class="tlf__label">液位</text>
              <text class="tlf__label-hint">抄液位表上的数</text>
            </view>

            <view class="tlf__level-row">
              <!-- type="digit" 而不是 number：抄表是带小数的，number 键盘在部分机型上没有小数点 -->
              <input
                v-model="draft.levelValue"
                class="tlf__level-input"
                :adjust-position="false"
                type="digit"
                placeholder="—"
                placeholder-class="ui-placeholder"
              />
              <text class="tlf__level-unit">mm</text>
            </view>

            <view class="tlf__sub-row">
              <text class="tlf__sub-label">理论质量</text>
              <input
                v-model="draft.theoreticalWeight"
                class="tlf__sub-input"
                :adjust-position="false"
                type="digit"
                placeholder="kg，可不填"
                placeholder-class="ui-placeholder"
              />
            </view>
          </view>

          <!-- ③ 图据：两个方块，一张液位照、一张名称牌 -->
          <view class="tlf__block">
            <view class="tlf__block-head">
              <text class="tlf__label">图据</text>
              <text class="tlf__label-hint">{{ isNew ? '随记录一起保存' : imageCount ? `${imageCount} 张` : '还没有' }}</text>
            </view>

            <view v-if="isNew && pendingPhotos.length" class="tlf__thumbs">
              <PhotoGrid :items="pendingPhotos" delete-text="移除" @delete-selected="removePhotos" />
            </view>

            <view v-if="isNew" class="tlf__shots">
              <view class="tlf__shot" @click="pickPhotos('camera')">
                <wd-icon name="camera" size="20px" />
                <text class="tlf__shot-text">液位照</text>
              </view>
              <view class="tlf__shot" @click="pickPhotoForOcr('camera')">
                <wd-icon name="camera" size="20px" />
                <text class="tlf__shot-text">名称牌</text>
              </view>
            </view>

            <!-- 编辑态：这行本来就有 id，点一下直接进图据弹层（看大图 / 补拍 / 删除） -->
            <view v-else class="tlf__row-link" @click="openRecordImages">
              <text class="tlf__row-link-text">
                {{ imageCount ? '看大图 / 补拍 / 删除' : '点这里拍照或从相册补一张' }}
              </text>
              <text class="tlf__row-link-arrow">›</text>
            </view>
          </view>
        </view>
      </scroll-view>

      <!-- 底部：只留主按钮（2026-12-01 使用方：取消和保存一样重，误触白填；关闭统一在右上角 ✕） -->
      <view class="tlf__footer">
        <view
          v-if="!readOnly && !isNew && canDelete"
          class="tlf__btn tlf__btn--danger"
          @click="handleDelete"
        >
          {{ deleting ? '删除中…' : '删除' }}
        </view>
        <view v-if="!readOnly" class="tlf__btn tlf__btn--primary" @click="handleSave">
          {{ saving ? '保存中…' : isNew ? '保存并继续' : '保存' }}
        </view>
        <view v-else class="tlf__btn tlf__btn--primary" @click="close">关闭</view>
      </view>
    </view>
  </AppPopup>
</template>

<style scoped lang="scss">
/*
  液位记录弹层（2026-12-01 按使用方的干活顺序重排）。

  三块：①是哪个罐 → ②液位 → ③图据。底部只留主按钮，关闭统一在右上角 ✕。
  高度必须是确定值（100% ← popupStyle 的 86vh）：uni 的 scroll-view 内层是 height:100%，
  父级只有 max-height 时解析成 auto，内容再长也滚不动（2026-11-30 修过一次，别退回去）。
*/
.tlf {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  max-height: 86vh;
  overflow: hidden;
  background-color: $ui-sheet-fill;
  color: $ui-text;

  /* 水印画布挪到屏幕外：只给它读像素，不参与布局 */
  &__watermark {
    position: fixed;
    top: 0;
    left: -9999px;
    opacity: 0;
    pointer-events: none;
  }

  &__grabber {
    flex-shrink: 0;
    width: 64rpx;
    height: 8rpx;
    margin: 12rpx auto 0;
    border-radius: $ui-radius-pill;
    background-color: $ui-raise-3;
  }

  &__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-shrink: 0;
    padding: 14rpx 28rpx 6rpx;
  }

  &__title {
    font-size: 34rpx;
    font-weight: 600;
    letter-spacing: 0.01em;
  }

  &__close {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 56rpx;
    height: 56rpx;
    border-radius: $ui-radius-pill;
    background-color: $ui-raise;
    color: $ui-text-2;

    &:active {
      background-color: $ui-raise-3;
    }
  }

  /* 保存后的确认：压成一行，别把表单往下推 */
  &__saved {
    display: flex;
    align-items: center;
    flex-shrink: 0;
    gap: 8rpx;
    margin: 4rpx 28rpx 8rpx;
    padding: 12rpx 18rpx;
    border-radius: $ui-radius-md;
    background-color: $ui-surface-2;
  }

  &__saved-title {
    flex-shrink: 0;
    font-size: 24rpx;
    font-weight: 600;
    color: $ui-accent-text;
  }

  &__saved-detail {
    flex: 1;
    min-width: 0;
    font-size: 24rpx;
    color: $ui-text-3;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* 中间滚动区：height 由父级的确定高度 + flex 分出来 */
  &__body {
    flex: 1 1 auto;
    min-height: 0;
    width: auto;
    padding: 0 28rpx;
    overscroll-behavior: contain;
  }

  &__form {
    padding-bottom: 8rpx;
  }

  /* 日期：默认今天，绝大多数时候不用动，所以只给一行小字 */
  &__meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12rpx 4rpx 2rpx;
  }

  &__meta-label {
    font-size: 24rpx;
    color: $ui-text-3;
  }

  &__block {
    padding: 20rpx 0 6rpx;

    & + & {
      border-top: 1px solid $ui-hairline;
    }
  }

  &__block-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12rpx;
    margin-bottom: 14rpx;
  }

  &__label {
    font-size: 26rpx;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: $ui-text-2;
  }

  &__label-hint {
    font-size: 23rpx;
    color: $ui-text-3;
  }

  /* ① 罐名：一行大输入 + 右侧相机按钮 */
  &__name-row {
    display: flex;
    align-items: center;
    gap: 12rpx;
    height: 96rpx;
    padding: 0 12rpx 0 22rpx;
    box-sizing: border-box;
    border: 1px solid transparent;
    border-radius: $ui-radius-md;
    background-color: $ui-surface-2;

    &.is-focus {
      border-color: $ui-accent-strong;
      background-color: $ui-surface;
    }
  }

  &__name-input {
    flex: 1;
    min-width: 0;
    height: 100%;
    font-size: 32rpx;
    font-weight: 600;
    color: $ui-text;
  }

  &__name-cam {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 68rpx;
    height: 68rpx;
    border-radius: $ui-radius-pill;
    border: 1px solid $ui-hairline;
    background-color: $ui-surface;
    color: $ui-accent;

    &:active {
      background-color: $ui-accent-soft;
    }
  }

  /* 最近录过的三个名字 */
  &__chips {
    display: flex;
    flex-wrap: wrap;
    gap: 10rpx;
    margin-top: 12rpx;
  }

  &__chip {
    max-width: 100%;
    padding: 10rpx 20rpx;
    border-radius: $ui-radius-pill;
    background-color: $ui-raise;
    font-size: 24rpx;
    line-height: 1.35;
    color: $ui-text-2;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;

    &:active {
      background-color: $ui-raise-3;
    }

    &.is-on {
      background-color: $ui-accent-soft;
      color: $ui-accent-text;
    }
  }

  /* 候选列表：台账 / 识别结果 / 属地，三种共用一套样式 */
  &__list {
    margin-top: 10rpx;
    padding: 6rpx 0;
    max-height: 352rpx;
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    border-radius: $ui-radius-md;
    background-color: $ui-surface-2;
  }

  &__list-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12rpx;
    min-height: 80rpx;
    padding: 0 22rpx;

    &:active {
      background-color: $ui-raise-3;
    }
  }

  &__list-name {
    flex: 1;
    min-width: 0;
    font-size: 28rpx;
    color: $ui-text;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &__list-sub {
    flex-shrink: 0;
    font-size: 22rpx;
    color: $ui-text-3;
  }

  &__list-arrow {
    flex-shrink: 0;
    font-size: 30rpx;
    color: $ui-text-3;
  }

  &__list-flag {
    flex-shrink: 0;
    font-size: 21rpx;
    color: $ui-accent;
  }

  &__list-hint,
  &__list-empty {
    display: block;
    padding: 8rpx 22rpx;
    font-size: 22rpx;
    line-height: 1.5;
    color: $ui-text-3;
  }

  /* 次要一行：属地、理论质量 */
  &__sub-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16rpx;
    min-height: 78rpx;
    padding: 0 4rpx;

    &.is-focus {
      color: $ui-text;
    }
  }

  &__sub-label {
    flex-shrink: 0;
    font-size: 25rpx;
    color: $ui-text-3;
  }

  &__sub-input {
    flex: 1;
    min-width: 0;
    height: 78rpx;
    font-size: 27rpx;
    text-align: right;
    color: $ui-text;
  }

  &__hint {
    display: block;
    padding: 0 4rpx 6rpx;
    font-size: 22rpx;
    line-height: 1.5;
    color: $ui-text-3;
  }

  /* ② 液位：这块只有一个数，给足字号 */
  &__level-row {
    display: flex;
    align-items: flex-end;
    gap: 12rpx;
    padding: 0 4rpx;
  }

  &__level-input {
    flex: 1;
    min-width: 0;
    height: 108rpx;
    font-size: 60rpx;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: $ui-text;
  }

  &__level-unit {
    flex-shrink: 0;
    padding-bottom: 24rpx;
    font-size: 26rpx;
    color: $ui-text-3;
  }

  /* ③ 图据：两个方块 */
  &__thumbs {
    margin-bottom: 14rpx;
  }

  &__shots {
    display: flex;
    gap: 16rpx;
  }

  &__shot {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10rpx;
    height: 176rpx;
    border-radius: $ui-radius-md;
    border: 1px dashed $ui-raise-3;
    background-color: $ui-surface-2;
    color: $ui-text-2;

    &:active {
      background-color: $ui-raise;
    }
  }

  &__shot-text {
    font-size: 24rpx;
  }

  &__row-link {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 84rpx;
    padding: 0 4rpx;
    border-top: 1px solid $ui-hairline;
  }

  &__row-link-text {
    flex: 1;
    min-width: 0;
    font-size: 26rpx;
    color: $ui-text-2;
  }

  &__row-link-arrow {
    flex-shrink: 0;
    font-size: 30rpx;
    color: $ui-text-3;
  }

  /* 只读详情 */
  &__ro {
    padding: 4rpx 0 8rpx;
  }

  &__line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16rpx;
    min-height: 88rpx;
    border-bottom: 1px solid $ui-hairline;

    &:last-child {
      border-bottom: none;
    }
  }

  &__line-label {
    flex-shrink: 0;
    font-size: 25rpx;
    color: $ui-text-3;
  }

  &__line-value {
    flex: 1;
    min-width: 0;
    font-size: 27rpx;
    text-align: right;
    color: $ui-text;
    overflow-wrap: anywhere;
  }

  &__footer {
    display: flex;
    align-items: center;
    flex-shrink: 0;
    gap: 14rpx;
    /* 底栏不吃自己的底色、也不画分隔线：弹层本体的底色已经统一 */
    padding: 12rpx 28rpx;
    /* 全面屏底部手势条让开 */
    padding-bottom: 12rpx;
  }

  /*
    按钮自己画，不用 wd-button 的 error/primary：
    写死宽度在窄屏上会顶出屏幕，靠 flex + min-width:0 保证不出屏。
  */
  &__btn {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    height: 84rpx;
    padding: 0 30rpx;
    border-radius: $ui-radius-pill;
    font-size: 28rpx;
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    box-sizing: border-box;

    &:active {
      opacity: 0.72;
    }

    /* 删除：淡红底、红字，退到最左，不抢保存的注意力 */
    &--danger {
      padding: 0 26rpx;
      background-color: $ui-danger-soft;
      color: $ui-danger;
    }

    /* 保存：品牌色实心，吃掉剩下的宽度 */
    &--primary {
      flex: 1;
      min-width: 0;
      background-color: $ui-accent;
      color: $ui-on-light;
      font-weight: 600;
    }
  }
}

/* 占位符走 placeholder-class（uni 各端的写法，与图片解析页一致）；
   下面那条 ::placeholder 给 H5 原生 input 兜底，认不得的那条就是空规则 */
.ui-placeholder {
  color: $ui-text-3;
}

.tlf__name-input::placeholder,
.tlf__sub-input::placeholder,
.tlf__level-input::placeholder {
  color: $ui-text-3;
}
</style>
