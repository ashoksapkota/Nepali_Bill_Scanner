import * as config from './config.js';
import {
  APP_BUILD_TIME,
  APP_VERSION,
  MODES,
  getActiveMode,
  getProviderConfigs,
  hasAnyConfiguredProvider,
  isProviderConfigured,
  saveProviderConfigs,
  setActiveMode,
} from './config.js';
import * as db from './db.js';
import * as engine from './accounting-engine.js';
import * as imagePipeline from './image-pipeline.js';
import * as exporter from './excel-exporter.js';
import * as geminiClient from './gemini-client.js';
import * as ocrRouter from './ocrRouter.js';
import * as testSimulator from './test-simulator.js';
import { CameraController } from './camera.js';
import { QueueDrainer, processCapturedFrame } from './queue-manager.js';
import {
  triggerCaptureFeedback,
  triggerOkFeedback,
  triggerWarningFeedback,
  unlockFeedback,
} from './feedback.js';

const state = {
  mode: getActiveMode(),
  bills: [],
  queue: [],
  lastScanSN: '0000',
  isCapturing: false,
  drawerFilter: 'ALL',
  editingBillId: null,
  bannerTimer: null,
  toastTimer: null,
  clearConfirmTimer: null,
  clearArmed: false,
  lastBannerBillId: null,
  fetchedModelsByProvider: new Map(),
};

const el = {};

function cacheElements() {
  const ids = [
    'btn-mode-purchase',
    'btn-mode-sales',
    'btn-settings',
    'conn-dot',
    'viewfinder',
    'camera-video',
    'camera-fallback',
    'camera-fallback-msg',
    'btn-retry-camera',
    'sn-chip-val',
    'provider-badge',
    'sync-badge',
    'btn-torch',
    'shutter-flash',
    'traffic-banner',
    'tb-pill',
    'tb-title',
    'tb-sub',
    'tb-action',
    'tb-close',
    'btn-capture',
    'capture-label',
    'btn-upload-bill',
    'file-upload-input',
    'btn-drawer-toggle',
    'count-scanned',
    'count-queued',
    'count-warnings',
    'btn-export',
    'edit-card',
    'edit-status-pill',
    'edit-sn',
    'edit-remarks',
    'edit-form',
    'edit-bill-type',
    'edit-date-bs',
    'edit-invoice-no',
    'edit-party-pan',
    'edit-party-name',
    'edit-exempt',
    'edit-taxable',
    'edit-vat',
    'edit-grand',
    'edit-live-math',
    'btn-edit-close',
    'btn-edit-delete',
    'btn-edit-keep',
    'drawer-backdrop',
    'recent-drawer',
    'btn-retry-queue',
    'btn-drawer-close',
    'queue-section',
    'queue-section-count',
    'queue-list',
    'bills-list',
    'bills-empty',
    'settings-backdrop',
    'settings-modal',
    'btn-settings-close',
    'provider-vault-list',
    'settings-sn-display',
    'settings-conn-display',
    'btn-save-settings',
    'btn-test-keys',
    'test-keys-summary',
    'btn-run-test-suite',
    'btn-clear-session',
    'settings-build-version',
    'toast',
  ];
  for (const id of ids) {
    el[id] = document.getElementById(id);
  }
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, ms = 2400) {
  el['toast'].textContent = msg;
  el['toast'].hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el['toast'].hidden = true;
  }, ms);
}

function updateConnectivityUI() {
  const online = navigator.onLine;
  el['conn-dot'].classList.toggle('is-offline', !online);
  el['settings-conn-display'].textContent = online ? 'Online' : 'Offline';
  el['settings-conn-display'].style.color = online ? '#6ee7b7' : '#fcd34d';
}

function renderModeToggle() {
  const isPurchase = state.mode === MODES.PURCHASE;
  el['btn-mode-purchase'].classList.toggle('is-active', isPurchase);
  el['btn-mode-purchase'].setAttribute('aria-pressed', String(isPurchase));
  el['btn-mode-sales'].classList.toggle('is-active', !isPurchase);
  el['btn-mode-sales'].setAttribute('aria-pressed', String(!isPurchase));
}

function flashShutter() {
  el['shutter-flash'].classList.add('is-flashing');
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      el['shutter-flash'].classList.remove('is-flashing');
    });
  });
}

function showTrafficBanner({ variant, pill, title, subtitle, actionLabel, billId, autoHideMs }) {
  clearTimeout(state.bannerTimer);
  const banner = el['traffic-banner'];
  banner.className = `traffic-banner is-${variant}`;
  el['tb-pill'].textContent = pill;
  el['tb-title'].textContent = title;
  el['tb-sub'].textContent = subtitle || '';
  el['tb-sub'].hidden = !subtitle;

  state.lastBannerBillId = billId != null ? billId : null;
  if (actionLabel && billId != null) {
    el['tb-action'].textContent = actionLabel;
    el['tb-action'].hidden = false;
  } else {
    el['tb-action'].hidden = true;
  }

  banner.hidden = false;

  if (autoHideMs > 0) {
    state.bannerTimer = setTimeout(() => {
      banner.hidden = true;
    }, autoHideMs);
  }
}

function hideTrafficBanner() {
  clearTimeout(state.bannerTimer);
  el['traffic-banner'].hidden = true;
}

