# dev/store-assets — ExPubPlugin 商店上架素材

Edge Add-ons / Chrome Web Store 的宣传图与双语截图。**不打包进扩展 zip**（WXT 只打包 `entrypoints/` + `public/`，本目录天然不在其中）。

## 目录

```
├── src/                        # 渲染模板（HTML + shared.css；改文案/布局后重渲即可）
│   ├── shared.css              #   ExPubPlugin 统一视觉 Token 与页面骨架
│   ├── tile.html               #   440×280 小宣传图（中英文商店通用）
│   ├── shot1..5.html           #   简体中文 5 张功能展示图（1280×800）
│   └── shot1-en..5-en.html     #   English 5 张功能展示图（1280×800）
├── raw/                        # 模板引用的实拍素材
│   └── wechat-cover.jpg        #   微信素材库真实封面图（shot1 封面预览 & shot4 防盗链对比）
├── output/                     # 最终上传产物（git 提交，精确 1x 像素尺寸）
│   ├── promo-tile-440x280.png  #   小宣传图（440×280）
│   ├── zh-CN/screenshot-1..5.png  # 简体中文商店截图（1280×800）
│   └── en/screenshot-1..5.png     # English 商店截图（1280×800）
└── render.mjs                  # 重渲脚本（一键重渲全部 11 张 PNG）
```

## 5 张截图内容编排

1. `screenshot-1.png` — 编辑器界面优化（54px 紧致顶栏、侧栏配置收纳 + 1:1 封面预览、300–730px 可调宽幅、隐藏浮层）
2. `screenshot-2.png` — HTML 源码手动导入 + 「导入期 / 保存期」两阶段 DOM Diff 报告与现态回读
3. `screenshot-3.png` — DevTools 网页 CSS 烘焙（微信净化纯行内 HTML、边框吸收、负边距角标、Flex 防粘连 + 1:1 规则预览）
4. `screenshot-4.png` — 微信图床防盗链自动修复（会话级 DNR Referer 规则对比）
5. `screenshot-5.png` — 100% 本地零追踪隐私架构 + 四入口快捷 Popup + 可选联动 ExPubGo

## 重渲

需要一台开着 CDP 调试端口的 Chrome（`--remote-debugging-port=61075`）：

```bash
node dev/store-assets/render.mjs          # 端口不同时：CDP_PORT=xxxx node ...
```

## 说明

- `screenshot-4`（防盗链修复对比）左侧灰底「未经许可不得使用」是微信防盗链占位图的忠实还原（真实工件即中文文案，英文版素材同样保留），右侧为真实封面图。
- 输出目录叫 `output/` 而不是 `dist/`——根 `.gitignore` 的 `dist/` 是任意层级匹配，会把这里的产物静默忽略。
