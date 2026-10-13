/**
 * entrypoints/wechat.content.ts —— 微信编辑器侧内容脚本（瘦入口，只做编排）。
 *
 * 职责按功能拆到 lib/wechat/（2026-10-12 整理）：
 * - lib/wechat/editor.ts —— 编辑器交互（DOM 锚点 / JSAPI 客户端 / 代码锁 /
 *   正文读写），含全部「改 wechat.content.ts 前必读」的攻防背景注释
 * - lib/wechat/cover.ts —— 封面数学（裁剪几何 / 组合图智能默认）+ 方图预览卡
 * - lib/wechat/panel.ts —— 侧栏面板「ExPubGo草稿箱」UI（创建 / 反馈 / 快照刷新）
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
  triggerWechatSave,
  writeBody,
  clearBody,
} from '@lib/wechat/editor'
import { diffHtmlToReport, twoStageDiffReport } from '@lib/wechat/save-diff'
import {
  extractBgUrl,
  probeImageAspect,
  combinedCoverCrops,
  syncSquarePreview,
  watchSquarePreview,
  initCoverUpdatedListener,
} from '@lib/wechat/cover'
import {
  EXPUB_PANEL_ID,
  createSidePanel,
  setPanelRefs,
  getPanelRefs,
  setFeedback,
  refreshStatus,
} from '@lib/wechat/panel'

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
        .find(el => /删除封面|移除封面|清除封面/.test((el.textContent ?? '').replace(/\s+/g, '')))
      const del = byText
        ?? coverArea.querySelector<HTMLElement>('.js_del_cover, .js_delCover, .js_delete_cover, .js_remove_cover')
      if (!del) return 'not-found'

      const dialogsBefore = visibleDialogCount()
      del.click()
      await delay(600)
      // 仅当**我们的点击**新弹出了确认框才点其主按钮
      if (visibleDialogCount() > dialogsBefore) {
        const confirmBtn = [...document.querySelectorAll<HTMLElement>(
          '.weui-desktop-dialog__wrapper .weui-desktop-btn_primary, .weui-desktop-dialog .weui-desktop-btn_primary',
        )].filter(el => el.offsetParent !== null).pop()
        confirmBtn?.click()
        await delay(600)
      }
      const stillThere = extractBgUrl(document.querySelector('#js_cover_area .js_cover_preview_new'))
      console.info('[expubgo-clear] 封面移除探测：点击了候选控件，结果 =', stillThere ? '未生效' : '已移除')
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
        console.error('[expubgo-clear]', err)
        setFeedback(status, `清空失败：${(err as Error).message}`, '#C62828')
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
        console.error('[expubgo-cancel]', err)
        setFeedback(status, `取消失败：${(err as Error).message}`, '#C62828')
      }
    }

    /** 一键导入：正文 → 标题 → 摘要 → 封面，按序填充；封面走官方 JSAPI
        change_cover（域名护栏 + 组合图智能默认，见 lib/wechat/cover.ts） */
    async function doImport(btn: HTMLButtonElement, status: HTMLDivElement) {
      const original = btn.textContent
      try {
        btn.textContent = '导入中…'
        btn.disabled = true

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
        //   （回退：DOM 路线直写 + 代码锁）
        if (html) {
          await writeBody(html)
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
                console.info('[expubgo-import] 组合封面图智能默认补齐缺失坐标（AR=', ar, '）')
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
        setFeedback(status, `已导入${filled.join('、')}${missedTip}`, '#2E7D32', true)
        btn.textContent = '✓ 已导入'
        btn.style.background = '#2E7D32'

        setTimeout(() => {
          btn.textContent = original
          btn.disabled = false
          setFeedback(status, '')
          void refreshStatus(btn)
        }, 3000)
      } catch (err) {
        console.error('[expubgo-import]', err)
        setFeedback(status, `导入失败：${(err as Error).message}`, '#C62828')
        btn.textContent = original
        btn.disabled = false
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

    /** 手动导入（粘贴版）：粘贴框里的 HTML 直接写入正文——不经暂存，与
        一键导入共用同一写入引擎（JSAPI set_content 优先 / DOM+代码锁回
        退）。只填正文：标题/摘要/封面是微信独立字段，仍走一键导入 */
    async function doManualImport(goBtn: HTMLButtonElement, input: HTMLTextAreaElement, status: HTMLDivElement) {
      const original = goBtn.textContent
      const html = extractBodyHtml(input.value)
      if (html === '') {
        setFeedback(status, '粘贴内容为空：先在文本框贴入正文 HTML', '#C62828')
        input.focus()
        return
      }
      try {
        goBtn.textContent = '导入中…'
        goBtn.disabled = true
        // 分片初始化未稳时动手会被还在灌入的分片淹没（与一键导入同坑）
        if (!(await waitForStableDoc())) {
          setFeedback(status, '编辑器仍在初始化（内容分片加载中），稍等几秒再点', '#C62828')
          return
        }
        await writeBody(html)
        // 粘贴内容刻意保留（可反复导入，与暂存同哲学）；要清空自己删
        setFeedback(status, '✓ 已从粘贴导入正文（标题 / 摘要 / 封面不受影响）', '#2E7D32')
        console.info('[expubgo-manual] 手动导入正文完成', `${html.length} 字符`)
        setTimeout(() => { setFeedback(status, '') }, 3000)
      } catch (err) {
        console.error('[expubgo-manual]', err)
        setFeedback(status, `手动导入失败：${(err as Error).message}`, '#C62828')
      } finally {
        goBtn.textContent = original
        goBtn.disabled = false
      }
    }

    /** 导入并 diff：直接导入 + 保存 + 两阶段改写报告——基线是**粘贴的源码**，
     *  导入期（set_content 输入管线）与保存期（保存管线）的清洗一屏看清
     *  （「保存并 diff」看不见导入期清洗——它的基线是导入后现态） */
    async function doManualImportDiff(goBtn: HTMLButtonElement, input: HTMLTextAreaElement, status: HTMLDivElement) {
      const original = goBtn.textContent
      const sourceHtml = extractBodyHtml(input.value)
      if (sourceHtml === '') {
        setFeedback(status, '粘贴内容为空：先在文本框贴入正文 HTML', '#C62828')
        input.focus()
        return
      }
      try {
        goBtn.textContent = '导入中…'
        goBtn.disabled = true
        if (!(await waitForStableDoc())) {
          setFeedback(status, '编辑器仍在初始化（内容分片加载中），稍等几秒再点', '#C62828')
          return
        }
        // 1. 写入正文（与「导入」同一引擎）
        await writeBody(sourceHtml)
        // 2. 等导入后现态稳定（导入期规范化完成）
        setFeedback(status, '已导入，等待编辑器规范化稳定…', '#1976D2')
        let afterImport = ''
        for (let i = 0; i < 8; i++) {
          await delay(600)
          const cur = await getEditorHtml()
          if (cur !== '' && cur === afterImport) break
          if (cur !== '') afterImport = cur
        }
        if (afterImport === '') {
          setFeedback(status, '导入后读取正文失败——报告中止（内容已写入）', '#C62828')
          return
        }
        // 3. 调微信保存
        setFeedback(status, '规范化已稳定，正在触发「保存为草稿」…', '#1976D2')
        const outcome = await triggerWechatSave()
        if (outcome === 'no-button') {
          setFeedback(status, '没找到「保存为草稿」按钮——报告中止（内容已导入未保存）', '#C62828')
          setTimeout(() => { setFeedback(status, '') }, 4000)
          return
        }
        // 4. 等保存后现态稳定
        setFeedback(status, '保存已触发，等待保存后内容稳定…', '#1976D2')
        let afterSave = ''
        for (let i = 0; i < 8; i++) {
          await delay(600)
          const cur = await getEditorHtml()
          if (cur !== '' && cur === afterSave) break
          if (cur !== '') afterSave = cur
        }
        if (afterSave === '') {
          setFeedback(status, '保存后读取正文失败——报告中止', '#C62828')
          return
        }
        // 5. 两阶段报告：导入期（源码→现态）+ 保存期（现态→保存后）
        const report = twoStageDiffReport(sourceHtml, afterImport, afterSave)
        const importTotal = report.counts.tagAdded + report.counts.tagRemoved + report.counts.tagChanged
          + report.counts.attrAdded + report.counts.attrRemoved + report.counts.attrChanged + report.counts.textChanged
        const note = outcome === 'saved' ? '' : '；未捕获到保存成功提示，结果仅供参考'
        const copied = await copyToClipboard(report.markdown)
        if (copied) {
          setFeedback(status, `✓ 两阶段报告已复制（导入期 + 保存期共 ${importTotal} 处改写${note}）——明细见剪贴板`, '#2E7D32')
          console.info('[expubgo-manual-diff] 报告已复制', report.markdown.slice(0, 500))
        } else {
          setFeedback(status, '报告已生成但剪贴板写入失败（页面失去焦点？重试一次）', '#C62828')
          console.info('[expubgo-manual-diff] 完整报告', report.markdown)
        }
        setTimeout(() => { setFeedback(status, '') }, 6000)
      } catch (err) {
        console.error('[expubgo-manual-diff]', err)
        setFeedback(status, `导入并 diff 失败：${(err as Error).message}`, '#C62828')
      } finally {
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
          console.info('[expubgo-source] 已复制编辑器现态 HTML', `${html.length} 字符`)
        } else {
          setFeedback(status, '剪贴板写入失败（页面失去焦点？重试一次）', '#C62828')
        }
        setTimeout(() => { setFeedback(status, '') }, 3000)
      } catch (err) {
        console.error('[expubgo-source]', err)
        setFeedback(status, `获取源码失败：${(err as Error).message}`, '#C62828')
        setTimeout(() => { setFeedback(status, '') }, 3000)
      }
    }

    /** 保存并 diff（独立功能，与「获取源码」无关）：快照保存前正文 → 调
     *  微信自己的「保存为草稿」→ 保存后重读 → DOM 级对比微信的改写（剥/
     *  增/改值的属性、增删的标签、文本改动）→ Markdown 报告复制到剪贴板。
     *  diff 逻辑在 lib/wechat/save-diff.ts（纯函数），保存触发在 editor.ts */
    async function doSaveAndDiff(status: HTMLDivElement) {
      try {
        // 分片初始化未稳时动手会被还在灌入的分片淹没（与读写同理的坑）
        if (!(await waitForStableDoc())) {
          setFeedback(status, '编辑器仍在初始化（内容分片加载中），稍等几秒再点', '#C62828')
          return
        }
        const baseline = await getEditorHtml()
        const baselineTextLen = baseline.replace(/<[^>]+>/g, '').trim().length
        if (baseline === '' || (baselineTextLen === 0 && !baseline.includes('<img'))) {
          setFeedback(status, '编辑器当前为空：先导入内容再保存对比', '#C62828')
          setTimeout(() => { setFeedback(status, '') }, 3000)
          return
        }
        setFeedback(status, '已记住保存前内容，正在触发「保存为草稿」…', '#1976D2')
        const outcome = await triggerWechatSave()
        if (outcome === 'no-button') {
          setFeedback(status, '没找到「保存为草稿」按钮——页面结构可能变了，或不在编辑页', '#C62828')
          setTimeout(() => { setFeedback(status, '') }, 3000)
          return
        }
        setFeedback(status, '保存已触发，等待保存后内容稳定…', '#1976D2')
        let after = ''
        for (let i = 0; i < 8; i++) {
          await delay(600)
          const cur = await getEditorHtml()
          if (cur !== '' && cur === after) break
          if (cur !== '') after = cur
        }
        if (after === '') {
          setFeedback(status, '保存后读取正文失败（JSAPI 与 DOM 兜底都拿不到内容）', '#C62828')
          setTimeout(() => { setFeedback(status, '') }, 3000)
          return
        }
        const report = diffHtmlToReport(baseline, after)
        const c = report.counts
        const note = outcome === 'saved' ? '' : '；未捕获到保存成功提示，结果仅供参考'
        const copied = await copyToClipboard(report.markdown)
        if (copied) {
          setFeedback(status, `✓ 改写报告已复制——标签 +${c.tagAdded}/−${c.tagRemoved}，属性 +${c.attrAdded}/−${c.attrRemoved}/改 ${c.attrChanged}，文本 ${c.textChanged}${note}`, '#2E7D32')
          console.info('[expubgo-save-diff] 报告已复制', report.markdown.slice(0, 500))
        } else {
          setFeedback(status, '报告已生成但剪贴板写入失败（页面失去焦点？重试一次）', '#C62828')
          console.info('[expubgo-save-diff] 完整报告', report.markdown)
        }
        setTimeout(() => { setFeedback(status, '') }, 6000)
      } catch (err) {
        console.error('[expubgo-save-diff]', err)
        setFeedback(status, `保存对比失败：${(err as Error).message}`, '#C62828')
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
      const siblingCard = sideList.querySelector('#add_appmsg_container') ?? sideList.firstElementChild
      const cardWidth = siblingCard ? Math.round(siblingCard.getBoundingClientRect().width) : 0
      refs.panel.style.width = `${cardWidth > 0 ? cardWidth : 216}px`
      refs.panel.style.maxWidth = '100%'
      // 插入锚点：remain_modify_count（历史区上方的间隔条）之前；找不到就
      // 追加到侧栏末尾
      const anchor = sideList.querySelector('.remain_modify_count') ?? sideList.querySelector('#js_editor_history_bar')?.parentElement
      if (anchor && anchor.parentElement === sideList) {
        sideList.insertBefore(refs.panel, anchor)
      } else {
        sideList.appendChild(refs.panel)
      }
      refs.btn.onclick = () => void doImport(refs.btn, refs.status)
      refs.btnClear.onclick = () => void doClearEditor(refs.statusTools)
      refs.btnGetSource.onclick = () => void doGetSourceHtml(refs.statusTools)
      // 保存并 diff：快照 → 调微信保存 → 对比改写 → 报告（独立功能）
      refs.btnSaveDiff.onclick = () => void doSaveAndDiff(refs.statusTools)
      // 草稿箱 tab 左下角暗色「扔掉草稿」（只抹 pendingInject，编辑器内容不动）
      refs.btnClearStash.onclick = () => void doCancelPending(refs.status, refs.btn)
      // 小工具 tab 手动导入两键：直接导入 / 导入并 diff（两阶段报告）
      refs.btnManualGo.onclick = () => void doManualImport(refs.btnManualGo, refs.manualInput, refs.statusTools)
      refs.btnManualDiff.onclick = () => void doManualImportDiff(refs.btnManualDiff, refs.manualInput, refs.statusTools)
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
