<script setup>
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { t, errorText } from '../i18n.js'
import { state, usableIssuers, refreshSettings, refreshDrafts, toast } from '../state.js'
import { computeInvoice, validate } from '../sri/invoice.js'
import { VAT_RATES, DEFAULT_VAT_CODE, PAYMENT_METHODS, vatRate } from '../sri/catalog.js'
import { FINAL_CONSUMER_KEY, resolveBuyer, buyerSnapshot } from '../lib/buyers.js'
import { emitInvoice, correctInvoice } from '../lib/emit.js'
import { currentSigner } from '../lib/signature.js'
import { issuerName, nextNumber } from '../lib/issuers.js'
import { loadDraft, saveDraft, clearDraft, saveSavedDraft, removeSavedDraft } from '../lib/repo.js'
import { isBlankDraft, toSaved } from '../lib/drafts.js'
import { money } from '../lib/format.js'
import { requestUnlock } from './UnlockDialog.vue'
import BuyerPicker from './BuyerPicker.vue'
import ProductPicker from './ProductPicker.vue'
import { lineFromProduct } from '../lib/products.js'
import { codeError, codeOf, noticeOf } from '../lib/errors.js'

/** @import { PropType } from 'vue' */
/** @typedef {import('../types').Draft} Draft */
/** @typedef {import('../types').DraftLine} DraftLine */

const props = defineProps({ correcting: { type: /** @type {PropType<import('../types').Invoice | null>} */ (Object), default: null } })
const emit = defineEmits(['emitted', 'saved', 'cancel-correction', 'settings'])

const vatOptions = VAT_RATES.filter((v) => !v.historic)

/** @returns {DraftLine} */
const emptyLine = () => ({ code: '', auxCode: '', description: '', unit: '', quantity: '1', unitPrice: '', discount: '', vatCode: DEFAULT_VAT_CODE })
// Cada factura empieza con «Consumidor final» (ficha técnica §9.10) y el emisor de la
// anterior.
/** @returns {Draft} */
const emptyDraft = (issuerId = '') => ({
  issuerId,
  buyerKey: FINAL_CONSUMER_KEY,
  lines: [emptyLine()],
  payments: [{ method: '01' }],
  tip: '0',
})

const draft = reactive(emptyDraft())
const showProblems = ref(false)
const busy = ref(false)
const progress = ref('')
const confirm = reactive({ open: false, resolve: /** @type {((ok: boolean) => void) | null} */ (null) })
// Hasta que se lee el borrador guardado, el formulario no se deja tocar: lo que se escribiera
// antes quedaría pisado al cargarlo.
const loaded = ref(false)

const buyer = computed(() => resolveBuyer(draft.buyerKey, state.buyers))
// Lo que se valida, se muestra y se emite: el borrador con el comprador ya resuelto.
const fullDraft = computed(() => ({ ...toSaved(draft), buyer: buyer.value ? buyerSnapshot(buyer.value) : {} }))
const blank = computed(() => isBlankDraft(draft))
const choices = computed(() => usableIssuers())
const issuer = computed(() => state.issuers.find((i) => i.id === draft.issuerId) || null)
const ready = computed(() => {
  const iss = issuer.value
  return Boolean(iss) && choices.value.some((i) => i.id === iss?.id)
})

const problems = computed(() => [
  ...(issuer.value ? [] : [{ path: 'issuerId', code: 'required' }]),
  ...(buyer.value ? [] : [{ path: 'buyerKey', code: 'required' }]),
  ...(buyer.value ? validate(fullDraft.value, issuer.value).filter((p) => !p.path.startsWith('issuer')) : []),
])
// Todo lo del comprador se enseña junto al selector: sus datos ya se revisaron al registrarlo,
// así que aquí solo queda el tope de consumidor final (o un comprador que ya no existe).
const buyerProblem = computed(() => {
  if (!showProblems.value) return ''
  const p = problems.value.find((x) => x.path === 'buyerKey' || x.path.startsWith('buyer.'))
  return p ? t(`problems.${p.code}`) : ''
})
const problemAt = (/** @type {string} */ path) => {
  if (!showProblems.value) return ''
  const p = problems.value.find((x) => x.path === path)
  return p ? t(`problems.${p.code}`) : ''
}
const generalProblems = computed(() => showProblems.value
  ? problems.value.filter((p) => ['lines', 'payments'].includes(p.path))
  : [])

const totals = computed(() => {
  try {
    return computeInvoice(fullDraft.value)
  } catch (e) {
    if (!['bad-decimal', 'discount-exceeds', 'unknown-vat-code'].includes(codeOf(e) ?? '')) throw e
    return null
  }
})

const vatLabel = (/** @type {string} */ code) => t(`vat.${vatRate(code).key}`)
const lineSubtotal = (/** @type {number} */ i) => totals.value?.lines[i]?.subtotal ?? '—'

