// Qué guarda la app en el almacén del usuario y con qué forma.
//
//   facturero.settings            { id: 'issuer:<uuid>', … }      un emisor: RUC, serie, ambiente y
//                                                                   siguiente secuencial
//                                 { id: 'signature:<uuid>', … }   la firma electrónica DE ESE emisor,
//                                                                   SELLADA (mismo uuid)
//                                 { id: 'logo:<uuid>', logo }     el logo de ese emisor para su RIDE,
//                                                                   ya reducido (ver lib/logo.js)
//                                 { id: 'gaps:<ruc>-<ambiente>-<estab>-<punto>', … }
//                                                                   los números que faltan de esa
//                                                                   serie (ver lib/gaps.js)
//                                 { id: 'draft', draft }          la factura a medio escribir (el
//                                                                   formulario, autoguardado)
//   facturero.drafts              un borrador GUARDADO por entrada; id = uuid. El usuario lo
//                                 aparta para terminarlo luego (ver lib/drafts.js)
//   facturero.buyers              un comprador registrado por entrada; id = uuid. Son de
//                                 todos los emisores («consumidor final» no se guarda: es fijo)
//   facturero.products            un producto o servicio por entrada; id = uuid. También de
//                                 todos los emisores
//   facturero.invoices.aaaa-mm-dd una entrada por factura; id = clave de acceso
//
// Puede haber varios emisores (varios RUC, cada uno en pruebas o en producción), y cada uno
// lleva SU firma: se carga con el emisor y se va con él.
//
// Las facturas van en un hilo POR DÍA de emisión, las de todos los emisores juntas (cada
// una lleva su `issuerId` y una copia del emisor tal como estaba al emitirla). El almacén
// recorta cada hilo a un tope descartando lo más viejo sin avisar, y las facturas hay que
// conservarlas 7 años: un hilo por día deja ese tope muy lejos.
//
// Escribir con el mismo id actualiza la entrada (el almacén fusiona por id).

import { getStore } from '../services/store.js'
import { isBlankDraft, toSaved } from './drafts.js'
import { codeError } from './errors.js'

/** @typedef {import('../types').Issuer} Issuer */
/** @typedef {import('../types').IssuerData} IssuerData */
/** @typedef {import('../types').Buyer} Buyer */
/** @typedef {import('../types').Product} Product */
/** @typedef {import('../types').Draft} Draft */
/** @typedef {import('../types').SavedDraft} SavedDraft */
/** @typedef {import('../types').Invoice} Invoice */
/** @typedef {import('../types').SignatureRecord} SignatureRecord */
/** Una entrada del almacén con su id (todas lo llevan: se escriben con él). @typedef {import('@dotrino/store').ThreadEntry & { id: string }} Entry */

const SETTINGS = 'facturero.settings'
const INVOICES_PREFIX = 'facturero.invoices.'
const BUYERS = 'facturero.buyers'
const PRODUCTS = 'facturero.products'
const DRAFTS = 'facturero.drafts'
const ISSUER_PREFIX = 'issuer:'
const SIGNATURE_PREFIX = 'signature:'
const LOGO_PREFIX = 'logo:'
const GAPS_PREFIX = 'gaps:'

/** @type {Readonly<IssuerData>} */
export const EMPTY_ISSUER = Object.freeze({
  ruc: '',
  legalName: '',
  tradeName: '',
  matrixAddress: '',
  establishmentAddress: '',
  establishment: '001',
  emissionPoint: '001',
  nextSequential: 1,
  keepsAccounting: false,
  specialTaxpayer: '',
  withholdingAgent: '',
  rimpe: '',
  environment: '1',
})

/** @returns {Promise<Entry[]>} */
async function settings () {
  const store = await getStore()
  return /** @type {Entry[]} */ (await store.listThread(SETTINGS))
}

/**
 * @param {string} id
 * @param {object} value
 */
async function writeSetting (id, value) {
  const store = await getStore()
  // JSON: lo que llega de Vue puede ser un Proxy reactivo, y postMessage no lo clona.
  const plain = JSON.parse(JSON.stringify(value))
  return store.appendMessage(SETTINGS, { ...plain, id, ts: Date.now() })
}

/** @param {string} id */
async function removeSetting (id) {
  const store = await getStore()
  return store.removeMessage(SETTINGS, id)
}