function updateProviderBadge(providerLabel) {
  const badge = el['provider-badge'];
  if (!badge) return;
  if (!providerLabel) {
    badge.hidden = true;
    badge.textContent = '';
    return;
  }
  badge.textContent = `⚡ ${providerLabel}`;
  badge.hidden = false;
}

function presentBillFeedback(bill, { fromQueue = false, providerLabel = '', failedOver = false } = {}) {
  if (providerLabel) {
    updateProviderBadge(providerLabel);
  }
  const prefix = fromQueue ? `Synced #${bill.scan_sn}` : `#${bill.scan_sn}`;
  const viaText = providerLabel ? ` via ${providerLabel}${failedOver ? ' (failover)' : ''}` : '';
  const amtText = `Rs. ${(Number(bill.grand_total) || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

  if (bill.status === 'OK') {
    triggerOkFeedback();
    showTrafficBanner({
      variant: 'green',
      pill: 'OK',
      title: `${prefix} • ${bill.bill_type} • ${amtText}${viaText}`,
      subtitle: `${bill.party_name || 'Party'} ${bill.party_pan ? `(${bill.party_pan})` : ''}`.trim(),
      actionLabel: 'Edit',
      billId: bill.id,
      autoHideMs: 2800,
    });
    return;
  }

  if (bill.status === 'CHECK') {
    triggerWarningFeedback('amber');
    showTrafficBanner({
      variant: 'amber',
      pill: 'CHECK',
      title: `${prefix} • ${bill.bill_type} • ${amtText}${viaText}`,
      subtitle: bill.remarks || 'Needs quick verification',
      actionLabel: 'Fix',
      billId: bill.id,
      autoHideMs: 0,
    });
    // Pop up inline-editable card immediately for live captures when drawer/settings are closed
    if (!fromQueue && el['settings-modal'].hidden && el['recent-drawer'].hidden) {
      openEditCard(bill.id);
    }
    return;
  }

  // Red: DUPLICATE or ESTIMATE
  triggerWarningFeedback('red');
  showTrafficBanner({
    variant: 'red',
    pill: bill.status,
    title: `${prefix} • ${bill.bill_type} • ${amtText}${viaText}`,
    subtitle: bill.remarks || (bill.status === 'DUPLICATE' ? 'Duplicate invoice detected' : 'Non-tax Estimate / Kacha slip'),
    actionLabel: 'Inspect',
    billId: bill.id,
    autoHideMs: 0,
  });
  if (!fromQueue && el['settings-modal'].hidden && el['recent-drawer'].hidden) {
    openEditCard(bill.id);
  }
}

async function refreshUI() {
  const [bills, queue, snInfo] = await Promise.all([
    db.getAllBills(),
    db.getOfflineQueue(),
    db.getCurrentScanSN(),
  ]);

  // Never keep base64 images hanging in UI state
  const safeQueue = queue.map((item) => ({
    id: item.id,
    scan_sn: item.scan_sn,
    mode: item.mode,
    size_kb: item.size_kb,
    attempts: item.attempts,
    last_error: item.last_error,
  }));

  state.bills = bills;
  state.queue = safeQueue;
  state.lastScanSN = snInfo.scan_sn;

  el['sn-chip-val'].textContent = snInfo.scan_sn;
  el['settings-sn-display'].textContent = `#${snInfo.scan_sn}`;

  const warningsCount = bills.filter((b) => b.status !== 'OK').length;
  el['count-scanned'].textContent = String(bills.length);
  el['count-queued'].textContent = String(safeQueue.length);
  el['count-warnings'].textContent = String(warningsCount);

  renderQueueList();
  renderBillsList();
}

function renderQueueList() {
  const count = state.queue.length;
  el['queue-section'].hidden = count === 0;
  el['btn-retry-queue'].hidden = count === 0;
  el['queue-section-count'].textContent = String(count);

  if (count === 0) {
    el['queue-list'].innerHTML = '';
    return;
  }

  el['queue-list'].innerHTML = state.queue
    .map(
      (item) => `
      <li class="queue-row">
        <span><strong>#${escapeHtml(item.scan_sn)}</strong> (${escapeHtml(item.mode)}) • ${item.size_kb} KB</span>
        <span>${item.attempts > 0 ? `Retry #${item.attempts}` : 'Pending'}</span>
      </li>`
    )
    .join('');
}

function renderBillsList() {
  const filtered = [...state.bills]
    .reverse()
    .filter((bill) => {
      if (state.drawerFilter === 'WARNINGS') return bill.status !== 'OK';
      if (state.drawerFilter === 'PURCHASE') return bill.mode === MODES.PURCHASE;
      if (state.drawerFilter === 'SALES') return bill.mode === MODES.SALES;
      return true;
    });

  el['bills-empty'].hidden = filtered.length > 0;
  el['bills-list'].innerHTML = filtered
    .map((bill) => {
      const sevClass =
        bill.severity === 'red' ? 'is-red' : bill.severity === 'amber' ? 'is-amber' : 'is-green';
      const amt = (Number(bill.grand_total) || 0).toLocaleString('en-IN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      const partyLine = [bill.party_name || 'Unknown Party', bill.party_pan ? `PAN: ${bill.party_pan}` : '']
        .filter(Boolean)
        .join(' • ');
      const metaLine = [
        bill.mode,
        bill.bill_type,
        bill.invoice_no ? `Inv #${bill.invoice_no}` : '',
        bill.date_bs || '',
        bill.annex_13_flag === 'YES' ? 'Annex 13' : '',
      ]
        .filter(Boolean)
        .join(' · ');

      return `
        <li class="bill-row ${sevClass}" data-id="${bill.id}">
          <div class="bill-row-top">
            <div class="bill-row-id">
              <span>#${escapeHtml(bill.scan_sn)}</span>
              <span class="status-pill ${sevClass}">${escapeHtml(bill.status)}</span>
            </div>
            <span class="bill-row-amt">Rs. ${escapeHtml(amt)}</span>
          </div>
          <div class="bill-row-mid">${escapeHtml(partyLine)}</div>
          ${bill.remarks ? `<div class="bill-row-remarks">${escapeHtml(bill.remarks)}</div>` : ''}
          <div class="bill-row-meta">
            <span>${escapeHtml(metaLine)}</span>
            <div class="bill-row-actions">
              <button type="button" class="btn-chip" data-action="edit" data-id="${bill.id}">Edit</button>
              <button type="button" class="btn-chip is-danger" data-action="delete" data-id="${bill.id}">Delete</button>
            </div>
          </div>
        </li>`;
    })
    .join('');
}

