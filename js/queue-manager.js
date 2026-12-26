import { QUEUE_CONFIG, hasAnyConfiguredProvider } from './config.js';
import {
  addBill,
  allocateNextScanSN,
  commitBillAndDeleteQueueItem,
  enqueueOfflineScan,
  findDuplicateByInvoicePan,
  getOfflineQueue,
  updateQueueItem,
} from './db.js';
import { makeInvoicePanKey, validateAndBuildBill } from './accounting-engine.js';
import { extractBillWithRouter } from './ocrRouter.js';

/**
 * Helper to validate raw Gemini JSON against current IndexedDB records (duplicate check).
 */
async function buildValidatedBill(rawData, { scan_sn, scan_sn_num, mode }) {
  // Run initial pass to normalize invoice_no and party_pan for canonical duplicate lookup
  const draft = validateAndBuildBill(rawData, { scan_sn, scan_sn_num, mode });
  const key = makeInvoicePanKey(draft.invoice_no, draft.party_pan);
  const existingDuplicate = key ? await findDuplicateByInvoicePan(key) : null;
  if (existingDuplicate) {
    return validateAndBuildBill(rawData, {
      scan_sn,
      scan_sn_num,
      mode,
      existingDuplicate,
    });
  }
  return draft;
}

/**
 * Background offline queue drainer with exponential backoff and strict Zero-Retention.
 * Deletes each image record from IndexedDB in the EXACT same transaction that commits
 * its extracted JSON row into the bills store.
 */
export class QueueDrainer {
  constructor({ onBillCommitted, onQueueChanged, onStatusChange } = {}) {
    this.onBillCommitted = onBillCommitted || (() => {});
    this.onQueueChanged = onQueueChanged || (() => {});
    this.onStatusChange = onStatusChange || (() => {});
    this.isDraining = false;
    this.timerId = null;
    this.backoffAttempt = 0;

    this._handleOnline = () => {
      this.backoffAttempt = 0;
      this.triggerDrainNow();
    };
    this._handleVisibility = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        this.triggerDrainNow();
      }
    };
  }

  start() {
    window.addEventListener('online', this._handleOnline);
    document.addEventListener('visibilitychange', this._handleVisibility);
    if (navigator.onLine) {
      this.scheduleDrain(800);
    }
  }

  stop() {
    window.removeEventListener('online', this._handleOnline);
    document.removeEventListener('visibilitychange', this._handleVisibility);
    this.clearTimer();
  }

  clearTimer() {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
  }

  scheduleDrain(delayMs) {
    this.clearTimer();
    this.timerId = setTimeout(() => {
      this.timerId = null;
      this.drain();
    }, Math.max(250, delayMs));
  }

  triggerDrainNow() {
    this.backoffAttempt = 0;
    this.clearTimer();
    return this.drain();
  }

  computeBackoffMs(attempt) {
    const base = QUEUE_CONFIG.INITIAL_BACKOFF_MS * Math.pow(2, Math.min(attempt, 6));
    const capped = Math.min(base, QUEUE_CONFIG.MAX_BACKOFF_MS);
    const jitter = Math.floor(Math.random() * 600);
    return capped + jitter;
  }

  async drain() {
    if (this.isDraining) return;
    if (!navigator.onLine) return;

    if (!hasAnyConfiguredProvider()) return;

    this.isDraining = true;
    try {
      const items = await getOfflineQueue();
      if (!items.length) {
        this.backoffAttempt = 0;
        return;
      }

      const now = Date.now();
      let earliestNextRetry = null;

      for (const item of items) {
        if (!navigator.onLine) break;

        if (item.next_retry_at && item.next_retry_at > now) {
          earliestNextRetry =
            earliestNextRetry == null
              ? item.next_retry_at
              : Math.min(earliestNextRetry, item.next_retry_at);
          // Null out unused reference in loop immediately
          item.image_base64 = null;
          continue;
        }

        let routerResult = null;
        try {
          this.onStatusChange({ state: 'syncing', scan_sn: item.scan_sn });
          routerResult = await extractBillWithRouter({
            base64Image: item.image_base64,
            mode: item.mode,
          });
        } catch (err) {
          // Null out in-memory copy before async DB write
          const nextAttempts = (Number(item.attempts) || 0) + 1;
          const waitMs =
            err && err.allOnCooldown && err.earliestCooldownMs > 0
              ? err.earliestCooldownMs + 500
              : this.computeBackoffMs(nextAttempts);
          const updatedItem = {
            ...item,
            attempts: nextAttempts,
            next_retry_at: Date.now() + waitMs,
            last_error: err && err.message ? String(err.message) : 'Retry scheduled',
          };
          item.image_base64 = null;
          await updateQueueItem(updatedItem);
          updatedItem.image_base64 = null;

          this.backoffAttempt = nextAttempts;
          this.onQueueChanged();

          if (err && err.allAuthFailed) {
            this.onStatusChange({
              state: 'error',
              message: err.message,
              isAuthError: true,
            });
            // Stop draining until user fixes API keys
            return;
          }

          earliestNextRetry =
            earliestNextRetry == null
              ? Date.now() + waitMs
              : Math.min(earliestNextRetry, Date.now() + waitMs);
          break;
        } finally {
          // Strict memory hygiene: clear base64 reference immediately after API call
          item.image_base64 = null;
        }

        // Validate deterministically & atomically commit bill + delete queued image
        const validatedBill = await buildValidatedBill(routerResult.data, {
          scan_sn: item.scan_sn,
          scan_sn_num: item.scan_sn_num,
          mode: item.mode,
        });
        const committed = await commitBillAndDeleteQueueItem(validatedBill, item.id);
        this.backoffAttempt = 0;
        await this.onBillCommitted(committed, {
          fromQueue: true,
          providerId: routerResult.providerId,
          providerLabel: routerResult.providerLabel,
          model: routerResult.model,
          failedOver: routerResult.failedOver,
        });
        this.onQueueChanged();
      }

      if (earliestNextRetry !== null && navigator.onLine) {
        this.scheduleDrain(earliestNextRetry - Date.now());
      } else {
        this.onStatusChange({ state: 'idle' });
      }
    } finally {
      this.isDraining = false;
    }
  }
}