// ---------- emisores ----------

/**
 * @param {Entry} entry
 * @returns {Issuer}
 */
const toIssuer = ({ id, ts, ...rest }) => /** @type {Issuer} */ ({ ...rest, id: id.slice(ISSUER_PREFIX.length) })

/** @returns {Promise<Issuer[]>} */
export async function listIssuers () {
  return (await settings()).filter((e) => e.id.startsWith(ISSUER_PREFIX)).map(toIssuer)
}

/** @param {string} issuerId */
export async function getIssuer (issuerId) {
  const e = (await settings()).find((x) => x.id === ISSUER_PREFIX + issuerId)
  if (!e) throw codeError('issuer-not-found', `there is no issuer ${issuerId}`)
  return toIssuer(e)
}

/**
 * Guarda un emisor. Sin `id` es uno nuevo. Devuelve el emisor con su id.
 * @param {IssuerData & { id?: string }} issuer
 * @returns {Promise<Issuer>}
 */
export async function saveIssuer (issuer) {
  const { id, ...data } = issuer
  const issuerId = id || crypto.randomUUID()
  await writeSetting(ISSUER_PREFIX + issuerId, data)
  return { ...data, id: issuerId }
}

/** Quita el emisor, su firma y su logo. Las facturas ya emitidas se quedan (llevan su copia). */
/** @param {string} issuerId */
export async function removeIssuer (issuerId) {
  await removeSetting(LOGO_PREFIX + issuerId)
  await removeSetting(SIGNATURE_PREFIX + issuerId)
  return removeSetting(ISSUER_PREFIX + issuerId)
}

// ---------- la firma de cada emisor ----------

/**
 * Registros de firma, cada uno con el `issuerId` al que pertenece.
 * @returns {Promise<SignatureRecord[]>}
 */
export async function listSignatureRecords () {
  return (await settings())
    .filter((e) => e.id.startsWith(SIGNATURE_PREFIX))
    .map((e) => /** @type {SignatureRecord} */ ({ ...e, issuerId: e.id.slice(SIGNATURE_PREFIX.length) }))
}

/**
 * @param {string} issuerId
 * @returns {Promise<SignatureRecord>}
 */
export async function getSignatureRecord (issuerId) {
  const e = (await settings()).find((x) => x.id === SIGNATURE_PREFIX + issuerId)
  if (!e) throw codeError('no-signature', `the issuer ${issuerId} has no signature`)
  return /** @type {SignatureRecord} */ (e)
}

/**
 * @param {string} issuerId
 * @param {Pick<SignatureRecord, 'envelope' | 'seal' | 'info' | 'fileName'>} record
 */
export function saveSignatureRecord (issuerId, { envelope, seal, info, fileName }) {
  return writeSetting(SIGNATURE_PREFIX + issuerId, { envelope, seal, info, fileName })
}

// ---------- el logo de cada emisor ----------

// Aparte del emisor y no dentro: el emisor se reescribe en cada factura (sube el secuencial),
// y el logo no tiene por qué viajar otra vez a la bóveda cada vez.
/** @returns {Promise<import('../types').IssuerLogo[]>} */
export async function listLogos () {
  return (await settings())
    .filter((e) => e.id.startsWith(LOGO_PREFIX))
    .map((e) => ({ ...e.logo, issuerId: e.id.slice(LOGO_PREFIX.length) }))
}

/**
 * @param {string} issuerId
 * @param {import('../types').Logo} logo
 */
export function saveLogo (issuerId, { dataUrl, width, height }) {
  return writeSetting(LOGO_PREFIX + issuerId, { logo: { dataUrl, width, height } })
}

/** @param {string} issuerId */
export function removeLogo (issuerId) {
  return removeSetting(LOGO_PREFIX + issuerId)
}

// ---------- los números que faltan ----------

// Por serie y no por emisor: si el emisor se quita y se vuelve a crear, la numeración es la
// misma y lo ya preguntado sigue valiendo.
/** @param {IssuerData} i */
const gapsId = (i) => `${GAPS_PREFIX}${i.ruc}-${i.environment}-${i.establishment}-${i.emissionPoint}`

/**
 * @param {IssuerData} issuer
 * @returns {Promise<import('../types').GapRecord | null>}
 */
