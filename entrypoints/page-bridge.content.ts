/**
 * entrypoints/page-bridge.content.ts — MAIN-world bridge to the WeChat editor's
 * internal JSAPI (was page-bridge.js; logic unchanged). Filename follows the
 * WXT convention <name>.content.<ext>.
 *
 * Runs in the page's main world (a content_scripts entry with world: "MAIN",
 * document_start) because content scripts live in an isolated world and cannot
 * see page JS globals such as window.__MP_Editor_JSAPI__ — the editor's own
 * internal bridge:
 *
 *   window.__MP_Editor_JSAPI__.invoke({ apiName, apiParam, sucCb, errCb })
 *
 * This file is the only extension code with direct access; it forwards a fixed
 * allowlist of editor calls for wechat.content.ts via CustomEvents. The event
 * detail is a JSON string — the cross-world-safe payload shape. MAIN-world
 * scripts get no chrome.* APIs: pure DOM/JS only.
 *
 * The JSAPI is internal and undocumented (may change when WeChat updates the
 * editor) — callers must treat every call as fallible and keep a DOM fallback.
 */
import {
  MP_INVOKE_EVENT,
  MP_RESULT_EVENT,
  MP_ALLOWED_APIS,
  type MpInvokeRequest,
  type MpResult,
  type MpApiName,
} from '@/lib/messages'

/** Shape of the editor's internal bridge object (undocumented, partial) */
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
    if (window.__EXPUBGO_MP_BRIDGE_INSTALLED__) return
    window.__EXPUBGO_MP_BRIDGE_INSTALLED__ = true

    document.addEventListener(MP_INVOKE_EVENT, (event) => {
      let request: MpInvokeRequest | undefined
      try {
        request = JSON.parse((event as CustomEvent<string>).detail)
      } catch {
        return
      }
      // No requestId → we couldn't correlate a reply anyway; drop silently
      if (!request?.requestId) return
      const { requestId, apiName } = request
      const reply = (payload: Omit<MpResult, 'requestId'>) => {
        try {
          document.dispatchEvent(new CustomEvent(MP_RESULT_EVENT, {
            detail: JSON.stringify({ requestId, ...payload } satisfies MpResult),
          }))
        } catch { /* page tearing down — best effort */ }
      }
      if (!apiName || !MP_ALLOWED_APIS.has(apiName as MpApiName)) {
        reply({ ok: false, error: `api not allowed: ${apiName}` })
        return
      }
      const jsapi = window.__MP_Editor_JSAPI__
      if (!jsapi || typeof jsapi.invoke !== 'function') {
        reply({ ok: false, error: '__MP_Editor_JSAPI__ unavailable' })
        return
      }
      try {
        jsapi.invoke({
          apiName,
          apiParam: request.apiParam || {},
          sucCb: (value) => reply({ ok: true, value: value ?? null }),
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
