// Las facturas que faltan se recuperan solas. Todo sintético: el almacén está en memoria y el
// SRI es un mapa de claves autorizadas; cualquier otra petición falla.

import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { resetStore, sri, offline } from './helpers/memory.js'
import { authorizationAnswer, receptionAnswer } from './helpers/sriAnswers.js'
import { issuer as baseIssuer, draft as baseDraft } from './fixtures/drafts.js'
import { makePki } from './helpers/certs.js'

const { invoiceAccessKey, parseAccessKey } = await import('../src/sri/accessKey.js')
const { buildInvoiceXml, XML_DECLARATION } = await import('../src/sri/xml.js')
const { computeInvoice } = await import('../src/sri/invoice.js')
const { missingRuns, joinRanges, nextInRun, noteSeen, recoverMissing, GRACE_MS, PASS_WAIT_MS, MAX_QUERIES, MAX_FAILURES } = await import('../src/lib/gaps.js')
const { saveIssuer, saveInvoice, listIssuers, listInvoicesSince, removeIssuer, getInvoice, getGapRecord, startGapRecord } = await import('../src/lib/repo.js')
const { emitInvoice, correctInvoice, submitInvoice } = await import('../src/lib/emit.js')
const { attachSignature } = await import('../src/lib/signature.js')
const { openP12 } = await import('../src/sri/p12.js')
const { gunzipText } = await import('../src/lib/bytes.js')
const { nextDay } = await import('../src/lib/dates.js')

const pki = makePki({ leaves: [{ name: 'FIRMA DE PRUEBA', keyUsage: 'digitalSignature,nonRepudiation' }] })
const p12 = pki.p12({ key: 0, certs: [0], password: 'x' })
after(() => pki.cleanup())

/** Lo que tiene el SRI: clave → comprobante. */
const authorized = new Map()
const askedKey = (body) => body.match(/\d{49}/)[0]
const answers = (body) => {
  const key = askedKey(body)
  return authorized.has(key) ? authorizationAnswer(key, 'AUTORIZADO', { document: authorized.get(key) }) : authorizationAnswer(key, null)
}
const asked = () => sri.calls.map((c) => { const p = parseAccessKey(askedKey(c.body)); return [Number(p.sequential), p.date.slice(0, 5)] })

beforeEach(() => {
  resetStore()
  authorized.clear()
  Object.assign(sri, { reception: null, authorization: answers, calls: [] })
})

const NOW = Date.parse('2026-09-30T12:00:00-05:00')
const dateOf = (day) => day.split('-').reverse().join('/')

/** Una serie con facturas guardadas ({ número: día }) y, aparte, las que solo tiene el SRI. */
async function series ({ saved = {}, lost = {}, next, since = { sequential: 100, day: '2026-09-10' } }) {
  const issuer = await saveIssuer({ ...baseIssuer, nextSequential: next })
  if (since) await startGapRecord(issuer, since.sequential, since.day)
  for (const [n, day] of Object.entries(saved)) {
    const accessKey = await invoiceAccessKey(issuer, n, dateOf(day), issuer.id)
    await saveInvoice({ accessKey, day, issueDate: dateOf(day), issuerId: issuer.id, issuer, status: 'authorized', draft: baseDraft, totals: computeInvoice(baseDraft), history: [], messages: [] })
  }
  for (const [n, day] of Object.entries(lost)) await sriHas(issuer, n, day)
  return issuer
}
async function sriHas (issuer, n, day) {
  const accessKey = await invoiceAccessKey(issuer, n, dateOf(day), issuer.id)
  authorized.set(accessKey, XML_DECLARATION + buildInvoiceXml({ issuer, draft: baseDraft, accessKey, sequential: String(n).padStart(9, '0'), issueDate: dateOf(day) }))
  return accessKey
}
const pass = (issuer, now) => recoverMissing(issuer, { now, pause: 0 })
/** Nota los huecos, y pasa la espera. */
async function notice (issuer, now = NOW) {
  assert.deepEqual(await pass(issuer, now), [])
  assert.equal(sri.calls.length, 0, 'a gap just noticed is not asked about')
  return now + GRACE_MS
}

