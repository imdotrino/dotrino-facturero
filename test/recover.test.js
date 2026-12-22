// Recuperar una factura por su clave, y consultar al SRI antes de corregir. Todo sintético:
// el almacén está en memoria y las respuestas del SRI se arman aquí.

import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { resetStore, sri, offline } from './helpers/memory.js'
import { receptionAnswer, authorizationAnswer } from './helpers/sriAnswers.js'
import { issuer as baseIssuer, draft as baseDraft } from './fixtures/drafts.js'
import { makePki } from './helpers/certs.js'

const { buildAccessKey } = await import('../src/sri/accessKey.js')
const { buildInvoiceXml, XML_DECLARATION } = await import('../src/sri/xml.js')
const { computeInvoice } = await import('../src/sri/invoice.js')
const { readInvoice, readAuthorizedInvoice, accessKeyFromXml } = await import('../src/sri/invoiceReader.js')
const { splitKeys, keyProblem, recoverInvoice } = await import('../src/lib/recover.js')
const { emitInvoice, correctInvoice, ensureCorrectable, checkAuthorization, authorizedXml } = await import('../src/lib/emit.js')
const { saveIssuer, saveBuyer, saveInvoice, listIssuers, getInvoice, listInvoices } = await import('../src/lib/repo.js')
const { attachSignature } = await import('../src/lib/signature.js')
const { openP12 } = await import('../src/sri/p12.js')
const { gunzipText } = await import('../src/lib/bytes.js')
const { noticeOf } = await import('../src/lib/errors.js')

const pki = makePki({ leaves: [{ name: 'FIRMA DE PRUEBA', keyUsage: 'digitalSignature,nonRepudiation' }] })
const p12 = pki.p12({ key: 0, certs: [0], password: 'x' })
after(() => pki.cleanup())

beforeEach(() => {
  resetStore()
  Object.assign(sri, { reception: null, authorization: null, calls: [] })
})

/** Una clave de la factura de ejemplo. */
const keyOf = (o = {}) => buildAccessKey({ date: '16/09/2026', docType: '01', ruc: baseIssuer.ruc, environment: '1', establishment: '001', emissionPoint: '001', sequential: 500, numericCode: '12345678', ...o })
const documentOf = (key, draft = baseDraft) => XML_DECLARATION + buildInvoiceXml({ issuer: { ...baseIssuer, environment: key[23] }, draft, accessKey: key, sequential: key.slice(30, 39), issueDate: `${key.slice(0, 2)}/${key.slice(2, 4)}/${key.slice(4, 8)}` })
const authorizes = (key, document = documentOf(key)) => () => authorizationAnswer(key, 'AUTORIZADO', { document })

// ---------- leer el XML ----------

test('reading an invoice gives back what was written, amounts included', () => {
  const key = keyOf()
  const doc = readInvoice(documentOf(key))
  assert.deepEqual(doc.totals, computeInvoice(baseDraft))
  assert.deepEqual(doc.issuer, { ...baseIssuer, nextSequential: 500 })
  assert.deepEqual(doc.buyer, baseDraft.buyer)
  assert.deepEqual(doc.payments, [{ method: '01', total: '30.35' }])
  assert.deepEqual(doc.extra, [{ name: 'Email', value: 'juan@example.com' }, { name: 'Teléfono', value: '0999999999' }])
  assert.equal(doc.number, '001-001-000000500')
  assert.equal(doc.day, '2026-09-16')
})

test('an invoice from another system: bare decimals, two payments, own fields, its own rounding', () => {
  const key = keyOf()
  const xml = documentOf(key)
    .replace('<cantidad>2.000000</cantidad>', '<cantidad>10</cantidad>')
    .replace('<precioUnitario>10.000000</precioUnitario>', '<precioUnitario>2</precioUnitario>')
    .replace('<importeTotal>30.35</importeTotal>', '<importeTotal>30.34</importeTotal>')
    .replace('<pago><formaPago>01</formaPago><total>30.35</total></pago>', '<pago><formaPago>20</formaPago><total>30</total></pago><pago><formaPago>01</formaPago><total>.34</total></pago>')
    .replace('<infoAdicional>', '<infoAdicional><campoAdicional nombre="Vendedor">Ana</campoAdicional>')
  const doc = readInvoice(xml)
  assert.equal(doc.totals.lines[0].quantity, '10.000000')
  assert.equal(doc.totals.lines[0].unitPrice, '2.000000')
  assert.equal(doc.totals.total, '30.34', 'the authorized total is copied, not computed again')
  assert.deepEqual(doc.payments, [{ method: '20', total: '30.00' }, { method: '01', total: '0.34' }])
  assert.deepEqual(doc.extra[0], { name: 'Vendedor', value: 'Ana' })
})

