// Recuperar una factura y no corregir una ya autorizada, en un navegador de verdad. La
// identidad y el almacén son los iframes de producción (necesita red); el SRI se intercepta
// ENTERO y contesta con respuestas sintéticas: ninguna petición le llega.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { makePki } from '../helpers/certs.js'
import { issuer, draft } from '../fixtures/drafts.js'
import { authorizationAnswer } from '../helpers/sriAnswers.js'
import { buildAccessKey } from '../../src/sri/accessKey.js'
import { buildInvoiceXml, XML_DECLARATION } from '../../src/sri/xml.js'

const ORIGIN = 'https://facturero.dotrino.com'
const DIST = fileURLToPath(new URL('../../dist/', import.meta.url))
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2',
}

const pki = makePki({ leaves: [{ name: 'FIRMA DE PRUEBA', keyUsage: 'digitalSignature,nonRepudiation' }] })
const dir = await mkdtemp(join(tmpdir(), 'facturero-recover-'))
const p12Path = join(dir, 'firma.p12')
await writeFile(p12Path, pki.p12({ key: 0, certs: [0], password: 'x' }))
const browser = await chromium.launch()
after(async () => { await browser.close(); pki.cleanup(); await rm(dir, { recursive: true, force: true }) })

test('recover by key and by XML; an invoice already authorized is not corrected', { timeout: 180_000 }, async () => {
  const key = buildAccessKey({ date: '16/09/2026', docType: '01', ruc: issuer.ruc, environment: '1', establishment: '001', emissionPoint: '001', sequential: 500, numericCode: '12345678' })
  const lost = XML_DECLARATION + buildInvoiceXml({ issuer, draft, accessKey: key, sequential: '000000500', issueDate: '16/09/2026' })
  const authorized = new Map([[key, lost]])

  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 }, serviceWorkers: 'block', locale: 'es-EC' })
  // Lo que se imprimiría, sin abrir el diálogo.
  await ctx.addInitScript(() => { window.print = () => { window.printedRide = document.querySelector('.ride')?.textContent } })
  await ctx.route(`${ORIGIN}/**`, async (route) => {
    let path = new URL(route.request().url()).pathname
    if (!extname(path)) path = '/index.html'
    try {
      return route.fulfill({ status: 200, contentType: TYPES[extname(path)] || 'application/octet-stream', body: await readFile(join(DIST, path)) })
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      return route.fulfill({ status: 404, body: 'not found' })
    }
  })
  const seen = []
  let received = ''
  await ctx.route(/sri\.gob\.ec/, async (route) => {
    const body = route.request().postData()
    if (/RecepcionComprobantes/.test(route.request().url())) {
      // El SRI recibe la factura, pero la respuesta se pierde en el camino.
      received = Buffer.from(body.match(/<xml>(.*)<\/xml>/)[1], 'base64').toString('utf8')
      return route.abort('internetdisconnected')
    }
    const asked = body.match(/\d{49}/)[0]
    seen.push(asked)
    // La 502 solo la tiene el SRI, con la clave que calcule la app.
    if (asked.slice(30, 39) === '000000502') authorized.set(asked, XML_DECLARATION + buildInvoiceXml({ issuer, draft, accessKey: asked, sequential: '000000502', issueDate: `${asked.slice(0, 2)}/${asked.slice(2, 4)}/${asked.slice(4, 8)}` }))
    const document = authorized.get(asked)
    return route.fulfill({
      status: 200,
      contentType: 'text/xml;charset=UTF-8',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: document ? authorizationAnswer(asked, 'AUTORIZADO', { document }) : authorizationAnswer(asked, null),
    })
  })
  const page = await ctx.newPage()
  const problems = []
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
  await page.goto(ORIGIN + '/')
  await page.getByTestId('invoice-list').waitFor({ timeout: 30_000 })

  // --- sin emisor: dice cuál crear, y no pregunta nada
  await page.getByTestId('open-recover').click()
  await page.getByTestId('recover-keys').fill(key)
  await page.getByTestId('recover-submit').click()
  await page.getByTestId('recover-result').filter({ hasText: 'RUC 1760013210001, establecimiento 001, punto de emisión 001 y ambiente Pruebas' }).waitFor()
  assert.deepEqual(seen, [])
  await page.getByTestId('recover-settings').click()

  await page.getByTestId('add-issuer').click()
  const form = page.getByTestId('new-issuer')
  await form.getByTestId('issuer-ruc').fill(issuer.ruc)
  await form.getByTestId('issuer-legal-name').fill(issuer.legalName)
  await form.getByTestId('issuer-matrix-address').fill('Otra dirección')
  await form.getByTestId('signature-file').setInputFiles(p12Path)
  await form.getByTestId('signature-password').fill('x')
  await form.getByTestId('save-issuer').click()
  await page.getByTestId('issuer-item').waitFor({ timeout: 20_000 })

  // --- el XML pone su clave; con ella, otra mal copiada y una que el SRI no tiene
  await page.getByTestId('tab-invoices').click()
  await page.getByTestId('open-recover').click()
  await page.getByTestId('recover-file').setInputFiles({ name: 'factura.xml', mimeType: 'text/xml', buffer: Buffer.from(lost) })
  await page.waitForFunction((k) => document.querySelector('[data-testid=recover-keys]').value === k, key)
  const wrong = key.slice(0, 48) + ((Number(key[48]) + 1) % 10)
  const unknown = buildAccessKey({ date: '16/09/2026', docType: '01', ruc: issuer.ruc, environment: '1', establishment: '001', emissionPoint: '001', sequential: 501, numericCode: '12345678' })
  await page.getByTestId('recover-keys').fill([key.match(/.{1,10}/g).join(' '), wrong, unknown].join('\n'))
  await page.getByTestId('recover-submit').click()
  const results = page.getByTestId('recover-result')
  await results.filter({ hasText: 'El SRI no tiene ninguna factura' }).waitFor()
  assert.match(await results.nth(0).innerText(), /001-001-000000500[\s\S]*Recuperada/)
  assert.match(await results.nth(1).innerText(), /no cuadra/)
  assert.equal(await results.count(), 3)
  assert.equal(await page.getByTestId('recover-keys').inputValue(), [wrong, unknown].join('\n'))
  // La lista se va al mes de la recuperada.
  await page.locator(`[data-access-key="${key}"]`).waitFor()

  // --- se ve, se descarga y se imprime como cualquier otra, con los datos del XML
  await results.nth(0).getByTestId('recover-open').click()
  await page.getByTestId('detail-status').filter({ hasText: 'Autorizada' }).waitFor()
  assert.match(await page.getByTestId('invoice-detail').innerText(), /Juan Pérez Ñuño[\s\S]*\$ 30\.35/)
  const download = page.waitForEvent('download')
  await page.getByTestId('download-xml').click()
  assert.ok((await readFile(await (await download).path(), 'utf8')).includes(lost))
  await page.getByTestId('print-ride').click()
  await page.waitForFunction(() => window.printedRide)
  const ride = await page.evaluate(() => window.printedRide)
  for (const text of [key, 'Mi Tienda & Café <Centro>', 'Av. Amazonas N1-23 y Colón', 'Juan Pérez Ñuño', '30.35', 'Email: juan@example.com', 'SIN UTILIZACIÓN DEL SISTEMA FINANCIERO', 'CONTRIBUYENTE RÉGIMEN RIMPE']) {
    assert.ok(ride.includes(text), `the RIDE shows ${text}`)
  }
  assert.ok(!ride.includes('Otra dirección'), 'the RIDE comes from the XML, not from the issuer of today')

  // --- la siguiente factura sigue después de la recuperada; el SRI la recibe y la respuesta se pierde
  await page.getByTestId('tab-new').click()
  await page.getByTestId('next-number').filter({ hasText: '001-001-000000501' }).waitFor()
  await page.getByTestId('line-description').fill('Original')
  await page.getByTestId('line-unit-price').fill('10')
  await page.getByTestId('emit').click()
  await page.getByTestId('detail-status').filter({ hasText: 'Sin enviar' }).waitFor({ timeout: 30_000 })
  const mine = await page.getByTestId('access-key').innerText()

  // Sin que el SRI la tenga, se deja corregir; al enviar la corrección ya la autorizó.
  await page.getByTestId('correct').click()
  await page.getByTestId('correcting').waitFor()
  await page.getByTestId('line-description').fill('Corregido')
  authorized.set(mine, received)
  await page.getByTestId('emit').click()
  await page.getByTestId('detail-notice').filter({ hasText: 'ya había autorizado' }).waitFor({ timeout: 30_000 })
  assert.equal(await page.getByTestId('detail-status').innerText(), 'Autorizada')
  assert.match(await page.getByTestId('invoice-detail').innerText(), /Original/)
  assert.equal(await page.getByTestId('correct').isDisabled(), true)

  // --- la 502 se repartió y no está: al abrir se nota sin preguntar, y un día después vuelve sola
  await page.getByTestId('tab-settings').click()
  await page.getByTestId('edit-issuer').click()
  await page.getByTestId('issuer-next-sequential').fill('503')
  await page.getByTestId('save-issuer').click()
  await page.getByTestId('issuer-form').waitFor({ state: 'detached' })
  seen.length = 0
  await page.reload()
  await page.getByTestId('issuer-item').or(page.getByTestId('invoice-list')).first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(3000)
  assert.deepEqual(seen, [])
  await page.clock.setSystemTime(Date.now() + 25 * 3_600_000)
  await page.reload()
  await page.getByTestId('tab-invoices').click()
  await page.getByTestId('gaps-recovered').filter({ hasText: 'Faltaba la factura 001-001-000000502 y se recuperó del SRI.' }).waitFor({ timeout: 30_000 })
  assert.equal(seen.length, 1)

  assert.deepEqual(problems, [])
  await ctx.close()
})
