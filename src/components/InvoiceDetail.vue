<script setup>
import { ref, computed, onMounted } from 'vue'
import { t, errorText } from '../i18n.js'
import { state, toast, refreshDrafts } from '../state.js'
import { getInvoice, openInForm } from '../lib/repo.js'
import { draftFromInvoice } from '../lib/drafts.js'
import { submitInvoice, checkAuthorization, ensureCorrectable, authorizedAnotherVersion } from '../lib/emit.js'
import { readAuthorizedInvoice } from '../sri/invoiceReader.js'
import { gunzipText, downloadBlob } from '../lib/bytes.js'
import { noticeOf } from '../lib/errors.js'
import { money, sriDateTime } from '../lib/format.js'
import { vatRate } from '../sri/catalog.js'
import { issuerName } from '../lib/issuers.js'
import RidePrint from './RidePrint.vue'

/** @import { PropType } from 'vue' */
/** @typedef {import('../types').Invoice} Invoice */
/** @typedef {import('../types').InvoiceNotice} InvoiceNotice */

const props = defineProps({ invoiceRef: { type: /** @type {PropType<{ day: string, accessKey: string, notice?: InvoiceNotice }>} */ (Object), required: true } })
const emit = defineEmits(['close', 'correct', 'copied'])

const invoice = ref(/** @type {Invoice | null} */ (null))
// Por qué no se corrigió: se queda en pantalla, no en un aviso que se va solo.
const notice = ref(/** @type {InvoiceNotice | null} */ (props.invoiceRef.notice ?? null))

/** La factura ya cargada; las acciones solo se ofrecen con ella en pantalla. */
function current () {
  if (!invoice.value) throw new Error('facturero: no invoice loaded')
  return invoice.value
}
const loading = ref(true)
const busy = ref(false)
const printing = ref(/** @type {import('../types').InvoiceDocument | null} */ (null))

const canShareFiles = typeof navigator !== 'undefined' && typeof navigator.canShare === 'function' &&
  navigator.canShare({ files: [new File(['x'], 'x.xml', { type: 'application/xml' })] })

const authorized = computed(() => invoice.value?.status === 'authorized')
const correctable = computed(() => ['returned', 'rejected', 'signed'].includes(invoice.value?.status ?? ''))
const resendable = computed(() => ['signed', 'returned', 'rejected'].includes(invoice.value?.status ?? ''))
const checkable = computed(() => invoice.value?.status === 'received')
const buyerName = computed(() => current().draft.buyer.idType === '07' ? 'CONSUMIDOR FINAL' : current().draft.buyer.name)
const vatLabel = (/** @type {string} */ code) => t(`vat.${vatRate(code).key}`)

async function load () {
  loading.value = true
  try {
    invoice.value = await getInvoice(props.invoiceRef.day, props.invoiceRef.accessKey)
  } catch (e) {
    console.error('[facturero] detail:', e)
    toast(errorText(e), 'error')
  } finally {
    loading.value = false
  }
}

/** @param {(inv: Invoice) => Promise<Invoice>} fn */
async function run (fn) {
  busy.value = true
  try {
    const before = current()
    const next = await fn(before)
    invoice.value = next
    notice.value = authorizedAnotherVersion(before, next) ? 'already-authorized' : null
    if (next.lastError) toast(errorText(next.lastError), 'error')
  } catch (e) {
    console.error('[facturero] detail action:', e)
    toast(errorText(e), 'error')
  } finally {
    busy.value = false
  }
}

const check = () => run((inv) => checkAuthorization(inv))
const resend = () => run((inv) => submitInvoice(inv))

// Se pregunta al SRI antes de abrir el formulario, para no corregir en vano una que ya vale.
async function correct () {
  busy.value = true
  try {
    emit('correct', await ensureCorrectable(current()))
  } catch (e) {
    const stop = noticeOf(e)
    if (stop) {
      invoice.value = stop.invoice
      notice.value = stop.notice
    } else {
      console.error('[facturero] correct:', e)
      toast(errorText(e), 'error')
    }
  } finally {
    busy.value = false
  }
}

function fileBase () {
  return `${current().number}_${current().accessKey}`
}

async function authorizedXmlText () {
  const gz = current().authorizedXmlGz
  if (!gz) throw new Error(`invoice ${current().accessKey} has no authorized XML`)
  return gunzipText(gz)
}

async function authorizedFile () {
  return new File([await authorizedXmlText()], `${fileBase()}.xml`, { type: 'application/xml' })
}

async function download () {
  try {
    const file = await authorizedFile()
    downloadBlob(file, file.name)
  } catch (e) {
    console.error('[facturero] download:', e)
    toast(errorText(e), 'error')
  }
}

async function share () {
  try {
    const file = await authorizedFile()
    await navigator.share({ files: [file], title: `Factura ${current().number}` })
  } catch (e) {
    if (e && typeof e === 'object' && 'name' in e && e.name === 'AbortError') return
    console.error('[facturero] share:', e)
    toast(errorText(e), 'error')
  }
}

// Una factura enviada no se cambia; para otra igual se copian sus datos a Nueva factura.
async function copyAsNew () {
  busy.value = true
  try {
    await openInForm(draftFromInvoice(current(), state.buyers))
    await refreshDrafts()
    emit('copied')
  } catch (e) {
    console.error('[facturero] copy as new:', e)
    toast(errorText(e), 'error')
  } finally {
    busy.value = false
  }
}

async function print () {
  try {
    printing.value = readAuthorizedInvoice(await authorizedXmlText())
  } catch (e) {
    console.error('[facturero] print:', e)
    toast(errorText(e), 'error')
  }
}

onMounted(async () => {
  await load()
  // Al abrir una que espera respuesta, se consulta una vez.
  if (invoice.value?.status === 'received') check()
})
</script>