test('what the app cannot show stops instead of showing wrong totals', () => {
  const xml = documentOf(keyOf())
  const unsupported = { code: 'sri-unsupported-invoice' }
  assert.throws(() => readInvoice(xml.replace('<totalImpuesto><codigo>2</codigo>', '<totalImpuesto><codigo>3</codigo>')), unsupported)
  assert.throws(() => readInvoice(xml.replace('<importeTotal>30.35<', '<importeTotal>45.35<')), unsupported)
  assert.throws(() => readInvoice(xml.replace('<secuencial>000000500<', '<secuencial>000000501<')), { code: 'sri-bad-response' })
  assert.throws(() => readInvoice('<notaCredito/>'), { code: 'sri-bad-response' })
  assert.throws(() => readInvoice('nada'), { code: 'sri-bad-response' })
})

test('the access key comes out of a bare, an authorized and an escaped XML', () => {
  const key = keyOf()
  const document = documentOf(key)
  assert.equal(accessKeyFromXml('\uFEFF' + document), key)
  assert.equal(accessKeyFromXml(authorizedXml({ state: 'AUTORIZADO', number: key, date: '16/09/2026 08:10:11', environment: 'PRUEBAS', document, messages: [] })), key)
  const escaped = document.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  assert.equal(accessKeyFromXml(`<autorizacion><comprobante>${escaped}</comprobante></autorizacion>`), key)
  assert.throws(() => accessKeyFromXml('<otro/>'), { code: 'not-an-invoice-xml' })
  assert.throws(() => accessKeyFromXml('%PDF-1.7'), { code: 'not-an-invoice-xml' })
})

// ---------- las claves ----------

test('keys: one per line, spaces and dashes accepted, each problem has its reason', () => {
  const key = keyOf()
  const spaced = key.match(/.{1,7}/g).join(' ')
  assert.deepEqual(splitKeys(`  ${spaced}\r\n\n${key.slice(0, 20)}-${key.slice(20, 30)}–${key.slice(30)}\n123 `), [key, '123'])
  assert.equal(keyProblem(key), null)
  assert.equal(keyProblem('123'), 'length')
  assert.equal(keyProblem(key.slice(0, 48) + ((Number(key[48]) + 1) % 10)), 'check-digit')
  assert.equal(keyProblem(keyOf({ docType: '04' })), 'not-invoice')
})

// ---------- recuperar ----------

test('recovers an invoice: authorized, with the data and XML from the SRI, and moves the sequence', async () => {
  const other = await saveIssuer({ ...baseIssuer, emissionPoint: '002' })
  const issuer = await saveIssuer({ ...baseIssuer, legalName: 'NOMBRE NUEVO', nextSequential: 123 })
  const buyer = await saveBuyer({ ...baseDraft.buyer })
  const key = keyOf()
  sri.authorization = authorizes(key)

  const { outcome, invoice } = await recoverInvoice(key)
  assert.equal(outcome, 'recovered')
  assert.match(sri.calls[0].url, /celcer/, 'the environment is the one in the key')
  const saved = await getInvoice('2026-09-16', key)
  assert.equal(saved.status, 'authorized')
  assert.equal(saved.number, '001-001-000000500')
  assert.equal(saved.issueDate, '16/09/2026')
  assert.equal(saved.issuerId, issuer.id)
  assert.equal(saved.issuer.legalName, baseIssuer.legalName, 'the issuer as it was on the invoice')
  assert.equal(saved.draft.buyerKey, buyer.key)
  assert.deepEqual(saved.draft.buyer, baseDraft.buyer)
  assert.equal(saved.draft.lines[1].unitPrice, '7.333333')
  assert.deepEqual(saved.totals, computeInvoice(baseDraft))
  assert.deepEqual(computeInvoice(saved.draft), saved.totals, 'copying it as new gives the same totals')
  assert.deepEqual(saved.authorization, { number: key, date: '2026-09-16T08:10:11-05:00', environment: 'PRUEBAS' })
  assert.equal(readAuthorizedInvoice(await gunzipText(saved.authorizedXmlGz)).totals.total, '30.35')
  assert.deepEqual((await listInvoices('2026-09')).map((i) => i.accessKey), [key])

  const next = Object.fromEntries((await listIssuers()).map((i) => [i.id, i.nextSequential]))
  assert.equal(next[issuer.id], 501)
  assert.equal(next[other.id], 123)

  // Otra vez: ni se duplica, ni se pisa, ni se consulta.
  sri.authorization = null
  assert.equal((await recoverInvoice(key)).outcome, 'exists')
  assert.deepEqual(await getInvoice('2026-09-16', key), saved)
  assert.equal(invoice.accessKey, key)
})

