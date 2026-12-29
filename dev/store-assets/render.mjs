#!/usr/bin/env node
// render.mjs — render all 11 ExPubPlugin store assets from src/ templates into output/ via CDP.
// Requires a Chrome/Chromium running with --remote-debugging-port (default 61075; override: CDP_PORT=xxxx).
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const DIR = path.dirname(new URL(import.meta.url).pathname)
const CDP = `http://127.0.0.1:${process.env.CDP_PORT || 61075}`

// [template, output, width, height]
const SPECS = [
  ['src/tile.html', 'output/promo-tile-440x280.png', 440, 280],
  ['src/shot1.html', 'output/zh-CN/screenshot-1.png', 1280, 800],
  ['src/shot2.html', 'output/zh-CN/screenshot-2.png', 1280, 800],
  ['src/shot3.html', 'output/zh-CN/screenshot-3.png', 1280, 800],
  ['src/shot4.html', 'output/zh-CN/screenshot-4.png', 1280, 800],
  ['src/shot5.html', 'output/zh-CN/screenshot-5.png', 1280, 800],
  ['src/shot1-en.html', 'output/en/screenshot-1.png', 1280, 800],
  ['src/shot2-en.html', 'output/en/screenshot-2.png', 1280, 800],
  ['src/shot3-en.html', 'output/en/screenshot-3.png', 1280, 800],
  ['src/shot4-en.html', 'output/en/screenshot-4.png', 1280, 800],
  ['src/shot5-en.html', 'output/en/screenshot-5.png', 1280, 800],
]

const t = await (await fetch(`${CDP}/json/new?about:blank`, { method: 'PUT' })).json()
const ws = new WebSocket(t.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
const send = (m, p = {}) => new Promise((res, rej) => {
  const i = ++id
  pending.set(i, { res, rej })
  ws.send(JSON.stringify({ id: i, method: m, params: p }))
})
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    const { res, rej } = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result)
  }
}
await new Promise((r, j) => {
  ws.onopen = r
  ws.onerror = () => j(new Error('CDP connect failed — is Chrome running with --remote-debugging-port?'))
})
await send('Page.enable')
for (const [src, out, w, h] of SPECS) {
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false })
  await send('Page.navigate', { url: `file://${DIR}/${src}` })
  await new Promise((r) => setTimeout(r, 800))
  const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale: 1 } })
  const outPath = path.join(DIR, out)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'))
  console.log('rendered', out, `(${w}x${h})`)
}
process.exit(0)
