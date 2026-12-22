// Las facturas que faltan: números que la app repartió y que no están en el almacén.
//
// Desde que el código numérico de la clave se calcula (`invoiceAccessKey`), la clave de una
// factura perdida se puede rehacer: solo queda por saber la fecha, que está entre las de sus
// vecinas. Se prueba día por día preguntando al SRI, y la que él tenga autorizada se guarda.
//
// Un hueco también puede ser legítimo (una emisión que falló antes de enviarse, o el contador
// movido a mano), así que se pregunta con límite:
//   - no antes de GRACE_MS desde que se notó: puede ser una factura que se está emitiendo, o
//     una de otro aparato que todavía no ha llegado;
//   - como mucho MAX_QUERIES días por pasada, y PASS_WAIT_MS entre pasadas;
//   - cada número se recorre UNA vez. Si el SRI no lo tiene, queda marcado y no se repite;
//   - de un tramo largo se prueban los extremos: con RUN_MISSES números seguidos que el SRI no
//     conoce en cada uno, el tramo entero se da por dejado a propósito.
//
// Lo anotado va en `gaps:<serie>` del hilo de ajustes (ver repo.js), que se abre al emitir la
// primera factura con la clave calculada. Los huecos de antes no se buscan: su código salió
// al azar.

import { invoiceAccessKey, parseAccessKey } from '../sri/accessKey.js'
import { getGapRecord, saveGapRecord, listInvoicesSince } from './repo.js'
import { recoverInvoice } from './recover.js'
import { ecuadorToday, nextDay } from './dates.js'
import { codeOf } from './errors.js'

/** @typedef {import('../types').Issuer} Issuer */
/** @typedef {import('../types').Invoice} Invoice */
/** @typedef {import('../types').GapRecord} GapRecord */
/** Tramo de números, los dos extremos incluidos. @typedef {[from: number, to: number]} Range */

const HOUR = 3_600_000
export const GRACE_MS = 24 * HOUR
export const PASS_WAIT_MS = 6 * HOUR
export const MAX_QUERIES = 20
export const RUN_MISSES = 3
/** Respuestas inservibles seguidas sobre un mismo número antes de dejarlo. */
export const MAX_FAILURES = 5
/** Entre dos preguntas seguidas, para no cargar el servicio. */
const QUERY_PAUSE_MS = 1500

/** No hubo cómo preguntar: no dice nada de la factura. */
const NO_ANSWER = new Set(['sri-unreachable', 'sri-http'])
/** El SRI contestó y esta clave no se va a poder recuperar. */
const FINAL = new Set(['sri-rejected', 'sri-unsupported-invoice'])

/**
 * Los números que faltan entre `from` y `to`, en tramos.
 * @param {Iterable<number>} present
 * @param {number} from
 * @param {number} to
 * @returns {Range[]}
 */
export function missingRuns (present, from, to) {
  /** @type {Range[]} */
  const runs = []
  let next = from
  for (const n of [...present].sort((a, b) => a - b)) {
    if (n < next) continue
    if (n > to) break
    if (n > next) runs.push([next, n - 1])
    next = n + 1
  }
  if (next <= to) runs.push([next, to])
  return runs
}

/**
 * Ordena y junta tramos que se tocan.
 * @param {Range[]} ranges
 * @returns {Range[]}
 */
export function joinRanges (ranges) {
  /** @type {Range[]} */
  const out = []
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1)
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to)
    else out.push([from, to])
  }
  return out
}

/**
 * El siguiente número por el que preguntar en un tramo; `null` si ya están todos marcados, o
 * `'skip'` si los dos extremos dicen que el tramo se dejó a propósito.
 * @param {Range} run
 * @param {Range[]} unknown  ya juntados
 * @returns {number | 'skip' | null}
 */
export function nextInRun ([from, to], unknown) {
  const head = unknown.find(([a, b]) => a <= from && from <= b)
  const first = head ? head[1] + 1 : from
  if (first > to) return null
  if (first - from < RUN_MISSES) return first
  const tail = unknown.find(([a, b]) => a <= to && to <= b)
  const last = tail ? tail[0] - 1 : to
  return to - last < RUN_MISSES ? last : 'skip'
}

/**
 * Cuándo se notó cada hueco: conserva lo anotado de los que siguen y añade los nuevos.
 * @param {GapRecord['seen']} seen
 * @param {Range[]} runs
 * @param {number} now
 * @returns {GapRecord['seen']}
 */
export function noteSeen (seen, runs, now) {
  /** @type {GapRecord['seen']} */
  const out = []
  for (const [from, to] of runs) {
    let next = from
    for (const s of [...seen].sort((a, b) => a.from - b.from)) {
      const a = Math.max(s.from, next)
      const b = Math.min(s.to, to)
      if (a > b) continue
      if (a > next) out.push({ from: next, to: a - 1, at: now })
      out.push({ from: a, to: b, at: s.at })
      next = b + 1
    }
    if (next <= to) out.push({ from: next, to, at: now })
  }
  return out
}