function updateLiveEditMath() {
  const exempt = engine.parseNepaliAmount(el['edit-exempt'].value).value;
  const taxable = engine.parseNepaliAmount(el['edit-taxable'].value).value;
  const vat = engine.parseNepaliAmount(el['edit-vat'].value).value;
  const grand = engine.parseNepaliAmount(el['edit-grand'].value).value;
  const billType = el['edit-bill-type'].value;
  const pan = engine.normalizePAN(el['edit-party-pan'].value);

  const hint = el['edit-live-math'];
  if (billType === 'ESTIMATE') {
    hint.className = 'edit-live-math';
    hint.textContent = 'Non-tax Estimate / Kacha slip (excluded from tax register).';
    return;
  }

  const sum = engine.round2(exempt + taxable + vat);
  const diff = engine.round2(sum - grand);
  const panOk = engine.isValidPAN(pan);

  if (Math.abs(diff) <= 1 && (billType === 'ABBR_VAT' ? !pan || panOk : panOk)) {
    hint.className = 'edit-live-math is-ok';
    hint.textContent = `✓ Math reconciled (${sum.toFixed(2)}) • ${panOk ? `PAN ${pan}` : 'No PAN required'}`;
  } else {
    const parts = [];
    if (Math.abs(diff) > 1) {
      parts.push(`Sum ${sum.toFixed(2)} vs Grand ${grand.toFixed(2)} (diff ${diff >= 0 ? '+' : ''}${diff.toFixed(2)})`);
    }
    if (!panOk && billType !== 'ABBR_VAT') {
      parts.push(`PAN must be 9 digits (now ${pan.length})`);
    }
    hint.className = 'edit-live-math is-bad';
    hint.textContent = parts.join(' • ');
  }
}

async function openEditCard(billId) {
  const bill = await db.getBillById(billId);
  if (!bill) return;

  state.editingBillId = bill.id;
  el['edit-sn'].textContent = bill.scan_sn;
  const pill = el['edit-status-pill'];
  pill.textContent = bill.status;
  pill.className = `status-pill ${bill.severity === 'red' ? 'is-red' : bill.severity === 'amber' ? 'is-amber' : 'is-green'}`;

  el['edit-card'].className = `edit-card ${bill.severity === 'red' ? 'is-red' : bill.severity === 'green' ? 'is-green' : ''}`;
  el['edit-remarks'].textContent = bill.remarks || 'Review or adjust any extracted value.';
  el['edit-remarks'].hidden = false;

  el['edit-bill-type'].value = bill.bill_type;
  el['edit-date-bs'].value = bill.date_bs || '';
  el['edit-invoice-no'].value = bill.invoice_no || '';
  el['edit-party-pan'].value = bill.party_pan || '';
  el['edit-party-name'].value = bill.party_name || '';
  el['edit-exempt'].value = bill.exempt_amount ? String(bill.exempt_amount) : '0';
  el['edit-taxable'].value = bill.taxable_amount ? String(bill.taxable_amount) : '0';
  el['edit-vat'].value = bill.vat_amount ? String(bill.vat_amount) : '0';
  el['edit-grand'].value = bill.grand_total ? String(bill.grand_total) : '0';

  updateLiveEditMath();
  el['edit-card'].hidden = false;
}

function closeEditCard() {
  state.editingBillId = null;
  el['edit-card'].hidden = true;
}

