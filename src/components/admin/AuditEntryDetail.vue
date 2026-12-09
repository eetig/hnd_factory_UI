<script setup>
import { computed } from 'vue'
import { eventBadgeClass, eventLabel, fmtPath, fmtTime, resultLabel } from '../../utils/auditFormat'

/*
 * 一条日志的详情（2026-12-09，变更-296）。
 *
 * 使用方看这页第一句话是「太难看了」：四个筛选框拉满整行、下面一张表从时间到结果
 * 七个等宽列挤在一起，眼睛没有落点。这一版把"看一条"和"看一批"拆开 ——
 * 左边是流水（一行一件事，扫得快），点哪一行，右边就摊开这一条的全部来路。
 *
 * 所以这块只做一件事：**把一条记录念完整**。列表里为了窄而省的（设备、目标、记录号），
 * 这里都要有；列表里为了快速判断而模糊的（时间只到分钟），这里也保持同一个口径。
 */
const props = defineProps({
  entry: { type: Object, default: null },
})
defineEmits(['drill'])

const fields = computed(() => {
  const e = props.entry
  if (!e) return []
  return [
    ['时间', fmtTime(e.createdAt)],
    ['账号', e.username || '—'],
    ['IP', e.ip || '—'],
    ['设备', e.device || '—'],
    ['动作 / 路径', fmtPath(e.path) || '—'],
    ['目标', e.target || '—'],
    ['记录号', e.id ? `#${e.id}` : '—'],
  ]
})
</script>

<template>
  <aside class="flex h-full min-h-0 flex-col bg-raised">
    <template v-if="entry">
      <header class="flex shrink-0 items-center gap-2 border-b border-line px-4 py-3">
        <span
          class="inline-flex items-center rounded-full border px-2 py-[1px] text-[11px]"
          :class="eventBadgeClass(entry.event)"
        >
          {{ eventLabel(entry.event) }}
        </span>
        <span
          class="text-xs"
          :class="entry.result === 'denied' ? 'text-rose-600' : 'text-slate-500'"
        >
          {{ resultLabel(entry.result) }}
        </span>
        <button
          v-if="entry.username"
          type="button"
          class="ml-auto rounded-md px-2 py-1 text-xs text-brand-ink underline decoration-dotted transition hover:text-brand-deep focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-ink"
          @click="$emit('drill', entry.username)"
        >
          只看这个账号
        </button>
      </header>

      <dl class="min-h-0 flex-1 overflow-auto px-4 py-2">
        <div
          v-for="[label, value] in fields"
          :key="label"
          class="flex gap-3 border-b border-line/60 py-2 last:border-b-0"
        >
          <dt class="w-[72px] shrink-0 text-xs leading-5 text-slate-500">{{ label }}</dt>
          <dd class="min-w-0 flex-1 break-words text-[13px] leading-5 text-slate-800">
            {{ value }}
          </dd>
        </div>
      </dl>
    </template>

    <div v-else class="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <p class="text-sm text-slate-600">点左边任意一条</p>
      <p class="text-xs leading-5 text-slate-500">
        这里会显示它的账号、IP、设备和动作<br />
        不用来回翻表格
      </p>
    </div>
  </aside>
</template>