export async function getGapRecord (issuer) {
  const e = (await settings()).find((x) => x.id === gapsId(issuer))
  return e ? { since: e.since, seen: e.seen, unknown: e.unknown, asking: e.asking, nextAt: e.nextAt } : null
}

/**
 * @param {IssuerData} issuer
 * @param {import('../types').GapRecord} record
 */
export function saveGapRecord (issuer, { since, seen, unknown, asking, nextAt }) {
  return writeSetting(gapsId(issuer), { since, seen, unknown, asking, nextAt })
}

/**
 * Al emitir: la primera factura de la serie con la clave calculada abre su registro.
 * @param {IssuerData} issuer
 * @param {number} sequential
 * @param {string} day
 */
export async function startGapRecord (issuer, sequential, day) {
  if (await getGapRecord(issuer)) return
  await saveGapRecord(issuer, { since: { sequential, day }, seen: [], unknown: [], asking: null, nextAt: 0 })
}

// ---------- compradores ----------

// El comprador va ANIDADO en la entrada: su `id` es el número de identificación, y el `id`
// de la entrada es la clave del almacén. Juntos, uno pisaba al otro.
/** @returns {Promise<import('../types').StoredBuyer[]>} */
export async function listBuyers () {
  const store = await getStore()
  return (await store.listThread(BUYERS)).map((e) => ({ ...e.buyer, key: e.id }))
}

/**
 * Guarda un comprador. Sin `key` es uno nuevo. Devuelve el comprador con su clave.
 * @param {Buyer} buyer
 * @returns {Promise<import('../types').StoredBuyer>}
 */
export async function saveBuyer (buyer) {
  const { key, ...data } = JSON.parse(JSON.stringify(buyer))
  const entryId = key || crypto.randomUUID()
  const store = await getStore()
  await store.appendMessage(BUYERS, { id: entryId, ts: Date.now(), buyer: data })
  return { ...data, key: entryId }
}

/** @param {string} key */
export async function removeBuyer (key) {
  const store = await getStore()
  return store.removeMessage(BUYERS, key)
}

// ---------- productos ----------

// Anidado por la misma razón que el comprador: el `id` de la entrada es del almacén.
/** @returns {Promise<import('../types').StoredProduct[]>} */
export async function listProducts () {
  const store = await getStore()
  return (await store.listThread(PRODUCTS)).map((e) => ({ ...e.product, key: e.id }))
}

/**
 * @param {Product} product
 * @returns {Promise<import('../types').StoredProduct>}
 */
export async function saveProduct (product) {
  const { key, ...data } = JSON.parse(JSON.stringify(product))
  const entryId = key || crypto.randomUUID()
  const store = await getStore()
  await store.appendMessage(PRODUCTS, { id: entryId, ts: Date.now(), product: data })
  return { ...data, key: entryId }
}

/**
 * Guarda muchos de una vez (una sola escritura del almacén en vez de una por fila).
 * @param {'buyers'|'products'} kind
 * @param {Array<Buyer | Product>} items
 * @returns {Promise<number>}
 */
export async function saveMany (kind, items) {
  const thread = kind === 'buyers' ? BUYERS : PRODUCTS
  const field = kind === 'buyers' ? 'buyer' : 'product'
  const now = Date.now()
  /** @type {Array<Buyer | Product>} */
  const plain = JSON.parse(JSON.stringify(items))
  const entries = plain.map(({ key, ...data }) => ({ id: key || crypto.randomUUID(), ts: now, [field]: data }))
  const store = await getStore()
  await store.importThreads({ [thread]: entries }, 'merge')
  return entries.length
}

/** @param {string} key */
export async function removeProduct (key) {
  const store = await getStore()
  return store.removeMessage(PRODUCTS, key)
}

// ---------- borrador ----------

// La última escritura del borrador. El formulario lo guarda al desmontarse sin esperar, y
// leerlo justo después (p. ej. «Continuar» un guardado) podía adelantarse a esa escritura y
// perder lo último que se escribió. Leer espera a que termine; si falló, ya lo dijo quien
// la lanzó.
/** @type {Promise<unknown>} */
let draftWrite = Promise.resolve()

/**
 * @template T
 * @param {Promise<T>} p
 * @returns {Promise<T>}
 */
function trackDraftWrite (p) {
  draftWrite = p.catch(() => {})
  return p
}