async function handleSaveEdit(event) {
  event.preventDefault();
  if (state.editingBillId == null) return;

  const existing = await db.getBillById(state.editingBillId);
  if (!existing) {
    closeEditCard();
    return;
  }

  const rawEdited = {
    bill_type: el['edit-bill-type'].value,
    date_bs: el['edit-date-bs'].value,
    invoice_no: el['edit-invoice-no'].value,
    party_name: el['edit-party-name'].value,
    party_pan: el['edit-party-pan'].value,
    exempt_amount: el['edit-exempt'].value,
    taxable_amount: el['edit-taxable'].value,
    discount: existing.discount || 0,
    vat_amount: el['edit-vat'].value,
    grand_total: el['edit-grand'].value,
  };

  const draft = engine.validateAndBuildBill(rawEdited, {
    id: existing.id,
    scan_sn: existing.scan_sn,
    scan_sn_num: existing.scan_sn_num,
    mode: existing.mode,
    created_at: existing.created_at,
  });

  const dupKey = engine.makeInvoicePanKey(draft.invoice_no, draft.party_pan);
  const dup = dupKey ? await db.findDuplicateByInvoicePan(dupKey, existing.id) : null;
  const finalBill = dup
    ? engine.validateAndBuildBill(rawEdited, {
        id: existing.id,
        scan_sn: existing.scan_sn,
        scan_sn_num: existing.scan_sn_num,
        mode: existing.mode,
        created_at: existing.created_at,
        existingDuplicate: dup,
      })
    : draft;

  await db.updateBill(finalBill);
  closeEditCard();
  await refreshUI();
  presentBillFeedback(finalBill, { fromQueue: false });
}

function openDrawer() {
  closeEditCard();
  closeSettings();
  el['drawer-backdrop'].hidden = false;
  el['recent-drawer'].hidden = false;
  el['btn-drawer-toggle'].setAttribute('aria-expanded', 'true');
  refreshUI();
}

function closeDrawer() {
  el['drawer-backdrop'].hidden = true;
  el['recent-drawer'].hidden = true;
  el['btn-drawer-toggle'].setAttribute('aria-expanded', 'false');
}

function getProviderPillMeta(provider) {
  const cdMs = ocrRouter.getProviderCooldownRemainingMs(provider.id);
  if (!provider.enabled) {
    return { cls: 'is-off', text: 'Off' };
  }
  if (cdMs > 0) {
    return { cls: 'is-cooldown', text: `${Math.ceil(cdMs / 1000)}s` };
  }
  if (isProviderConfigured(provider)) {
    return { cls: 'is-ready', text: 'Ready' };
  }
  return { cls: '', text: 'No key' };
}

function setProviderDiag(providerId, text, tone = 'info') {
  const card = el['provider-vault-list'].querySelector(
    `.provider-card[data-provider-id="${providerId}"]`
  );
  if (!card) return;
  const diagEl = card.querySelector('[data-role="diag-msg"]');
  if (!diagEl) return;
  if (!text) {
    diagEl.hidden = true;
    diagEl.textContent = '';
    diagEl.className = 'provider-diag';
    return;
  }
  diagEl.textContent = text;
  diagEl.className = `provider-diag is-${tone}`;
  diagEl.hidden = false;
}

function getProviderModelOptions(provider) {
  const fetched = state.fetchedModelsByProvider.get(provider.id) || [];
  const defaults = Array.isArray(provider.modelOptions) ? provider.modelOptions : [];
  const current = provider.model ? [provider.model] : [];
  return Array.from(new Set([...current, ...fetched, ...defaults].filter(Boolean)));
}

function renderProviderDatalist(providerId, options) {
  const listEl = document.getElementById(`models-list-${providerId}`);
  if (!listEl) return;
  listEl.innerHTML = options.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
}

function renderProviderVault() {
  const container = el['provider-vault-list'];
  const providers = getProviderConfigs();

  container.innerHTML = providers
    .map((p, idx) => {
      const pill = getProviderPillMeta(p);
      const isOpen = idx === 0;
      const listId = `models-list-${escapeHtml(p.id)}`;
      const modelOptions = getProviderModelOptions(p);
      const placeholder =
        p.id === 'custom'
          ? 'e.g., llama3.2-vision'
          : p.modelOptions && p.modelOptions[0]
          ? p.modelOptions[0]
          : p.model || 'Model ID';

      const endpointField =
        p.id === 'custom'
          ? `
            <label class="field">
              <span>Base URL / Endpoint</span>
              <input data-field="endpoint" type="url" value="${escapeHtml(p.endpoint)}" placeholder="http://localhost:11434/v1/chat/completions" autocomplete="off" spellcheck="false" />
            </label>`
          : '';

      return `
        <details class="provider-card" data-provider-id="${escapeHtml(p.id)}"${isOpen ? ' open' : ''}>
          <summary class="provider-summary">
            <span class="provider-rank">${idx + 1}</span>
            <span class="provider-name-wrap">
              <span class="provider-name">${escapeHtml(p.name)}</span>
              <span class="provider-model-preview">${escapeHtml(p.model || 'Set endpoint & model')}</span>
            </span>
            <span class="provider-pill ${pill.cls}" data-role="status-pill">${escapeHtml(pill.text)}</span>
            <label class="provider-switch" title="Enable/disable ${escapeHtml(p.shortLabel)}">
              <input type="checkbox" data-field="enabled"${p.enabled ? ' checked' : ''} aria-label="Enable ${escapeHtml(p.name)}" />
              <span class="switch-track"></span>
            </label>
          </summary>
          <div class="provider-diag" data-role="diag-msg" hidden></div>
          <div class="provider-body">
            <p class="provider-help">${escapeHtml(p.help || '')}</p>
            ${endpointField}
            <label class="field">
              <span>Model</span>
              <div class="input-with-action">
                <input
                  data-field="model"
                  type="text"
                  list="${listId}"
                  value="${escapeHtml(p.model)}"
                  placeholder="${escapeHtml(placeholder)}"
                  autocomplete="off"
                  spellcheck="false"
                />
                <button type="button" class="btn-inline" data-role="fetch-models">Fetch Models</button>
              </div>
              <datalist id="${listId}">
                ${modelOptions.map((opt) => `<option value="${escapeHtml(opt)}"></option>`).join('')}
              </datalist>
            </label>
            <label class="field">
              <span>API Key${p.id === 'custom' ? ' (optional)' : ''}</span>
              <div class="input-with-action">
                <input
                  data-field="apiKey"
                  type="password"
                  autocomplete="off"
                  spellcheck="false"
                  value="${escapeHtml(p.apiKey)}"
                  placeholder="${escapeHtml(p.placeholder || 'API Key')}"
                />
                <button type="button" class="btn-inline" data-role="toggle-key">Show</button>
              </div>
            </label>
          </div>
        </details>`;
    })
    .join('');
}