/**
 * Una pasada por la serie de un emisor. Devuelve las facturas que recuperó.
 * @param {Issuer} issuer
 * @param {{ now?: number, pause?: number }} [opts]
 * @returns {Promise<Invoice[]>}
 */
export async function recoverMissing (issuer, { now = Date.now(), pause = QUERY_PAUSE_MS } = {}) {
  const saved = await getGapRecord(issuer)
  if (!saved) return []
  const { since } = saved

  /** Número → día. @type {Map<number, string>} */
  const present = new Map()
  // Si el emisor se quitó y se volvió a crear, sus facturas anteriores salieron con otro id.
  const secrets = new Set([issuer.id])
  for (const invoice of await listInvoicesSince(since.day)) {
    const key = parseAccessKey(invoice.accessKey)
    const sequential = Number(key.sequential)
    if (sequential < since.sequential || key.ruc !== issuer.ruc || key.environment !== issuer.environment ||
      key.establishment !== issuer.establishment || key.emissionPoint !== issuer.emissionPoint) continue
    present.set(sequential, invoice.day)
    secrets.add(invoice.issuerId)
  }
  const last = Math.max(Number(issuer.nextSequential) - 1, ...present.keys())
  const runs = () => missingRuns(present.keys(), since.sequential, last)

  /** @type {GapRecord} */
  const record = {
    ...saved,
    seen: noteSeen(saved.seen, runs(), now),
    // Un número marcado que después se usó deja de estarlo: si se pierde, hay que buscarlo.
    unknown: joinRanges(saved.unknown.flatMap(([from, to]) => missingRuns(present.keys(), from, to))),
  }
  let written = JSON.stringify(saved)
  const save = async () => {
    const text = JSON.stringify(record)
    if (text === written) return
    await saveGapRecord(issuer, record)
    written = text
  }
  /** @param {Range} range */
  const mark = ([from, to]) => {
    record.unknown = joinRanges([...record.unknown, [from, to]])
    if (record.asking && from <= record.asking.sequential && record.asking.sequential <= to) record.asking = null
  }
  await save()
  if (now < record.nextAt) return []

  /** El siguiente número por el que ya se puede preguntar. */
  const pick = () => {
    for (const run of runs()) {
      const sequential = nextInRun(run, record.unknown)
      if (sequential === 'skip') mark(run)
      if (sequential === 'skip' || sequential === null) continue
      const seen = record.seen.find((s) => s.from <= sequential && sequential <= s.to)
      if (seen && now - seen.at >= GRACE_MS) return { sequential, seenDay: ecuadorToday(new Date(seen.at)).day }
    }
    return null
  }

  /** @type {Invoice[]} */
  const recovered = []
  let queries = 0
  for (let target = pick(); target; target = pick()) {
    // La espera se anota antes de preguntar: recargar a media pasada no empieza otra.
    record.nextAt = now + PASS_WAIT_MS
    await save()

    const { sequential, seenDay } = target
    // Se emitió después de la anterior, antes de la siguiente, y antes de notar que faltaba.
    const numbers = [...present.keys()]
    const firstDay = present.get(Math.max(...numbers.filter((n) => n < sequential))) ?? since.day
    const nextInvoiceDay = present.get(Math.min(...numbers.filter((n) => n > sequential)))
    const lastDay = nextInvoiceDay && nextInvoiceDay < seenDay ? nextInvoiceDay : seenDay
    const resumed = record.asking?.sequential === sequential ? record.asking : null
    let failures = resumed?.failures ?? 0
    let settled = false

    for (let day = resumed && resumed.day > firstDay ? resumed.day : firstDay; day <= lastDay && !settled; day = nextDay(day)) {
      if (queries >= MAX_QUERIES) {
        record.asking = { sequential, day, failures }
        await save()
        return recovered
      }
      for (const secret of secrets) {
        if (queries && pause) await new Promise((resolve) => setTimeout(resolve, pause))
        queries++
        try {
          const key = await invoiceAccessKey(issuer, sequential, day.split('-').reverse().join('/'), secret)
          const { outcome, invoice } = await recoverInvoice(key)
          if (outcome === 'recovered') recovered.push(invoice)
          present.set(sequential, day)
          record.asking = null
          settled = true
          break
        } catch (e) {
          const code = codeOf(e)
          if (code === 'sri-not-found') continue
          if (!code?.startsWith('sri-')) throw e
          if (FINAL.has(code) || (!NO_ANSWER.has(code) && ++failures >= MAX_FAILURES)) {
            mark([sequential, sequential])
            settled = true
            break
          }
          // Sin respuesta útil: en la próxima pasada se sigue por este mismo día.
          record.asking = { sequential, day, failures }
          await save()
          return recovered
        }
      }
    }
    if (!settled) mark([sequential, sequential])
  }
  await save()
  return recovered
}
