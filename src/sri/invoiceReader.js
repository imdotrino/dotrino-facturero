// Del XML de una factura a los datos de la app: lo contrario de xml.js.
//
// Sirve para recuperar una factura del SRI, para que el RIDE salga del comprobante
// AUTORIZADO, y para darse cuenta de que el SRI autorizó otra versión de la que se corrigió.
//
// Los importes se copian del XML, no se vuelven a calcular: el comprobante pudo hacerlo otro
// sistema que redondea distinto. Lo que la app no sabe enseñar (ICE, fletes…) se rechaza
// diciéndolo: una factura con filas que faltan no cuadraría con su total.

import { parseDecimal, format, sum } from './decimal.js'
import { vatRate, RIMPE_LEGENDS, PAYMENT_METHODS, TAX_VAT } from './catalog.js'
import { parseAccessKey } from './accessKey.js'
import { cleanText } from './invoice.js'
import { parseXml, first, child, children, childText } from './dom.js'
import { codeError, codeOf, messageOf } from '../lib/errors.js'

/** @typedef {import('../types').InvoiceDocument} InvoiceDocument */

/** Diferencia de redondeo que se tolera entre el total y la suma de sus partes. */
const ROUNDING = parseDecimal('0.05')

const bad = (/** @type {string} */ why) => codeError('sri-bad-response', `cannot read the invoice document: ${why}`)
const unsupported = (/** @type {string} */ why) => codeError('sri-unsupported-invoice', `the invoice carries something the app does not handle: ${why}`)

/**
 * La clave de acceso de un XML: el comprobante suelto, el autorizado (con el comprobante
 * dentro como texto) o la respuesta del SRI.
 * @param {string} text
 * @param {typeof DOMParser} [Parser]
 */
export function accessKeyFromXml (text, Parser = globalThis.DOMParser) {
  const doc = parseXml(text.trim(), Parser)
  const key = doc && first(doc, 'claveAcceso')
  if (key) return key.textContent.trim()
  const inner = doc && first(doc, 'comprobante')?.textContent.trim()
  const innerDoc = inner ? parseXml(inner, Parser) : null
  const innerKey = innerDoc && first(innerDoc, 'claveAcceso')
  if (!innerKey) throw codeError('not-an-invoice-xml', 'the file has no claveAcceso')
  return innerKey.textContent.trim()
}

/**
 * El comprobante que va dentro del XML autorizado que guarda la app (ver authorizedXml).
 * @param {string} authorizedXml
 * @param {typeof DOMParser} [Parser]
 */
export function readAuthorizedInvoice (authorizedXml, Parser = globalThis.DOMParser) {
  const doc = parseXml(authorizedXml, Parser)
  if (!doc) throw bad('the authorized XML is not XML')
  return readInvoice(childText(doc.documentElement, 'comprobante'), Parser)
}

/**
 * @param {string} text  el comprobante: `<factura>…</factura>`
 * @param {typeof DOMParser} [Parser]
 * @returns {InvoiceDocument}
 */
