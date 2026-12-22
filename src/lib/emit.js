// Emitir, enviar y consultar una factura.
//
// Estados de una factura guardada:
//   signed      firmada, todavía sin respuesta de recepción (p. ej. sin conexión)
//   returned    DEVUELTA en recepción: se corrige y se reenvía con la misma clave
//   received    RECIBIDA, esperando autorización (el SRI tiene hasta 24 h)
//   authorized  AUTORIZADO: es la factura válida
//   rejected    NO AUTORIZADO: se corrige y se reenvía con la misma clave
//
// El secuencial se reserva ANTES de firmar: un fallo a medio camino deja un hueco en la
// numeración, nunca dos facturas con el mismo número.

import { invoiceAccessKey } from '../sri/accessKey.js'
import { buildInvoiceXml, toBase64Utf8 } from '../sri/xml.js'
import { signDocument } from '../sri/xades.js'
import { computeInvoice, validate } from '../sri/invoice.js'
import { receptionEnvelope, authorizationEnvelope, parseReception, parseAuthorization, callSri } from '../sri/soap.js'
import { readInvoice, invoiceData } from '../sri/invoiceReader.js'
import { listIssuers, listBuyers, saveIssuer, saveInvoice, getInvoice, startGapRecord, listSignatureRecords } from './repo.js'
import { currentSigner } from './signature.js'
import { issuerProblems } from './issuers.js'
import { findBuyerKey } from './buyers.js'
import { ecuadorToday } from './dates.js'
import { gzipText, gunzipText } from './bytes.js'
import { codeError, codeOf, messageOf } from './errors.js'

/** @typedef {import('../types').Draft} Draft */
/** @typedef {import('../types').DraftWithBuyer} DraftWithBuyer */
/** @typedef {import('../types').Invoice} Invoice */
/** @typedef {import('../types').Issuer} Issuer */
/** @typedef {import('../types').Authorization} Authorization */
/** @typedef {{ onProgress?: import('../types').OnProgress }} ProgressOpts */

/** Esperas entre consultas de autorización tras una recepción, en ms. */
export const AUTHORIZATION_WAITS = [2500, 4000, 8000]

/** Mensajes de recepción que significan «ya lo tengo»: se pasa a consultar. */
const ALREADY_RECEIVED = new Set(['43', '70'])

/**
 * El emisor con el que se va a firmar, leído del almacén en este momento (no de la
 * pantalla, que puede ir por detrás), con los problemas del emisor y del borrador juntos.
 */
/**
 * @param {string} issuerId
 * @param {DraftWithBuyer} draft
 */
async function prepare (issuerId, draft) {
  if (!issuerId) throw codeError('invalid-draft', 'no issuer chosen', { problems: [{ path: 'issuerId', code: 'required' }] })
  const issuers = await listIssuers()
  const issuer = issuers.find((i) => i.id === issuerId)
  if (!issuer) throw codeError('issuer-not-found', `there is no issuer ${issuerId}`)
  const signatures = await listSignatureRecords()
  const seen = new Set()
  const problems = [...issuerProblems(issuer, { issuers, signatures }), ...validate(draft, issuer)]
    .filter((p) => { const k = p.path + ':' + p.code; if (seen.has(k)) return false; seen.add(k); return true })
  return { issuer, problems }
}

/** @param {Issuer} issuer */
function signerFor (issuer) {
  const signer = currentSigner(issuer.id)
  if (!signer) throw codeError('signature-locked', `the signature of issuer ${issuer.id} is locked`, { issuerId: issuer.id })
  return signer
}

/** Emite con el emisor elegido en el borrador (`draft.issuerId`). */
/**
 * @param {DraftWithBuyer} draft
 * @param {ProgressOpts} [opts]
 */
