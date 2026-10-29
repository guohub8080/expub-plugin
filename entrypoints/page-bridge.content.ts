/**
 * entrypoints/page-bridge.content.ts —— 通往微信编辑器内部 JSAPI 的主世界
 * 桥接层（原 page-bridge.js，逻辑不变）。文件名遵循 WXT 约定
 * <name>.content.<ext>。
 *
 * 运行在页面主世界（content_scripts 条目 world: "MAIN"、document_start），
 * 因为内容脚本活在隔离世界、看不见页面 JS 的全局变量——例如编辑器自身的
 * 内部桥接对象：
 *
 *   window.__MP_Editor_JSAPI__.invoke({ apiName, apiParam, sucCb, errCb })
 *
 * 本文件是唯一直接接触该对象的扩展代码；它把固定的 apiName 白名单内的
 * 调用转发给 weixin-mp.content.ts 使用，载体是 CustomEvent，detail 为 JSON
 * 字符串（跨世界安全的载荷形态）。主世界脚本拿不到任何扩展 API：纯 DOM/JS。
 *
 * 协议（定义在 @lib/messages）：
 * - 请求：document 事件 "expubgo-mp-invoke"，detail = JSON { requestId, apiName, apiParam }
 * - 响应：document 事件 "expubgo-mp-result"，detail = JSON { requestId, ok, value?, error? }
 *
 * 另承载「方形封面（1:1）预览」的只读探测通道（协议第 3 节）：document_start
 * 起 hook fetch/XHR 捕获 cropimage?action=crop_multi 响应（微信服务端生成的
 * 真 1:1 方图 URL），并提供沿 #js_cover_area 遍历 __vue__ 状态的封面坐标
 * 探测——两者都严格只读，绝不写页面任何状态。
 *
 * 该 JSAPI 是内部未文档化接口（微信改版可能变）——调用方必须把每次调用
 * 当作可失败对待，并保留 DOM 回退路线。
 */
import { isFunction, isString, isNumber, isNotNil } from 'es-toolkit/predicate'
import { defaultTo, isArray, isPlainObject } from 'es-toolkit/compat'
import {
  MP_INVOKE_EVENT,
  MP_RESULT_EVENT,
  MP_ALLOWED_APIS,
  COVER_QUERY_EVENT,
  COVER_RESULT_EVENT,
  COVER_UPDATED_EVENT,
  RENDER_ERROR_EVENT,
  CONSOLE_PULL_EVENT,
  CONSOLE_PULL_RESULT_EVENT,
  BATCH_FLOW_EVENT,
  PREVIEW_URL_EVENT,
  type MpInvokeRequest,
  type MpResult,
  type MpApiName,
  type CoverQueryResult,
} from '@lib/messages'

/** 编辑器内部桥接对象的形状（未文档化，仅用到部分） */
interface MpEditorJsapi {
  invoke(opts: {
    apiName: string
    apiParam?: Record<string, unknown>
    sucCb: (value: unknown) => void
    errCb: (err: unknown) => void
  }): void
}

declare global {
  interface Window {
    __MP_Editor_JSAPI__?: MpEditorJsapi
    __EXPUBGO_MP_BRIDGE_INSTALLED__?: boolean
  }
}

