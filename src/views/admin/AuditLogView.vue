<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  ElDatePicker,
  ElDrawer,
  ElInput,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElPagination,
  ElSelect,
} from 'element-plus'
import request from '../../api/request'
import AuditEntryDetail from '../../components/admin/AuditEntryDetail.vue'
import { eventBadgeClass, eventLabel, fmtAgo, fmtPath, fmtStamp, fmtTime, resultLabel } from '../../utils/auditFormat'

/*
 * 管控日志（2026-11-02 立，2026-12-09 重做版式，变更-296）。
 *
 * 使用方最初的要求：「做一个管控，只有管理员能看到：注册时间、登录 IP、设备信息
 * （风控）、每次上下线时间、做了哪些动作等等」。
 *
 * ## 这一页回答三个问题
 * ① 谁在什么时候登录过、从哪台设备来（风险：换设备、异地）
 * ② 谁也退出过（上下线时间）
 * ③ 谁做了什么写操作（做了什么、成功还是被拒）
 *
 * ## 这一版为什么改（使用方原话：「这个界面重新设计，太难看了」）
 * 旧版是「筛选框四个都拉成 130px 排一行 + 七列等宽表格」：框与框之间没有主次，
 * 表格里时间/IP/设备三列全是灰字，眼睛落不下去。现在换成**流水 + 详情**：
 *   · 上面一条紧凑的工具条（账号 / 事件 / 日期区间 / 关键字，都是一个高度），
 *   · 左边一列流水，一行一件事（时间在最左、结果在最右），
 *   · 点一行，右边摊开这一条的全部来路；窄屏（< 1280px）改成抽屉，不挤掉列表。
 * 只读、365 天保留、账号/在线会话两片都原样保留 —— 改的是版式，不是口径。
 */
const loading = ref(false)
const errorMessage = ref('')

const view = ref('timeline') // timeline | accounts | sessions
const rows = ref([])
const total = ref(0)
const pageNum = ref(1)
const pageSize = ref(50)

const selected = ref(null)

const accounts = ref([])
const accountsLoading = ref(false)

/*
 * 在线会话（变更-294）。token 从 2026-12-09 起永不过期 —— 使用方要的是
 * 「登录一次就一直能进」，像 B 站客户端那样。代价是没人会自然掉线，
 * 所以这一片是配套的"收人"口子：管理员看到谁在哪台设备上，能单独踢一台。
 */
const sessions = ref([])
const sessionsLoading = ref(false)

const activeSessions = computed(() => sessions.value.length)
const activeAccounts = computed(() => accounts.value.length)

/* 详情面板只在宽屏占位；窄屏用抽屉，否则列表会被挤到只剩半截 */
const isNarrow = ref(false)
let narrowQuery = null
const syncNarrow = (event) => {
  isNarrow.value = event.matches
}
const drawerOpen = computed({
  get: () => isNarrow.value && Boolean(selected.value),
  set: (open) => {
    if (!open) selected.value = null
  },
})

async function fetchSessions() {
  sessionsLoading.value = true
  errorMessage.value = ''
  try {
    const res = await request.get('/api/online-session/list')
    sessions.value = res.data?.data || []
  } catch (error) {
    sessions.value = []
    errorMessage.value = error?.response?.data?.msg || error.message || '加载失败'
  } finally {
    sessionsLoading.value = false
  }
}

function openSessions() {
  view.value = 'sessions'
  selected.value = null
  fetchSessions()
}

/** 下线一台设备 —— 二次确认，因为对方会立刻掉回登录页 */
async function kickSession(row) {
  try {
    await ElMessageBox.confirm(
      `${row.realName || row.username} 在「${row.device}」上会立刻掉回登录页，需要重新登录。`,
      '下线这台设备？',
      { confirmButtonText: '下线', cancelButtonText: '算了', type: 'warning' },
    )
  } catch {
    return
  }
  try {
    await request.post('/api/online-session/kick', { sid: row.sid })
    ElMessage.success('已下线')
    await fetchSessions()
  } catch (error) {
    ElMessage.error(error?.response?.data?.msg || '下线失败')
  }
}

