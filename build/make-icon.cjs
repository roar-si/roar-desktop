// Renders the app icon (the same mark as the in-app logo) to build/icon.png.
// Run with: npx electron build/make-icon.cjs
const { app, BrowserWindow } = require('electron')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')

const SIZE = 512
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${SIZE}" height="${SIZE}">
  <rect width="32" height="32" rx="9" fill="#f2a33a"/>
  <path d="M9 21.5V12.2c0-1 .8-1.7 1.7-1.7h4.6c2.6 0 4.5 1.7 4.5 4.1 0 1.8-1 3.2-2.6 3.8l3.3 4.1" fill="none" stroke="#17120a" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M22.6 9.2c1.6 1.5 2.5 3.5 2.5 5.7" fill="none" stroke="#17120a" stroke-width="2" stroke-linecap="round" opacity="0.55"/>
</svg>`

app.whenReady().then(async () => {
  const window = new BrowserWindow({ width: SIZE, height: SIZE, show: false, transparent: true, frame: false, useContentSize: true, webPreferences: { offscreen: true } })
  await window.loadURL(`data:text/html,${encodeURIComponent(`<html><body style="margin:0;background:transparent">${svg}</body></html>`)}`)
  await new Promise((resolve) => setTimeout(resolve, 300))
  const image = await window.webContents.capturePage({ x: 0, y: 0, width: SIZE, height: SIZE })
  const output = join(__dirname, 'icon.png')
  writeFileSync(output, image.resize({ width: SIZE, height: SIZE }).toPNG())
  console.log(`wrote ${output} (${image.getSize().width}x${image.getSize().height})`)
  app.quit()
})
