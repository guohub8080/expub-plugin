/**
 * entrypoints/weixin-mp.content.ts —— 微信编辑器侧内容脚本（瘦入口，只做编排）。
 * 原 wechat.content.ts，2026-10-28 按用户定则更名（微信侧模块命名一律
 * weixin-mp，对齐平台自指 mp.weixin.qq.com）。
 *
 * 职责按功能拆到 lib/weixin-mp/（2026-10-12 整理；panel 2026-10-18 再拆文件夹）：
 * - lib/weixin-mp/editor.ts —— 编辑器交互（DOM 锚点 / JSAPI 客户端 / 代码锁 /
 *   正文读写），含全部「改本入口前必读」的攻防背景注释
 * - lib/weixin-mp/cover.ts —— 封面数学（裁剪几何 / 组合图智能默认）+ 方图预览卡
 * - lib/weixin-mp/panel/ —— 侧栏面板「ExPubPlugin草稿箱」UI（创建 / 反馈 / 快照刷新）
 *
 * 本文件保留：动作编排（导入 / 手动粘贴导入 / 清空 / 取消暂存 / 获取源码 /
 * 尽力清封面）、面板挂载与接线、storage 实时联动、启动 observer。
 *
 * 面板快照与编辑器方图预览的语义区分：快照 = pendingInject 在 expubgo 发送
 * 那一刻定格（storage 驱动）；方图预览卡 = 编辑器实时状态的只读镜像。
 */
import { browser } from 'wxt/browser'
import { delay } from 'es-toolkit'
import { isString, isNotNil } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'
import {
  STORAGE_KEY_PENDING,
  type PendingInject,
} from '@lib/messages'
import {
  logDebug,
  logTs,
  setNativeValue,
  findTitleEditor,
  findBodyEditor,
  findDigestEditor,
  tryExpandDigest,
  replaceSource,
  waitForStableDoc,
  invokeMpEditorApi,
  editorJsapiReady,
  getEditorHtml,
  triggerWeixinMpSave,
  writeBody,
  clearBody,
} from '@lib/weixin-mp/editor'
import { twoStageDiffReport } from '@lib/weixin-mp/save-diff'
import {
  extractBgUrl,
  probeImageAspect,
  combinedCoverCrops,
  syncSquarePreview,
  watchSquarePreview,
  initCoverUpdatedListener,
} from '@lib/weixin-mp/cover'
import {
  EXPUB_PANEL_ID,
  resetDiffLog,
  showDiffLog,
  createSidePanel,
  setPanelRefs,
  getPanelRefs,
  setFeedback,
  refreshStatus,
  holdNativeForImport,
  releaseNativeImportHold,
} from '@lib/weixin-mp/panel'