<template>
  <section class="stack" data-testid="invoice-detail">
    <button class="btn ghost small back" data-testid="detail-back" @click="emit('close')">‹ {{ t('detail.back') }}</button>

    <p v-if="loading" class="muted center">…</p>
    <p v-else-if="!invoice" class="muted center">{{ t('detail.notFound') }}</p>

    <template v-else>
      <header class="card detail-head">
        <div>
          <h2>{{ t('detail.number') }} {{ invoice.number }}</h2>
          <p class="muted">{{ invoice.issueDate }} · {{ buyerName }}</p>
          <p class="muted small" data-testid="detail-issuer">{{ issuerName(invoice.issuer) }} · RUC {{ invoice.issuer.ruc }}</p>
        </div>
        <div class="inv-side">
          <strong class="big">{{ money(invoice.totals.total) }}</strong>
          <span class="chip" :class="invoice.status" data-testid="detail-status">{{ t(`status.${invoice.status}`) }}</span>
        </div>
      </header>

      <p v-if="invoice.environment === '1'" class="banner warn">{{ t('testEnvironment') }}</p>
      <p v-if="notice" class="banner warn" role="status" data-testid="detail-notice">{{ t(`detail.notice.${notice}`) }}</p>
      <p v-if="invoice.status === 'received'" class="banner">{{ t('detail.received') }}</p>

      <div v-if="invoice.lastError" class="banner error" role="alert" data-testid="last-error">
        <strong>{{ t('detail.lastError') }}:</strong> {{ errorText(invoice.lastError) }}
        <small class="block muted">{{ invoice.lastError.message }}</small>
      </div>

      <section v-if="invoice.messages?.length" class="card" data-testid="sri-messages">
        <h3>{{ t('detail.sriMessages') }}</h3>
        <ul class="messages">
          <li v-for="(m, i) in invoice.messages" :key="i" :class="m.type === 'ERROR' ? 'problem' : ''">
            <strong>{{ m.id }} · {{ m.message }}</strong>
            <span v-if="m.info" class="block small">{{ m.info }}</span>
          </li>
        </ul>
      </section>

      <div class="actions wrap">
        <button class="btn" :disabled="busy || !checkable" data-testid="check-authorization" @click="check">{{ t('detail.check') }}</button>
        <button class="btn" :disabled="busy || !resendable" data-testid="resend" @click="resend">{{ t('detail.resend') }}</button>
        <button class="btn" :disabled="busy || !correctable" data-testid="correct" @click="correct">{{ t('detail.correct') }}</button>
        <button class="btn" :disabled="busy" data-testid="copy-as-new" @click="copyAsNew">{{ t('detail.copyAsNew') }}</button>
      </div>
      <div class="actions wrap">
        <button class="btn primary" :disabled="!authorized" :title="authorized ? '' : t('detail.onlyAuthorized')" data-testid="download-xml" @click="download">{{ t('detail.download') }}</button>
        <button class="btn" :disabled="!authorized" :title="authorized ? '' : t('detail.onlyAuthorized')" data-testid="print-ride" @click="print">{{ t('detail.print') }}</button>
        <button class="btn" :disabled="!authorized || !canShareFiles" :title="!authorized ? t('detail.onlyAuthorized') : (!canShareFiles ? t('detail.shareUnsupported') : '')" data-testid="share" @click="share">{{ t('detail.share') }}</button>
      </div>
      <p v-if="!authorized" class="muted small">{{ t('detail.onlyAuthorized') }}</p>

      <dl class="card facts">
        <dt>{{ t('detail.accessKey') }}</dt><dd class="mono" data-testid="access-key">{{ invoice.accessKey }}</dd>
        <template v-if="invoice.authorization">
          <dt>{{ t('detail.authorizedAt') }}</dt><dd>{{ sriDateTime(invoice.authorization.date) }}</dd>
        </template>
        <dt>{{ t('detail.environment') }}</dt><dd>{{ invoice.environment === '2' ? t('detail.envProd') : t('detail.envTest') }}</dd>
      </dl>

      <section class="card">
        <table class="lines-table">
          <thead>
            <tr><th>{{ t('form.description') }}</th><th class="num">{{ t('form.quantity') }}</th><th class="num">{{ t('form.unitPrice') }}</th><th class="num">{{ t('form.lineTotal') }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="(l, i) in invoice.totals.lines" :key="i">
              <td>{{ l.description }} <span class="muted small">({{ vatLabel(l.vat.code) }})</span></td>
              <td class="num">{{ Number(l.quantity) }}</td>
              <td class="num">{{ Number(l.unitPrice) }}</td>
              <td class="num">{{ l.subtotal }}</td>
            </tr>
          </tbody>
        </table>
        <div class="totals">
          <div v-for="tax in invoice.totals.taxes" :key="`b${tax.code}`" class="total-row"><span>{{ t('form.subtotalAt', { label: vatLabel(tax.code) }) }}</span><span>{{ money(tax.base) }}</span></div>
          <div class="total-row"><span>{{ t('form.discountTotal') }}</span><span>{{ money(invoice.totals.totalDiscount) }}</span></div>
          <div v-for="tax in invoice.totals.taxes.filter((x) => x.rate !== '0')" :key="`v${tax.code}`" class="total-row"><span>{{ t('form.vatAt', { label: vatLabel(tax.code) }) }}</span><span>{{ money(tax.value) }}</span></div>
          <div class="total-row grand"><span>{{ t('form.total') }}</span><span>{{ money(invoice.totals.total) }}</span></div>
        </div>
      </section>

      <RidePrint v-if="printing" :invoice="invoice" :doc="printing" @done="printing = null" />
    </template>
  </section>
</template>