function readSingleProviderDraft(card) {
  const id = card.dataset.providerId;
  const def = config.PROVIDER_DEFAULTS.find((d) => d.id === id) || {};
  const enabledEl = card.querySelector('[data-field="enabled"]');
  const modelEl = card.querySelector('[data-field="model"]');
  const keyEl = card.querySelector('[data-field="apiKey"]');
  const endpointEl = card.querySelector('[data-field="endpoint"]');
  return {
    id,
    adapter: def.adapter || 'openai',
    enabled: Boolean(enabledEl && enabledEl.checked),
    model: modelEl ? modelEl.value.trim() : '',
    apiKey: keyEl ? keyEl.value.trim() : '',
    endpoint: endpointEl ? endpointEl.value.trim() : def.endpoint || '',
  };
}

function readProviderVaultFromDOM() {
  const cards = el['provider-vault-list'].querySelectorAll('.provider-card');
  return Array.from(cards).map(readSingleProviderDraft);
}

function openSettings() {
  closeEditCard();
  closeDrawer();
  renderProviderVault();
  el['test-keys-summary'].hidden = true;
  el['test-keys-summary'].textContent = '';

  resetClearArm();
  updateConnectivityUI();
  el['settings-sn-display'].textContent = `#${state.lastScanSN}`;
  if (el['settings-build-version']) {
    el['settings-build-version'].textContent = `Build ${APP_VERSION} · ${APP_BUILD_TIME}`;
  }
  el['settings-backdrop'].hidden = false;
  el['settings-modal'].hidden = false;
}

function closeSettings() {
  resetClearArm();
  el['settings-backdrop'].hidden = true;
  el['settings-modal'].hidden = true;
}

function resetClearArm() {
  state.clearArmed = false;
  clearTimeout(state.clearConfirmTimer);
  el['btn-clear-session'].classList.remove('is-armed');
  el['btn-clear-session'].textContent = 'Clear Session Data';
}

let camera = null;
let queueDrainer = null;

async function handleScanCapture() {
  unlockFeedback();
  if (state.isCapturing) return;
  if (!el['edit-card'].hidden || !el['recent-drawer'].hidden || !el['settings-modal'].hidden) {
    return;
  }

  if (!camera || !camera.isActive()) {
    showToast('Camera is not ready yet. Tap Retry Camera.');
    return;
  }

  state.isCapturing = true;
  el['btn-capture'].classList.add('is-busy');
  el['capture-label'].textContent = 'SCANNING…';
  triggerCaptureFeedback();
  flashShutter();

  let frameContainer = null;
  try {
    frameContainer = imagePipeline.captureCompressedFrame(el['camera-video']);
    await processCapturedFrame({
      frameContainer,
      mode: state.mode,
      queueDrainer,
      onAllocated: ({ scan_sn }) => {
        el['sn-chip-val'].textContent = scan_sn;
        state.lastScanSN = scan_sn;
      },
      onBillCommitted: async (bill, meta) => {
        await refreshUI();
        presentBillFeedback(bill, meta || { fromQueue: false });
      },
      onQueued: async ({ scan_sn, reason }) => {
        await refreshUI();
        showTrafficBanner({
          variant: 'blue',
          pill: 'QUEUED',
          title: `#${scan_sn} saved to offline queue`,
          subtitle: reason,
          autoHideMs: 3200,
        });
      },
    });
  } catch (err) {
    showToast(err && err.message ? err.message : 'Scan failed. Please try again.', 3000);
  } finally {
    // Guaranteed strict RAM hygiene even on unexpected throw
    if (frameContainer) {
      frameContainer.base64 = null;
      frameContainer = null;
    }
    state.isCapturing = false;
    el['btn-capture'].classList.remove('is-busy');
    el['capture-label'].textContent = 'TAP TO SCAN';
  }
}

async function handleFileUpload(event) {
  unlockFeedback();
  const input = event.target;
  const file = input && input.files && input.files[0];
  if (!file) return;

  if (state.isCapturing) {
    input.value = '';
    return;
  }

  state.isCapturing = true;
  el['btn-capture'].classList.add('is-busy');
  el['capture-label'].textContent = 'PROCESSING…';
  triggerCaptureFeedback();

  let frameContainer = null;
  try {
    frameContainer = await imagePipeline.compressImageFile(file);
    await processCapturedFrame({
      frameContainer,
      mode: state.mode,
      queueDrainer,
      onAllocated: ({ scan_sn }) => {
        el['sn-chip-val'].textContent = scan_sn;
        state.lastScanSN = scan_sn;
      },
      onBillCommitted: async (bill, meta) => {
        await refreshUI();
        presentBillFeedback(bill, meta || { fromQueue: false });
      },
      onQueued: async ({ scan_sn, reason }) => {
        await refreshUI();
        showTrafficBanner({
          variant: 'blue',
          pill: 'QUEUED',
          title: `#${scan_sn} photo queued (${frameContainer ? frameContainer.sizeKb : 0} KB)`,
          subtitle: reason,
          autoHideMs: 3200,
        });
      },
    });
  } catch (err) {
    showToast(err && err.message ? err.message : 'Unable to process image file.', 3200);
  } finally {
    if (frameContainer) {
      frameContainer.base64 = null;
      frameContainer = null;
    }
    if (input) {
      input.value = '';
    }
    state.isCapturing = false;
    el['btn-capture'].classList.remove('is-busy');
    el['capture-label'].textContent = 'TAP TO SCAN';
  }
}

