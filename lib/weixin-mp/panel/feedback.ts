/**
 * 操作反馈与快照刷新——panel/ 拆分（2026-10-18）自原 panel.ts 尾部。
 * refreshStatus 全部只依赖 storage 里的 pendingInject（快照在 expubgo 发送
 * 那一刻定格）；refs 经 ./refs 单例读取。
 */
import { browser } from 'wxt/browser'
import { isNotNil } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'
import { STORAGE_KEY_PENDING, type PendingInject } from '@lib/messages'
import {
  applyCropBackground,
  combinedCoverCrops,
  normalizeCrop,
  probeImageAspect,
} from '@lib/weixin-mp/cover'
import { getPanelRefs } from './refs'

/** 空串兜底（pendingInject 的可选字符串字段展示用） */
function defaultToStr(value: string | undefined): string {
  return defaultTo(value, '')
}

/** 操作反馈统一写入口：有文案 = 与上方内容拉开 10px；清空 = 连 margin
 * 一起收掉——否则空的反馈区留着 margin，和面板 padding-bottom 叠成双倍底距 */
export function setFeedback(status: HTMLDivElement, msg: string, color = '#1976D2', asHtml = false) {
  if (asHtml) status.innerHTML = msg
  else status.textContent = msg
  status.style.color = color
  // 空文案 display:none——flex gap 容器里零高子项仍占一个 gap 槽（实测
  // 按钮距下方莫名多一截，2026-10-13）。间距由各 status 元素的静态
  // margin 承担（gap 容器里的 statusManual 不加 margin，用户嫌 8+10 叠加太宽）
  status.style.display = msg ? '' : 'none'
}

/** 切换按钮可用态：有暂存 = 微信绿可点；无 = 灰置 */
export function setBtnEnabled(btn: HTMLButtonElement, enabled: boolean) {
  btn.disabled = !enabled
  if (enabled) {
    btn.style.background = '#07c160'
    btn.style.color = '#fff'
    btn.style.cursor = 'pointer'
  } else {
    btn.style.background = '#e7e7eb'
    btn.style.color = '#aaa'
    btn.style.cursor = 'not-allowed'
  }
}

/** 刷新快照（标题/副标题/封面）+ 导入按钮可用态 + 头部「清空」按钮显隐。
    全部只依赖 storage 里的 pendingInject——快照在 expubgo 发送那一刻定格，
    编辑器后续怎么改都与这里无关；操作反馈区（status）由各操作流程自管 */
export async function refreshStatus(btn: HTMLButtonElement | null) {
  const { pendingInject } = await browser.storage.local.get(STORAGE_KEY_PENDING) as { pendingInject?: PendingInject }
  if (pendingInject) {
    // 快照文字：标题（两行省略）+ 副标题（两行省略）——textContent 赋值天然防注入
    const panelRefs = getPanelRefs()
    if (panelRefs) {
      panelRefs.titleText.textContent = defaultToStr(pendingInject.title)
      panelRefs.subtitleText.textContent = defaultToStr(pendingInject.subtitle)
      const hasText = defaultToStr(pendingInject.title) !== '' || defaultToStr(pendingInject.subtitle) !== ''
      panelRefs.snapshotText.style.display = hasText ? 'flex' : 'none'
    }
    const age = Math.floor((Date.now() - pendingInject.timestamp) / 1000)
    const ageStr = age < 60 ? `${age}秒前` : `${Math.floor(age / 60)}分钟前`
    console.info(`[expubgo-panel] 暂存就绪：《${defaultToStr(pendingInject.title)}》· ${ageStr}前`)
    // 封面快照：pendingInject.cover 的归一化坐标 + 原图本地渲染（与微信
    // crop 几何一致；坐标缺失 = 官方默认居中）。无封面 = 居中灰字占位
    const refs = getPanelRefs()
    if (refs) {
      const cover = pendingInject.cover
      if (cover?.oriImgUrl) {
        const bigCrop = normalizeCrop(cover.picCrop_235_1)
        const smallCrop = normalizeCrop(cover.picCrop_1_1)
        applyCropBackground(refs.bigShot, cover.oriImgUrl, bigCrop)
        applyCropBackground(refs.smallShot, cover.oriImgUrl, smallCrop)
        refs.bigEmpty.style.display = 'none'
        refs.smallEmpty.style.display = 'none'
        // 任一比例坐标缺失 + 组合图：快照与导入行为对齐（缺哪个补哪个，
        // 已声明的尊重原值）——异步探测 AR 后渲染，防错位守卫：仅当面板
        // 仍显示同一张图时才覆盖
        if (!isNotNil(bigCrop) || !isNotNil(smallCrop)) {
          const url = cover.oriImgUrl
          void probeImageAspect(url).then((ar) => {
            const combined = isNotNil(ar) ? combinedCoverCrops(ar) : null
            if (!isNotNil(combined) || !getPanelRefs()) return
            if (!refs.bigShot.style.backgroundImage.includes(url.slice(0, 60))) return
            applyCropBackground(refs.bigShot, url, isNotNil(bigCrop) ? bigCrop : combined.big)
            applyCropBackground(refs.smallShot, url, isNotNil(smallCrop) ? smallCrop : combined.small)
          })
        }
      } else {
        refs.bigShot.style.backgroundImage = 'none'
        refs.smallShot.style.backgroundImage = 'none'
        refs.bigEmpty.style.display = ''
        refs.smallEmpty.style.display = ''
      }
    }
    if (btn) setBtnEnabled(btn, true)
  } else {
    const panelRefs = getPanelRefs()
    if (panelRefs) {
      panelRefs.snapshotText.style.display = 'none'
      panelRefs.bigShot.style.backgroundImage = 'none'
      panelRefs.smallShot.style.backgroundImage = 'none'
      panelRefs.bigEmpty.style.display = ''
      panelRefs.smallEmpty.style.display = ''
    }
    if (btn) setBtnEnabled(btn, false)
  }
}