// ---------- las cuentas ----------

test('missing runs, joined ranges and next day', () => {
  assert.deepEqual(missingRuns([5, 3, 9], 3, 11), [[4, 4], [6, 8], [10, 11]])
  assert.deepEqual(missingRuns([], 3, 2), [])
  assert.deepEqual(missingRuns([1, 2, 20], 3, 5), [[3, 5]])
  assert.deepEqual(joinRanges([[7, 8], [1, 2], [3, 3], [8, 10]]), [[1, 3], [7, 10]])
  assert.equal(nextDay('2026-12-31'), '2027-01-01')
  assert.equal(nextDay('2028-02-28'), '2028-02-29')
})

test('a long run is tried at both ends and then given up as a whole', () => {
  assert.equal(nextInRun([10, 5000], []), 10)
  assert.equal(nextInRun([10, 5000], [[10, 11]]), 12)
  assert.equal(nextInRun([10, 5000], [[10, 12]]), 5000)
  assert.equal(nextInRun([10, 5000], [[10, 12], [4999, 5000]]), 4998)
  assert.equal(nextInRun([10, 5000], [[10, 12], [4998, 5000]]), 'skip')
  assert.equal(nextInRun([10, 12], [[10, 12]]), null)
})

test('each gap keeps the moment it was first noticed', () => {
  const first = noteSeen([], [[4, 8]], 1)
  assert.deepEqual(first, [{ from: 4, to: 8, at: 1 }])
  assert.deepEqual(noteSeen(first, [[4, 5], [7, 10]], 2), [{ from: 4, to: 5, at: 1 }, { from: 7, to: 8, at: 1 }, { from: 9, to: 10, at: 2 }])
})

// ---------- recuperar ----------

test('a lost invoice comes back on its own, trying only the days between its neighbours', async () => {
  const issuer = await series({ saved: { 100: '2026-09-10', 102: '2026-09-15' }, lost: { 101: '2026-09-13' }, next: 103 })
  const later = await notice(issuer)
  const found = await pass(issuer, later)
  assert.deepEqual(found.map((i) => i.number), ['001-001-000000101'])
  assert.deepEqual(asked(), [[101, '10/09'], [101, '11/09'], [101, '12/09'], [101, '13/09']])
  const saved = await getInvoice('2026-09-13', found[0].accessKey)
  assert.equal(saved.status, 'authorized')
  assert.deepEqual(saved.totals, computeInvoice(baseDraft))
  assert.equal((await listIssuers())[0].nextSequential, 103)

  sri.calls = []
  assert.deepEqual(await pass(issuer, later + 10 * PASS_WAIT_MS), [])
  assert.equal(sri.calls.length, 0)
})

test('the last ones and even all of them come back, up to the day they were missed', async () => {
  const issuer = await series({ lost: { 100: '2026-09-28', 101: '2026-09-28', 102: '2026-09-30' }, since: { sequential: 100, day: '2026-09-28' }, next: 103 })
  const found = await pass(issuer, await notice(issuer))
  assert.deepEqual(found.map((i) => i.day), ['2026-09-28', '2026-09-28', '2026-09-30'])
  assert.deepEqual(asked(), [[100, '28/09'], [101, '28/09'], [102, '28/09'], [102, '29/09'], [102, '30/09']])
})

test('an issuer removed and created again still finds the invoices of the first one', async () => {
  const issuer = await series({ saved: { 100: '2026-09-10', 102: '2026-09-10' }, lost: { 101: '2026-09-10' }, next: 103 })
  await removeIssuer(issuer.id)
  const again = await saveIssuer({ ...baseIssuer, nextSequential: 103 })
  assert.notEqual(again.id, issuer.id)
  assert.equal((await pass(again, await notice(again))).length, 1)
})