async function handleRunTestSuite() {
  unlockFeedback();
  const btn = el['btn-run-test-suite'];
  btn.disabled = true;
  try {
    closeSettings();
    const { mathMismatchBill, summary } = await testSimulator.runTestSuite({
      mode: state.mode,
    });
    await refreshUI();
    triggerWarningFeedback('amber');
    showTrafficBanner({
      variant: 'amber',
      pill: 'SIMULATED',
      title: `Test Suite: ${summary.total} ${state.mode} bills added`,
      subtitle: `${summary.okCount} OK · ${summary.checkCount} Check · ${summary.redCount} Red (Dup/Estimate). Fix Bill #${mathMismatchBill ? mathMismatchBill.scan_sn : ''}.`,
      actionLabel: mathMismatchBill ? 'Fix #4' : null,
      billId: mathMismatchBill ? mathMismatchBill.id : null,
      autoHideMs: 0,
    });
    if (mathMismatchBill) {
      openEditCard(mathMismatchBill.id);
    }
  } catch (err) {
    showToast(err && err.message ? err.message : 'Test suite failed.', 3200);
  } finally {
    btn.disabled = false;
  }
}

function handleExport() {
  unlockFeedback();
  try {
    const modeBills = state.bills.filter((b) => b.mode === state.mode);
    const { filename, counts } = exporter.exportBillsToExcel(state.bills, state.mode);
    if (modeBills.length === 0) {
      showToast(`Exported blank template: ${filename}`, 3000);
    } else {
      showToast(`Exported ${counts.total} ${state.mode} bills → ${filename}`, 3200);
    }
  } catch (err) {
    showToast(err && err.message ? err.message : 'Excel export failed', 3400);
  }
}

