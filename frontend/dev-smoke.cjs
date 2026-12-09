/* Smoke test: dev server boots, navigation works, cross panel loads lazily */
const puppeteer = require('puppeteer-core')

async function main() {
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/chromium',
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const page = await browser.newPage()
  const failures = []
  const check = (name, cond) => {
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`)
    if (!cond) failures.push(name)
  }
  const errors = []
  page.on('pageerror', (err) => errors.push(String(err)))

  // dev server: app boots on /air directly
  await page.goto('http://127.0.0.1:5173/air', { waitUntil: 'networkidle0' })
  await page.waitForSelector('[data-module="air"]', { timeout: 15000 })
  check('dev: /air renders workbench', true)

  // nav to overview via nav link (client-side navigation)
  await page.click('a[href="/"]')
  await page.waitForSelector('table.data-table', { timeout: 15000 })
  check('dev: nav to overview works', await page.$eval('h2', (el) => el.textContent.includes('运营概览')))

  // nav to station and open cross panel (lazy domain import)
  await page.click('a[href="/station"]')
  await page.waitForSelector('[data-module="station"]', { timeout: 15000 })
  await page.click('[data-testid="toggle-cross"]')
  await page.waitForSelector('[data-testid="cross-panel"]', { timeout: 15000 })
  check('dev: station cross panel renders', (await page.$$('.cross-section')).length > 0)

  // nav to handover (lazy handover domain via cross panel)
  await page.click('a[href="/handover"]')
  await page.waitForSelector('[data-module="handover"]', { timeout: 15000 })
  await page.click('[data-testid="toggle-cross"]')
  await page.waitForSelector('[data-testid="cross-panel"]', { timeout: 15000 })
  check('dev: handover cross panel renders', true)

  // browser back button
  await page.goBack()
  await page.waitForSelector('[data-module="station"]', { timeout: 15000 })
  check('dev: back button returns to station', true)

  check('dev: no page errors', errors.length === 0)
  if (errors.length) console.log(errors.join('\n'))

  await browser.close()
  console.log(failures.length === 0 ? '\nDEV SMOKE PASSED' : `\n${failures.length} SMOKE FAILURES`)
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