// ---------- no molestar ----------

test('nothing is searched before the calculated code, nor in another series', async () => {
  const issuer = await series({ saved: { 90: '2026-09-01' }, next: 100, since: null })
  assert.deepEqual(await pass(issuer, NOW), [])
  await startGapRecord(issuer, 100, '2026-09-10')
  const other = await saveIssuer({ ...baseIssuer, emissionPoint: '002', nextSequential: 500 })
  for (const i of [issuer, other]) assert.deepEqual(await pass(i, NOW + 2 * GRACE_MS), [])
  assert.deepEqual((await getGapRecord(issuer)).seen, [], '91 to 99 were never emitted with this code')
  assert.equal(await getGapRecord(other), null)
  assert.equal(sri.calls.length, 0)
})

test('one the SRI does not know is marked and never asked about again', async () => {
  const issuer = await series({ saved: { 100: '2026-09-10', 102: '2026-09-12' }, next: 103 })
  const later = await notice(issuer)
  assert.deepEqual(await pass(issuer, later), [])
  assert.equal(sri.calls.length, 3)
  assert.deepEqual((await getGapRecord(issuer)).unknown, [[101, 101]])
  await pass(issuer, later + 100 * PASS_WAIT_MS)
  assert.equal(sri.calls.length, 3)
})

test('one rejected by the SRI is not recovered nor asked about again', async () => {
  const issuer = await series({ saved: { 100: '2026-09-10', 102: '2026-09-10' }, next: 103 })
  sri.authorization = (body) => authorizationAnswer(askedKey(body), 'NO AUTORIZADO', { messages: [{ id: '39', message: 'FIRMA INVALIDA' }] })
  const later = await notice(issuer)
  assert.deepEqual(await pass(issuer, later), [])
  await pass(issuer, later + PASS_WAIT_MS)
  assert.equal(sri.calls.length, 1)
  assert.equal((await listInvoicesSince('2026-09-01')).length, 2)
})

test('a counter moved on purpose costs six numbers, not thousands', async () => {
  const issuer = await series({ saved: { 100: '2026-09-10', 9000: '2026-09-10' }, next: 9001 })
  await pass(issuer, await notice(issuer))
  assert.deepEqual(asked().map(([n]) => n), [101, 102, 103, 8999, 8998, 8997])
  assert.deepEqual((await getGapRecord(issuer)).unknown, [[101, 8999]])
})

test('each pass has a limit, and the next one waits and goes on where it was', async () => {
  const issuer = await series({ saved: { 100: '2026-08-01', 102: '2026-09-10' }, lost: { 101: '2026-08-31' }, since: { sequential: 100, day: '2026-08-01' }, next: 103 })
  const later = await notice(issuer)
  assert.deepEqual(await pass(issuer, later), [])
  assert.equal(sri.calls.length, MAX_QUERIES)
  await pass(issuer, later + PASS_WAIT_MS - 1)
  assert.equal(sri.calls.length, MAX_QUERIES)
  assert.equal((await pass(issuer, later + PASS_WAIT_MS)).length, 1)
  const days = asked().map(([, d]) => d)
  assert.equal(days.length, 31)
  assert.equal(new Set(days).size, 31, 'no day is asked twice')
})

test('without connection: one question per pass, nothing is given up, and it is found later', async () => {
  const issuer = await series({ saved: { 100: '2026-09-10', 102: '2026-09-11' }, lost: { 101: '2026-09-11' }, next: 103 })
  let now = await notice(issuer)
  sri.authorization = offline
  for (let i = 1; i <= MAX_FAILURES + 3; i++, now += PASS_WAIT_MS) {
    assert.deepEqual(await pass(issuer, now), [])
    assert.equal(sri.calls.length, i)
  }
  assert.deepEqual((await getGapRecord(issuer)).unknown, [])
  sri.authorization = answers
  assert.equal((await pass(issuer, now)).length, 1)
})