export async function emitInvoice (draft, { onProgress = () => {} } = {}) {
  const { issuer, problems } = await prepare(draft.issuerId, draft)
  if (problems.length) throw codeError('invalid-draft', 'the invoice has problems', { problems })
  const signer = signerFor(issuer)

  const { issueDate, day } = ecuadorToday()
  const seq = Number(issuer.nextSequential)
  const sequential = String(seq).padStart(9, '0')
  const accessKey = await invoiceAccessKey(issuer, sequential, issueDate, issuer.id)
  // Repetir el número el mismo día da la misma clave, y guardarla pisaría la que ya está.
  if (await getInvoice(day, accessKey)) throw codeError('sequential-used', `there is already an invoice ${accessKey}`)
  await startGapRecord(issuer, seq, day)
  await saveIssuer({ ...issuer, nextSequential: seq + 1 })

  /** @type {Invoice} */
  const invoice = {
    accessKey,
    day,
    issueDate,
    sequential,
    number: `${issuer.establishment}-${issuer.emissionPoint}-${sequential}`,
    environment: issuer.environment,
    createdAt: Date.now(),
    issuerId: issuer.id,
    issuer,
    draft: JSON.parse(JSON.stringify(draft)),
    totals: computeInvoice(draft),
    status: 'signed',
    messages: [],
    history: [],
  }
  onProgress('signing')
  invoice.signedXmlGz = await gzipText(await signDocument(buildInvoiceXml({ issuer, draft, accessKey, sequential, issueDate }), signer))
  await saveInvoice(invoice)
  const sent = await submitInvoice(invoice, { onProgress })
  if (await belongsToAnother(invoice, sent)) throw codeError('number-taken', `the SRI already had another invoice with ${accessKey}`, { invoice: sent })
  return sent
}

/**
 * Dos aparatos sin sincronizar pueden dar el mismo número el mismo día, y entonces la clave es
 * la misma: el SRI dice «ya la tengo» (43/70) y la autorizada es la del otro. Se distinguen por
 * la firma y no por los datos: dos ventas iguales siguen siendo dos.
 * @param {Invoice} mine
 * @param {Invoice} sent
 */
async function belongsToAnother (mine, sent) {
  if (sent.status !== 'authorized' || !mine.signedXmlGz || !sent.authorizedXmlGz) return false
  if (!sent.history.some((h) => h.step === 'reception' && h.messages.some((m) => ALREADY_RECEIVED.has(m.id)))) return false
  return signatureValue(await gunzipText(mine.signedXmlGz)) !== signatureValue(await gunzipText(sent.authorizedXmlGz))
}

/** @param {string} xml */
function signatureValue (xml) {
  return xml.match(/<(?:\w+:)?SignatureValue[^>]*>([^<]*)</)?.[1].replace(/\s+/g, '')
}

/**
 * Antes de corregir: si no se sabe en qué quedó el último envío (nunca hubo respuesta, o fue
 * un error de red), se le pregunta al SRI. Puede tenerla ya autorizada, y corregirla dejaría
 * en la app datos distintos de los que valen.
 *
 * Devuelve la factura que se puede corregir. Lanza `already-authorized` o `still-processing`
 * (con la factura ya puesta al día en `invoice`), o `correction-check-failed` si no hubo cómo
 * preguntar: sin respuesta no se corrige.
 * @param {Invoice} invoice
 * @returns {Promise<Invoice>}
 */
export async function ensureCorrectable (invoice) {
  if (!['returned', 'rejected', 'signed'].includes(invoice.status)) throw codeError('not-correctable', `an invoice in state ${invoice.status} cannot be corrected`)
  if (invoice.status !== 'signed' && !invoice.lastError) return invoice
  let next
  try {
    const auth = await queryAuthorization(invoice.environment, invoice.accessKey)
    if (!auth) return invoice
    next = await applyAuthorization(invoice, auth)
  } catch (e) {
    if (!codeOf(e)?.startsWith('sri-')) throw e
    throw codeError('correction-check-failed', `could not ask the SRI about ${invoice.accessKey} before correcting it: ${messageOf(e)}`, { cause: e })
  }
  await saveInvoice(next)
  if (next.status === 'authorized') throw codeError('already-authorized', `the SRI had already authorized ${invoice.accessKey}`, { invoice: next })
  if (next.status === 'received') throw codeError('still-processing', `the SRI is still processing ${invoice.accessKey}`, { invoice: next })
  return next
}

/**
 * Corrige una factura DEVUELTA o NO AUTORIZADA: misma clave, mismo número, misma fecha y
 * mismo emisor (ficha técnica §5.10), con los datos del comprador y las líneas nuevos.
 *
 * Si el SRI ya había autorizado lo que se envió antes, la corrección no vale: lanza
 * `already-authorized` con la factura autorizada, también si se descubre al reenviar (43/70).
 */
/**
 * @param {Invoice} original
 * @param {DraftWithBuyer} draft
 * @param {ProgressOpts} [opts]
 */
