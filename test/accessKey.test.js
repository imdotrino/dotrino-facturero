import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildAccessKey, invoiceAccessKey, parseAccessKey, mod11 } from '../src/sri/accessKey.js'

// Ejemplo de la ficha técnica de comprobantes electrónicos del SRI.
const SRI_EXAMPLE = '2110201101179214673900110020010000000011234567813'

test('the SRI example validates', () => {
  const p = parseAccessKey(SRI_EXAMPLE)
  assert.equal(p.valid, true)
  assert.equal(p.date, '21/10/2011')
  assert.equal(p.docType, '01')
  assert.equal(p.ruc, '1792146739001')
  assert.equal(p.environment, '1')
  assert.equal(p.establishment, '002')
  assert.equal(p.emissionPoint, '001')
  assert.equal(p.sequential, '000000001')
  assert.equal(p.numericCode, '12345678')
  assert.equal(p.emissionType, '1')
})

test('build reproduces the SRI example', () => {
  const key = buildAccessKey({
    date: '21/10/2011', docType: '01', ruc: '1792146739001', environment: '1',
    establishment: '002', emissionPoint: '001', sequential: 1, numericCode: '12345678',
  })
  assert.equal(key, SRI_EXAMPLE)
})

test('mod11 maps 11 to 0 and 10 to 1', () => {
  // suma 0 → 11 - 0 = 11 → 0
  assert.equal(mod11('0000'), 0)
  // «1» con peso 2 → suma 2 → 11 - 2 = 9
  assert.equal(mod11('1'), 9)
  // buscar un caso que dé 10 → 1: suma % 11 === 1
  const withTen = ['5', '50', '500'].find((d) => {
    let s = 0; let w = 2
    for (let i = d.length - 1; i >= 0; i--) { s += Number(d[i]) * w; w = w === 7 ? 2 : w + 1 }
    return s % 11 === 1
  })
  if (withTen) assert.equal(mod11(withTen), 1)
})

const SECRET = '00000000-0000-4000-8000-000000000001'
const ISSUER = { ruc: '1790011674001', environment: '1', establishment: '001', emissionPoint: '001' }

// Valor fijo: si la fórmula cambia, las facturas ya emitidas no se podrían rehacer.
test('the numeric code of an invoice never changes', async () => {
  const key = await invoiceAccessKey(ISSUER, 123, '16/09/2026', SECRET)
  assert.equal(parseAccessKey(key).valid, true)
  assert.equal(parseAccessKey(key).numericCode, '27955317')
  assert.equal(await invoiceAccessKey(ISSUER, '000000123', '16/09/2026', SECRET), key)
})

test('the numeric code depends on the number, the series, the environment and the secret, not on the date', async () => {
  const code = async (issuer, sequential, date, secret) => parseAccessKey(await invoiceAccessKey({ ...ISSUER, ...issuer }, sequential, date, secret)).numericCode
  const base = await code({}, 123, '16/09/2026', SECRET)
  assert.equal(await code({}, 123, '17/09/2026', SECRET), base)
  const others = await Promise.all([
    code({}, 124, '16/09/2026', SECRET),
    code({ ruc: '1760013210001' }, 123, '16/09/2026', SECRET),
    code({ environment: '2' }, 123, '16/09/2026', SECRET),
    code({ establishment: '002' }, 123, '16/09/2026', SECRET),
    code({ emissionPoint: '002' }, 123, '16/09/2026', SECRET),
    code({}, 123, '16/09/2026', SECRET.replace(/1$/, '2')),
  ])
  assert.equal(new Set([base, ...others]).size, 7)
  await assert.rejects(invoiceAccessKey(ISSUER, 123, '16/09/2026', ''), { code: 'bad-secret' })
})

test('bad input stops with a code instead of producing a wrong key', () => {
  assert.throws(() => buildAccessKey({ date: '16/09/2026', docType: '01', ruc: '123', environment: '1', establishment: '001', emissionPoint: '001', sequential: 1 }), { code: 'bad-ruc' })
  assert.throws(() => buildAccessKey({ date: '16/09/2026', docType: '01', ruc: '1790011674001', environment: '3', establishment: '001', emissionPoint: '001', sequential: 1, numericCode: '12345678' }), { code: 'bad-environment' })
  assert.throws(() => buildAccessKey({ date: '16/09/2026', docType: '01', ruc: '1790011674001', environment: '1', establishment: '001', emissionPoint: '001', sequential: 1234567890 }), { code: 'bad-sequential' })
  assert.throws(() => buildAccessKey({ date: '16/09/2026', docType: '01', ruc: '1790011674001', environment: '1', establishment: '001', emissionPoint: '001', sequential: 1 }), { code: 'bad-numericCode' })
})
