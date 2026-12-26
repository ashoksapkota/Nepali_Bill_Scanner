import * as db from './db.js';
import { makeInvoicePanKey, validateAndBuildBill } from './accounting-engine.js';
import { MODES } from './config.js';

/**
 * 6 realistic Nepali sample OCR payloads matching the exact Gemini responseSchema.
 * Designed to verify every traffic-light audit branch without camera or API key:
 *  1. Valid VAT Bill (Green OK + Annex 13 YES)
 *  2. Valid PAN Bill with Nepali Devanagari digits (Green OK)
 *  3. Abbreviated VAT Bill over Rs. 10,000 (Amber CHECK)
 *  4. VAT Bill with Rs. 50 handwritten math mismatch (Amber CHECK — opens inline editor)
 *  5. Duplicate of Bill #1 (Red DUPLICATE)
 *  6. Handwritten Estimate / Kacha slip with no PAN (Red ESTIMATE / NON_TAX)
 */
export const SAMPLE_TEST_BILLS = Object.freeze([
  {
    label: 'Valid VAT Bill (Annex 13)',
    payload: {
      bill_type: 'VAT',
      date_bs: '2083-09-08',
      invoice_no: 'VAT-2083-101',
      party_name: 'Himalayan Traders Pvt. Ltd.',
      party_pan: '301456789',
      exempt_amount: '0',
      taxable_amount: '100000',
      discount: '0',
      vat_amount: '13000',
      grand_total: '113000',
    },
  },
  {
    label: 'Valid PAN Bill (Devanagari digits)',
    payload: {
      bill_type: 'PAN',
      date_bs: '२०८३/०९/१०',
      invoice_no: 'प्यान-०४५',
      party_name: 'Lumbini Stationery House',
      party_pan: '३०२९८७६५४',
      exempt_amount: 'रु. ४,५००/-',
      taxable_amount: '०',
      discount: '०',
      vat_amount: '०',
      grand_total: 'रु. ४,५००/-',
    },
  },
  {
    label: 'Abbreviated VAT > Rs. 10,000',
    payload: {
      bill_type: 'ABBR_VAT',
      date_bs: '2083-09-11',
      invoice_no: 'POS-8821',
      party_name: 'Bhat-Bhateni Retail Mart',
      party_pan: '300112233',
      exempt_amount: '',
      taxable_amount: '',
      discount: '0',
      vat_amount: '',
      grand_total: '12430',
    },
  },
  {
    label: 'VAT Bill (Rs. 50 math mismatch)',
    payload: {
      bill_type: 'VAT',
      date_bs: '2083-09-12',
      invoice_no: 'VAT-409',
      party_name: 'Pashupati Hardware & Suppliers',
      party_pan: '304567890',
      exempt_amount: '0',
      taxable_amount: '10000',
      discount: '0',
      vat_amount: '1300',
      grand_total: '11350',
    },
  },
  {
    label: 'Duplicate of Bill #1',
    payload: {
      bill_type: 'VAT',
      date_bs: '2083-09-08',
      invoice_no: 'VAT-2083-101',
      party_name: 'Himalayan Traders Pvt. Ltd.',
      party_pan: '301456789',
      exempt_amount: '0',
      taxable_amount: '100000',
      discount: '0',
      vat_amount: '13000',
      grand_total: '113000',
    },
  },
  {
    label: 'Handwritten Estimate / Kacha slip',
    payload: {
      bill_type: 'ESTIMATE',
      date_bs: '2083-09-12',
      invoice_no: 'K-19',
      party_name: 'Local Tea & Snacks Slip',
      party_pan: '',
      exempt_amount: '',
      taxable_amount: '',
      discount: '',
      vat_amount: '',
      grand_total: '1850',
    },
  },
]);

/**
 * Injects the 6 mock OCR responses sequentially through the exact production
 * Scan_SN allocator, deterministic validation engine, duplicate checker, and IndexedDB store.
 */
export async function runTestSuite({ mode = MODES.PURCHASE, onBillAdded } = {}) {
  const activeMode = mode === MODES.SALES ? MODES.SALES : MODES.PURCHASE;
  const committedBills = [];
  let mathMismatchBill = null;

  for (let i = 0; i < SAMPLE_TEST_BILLS.length; i += 1) {
    const sample = SAMPLE_TEST_BILLS[i];
    const { scan_sn, scan_sn_num } = await db.allocateNextScanSN();

    const draft = validateAndBuildBill(sample.payload, {
      scan_sn,
      scan_sn_num,
      mode: activeMode,
    });

    const dupKey = makeInvoicePanKey(draft.invoice_no, draft.party_pan);
    const existingDuplicate = dupKey ? await db.findDuplicateByInvoicePan(dupKey) : null;

    const finalBill = existingDuplicate
      ? validateAndBuildBill(sample.payload, {
          scan_sn,
          scan_sn_num,
          mode: activeMode,
          existingDuplicate,
        })
      : draft;

    const saved = await db.addBill(finalBill);
    committedBills.push(saved);

    // Track sample #4 (Rs. 50 math mismatch) so UI opens its inline audit editor
    if (sample.payload.invoice_no === 'VAT-409') {
      mathMismatchBill = saved;
    }

    if (onBillAdded) {
      onBillAdded(saved, i);
    }
  }

  const okCount = committedBills.filter((b) => b.status === 'OK').length;
  const checkCount = committedBills.filter((b) => b.status === 'CHECK').length;
  const redCount = committedBills.filter((b) => b.severity === 'red').length;

  return {
    bills: committedBills,
    mathMismatchBill,
    summary: {
      total: committedBills.length,
      okCount,
      checkCount,
      redCount,
    },
  };
}