test('useless answers about the same number stop after a few passes', async () => {
  const issuer = await series({ saved: { 100: '2026-09-10', 102: '2026-09-11' }, next: 103 })
  let now = await notice(issuer)
  sri.authorization = (body) => authorizationAnswer(askedKey(body), 'EN PROCESO')
  for (let i = 0; i < MAX_FAILURES + 3; i++, now += PASS_WAIT_MS) await pass(issuer, now)
  assert.equal(sri.calls.length, MAX_FAILURES)
  assert.deepEqual((await getGapRecord(issuer)).unknown, [[101, 101]])
})

// ---------- emitir ----------

async function readyIssuer () {
  const issuer = await saveIssuer({ ...baseIssuer })
  const { signer, info } = await openP12(p12, 'x')
  await attachSignature(issuer.id, { bytes: p12, signer, info, fileName: 'x.p12' })
  return issuer
}
const draftFor = (issuer) => ({ ...structuredClone(baseDraft), issuerId: issuer.id, buyerKey: 'k' })

test('emitting uses the calculated key, opens the record once, and resending or correcting keeps the key', async () => {
  const issuer = await readyIssuer()
  sri.reception = offline
  const first = await emitInvoice(draftFor(issuer))
  assert.equal(first.accessKey, await invoiceAccessKey(issuer, 123, first.issueDate, issuer.id))
  assert.deepEqual((await getGapRecord(issuer)).since, { sequential: 123, day: first.day })
  await emitInvoice(draftFor(issuer))
  assert.equal((await getGapRecord(issuer)).since.sequential, 123)

  assert.equal((await submitInvoice(first)).accessKey, first.accessKey)
  const corrected = await correctInvoice(first, { ...draftFor(issuer), lines: [{ ...baseDraft.lines[0], unitPrice: '99' }] })
  assert.equal(corrected.accessKey, first.accessKey)
  assert.equal((await listInvoicesSince(first.day)).length, 2)
})

test('repeating a number on the same day does not overwrite the saved invoice', async () => {
  const issuer = await readyIssuer()
  sri.reception = offline
  const first = await emitInvoice(draftFor(issuer))
  await saveIssuer({ ...issuer, nextSequential: 123 })
  await assert.rejects(emitInvoice({ ...draftFor(issuer), tip: '1' }), { code: 'sequential-used' })
  assert.deepEqual((await getInvoice(first.day, first.accessKey)).totals, first.totals)
  assert.equal((await listIssuers())[0].nextSequential, 123)
})

test('the same number from two devices: the second one is told, even with the same data', async () => {
  const issuer = await readyIssuer()
  /** @type {string} */
  let mine
  const takenBy = (change) => (body) => {
    mine = Buffer.from(body.match(/<xml>(.*)<\/xml>/)[1], 'base64').toString('utf8')
    const key = mine.match(/<claveAcceso>(\d{49})</)[1]
    authorized.set(key, change(mine))
    return receptionAnswer('DEVUELTA', [{ id: '43', message: 'CLAVE ACCESO REGISTRADA' }])
  }
  sri.reception = takenBy((xml) => xml.replace(/(SignatureValue[^>]*>)\s*[^<]{8}/, '$1AAAAAAAA'))
  await assert.rejects(emitInvoice(draftFor(issuer)), (e) => {
    assert.equal(e.code, 'number-taken')
    assert.equal(e.invoice.status, 'authorized')
    return true
  })
  // La misma factura, que llegó aunque su respuesta se perdiera: no es de otro.
  sri.reception = takenBy((xml) => xml)
  const done = await emitInvoice(draftFor(issuer))
  assert.equal(done.status, 'authorized')
  assert.equal(await gunzipText(done.signedXmlGz), mine)
})
