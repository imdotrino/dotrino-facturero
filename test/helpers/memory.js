// La app con el almacén y la identidad en memoria, y un SRI de mentira. Nada sale a la red:
// cualquier petición la contesta `sri`, y lo que no espera falla.
//
// Se importa ANTES que el código de src/ (que se carga con import() dinámico).

import { registerHooks } from 'node:module'
import { DOMParser, onWarningStopParsing } from '@xmldom/xmldom'

/** @type {Map<string, Map<string, any>>} */
const threads = new Map()
const thread = (k) => threads.get(k) || threads.set(k, new Map()).get(k)

globalThis.facturero_test = {
  store: {
    listThread: async (k) => structuredClone([...thread(k).values()]),
    listThreadKeys: async () => [...threads.keys()],
    appendMessage: async (k, m) => { thread(k).set(m.id, structuredClone(m)) },
    removeMessage: async (k, id) => { thread(k).delete(id) },
  },
  identity: {
    contentKey: async () => 'k',
    sealContent: async (s) => ({ ct: s }),
    openContent: async (e) => e.ct,
  },
}

const STUBS = {
  '/src/services/store.js': 'export const getStore = async () => globalThis.facturero_test.store',
  '/src/services/identity.js': 'export const getIdentity = async () => globalThis.facturero_test.identity',
}
registerHooks({
  load (url, context, next) {
    const stub = Object.keys(STUBS).find((s) => url.endsWith(s))
    return stub ? { format: 'module', source: STUBS[stub], shortCircuit: true } : next(url, context)
  },
})

// Como el del navegador: lo que no es XML no se arregla en silencio.
globalThis.DOMParser = class extends DOMParser {
  constructor () { super({ onError: onWarningStopParsing }) }
}

export function resetStore () {
  threads.clear()
}

/** Las respuestas del SRI: `sri.reception` y `sri.authorization` son funciones que devuelven el SOAP. */
export const sri = { reception: null, authorization: null, calls: [] }
globalThis.fetch = async (url, init) => {
  const service = String(url).split('/').pop()
  sri.calls.push({ url: String(url), service, body: init.body })
  const answer = service === 'RecepcionComprobantesOffline' ? sri.reception : sri.authorization
  if (!answer) throw new Error(`unexpected call to ${url}`)
  return new Response(await answer(init.body), { status: 200 })
}

export const offline = () => { throw new TypeError('Failed to fetch') }
