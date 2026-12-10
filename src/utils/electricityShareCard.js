/**
 * 电费分享卡：把「预提单」和「国网实际电费」这两张卡画成图，存相册或交给系统分享。
 *
 * <p>为什么用画布而不是截屏：App 里没有可靠的「按节点截屏」能力，而画布是 uni
 * 三端都实现了的那套接口（旧版 createCanvasContext / canvasToTempFilePath），
 * 与拍照水印走同一条路，现场机器的兼容性已经被验证过。
 *
 * <p>为什么画布尺寸固定：uni 的 canvas 像素尺寸在挂载那一刻就定了，之后改 style
 * 只改 CSS 盒子、拿到的还是原来那块 backing store。所以画布固定成卡片尺寸
 * （750 × 824，最多四组），换月、换卡只改画的内容。
 *
 * <p>为什么文案由调用方传进来：数字格式必须和屏幕上完全一致（同一套 fmt / fmt2），
 * 否则别人拿着图对照手机，同一个金额会出现两种写法。
 */

/** 画布 id：页面里那枚隐藏 canvas 要和它一致 */
export const SHARE_CARD_CANVAS_ID = 'electricity-share-card'

/** 卡片尺寸（px）。750 宽是 2 倍图，微信里缩略图也看得清 */
export const SHARE_CARD_WIDTH = 750
export const SHARE_CARD_HEIGHT = 824

const JPEG_QUALITY = 0.92

/** 卡片纸面：浅灰底 + 白色圆角卡，和页面上那几张卡的观感一致 */
const BG = '#F2F3F5'
const PAPER = '#FFFFFF'
const INK = '#16181D'
const INK_2 = '#6B7280'
const INK_3 = '#9AA1AC'
const RULE = '#E6E8EC'

const CARD = { x: 20, y: 20, w: 710, h: 784, radius: 32, pad: 48 }
const LEFT = CARD.x + CARD.pad
const RIGHT = CARD.x + CARD.w - CARD.pad

/**
 * 数值列右边缘（px）。三列是「组 / 比例 / 金额」，四列是「组 / 度 / 比例 / 金额」，
 * 第一列永远左对齐、从 LEFT 起。
 */
const COLUMN_EDGES = {
  3: [474, RIGHT],
  4: [396, 500, RIGHT],
}

/**
 * 画一张卡并导出成临时图片路径。
 *
 * @param {object} options
 * @param {object} options.instance 页面实例（uni 的 canvas API 在组件/页面里要传它）
 * @param {object} options.model 已经格式化好的文案：
 *   {
 *     title, monthText, amountText, amountUnit, metaText,
 *     columns: [{ label, role }],   // role: name | num | money；3 或 4 列
 *     rows: [[cell, cell, ...]],    // 与 columns 等长，最多 4 行
 *     sum: [cell, ...],             // 合计行，空串表示该格不画
 *     footerText
 *   }
 * @returns {Promise<string>} 临时文件路径
 */
export async function renderShareCard({ instance, model }) {
  const ctx = uni.createCanvasContext(SHARE_CARD_CANVAS_ID, instance)
  const edges = COLUMN_EDGES[model.columns.length]
  if (!edges) throw new Error('这张卡最多四列')
  if (model.rows.length > 4) throw new Error('这张卡最多四行')

  // 背景与卡面
  ctx.setFillStyle(BG)
  ctx.fillRect(0, 0, SHARE_CARD_WIDTH, SHARE_CARD_HEIGHT)
  ctx.setFillStyle(PAPER)
  roundedRect(ctx, CARD.x, CARD.y, CARD.w, CARD.h, CARD.radius)
  ctx.fill()

  // 标题 + 月份
  setFont(ctx, 30, true)
  ctx.setFillStyle(INK)
  ctx.fillText(model.title, LEFT, 96)

  setFont(ctx, 24, false)
  ctx.setFillStyle(INK_2)
  ctx.fillText(model.monthText, LEFT, 140)

  // 主角：整张图的唯一焦点
  setFont(ctx, 76, true)
  ctx.setFillStyle(INK)
  ctx.fillText(model.amountText, LEFT, 236)
  const amountWidth = measure(ctx, model.amountText, 76, true)
  setFont(ctx, 28, false)
  ctx.setFillStyle(INK_2)
  ctx.fillText(model.amountUnit, LEFT + amountWidth + 10, 236)

  // 一行补充（单价 / 预估电量）。没有就整行不画，不留空
  if (model.metaText) {
    setFont(ctx, 22, false)
    ctx.setFillStyle(INK_2)
    ctx.fillText(model.metaText, LEFT, 282)
  }

  // 表头
  const headY = 332
  setFont(ctx, 20, false)
  ctx.setFillStyle(INK_3)
  model.columns.forEach((column, index) => {
    if (index === 0) {
      ctx.fillText(column.label, LEFT, headY)
      return
    }
    setAlign(ctx, 'right')
    ctx.fillText(column.label, edges[index - 1], headY)
  })
  setAlign(ctx, 'left')

  // 明细：每行一条虚线，最后一行下面用实线与合计分开
  let y = 382
  for (const row of model.rows) {
    drawRow(ctx, row, model.columns, edges, y)
    dashedLine(ctx, LEFT, y + 20, RIGHT)
    y += 70
  }

  ctx.setStrokeStyle(RULE)
  ctx.setLineWidth(1)
  ctx.beginPath()
  ctx.moveTo(LEFT, y - 24)
  ctx.lineTo(RIGHT, y - 24)
  ctx.stroke()

  drawRow(ctx, model.sum, model.columns, edges, y + 26)

  // 页脚：图会转出去，这行是它的出处
  setFont(ctx, 20, false)
  ctx.setFillStyle(INK_3)
  ctx.fillText(model.footerText, LEFT, CARD.y + CARD.h - 48)

  await new Promise((resolve) => ctx.draw(false, resolve))

  return exportCanvas(instance)
}