function kickAccount(row) {
  ElMessageBox.confirm(
    `会把 ${row.realName || row.username} 的这台设备一起下线。`,
    `下线 ${row.username} 的全部设备？`,
    { confirmButtonText: '全部下线', cancelButtonText: '算了', type: 'warning' },
  )
    .then(() => request.post('/api/online-session/kick-all', { userId: row.userId }))
    .then((res) => {
      const n = res.data?.data?.kicked ?? 0
      ElMessage.success(n ? `已下线 ${n} 台` : '没有可下线的设备')
      return fetchSessions()
    })
    .catch((error) => {
      if (error === 'cancel' || error === 'close') return
      ElMessage.error(error?.response?.data?.msg || '下线失败')
    })
}

const filters = ref({ username: '', event: '', keyword: '', from: '', to: '' })
const eventOptions = ref([
  { value: 'login', label: '登录' },
  { value: 'logout', label: '退出' },
  { value: 'register', label: '注册' },
  { value: 'write_ok', label: '写操作成功' },
  { value: 'write_denied', label: '写操作被拒' },
  { value: 'locked_clicked', label: '点锁定功能' },
])

/* 起止日期合成一个区间选择器：两个独立框既占地方，又容易只填一头 */
const dateRange = computed({
  get: () => (filters.value.from && filters.value.to ? [filters.value.from, filters.value.to] : null),
  set: (value) => {
    filters.value.from = value?.[0] || ''
    filters.value.to = value?.[1] || ''
  },
})

async function fetchPage() {
  loading.value = true
  errorMessage.value = ''
  try {
    const params = { pageNum: pageNum.value, pageSize: pageSize.value }
    for (const [key, value] of Object.entries(filters.value)) {
      if (value) params[key] = value
    }
    const res = await request.get('/api/audit/page', { params })
    const data = res.data?.data || {}
    rows.value = data.rows || []
    total.value = Number(data.total || 0)
    // 翻页 / 换筛选之后，详情里那条可能已经不在这页了 —— 先放开，别指向一个看不见的条目
    selected.value = null
  } catch (error) {
    rows.value = []
    total.value = 0
    errorMessage.value = error?.response?.data?.msg || error.message || '加载失败'
  } finally {
    loading.value = false
  }
}

async function fetchAccounts() {
  accountsLoading.value = true
  errorMessage.value = ''
  try {
    const res = await request.get('/api/audit/accounts')
    accounts.value = res.data?.data || []
  } catch (error) {
    accounts.value = []
    errorMessage.value = error?.response?.data?.msg || error.message || '加载失败'
  } finally {
    accountsLoading.value = false
  }
}

function applyFilters() {
  pageNum.value = 1
  fetchPage()
}

function resetFilters() {
  filters.value = { username: '', event: '', keyword: '', from: '', to: '' }
  pageNum.value = 1
  fetchPage()
}

function switchView(next) {
  view.value = next
  selected.value = null
  if (next === 'accounts' && !accounts.value.length) fetchAccounts()
}

/** 从账号列表点进某个人的日志 */
function drillInto(username) {
  filters.value.username = username
  view.value = 'timeline'
  pageNum.value = 1
  fetchPage()
}

function selectRow(row) {
  selected.value = row
}

onMounted(async () => {
  narrowQuery = window.matchMedia('(max-width: 1279px)')
  isNarrow.value = narrowQuery.matches
  narrowQuery.addEventListener('change', syncNarrow)
  // 在线会话也顺手拉一次：页签上要显示台数，等点进去才加载的话会先显示 0，
  // 看起来像"没有设备在线"。
  await Promise.all([fetchPage(), fetchAccounts(), fetchSessions()])
})

onBeforeUnmount(() => {
  narrowQuery?.removeEventListener('change', syncNarrow)
})
</script>

