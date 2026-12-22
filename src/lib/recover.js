// Recuperar una factura con su clave de acceso: se le pide al SRI y se guarda como cualquier
// otra, con los datos de su XML autorizado.
//
// La clave dice de qué factura se trata (RUC, serie, ambiente, número y fecha), pero lo que
// se guarda sale siempre de la respuesta del SRI. Subir el XML solo sirve para sacar de él la
// clave: un archivo se puede editar y el SRI no.

import { parseAccessKey } from '../sri/accessKey.js'
import { readInvoice, dayOfKey } from '../sri/invoiceReader.js'
import { queryAuthorization, applyAuthorization } from './emit.js'
import { listIssuers, saveIssuer, saveInvoice, getInvoice } from './repo.js'
import { codeError } from './errors.js'

/** @typedef {import('../types').Invoice} Invoice */
/** @typedef {import('../types').KeyProblem} KeyProblem */

/**
 * Las claves de un texto, una por línea, sin espacios ni guiones ni repetidas.
 * @param {string} text
 * @returns {string[]}
 */
export function splitKeys (text) {
  return [...new Set(text.split(/\r?\n/).map((l) => l.replace(/[\s\u002D\u2010-\u2015\u2212]/g, '')).filter(Boolean))]
}

/**
 * Por qué no se puede recuperar con esa clave, o `null` si está bien.
 * @param {string} key
 * @returns {KeyProblem | null}
 */
export function keyProblem (key) {
  if (!/^\d{49}$/.test(key)) return 'length'
  const parts = parseAccessKey(key)
  if (!parts.valid) return 'check-digit'
  if (parts.docType !== '01') return 'not-invoice'
  if (!['1', '2'].includes(parts.environment)) return 'environment'
  return null
}

/**
 * Pide la factura al SRI y la guarda.
 *
 * - `recovered`: no estaba. - `updated`: estaba sin autorizar y quedó como dice el SRI.
 * - `exists`: ya estaba autorizada; no se toca.
 *
 * Lanza con código si no se pudo: `issuer-missing`, `sri-not-found`, `sri-processing`,
 * `sri-rejected` (con `messages`) o los de la conexión.
 * @param {string} key
 * @returns {Promise<{ outcome: 'recovered' | 'updated' | 'exists', invoice: Invoice }>}
 */
export async function recoverInvoice (key) {
  const problem = keyProblem(key)
  if (problem) throw codeError('bad-access-key', `the access key cannot be used: ${problem}`)
  const parts = parseAccessKey(key)

  const saved = await getInvoice(dayOfKey(key), key)
  if (saved?.status === 'authorized') return { outcome: 'exists', invoice: saved }

  const issuer = (await listIssuers()).find((i) => i.ruc === parts.ruc && i.environment === parts.environment &&
    i.establishment === parts.establishment && i.emissionPoint === parts.emissionPoint)
  if (!issuer) throw codeError('issuer-missing', `no issuer for ${parts.ruc} ${parts.establishment}-${parts.emissionPoint} environment ${parts.environment}`)

  const auth = await queryAuthorization(parts.environment, key)
  if (!auth) throw codeError('sri-not-found', `the SRI has no document with key ${key}`)

  if (saved) {
    const invoice = await applyAuthorization({ ...saved, issuerId: issuer.id, issuer: { ...saved.issuer, id: issuer.id } }, auth)
    if (invoice.status === 'authorized') await raiseSequential(issuer.id, Number(parts.sequential))
    await saveInvoice(invoice)
    return { outcome: 'updated', invoice }
  }

  if (auth.state === 'EN PROCESO') throw codeError('sri-processing', `the SRI is still processing ${key}`)
  if (auth.state === 'NO AUTORIZADO') throw codeError('sri-rejected', `the SRI did not authorize ${key}`, { messages: auth.messages })
  const authorizedAt = Date.parse(auth.date)
  if (Number.isNaN(authorizedAt)) throw codeError('sri-bad-response', `not a date from the SRI: ${auth.date}`)
  if (auth.state !== 'AUTORIZADO' || !auth.document) throw codeError('sri-bad-response', `state ${auth.state} without a usable document`)

  const { issueDate, day, sequential, number, environment, totals, buyer } = readInvoice(auth.document)
  // `applyAuthorization` completa emisor, comprador y líneas desde el mismo XML.
  const invoice = await applyAuthorization({
    accessKey: key,
    day,
    issueDate,
    sequential,
    number,
    environment,
    createdAt: authorizedAt,
    issuerId: issuer.id,
    issuer,
    draft: { issuerId: issuer.id, buyerKey: '', buyer, lines: [], payments: [], tip: '0' },
    totals,
    status: 'received',
    messages: [],
    history: [],
  }, auth)
  // Primero el número: si algo falla en medio, queda un hueco y no un número repetido.
  await raiseSequential(issuer.id, Number(parts.sequential))
  await saveInvoice(invoice)
  return { outcome: 'recovered', invoice }
}

/**
 * El emisor sigue después del número recuperado. Nunca baja. Se lee otra vez del almacén:
 * mientras contestaba el SRI se pudo emitir otra factura.
 * @param {string} issuerId
 * @param {number} used
 */
async function raiseSequential (issuerId, used) {
  const issuer = (await listIssuers()).find((i) => i.id === issuerId)
  if (!issuer) throw codeError('issuer-not-found', `there is no issuer ${issuerId}`)
  if (used >= Number(issuer.nextSequential)) await saveIssuer({ ...issuer, nextSequential: used + 1 })
}