export async function correctInvoice (original, draft, { onProgress = () => {} } = {}) {
  onProgress('checking')
  const invoice = await ensureCorrectable(original)
  const { issuer, problems } = await prepare(invoice.issuerId, { ...draft, issuerId: invoice.issuerId })
  for (const k of /** @type {const} */ (['ruc', 'establishment', 'emissionPoint', 'environment'])) {
    if (issuer[k] !== invoice.issuer[k]) throw codeError('issuer-changed', `the issuer ${k} changed since this invoice was numbered`)
  }
  if (problems.length) throw codeError('invalid-draft', 'the invoice has problems', { problems })
  const signer = signerFor(issuer)

  onProgress('signing')
  /** @type {Invoice} */
  const updated = {
    ...invoice,
    issuer,
    draft: JSON.parse(JSON.stringify({ ...draft, issuerId: invoice.issuerId })),
    totals: computeInvoice(draft),
    signedXmlGz: await gzipText(await signDocument(buildInvoiceXml({
      issuer, draft, accessKey: invoice.accessKey, sequential: invoice.sequential, issueDate: invoice.issueDate,
    }), signer)),
    status: 'signed',
    messages: [],
  }
  await saveInvoice(updated)
  const sent = await submitInvoice(updated, { onProgress })
  if (authorizedAnotherVersion(updated, sent)) throw codeError('already-authorized', `the SRI had already authorized an earlier version of ${sent.accessKey}`, { invoice: sent })
  return sent
}

/**
 * ¿El SRI autorizó otra versión de la que tenía la app? Pasa al corregir una que él ya
 * tenía: `applyAuthorization` pone entonces los datos de la autorizada, y su XML.
 * @param {Invoice} before
 * @param {Invoice} after
 */
export function authorizedAnotherVersion (before, after) {
  return after.status === 'authorized' && after.signedXmlGz !== before.signedXmlGz
}

/** Envía a recepción y, si la recibe, consulta la autorización. */
/**
 * @param {Invoice} invoice
 * @param {ProgressOpts} [opts]
 * @returns {Promise<Invoice>}
 */
export async function submitInvoice (invoice, { onProgress = () => {} } = {}) {
  onProgress('sending')
  if (!invoice.signedXmlGz) throw codeError('bad-invoice', `invoice ${invoice.accessKey} has no signed XML`)
  const signedXml = await gunzipText(invoice.signedXmlGz)
  let reception
  try {
    reception = parseReception(await callSri(invoice.environment, 'RecepcionComprobantesOffline', receptionEnvelope(toBase64Utf8(signedXml))))
  } catch (e) {
    return recordError(invoice, e)
  }
  const ids = reception.messages.map((m) => m.id)
  const received = reception.state === 'RECIBIDA' || ids.some((id) => ALREADY_RECEIVED.has(id))
  /** @type {Invoice} */
  const next = {
    ...invoice,
    status: received ? 'received' : 'returned',
    messages: reception.messages,
    lastError: null,
    history: [...(invoice.history || []), { at: Date.now(), step: 'reception', state: reception.state, messages: reception.messages }],
  }
  await saveInvoice(next)
  if (!received) return next
  return checkAuthorization(next, { waits: AUTHORIZATION_WAITS, onProgress })
}

/**
 * Consulta la autorización. Con `waits`, espera y reintenta mientras el SRI no la tenga;
 * si se acaban las esperas, la factura queda «received» para consultarla más tarde.
 */
/**
 * @param {Invoice} invoice
 * @param {ProgressOpts & { waits?: number[] }} [opts]
 * @returns {Promise<Invoice>}
 */
export async function checkAuthorization (invoice, { waits = [0], onProgress = () => {} } = {}) {
  let current = invoice
  for (const wait of waits) {
    onProgress('authorizing')
    if (wait) await sleep(wait)
    let next
    try {
      const auth = await queryAuthorization(current.environment, current.accessKey)
      if (!auth || auth.state === 'EN PROCESO') continue
      next = await applyAuthorization(current, auth)
    } catch (e) {
      return recordError(current, e)
    }
    await saveInvoice(next)
    return next
  }
  current = { ...current, lastCheckAt: Date.now() }
  await saveInvoice(current)
  return current
}

/**
 * Lo que dice el SRI de una clave de acceso, o `null` si no la tiene.
 * @param {string} environment
 * @param {string} accessKey
 */