/** @param {Draft} d */
function replaceDraft (d) {
  // Sin esto, `savedKey` de un borrador anterior se quedaría pegado al siguiente.
  for (const k of Object.keys(draft)) delete /** @type {Record<string, unknown>} */ (draft)[k]
  Object.assign(draft, emptyDraft(), JSON.parse(JSON.stringify(d)))
}

// Si el emisor del borrador ya no sirve (se borró o quedó incompleto) y solo hay uno con
// el que se puede facturar, ese queda elegido. Con varios, elige el usuario.
function pickIssuer () {
  if (props.correcting) return
  if (choices.value.some((i) => i.id === draft.issuerId)) return
  draft.issuerId = choices.value.length === 1 ? choices.value[0].id : ''
}

// El borrador se guarda al dejar de escribir, y lo pendiente se guarda ya al salir del
// formulario: cambiar de pestaña o emitir no puede perder lo último que se escribió.
/** @type {ReturnType<typeof setTimeout> | null} */
let saveTimer = null
function saveNow () {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  return saveDraft({ ...draft }).catch((e) => { console.error('[facturero] draft:', e); toast(errorText(e), 'error') })
}
watch(draft, () => {
  if (!loaded.value || props.correcting) return
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(saveNow, 800)
}, { deep: true })
onBeforeUnmount(() => { if (saveTimer) saveNow() })

onMounted(async () => {
  try {
    // Al corregir, el comprador es el de la factura; si no se sabe cuál es, queda sin
    // elegir y se pide, en vez de caer en consumidor final.
    if (props.correcting) replaceDraft({ ...props.correcting.draft, issuerId: props.correcting.issuerId, buyerKey: props.correcting.draft.buyerKey || '' })
    else {
      const saved = await loadDraft()
      if (saved) replaceDraft(saved)
      pickIssuer()
    }
  } catch (e) {
    console.error('[facturero] load draft:', e)
    toast(errorText(e), 'error')
  } finally {
    loaded.value = true
  }
})

// Línea que tiene abierto el selector de productos (una a la vez), o null.
const pickingLine = ref(/** @type {number | null} */ (null))
/**
 * @param {number} i
 * @param {import('../types').Product} product
 */
function chooseProduct (i, product) {
  Object.assign(draft.lines[i], lineFromProduct(product))
  pickingLine.value = null
}

function addLine () {
  draft.lines.push(emptyLine())
}

/** @param {number} i */
function removeLine (i) {
  draft.lines.splice(i, 1)
}

async function reset () {
  replaceDraft(emptyDraft(draft.issuerId))
  showProblems.value = false
  await clearDraft().catch((e) => toast(errorText(e), 'error'))
}

// «Guardar borrador»: lo aparta en la lista de Facturas y deja el formulario vacío.
async function saveForLater () {
  busy.value = true
  try {
    await saveSavedDraft(draft, draft.savedKey)
    replaceDraft(emptyDraft(draft.issuerId))
    showProblems.value = false
    await saveNow()
    await refreshDrafts()
    toast(t('form.draftSaved'))
    emit('saved')
  } catch (e) {
    console.error('[facturero] save draft:', e)
    toast(errorText(e), 'error')
  } finally {
    busy.value = false
  }
}

/** @returns {Promise<boolean>} */
function askConfirm () {
  return new Promise((resolve) => { Object.assign(confirm, { open: true, resolve }) })
}

/** @param {boolean} ok */
function answerConfirm (ok) {
  confirm.open = false
  confirm.resolve?.(ok)
  confirm.resolve = null
}

async function submit () {
  showProblems.value = true
  if (problems.value.length) {
    toast(t('errors.invalid-draft'), 'error')
    return
  }
  // Sin emisor ya hay un problema y no se llega aquí; se comprueba igual en vez de suponerlo.
  const iss = issuer.value
  if (!iss) return
  if (!currentSigner(iss.id)) {
    const signature = state.signatures.find((s) => s.issuerId === iss.id)
    if (!signature) { toast(errorText(codeError('no-signature', `the issuer ${iss.id} has no signature`)), 'error'); return }
    const unlocked = await requestUnlock(signature)
    if (!unlocked) return
  }
  if (iss.environment === '2' && !(await askConfirm())) return

  busy.value = true
  /** @type {import('../types').OnProgress} */
  const onProgress = (step) => { progress.value = t(`form.progress.${step}`) }
  const savedKey = draft.savedKey
  try {
    const invoice = props.correcting
      ? await correctInvoice(props.correcting, fullDraft.value, { onProgress })
      : await emitInvoice(fullDraft.value, { onProgress })
    if (!props.correcting) {
      // El siguiente borrador sigue con el mismo emisor y vuelve a consumidor final, y se
      // guarda ya.
      replaceDraft(emptyDraft(draft.issuerId))
      showProblems.value = false
      await saveNow()
      // Ya es una factura: el borrador guardado del que salió deja de estar pendiente.
      if (savedKey) await removeSavedDraft(savedKey)
    }
    await refreshSettings()
    emit('emitted', invoice)
  } catch (e) {
    // El SRI ya la tenía: se enseña como quedó y por qué no valió la enviada.
    const stop = noticeOf(e)
    if (stop) {
      await refreshSettings().catch((err) => toast(errorText(err), 'error'))
      emit('emitted', stop.invoice, stop.notice)
      return
    }
    console.error('[facturero] emit:', e)
    toast(errorText(e), 'error')
  } finally {
    busy.value = false
    progress.value = ''
  }
}
</script>

