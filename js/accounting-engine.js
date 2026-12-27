import { BILL_TYPES, IRD, MODES } from './config.js';

const DEVANAGARI_DIGITS = {
  '०': '0',
  '१': '1',
  '२': '2',
  '३': '3',
  '४': '4',
  '५': '5',
  '६': '6',
  '७': '7',
  '८': '8',
  '९': '9',
};

const DEVANAGARI_RE = /[०-९]/g;
const VALID_BILL_TYPES = new Set(BILL_TYPES);

export function round2(num) {
  return Math.round((Number(num) + Number.EPSILON) * 100) / 100;
}

/**
 * Converts Devanagari numerals (०-९) to ASCII digits (0-9).
 */
export function devanagariToAscii(text) {
  if (text == null) return '';
  return String(text).replace(DEVANAGARI_RE, (ch) => DEVANAGARI_DIGITS[ch] || ch);
}

/**
 * Parses a Nepali/English monetary string safely.
 * Strips रु., रु, Rs., Rs, NRs., NPR, /-, commas, and whitespace.
 * Returns { value: number, isBlank: boolean }.
 */
export function parseNepaliAmount(val) {
  if (val == null) {
    return { value: 0, isBlank: true };
  }
  if (typeof val === 'number') {
    return Number.isFinite(val)
      ? { value: round2(val), isBlank: false }
      : { value: 0, isBlank: true };
  }

  let s = devanagariToAscii(String(val)).trim();
  if (!s || s === '-' || s === '--' || s.toLowerCase() === 'n/a' || s.toLowerCase() === 'nil') {
    return { value: 0, isBlank: true };
  }

  // Strip currency markers, slashes, commas, and spaces
  s = s
    .replace(/nrs\.?/gi, '')
    .replace(/npr\.?/gi, '')
    .replace(/rs\.?/gi, '')
    .replace(/रु\.?/g, '')
    .replace(/रू\.?/g, '')
    .replace(/\/-/g, '')
    .replace(/\/=/g, '')
    .replace(/,/g, '')
    .replace(/\s+/g, '')
    .replace(/[^\d.-]/g, '');

  if (!s || s === '-' || s === '.') {
    return { value: 0, isBlank: true };
  }

  const parsed = Number.parseFloat(s);
  if (!Number.isFinite(parsed)) {
    return { value: 0, isBlank: true };
  }
  return { value: round2(parsed), isBlank: false };
}

/**
 * Extracts ASCII digits only for PAN normalization.
 */
export function normalizePAN(val) {
  if (val == null) return '';
  return devanagariToAscii(String(val)).replace(/\D/g, '');
}

export function isValidPAN(pan) {
  return /^\d{9}$/.test(String(pan || ''));
}

/**
 * Normalizes a Bikram Sambat date string (e.g., २०८२/०८/१५ -> 2082-08-15).
 */
export function normalizeDateBS(val) {
  if (val == null) return '';
  return devanagariToAscii(String(val))
    .trim()
    .replace(/[/.]/g, '-')
    .replace(/\s+/g, '');
}

/**
 * Normalizes an invoice number while preserving alphanumeric prefixes.
 */
export function normalizeInvoiceNo(val) {
  if (val == null) return '';
  return devanagariToAscii(String(val)).trim().replace(/\s+/g, ' ');
}

/**
 * Builds canonical deduplication key `(Invoice_No + Party_PAN)`.
 * Returns empty string when either component is missing so blank bills never collide.
 */
export function makeInvoicePanKey(invoiceNo, partyPan) {
  const inv = String(invoiceNo || '').trim().toUpperCase();
  const pan = String(partyPan || '').trim();
  if (!inv || !pan) return '';
  return `${inv}::${pan}`;
}

function normalizeBillType(val) {
  const upper = String(val || '').trim().toUpperCase().replace(/\s+/g, '_');
  if (VALID_BILL_TYPES.has(upper)) {
    return upper;
  }
  if (upper.includes('ESTIM') || upper.includes('KACHA')) return 'ESTIMATE';
  if (upper.includes('CREDIT') || upper === 'CN') return 'CREDIT_NOTE';
  if (upper.includes('ABBR')) return 'ABBR_VAT';
  if (upper.includes('PAN')) return 'PAN';
  return 'VAT';
}