export async function queryAuthorization (environment, accessKey) {
  const answer = parseAuthorization(await callSri(environment, 'AutorizacionComprobantesOffline', authorizationEnvelope(accessKey)))
  return pickAuthorization(answer.authorizations)
}

/**
 * La factura como la deja la respuesta del SRI. No la guarda.
 * @param {Invoice} invoice
 * @param {Authorization} auth
 * @returns {Promise<Invoice>}
 */
export async function applyAuthorization (invoice, auth) {
  if (auth.state === 'EN PROCESO') return { ...invoice, status: 'received', messages: auth.messages, lastError: null }
  /** @type {Pick<Invoice, 'messages' | 'lastError' | 'history'>} */
  const answered = {
    messages: auth.messages,
    lastError: null,
    history: [...(invoice.history || []), { at: Date.now(), step: 'authorization', state: auth.state, messages: auth.messages }],
  }
  if (auth.state === 'NO AUTORIZADO') return { ...invoice, ...answered, status: 'rejected' }
  if (auth.state !== 'AUTORIZADO') throw codeError('sri-bad-response', `unexpected authorization state: ${auth.state}`)
  // Sin número o sin comprobante no hay RIDE ni XML válidos que entregar: se para.
  if (!auth.number || !auth.document) throw codeError('sri-bad-response', 'authorized without authorization number or document')
  return {
    ...invoice,
    ...await dataFromDocument(invoice, auth.document),
    ...answered,
    status: 'authorized',
    authorization: { number: auth.number, date: auth.date, environment: auth.environment },
    authorizedXmlGz: await gzipText(authorizedXml(auth)),
  }
}

/**
 * Los datos que valen son los del comprobante que el SRI autorizó. Si es el mismo que se
 * envió no cambia nada; si es otro (o no se tenía ninguno), se sacan de su XML.
 * @param {Invoice} invoice
 * @param {string} document
 * @returns {Promise<Partial<Invoice>>}
 */
async function dataFromDocument (invoice, document) {
  const sent = invoice.signedXmlGz ? (await gunzipText(invoice.signedXmlGz)).trim() : ''
  if (sent === document) return {}
  const doc = readInvoice(document)
  if (doc.accessKey !== invoice.accessKey) throw codeError('sri-bad-response', `asked for ${invoice.accessKey} and the SRI sent ${doc.accessKey}`)
  if (sent && JSON.stringify(readInvoice(sent)) === JSON.stringify(doc)) return {}
  return {
    ...invoiceData(doc, invoice.issuerId, findBuyerKey(doc.buyer, await listBuyers())),
    signedXmlGz: await gzipText(document),
  }
}

/** Si hay varias (se corrigió y reenvió), vale la autorizada; si no, la más reciente. */
/**
 * @param {Authorization[]} list
 * @returns {Authorization | null}
 */
export function pickAuthorization (list) {
  if (!list.length) return null
  return list.find((a) => a.state === 'AUTORIZADO') ||
    [...list].sort((a, b) => String(b.date).localeCompare(String(a.date)))[0]
}

/** El XML que se conserva y se entrega al comprador: la autorización con el comprobante. */
/** @param {Authorization} auth */
export function authorizedXml (auth) {
  if (auth.document.includes(']]>')) throw codeError('sri-bad-response', 'the authorized document cannot be wrapped in CDATA')
  const esc = (/** @type {unknown} */ s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<autorizacion>' +
    `<estado>${esc(auth.state)}</estado>` +
    `<numeroAutorizacion>${esc(auth.number)}</numeroAutorizacion>` +
    `<fechaAutorizacion>${esc(auth.date)}</fechaAutorizacion>` +
    `<ambiente>${esc(auth.environment)}</ambiente>` +
    `<comprobante><![CDATA[${auth.document}]]></comprobante>` +
    '<mensajes/>' +
    '</autorizacion>'
}

/**
 * @param {Invoice} invoice
 * @param {unknown} e
 * @returns {Promise<Invoice>}
 */
async function recordError (invoice, e) {
  const code = codeOf(e)
  if (!code || !/^sri-/.test(code)) throw e
  /** @type {Invoice} */
  const next = { ...invoice, lastError: { code, message: /** @type {Error} */ (e).message, at: Date.now() } }
  await saveInvoice(next)
  return next
}

/** @param {number} ms */
function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