function drawRow(ctx, cells, columns, edges, baseline) {
  cells.forEach((cell, index) => {
    if (cell === undefined || cell === null || cell === '') return
    const role = columns[index]?.role || 'num'
    if (role === 'name') {
      setFont(ctx, 28, false)
      ctx.setFillStyle(INK)
      setAlign(ctx, 'left')
      ctx.fillText(cell, LEFT, baseline)
      return
    }
    setFont(ctx, role === 'money' ? 30 : 26, role === 'money')
    ctx.setFillStyle(role === 'money' ? INK : INK_2)
    setAlign(ctx, 'right')
    ctx.fillText(cell, edges[index - 1], baseline)
  })
  setAlign(ctx, 'left')
}

function exportCanvas(instance) {
  return new Promise((resolve, reject) => {
    uni.canvasToTempFilePath(
      {
        canvasId: SHARE_CARD_CANVAS_ID,
        x: 0,
        y: 0,
        width: SHARE_CARD_WIDTH,
        height: SHARE_CARD_HEIGHT,
        destWidth: SHARE_CARD_WIDTH,
        destHeight: SHARE_CARD_HEIGHT,
        fileType: 'jpg',
        quality: JPEG_QUALITY,
        success: (res) => resolve(res.tempFilePath || ''),
        fail: reject,
      },
      instance,
    )
  })
}

function setAlign(ctx, align) {
  // 旧版 uni 只保证 setTextAlign，个别私有实现在 ctx.textAlign 上，两个都试
  if (typeof ctx.setTextAlign === 'function') ctx.setTextAlign(align)
  else ctx.textAlign = align
}

function setFont(ctx, size, bold) {
  ctx.setFontSize(size)
  // App 端是 webview 里的 HTML5 canvas，font 能带粗细；不支持就退回普通字号
  try {
    ctx.font = `${bold ? 'bold ' : ''}${size}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`
  } catch {
    /* 某些端只认 setFontSize，忽略即可 */
  }
}

function measure(ctx, text, size, bold) {
  if (typeof ctx.measureText !== 'function') return text.length * size * 0.58
  try {
    setFont(ctx, size, bold)
    const width = ctx.measureText(text)?.width
    if (Number.isFinite(width) && width > 0) return width
  } catch {
    /* 量不出来就估一个宽度，宁可疑一点也别画到卡外 */
  }
  return text.length * size * 0.58
}

function roundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + w - r, y)
  ctx.arcTo(x + w, y, x + w, y + r, r)
  ctx.lineTo(x + w, y + h - r)
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r)
  ctx.lineTo(x + r, y + h)
  ctx.arcTo(x, y + h, x, y + h - r, r)
  ctx.lineTo(x, y + r)
  ctx.arcTo(x, y, x + r, y, r)
  ctx.closePath()
}

function dashedLine(ctx, x1, y, x2) {
  ctx.setStrokeStyle(RULE)
  ctx.setLineWidth(1)
  if (typeof ctx.setLineDash === 'function') ctx.setLineDash([6, 6], 0)
  ctx.beginPath()
  ctx.moveTo(x1, y)
  ctx.lineTo(x2, y)
  ctx.stroke()
  if (typeof ctx.setLineDash === 'function') ctx.setLineDash([], 0)
}
