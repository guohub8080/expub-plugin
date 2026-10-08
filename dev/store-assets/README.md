# dev/store-assets — 商店上架素材

Edge Add-ons / Chrome Web Store 的截图与宣传图。**不打包进扩展 zip**（WXT 只打包 entrypoints/ + public/，本目录天然不在其中）。

## 目录

```
├── src/                        # 渲染模板（HTML，内联样式；改文案/布局后重渲即可）
├── raw/                        # 模板引用的实拍素材
│   ├── expubgo-page.png        #   ExPubGo 文章页真实截图（shot1 嵌入）
│   ├── editor-panel.png        #   公众号编辑器 + ExPubGo 侧栏面板真实截图（shot2 嵌入，已隐藏账号信息）
│   ├── wechat-cover.jpg        #   微信素材库真实封面图（shot3 的 after 侧）
│   └── icon-128.png            #   icons/icon128.png 副本（tile 嵌入；相对路径 ../../.. 会踩坑，故本地留一份）
├── output/                     # 最终上传产物（git 提交）
│   ├── zh-CN/screenshot-1..4.png   # 简体中文 listing 截图（1280×800）
│   ├── en/screenshot-1..4.png      # English listing 截图（1280×800）
│   └── promo-tile-440x280.png      # 小宣传图（440×280，**手工维护**——render.mjs 不渲染它，重跑不会覆盖）
└── render.mjs                  # 重渲脚本
```

## 重渲

需要一台开着 CDP 调试端口的 Chrome（`--remote-debugging-port=61075`）：

```bash
node dev/store-assets/render.mjs          # 端口不同时：CDP_PORT=xxxx node ...
```

## 说明

- screenshot-3（防盗链修复对比）左侧灰底「未经许可不得使用」是微信防盗链占位图的忠实还原（真实工件即中文文案，英文版素材同样保留），右侧为真实封面图。
- 输出目录叫 `output/` 而不是 `dist/`——根 `.gitignore` 的 `dist/` 是任意层级匹配，会把这里的产物静默忽略。