test('the sequence never goes down, and moves when it is exactly the next one', async () => {
  const issuer = await saveIssuer({ ...baseIssuer, nextSequential: 900 })
  const next = async () => (await listIssuers()).find((i) => i.id === issuer.id).nextSequential
  for (const [sequential, expected] of [[500, 900], [900, 901]]) {
    const key = keyOf({ sequential })
    sri.authorization = authorizes(key)
    await recoverInvoice(key)
    assert.equal(await next(), expected)
  }
})

test('a production key asks production and needs the production issuer', async () => {
  await saveIssuer({ ...baseIssuer })
  const key = keyOf({ environment: '2' })
  await assert.rejects(recoverInvoice(key), { code: 'issuer-missing' })
  assert.equal(sri.calls.length, 0)
  await saveIssuer({ ...baseIssuer, environment: '2' })
  sri.authorization = authorizes(key)
  await recoverInvoice(key)
  assert.match(sri.calls[0].url, /\/\/cel\.sri/)
})

test('when the SRI does not have it, rejects it, is processing it or does not answer, nothing is saved', async () => {
  const issuer = await saveIssuer({ ...baseIssuer })
  const key = keyOf()
  const cases = [
    [() => authorizationAnswer(key, null), 'sri-not-found'],
    [() => authorizationAnswer(key, 'EN PROCESO'), 'sri-processing'],
    [() => authorizationAnswer(key, 'NO AUTORIZADO', { messages: [{ id: '39', message: 'FIRMA INVALIDA' }] }), 'sri-rejected'],
    [offline, 'sri-unreachable'],
    [authorizes(key, documentOf(keyOf({ sequential: 501 }))), 'sri-bad-response'],
  ]
  for (const [answer, code] of cases) {
    sri.authorization = answer
    await assert.rejects(recoverInvoice(key), (e) => {
      assert.equal(e.code, code)
      if (code === 'sri-rejected') assert.equal(e.messages[0].id, '39')
      return true
    })
  }
  assert.deepEqual(await listInvoices('2026-09'), [])
  assert.equal((await listIssuers()).find((i) => i.id === issuer.id).nextSequential, 123)
  await assert.rejects(recoverInvoice(keyOf({ docType: '04' })), { code: 'bad-access-key' })
})

// ---------- consultar antes de corregir ----------

/** Una factura emitida sin que llegara la respuesta del SRI, con su emisor desbloqueado. */
async function emitOffline () {
  const issuer = await saveIssuer({ ...baseIssuer })
  const { signer, info } = await openP12(p12, 'x')
  await attachSignature(issuer.id, { bytes: p12, signer, info, fileName: 'x.p12' })
  sri.reception = offline
  const invoice = await emitInvoice({ ...structuredClone(baseDraft), issuerId: issuer.id, buyerKey: 'k' })
  assert.equal(invoice.status, 'signed')
  assert.equal(invoice.lastError.code, 'sri-unreachable')
  sri.calls = []
  return { invoice, document: await gunzipText(invoice.signedXmlGz) }
}
const corrected = { ...structuredClone(baseDraft), buyerKey: 'k', lines: [{ ...baseDraft.lines[0], description: 'Corregido', unitPrice: '99' }] }

test('an unanswered invoice the SRI had authorized is saved as authorized and not corrected', async () => {
  const { invoice, document } = await emitOffline()
  sri.authorization = authorizes(invoice.accessKey, document)
  const e = await correctInvoice(invoice, corrected).catch((x) => x)
  assert.equal(e.code, 'already-authorized')
  assert.equal(noticeOf(e).notice, 'already-authorized')
  const saved = await getInvoice(invoice.day, invoice.accessKey)
  assert.equal(saved.status, 'authorized')
  assert.deepEqual(saved.totals, invoice.totals)
  assert.deepEqual(saved.draft, invoice.draft, 'same document as sent: its data stay as they were')
  assert.equal(sri.calls.filter((c) => c.service === 'RecepcionComprobantesOffline').length, 0, 'nothing was sent')
})

