/**
 * entrypoints/expubgo.content.ts —— expubgo 侧的内容脚本（原 content-expubgo.js，
 * 逻辑不变）。文件名遵循 WXT 约定 <name>.content.<ext>。
 *
 * 职责：转发器。监听 expubgo 页面「发送至插件」按钮 postMessage 出来的文章
 * 数据（标题 / 副标题 / 正文 HTML / articleId / 封面载荷），写入
 * browser.storage.local 的 pendingInject，留给微信编辑器侧的 weixin-mp.content.ts
 * 消费。
 *
 * 另一职责（document_start，先于一切子资源）：注入
 * <meta name="referrer" content="no-referrer">。防盗链定则（2026-10-09）：
 * 微信图床的 Referer 改写全权在插件——background 的 DNR 规则 set
 * Referer: mp.weixin.qq.com；但 DNR 的 set **盖不过页面自带的 Referer**
 * （2026-10-06 实测：页面默认策略发出 Referer: http://localhost:6768 直达
 * 图床被判盗链 403，全图裂）。故链条 = 本脚本先注入 no-referrer（页面源码
 * index.html 保持零 referrer 声明）→ 请求不带 Referer → DNR set 注入合法
 * Referer → 图床放行。页面若自带 referrer meta，尊重之、不覆盖。
 *
 * 集成协议（v2，定义在 @lib/messages）：
 * - 入口按钮由 expubgo 外壳自带（ButtonTable 操作面板的「发送至插件」行）；
 *   本脚本不再自己注入按钮——数据直接来自外壳（本地/网络文章一样），正文
 *   HTML 与外壳「复制富文本」同源（网络文章走 iframe 中继）
 * - Hello 探测（检测通道，与数据通道解耦）：外壳发 MSG_HELLO，本侧回
 *   MSG_HELLO_ACK 并携带 protocolVersion + extVersion——「已安装但已过期」
 *   与「未安装」因此可区分（孤儿化时 extVersion 为 ''）。
 *
 * 运行环境：localhost（http+https）、guohub.top / *.guohub.top、*.github.io /
 * *.pages.dev / *.vercel.app / *.netlify.app 镜像、file:// 页面（本地导出的单页 HTML）。file:// 需要在
 * chrome://extensions 手动打开「允许访问文件网址」，且其 origin 可能序列化成
 * "file://" 或不透明的 "null"——下面 isSelfMessage 两种都放行，导出页才能与
 * 插件通信。
 *
 * 扩展重载后的孤儿实例自检：重载扩展不会重注入已打开的页面，旧实例的全部
 * runtime 绑定都会失效（"Extension context invalidated"）。每条消息处理前都
 * 检查 browser.runtime.id；断连时回 ok:false 的 ack 提示刷新页面，而不是抛
 * Uncaught Error。
 */
import { browser } from 'wxt/browser'
import { isString, isNil } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'
import {
  PROTOCOL_VERSION,
  MSG_INJECT,
  MSG_INJECT_ACK,
  MSG_HELLO,
  MSG_HELLO_ACK,
  STORAGE_KEY_PENDING,
  type InjectPayload,
  type InjectAck,
} from '@lib/messages'