/** Borrador de la factura a medio escribir: sobrevive a una recarga de la página. */
/** @returns {Promise<Draft | null>} */
export async function loadDraft () {
  await draftWrite
  const e = (await settings()).find((x) => x.id === 'draft')
  return e ? e.draft : null
}

/** @param {Draft} draft */
export function saveDraft (draft) {
  return trackDraftWrite(writeSetting('draft', { draft }))
}

export function clearDraft () {
  return trackDraftWrite(removeSetting('draft'))
}

// ---------- borradores guardados ----------

/**
 * Los borradores guardados, el más reciente primero: `{ key, savedAt, draft }`.
 * @returns {Promise<SavedDraft[]>}
 */
export async function listSavedDrafts () {
  const store = await getStore()
  return (await store.listThread(DRAFTS))
    .map((e) => ({ key: /** @type {string} */ (e.id), savedAt: e.savedAt, draft: e.draft }))
    .sort((a, b) => b.savedAt - a.savedAt)
}

/**
 * Guarda un borrador. Con `key` actualiza ese; sin él, es uno nuevo. Devuelve la clave.
 * @param {Draft} draft
 * @param {string} [key]
 */
export async function saveSavedDraft (draft, key) {
  const entryId = key || crypto.randomUUID()
  const store = await getStore()
  const now = Date.now()
  await store.appendMessage(DRAFTS, { id: entryId, ts: now, savedAt: now, draft: toSaved(draft) })
  return entryId
}

/** @param {string} key */
export async function removeSavedDraft (key) {
  const store = await getStore()
  return store.removeMessage(DRAFTS, key)
}

/**
 * Pone un borrador en el formulario. Si en el formulario había otro con algo escrito, no se
 * pierde: se guarda antes en Borradores (en su sitio si venía de uno guardado).
 * `savedKey` dice de qué borrador guardado viene; sin él, es uno nuevo.
 * @param {Draft} draft
 * @param {string} [savedKey]
 */
export async function openInForm (draft, savedKey) {
  const current = await loadDraft()
  if (current && !isBlankDraft(current) && (!savedKey || current.savedKey !== savedKey)) await saveSavedDraft(current, current.savedKey)
  await saveDraft(savedKey ? { ...draft, savedKey } : draft)
}

/** @param {SavedDraft} saved */
export function resumeSavedDraft (saved) {
  return openInForm(saved.draft, saved.key)
}

// ---------- facturas ----------

/** @param {Invoice} invoice */
export async function saveInvoice (invoice) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(invoice.day || '')) throw codeError('bad-invoice', `invoice without a valid day: ${invoice.day}`)
  const store = await getStore()
  const plain = JSON.parse(JSON.stringify(invoice))
  return store.appendMessage(INVOICES_PREFIX + invoice.day, { ...plain, id: invoice.accessKey, ts: Date.now() })
}

/**
 * Facturas de un mes ('aaaa-mm') de todos los emisores, la más reciente primero.
 * @param {string} month
 * @returns {Promise<Invoice[]>}
 */
export async function listInvoices (month) {
  const store = await getStore()
  const keys = (await store.listThreadKeys()).filter((k) => k.startsWith(INVOICES_PREFIX + month))
  /** @type {Invoice[]} */
  const all = []
  for (const key of keys) all.push(.../** @type {Invoice[]} */ (await store.listThread(key)))
  return all.sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * Las facturas emitidas desde un día ('aaaa-mm-dd'), de todos los emisores.
 * @param {string} day
 * @returns {Promise<Invoice[]>}
 */
export async function listInvoicesSince (day) {
  const store = await getStore()
  const keys = (await store.listThreadKeys()).filter((k) => k.startsWith(INVOICES_PREFIX) && k >= INVOICES_PREFIX + day)
  /** @type {Invoice[]} */
  const all = []
  for (const key of keys) all.push(.../** @type {Invoice[]} */ (await store.listThread(key)))
  return all
}

/**
 * @param {string} day
 * @param {string} accessKey
 * @returns {Promise<Invoice | null>}
 */
export async function getInvoice (day, accessKey) {
  const store = await getStore()
  const entries = /** @type {Invoice[]} */ (await store.listThread(INVOICES_PREFIX + day))
  return entries.find((e) => e.id === accessKey) || null
}