function bindEvents() {
  // Mode toggle
  el['btn-mode-purchase'].addEventListener('click', () => {
    unlockFeedback();
    state.mode = setActiveMode(MODES.PURCHASE);
    renderModeToggle();
  });
  el['btn-mode-sales'].addEventListener('click', () => {
    unlockFeedback();
    state.mode = setActiveMode(MODES.SALES);
    renderModeToggle();
  });

  // Settings modal & Multi-Provider Key Vault interactions
  el['btn-settings'].addEventListener('click', () => {
    unlockFeedback();
    openSettings();
  });
  el['btn-settings-close'].addEventListener('click', closeSettings);
  el['settings-backdrop'].addEventListener('click', closeSettings);

  // Prevent clicking the enable/disable switch from collapsing/expanding the card
  el['provider-vault-list'].addEventListener('click', async (event) => {
    if (event.target.closest('.provider-switch')) {
      event.stopPropagation();
      return;
    }

    const toggleBtn = event.target.closest('button[data-role="toggle-key"]');
    if (toggleBtn) {
      const input = toggleBtn.parentElement.querySelector('input[data-field="apiKey"]');
      if (input) {
        const isHidden = input.type === 'password';
        input.type = isHidden ? 'text' : 'password';
        toggleBtn.textContent = isHidden ? 'Hide' : 'Show';
      }
      return;
    }

    const fetchBtn = event.target.closest('button[data-role="fetch-models"]');
    if (fetchBtn) {
      const card = fetchBtn.closest('.provider-card');
      if (!card) return;
      const draft = readSingleProviderDraft(card);
      fetchBtn.disabled = true;
      fetchBtn.textContent = '…';
      setProviderDiag(draft.id, 'Fetching available models…', 'info');
      try {
        const res = await ocrRouter.fetchProviderModels(draft);
        if (res.ok && res.models.length > 0) {
          state.fetchedModelsByProvider.set(draft.id, res.models);
          const merged = Array.from(new Set([...(draft.model ? [draft.model] : []), ...res.models]));
          renderProviderDatalist(draft.id, merged);
          const modelInput = card.querySelector('[data-field="model"]');
          if (modelInput && !modelInput.value.trim()) {
            modelInput.value = res.models[0];
            const preview = card.querySelector('.provider-model-preview');
            if (preview) preview.textContent = res.models[0];
          }
          setProviderDiag(draft.id, `${res.message} — type or pick from Model dropdown`, 'ok');
        } else if (res.ok) {
          setProviderDiag(draft.id, 'Connected, but provider returned 0 models.', 'info');
        } else {
          setProviderDiag(draft.id, res.message, 'err');
        }
      } finally {
        fetchBtn.disabled = false;
        fetchBtn.textContent = 'Fetch Models';
      }
    }
  });

  el['provider-vault-list'].addEventListener('change', (event) => {
    const card = event.target.closest('.provider-card');
    if (!card) return;
    if (event.target.matches('[data-field="enabled"], [data-field="apiKey"], [data-field="model"], [data-field="endpoint"]')) {
      const id = card.dataset.providerId;
      const modelVal = (card.querySelector('[data-field="model"]')?.value || '').trim();
      const preview = card.querySelector('.provider-model-preview');
      if (preview) preview.textContent = modelVal || 'Set endpoint & model';
      const draft = {
        id,
        enabled: Boolean(card.querySelector('[data-field="enabled"]')?.checked),
        model: modelVal,
        apiKey: (card.querySelector('[data-field="apiKey"]')?.value || '').trim(),
        endpoint: (card.querySelector('[data-field="endpoint"]')?.value || '').trim(),
      };
      const pill = card.querySelector('[data-role="status-pill"]');
      if (pill) {
        const meta = getProviderPillMeta(draft);
        pill.className = `provider-pill ${meta.cls}`;
        pill.textContent = meta.text;
      }
    }
  });

  el['btn-save-settings'].addEventListener('click', () => {
    const saved = saveProviderConfigs(readProviderVaultFromDOM());
    const readyCount = saved.filter((p) => p.enabled && isProviderConfigured(p)).length;
    closeSettings();
    showToast(
      readyCount > 0
        ? `Saved ${readyCount} active OCR provider${readyCount > 1 ? 's' : ''}. Syncing queue…`
        : 'Settings saved (no active OCR providers).'
    );
    if (readyCount > 0 && queueDrainer) {
      queueDrainer.triggerDrainNow();
    }
  });

  el['btn-test-keys'].addEventListener('click', async () => {
    const btn = el['btn-test-keys'];
    const summaryEl = el['test-keys-summary'];
    const saved = saveProviderConfigs(readProviderVaultFromDOM());
    const targets = saved.filter((p) => isProviderConfigured(p));

    if (!targets.length) {
      summaryEl.hidden = false;
      summaryEl.textContent = 'Add at least one API key (or Custom URL + model) to test.';
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Testing…';
    summaryEl.hidden = false;
    summaryEl.textContent = `Pinging ${targets.length} configured provider${targets.length > 1 ? 's' : ''}…`;

    for (const p of targets) {
      const pill = el['provider-vault-list'].querySelector(
        `.provider-card[data-provider-id="${p.id}"] [data-role="status-pill"]`
      );
      if (pill) {
        pill.className = 'provider-pill is-ready';
        pill.textContent = '…';
      }
      setProviderDiag(p.id, 'Testing key…', 'info');
    }

    try {
      const results = await Promise.all(targets.map((p) => ocrRouter.testProviderKey(p)));
      let okCount = 0;
      for (const r of results) {
        const pill = el['provider-vault-list'].querySelector(
          `.provider-card[data-provider-id="${r.id}"] [data-role="status-pill"]`
        );
        if (r.ok) {
          okCount += 1;
          if (pill) {
            pill.className = 'provider-pill is-ok';
            pill.textContent = `✓ ${r.latencyMs}ms`;
          }
          setProviderDiag(r.id, r.message, 'ok');
        } else {
          if (pill) {
            pill.className = 'provider-pill is-err';
            pill.textContent = r.status ? `✕ ${r.status}` : '✕ Error';
            pill.title = r.message || 'Check key/endpoint';
          }
          setProviderDiag(r.id, r.message || 'Request failed', 'err');
        }
      }
      summaryEl.textContent = `${okCount}/${results.length} providers verified OK`;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Test Keys';
    }
  });

  el['btn-run-test-suite'].addEventListener('click', handleRunTestSuite);

  el['btn-clear-session'].addEventListener('click', async () => {
    if (!state.clearArmed) {
      state.clearArmed = true;
      el['btn-clear-session'].classList.add('is-armed');
      el['btn-clear-session'].textContent = 'Tap Again to Confirm Clear';
      clearTimeout(state.clearConfirmTimer);
      state.clearConfirmTimer = setTimeout(resetClearArm, 4000);
      return;
    }
    await db.clearSessionData();
    resetClearArm();
    hideTrafficBanner();
    updateProviderBadge('');
    closeSettings();
    await refreshUI();
    showToast('Session cleared. Scan SN reset to 0001.');
  });

  // Viewfinder tap-anywhere capture (ignoring HUD & upload controls)
  el['viewfinder'].addEventListener('click', (event) => {
    if (
      event.target.closest('#traffic-banner') ||
      event.target.closest('#btn-torch') ||
      event.target.closest('#camera-fallback') ||
      event.target.closest('#btn-capture') ||
      event.target.closest('#btn-upload-bill') ||
      event.target.closest('#file-upload-input')
    ) {
      return;
    }
    handleScanCapture();
  });
  el['viewfinder'].addEventListener('keydown', (event) => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target === el['viewfinder']) {
      event.preventDefault();
      handleScanCapture();
    }
  });
  el['btn-capture'].addEventListener('click', (event) => {
    event.stopPropagation();
    handleScanCapture();
  });
  el['btn-upload-bill'].addEventListener('click', (event) => {
    event.stopPropagation();
    unlockFeedback();
    el['file-upload-input'].click();
  });
  el['file-upload-input'].addEventListener('change', handleFileUpload);

  el['btn-retry-camera'].addEventListener('click', (event) => {
    event.stopPropagation();
    if (camera) camera.start();
  });

  el['btn-torch'].addEventListener('click', async (event) => {
    event.stopPropagation();
    if (!camera) return;
    const isOn = await camera.toggleTorch();
    el['btn-torch'].classList.toggle('is-on', isOn);
    el['btn-torch'].setAttribute('aria-pressed', String(isOn));
  });

  // Traffic-light banner
  el['tb-close'].addEventListener('click', hideTrafficBanner);
  el['tb-action'].addEventListener('click', () => {
    if (state.lastBannerBillId != null) {
      openEditCard(state.lastBannerBillId);
    }
  });

  // Bottom bar
  el['btn-drawer-toggle'].addEventListener('click', () => {
    if (el['recent-drawer'].hidden) openDrawer();
    else closeDrawer();
  });
  el['btn-export'].addEventListener('click', handleExport);

  // Recent bills drawer
  el['btn-drawer-close'].addEventListener('click', closeDrawer);
  el['drawer-backdrop'].addEventListener('click', closeDrawer);
  el['btn-retry-queue'].addEventListener('click', () => {
    if (!navigator.onLine) {
      showToast('Device is offline — will sync automatically online.');
      return;
    }
    if (!hasAnyConfiguredProvider()) {
      openSettings();
      showToast('Add an OCR provider key to sync queued bills.');
      return;
    }
    queueDrainer.triggerDrainNow();
  });

  document.querySelectorAll('.filter-pills .pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.drawerFilter = btn.dataset.filter || 'ALL';
      document.querySelectorAll('.filter-pills .pill').forEach((b) => {
        b.classList.toggle('is-active', b === btn);
      });
      renderBillsList();
    });
  });

  el['bills-list'].addEventListener('click', async (event) => {
    const actionBtn = event.target.closest('button[data-action]');
    if (!actionBtn) return;
    const id = Number(actionBtn.dataset.id);
    if (!Number.isFinite(id)) return;

    if (actionBtn.dataset.action === 'edit') {
      closeDrawer();
      openEditCard(id);
    } else if (actionBtn.dataset.action === 'delete') {
      await db.deleteBill(id);
      await refreshUI();
      showToast('Bill deleted.');
    }
  });

  // Inline Edit Card
  el['edit-form'].addEventListener('submit', handleSaveEdit);
  el['edit-form'].addEventListener('input', updateLiveEditMath);
  el['edit-form'].addEventListener('change', updateLiveEditMath);
  el['btn-edit-close'].addEventListener('click', closeEditCard);
  el['btn-edit-keep'].addEventListener('click', closeEditCard);
  el['btn-edit-delete'].addEventListener('click', async () => {
    if (state.editingBillId == null) return;
    await db.deleteBill(state.editingBillId);
    closeEditCard();
    await refreshUI();
    showToast('Bill deleted.');
  });

  // Online/offline listeners
  window.addEventListener('online', () => {
    updateConnectivityUI();
    showToast('Back online — draining queue…');
  });
  window.addEventListener('offline', () => {
    updateConnectivityUI();
    showToast('Offline mode — scans queue safely locally.');
  });
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    if (navigator.onLine) {
      reg.update().catch(() => {});
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        reg.update().catch(() => {});
      }
    });
  } catch (err) {
    console.error('Service Worker registration failed:', err);
  }
}