export default defineContentScript({
  matches: ['*://mp.weixin.qq.com/*'],
  runAt: 'document_idle',
  main() {
    // ── 动作：清空封面（尽力而为 + 如实报告） ──

    /** 数一下当前可见的 weui-desktop 弹窗（用于「点击后是否新弹了确认框」
        的前后对比——只确认由我们自己触发的弹窗，绝不误点既有弹窗） */
    function visibleDialogCount(): number {
      return [...document.querySelectorAll<HTMLElement>('.weui-desktop-dialog__wrapper, .weui-desktop-dialog')]
        .filter(el => el.offsetParent !== null).length
    }

    /**
     * 尽力移除封面。事实背景（查证结论，2026-10）：微信编辑器**不提供移除
     * 封面的入口**——官方仅支持替换/裁剪（hover 只有「修改」「换一张」），
     * JSAPI 也只有 change_cover 无 remove，全网自动化项目均未找到删除控件。
     * 策略 = 尽力探测 + 如实报告：
     * - 没设封面 → 视为已清（removed）
     * - 找到疑似移除控件（class 线索或「删除/移除/清除封面」文案）→ 点击；
     *   若因此**新弹出**确认框则点其主按钮；以大图预览 URL 消失判成功
     * - 找不到/没生效 → not-found / failed（调用方如实展示；残留封面会被
     *   下次「一键导入」的 change_cover 直接覆盖，主流工作流里无害）
     */
    async function tryClearCover(): Promise<'removed' | 'not-found' | 'failed'> {
      const coverArea = document.querySelector('#js_cover_area')
      if (!coverArea) return 'not-found'
      const bigPreview = coverArea.querySelector<HTMLElement>('.js_cover_preview_new')
      if (!bigPreview || !extractBgUrl(bigPreview)) return 'removed' // 本来就没封面

      // 候选控件：class 线索（js_del_cover 等未见实证，防御性枚举）+ 精确文案匹配
      const byText = [...coverArea.querySelectorAll<HTMLElement>('a, button, span, div')]
        .find(el => /删除封面|移除封面|清除封面/.test(defaultTo(el.textContent, '').replace(/\s+/g, '')))
      const del = defaultTo(
        byText,
        coverArea.querySelector<HTMLElement>('.js_del_cover, .js_delCover, .js_delete_cover, .js_remove_cover'),
      )
      // 埋点（2026-10-16 用户清空封面排障）：命中路径（文案 vs class）、控件
      // 身份与可见性、封面区所在容器（原生位/挂栏）——失败时每一步有迹可循
      logDebug('clear', '封面移除: 候选=' + (byText != null ? '文案匹配' : 'class 枚举')
        + ' 控件=<span' + (del?.id ? '#' + del.id : '') + '>'
        + ' 可见=' + (del != null && del.offsetParent !== null ? '✓' : '✗')
        + ' 封面区在=' + (coverArea.closest('#expubgo-config-rail') != null ? '挂栏' : '原生位'))
      if (!del) return 'not-found'

      const dialogsBefore = visibleDialogCount()
      del.click()
      await delay(600)
      // 仅当**我们的点击**新弹出了确认框才点其主按钮
      const dialogAppeared = visibleDialogCount() > dialogsBefore
      logDebug('clear', '已点删除控件，确认框' + (dialogAppeared ? '已弹出' : '未弹出') + '（before=' + dialogsBefore + ' after=' + visibleDialogCount() + '）')
      if (dialogAppeared) {
        const confirmBtn = [...document.querySelectorAll<HTMLElement>(
          '.weui-desktop-dialog__wrapper .weui-desktop-btn_primary, .weui-desktop-dialog .weui-desktop-btn_primary',
        )].filter(el => el.offsetParent !== null).pop()
        logDebug('clear', '确认按钮=' + (confirmBtn != null ? '命中<' + confirmBtn.tagName.toLowerCase() + '> label=' + String(defaultTo(confirmBtn.textContent, '')).trim() : '未找到'))
        confirmBtn?.click()
        await delay(600)
      }
      const stillThere = extractBgUrl(document.querySelector('#js_cover_area .js_cover_preview_new'))
      console.info('[ExPubPlugin][clear] 封面移除探测：点击了候选控件，结果 =', stillThere ? '未生效' : '已移除')
      return stillThere ? 'failed' : 'removed'
    }

    // ── 动作：四个面板按钮 ──

    /** 清空编辑器：抹掉标题、正文、摘要、封面——正文走与导入相同的 JSAPI 优先
        引擎，标题/摘要走相同 DOM 原语，封面尽力移除（微信无删除入口，如实报告） */
    async function doClearEditor(status: HTMLDivElement) {
      try {
        // 分片初始化未稳时动手会被还在灌入的分片淹没（已验证的坑）
        if (!(await waitForStableDoc())) {
          setFeedback(status, '编辑器仍在初始化（内容分片加载中），稍等几秒再点', '#C62828')
          return
        }
        // 清空同样钉原生位（2026-10-16 用户实锤「清空封面时依然有问题」）：
        // 封面删除/确认弹窗流程与保存管线同族，按原生位做作用域查询
        holdNativeForImport()
        const cleared: string[] = []
        let coverNote = ''
        // 1. 先正文：JSAPI set_content 一步到位走编辑器自身管线
        //   （回退：DOM 路线锁 + 空壳）
        await clearBody()
        cleared.push('正文')
        // 2. 标题（同一套源替换原语）
        const titleEl = findTitleEditor()
        if (titleEl) {
          if (titleEl.tagName === 'TEXTAREA') setNativeValue(titleEl as HTMLTextAreaElement, '')
          else replaceSource(titleEl, '', { asText: true })
          cleared.push('标题')
        }
        // 3. 摘要（可能藏在折叠区；展开等待放最后）
        await tryExpandDigest()
        const digestEl = findDigestEditor()
        if (digestEl) {
          setNativeValue(digestEl as HTMLTextAreaElement, '')
          cleared.push('摘要')
        }
        // 4. 封面（尽力而为 + 如实报告；详见 tryClearCover 注释）
        const coverOutcome = await tryClearCover()
        if (coverOutcome === 'removed') cleared.push('封面')
        else if (coverOutcome === 'not-found') {
          coverNote = '<br><span style="color:#B26A00;">封面未能移除：微信编辑器无删除入口（仅支持换图）；下次一键导入会直接覆盖</span>'
        } else {
          coverNote = '<br><span style="color:#B26A00;">封面移除未生效（已尝试），可手动换图或等下次导入覆盖</span>'
        }
        setFeedback(status, `已清空：${cleared.join('、') || '无可清区域'}${coverNote}`, '#1976D2', true)
        // 封面若被移除，方图预览同步隐藏（sync 内部自判有无封面）
        if (coverOutcome === 'removed') void syncSquarePreview()
        // 反馈自清（暂存胶囊/封面快照是独立区域，不受影响）
        setTimeout(() => { setFeedback(status, '') }, 3000)
      } catch (err) {
        console.error('[ExPubPlugin][clear]', err)
        setFeedback(status, `清空失败：${(err as Error).message}`, '#C62828')
      } finally {
        releaseNativeImportHold()
      }
    }

    /** 扔掉草稿（草稿箱 tab 左下角暗色按钮）：只清除插件内部的
        pendingInject；编辑器当前内容不动。按钮常驻，无暂存时点它给轻提示 */
    async function doCancelPending(status: HTMLDivElement, btn: HTMLButtonElement) {
      try {
        const { pendingInject } = await browser.storage.local.get(STORAGE_KEY_PENDING) as { pendingInject?: PendingInject }
        if (!pendingInject) {
          setFeedback(status, '当前没有暂存的草稿', '#999')
          setTimeout(() => { setFeedback(status, '') }, 3000)
          return
        }
        await browser.storage.local.remove(STORAGE_KEY_PENDING)
        // 先让胶囊/快照/按钮落定（storage 事件也会触发一次刷新），再写反馈
        await refreshStatus(btn)
        setFeedback(status, '已取消暂存（编辑器内容未动）', '#1976D2')
        setTimeout(() => { setFeedback(status, '') }, 3000)
      } catch (err) {
        console.error('[ExPubPlugin][cancel]', err)
        setFeedback(status, `取消失败：${(err as Error).message}`, '#C62828')
      }
    }

    /** 一键导入：正文 → 标题 → 摘要 → 封面，按序填充；封面走官方 JSAPI
        change_cover（域名护栏 + 组合图智能默认，见 lib/weixin-mp/cover.ts） */
    async function doImport(btn: HTMLButtonElement, status: HTMLDivElement) {
      const original = btn.textContent
      try {
        btn.textContent = '导入中…'
        btn.disabled = true
        // 微信保存/封面管线按原生位读封面状态——收纳中（缩到左边）封面可能
        // 不被保存（2026-10-16 实锤）：流程期间钉原生位，finally 释放
        holdNativeForImport()

        const { pendingInject } = await browser.storage.local.get(STORAGE_KEY_PENDING) as { pendingInject?: PendingInject }
        if (!pendingInject) {
          setFeedback(status, '没有暂存数据：请先在 expubgo 点「发送至插件」', '#C62828')
          btn.textContent = original
          btn.disabled = false
          return
        }

        const { title, subtitle, html } = pendingInject
        const filled: string[] = []
        const missed: string[] = []

        // 初始化稳定检查（分片加载中途动手会被淹没）
        if (!(await waitForStableDoc())) {
          setFeedback(status, '编辑器仍在初始化（内容分片加载中），稍等几秒再点', '#C62828')
          btn.textContent = original
          btn.disabled = false
          return
        }

        // 1. 先正文：JSAPI set_content = 走编辑器自身管线的整体替换
        //   （回退：DOM 路线直写 + 代码锁；JSAPI 被拒时如实展示错误原文）
        let jsapiWarn = ''
        if (html) {
          const outcome = await writeBody(html)
          if (outcome.jsapiError != null) {
            jsapiWarn = `<br><span style="color:#B26A00;">⚠ 微信导入接口拒绝：${outcome.jsapiError}（已走 DOM 直写回退）</span>`
          }
          filled.push('正文')
        } else {
          missed.push('正文')
        }

        // 2. 标题（ProseMirror 或旧版 #title）——同一套源替换原语
        const titleEl = findTitleEditor()
        if (titleEl && title) {
          if (titleEl.tagName === 'TEXTAREA') {
            setNativeValue(titleEl as HTMLTextAreaElement, title)
          } else {
            replaceSource(titleEl, title, { asText: true })
          }
          filled.push('标题')
        } else {
          missed.push('标题')
        }

        // 3. 摘要（#js_description 或旧版 #digest；可能藏在折叠区，展开等待放最后）
        await tryExpandDigest()
        const digestEl = findDigestEditor()
        if (digestEl && subtitle) {
          setNativeValue(digestEl as HTMLTextAreaElement, subtitle.slice(0, 120))
          filled.push('摘要')
        } else if (subtitle) {
          missed.push('摘要')
        }

        // 4. 封面（v3 载荷，外壳配置了封面才携带）：官方 JSAPI mp_editor_change_cover
        //    ——picCrop_* 为微信归一化坐标原样透传，缺失的比例按官方规则居中裁剪。
        //    域名护栏（纵深防御，外壳侧 coverUrlValid 已把一道）：仅微信图床可进 JSAPI
        if (pendingInject.cover?.oriImgUrl) {
          const c = pendingInject.cover
          let coverUrlOk = false
          try {
            const u = new URL(c.oriImgUrl)
            coverUrlOk = (u.protocol === 'http:' || u.protocol === 'https:')
              && (u.hostname === 'qpic.cn' || u.hostname.endsWith('.qpic.cn'))
          } catch { /* 非法 URL——按未通过处理 */ }
          if (!coverUrlOk) {
            missed.push('封面（非微信图床链接，已跳过）')
          } else {
            const coverParam: Record<string, unknown> = { oriImgUrl: c.oriImgUrl }
            if (isNotNil(c.picCrop_235_1)) coverParam.picCrop_235_1 = c.picCrop_235_1
            if (isNotNil(c.picCrop_1_1)) coverParam.picCrop_1_1 = c.picCrop_1_1
            // 任一比例坐标缺失就探测（载荷可只带一半坐标，如只带 picCrop_235_1
            // 主图没裁次图；组合图 AR≈3.35 的官方居中默认会裁到拼接缝，缺哪个
            // 补哪个——已声明的坐标一律尊重不覆盖。探测失败则缺的保持缺失 =
            // 微信官方居中，不阻断导入）
            if (!isNotNil(c.picCrop_235_1) || !isNotNil(c.picCrop_1_1)) {
              const ar = await probeImageAspect(c.oriImgUrl)
              const combined = isNotNil(ar) ? combinedCoverCrops(ar) : null
              if (isNotNil(combined)) {
                if (!isNotNil(coverParam.picCrop_235_1)) coverParam.picCrop_235_1 = combined.big
                if (!isNotNil(coverParam.picCrop_1_1)) coverParam.picCrop_1_1 = combined.small
                console.info('[ExPubPlugin][import] 组合封面图智能默认补齐缺失坐标（AR=', ar, '）')
              }
            }
            const coverResult = await invokeMpEditorApi('mp_editor_change_cover', coverParam, 10000)
            if (coverResult.ok) {
              filled.push('封面')
              setTimeout(() => void syncSquarePreview(), 800)
            } else {
              missed.push(`封面（${defaultTo(coverResult.error, '未知错误')}）`)
            }
          }
        }

        // 暂存刻意保留：不自动清除——文章可反复导入/比对；「取消暂存」
        // 按钮才是显式清除

        const missedTip = missed.length ? `<br><span style="color:#C62828;">未填充：${missed.join('、')}</span>` : ''
        setFeedback(status, `已导入${filled.join('、')}${missedTip}${jsapiWarn}`, '#2E7D32', true)
        btn.textContent = '✓ 已导入'
        btn.style.background = '#2E7D32'

        setTimeout(() => {
          btn.textContent = original
          btn.disabled = false
          setFeedback(status, '')
          void refreshStatus(btn)
        }, 3000)
      } catch (err) {
        console.error('[ExPubPlugin][import]', err)
        setFeedback(status, `导入失败：${(err as Error).message}`, '#C62828')
        btn.textContent = original
        btn.disabled = false
      } finally {
        releaseNativeImportHold()
      }
    }

    /** 从粘贴文本提取正文 HTML：整份 HTML 文档（另存文件 / 编辑器导出 /
        合并单文件）时取 <body> 内部；片段与纯文本 DOMParser 会原样落进
        body，取出来等价于原文——单条通路覆盖全部输入形态 */
    function extractBodyHtml(raw: string): string {
      const text = raw.trim()
      if (text === '') return ''
      const doc = new DOMParser().parseFromString(text, 'text/html')
      const bodyHtml = defaultTo(doc.body?.innerHTML, '').trim()
      // 空 body（理论上只有畸形输入）回退原文，不让用户白贴
      return bodyHtml !== '' ? bodyHtml : text
    }

    /** 手动导入（粘贴版，单按钮全流程）：粘贴框 HTML → 写入正文 → 调微信
        「保存为草稿」→ 改写报告**必做**。报告落「导入日志」卡（原「Diff
        日志」更名——日志覆盖全流程不只 diff，2026-10-13）。全流程留痕：
        每一步（写入路线/接口拒绝原因/读数/保存触发结果/报错位置）都进
        流程记录，**失败也生成日志**（保存未发生 → 导入期照比、保存期
        缺省并注明）；基线 = 粘贴源码，导入期清洗不再是盲区 */
    async function doManualImport(goBtn: HTMLButtonElement, input: HTMLTextAreaElement, status: HTMLDivElement) {
      const original = goBtn.textContent
      const sourceHtml = extractBodyHtml(input.value)
      logDebug('manual', '源码提取：粘贴', input.value.length, '→ body', sourceHtml.length, '字符')
      if (sourceHtml === '') {
        setFeedback(status, '粘贴内容为空：先在文本框贴入正文 HTML', '#C62828')
        input.focus()
        return
      }
      // 流程记录：无论成败都留案底（写入路线/读数/保存结果/报错在哪一步）
      const flowNotes: string[] = []
      const finishLog = async (afterImport: string, afterSave: string | null, extraNote: string): Promise<void> => {
        const report = twoStageDiffReport(sourceHtml, afterImport, afterSave, flowNotes)
        const total = report.counts.tagAdded + report.counts.tagRemoved + report.counts.tagChanged
          + report.counts.attrAdded + report.counts.attrRemoved + report.counts.attrChanged + report.counts.textChanged
        const refsNow = getPanelRefs()
        if (refsNow != null) showDiffLog(refsNow, report.markdown, total)
        const copied = await copyToClipboard(report.markdown)
        logDebug('manual', '剪贴板写入 =', copied, '报告', report.markdown.length, '字符')
        setFeedback(status, `✓ ${total} 处改写${copied ? '' : '（剪贴板失败）'}`, afterSave != null ? '#2E7D32' : '#B26A00')
        logTs('manual', '5/5 日志生成', report.markdown.length, '字符')
        setTimeout(() => { setFeedback(status, '') }, 6000)
      }
      try {
        goBtn.textContent = '导入中…'
        goBtn.disabled = true
        // 封面保存管线按原生位读状态（2026-10-16 实锤）：流程期间钉原生位
        holdNativeForImport()
        // 先清上一次的导入日志——流程中途失败时残留日志会冒充本次结果
        const refsReset = getPanelRefs()
        if (refsReset != null) resetDiffLog(refsReset)
        if (!(await waitForStableDoc())) {
          flowNotes.push('error=editor_unstable msg="初始化或上一轮保存收尾中" stage=pre_write')
          await finishLog(sourceHtml, null, '⚠ 编辑器未稳定，本次未导入')
          return
        }
        // 1. 写入正文（JSAPI 被拒如实记录——DOM 回退绕过导入门禁）
        const wOutcome = await writeBody(sourceHtml)
        flowNotes.push(`write route=${wOutcome.route}${wOutcome.jsapiError != null ? ` warn=jsapi_rejected msg="${wOutcome.jsapiError}"` : ''}`)
        logTs('manual', '1/5 写入完成', wOutcome.route, defaultTo(wOutcome.jsapiError, ''))
        const rejectNote = wOutcome.jsapiError != null ? `；⚠ 接口曾被拒（${wOutcome.jsapiError}），已走 DOM 回退` : ''
        if (wOutcome.jsapiError != null) {
          setFeedback(status, `⚠ 微信导入接口拒绝：${wOutcome.jsapiError}——已走 DOM 直写回退`, '#B26A00')
        }
        // 2. 等导入后现态稳定（导入期规范化完成）
        setFeedback(status, '已导入，等待编辑器规范化稳定…', '#1976D2')
        let afterImport = ''
        for (let i = 0; i < 12; i++) {
          await delay(600)
          const cur = await getEditorHtml()
          logDebug('manual', `导入后稳定轮询 #${i + 1} len=${cur.length}${cur === afterImport && cur !== '' ? '（收敛）' : ''}`)
          if (cur !== '' && cur === afterImport) break
          if (cur !== '') afterImport = cur
        }
        if (afterImport === '') {
          flowNotes.push('error=after_import_read_empty msg="JSAPI 与 DOM 兜底都拿不到，内容已写入"')
          await finishLog(sourceHtml, null, '⚠ 导入后读取失败（内容已写入）')
          return
        }
        flowNotes.push(`after_import chars=${afterImport.length}`)
        if (sourceHtml.length > 10000 && afterImport.length < sourceHtml.length * 0.3) {
          flowNotes.push(`warn=write_shrink pct=${Math.round((afterImport.length / sourceHtml.length) * 100)} msg="疑似未完整写入或仍在规范化"`)
        }
        logTs('manual', '2/5 导入后稳定', `${afterImport.length} 字符`)
        // 3. 调微信保存
        setFeedback(status, '规范化已稳定，正在触发「保存为草稿」…', '#1976D2')
        await delay(300) // 写入落定的小缓冲
        // 传导入后基线：保存等待走内容早退（成功约 1s 返回，不再傻等 20s 超时）
        const { outcome, toast, notes } = await triggerWeixinMpSave(20000, afterImport)
        const toastNote = toast !== '' ? `「${toast}」` : ''
        flowNotes.push(`save trigger=${outcome}${toast !== '' ? ` toast=${toastNote}` : ' toast=none msg="成功时微信常不弹提示，以内容变化为准"'}`)
        // 非主判定的提示（图片保存失败等资产迁移警告）逐条入档——不是保存被
        // 拒但操作者可见，2026-10-13 实测 data:URI 背景图保存时弹「图片保存失败」
        for (const n of notes) {
          if (n !== toast) flowNotes.push(`warn=save_window_toast msg="${n}"`)
        }
        logTs('manual', '3/5 保存触发', outcome, toast)
        if (outcome === 'no-button') {
          await finishLog(afterImport, null, '⚠ 已导入正文，但没找到「保存为草稿」按钮——保存未发生')
          return
        }
        // 微信明确拒绝（字数超限 / 内容不合规等）——提示原文入日志与反馈，
        // 保存期对比缺省（内容未被保存改写）
        if (outcome === 'rejected') {
          await finishLog(afterImport, null, `⚠ 保存被微信拒绝：${toast}`)
          return
        }
        // 4. 等保存后现态稳定
        setFeedback(status, '保存完成，等待内容稳定…', '#1976D2')
        let afterSave = ''
        for (let i = 0; i < 12; i++) {
          await delay(600)
          const cur = await getEditorHtml()
          logDebug('manual', `保存后稳定轮询 #${i + 1} len=${cur.length}${cur === afterSave && cur !== '' ? '（收敛）' : ''}`)
          if (cur !== '' && cur === afterSave) break
          if (cur !== '') afterSave = cur
        }
        if (afterSave === '') {
          flowNotes.push('error=after_save_read_empty msg="保存期对比缺省"')
          await finishLog(afterImport, null, '⚠ 保存后读取失败')
          return
        }
        flowNotes.push(`after_save chars=${afterSave.length}`)
        if (outcome === 'clicked' && afterSave !== afterImport) {
          flowNotes.push('save executed=true evidence=content_changed')
        }
        logTs('manual', '4/5 保存后稳定', `${afterSave.length} 字符`)
        // 5. 报告：导入期 + 保存期 + 流程记录，落导入日志卡 + 剪贴板
        const savePart = outcome === 'saved' ? '已保存' : '保存已触发（未捕获成功提示）'
        await finishLog(afterImport, afterSave, `✓ ${savePart}${rejectNote}`)
      } catch (err) {
        console.error('[ExPubPlugin][manual]', err)
        flowNotes.push(`error=exception msg="${(err as Error).message}"`)
        // 已有导入后内容就能出部分对比；否则只有流程记录
        try {
          const cur = await getEditorHtml()
          await finishLog(cur !== '' ? cur : sourceHtml, null, `⚠ 手动导入失败：${(err as Error).message}`)
        } catch {
          setFeedback(status, `手动导入失败：${(err as Error).message}`, '#C62828')
        }
      } finally {
        releaseNativeImportHold()
        goBtn.textContent = original
        goBtn.disabled = false
      }
    }
    /** 复制文本到剪贴板：优先 navigator.clipboard（面板按钮点击自带用户激活），
     *  回退 execCommand + 离屏 textarea（旧环境/权限受限场景） */
    async function copyToClipboard(text: string): Promise<boolean> {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch { /* 权限/焦点不满足——走回退 */ }
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;'
        document.body.appendChild(ta)
        ta.focus()
        ta.select()
        const ok = document.execCommand('copy')
        ta.remove()
        return ok
      } catch {
        return false
      }
    }

    /** 获取源码（反向通道）：无视暂存与导入历史，把编辑器**此刻**的全部
     *  HTML 复制到剪贴板。定位（AGENTS.md 归档）= 验证微信保存后会不会改
     *  DOM 的检验器。首选 mp_editor_get_content（走编辑器自身管线，与保存
     *  所见一致；返回值兼容 string / {content} / {html} 三种形状），
     *  JSAPI 不可用回退正文根节点 innerHTML。 */
    async function doGetSourceHtml(status: HTMLDivElement) {
      try {
        setFeedback(status, '正在读取编辑器当前内容…', '#1976D2')
        // 初始化未稳时读取会拿到半截内容（与写入同理的坑）
        if (!(await waitForStableDoc())) {
          setFeedback(status, '编辑器仍在初始化，稍等几秒再点', '#C62828')
          return
        }
        // 读取原语与「保存并 diff」共享（JSAPI 优先 / DOM 兜底，见 editor.ts）
        const html = await getEditorHtml()
        const textLen = html.replace(/<[^>]+>/g, '').trim().length
        if (!html || (textLen === 0 && !html.includes('<img'))) {
          setFeedback(status, '编辑器当前为空，无可获取的源码', '#C62828')
          setTimeout(() => { setFeedback(status, '') }, 3000)
          return
        }
        const copied = await copyToClipboard(html)
        if (copied) {
          const sizeText = html.length >= 10000
            ? `约 ${(html.length / 10000).toFixed(1)} 万字符`
            : `${html.length} 字符`
          setFeedback(status, `✓ 源码已复制到剪贴板（${sizeText}）`, '#2E7D32')
          console.info('[ExPubPlugin][source] 已复制编辑器现态 HTML', `${html.length} 字符`)
        } else {
          setFeedback(status, '剪贴板写入失败（页面失去焦点？重试一次）', '#C62828')
        }
        setTimeout(() => { setFeedback(status, '') }, 3000)
      } catch (err) {
        console.error('[ExPubPlugin][source]', err)
        setFeedback(status, `获取源码失败：${(err as Error).message}`, '#C62828')
        setTimeout(() => { setFeedback(status, '') }, 3000)
      }
    }

    // ── 面板挂载与接线 ──

    /** 插入面板：侧栏 js_side_article_list，「新建内容」（#add_appmsg_container）
        与「历史版本」（remain_modify_count / js_editor_history_bar）之间的空隙 */
    function mountPanel() {
      const sideList = document.querySelector('#js_side_article_list')
      if (!sideList) return
      if (document.getElementById(EXPUB_PANEL_ID)) return
      const refs = createSidePanel()
      // 宽度对齐侧栏原生卡片（实测坑：all:unset 后的块级面板默认占满容器
      // 宽，比卡片宽一圈、戳出侧栏挡住相邻区域）——读「新建内容」卡片的
      // 实际宽度跟随；读不到时退回保守固定值
      const siblingCard = defaultTo(sideList.querySelector('#add_appmsg_container'), sideList.firstElementChild)
      const cardWidth = siblingCard ? Math.round(siblingCard.getBoundingClientRect().width) : 0
      refs.panel.style.width = `${cardWidth > 0 ? cardWidth : 216}px`
      refs.panel.style.maxWidth = '100%'
      // 插入锚点：remain_modify_count（历史区上方的间隔条）之前；找不到就
      // 追加到侧栏末尾。埋点（2026-10-17 删除文章排障）：重挂时刻的插入
      // 模式与落点——列表重排后面板被冲掉重插，位置漂移的第一现场
      const anchor = defaultTo(sideList.querySelector('.remain_modify_count'), sideList.querySelector('#js_editor_history_bar')?.parentElement)
      if (anchor && anchor.parentElement === sideList) {
        sideList.insertBefore(refs.panel, anchor)
      } else {
        sideList.appendChild(refs.panel)
      }
      logDebug('mount', '面板重挂: 插入=' + (anchor && anchor.parentElement === sideList ? '间隔条之前' : '列表末尾 append')
        + '（anchor=' + (anchor != null ? '.' + String(anchor.className).split(' ')[0] : '无') + '）'
        + ' 落点top=' + Math.round(refs.panel.getBoundingClientRect().top))
      refs.btn.onclick = () => void doImport(refs.btn, refs.status)
      // 清空编辑器已迁「手动导入」tab（导入并保存左边）——反馈落本 tab
      refs.btnClear.onclick = () => void doClearEditor(refs.statusManual)
      refs.btnGetSource.onclick = () => void doGetSourceHtml(refs.statusManual)
      // 草稿箱 tab 左下角暗色「扔掉草稿」（只抹 pendingInject，编辑器内容不动）
      refs.btnClearStash.onclick = () => void doCancelPending(refs.status, refs.btn)
      // 小工具 tab 手动导入单按钮全流程：导入并保存（diff 必做，报告落
      // 「导入日志」折叠区）；反馈落折叠区内自己的 statusManual
      refs.btnManualGo.onclick = () => void doManualImport(refs.btnManualGo, refs.manualInput, refs.statusManual)
      setPanelRefs(refs)
      void refreshStatus(refs.btn)
    }

    /**
     * storage 变化实时联动：expubgo 侧「发送至插件」写入 pendingInject 的那
     * 一刻，本页面（编辑器）无需刷新即可感知——面板快照自动刷新并伴随边框
     * 高亮脉冲；消费（remove）后状态回落到「无」。
     */
    browser.storage.onChanged.addListener((changes, area) => {
      const change = changes[STORAGE_KEY_PENDING]
      if (area !== 'local' || !change) return
      const refs = getPanelRefs()
      if (!refs || !document.getElementById(EXPUB_PANEL_ID)) return
      void refreshStatus(refs.btn)
      if (change.newValue) {
        // 新数据到达：边框绿色闪烁两下
        refs.panel.style.transition = 'box-shadow .4s'
        refs.panel.style.boxShadow = '0 0 0 3px rgba(7, 193, 96, .55)'
        setTimeout(() => (refs.panel.style.boxShadow = '0 0 0 3px rgba(7, 193, 96, .2)'), 400)
        setTimeout(() => (refs.panel.style.boxShadow = '0 0 0 3px rgba(7, 193, 96, .55)'), 800)
        setTimeout(() => (refs.panel.style.boxShadow = 'none'), 1200)
      }
    })

    // ── 启动：微信页面异步渲染；持续观察，容器出现即挂载面板，重渲染把它
    //    移除后再挂回去 ──

    initCoverUpdatedListener()
    const mountObserver = new MutationObserver(() => {
      mountPanel()
      watchSquarePreview()
    })
    mountObserver.observe(document.body, { childList: true, subtree: true })
    mountPanel()
    watchSquarePreview()
  },
})
