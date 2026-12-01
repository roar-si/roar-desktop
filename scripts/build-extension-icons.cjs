#!/usr/bin/env node
// Renders the Roar extension's toolbar and store icons from the same artwork
// as the app icon: the Roar symbol on a light rounded tile. Run with:
//   npm run extension:icons
const { app, BrowserWindow } = require('electron')
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const HERE = join(__dirname, '..')
const SYMBOL = join(HERE, 'src', 'renderer', 'src', 'assets', 'brand', 'roar-symbol.svg')
const OUT_DIR = join(HERE, 'extension', 'icons')

// Same tile recipe as build/make-icon.cjs, so the extension mark reads as Roar's.
const TILE = '#ffffff'
const RADIUS = 0.225
const INSET = 0.14
const SIZES = [16, 32, 48, 128]

const symbol = readFileSync(SYMBOL)
const symbolUrl = `data:image/svg+xml;base64,${symbol.toString('base64')}`

app.whenReady().then(async () => {
  mkdirSync(OUT_DIR, { recursive: true })
  const window = new BrowserWindow({ width: 256, height: 256, show: false, transparent: true, frame: false, useContentSize: true, webPreferences: { offscreen: true } })
  await window.loadURL(
    `data:text/html;base64,${Buffer.from(
      `<!doctype html><html><body style="margin:0;background:transparent"></body></html>`
    ).toString('base64')}`
  )
  for (const size of SIZES) {
    const margin = Math.round(size * INSET)
    const html = `<!doctype html><html><body style="margin:0;background:transparent">
      <div style="position:relative;width:${size}px;height:${size}px;border-radius:${size * RADIUS}px;background:${TILE}">
        <img src="${symbolUrl}" alt="" style="position:absolute;inset:${margin}px;width:${size - margin * 2}px;height:${size - margin * 2}px">
      </div>
    </body></html>`
    await window.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`)
    await window.webContents.executeJavaScript(`(async () => { const img = document.querySelector('img'); await img.decode(); return img.naturalWidth > 0 })()`)
    await new Promise((resolve) => setTimeout(resolve, 200))
    const image = await window.webContents.capturePage({ x: 0, y: 0, width: size, height: size })
    writeFileSync(join(OUT_DIR, `${size}.png`), image.resize({ width: size, height: size, quality: 'best' }).toPNG())
    console.log(`wrote extension/icons/${size}.png`)
  }
  app.quit()
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