export function readInvoice (text, Parser = globalThis.DOMParser) {
  const root = parseXml(text.trim(), Parser)?.documentElement
  if (!root) throw bad('not XML')
  const tax = child(root, 'infoTributaria')
  const info = child(root, 'infoFactura')
  if (!tax || !info) throw bad(`<${root.nodeName}> is not an invoice`)

  const accessKey = childText(tax, 'claveAcceso')
  const issueDate = childText(info, 'fechaEmision')
  const sequential = childText(tax, 'secuencial')
  const environment = childText(tax, 'ambiente')
  const ruc = childText(tax, 'ruc')
  const establishment = childText(tax, 'estab')
  const emissionPoint = childText(tax, 'ptoEmi')
  // La clave y los datos tienen que hablar de la misma factura.
  const said = issueDate.replaceAll('/', '') + childText(tax, 'codDoc') + ruc + environment + establishment + emissionPoint + sequential
  if (!/^\d{49}$/.test(accessKey) || !accessKey.startsWith(said) || said.length !== 39) throw bad(`the access key ${accessKey} does not match its data (${said})`)

  try {
    return {
      accessKey,
      issueDate,
      day: dayOfKey(accessKey),
      sequential,
      number: `${establishment}-${emissionPoint}-${sequential}`,
      environment,
      issuer: {
        ruc,
        legalName: childText(tax, 'razonSocial'),
        tradeName: childText(tax, 'nombreComercial'),
        matrixAddress: childText(tax, 'dirMatriz'),
        establishmentAddress: childText(info, 'dirEstablecimiento'),
        establishment,
        emissionPoint,
        nextSequential: Number(sequential),
        keepsAccounting: childText(info, 'obligadoContabilidad') === 'SI',
        specialTaxpayer: childText(info, 'contribuyenteEspecial'),
        withholdingAgent: childText(tax, 'agenteRetencion'),
        rimpe: rimpeKey(childText(tax, 'contribuyenteRimpe')),
        environment,
      },
      ...readContent(root, info),
    }
  } catch (e) {
    if (codeOf(e)?.startsWith('sri-')) throw e
    throw codeError('sri-bad-response', `cannot read the invoice document: ${messageOf(e)}`, { cause: e })
  }
}

/**
 * Comprador, líneas, totales, pagos y campos adicionales.
 * @param {Element} root
 * @param {Element} info
 * @returns {Pick<InvoiceDocument, 'buyer' | 'totals' | 'payments' | 'extra'>}
 */
function readContent (root, info) {
  const extra = children(child(root, 'infoAdicional'), 'campoAdicional')
    .map((c) => ({ name: c.getAttribute('nombre') || '', value: c.textContent.trim() }))
  const extraValue = (/** @type {RegExp} */ re) => extra.find((x) => re.test(x.name.trim()))?.value || ''

  const lines = children(child(root, 'detalles'), 'detalle').map((d) => {
    const taxes = children(child(d, 'impuestos'), 'impuesto')
    if (taxes.length !== 1) throw unsupported(`a line with ${taxes.length} taxes`)
    const vat = vatOf(taxes[0])
    return {
      code: childText(d, 'codigoPrincipal'),
      auxCode: childText(d, 'codigoAuxiliar'),
      description: cleanText(childText(d, 'descripcion')),
      unit: childText(d, 'unidadMedida'),
      quantity: amount(d, 'cantidad', 6),
      unitPrice: amount(d, 'precioUnitario', 6),
      discount: amount(d, 'descuento', 2, '0'),
      subtotal: amount(d, 'precioTotalSinImpuesto', 2),
      vat,
    }
  })
  if (lines.length === 0) throw bad('no lines')

  /** @type {Map<string, import('../types').ComputedTax>} */
  const byCode = new Map()
  for (const node of children(child(info, 'totalConImpuestos'), 'totalImpuesto')) {
    const v = vatOf(node)
    const seen = byCode.get(v.code)
    byCode.set(v.code, seen ? { ...v, base: add(seen.base, v.base), value: add(seen.value, v.value) } : v)
  }
  const taxes = [...byCode.values()].sort((a, b) => Number(a.code) - Number(b.code))

  const totals = {
    lines,
    taxes,
    totalWithoutTaxes: amount(info, 'totalSinImpuestos', 2),
    totalDiscount: amount(info, 'totalDescuento', 2, '0'),
    vatTotal: format(sum(taxes.map((x) => parseDecimal(x.value))), 2),
    tip: amount(info, 'propina', 2, '0'),
    total: amount(info, 'importeTotal', 2),
  }
  const parts = parseDecimal(totals.totalWithoutTaxes) + parseDecimal(totals.vatTotal) + parseDecimal(totals.tip)
  const gap = parts - parseDecimal(totals.total)
  if (gap > ROUNDING || -gap > ROUNDING) throw unsupported(`total ${totals.total} is not subtotal + VAT + tip (${format(parts, 2)})`)

  const payments = children(child(info, 'pagos'), 'pago').map((p) => ({ method: childText(p, 'formaPago'), total: amount(p, 'total', 2) }))
  for (const p of payments) if (!PAYMENT_METHODS.some((m) => m.code === p.method)) throw unsupported(`payment method ${p.method}`)

  return {
    buyer: {
      idType: childText(info, 'tipoIdentificacionComprador'),
      id: childText(info, 'identificacionComprador'),
      name: childText(info, 'razonSocialComprador'),
      email: extraValue(/^(e-?mail|correo( electr[oó]nico)?)$/i),
      phone: extraValue(/^tel[eé]fono$/i),
      address: childText(info, 'direccionComprador'),
    },
    totals,
    payments,
    extra,
  }
}