async function bootstrap() {
  cacheElements();
  renderModeToggle();
  updateConnectivityUI();
  bindEvents();

  await db.openDB();
  await refreshUI();

  queueDrainer = new QueueDrainer({
    onBillCommitted: async (bill, meta) => {
      await refreshUI();
      presentBillFeedback(bill, meta);
    },
    onQueueChanged: () => {
      refreshUI();
    },
    onStatusChange: (status) => {
      if (status.state === 'syncing') {
        el['sync-badge'].textContent = `Syncing #${status.scan_sn}…`;
        el['sync-badge'].hidden = false;
      } else {
        el['sync-badge'].hidden = true;
        if (status.state === 'error' && status.isAuthError) {
          showToast('OCR provider key error — check Settings.', 3600);
        }
      }
    },
  });
  queueDrainer.start();

  camera = new CameraController(el['camera-video'], {
    onStateChange: ({ state: camState, message }) => {
      if (camState === 'live') {
        el['camera-fallback'].hidden = true;
      } else {
        el['camera-fallback-msg'].textContent = message || 'Starting rear camera…';
        el['camera-fallback'].hidden = false;
      }
    },
    onTorchSupport: (supported) => {
      el['btn-torch'].hidden = !supported;
    },
  });
  camera.attachLifecycle();
  camera.start();

  await registerServiceWorker();

  // Expose clean diagnostic namespace for automated verification
  window.__NBS__ = {
    config,
    db,
    engine,
    imagePipeline,
    exporter,
    geminiClient,
    ocrRouter,
    testSimulator,
    queueManager: { queueDrainer, processCapturedFrame },
    refreshUI,
    openEditCard,
    openDrawer,
    openSettings,
    closeSettings,
    closeDrawer,
    closeEditCard,
    getState: () => ({
      mode: state.mode,
      scannedCount: state.bills.length,
      queuedCount: state.queue.length,
      lastScanSN: state.lastScanSN,
    }),
  };
}

document.addEventListener('DOMContentLoaded', bootstrap);