/**
 * Processes a freshly captured RAM-only frame:
 * - Allocates monotonic Scan_SN
 * - If offline or no API key -> saves compressed JPEG to IndexedDB offline_queue
 * - If online -> calls Gemini directly from RAM and commits JSON to bills store
 * - In ALL paths, nulls `frameContainer.base64 = null` immediately after completion
 */
export async function processCapturedFrame({
  frameContainer,
  mode,
  queueDrainer,
  onAllocated,
  onBillCommitted,
  onQueued,
}) {
  const { scan_sn, scan_sn_num } = await allocateNextScanSN();
  if (onAllocated) {
    onAllocated({ scan_sn, scan_sn_num });
  }

  const sizeKb = frameContainer ? frameContainer.sizeKb : 0;

  const enqueueAndRelease = async (reason) => {
    const base64Copy = frameContainer.base64;
    try {
      const queued = await enqueueOfflineScan({
        scan_sn,
        scan_sn_num,
        mode,
        image_base64: base64Copy,
        size_kb: sizeKb,
        last_error: reason,
      });
      // Immediately clear image references
      queued.image_base64 = null;
      if (onQueued) {
        onQueued({ scan_sn, scan_sn_num, mode, reason, queuedId: queued.id });
      }
      return { queued: true, scan_sn, reason };
    } finally {
      if (frameContainer) {
        frameContainer.base64 = null;
      }
    }
  };

  if (!navigator.onLine) {
    return enqueueAndRelease('Offline — queued automatically');
  }
  if (!hasAnyConfiguredProvider()) {
    return enqueueAndRelease('No OCR providers configured — queued until keys are added');
  }

  let routerResult = null;
  let routerError = null;
  try {
    routerResult = await extractBillWithRouter({
      base64Image: frameContainer.base64,
      mode,
    });
  } catch (err) {
    routerError = err;
  }

  // Router succeeded — release RAM immediately!
  if (!routerError && routerResult && routerResult.data) {
    if (frameContainer) {
      frameContainer.base64 = null;
    }
    const validatedBill = await buildValidatedBill(routerResult.data, {
      scan_sn,
      scan_sn_num,
      mode,
    });
    const committed = await addBill(validatedBill);
    if (onBillCommitted) {
      await onBillCommitted(committed, {
        fromQueue: false,
        providerId: routerResult.providerId,
        providerLabel: routerResult.providerLabel,
        model: routerResult.model,
        failedOver: routerResult.failedOver,
      });
    }
    return {
      queued: false,
      bill: committed,
      providerId: routerResult.providerId,
      providerLabel: routerResult.providerLabel,
      failedOver: routerResult.failedOver,
    };
  }

  // All enabled providers failed or are on cooldown -> persist to offline_queue & release RAM
  const reason =
    routerError && routerError.message ? routerError.message : 'All providers failed — queued';
  const result = await enqueueAndRelease(reason);
  if (queueDrainer && navigator.onLine && !(routerError && routerError.allAuthFailed)) {
    const retryMs =
      routerError && routerError.earliestCooldownMs > 0
        ? routerError.earliestCooldownMs + 500
        : QUEUE_CONFIG.INITIAL_BACKOFF_MS;
    queueDrainer.scheduleDrain(retryMs);
  }
  return result;
}