/**
 * Deterministic Nepal IRD Validation Engine.
 * Transforms raw model JSON (or inline user edits) into a validated audit row.
 *
 * Status precedence: DUPLICATE (red) > ESTIMATE (red) > CHECK (amber) > OK (green)
 */
export function validateAndBuildBill(rawData, context = {}) {
  const raw = rawData || {};
  const mode = context.mode === MODES.SALES ? MODES.SALES : MODES.PURCHASE;
  const billType = normalizeBillType(raw.bill_type);
  const dateBS = normalizeDateBS(raw.date_bs);
  const invoiceNo = normalizeInvoiceNo(raw.invoice_no);
  const partyName = devanagariToAscii(String(raw.party_name || '')).trim().replace(/\s+/g, ' ');
  const partyPAN = normalizePAN(raw.party_pan);

  const exemptParsed = parseNepaliAmount(raw.exempt_amount);
  const taxableParsed = parseNepaliAmount(raw.taxable_amount);
  const discountParsed = parseNepaliAmount(raw.discount);
  const vatParsed = parseNepaliAmount(raw.vat_amount);
  const grandParsed = parseNepaliAmount(raw.grand_total);

  let exemptAmount = exemptParsed.value;
  let taxableAmount = taxableParsed.value;
  const discount = discountParsed.value;
  let vatAmount = vatParsed.value;
  const grandTotal = grandParsed.value;

  const warnings = [];
  const notes = [];
  if (Array.isArray(context.extraWarnings)) {
    for (const w of context.extraWarnings) {
      const clean = String(w || '').trim();
      if (clean) warnings.push(clean);
    }
  }
  let isEstimate = false;

  if (billType === 'ESTIMATE') {
    isEstimate = true;
    notes.push('NON_TAX: Non-tax Estimate / Kacha slip');
    if (vatAmount > 0) {
      notes.push(`VAT shown on estimate (Rs. ${vatAmount.toFixed(2)})`);
    }
  } else if (billType === 'VAT' || billType === 'CREDIT_NOTE') {
    // 1. Strict 9-digit PAN check
    if (!partyPAN) {
      warnings.push('Missing 9-digit PAN');
    } else if (!isValidPAN(partyPAN)) {
      warnings.push(`Invalid PAN (${partyPAN.length} digits, need 9)`);
    }

    // 2. Grand total presence
    if (grandTotal <= 0) {
      warnings.push('Grand Total is 0 or unreadable');
    }

    // 3. Core tax math: |(exempt + taxable + vat) - grand_total| <= 1
    const computedSum = round2(exemptAmount + taxableAmount + vatAmount);
    const diff = round2(computedSum - grandTotal);
    if (grandTotal > 0 && Math.abs(diff) > IRD.MATH_TOLERANCE) {
      const discountedSum = round2(exemptAmount + taxableAmount - discount + vatAmount);
      if (discount > 0 && Math.abs(discountedSum - grandTotal) <= IRD.MATH_TOLERANCE) {
        warnings.push(
          `Math mismatch before discount (off by Rs. ${Math.abs(diff).toFixed(2)}; matches after Rs. ${discount.toFixed(2)} discount)`
        );
      } else {
        warnings.push(
          `Math mismatch: ${computedSum.toFixed(2)} vs Grand ${grandTotal.toFixed(2)} (diff ${diff >= 0 ? '+' : ''}${diff.toFixed(2)})`
        );
      }
    }

    // 4. VAT 13% sanity check when taxable > 0
    if (taxableAmount > 0) {
      const expectedVat = round2(taxableAmount * IRD.VAT_RATE);
      const vatDiff = Math.abs(vatAmount - expectedVat);
      if (vatDiff > IRD.VAT_CHECK_TOLERANCE) {
        warnings.push(
          `VAT check: printed ${vatAmount.toFixed(2)}, expected 13% = ${expectedVat.toFixed(2)}`
        );
      }
    }
  } else if (billType === 'ABBR_VAT') {
    // Auto-extract 13/113 VAT component if not printed separately
    if ((vatParsed.isBlank || vatAmount === 0) && grandTotal > 0) {
      vatAmount = round2((grandTotal * 13) / 113);
      if (taxableAmount === 0 && exemptAmount === 0) {
        taxableAmount = round2(grandTotal - vatAmount);
      }
      notes.push('Auto-computed 13/113 VAT');
    } else if (taxableParsed.isBlank && taxableAmount === 0 && exemptAmount === 0 && grandTotal > 0) {
      taxableAmount = round2(grandTotal - vatAmount);
    }

    // IRD Abbreviated Tax Invoice threshold check (> Rs. 10,000)
    if (grandTotal > IRD.ABBR_VAT_LIMIT) {
      warnings.push(
        `Abbreviated VAT > Rs. ${IRD.ABBR_VAT_LIMIT.toLocaleString('en-US')} (IRD limit)`
      );
    }

    if (grandTotal <= 0) {
      warnings.push('Grand Total is 0 or unreadable');
    }

    // PAN check: invalid if present and != 9 digits; required seller PAN in PURCHASE mode
    if (partyPAN && !isValidPAN(partyPAN)) {
      warnings.push(`Invalid PAN (${partyPAN.length} digits, need 9)`);
    } else if (!partyPAN && mode === MODES.PURCHASE) {
      warnings.push('Missing Seller PAN');
    }

    // Printed subtotal math reconciliation when taxable was explicitly printed
    if (!taxableParsed.isBlank && taxableAmount > 0 && grandTotal > 0) {
      const sum = round2(exemptAmount + taxableAmount + vatAmount);
      const diff = round2(sum - grandTotal);
      if (Math.abs(diff) > IRD.MATH_TOLERANCE) {
        warnings.push(
          `Math mismatch: ${sum.toFixed(2)} vs Grand ${grandTotal.toFixed(2)}`
        );
      }
    }
  } else if (billType === 'PAN') {
    // 1. Strict 9-digit PAN check
    if (!partyPAN) {
      warnings.push('Missing 9-digit PAN');
    } else if (!isValidPAN(partyPAN)) {
      warnings.push(`Invalid PAN (${partyPAN.length} digits, need 9)`);
    }

    // 2. PAN bills cannot charge VAT
    if (vatAmount > 0) {
      warnings.push(`VAT charged on PAN bill (Rs. ${vatAmount.toFixed(2)})`);
    }

    // 3. Grand total sanity
    if (grandTotal <= 0) {
      warnings.push('Grand Total is 0 or unreadable');
    }

    // 4. Exempt reconciliation if explicitly provided
    if (exemptAmount > 0 && grandTotal > 0 && Math.abs(exemptAmount - grandTotal) > IRD.MATH_TOLERANCE) {
      warnings.push(
        `Exempt ${exemptAmount.toFixed(2)} != Grand Total ${grandTotal.toFixed(2)}`
      );
    }
  }

  // Annex 13 flag (IRD high-value transaction threshold >= Rs. 100,000)
  const annex13Flag = grandTotal >= IRD.ANNEX_13_THRESHOLD ? 'YES' : 'NO';
  if (annex13Flag === 'YES') {
    notes.push('Annex 13 (>= 100k)');
  }

  // Duplicate check `(Invoice_No + Party_PAN)`
  const invoicePanKey = makeInvoicePanKey(invoiceNo, partyPAN);
  const existingDup = context.existingDuplicate || null;

  let status = 'OK';
  let severity = 'green';
  const remarkParts = [];

  if (existingDup) {
    status = 'DUPLICATE';
    severity = 'red';
    remarkParts.push(`Duplicate of #${existingDup.scan_sn}`);
  } else if (isEstimate) {
    status = 'ESTIMATE';
    severity = 'red';
  } else if (warnings.length > 0) {
    status = 'CHECK';
    severity = 'amber';
  }

  if (warnings.length > 0) {
    remarkParts.push(...warnings);
  }
  if (notes.length > 0) {
    remarkParts.push(...notes);
  }

  const nowIso = new Date().toISOString();
  const billRecord = {
    scan_sn: context.scan_sn || '0000',
    scan_sn_num: Number(context.scan_sn_num) || 0,
    status,
    severity,
    mode,
    date_bs: dateBS,
    invoice_no: invoiceNo,
    party_name: partyName,
    party_pan: partyPAN,
    bill_type: billType,
    exempt_amount: exemptAmount,
    taxable_amount: taxableAmount,
    discount,
    vat_amount: vatAmount,
    grand_total: grandTotal,
    annex_13_flag: annex13Flag,
    remarks: remarkParts.join('; '),
    invoice_pan_key: invoicePanKey,
    duplicate_of: existingDup ? existingDup.scan_sn : '',
    created_at: context.created_at || nowIso,
    updated_at: nowIso,
  };

  if (context.id != null) {
    billRecord.id = context.id;
  }

  return billRecord;
}