test('still processing or no connection: not corrected, and the invoice keeps its data', async () => {
  const { invoice } = await emitOffline()
  sri.authorization = offline
  await assert.rejects(correctInvoice(invoice, corrected), { code: 'correction-check-failed' })
  assert.deepEqual((await getInvoice(invoice.day, invoice.accessKey)).totals, invoice.totals)
  assert.equal((await getInvoice(invoice.day, invoice.accessKey)).status, 'signed')

  sri.authorization = () => authorizationAnswer(invoice.accessKey, 'EN PROCESO')
  await assert.rejects(correctInvoice(invoice, corrected), { code: 'still-processing' })
  const saved = await getInvoice(invoice.day, invoice.accessKey)
  assert.equal(saved.status, 'received')
  assert.deepEqual(saved.totals, invoice.totals)
})

test('a returned or rejected invoice with a clear answer is corrected without asking; with a network error it asks', async () => {
  const { invoice } = await emitOffline()
  for (const status of ['returned', 'rejected']) {
    const clear = { ...invoice, status, lastError: null }
    assert.equal(await ensureCorrectable(clear), clear)
  }
  assert.equal(sri.calls.length, 0)
  sri.authorization = () => authorizationAnswer(invoice.accessKey, 'NO AUTORIZADO', { messages: [{ id: '39', message: 'FIRMA INVALIDA' }] })
  const next = await ensureCorrectable({ ...invoice, status: 'returned' })
  assert.equal(sri.calls.length, 1)
  assert.equal(next.status, 'rejected')
  await assert.rejects(ensureCorrectable({ ...invoice, status: 'received' }), { code: 'not-correctable' })
})

test('if the SRI does not have it, the correction is sent and authorized with the new data', async () => {
  const { invoice } = await emitOffline()
  sri.authorization = () => authorizationAnswer(invoice.accessKey, null)
  sri.reception = (body) => {
    const document = Buffer.from(body.match(/<xml>(.*)<\/xml>/)[1], 'base64').toString('utf8')
    sri.authorization = authorizes(invoice.accessKey, document)
    return receptionAnswer('RECIBIDA')
  }
  const done = await correctInvoice(invoice, corrected)
  assert.equal(done.status, 'authorized')
  assert.equal(done.draft.lines[0].description, 'Corregido')
  assert.equal(done.totals.total, '227.70')
})

test('43/70 on resending a correction: the data left are those of the authorized invoice', async () => {
  for (const id of ['43', '70']) {
    resetStore()
    const { invoice, document } = await emitOffline()
    // La primera consulta no la encuentra todavía; al reenviar, el SRI dice que ya la tiene.
    sri.authorization = () => authorizationAnswer(invoice.accessKey, null)
    sri.reception = () => {
      sri.authorization = authorizes(invoice.accessKey, document)
      return receptionAnswer('DEVUELTA', [{ id, message: 'CLAVE ACCESO REGISTRADA' }])
    }
    const e = await correctInvoice(invoice, corrected).catch((x) => x)
    assert.equal(e.code, 'already-authorized')
    const saved = await getInvoice(invoice.day, invoice.accessKey)
    assert.equal(saved.status, 'authorized')
    assert.deepEqual(saved.totals, invoice.totals)
    assert.equal(saved.draft.lines[0].description, 'Servicio de ejemplo')
    assert.equal(await gunzipText(saved.signedXmlGz), document)
    assert.deepEqual(readAuthorizedInvoice(await gunzipText(saved.authorizedXmlGz)).totals, invoice.totals)
  }
})

test('the normal check leaves the invoice as it was, even if the SRI writes the XML differently', async () => {
  const { invoice, document } = await emitOffline()
  sri.authorization = authorizes(invoice.accessKey, document.replace('</infoTributaria>', '</infoTributaria>\n  '))
  const done = await checkAuthorization(invoice)
  assert.equal(done.status, 'authorized')
  assert.deepEqual(done.draft, invoice.draft)
  assert.equal(done.signedXmlGz, invoice.signedXmlGz)
})

test('recovering one saved in another state updates it to what the SRI says', async () => {
  const { invoice, document } = await emitOffline()
  sri.authorization = () => authorizationAnswer(invoice.accessKey, 'NO AUTORIZADO', { messages: [{ id: '39', message: 'FIRMA INVALIDA' }] })
  assert.equal((await recoverInvoice(invoice.accessKey)).invoice.status, 'rejected')
  await saveInvoice(invoice)
  sri.authorization = authorizes(invoice.accessKey, document)
  const { outcome } = await recoverInvoice(invoice.accessKey)
  assert.equal(outcome, 'updated')
  assert.equal((await getInvoice(invoice.day, invoice.accessKey)).status, 'authorized')
  assert.equal((await listInvoices(invoice.day.slice(0, 7))).length, 1)
})