export default defineContentScript({
  matches: [
    '*://localhost/*',
    '*://127.0.0.1/*',
    '*://guohub.top/*',
    '*://*.guohub.top/*',
    '*://*.github.io/*',
    '*://*.pages.dev/*',
    '*://*.vercel.app/*',
    '*://*.netlify.app/*',
    'file:///*',
  ],
  runAt: 'document_start',
  // allFrames：文章可能渲染在 iframe 里（网络文章中继、fkg 公众号视图等），
  // iframe 是独立文档——顶层注入的 no-referrer meta 管不到它，其图片请求会
  // 按默认策略自带 Referer: http://localhost:6768 发出去（DNR set 盖不过，
  // 2026-10-09 实测）→ 图床 403 裂图。必须逐帧注入（消息通道天然按帧隔离，
  // isSelfMessage 只认本 window，多帧监听无副作用）
  allFrames: true,
  main() {
    /**
     * 防盗链前提注入（见文件头「另一职责」）。时机与位置双要点：
     * - 时机：meta 必须在任何子资源加载之前生效（runAt 提前到 document_start 的
     *   唯一理由）；head 缺席时等待窗口在解析早期，远早于子资源请求；
     * - 位置：head 缺席时【绝不能自建 head】——解析器随后会另建真 head，
     *   document.head 取第一个 → 指向自建的空 head，页面的 <link rel=icon>/
     *   <title> 落在第二个 head 里被浏览器无视（2026-10-10 实测：双 head →
     *   Chromium 回落 /favicon.ico → favicon 消失）。等真 head 出现再注入。
     */
    function ensureNoReferrerMeta() {
      if (document.querySelector('meta[name="referrer"]')) return
      const head = document.head
      if (head) {
        const meta = document.createElement('meta')
        meta.setAttribute('name', 'referrer')
        meta.setAttribute('content', 'no-referrer')
        meta.setAttribute('data-expubgo', 'referrer-policy')
        head.insertBefore(meta, head.firstChild)
        return
      }
      const observer = new MutationObserver(() => {
        const realHead = document.head
        if (isNil(realHead)) return
        observer.disconnect()
        if (document.querySelector('meta[name="referrer"]')) return
        const meta = document.createElement('meta')
        meta.setAttribute('name', 'referrer')
        meta.setAttribute('content', 'no-referrer')
        meta.setAttribute('data-expubgo', 'referrer-policy')
        realHead.insertBefore(meta, realHead.firstChild)
      })
      observer.observe(document.documentElement, { childList: true, subtree: true })
    }

    ensureNoReferrerMeta()

    // ── 裂图诊断埋点（隔离世界，allFrames 逐帧各自打）──
    // 三类读数（配合 background 的 onRuleMatchedDebug 埋点构成完整链路定位）：
    // ① 帧信息：policy 应为 no-referrer、meta 应带 data-expubgo——验证注入到位
    // ② 图片失败监听：捕获阶段的资源 error 事件
    // ③ mmbiz 资源报告：responseStatus=0 且 transferSize=0 → 请求没出浏览器
    //   （本地拦截，多半是别的扩展）；403 → 到了微信、被 Referer 拒；
    //   200 → 与防盗链无关（图链本身或内容问题）
    console.info(
      `[expubgo-diag] frame=${location.href.slice(0, 80)} policy=${(document as Document & { referrerPolicy?: string }).referrerPolicy}`
      + ` meta=${defaultTo(document.querySelector('meta[data-expubgo]')?.outerHTML, '未注入')}`,
    )
    // 自愈集合（WeakSet 不落 DOM，避免污染「复制富文本」抓到的 HTML）
    const healedImgs = new WeakSet<HTMLImageElement>()
    window.addEventListener('error', (e) => {
      const target = e.target as HTMLImageElement | null
      if (target?.tagName !== 'IMG' || !target.src.includes('mmbiz')) return
      if (healedImgs.has(target)) return
      healedImgs.add(target)
      console.warn(`[expubgo-diag] 图片加载失败（尝试自愈）：${target.src.slice(0, 100)}`)
      // 自愈 = cache-bust 重拉：微信图床对多余 query 参数无感（仅改变缓存键），
      // 绕开「坏时期的 200+占位图缓存尸体」（2026-10-10 定论：拒绝响应也是
      // 200，会被正常缓存）；重拉走现行完整链路（帧 no-referrer + DNR set）。
      // 成功则换 src 让用户肉眼看到复活；失败则是持续性问题，只记日志
      const probe = new Image()
      probe.onload = () => {
        console.info(`[expubgo-diag] ↻ 自愈成功：${target.src.slice(0, 80)}`)
        target.src = probe.src
      }
      probe.onerror = () => console.warn(`[expubgo-diag] ↻ 自愈失败（持续性问题，非缓存）：${target.src.slice(0, 80)}`)
      probe.src = `${target.src}${target.src.includes('?') ? '&' : '?'}expubgo-probe=${Date.now()}`
    }, true)
    const reportMmbiz = (wave: string) => {
      const rows = performance.getEntriesByType('resource')
        .filter(r => r.name.includes('mmbiz'))
        .map(r => {
          const res = r as PerformanceResourceTiming & { responseStatus?: number }
          return `status=${defaultTo(res.responseStatus, '?')} transfer=${res.transferSize} ${res.name.slice(0, 70)}`
        })
      console.info(`[expubgo-diag] mmbiz 资源报告（${wave}，本帧 ${rows.length} 条）`, rows)
    }
    window.addEventListener('load', () => {
      setTimeout(() => reportMmbiz('load+2s'), 2000)
      setTimeout(() => reportMmbiz('load+6s'), 6000)
    })

    /**
     * 同源消息守卫。硬校验是 e.source === window（必须是本脚本所在的那個
     * window）；origin 只是锦上添花的第二道保险。
     */
    function isSelfMessage(e: MessageEvent): boolean {
      if (e.source !== window) return false
      if (e.origin === window.location.origin) return true
      return window.location.protocol === 'file:' && (e.origin === 'file://' || e.origin === 'null')
    }

    // ── 数据通道：expub-plugin-inject（消息名来自 expub-tool/protocol v4） ──
    window.addEventListener('message', (e: MessageEvent) => {
      if (!isSelfMessage(e)) return
      const data = e.data as { type?: string; reqId?: string | number; payload?: InjectPayload } | null
      if (!data || data.type !== MSG_INJECT || !data.payload) return

      const reqId = data.reqId
      const ack = (ok: boolean, error?: string) => {
        const msg: InjectAck = { type: MSG_INJECT_ACK, reqId: reqId!, ok, error }
        try {
          window.postMessage(msg, window.location.origin)
        } catch { /* 页面正在卸载之类的边缘情况——尽力而为 */ }
      }

      const payload = data.payload
      if (!isString(payload.html) || payload.html === '') {
        ack(false, 'payload 缺少 html')
        return
      }

      // 扩展已重载/禁用：本实例已孤儿化；提示刷新页面让新脚本接管
      if (!browser.runtime?.id) {
        ack(false, '扩展已重载，请刷新本页面（F5）让新版本 content script 生效')
        return
      }

      void (async () => {
        try {
          await browser.storage.local.set({
            [STORAGE_KEY_PENDING]: {
              title: defaultTo(payload.title, ''),
              subtitle: defaultTo(payload.subtitle, ''),
              html: payload.html,
              articleId: defaultTo(payload.articleId, ''),
              cover: payload.cover,
              source: 'expubgo',
              timestamp: defaultTo(payload.timestamp, Date.now()),
            },
          })
          ack(true)
        } catch (err) {
          ack(false, `写入 storage 失败：${(err as Error).message}`)
        }
      })()
    })

    // Hello 探测处理——存在性 + 版本协商，零副作用（绝不碰 storage）。刻意
    // 用独立 listener，让上面的数据通道保持纯粹；探测不允许以任何方式依赖
    // inject 的校验路径。
    window.addEventListener('message', (e: MessageEvent) => {
      if (!isSelfMessage(e)) return
      const data = e.data as { type?: string; reqId?: string | number } | null
      if (!data || data.type !== MSG_HELLO) return

      // 扩展重载后的孤儿化：runtime 绑定已死、manifest 不可达——extVersion
      // 保持 ''（见文件头），而不是抛异常
      const extVersion = browser.runtime?.id ? browser.runtime.getManifest().version : ''
      try {
        window.postMessage({
          type: MSG_HELLO_ACK,
          reqId: data.reqId,
          protocolVersion: PROTOCOL_VERSION,
          extVersion,
        }, window.location.origin)
      } catch { /* 页面正在卸载之类的边缘情况——尽力而为 */ }
    })
  },
})