<template>
  <div class="audit flex h-full flex-col">
    <section class="flex min-h-0 flex-1 flex-col rounded-card border border-line bg-raised shadow-card">
      <!-- 头部：标题 + 三片切换 -->
      <div class="flex shrink-0 flex-wrap items-center gap-3 border-b border-line px-5 py-3">
        <h1 class="text-base font-semibold text-slate-900">管控日志</h1>
        <p class="text-xs text-slate-500">
          <template v-if="view === 'sessions'">登录一次就不再过期；谁要收回权限，就在这里把设备下线</template>
          <template v-else>只读 · 自动保留 365 天 · 只有管理员可见</template>
        </p>

        <div class="ml-auto flex items-center gap-1 rounded-lg border border-line p-0.5">
          <button
            type="button"
            class="rounded-md px-3 py-1 text-xs transition focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-ink"
            :class="view === 'timeline' ? 'bg-brand text-on-brand' : 'text-slate-600 hover:bg-region'"
            @click="switchView('timeline')"
          >
            日志
          </button>
          <button
            type="button"
            class="rounded-md px-3 py-1 text-xs transition focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-ink"
            :class="view === 'accounts' ? 'bg-brand text-on-brand' : 'text-slate-600 hover:bg-region'"
            @click="switchView('accounts')"
          >
            账号（{{ activeAccounts }}）
          </button>
          <button
            type="button"
            class="rounded-md px-3 py-1 text-xs transition focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-ink"
            :class="view === 'sessions' ? 'bg-brand text-on-brand' : 'text-slate-600 hover:bg-region'"
            @click="openSessions"
          >
            在线会话（{{ activeSessions }}）
          </button>
        </div>
      </div>

      <!-- 工具条：一个高度、有主次，不再四个框拉满整行 -->
      <div
        v-if="view === 'timeline'"
        class="flex shrink-0 items-center gap-2 border-b border-line px-5 py-2"
      >
        <el-input
          v-model="filters.username"
          placeholder="账号"
          clearable
          class="!w-[118px]"
          @keyup.enter="applyFilters"
        />
        <el-select v-model="filters.event" placeholder="事件" clearable class="!w-[112px]">
          <el-option v-for="opt in eventOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
        </el-select>
        <el-date-picker
          v-model="dateRange"
          type="daterange"
          value-format="YYYY-MM-DD"
          start-placeholder="开始"
          end-placeholder="结束"
          aria-label="日期区间"
          :first-day-of-week="1"
          unlink-panels
          class="!w-[228px]"
        />
        <el-input
          v-model="filters.keyword"
          placeholder="路径 / IP / 设备"
          clearable
          class="!w-[176px]"
          @keyup.enter="applyFilters"
        />
        <button
          type="button"
          class="rounded-md bg-brand px-3 py-[5px] text-xs text-on-brand transition hover:bg-brand-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-ink"
          @click="applyFilters"
        >
          查询
        </button>
        <button
          type="button"
          class="rounded-md px-2 py-[5px] text-xs text-slate-500 transition hover:text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-ink"
          @click="resetFilters"
        >
          重置
        </button>
        <span class="ml-auto text-xs tabular-nums text-slate-500">共 {{ total }} 条</span>
      </div>

      <!-- 错误 -->
      <div
        v-if="errorMessage"
        role="alert"
        class="mx-5 mt-3 rounded-md border border-rose-200 bg-rose-50 px-4 py-2 text-sm text-rose-700"
      >
        {{ errorMessage }}
      </div>

      <!-- 日志：流水 + 详情 -->
      <div v-if="view === 'timeline'" class="flex min-h-0 flex-1">
        <div class="flex min-w-0 flex-1 flex-col">
          <div
            class="sticky top-0 z-[1] flex shrink-0 items-center gap-3 border-b border-line bg-region/60 px-5 py-1.5 text-[11px] text-slate-500"
          >
            <span class="w-[104px] shrink-0">时间</span>
            <span class="w-[72px] shrink-0">事件</span>
            <span class="w-[88px] shrink-0">账号</span>
            <span class="min-w-0 flex-1">动作 / 路径</span>
            <span class="hidden w-[104px] shrink-0 xl:block">IP</span>
            <span class="w-[36px] shrink-0 text-right">结果</span>
          </div>

          <div class="min-h-0 flex-1 overflow-auto">
            <div
              v-for="row in rows"
              :key="row.id"
              role="button"
              tabindex="0"
              class="flex cursor-pointer items-center gap-3 border-b border-line/60 px-5 py-2 text-[13px] transition focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-ink"
              :class="
                selected?.id === row.id
                  ? 'bg-brand-50'
                  : 'hover:bg-region/60'
              "
              @click="selectRow(row)"
              @keydown.enter.prevent="selectRow(row)"
              @keydown.space.prevent="selectRow(row)"
            >
              <span class="w-[104px] shrink-0 tabular-nums text-xs text-slate-500">
                {{ fmtTime(row.createdAt) }}
              </span>
              <span class="w-[72px] shrink-0">
                <span
                  class="inline-flex items-center rounded-full border px-2 py-[1px] text-[11px]"
                  :class="eventBadgeClass(row.event)"
                >
                  {{ eventLabel(row.event) }}
                </span>
              </span>
              <span class="w-[88px] shrink-0 truncate font-medium text-slate-800">
                {{ row.username || '—' }}
              </span>
              <span class="min-w-0 flex-1 truncate text-slate-700" :title="row.path">
                {{ fmtPath(row.path) || '—' }}
                <span v-if="row.target" class="text-slate-500">· {{ row.target }}</span>
              </span>
              <span class="hidden w-[104px] shrink-0 tabular-nums text-xs text-slate-500 xl:block">
                {{ row.ip || '—' }}
              </span>
              <span
                class="w-[36px] shrink-0 text-right text-xs"
                :class="row.result === 'denied' ? 'text-rose-600' : 'text-slate-500'"
              >
                {{ resultLabel(row.result) }}
              </span>
            </div>

            <div v-if="!loading && !rows.length" class="px-6 py-16 text-center">
              <p class="text-sm text-slate-600">这段时间没有记录</p>
              <p class="mt-1 text-xs text-slate-500">换个日期，或者把账号/关键字清掉再查一次</p>
            </div>
            <div v-else-if="loading && !rows.length" class="px-6 py-16 text-center text-sm text-slate-500">
              正在读…
            </div>
          </div>

          <div class="flex shrink-0 items-center justify-between gap-4 border-t border-line px-5 py-2">
            <p class="truncate text-[11px] text-slate-500">
              只记写操作与登录 / 退出；查询类请求不入库
            </p>
            <el-pagination
              v-model:current-page="pageNum"
              :page-size="pageSize"
              :total="total"
              layout="prev, pager, next"
              background
              small
              @current-change="fetchPage"
            />
          </div>
        </div>

        <div class="hidden w-[300px] shrink-0 border-l border-line xl:block">
          <AuditEntryDetail :entry="selected" @drill="drillInto" />
        </div>
      </div>

      <!-- 在线会话 -->
      <div v-else-if="view === 'sessions'" class="min-h-0 flex-1 overflow-auto">
        <table class="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th class="audit-th w-[130px]">账号</th>
              <th class="audit-th w-[110px]">姓名</th>
              <th class="audit-th">设备</th>
              <th class="audit-th w-[130px]">IP</th>
              <th class="audit-th w-[140px]">登录时间</th>
              <th class="audit-th w-[110px]">最后活跃</th>
              <th class="audit-th w-[150px]">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in sessions" :key="row.sid" class="audit-tr">
              <td class="audit-td font-medium text-slate-800">
                {{ row.username }}
                <span v-if="row.self" class="ml-1 rounded bg-region px-1.5 py-0.5 text-[11px] text-slate-600">
                  本机
                </span>
              </td>
              <td class="audit-td text-slate-600">{{ row.realName || '—' }}</td>
              <td class="audit-td text-slate-600">{{ row.device || '未知设备' }}</td>
              <td class="audit-td tabular-nums text-slate-600">{{ row.ip || '—' }}</td>
              <td class="audit-td tabular-nums text-slate-600">{{ fmtStamp(row.loginAt) }}</td>
              <td class="audit-td tabular-nums text-slate-600">{{ fmtAgo(row.lastActive) }}</td>
              <td class="audit-td">
                <button
                  v-if="!row.self"
                  type="button"
                  class="mr-3 rounded-md px-2 py-1 text-xs text-rose-600 underline decoration-dotted transition hover:text-rose-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-ink"
                  @click="kickSession(row)"
                >
                  下线
                </button>
                <button
                  v-if="!row.self"
                  type="button"
                  class="rounded-md px-2 py-1 text-xs text-slate-600 underline decoration-dotted transition hover:text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-ink"
                  @click="kickAccount(row)"
                >
                  全部下线
                </button>
                <span v-if="row.self" class="text-xs text-slate-500">就是这台</span>
              </td>
            </tr>
            <tr v-if="!sessionsLoading && !sessions.length">
              <td colspan="7" class="px-4 py-14 text-center text-sm text-slate-500">
                当前没有在线设备（都退出了，或者会话已被收回）
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 账号 -->
      <div v-else class="min-h-0 flex-1 overflow-auto">
        <table class="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th class="audit-th w-[130px]">账号</th>
              <th class="audit-th w-[110px]">姓名</th>
              <th class="audit-th w-[150px]">注册时间</th>
              <th class="audit-th w-[80px] text-right">登录次数</th>
              <th class="audit-th w-[150px]">最近登录</th>
              <th class="audit-th w-[130px]">最近 IP</th>
              <th class="audit-th">最近设备</th>
              <th class="audit-th w-[80px]">明细</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in accounts" :key="row.id" class="audit-tr">
              <td class="audit-td font-medium text-slate-800">{{ row.username }}</td>
              <td class="audit-td text-slate-600">{{ row.realName || '—' }}</td>
              <td class="audit-td tabular-nums text-slate-600">{{ fmtTime(row.registerTime) }}</td>
              <td class="audit-td text-right tabular-nums text-slate-700">{{ row.loginCount ?? 0 }}</td>
              <td class="audit-td tabular-nums text-slate-600">{{ fmtTime(row.lastLoginAt) }}</td>
              <td class="audit-td tabular-nums text-slate-600">{{ row.lastLoginIp || '—' }}</td>
              <td class="audit-td text-slate-600">{{ row.lastLoginDevice || '—' }}</td>
              <td class="audit-td">
                <button
                  type="button"
                  class="rounded-md px-2 py-1 text-xs text-brand-ink underline decoration-dotted transition hover:text-brand-deep focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-ink"
                  @click="drillInto(row.username)"
                >
                  查看
                </button>
              </td>
            </tr>
            <tr v-if="!accountsLoading && !accounts.length">
              <td colspan="8" class="px-4 py-14 text-center text-sm text-slate-500">还没有账号</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 窄屏：详情走抽屉，不把流水挤成一条缝 -->
    <el-drawer v-model="drawerOpen" direction="rtl" size="340px" append-to-body :with-header="false">
      <AuditEntryDetail :entry="selected" @drill="drillInto" />
    </el-drawer>
  </div>
</template>

<style scoped>
.audit-th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 8px 12px;
  border-bottom: 1px solid theme('colors.line');
  background-color: theme('colors.region');
  font-size: 12px;
  font-weight: 500;
  color: theme('colors.slate.500');
  text-align: left;
  white-space: nowrap;
}

.audit-td {
  padding: 7px 12px;
  border-bottom: 1px solid theme('colors.line');
  vertical-align: top;
}

.audit-tr:hover {
  background-color: theme('colors.region');
}
</style>
