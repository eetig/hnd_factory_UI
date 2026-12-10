/**
 * 「国网实际电费」分享卡：把这张卡画成一张图，存相册或者交给系统分享。
 *
 * <p>为什么用画布而不是截屏：App 里没有可靠的「按节点截屏」能力，而画布是 uni
 * 三端都实现了的那套接口（旧版 createCanvasContext / canvasToTempFilePath），
 * 与拍照水印走同一条路，现场机器的兼容性已经被验证过。
 *
 * <p>为什么画布尺寸是固定的：uni 的 canvas 像素尺寸在挂载那一刻就定了，之后改
 * style 只改 CSS 盒子、拿到的还是原来那块 backing store。所以这里把画布固定成
 * 卡片尺寸（750 × 660），换月/换金额只改画的内容，不改画布大小。
 *
 * <p>为什么文字和金额由调用方传进来：数字格式必须和屏幕上完全一致（同一套
 * fmt / fmt2），否则别人拿着图对照手机，同一个金额会出现两种写法。
 */

/** 画布 id：页面里那枚隐藏 canvas 要和它一致 */
export const SHARE_CARD_CANVAS_ID = 'electricity-share-card'

/** 卡片尺寸（px）。750 宽是 2 倍图，微信里缩略图也看得清 */
export const SHARE_CARD_WIDTH = 750
export const SHARE_CARD_HEIGHT = 824

const JPEG_QUALITY = 0.92

/** 卡片纸面：浅灰底 + 白色圆角卡，和页面上那张卡的观感一致 */
const BG = '#F2F3F5'
const PAPER = '#FFFFFF'
const INK = '#16181D'
const INK_2 = '#6B7280'
const INK_3 = '#9AA1AC'
const RULE = '#E6E8EC'

const CARD = { x: 20, y: 20, w: 710, h: 784, radius: 32, pad: 48 }
const LEFT = CARD.x + CARD.pad
const RIGHT = CARD.x + CARD.w - CARD.pad
const PCT_RIGHT = 474

/**
 * 画一张卡并导出成临时图片路径。
 *
 * @param {object} options
 * @param {object} options.instance 页面/组件实例（uni 的 canvas API 在组件里要传 this）
 * @param {object} options.model 已经格式化好的文案：
 *   { title, amountText, monthText, metaText, rows: [{ name, pctText, moneyText }], sumText, footerText }
 * @returns {Promise<string>} 临时文件路径
 */
export async function renderElectricityCard({ instance, model }) {
  const ctx = uni.createCanvasContext(SHARE_CARD_CANVAS_ID, instance)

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

  // 总额：整张图的唯一焦点
  setFont(ctx, 76, true)
  ctx.setFillStyle(INK)
  ctx.fillText(model.amountText, LEFT, 236)
  const amountWidth = measure(ctx, model.amountText, 76, true)
  setFont(ctx, 28, false)
  ctx.setFillStyle(INK_2)
  ctx.fillText('元', LEFT + amountWidth + 10, 236)

  // 单价 / 电量（没有就整行不画，不留空）
  if (model.metaText) {
    setFont(ctx, 22, false)
    ctx.setFillStyle(INK_2)
    ctx.fillText(model.metaText, LEFT, 282)
  }

  // 表头
  const headY = 332
  setFont(ctx, 20, false)
  ctx.setFillStyle(INK_3)
  ctx.fillText('组', LEFT, headY)
  ctx.setTextAlign('right')
  ctx.fillText('比例', PCT_RIGHT, headY)
  ctx.fillText('实际', RIGHT, headY)
  ctx.setTextAlign('left')

  // 四组：一行组名、一行比例、一行金额；虚线分隔与页面一致
  let y = 382
  for (const row of model.rows) {
    setFont(ctx, 28, false)
    ctx.setFillStyle(INK)
    ctx.fillText(row.name, LEFT, y)

    setFont(ctx, 26, false)
    ctx.setFillStyle(INK_2)
    ctx.setTextAlign('right')
    ctx.fillText(row.pctText, PCT_RIGHT, y)

    setFont(ctx, 30, true)
    ctx.setFillStyle(INK)
    ctx.fillText(row.moneyText, RIGHT, y)
    ctx.setTextAlign('left')

    dashedLine(ctx, LEFT, y + 20, RIGHT)
    y += 70
  }

  // 合计：实线压在上面，和明细分开
  ctx.setStrokeStyle(RULE)
  ctx.setLineWidth(1)
  ctx.beginPath()
  ctx.moveTo(LEFT, y - 24)
  ctx.lineTo(RIGHT, y - 24)
  ctx.stroke()

  setFont(ctx, 30, true)
  ctx.setFillStyle(INK)
  ctx.fillText('合计', LEFT, y + 26)
  ctx.setTextAlign('right')
  ctx.fillText(model.sumText, RIGHT, y + 26)
  ctx.setTextAlign('left')

  // 页脚：来源 + 月份 + 导出时间。图会转出去，这三样是别人对账的锚
  setFont(ctx, 20, false)
  ctx.setFillStyle(INK_3)
  ctx.fillText(model.footerText, LEFT, CARD.y + CARD.h - 48)

  await new Promise((resolve) => ctx.draw(false, resolve))

  return exportCanvas(instance)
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
