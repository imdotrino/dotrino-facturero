// Leer XML con lo que trae el navegador, sin depender de prefijos de espacio de nombres.
// Lo usan las respuestas SOAP (soap.js) y el comprobante (invoiceReader.js).

/**
 * El documento, o `null` si el texto no es XML.
 * @param {string} text
 * @param {typeof DOMParser} Parser
 * @returns {Document | null}
 */
export function parseXml (text, Parser) {
  let doc
  try {
    doc = new Parser().parseFromString(text, 'text/xml')
  } catch {
    return null
  }
  return !doc?.documentElement || doc.getElementsByTagName('parsererror').length > 0 ? null : doc
}

const localName = (/** @type {Element} */ n) => n.localName || String(n.nodeName).replace(/^.*:/, '')

/**
 * @param {Element | null} node
 * @returns {Element[]}
 */
function elementChildren (node) {
  if (!node) return []
  return /** @type {Element[]} */ (Array.from(node.childNodes || []).filter((n) => n.nodeType === 1))
}

/**
 * @param {Element | null} node
 * @param {string} name
 */
export function child (node, name) {
  return elementChildren(node).find((n) => localName(n) === name) || null
}

/**
 * @param {Element | null} node
 * @param {string} name
 */
export function children (node, name) {
  return elementChildren(node).filter((n) => localName(n) === name)
}

/**
 * @param {Element | null} node
 * @param {string} name
 */
export function childText (node, name) {
  const c = child(node, name)
  return c ? c.textContent.trim() : ''
}

/**
 * @param {Document} doc
 * @param {string} name
 */
export function first (doc, name) {
  const all = doc.getElementsByTagName('*')
  for (let i = 0; i < all.length; i++) if (localName(all[i]) === name) return all[i]
  return null
}
