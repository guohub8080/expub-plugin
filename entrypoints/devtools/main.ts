/**
 * entrypoints/devtools.ts —— DevTools 入口（manifest 的 devtools_page）。
 *
 * 只干一件事：在 Elements 面板挂一个「CSS 烘焙」侧栏（sidebar pane），侧栏
 * 内容指向 /bake-pane.html（WXT 无列名页，构建到产物根）。用户工作流 =
 * F12 选中节点 → 侧栏点「烘焙」→ 拿到 Markdown（烘焙结果 + 丢失说明）。
 *
 * 注意：devtools 页上下文里没有 wxt/browser 的 devtools 类型，这里直接用
 * chrome.devtools（下方声明最小环境类型）。
 */

declare namespace ChromeDevtools {
  interface ExtensionSidebarPane {
    setPage(path: string): void
  }
  interface ElementsPanelNamespace {
    createSidebarPane(title: string, callback: (pane: ExtensionSidebarPane) => void): void
  }
  interface DevtoolsNamespace {
    panels: {
      elements: ElementsPanelNamespace
    }
  }
}

declare const chrome: { devtools: ChromeDevtools.DevtoolsNamespace; runtime: { getURL(path: string): string } }

chrome.devtools.panels.elements.createSidebarPane('CSS 烘焙', (pane) => {
  pane.setPage(chrome.runtime.getURL('/bake-pane.html'))
})

export {}
