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
 * 调用转发给 wechat.content.ts 使用，载体是 CustomEvent，detail 为 JSON
 * 字符串（跨世界安全的载荷形态）。主世界脚本拿不到任何扩展 API：纯 DOM/JS。
 *
 * 协议（定义在 @lib/messages）：
 * - 请求：document 事件 "expubgo-mp-invoke"，detail = JSON { requestId, apiName, apiParam }
 * - 响应：document 事件 "expubgo-mp-result"，detail = JSON { requestId, ok, value?, error? }
 *
 * 该 JSAPI 是内部未文档化接口（微信改版可能变）——调用方必须把每次调用
 * 当作可失败对待，并保留 DOM 回退路线。
 */
import { isFunction } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'
import {
  MP_INVOKE_EVENT,
  MP_RESULT_EVENT,
  MP_ALLOWED_APIS,
  type MpInvokeRequest,
  type MpResult,
  type MpApiName,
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
      // apiName 白名单校验：只放行 lib/messages 里列出的三个调用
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
  },
})