export default defineContentScript({
  matches: ['*://mp.weixin.qq.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    // 安装一次守卫：脚本理论上只会注入一份，防御性兜底
    if (window.__EXPUBGO_MP_BRIDGE_INSTALLED__) return
    window.__EXPUBGO_MP_BRIDGE_INSTALLED__ = true

    document.addEventListener(MP_INVOKE_EVENT, (event) => {
      let request: MpInvokeRequest | undefined
      try {
        request = JSON.parse((event as CustomEvent<string>).detail)
      } catch {
        return
      }
      // 没有 requestId 就无法关联回包——静默丢弃
      if (!request?.requestId) return
      const { requestId, apiName } = request
      const reply = (payload: Omit<MpResult, 'requestId'>) => {
        try {
          document.dispatchEvent(new CustomEvent(MP_RESULT_EVENT, {
            detail: JSON.stringify({ requestId, ...payload } satisfies MpResult),
          }))
        } catch { /* 页面正在卸载——尽力而为 */ }
      }
      // apiName 白名单校验：只放行 lib/messages 里列明的调用
      //（正文三件套 + 封面 change_cover）
      if (!apiName || !MP_ALLOWED_APIS.has(apiName as MpApiName)) {
        reply({ ok: false, error: `api not allowed: ${apiName}` })
        return
      }
      const jsapi = window.__MP_Editor_JSAPI__
      if (!jsapi || !isFunction(jsapi.invoke)) {
        reply({ ok: false, error: '__MP_Editor_JSAPI__ unavailable' })
        return
      }
      try {
        jsapi.invoke({
          apiName,
          apiParam: defaultTo(request.apiParam, {}),
          sucCb: (value) => reply({ ok: true, value: defaultTo(value, null) }),
          errCb: (err) => reply({
            ok: false,
            error: String(
              (err as { errMsg?: string; message?: string })?.errMsg
              || (err as { message?: string })?.message
              || err
              || 'jsapi error',
            ),
          }),
        })
      } catch (err) {
        reply({ ok: false, error: String((err as Error)?.message || err) })
      }
    })
    // ── 方形封面探测通道（只读；背景与证据链见 @lib/messages 第 3 节注释） ──

    /** crop_multi 捕获缓存：微信服务端生成的方图（[1]）与宽图（[0]）URL */
    const cropCache: { squareUrl?: string; wideUrl?: string } = {}

    /** 从 cropimage?action=crop_multi 的响应体缓存两个比例的真 URL。
        响应形状：{ result?: [{cdnurl,...}], list?: [...], cdn_url_list?: [...] }
        ——result[0]=2.35:1、result[1]=1:1（HAR 实证；三种字段名都兼容） */
    function cacheFromCropResponse(text: string) {
      try {
        const data = JSON.parse(text) as {
          result?: unknown
          list?: unknown
          cdn_url_list?: unknown
        }
        const list = defaultTo(data.result, defaultTo(data.list, data.cdn_url_list))
        if (!isArray(list)) return
        const urlOf = (index: number): string | undefined => {
          const item = list[index] as { cdnurl?: unknown } | undefined
          return isString(item?.cdnurl) && item.cdnurl.length > 0 ? item.cdnurl : void 0
        }
        const squareUrl = urlOf(1)
        const wideUrl = urlOf(0)
        if (isNotNil(squareUrl) || isNotNil(wideUrl)) {
          cropCache.squareUrl = squareUrl
          cropCache.wideUrl = wideUrl
          console.info('[ExPubPlugin][cover] crop_multi 捕获：square=%s wide=%s', squareUrl, wideUrl)
          // 主动广播：裁剪响应常晚于大图预览的 DOM 变化——只靠 DOM observer
          // 的同步会停在旧方图，收到本事件的隔离世界再补一次（见 messages.ts）
          try {
            document.dispatchEvent(new CustomEvent(COVER_UPDATED_EVENT, { detail: '{}' }))
          } catch { /* 页面卸载——尽力而为 */ }
        }
      } catch { /* 响应非 JSON（页面改版/错误页）——静默忽略 */ }
    }

    function isCropMultiUrl(url: string): boolean {
      return url.includes('cropimage') && url.includes('crop_multi')
    }

    // ── 预览链接捕获（只读旁路；机理见 @lib/messages PREVIEW_URL_EVENT 注释）──
    // previewdraft?action=scan 的响应 redirect_url = 二维码内容 = 浏览器可开的
    // 预览页链接（2026-10-17 实测：二维码解码与响应逐字相同、普通浏览器直接
    // 渲染文章预览页）
    function isPreviewScanUrl(url: string): boolean {
      return url.includes('previewdraft') && url.includes('action=scan')
    }
    function broadcastPreviewUrl(text: string) {
      try {
        const data = JSON.parse(text) as { redirect_url?: unknown }
        if (!isString(data.redirect_url) || data.redirect_url.length === 0) return
        document.dispatchEvent(new CustomEvent(PREVIEW_URL_EVENT, {
          detail: JSON.stringify({ url: data.redirect_url }),
        }))
      } catch { /* 响应非 JSON（页面改版/错误页）——静默忽略 */ }
    }

    // hook XHR（编辑器前端是 jQuery 体系，$.ajax 走 XHR）——document_start 早于
    // 页面脚本执行，包得住。挂在 prototype 上一次性覆盖所有实例。
    interface XhrTagged extends XMLHttpRequest { __expubgoUrl?: string }
    // 给重载过的原生 open 一个单一签名，便于 wrapper 里展开透传
    type XhrOpenArgs = [method: string, url: string | URL, async?: boolean, username?: string | null, password?: string | null]
    const rawOpen: (...args: XhrOpenArgs) => void = XMLHttpRequest.prototype.open
    const rawSend = XMLHttpRequest.prototype.send
    XMLHttpRequest.prototype.open = function (
      this: XhrTagged,
      method: string,
      url: string | URL,
      async?: boolean,
      username?: string | null,
      password?: string | null,
    ) {
      this.__expubgoUrl = String(url)
      return rawOpen.call(this, method, url, async, username, password)
    }
    XMLHttpRequest.prototype.send = function (this: XhrTagged, ...args: Parameters<typeof rawSend>) {
      if (isCropMultiUrl(defaultTo(this.__expubgoUrl, ''))) {
        this.addEventListener('load', () => cacheFromCropResponse(this.responseText))
      } else if (isPreviewScanUrl(defaultTo(this.__expubgoUrl, ''))) {
        this.addEventListener('load', () => broadcastPreviewUrl(this.responseText))
      }
      return rawSend.apply(this, args)
    }

    // hook fetch（部分新版链路走 fetch）——同样只读旁路，原样放行
    const rawFetch = window.fetch
    if (isFunction(rawFetch)) {
      window.fetch = async (...args: Parameters<typeof fetch>): Promise<Response> => {
        const response = await rawFetch(...args)
        try {
          if (isCropMultiUrl(String(args[0]))) {
            void response.clone().text().then(cacheFromCropResponse).catch(() => {})
          } else if (isPreviewScanUrl(String(args[0]))) {
            void response.clone().text().then(broadcastPreviewUrl).catch(() => {})
          }
        } catch { /* 旁路失败不影响原响应 */ }
        return response
      }
    }

    /** 封面状态相关的键名（vue 状态里见过/预期会见的：坐标、URL、fileid） */
    function isCoverKey(key: string): boolean {
      return /pic_?crop/i.test(key)
        || /^crop_?list/i.test(key)
        || /^cdn_?1_?1/i.test(key)
        || key === 'oriImgUrl'
        || /^cdn_?url/i.test(key)
    }

    /** 沿 #js_cover_area 找挂 Vue 实例的元素（__vue__），在其 $data 里深度找
        封面状态。全部只读 + 限深限宽（深度 3 层、单层最多 30 键、命中即止），
        防止误碰巨型组件树。weui-desktop 是 Vue 体系、DOM 挂 __vue__ 属实，
        但封面组件具体挂在哪个元素属**未现场验证的推测**——探测失败即静默
        返回空，由隔离世界走降级路线。 */
    function probeVueCoverState(): Record<string, unknown>[] {
      const matches: Record<string, unknown>[] = []
      const seen = new Set<unknown>()
      const collect = (obj: unknown, depth: number) => {
        if (depth > 3 || obj == null || matches.length >= 3) return
        if (seen.has(obj)) return
        seen.add(obj)
        if (isArray(obj)) {
          for (const item of obj.slice(0, 12)) collect(item, depth + 1)
          return
        }
        if (!isPlainObject(obj)) return
        const hit: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(obj)) {
          if (isCoverKey(key) && (isString(value) || isNumber(value) || isArray(value))) hit[key] = value
        }
        if (Object.keys(hit).length > 0) matches.push(hit)
        for (const value of Object.values(obj).slice(0, 30)) collect(value, depth + 1)
      }
      const root = document.querySelector('#js_cover_area')
      if (!root) return matches
      // 候选元素：封面区向上最多 8 层祖先 + 内部前 60 个后代
      const nodes: Element[] = []
      for (let el: Element | null = root; el != null && nodes.length < 8; el = el.parentElement) {
        nodes.push(el)
      }
      nodes.push(...Array.from(root.querySelectorAll('*')).slice(0, 60))
      for (const node of nodes) {
        const vm = (node as Element & { __vue__?: unknown }).__vue__
        if (vm == null) continue
        collect(defaultTo((vm as { $data?: unknown }).$data, vm), 0)
        if (matches.length >= 3) break
      }
      return matches
    }

    document.addEventListener(COVER_QUERY_EVENT, (event) => {
      let query: { requestId?: string } | undefined
      try { query = JSON.parse((event as CustomEvent<string>).detail) } catch { return }
      if (!query?.requestId) return
      const requestId = query.requestId
      const reply = (payload: Omit<CoverQueryResult, 'requestId'>) => {
        try {
          document.dispatchEvent(new CustomEvent(COVER_RESULT_EVENT, {
            detail: JSON.stringify({ requestId, ...payload } satisfies CoverQueryResult),
          }))
        } catch { /* 页面正在卸载——尽力而为 */ }
      }
      try {
        // 优先级：crop_multi 捕获（真图）> Vue 状态（坐标/URL）> 什么都没有
        if (isNotNil(cropCache.squareUrl)) {
          reply({ source: 'crop-hook', squareUrl: cropCache.squareUrl, wideUrl: cropCache.wideUrl })
          return
        }
        const vueMatches = probeVueCoverState()
        if (vueMatches.length > 0) {
          reply({ source: 'vue-state', vueMatches })
          return
        }
        reply({ source: 'none', wideUrl: cropCache.wideUrl })
      } catch (err) {
        console.warn('[ExPubPlugin][cover] 探测异常，走降级', err)
        reply({ source: 'none' })
      }
    })

    // ── 页面错误转发（2026-10-16，生产也生效）──隔离世界收不到主世界的
    // uncaught error / unhandledrejection（抢救钩子在隔离世界挂监听零触发的
    // 实锤），主世界监听后转发回隔离世界。微信切换渲染崩（renderIconTips
    // 的 getComputedStyle(null)，"Uncaught (in promise)" 形态走 reject）时，
    // 隔离世界的渲染崩塌抢救靠这条通道才收得到
    const forwardRenderError = (kind: 'error' | 'reject', msg: string) => {
      if (msg === '') return
      try {
        document.dispatchEvent(new CustomEvent(RENDER_ERROR_EVENT, {
          detail: JSON.stringify({ kind, msg: msg.slice(0, 200) }),
        }))
      } catch { /* 页面卸载期——尽力而为 */ }
    }
    window.addEventListener('error', (ev) => { forwardRenderError('error', String(ev.message)) })
    window.addEventListener('unhandledrejection', (ev) => { forwardRenderError('reject', String(ev.reason)) })

    // ── console 包装（生产嗅探 + dev 采集二合一，2026-10-16）──
    // 生产：批次弹窗流程是**无头**的（itemShowType:0 无可视 DOM，DOM 级探测
    // 全部失明），唯一痕迹是 __editor_batch_dialogs__ 的 console 日志，且
    // **先于 onOk 渲染 70-200ms**（16:10 日志实锤：14.000 信号 → 14.072 渲染
    // 崩）——嗅探命中即广播 BATCH_FLOW_EVENT，隔离世界先软还原，竞速可胜。
    // dev：另发 CONSOLE_TAP 采集（面板「复制全部 console」）。包装必须透传
    // 原始调用且自身绝不过载页面（try 兜底 + 限长）
    // dev 主世界权威缓冲：从 document_start（先于页面脚本）逐条记录，面板
    // 复制按钮按需拉取（CONSOLE_PULL_EVENT → CONSOLE_PULL_RESULT_EVENT）——
    // 面板侧缓冲起点晚（document_idle 挂载），加载期日志只有这里才有
    const devTapBuf: string[] = []
    const DEV_TAP_MAX = 1500
    const pushTap = (level: string, text: string) => {
      devTapBuf.push(new Date().toISOString().slice(11, 23) + ' [' + level + '] ' + text)
      if (devTapBuf.length > DEV_TAP_MAX) devTapBuf.shift()
    }
    document.addEventListener(CONSOLE_PULL_EVENT, (event) => {
      let query: { requestId?: string } | undefined
      try { query = JSON.parse((event as CustomEvent<string>).detail) } catch { return }
      if (query?.requestId == null) return
      try {
        document.dispatchEvent(new CustomEvent(CONSOLE_PULL_RESULT_EVENT, {
          detail: JSON.stringify({ requestId: query.requestId, lines: devTapBuf }),
        }))
      } catch { /* 卸载期尽力而为 */ }
    })
    const fmtArg = (a: unknown): string => {
      if (isString(a)) return a
      if (a instanceof Error) return defaultTo(a.stack, String(a))
      try { return defaultTo(JSON.stringify(a), String(a)) } catch { return String(a) }
    }
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      const orig = console[level].bind(console)
      console[level] = (...args: unknown[]) => {
        const first = args[0]
        if (isString(first)) {
          // 流程信号：display = 批次弹窗现身（onOk 渲染前 70-200ms，先还原
          // 竞速）；settle = setHistory（切换渲染落定，提前解除保持——否则
          // 「微信流程进行中」提示要干等 8s，2026-10-16 用户嫌久）
          let kind = ''
          if (first.includes('__editor_batch_dialogs__')) kind = 'display'
          else if (first.includes('setHistory')) kind = 'settle'
          if (kind !== '') {
            try { document.dispatchEvent(new CustomEvent(BATCH_FLOW_EVENT, { detail: JSON.stringify({ kind }) })) } catch { /* 尽力而为 */ }
          }
        }
        if (import.meta.env.DEV) {
          try {
            const text = args.slice(0, 6).map(fmtArg).join(' ').slice(0, 500)
            pushTap(level, text)
          } catch { /* 采集失败不影响页面 */ }
        }
        orig(...args)
      }
    }

    // ── dev 专属空查询探针（2026-10-16 用户需求：新建文章时更新探针拿实证）──
    // renderIconTips 的 getComputedStyle(null) 说明某个 querySelector 返回了
    // null——抓现行：包装 querySelector，选择器命中 icon/tip/claim/source/
    // origined 关键词且返回 null 时，把**确切选择器 + 调用链**打进 console
    // 采集；再包装 getComputedStyle 抓空参现场（不吞错——崩溃照常抛给微信，
    // 抢救机制不受影响）。整容器搬移下崩溃依然发生（16:01 日志），说明查询
    // 根不在 #article_setting_area 上——靠本探针点名
    if (import.meta.env.DEV) {
      const tapProbe = (label: string) => {
        try {
          const stack = defaultTo(new Error().stack, '')
          const tail = stack.split('\n').slice(2, 9).join(' <- ')
          pushTap('探针', label + ' 调用链: ' + tail.slice(0, 400))
        } catch { /* 尽力而为 */ }
      }
      const RELEVANT = /icon|tip|claim|source|origined/i
      // 空集探针限速：500ms 一条（querySelectorAll 空集在页面上很常见）
      let lastProbeTapAt = 0
      const maybeTap = (label: string) => {
        if (Date.now() - lastProbeTapAt < 500) return
        lastProbeTapAt = Date.now()
        tapProbe(label)
      }
      const rawDocQS = Document.prototype.querySelector
      Document.prototype.querySelector = function (this: Document, sel: string) {
        const r = rawDocQS.call(this, sel)
        if (r == null && RELEVANT.test(sel)) tapProbe('[探针·空查询] ' + sel)
        return r
      } as typeof rawDocQS
      const rawDocQSA = Document.prototype.querySelectorAll
      Document.prototype.querySelectorAll = function (this: Document, sel: string) {
        const r = rawDocQSA.call(this, sel)
        if (r.length === 0 && RELEVANT.test(sel)) maybeTap('[探针·空集] ' + sel)
        return r
      } as typeof rawDocQSA
      const rawElQS = Element.prototype.querySelector
      Element.prototype.querySelector = function (this: Element, sel: string) {
        const r = rawElQS.call(this, sel)
        if (r == null && RELEVANT.test(sel)) {
          tapProbe('[探针·空查询·元素域] ' + sel + ' @ ' + (this.id || [...this.classList].slice(0, 2).join('.') || this.tagName))
        }
        return r
      } as typeof rawElQS
      const rawElQSA = Element.prototype.querySelectorAll
      Element.prototype.querySelectorAll = function (this: Element, sel: string) {
        const r = rawElQSA.call(this, sel)
        if (r.length === 0 && RELEVANT.test(sel)) {
          maybeTap('[探针·空集·元素域] ' + sel + ' @ ' + (this.id || [...this.classList].slice(0, 2).join('.') || this.tagName))
        }
        return r
      } as typeof rawElQSA
      const rawGCS = window.getComputedStyle.bind(window)
      window.getComputedStyle = ((el: Element, pseudoElt?: string | null) => {
        if (el == null) tapProbe('[探针·getComputedStyle 空参]')
        return rawGCS(el as Element, pseudoElt)
      }) as typeof window.getComputedStyle
    }
  },
})