/**
 * Los datos del comprobante como los guarda una factura de la app.
 * @param {InvoiceDocument} doc
 * @param {string} issuerId
 * @param {string} buyerKey  '' si el comprador no está registrado
 * @returns {Pick<import('../types').Invoice, 'issuer' | 'draft' | 'totals'>}
 */
export function invoiceData (doc, issuerId, buyerKey) {
  return {
    issuer: { ...doc.issuer, id: issuerId },
    draft: {
      issuerId,
      buyerKey,
      buyer: doc.buyer,
      lines: doc.totals.lines.map((l) => ({
        code: l.code,
        auxCode: l.auxCode,
        description: l.description,
        unit: l.unit,
        quantity: trimZeros(l.quantity),
        unitPrice: trimZeros(l.unitPrice),
        discount: trimZeros(l.discount),
        vatCode: l.vat.code,
      })),
      // Un comprobante puede no decir la forma de pago: queda sin elegir y, al copiarlo como
      // nueva, el formulario la pide.
      payments: doc.payments.length ? doc.payments.map(({ method }) => ({ method })) : [{ method: '' }],
      tip: trimZeros(doc.totals.tip),
    },
    totals: doc.totals,
  }
}

/** El día 'aaaa-mm-dd' de una clave: el hilo del almacén donde vive su factura. */
/** @param {string} accessKey */
export function dayOfKey (accessKey) {
  return parseAccessKey(accessKey).date.split('/').reverse().join('-')
}

/** @param {Element} node */
function vatOf (node) {
  const tax = childText(node, 'codigo')
  if (tax !== TAX_VAT) throw unsupported(`tax ${tax}`)
  const code = childText(node, 'codigoPorcentaje')
  let rate
  try {
    rate = vatRate(code)
  } catch {
    throw unsupported(`VAT code ${code}`)
  }
  return { code: rate.code, rate: rate.rate, base: amount(node, 'baseImponible', 2), value: amount(node, 'valor', 2) }
}

/**
 * Un importe del XML con sus decimales. Sin `missing`, que falte es un error.
 * @param {Element} node
 * @param {string} name
 * @param {number} places
 * @param {string} [missing]
 */
function amount (node, name, places, missing = '') {
  // xsd:decimal admite '.5' y '5.'.
  const text = (childText(node, name) || missing).replace(/^\./, '0.').replace(/\.$/, '')
  return format(parseDecimal(text, { field: name }), places)
}

const add = (/** @type {string} */ a, /** @type {string} */ b) => format(parseDecimal(a) + parseDecimal(b), 2)
const trimZeros = (/** @type {string} */ s) => s.includes('.') ? s.replace(/\.?0+$/, '') : s

/** @param {string} legend */
function rimpeKey (legend) {
  if (!legend) return ''
  const key = Object.keys(RIMPE_LEGENDS).find((k) => RIMPE_LEGENDS[k] === cleanText(legend).toUpperCase())
  if (!key) throw unsupported(`RIMPE legend «${legend}»`)
  return key
}
