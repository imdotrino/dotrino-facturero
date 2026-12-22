<script setup>
// Recuperar facturas que el SRI autorizó y no están en este almacén. Cada clave da su propio
// resultado: que una falle no detiene a las demás.
import { ref } from 'vue'
import { t, errorText } from '../i18n.js'
import { refreshSettings, toast } from '../state.js'
import { splitKeys, keyProblem, recoverInvoice } from '../lib/recover.js'
import { accessKeyFromXml } from '../sri/invoiceReader.js'
import { parseAccessKey } from '../sri/accessKey.js'
import { codeOf } from '../lib/errors.js'

/** @typedef {import('../types').Invoice} Invoice */
/**
 * Qué pasó con una clave (o con un archivo que no trae ninguna).
 * @typedef {{ label: string, key?: string, invoice?: Invoice, outcome?: string, problem?: import('../types').KeyProblem, error?: unknown }} Result
 */

const emit = defineEmits(['recovered', 'open', 'settings'])

const text = ref('')
const busy = ref(false)
const results = ref(/** @type {Result[]} */ ([]))

// El archivo solo pone su clave en el cuadro: la factura se pide siempre al SRI.
/** @param {Event} e */
async function onFiles (e) {
  const input = /** @type {HTMLInputElement} */ (e.target)
  results.value = []
  for (const file of input.files || []) {
    try {
      const key = accessKeyFromXml(await file.text())
      text.value = [...splitKeys(text.value), key].join('\n')
    } catch (error) {
      console.error('[facturero] recover file:', error)
      results.value.push({ label: file.name, error })
    }
  }
  input.value = ''
}

async function submit () {
  busy.value = true
  results.value = []
  /** @type {Invoice | undefined} */
  let last
  try {
    for (const key of splitKeys(text.value)) {
      const problem = keyProblem(key)
      if (problem) { results.value.push({ label: key, key, problem }); continue }
      const p = parseAccessKey(key)
      const label = `${p.establishment}-${p.emissionPoint}-${p.sequential}`
      try {
        const { outcome, invoice } = await recoverInvoice(key)
        results.value.push({ label, key, outcome, invoice })
        last = invoice
      } catch (error) {
        console.error('[facturero] recover:', error)
        results.value.push({ label, key, error })
      }
    }
    // En el cuadro quedan solo las que faltan, para corregirlas o volver a intentarlo.
    text.value = results.value.filter((r) => !r.invoice).map((r) => r.key).join('\n')
    await refreshSettings()
    if (last) emit('recovered', last)
  } catch (e) {
    console.error('[facturero] recover:', e)
    toast(errorText(e), 'error')
  } finally {
    busy.value = false
  }
}

/** @param {Result} r */
function message (r) {
  if (r.problem) return t(`recover.problems.${r.problem}`, { count: r.key?.length })
  if (r.invoice) return r.outcome === 'updated' ? t('recover.updated', { status: t(`status.${r.invoice.status}`) }) : t(`recover.${r.outcome}`)
  if (codeOf(r.error) === 'issuer-missing' && r.key) {
    const p = parseAccessKey(r.key)
    return t('recover.needsIssuer', { ...p, environment: p.environment === '2' ? t('settings.envProd') : t('settings.envTest') })
  }
  return errorText(r.error)
}

/** @param {Result} r */
const sriMessages = (r) => /** @type {import('../types').CodedError | undefined} */ (r.error)?.messages || []
</script>

<template>
  <form class="card stack" novalidate data-testid="recover-card" @submit.prevent="submit">
    <label class="field">
      <span>{{ t('recover.keys') }}</span>
      <textarea v-model="text" rows="3" class="mono" inputmode="numeric" autocomplete="off" spellcheck="false" :disabled="busy" data-testid="recover-keys"></textarea>
      <small class="muted">{{ t('recover.where') }}</small>
    </label>
    <label class="field">
      <span>{{ t('recover.file') }}</span>
      <input type="file" accept=".xml,text/xml,application/xml" multiple :disabled="busy" data-testid="recover-file" @change="onFiles" />
    </label>
    <div class="actions">
      <button type="submit" class="btn primary" :disabled="busy || !text.trim()" data-testid="recover-submit">{{ busy ? t('recover.asking') : t('recover.submit') }}</button>
    </div>

    <ul v-if="results.length" class="plain-list" role="status" data-testid="recover-results">
      <li v-for="(r, i) in results" :key="i" class="sub-card" data-testid="recover-result">
        <strong class="mono">{{ r.label }}</strong>
        <span :class="{ problem: !r.invoice }">{{ message(r) }}</span>
        <span v-for="(m, j) in sriMessages(r)" :key="j" class="small">{{ m.id }} · {{ m.message }}<template v-if="m.info"> ({{ m.info }})</template></span>
        <span v-if="r.invoice" class="row">
          <button type="button" class="btn small" data-testid="recover-open" @click="emit('open', { day: r.invoice.day, accessKey: r.invoice.accessKey })">{{ t('recover.open') }}</button>
        </span>
        <span v-else-if="codeOf(r.error) === 'issuer-missing'" class="row">
          <button type="button" class="btn small" data-testid="recover-settings" @click="emit('settings')">{{ t('ready.goSettings') }}</button>
        </span>
      </li>
    </ul>
  </form>
</template>
