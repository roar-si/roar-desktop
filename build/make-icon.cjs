// Renders the app icon from the Roar symbol (the same artwork as the in-app brand mark) to
// build/icon.png, which electron-builder converts into each platform's icon format.
// Run with: npm run icon
const { app, BrowserWindow } = require('electron')
const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const SIZE = 1024
const SYMBOL = join(__dirname, '..', 'src', 'renderer', 'src', 'assets', 'brand', 'roar-symbol.svg')
const OUTPUT = join(__dirname, 'icon.png')

// A light tile keeps the black symbol legible on both light and dark taskbars and docks.
const TILE = '#ffffff'
const RADIUS = 0.225 // of the tile's side
const INSET = 0.14 // margin around the symbol, as a share of the tile's side

const symbol = readFileSync(SYMBOL)
const symbolUrl = `data:image/svg+xml;base64,${symbol.toString('base64')}`
const margin = Math.round(SIZE * INSET)
const html = `<!doctype html><html><body style="margin:0;background:transparent">
  <div style="position:relative;width:${SIZE}px;height:${SIZE}px;border-radius:${SIZE * RADIUS}px;background:${TILE}">
    <img src="${symbolUrl}" alt="" style="position:absolute;inset:${margin}px;width:${SIZE - margin * 2}px;height:${SIZE - margin * 2}px">
  </div>
</body></html>`

app.whenReady().then(async () => {
  const window = new BrowserWindow({ width: SIZE, height: SIZE, show: false, transparent: true, frame: false, useContentSize: true, webPreferences: { offscreen: true } })
  await window.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`)
  const loaded = await window.webContents.executeJavaScript(`(async () => { const img = document.querySelector('img'); await img.decode(); return img.naturalWidth > 0 })()`)
  if (!loaded) throw new Error(`Could not render ${SYMBOL}`)
  await new Promise((resolve) => setTimeout(resolve, 300))
  const image = await window.webContents.capturePage({ x: 0, y: 0, width: SIZE, height: SIZE })
  writeFileSync(OUTPUT, image.resize({ width: SIZE, height: SIZE, quality: 'best' }).toPNG())
  console.log(`wrote ${OUTPUT} (${SIZE}x${SIZE}) from ${SYMBOL}`)
  app.quit()
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