<template>
  <form class="stack" data-testid="invoice-form" novalidate @submit.prevent="submit">
    <div v-if="correcting" class="banner" data-testid="correcting">
      <span>{{ t('form.correcting', { number: correcting.number }) }}</span>
      <button type="button" class="btn ghost small" @click="emit('cancel-correction')">{{ t('form.cancelCorrection') }}</button>
    </div>

    <p v-if="!correcting && draft.savedKey" class="banner" data-testid="from-saved-draft">{{ t('form.fromSavedDraft') }}</p>

    <div v-if="choices.length === 0" class="card readiness" data-testid="needs-issuer">
      <p>{{ t('form.needsIssuer') }}</p>
      <button type="button" class="btn primary" @click="emit('settings')">{{ t('ready.goSettings') }}</button>
    </div>

    <fieldset class="card" :disabled="busy || !loaded">
      <legend>{{ t('form.issuer') }}</legend>
      <select v-model="draft.issuerId" :disabled="Boolean(correcting) || choices.length === 0" :aria-label="t('form.issuer')" data-testid="issuer-select">
        <option value="">{{ t('form.chooseIssuer') }}</option>
        <!-- Al corregir, el emisor es el de la factura aunque hoy no sirva para emitir. -->
        <option v-if="correcting && issuer && !choices.some((c) => c.id === issuer?.id)" :value="issuer.id">{{ issuerName(issuer) }} · RUC {{ issuer.ruc }}</option>
        <option v-for="i in choices" :key="i.id" :value="i.id">
          {{ issuerName(i) }} · RUC {{ i.ruc }} · {{ i.establishment }}-{{ i.emissionPoint }} · {{ i.environment === '2' ? t('settings.envProd') : t('settings.envTest') }}
        </option>
      </select>
      <small v-if="problemAt('issuerId')" class="problem">{{ problemAt('issuerId') }}</small>
      <p v-if="issuer?.environment === '1'" class="banner warn" data-testid="test-env">{{ t('testEnvironment') }}</p>
      <p v-if="issuer" class="muted small" data-testid="next-number">{{ t('form.nextNumber', { number: nextNumber(issuer) }) }}</p>
    </fieldset>

    <fieldset class="card" :disabled="busy || !loaded">
      <legend>{{ t('form.buyer') }}</legend>
      <BuyerPicker v-model="draft.buyerKey" :problem="buyerProblem" :disabled="busy || !loaded" />
    </fieldset>

    <fieldset class="card" :disabled="busy || !loaded">
      <legend>{{ t('form.lines') }}</legend>
      <div v-for="(line, i) in draft.lines" :key="i" class="line" :data-line="i" data-testid="line">
        <div class="line-head">
          <button type="button" class="btn small" :aria-expanded="pickingLine === i" data-testid="choose-product" @click="pickingLine = pickingLine === i ? null : i">{{ t('products.choose') }}</button>
          <span v-if="line.auxCode || line.unit" class="muted small" data-testid="line-extra">{{ [line.auxCode, line.unit].filter(Boolean).join(' · ') }}</span>
        </div>
        <ProductPicker v-if="pickingLine === i" @choose="chooseProduct(i, $event)" @close="pickingLine = null" />
        <label class="field wide">
          <span>{{ t('form.description') }}</span>
          <input v-model="line.description" autocomplete="off" data-testid="line-description" />
          <small v-if="problemAt(`lines[${i}].description`)" class="problem">{{ problemAt(`lines[${i}].description`) }}</small>
        </label>
        <label class="field">
          <span>{{ t('form.code') }}</span>
          <input v-model.trim="line.code" autocomplete="off" data-testid="line-code" />
          <small v-if="problemAt(`lines[${i}].code`)" class="problem">{{ problemAt(`lines[${i}].code`) }}</small>
        </label>
        <label class="field">
          <span>{{ t('form.quantity') }}</span>
          <input v-model.trim="line.quantity" inputmode="decimal" data-testid="line-quantity" />
          <small v-if="problemAt(`lines[${i}].quantity`)" class="problem">{{ problemAt(`lines[${i}].quantity`) }}</small>
        </label>
        <label class="field">
          <span>{{ t('form.unitPrice') }}</span>
          <input v-model.trim="line.unitPrice" inputmode="decimal" data-testid="line-unit-price" />
          <small v-if="problemAt(`lines[${i}].unitPrice`)" class="problem">{{ problemAt(`lines[${i}].unitPrice`) }}</small>
        </label>
        <label class="field">
          <span>{{ t('form.discount') }}</span>
          <input v-model.trim="line.discount" inputmode="decimal" placeholder="0" data-testid="line-discount" />
          <small v-if="problemAt(`lines[${i}].discount`)" class="problem">{{ problemAt(`lines[${i}].discount`) }}</small>
        </label>
        <label class="field">
          <span>{{ t('form.vat') }}</span>
          <select v-model="line.vatCode" data-testid="line-vat">
            <option v-for="v in vatOptions" :key="v.code" :value="v.code">{{ t(`vat.${v.key}`) }}</option>
          </select>
        </label>
        <div class="line-foot">
          <span class="muted">{{ t('form.lineTotal') }}: <strong>{{ lineSubtotal(i) }}</strong></span>
          <button type="button" class="btn ghost small" :disabled="draft.lines.length === 1" :aria-label="t('form.removeLine')" data-testid="remove-line" @click="removeLine(i)">✕ {{ t('form.removeLine') }}</button>
        </div>
      </div>
      <button type="button" class="btn ghost" data-testid="add-line" @click="addLine">+ {{ t('form.addLine') }}</button>
    </fieldset>

    <fieldset class="card" :disabled="busy || !loaded">
      <legend>{{ t('form.payment') }}</legend>
      <select v-model="draft.payments[0].method" :aria-label="t('form.payment')" data-testid="payment-method">
        <option v-for="p in PAYMENT_METHODS" :key="p.code" :value="p.code">{{ t(`payments.${p.key}`) }}</option>
      </select>
    </fieldset>

    <section class="card totals" data-testid="totals">
      <h3>{{ t('form.totals') }}</h3>
      <template v-if="totals">
        <div v-for="tax in totals.taxes" :key="`b${tax.code}`" class="total-row"><span>{{ t('form.subtotalAt', { label: vatLabel(tax.code) }) }}</span><span>{{ money(tax.base) }}</span></div>
        <div class="total-row"><span>{{ t('form.discountTotal') }}</span><span>{{ money(totals.totalDiscount) }}</span></div>
        <div v-for="tax in totals.taxes.filter((x) => x.rate !== '0')" :key="`v${tax.code}`" class="total-row"><span>{{ t('form.vatAt', { label: vatLabel(tax.code) }) }}</span><span>{{ money(tax.value) }}</span></div>
        <div class="total-row grand"><span>{{ t('form.total') }}</span><span data-testid="grand-total">{{ money(totals.total) }}</span></div>
      </template>
      <p v-else class="muted">—</p>
    </section>

    <ul v-if="generalProblems.length" class="problems" role="alert">
      <li v-for="p in generalProblems" :key="p.path + p.code" class="problem">{{ t(`problems.${p.code}`) }}</li>
    </ul>

    <p v-if="progress" class="banner" role="status" data-testid="progress">{{ progress }}</p>

    <div class="actions sticky">
      <button v-if="!correcting" type="button" class="btn ghost" :disabled="busy || !loaded" data-testid="clear-draft" @click="reset">{{ t('form.clear') }}</button>
      <button v-if="!correcting" type="button" class="btn" :disabled="busy || !loaded || blank" :title="blank ? t('form.saveDraftBlank') : ''" data-testid="save-draft" @click="saveForLater">{{ t('form.saveDraft') }}</button>
      <button type="submit" class="btn primary" :disabled="busy || !loaded || !ready" :title="!ready ? t('form.chooseIssuer') : ''" data-testid="emit">
        {{ correcting ? t('form.resend') : t('form.emit') }}
      </button>
    </div>

    <div v-if="confirm.open" class="modal-backdrop" @click.self="answerConfirm(false)">
      <div class="modal card" role="dialog" aria-modal="true" :aria-label="t('form.confirmTitle')" data-testid="confirm-dialog">
        <h2>{{ t('form.confirmTitle') }}</h2>
        <p>{{ t('form.confirmBody', { total: money(totals?.total ?? '0.00'), buyer: buyer?.name, issuer: issuer ? issuerName(issuer) : '' }) }}</p>
        <div class="actions">
          <button type="button" class="btn ghost" @click="answerConfirm(false)">{{ t('form.cancel') }}</button>
          <button type="button" class="btn primary" data-testid="confirm-emit" @click="answerConfirm(true)">{{ t('form.confirm') }}</button>
        </div>
      </div>
    </div>
  </form>
</template>
