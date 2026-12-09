/* E2E verification: script transfer budget + gas alert per-indicator disposal flow */
const http = require('http')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const puppeteer = require('puppeteer-core')

const DIST = path.resolve(__dirname, 'dist')
const PORT = 4899

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' }

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let urlPath = decodeURIComponent(req.url.split('?')[0])
      let file = path.join(DIST, urlPath)
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        file = path.join(DIST, 'index.html') // SPA fallback
      }
      const ext = path.extname(file)
      const body = fs.readFileSync(file)
      const acceptGzip = String(req.headers['accept-encoding'] || '').includes('gzip')
      const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' }
      if (acceptGzip && ['.html', '.js', '.css'].includes(ext)) {
        headers['Content-Encoding'] = 'gzip'
        const gz = zlib.gzipSync(body, { level: 6 })
        res.writeHead(200, headers)
        res.end(gz)
      } else {
        res.writeHead(200, headers)
        res.end(body)
      }
    })
    server.listen(PORT, '127.0.0.1', () => resolve(server))
  })
}

async function main() {
  const server = await serve()
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/chromium',
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage()
  const cdp = await page.createCDPSession()
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })

  const scriptTypes = new Map()
  const scriptBytes = []
  const scriptUrls = []
  cdp.on('Network.responseReceived', (evt) => {
    scriptTypes.set(evt.requestId, evt.type)
    if (evt.type === 'Script') scriptUrls.push(evt.response.url)
  })
  cdp.on('Network.loadingFinished', (evt) => {
    if (scriptTypes.get(evt.requestId) === 'Script') scriptBytes.push(evt.encodedDataLength)
  })

  const failures = []
  const check = (name, cond, extra = '') => {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  [' + extra + ']' : ''}`)
    if (!cond) failures.push(name)
  }

  // ---------- 1. fresh tab opens /air: script transfer budget ----------
  await page.goto(`http://127.0.0.1:${PORT}/air`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('[data-module="air"]')
  const totalScript = scriptBytes.reduce((a, b) => a + b, 0)
  console.log('scripts loaded:', scriptUrls.map((u, i) => `${path.basename(u)}=${(scriptBytes[i] / 1024).toFixed(2)}KB`).join(', '))
  console.log(`total script transfer: ${totalScript} bytes = ${(totalScript / 1000).toFixed(3)} KB`)
  check('air page script transfer < 48 KB', totalScript < 48000, `${(totalScript / 1000).toFixed(3)} KB`)

  // air list loaded with seed rows
  await page.waitForSelector('[data-testid="row-1"]')
  check('air list renders seed rows', true)

  // ---------- 2. register AIR-00001 (SO2 0.6 / NOx 0.3 both exceeded) ----------
  await page.click('[data-testid="open-create"]')
  await page.waitForSelector('[data-testid="create-modal"]')
  const fill = async (testid, value) => {
    await page.click(`[data-testid="${testid}"]`, { clickCount: 3 })
    await page.type(`[data-testid="${testid}"]`, value)
  }
  await fill('create-监测点位', '北厂区排气筒')
  await fill('create-二氧化硫', '0.6')
  await fill('create-氮氧化物', '0.3')
  await fill('create-登记编号', 'AIR-00001')
  await fill('create-负责人', '分析员小王')
  await page.click('[data-testid="submit-create"]')
  await page.waitForFunction(() => !document.querySelector('[data-testid="create-modal"]'))
  check('registered AIR-00001', await page.$eval('[data-testid="row-4"] td:nth-child(4)', (el) => el.textContent.trim()) === 'AIR-00001')

  // ---------- 3. 提交确认 → gas alert generated ----------
  await page.click('[data-testid="action-4-提交确认"]')
  await page.waitForFunction(() => document.querySelector('[data-testid="row-4"]')?.getAttribute('data-status') === '待确认')
  check('air record submitted (待确认)', true)

  // ---------- 4. go to alert page, find the gas alert ----------
  await page.goto(`http://127.0.0.1:${PORT}/alert`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('[data-module="alert"]')
  const gasAlertId = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('tr[data-testid^="row-"]')]
    for (const row of rows) {
      const cells = [...row.querySelectorAll('td')].map((c) => c.textContent.trim())
      if (cells[0].startsWith('气体-') && cells[3] && cells[1].includes('SO2超标') && cells[1].includes('NOx超标')) {
        return row.getAttribute('data-testid').replace('row-', '')
      }
    }
    return null
  })
  check('gas alert with combined SO2+NOx text exists', gasAlertId !== null, `alert#${gasAlertId}`)

  // disposal buttons visible for both indicators before 发出报警
  check(
    'both disposal buttons offered',
    (await page.$(`[data-testid="dispose-${gasAlertId}-二氧化硫"]`)) !== null &&
      (await page.$(`[data-testid="dispose-${gasAlertId}-氮氧化物"]`)) !== null,
  )

  // ---------- 5. 发出报警 → handover todo ----------
  await page.click(`[data-testid="action-${gasAlertId}-发出报警"]`)
  await page.waitForFunction((id) => document.querySelector(`[data-testid="row-${id}"]`)?.getAttribute('data-status') === '已确认', {}, gasAlertId)
  check('alert issued (已确认)', true)

  // ---------- 6. register SO2 disposal (partial recovery) ----------
  await page.click(`[data-testid="dispose-${gasAlertId}-二氧化硫"]`)
  await page.waitForSelector('[data-testid="disposal-modal"]')
  await fill('disposal-处置班组', '脱硫检修班')
  await fill('disposal-处置结果', '更换脱硫剂，复测0.32')
  await page.click('[data-testid="submit-disposal"]')
  await page.waitForFunction(() => !document.querySelector('[data-testid="disposal-modal"]'))
  await page.waitForSelector(`[data-testid="disposed-${gasAlertId}-二氧化硫"]`)
  check('SO2 marked recovered on alert detail', true)
  check('NOx disposal still actionable', (await page.$(`[data-testid="dispose-${gasAlertId}-氮氧化物"]`)) !== null)
  check('SO2 disposal button withdrawn', (await page.$(`[data-testid="dispose-${gasAlertId}-二氧化硫"]`)) === null)
  const alertNote = await page.$eval(`[data-testid="row-${gasAlertId}"] td:nth-child(7)`, (el) => el.textContent)
  check('disposal result written back to alert detail', alertNote.includes('更换脱硫剂') && alertNote.includes('脱硫检修班'))
  check('original air 登记号 traceable on alert', alertNote.includes('AIR-00001'))

  // ---------- 7. handover todo updated but still pending ----------
  await page.goto(`http://127.0.0.1:${PORT}/handover`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('[data-module="handover"]')
  const todoInfo = await page.evaluate((id) => {
    const rows = [...document.querySelectorAll('tr[data-testid^="row-"]')]
    const matched = rows.filter((r) => r.textContent.includes(`报警#${id}`))
    return matched.map((r) => ({ text: r.textContent, pending: r.getAttribute('data-status') }))
  }, gasAlertId)
  check('exactly one handover todo for the alert', todoInfo.length === 1)
  check('handover todo mentions NOx remaining', todoInfo.length === 1 && todoInfo[0].text.includes('氮氧化物'))
  check('handover todo mentions SO2 recovered', todoInfo.length === 1 && todoInfo[0].text.includes('二氧化硫'))

  // ---------- 8. reopen alert: duplicate SO2 disposal must not double-register ----------
  await page.goto(`http://127.0.0.1:${PORT}/alert`, { waitUntil: 'networkidle0' })
  await page.waitForSelector(`[data-testid="disposed-${gasAlertId}-二氧化硫"]`)
  check('reopened alert still shows SO2 recovered', true)
  const alertStored = await page.evaluate((id) => {
    const raw = window.localStorage.getItem('enviro-monitor-desk:entries')
    const data = JSON.parse(raw)
    return data.alert.find((r) => Number(r.id) === Number(id))
  }, gasAlertId)
  check('SO2 disposal recorded once in storage', (String(alertStored['附注']).match(/二氧化硫处置/g) || []).length === 1)
  check('NOx not misjudged as recovered', !alertStored['氮氧化物处置'])

  // ---------- 9. register NOx disposal → fully resolved ----------
  await page.click(`[data-testid="dispose-${gasAlertId}-氮氧化物"]`)
  await page.waitForSelector('[data-testid="disposal-modal"]')
  await fill('disposal-处置班组', '脱硝检修班')
  await fill('disposal-处置结果', '检修喷氨系统，复测0.18')
  await page.click('[data-testid="submit-disposal"]')
  await page.waitForFunction(() => !document.querySelector('[data-testid="disposal-modal"]'))
  await page.waitForSelector(`[data-testid="disposed-${gasAlertId}-氮氧化物"]`)
  check('NOx marked recovered', true)
  const alertFinal = await page.evaluate((id) => {
    const data = JSON.parse(window.localStorage.getItem('enviro-monitor-desk:entries'))
    return data.alert.find((r) => Number(r.id) === Number(id))
  }, gasAlertId)
  check('gas anomaly closed (pending=false)', alertFinal.pending === false)
  check('closure note on alert', String(alertFinal['附注']).includes('气体异常办结'))

  // ---------- 10. handover todo closed ----------
  await page.goto(`http://127.0.0.1:${PORT}/handover`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('[data-module="handover"]')
  const todoFinal = await page.evaluate((id) => {
    const rows = [...document.querySelectorAll('tr[data-testid^="row-"]')]
    return rows.filter((r) => r.textContent.includes(`报警#${id}`)).map((r) => r.textContent)
  }, gasAlertId)
  check('handover todo closed (已办结)', todoFinal.length === 1 && todoFinal[0].includes('已办结'))

  // ---------- 11. SO2-only sample ----------
  await page.goto(`http://127.0.0.1:${PORT}/air`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('[data-module="air"]')
  await page.click('[data-testid="open-create"]')
  await page.waitForSelector('[data-testid="create-modal"]')
  await fill('create-监测点位', '南厂区排气筒')
  await fill('create-二氧化硫', '0.7')
  await fill('create-氮氧化物', '0.1')
  await fill('create-登记编号', 'AIR-00002')
  await fill('create-负责人', '分析员小李')
  await page.click('[data-testid="submit-create"]')
  await page.waitForFunction(() => !document.querySelector('[data-testid="create-modal"]'))
  await page.click('[data-testid="action-5-提交确认"]')
  await page.waitForFunction(() => document.querySelector('[data-testid="row-5"]')?.getAttribute('data-status') === '待确认')
  await page.goto(`http://127.0.0.1:${PORT}/alert`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('[data-module="alert"]')
  const so2AlertId = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('tr[data-testid^="row-"]')]
    for (const row of rows) {
      const cells = [...row.querySelectorAll('td')].map((c) => c.textContent.trim())
      if (cells[0].startsWith('气体-') && cells[1].includes('SO2超标') && !cells[1].includes('NOx超标')) {
        return row.getAttribute('data-testid').replace('row-', '')
      }
    }
    return null
  })
  check('SO2-only alert created', so2AlertId !== null, `alert#${so2AlertId}`)
  check('SO2-only alert offers only SO2 disposal',
    (await page.$(`[data-testid="dispose-${so2AlertId}-二氧化硫"]`)) !== null &&
    (await page.$(`[data-testid="dispose-${so2AlertId}-氮氧化物"]`)) === null)
  await page.click(`[data-testid="action-${so2AlertId}-发出报警"]`)
  await page.waitForFunction((id) => document.querySelector(`[data-testid="row-${id}"]`)?.getAttribute('data-status') === '已确认', {}, so2AlertId)
  await page.click(`[data-testid="dispose-${so2AlertId}-二氧化硫"]`)
  await page.waitForSelector('[data-testid="disposal-modal"]')
  await fill('disposal-处置结果', '复测0.4已达标')
  await page.click('[data-testid="submit-disposal"]')
  await page.waitForFunction(() => !document.querySelector('[data-testid="disposal-modal"]'))
  await page.waitForSelector(`[data-testid="disposed-${so2AlertId}-二氧化硫"]`)
  const so2Final = await page.evaluate((id) => {
    const data = JSON.parse(window.localStorage.getItem('enviro-monitor-desk:entries'))
    return { alert: data.alert.find((r) => Number(r.id) === Number(id)), handovers: data.handover.filter((r) => String(r['附注']).includes(`报警#${id}`)) }
  }, so2AlertId)
  check('SO2-only anomaly closed after single disposal', so2Final.alert.pending === false)
  check('SO2-only handover todo closed', so2Final.handovers.length === 1 && so2Final.handovers[0].pending === false)

  await browser.close()
  server.close()
  console.log(failures.length === 0 ? '\nALL E2E CHECKS PASSED' : `\n${failures.length} CHECKS FAILED`)
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
