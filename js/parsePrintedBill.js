import { MODES } from './config.js';
import { devanagariToAscii, round2 } from './accounting-engine.js';

/**
 * Vendor-Agnostic Multi-Signal Nepal Bill Classifier & Parser.
 *
 * Converts raw OCR text from ANY Nepali supplier layout (thermal POS, Tally ERP,
 * restaurant/hotel with 10% Service Charge, Swastik/Busy invoices, PAN Cash Memos,
 * Credit Notes, or Kacha/Estimate slips) into the exact 10-field JSON schema
 * expected by `validateAndBuildBill`, plus `_meta.conflictWarnings`.
 */

const INVOICE_NO_RE =
  /(?:(?:tax\s+)?invoice\s*(?:no\.?|number|#)|inv\.?\s*(?:no\.?|#)|bill\s*(?:no\.?|#)|memo\s*(?:no\.?|#)|ref\.?\s*(?:no\.?|#)|receipt\s*(?:no\.?|#)|sr\.?\s*no\.?|voucher\s*(?:no\.?|#))\s*[:=\-#.]*\s*([A-Za-z0-9][A-Za-z0-9/\-_.]{0,24})/i;

const DATE_LABEL_RE = /\b(?:date|miti|dated|txn\s*date|bill\s*date|invoice\s*date)\b/i;
const DATE_YMD_BS_RE = /\b(20[78][0-9])\s*[/. -]\s*(\d{1,2})\s*[/. -]\s*(\d{1,2})\b/;
const DATE_YMD_AD_RE = /\b(202[0-9])\s*[/. -]\s*(\d{1,2})\s*[/. -]\s*(\d{1,2})\b/;
const DATE_DMY_RE = /\b(\d{1,2})\s*[/. -]\s*(\d{1,2})\s*[/. -]\s*(20[278][0-9])\b/;

const PAN_LABEL_RE = /\b(?:pan|vat|tpin|reg\.?\s*no|tax\s*id)\b/i;
const BUYER_ROLE_RE = /\b(?:buyer|customer|party|purchaser|client|sold\s*to|bill\s*to|m\/s)\b/i;
const SELLER_ROLE_RE = /\b(?:seller|supplier|vendor|company)\b/i;

// Amount line classifiers
const GRAND_TOTAL_RE =
  /\b(?:grand\s*total|net\s*total|total\s*payable|net\s*payable|total\s*amt\.?|total\s*amount|payable\s*amt\.?|invoice\s*total|bill\s*total)\b|^\s*total\b/i;
const EXCLUDE_TOTAL_RE = /\b(?:sub\s*[-\s]?total|total\s*qty|total\s*quantity|total\s*items|total\s*pcs|total\s*units|in\s*words)\b/i;
const VAT_LINE_RE =
  /(?:\bvat\s*@?\s*13\s*%|\b13\s*%\s*vat\b|\bvalue\s*added\s*tax\b|\btax\s*@?\s*13\s*%|\bvat\s*amt\.?|\bvat\s*amount\b|\bvat\s*[:=@-])/i;
const VAT_EXCLUDE_RE = /\b(?:vat\s*(?:no|number|reg|pan|bill|invoice|id)|inclusive|included|tax\s*invoice|abbreviated)\b/i;
const EXEMPT_LINE_RE = /\b(?:non[\s-]*taxable|exempt(?:\s*amt\.?|\s*amount|\s*sales)?|tax[\s-]*free)\b/i;
const DISCOUNT_LINE_RE = /\b(?:discount|disc\.?|less\s*disc\.?)\b|^\s*less\b/i;
const SERVICE_CHARGE_RE = /(?:\bservice\s*charge\b|\bs\.?\s*c\.?\s*@?\s*10\s*%|\b10\s*%\s*s\.?\s*c\.?)/i;
const TAXABLE_LINE_RE =
  /\b(?:taxable(?:\s*amt\.?|\s*amount|\s*value|\s*sales)?|sub[\s-]*total|basic\s*amt\.?|basic\s*amount|net\s*amt\.?|net\s*amount|gross\s*amt\.?|amount)\b/i;
const TAXABLE_EXCLUDE_RE =
  /\b(?:non[\s-]*taxable|total\s*amount|vat\s*amount|discount\s*amount|in\s*words|rate\s+amount|qty\s+rate)\b/i;

// Bill-type multi-signal regexes
const ESTIMATE_KW_RE =
  /\b(?:estimate|quotation|proforma|kacha|kachha|order\s*slip|challan|rough\s*bill)\b/i;
const CREDIT_NOTE_KW_RE = /\b(?:credit\s*note|sales\s*return|debit\s*note)\b/i;
const ABBR_KW_RE = /\b(?:abbreviated|short\s*tax\s*invoice|abbr\.?\s*tax)\b/i;
const TAX_INV_KW_RE = /\b(?:tax\s*invoice|vat\s*bill|vat\s*invoice)\b/i;
const INCLUSIVE_VAT_RE = /\b(?:inclusive\s*of\s*vat|vat\s*included|incl\.?\s*of?\s*vat|all\s*inclusive)\b/i;
const PAN_HEADER_KW_RE = /\b(?:invoice|bill|cash\s*memo|sales\s*bill|receipt)\b/i;

// Noise lines to skip when selecting top-most Party Name
const PARTY_SKIP_RE =
  /^(?:abbreviated\s+tax\s+invoice|tax\s+invoice|vat\s+bill|vat\s+invoice|invoice|cash\s*\/?\s*credit(?:\s*memo|\s*bill)?|cash\s+memo|credit\s+note|sales\s+bill|estimate|quotation|proforma|(?:original|duplicate|triplicate|extra|customer|office|party|buyer|seller)\s+copy|original|duplicate|triplicate|copy|welcome|thank\s+you|bill\s+of\s+supply|receipt)$/i;
const PARTY_NOISE_RE =
  /\b(?:pan\s*(?:no|#|:)|vat\s*(?:no|#|:)|tpin|tel\b|ph\b|phone|mobile|mob\b|email|e-mail|www\.|https?:|invoice\s*no|bill\s*no|date\b|miti\b|buyer|customer|ward\s*no)\b/i;

function pad2(n) {
  return String(Number(n) || 0).padStart(2, '0');
}

function cleanOcrText(rawText) {
  return devanagariToAscii(String(rawText || ''))
    .replace(/\r\n?/g, '\n')
    .replace(/[|¦]/g, ' ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

function normalizeDateMatch(y, m, d) {
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 32) return '';
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function extractDateFromText(text) {
  const bs = text.match(DATE_YMD_BS_RE);
  if (bs) {
    const out = normalizeDateMatch(bs[1], bs[2], bs[3]);
    if (out) return out;
  }
  const ad = text.match(DATE_YMD_AD_RE);
  if (ad) {
    const out = normalizeDateMatch(ad[1], ad[2], ad[3]);
    if (out) return out;
  }
  const dmy = text.match(DATE_DMY_RE);
  if (dmy) {
    // Handle DD-MM-YYYY cleanly (swap if first value <= 12 and second > 12)
    const p1 = Number(dmy[1]);
    const p2 = Number(dmy[2]);
    const y = dmy[3];
    const out =
      p2 > 12 && p1 <= 12
        ? normalizeDateMatch(y, p1, p2)
        : normalizeDateMatch(y, p2, p1);
    if (out) return out;
  }
  return '';
}

function extractDate(lines, fullText) {
  for (let i = 0; i < lines.length; i += 1) {
    if (DATE_LABEL_RE.test(lines[i])) {
      const sameLine = extractDateFromText(lines[i]);
      if (sameLine) return sameLine;
      if (i + 1 < lines.length) {
        const nextLine = extractDateFromText(lines[i + 1]);
        if (nextLine) return nextLine;
      }
    }
  }
  return extractDateFromText(fullText);
}

function extractInvoiceNo(lines) {
  const invalidTokens = new Set(['date', 'miti', 'pan', 'vat', 'cash', 'credit', 'rs', 'npr', 'no']);
  for (const line of lines) {
    const m = line.match(INVOICE_NO_RE);
    if (m && m[1]) {
      const token = m[1].replace(/^[:.#-]+|[:.,;]+$/g, '').trim();
      if (token && !invalidTokens.has(token.toLowerCase())) {
        return token;
      }
    }
  }
  return '';
}

/**
 * Extracts all 9-digit PAN candidates with Seller vs Buyer role tagging.
 * In PURCHASE mode, ignores PANs explicitly labeled Buyer/Customer/Party/Purchaser.
 */
function extractPartyPan(lines, mode) {
  const candidates = [];
  const totalLines = Math.max(1, lines.length);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const prevLine = i > 0 ? lines[i - 1] : '';
    const hasPanLabel = PAN_LABEL_RE.test(line) || PAN_LABEL_RE.test(prevLine);

    // Fix O->0 and I/l->1 only on PAN-labeled lines to recover OCR digits
    const scanLine = hasPanLabel
      ? line.replace(/(?<=\d)[Oo](?=\d)/g, '0').replace(/(?<=\d)[Il](?=\d)/g, '1')
      : line;

    // Match contiguous 9 digits OR grouped 9 digits (e.g. 301-456-789 / 301 456 789) on PAN lines
    const re = hasPanLabel
      ? /(?<!\d)(\d{9}|\d{3}[\s-]\d{3}[\s-]\d{3})(?!\d)/g
      : /(?<!\d)(\d{9})(?!\d)/g;

    let match;
    while ((match = re.exec(scanLine)) !== null) {
      const digits = match[1].replace(/\D/g, '');
      if (digits.length !== 9) continue;
      // Ignore obvious Nepal phone/mobile numbers (98xxxxxxx / 97xxxxxxx / 01xxxxxxx) unless explicitly PAN-labeled
      if (!hasPanLabel && /^(?:98|97|01|02|06)/.test(digits)) continue;

      const contextText = `${prevLine} ${line}`;
      const isBuyerSameLine = BUYER_ROLE_RE.test(line) && !SELLER_ROLE_RE.test(line);
      const isBuyerContext =
        isBuyerSameLine ||
        (BUYER_ROLE_RE.test(prevLine) &&
          !SELLER_ROLE_RE.test(line) &&
          /^\s*(?:pan|vat|tpin)/i.test(line));
      const isSellerExplicit = SELLER_ROLE_RE.test(contextText);

      candidates.push({
        pan: digits,
        lineIndex: i,
        relPos: i / totalLines,
        hasPanLabel,
        isBuyer: isBuyerContext && !isSellerExplicit,
        isSellerExplicit,
      });
    }
  }

  // Deduplicate keeping first occurrence (preserving earliest role context)
  const unique = [];
  const seen = new Set();
  for (const c of candidates) {
    if (!seen.has(c.pan)) {
      seen.add(c.pan);
      unique.push(c);
    }
  }

  if (!unique.length) {
    return { pan: '', detectedPans: [] };
  }

  let selected = null;
  if (mode === MODES.SALES) {
    // In SALES mode, prefer explicitly buyer-labeled PAN
    selected =
      unique.find((c) => c.isBuyer && c.hasPanLabel) ||
      unique.find((c) => c.isBuyer) ||
      unique.find((c) => c.hasPanLabel && c.relPos > 0.25) ||
      null;
  } else {
    // In PURCHASE mode: ignore Buyer/Customer/Party/Purchaser PANs; pick supplier's top-header PAN
    const nonBuyer = unique.filter((c) => !c.isBuyer);
    selected =
      nonBuyer.find((c) => c.isSellerExplicit && c.hasPanLabel) ||
      nonBuyer.find((c) => c.hasPanLabel) ||
      nonBuyer[0] ||
      null;
  }

  return {
    pan: selected ? selected.pan : '',
    detectedPans: unique.map((c) => ({ pan: c.pan, isBuyer: c.isBuyer, lineIndex: c.lineIndex })),
  };
}

/**
 * Extracts the rightmost currency-like number on a line, ignoring `%` rates and 9-digit PANs.
 */
function extractAmountFromLine(line) {
  if (!line) return null;
  // Remove percentage tokens (e.g., "13%", "10%"), dates, and 9-digit PANs
  const cleaned = line
    .replace(/\b\d+(?:\.\d+)?\s*%/g, ' ')
    .replace(DATE_YMD_BS_RE, ' ')
    .replace(DATE_YMD_AD_RE, ' ')
    .replace(DATE_DMY_RE, ' ')
    .replace(/(?<!\d)\d{9}(?!\d)/g, ' ')
    .replace(/\/-/g, ' ')
    .replace(/\/=/g, ' ');

  const matches = [];
  const numRe = /(?:(?:rs\.?|npr\.?|nrs\.?)\s*)?(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/gi;
  let m;
  while ((m = numRe.exec(cleaned)) !== null) {
    const raw = m[1].replace(/,/g, '');
    const val = Number.parseFloat(raw);
    if (Number.isFinite(val)) {
      matches.push(round2(val));
    }
  }
  if (!matches.length) return null;
  return matches[matches.length - 1];
}

function extractAmounts(lines) {
  let grandTotal = null;
  let vatAmount = null;
  let exemptAmount = null;
  let discount = null;
  let serviceCharge = null;
  let explicitTaxable = null;
  let subTotal = null;

  // Bottom-up scan so summary lines at the bottom win over table header/body mentions
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];

    if (grandTotal === null && GRAND_TOTAL_RE.test(line) && !EXCLUDE_TOTAL_RE.test(line)) {
      const val = extractAmountFromLine(line);
      if (val !== null && val > 0) {
        grandTotal = val;
        continue;
      }
    }

    if (vatAmount === null && VAT_LINE_RE.test(line) && !VAT_EXCLUDE_RE.test(line)) {
      const val = extractAmountFromLine(line);
      if (val !== null) {
        vatAmount = val;
        continue;
      }
    }

    if (serviceCharge === null && SERVICE_CHARGE_RE.test(line)) {
      const val = extractAmountFromLine(line);
      if (val !== null && val > 0) {
        serviceCharge = val;
        continue;
      }
    }

    if (discount === null && DISCOUNT_LINE_RE.test(line)) {
      const val = extractAmountFromLine(line);
      if (val !== null && val >= 0) {
        discount = val;
        continue;
      }
    }

    if (exemptAmount === null && EXEMPT_LINE_RE.test(line)) {
      const val = extractAmountFromLine(line);
      if (val !== null && val >= 0) {
        exemptAmount = val;
        continue;
      }
    }

    if (TAXABLE_LINE_RE.test(line) && !TAXABLE_EXCLUDE_RE.test(line)) {
      const val = extractAmountFromLine(line);
      if (val !== null && val > 0) {
        if (/\btaxable\b/i.test(line) && explicitTaxable === null) {
          explicitTaxable = val;
        } else if (subTotal === null) {
          subTotal = val;
        }
      }
    }
  }

  // Grand Total fallback: largest currency number in the bottom 30% of the bill
  if (grandTotal === null && lines.length > 0) {
    const startIdx = Math.floor(lines.length * 0.7);
    let maxVal = 0;
    for (let i = startIdx; i < lines.length; i += 1) {
      if (PAN_LABEL_RE.test(lines[i])) continue;
      const val = extractAmountFromLine(lines[i]);
      if (val !== null && val > maxVal && val < 100000000) {
        maxVal = val;
      }
    }
    if (maxVal > 0) {
      grandTotal = maxVal;
    }
  }

  // Reconcile Taxable Amount + optional 10% Service Charge + Discount
  let taxableAmount = explicitTaxable !== null ? explicitTaxable : subTotal;
  const sc = serviceCharge || 0;
  const disc = discount || 0;

  if (sc > 0) {
    if (explicitTaxable !== null) {
      // Only add SC if explicitTaxable does not already include SC
      if (
        subTotal !== null &&
        Math.abs(explicitTaxable - subTotal) <= 1 &&
        grandTotal !== null &&
        Math.abs(explicitTaxable + sc + (vatAmount || 0) - grandTotal) <= 1
      ) {
        taxableAmount = round2(explicitTaxable + sc);
      }
    } else if (subTotal !== null) {
      // Restaurant pattern: Sub Total + Service Charge 10% (+ optional Discount) = Taxable Base
      const withSc = round2(subTotal + sc);
      const withScAndDisc = round2(subTotal - disc + sc);
      if (
        disc > 0 &&
        grandTotal !== null &&
        Math.abs(withScAndDisc + (vatAmount || 0) - grandTotal) <= 1
      ) {
        taxableAmount = withScAndDisc;
      } else {
        taxableAmount = withSc;
      }
    }
  } else if (
    explicitTaxable === null &&
    subTotal !== null &&
    disc > 0 &&
    grandTotal !== null &&
    Math.abs(subTotal - disc + (vatAmount || 0) - grandTotal) <= 1
  ) {
    taxableAmount = round2(subTotal - disc);
  }

  return {
    exemptAmount: exemptAmount !== null ? exemptAmount : 0,
    taxableAmount: taxableAmount !== null ? taxableAmount : 0,
    discount: disc,
    serviceCharge: sc,
    vatAmount: vatAmount !== null ? vatAmount : 0,
    grandTotal: grandTotal !== null ? grandTotal : 0,
    hasExplicitTaxableOrSub: explicitTaxable !== null || subTotal !== null,
  };
}

function extractPartyName(lines) {
  const maxScan = Math.min(lines.length, Math.max(8, Math.ceil(lines.length * 0.45)));
  for (let i = 0; i < maxScan; i += 1) {
    const line = lines[i].replace(/^[*#=_\-\s]+|[*#=_\-\s]+$/g, '').trim();
    if (line.length < 3) continue;
    if (PARTY_SKIP_RE.test(line)) continue;
    if (PARTY_NOISE_RE.test(line)) continue;
    // Skip pure numbers/symbols/dates/short city-only address lines
    if (!/[A-Za-z]{3,}/.test(line)) continue;
    if (/^\d[\d\s\-/.,:]+$/.test(line)) continue;
    if (/^(?:kathmandu|lalitpur|bhaktapur|pokhara|biratnagar|butwal|nepal)(?:,\s*nepal)?$/i.test(line)) {
      continue;
    }
    return line;
  }
  return '';
}

function fmtAmount(num, blankIfZero = false) {
  if (!num && blankIfZero) return '';
  return Number.isFinite(num) ? String(round2(num)) : '0';
}

/**
 * Main vendor-agnostic parser & multi-signal Nepal bill classifier.
 */
export function parsePrintedBill(rawText, { mode = MODES.PURCHASE, confidence = null } = {}) {
  const cleaned = cleanOcrText(rawText);
  const lines = cleaned
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const invoiceNo = extractInvoiceNo(lines);
  const dateBS = extractDate(lines, cleaned);
  const { pan: partyPan, detectedPans } = extractPartyPan(lines, mode);
  const amounts = extractAmounts(lines);
  const partyName = extractPartyName(lines);

  const hasValidPan = /^\d{9}$/.test(partyPan);
  const hasEstimateKw = ESTIMATE_KW_RE.test(cleaned);
  const hasCreditNoteKw = CREDIT_NOTE_KW_RE.test(cleaned);
  const hasAbbrKw = ABBR_KW_RE.test(cleaned);
  const hasTaxInvKw = TAX_INV_KW_RE.test(cleaned);
  const hasInclusiveVat = INCLUSIVE_VAT_RE.test(cleaned);
  const hasPanHeaderKw = PAN_HEADER_KW_RE.test(cleaned) && !hasTaxInvKw && !hasAbbrKw;
  const hasVatLine = amounts.vatAmount > 0;
  const vatRatio =
    amounts.taxableAmount > 0 && amounts.vatAmount > 0
      ? amounts.vatAmount / amounts.taxableAmount
      : 0;
  const vatRatioValid = vatRatio >= 0.125 && vatRatio <= 0.135;

  const conflictWarnings = [];
  let billType = 'VAT';

  if (hasCreditNoteKw) {
    billType = 'CREDIT_NOTE';
  } else if (hasEstimateKw) {
    billType = 'ESTIMATE';
  } else if (
    hasAbbrKw ||
    ((hasTaxInvKw || /\bvat\b/i.test(cleaned)) && hasInclusiveVat && !hasVatLine)
  ) {
    billType = 'ABBR_VAT';
  } else if (hasTaxInvKw && hasVatLine) {
    billType = 'VAT';
  } else if (vatRatioValid && hasValidPan) {
    billType = 'VAT';
    if (!hasTaxInvKw) {
      conflictWarnings.push('Signal conflict: 13% VAT charged without "Tax Invoice" header');
    }
  } else if (hasTaxInvKw && !hasVatLine) {
    billType = 'VAT';
    if (amounts.exemptAmount === 0) {
      conflictWarnings.push('Signal conflict: Header says "Tax Invoice" but 0 VAT found');
    }
  } else if (hasVatLine && !hasTaxInvKw) {
    billType = 'VAT';
    conflictWarnings.push('Signal conflict: VAT line found without "Tax Invoice" header');
  } else if (hasValidPan && !hasVatLine && (hasPanHeaderKw || !hasTaxInvKw)) {
    billType = 'PAN';
  } else if (!hasValidPan && !hasVatLine) {
    billType = 'ESTIMATE';
  } else {
    billType = 'PAN';
  }

  // Clean up PAN vs ABBR_VAT amount mapping for deterministic accounting validation
  let exemptOut = amounts.exemptAmount;
  let taxableOut = amounts.taxableAmount;
  let vatOut = amounts.vatAmount;

  if (billType === 'PAN') {
    // Non-VAT PAN bills should carry their bill value in Exempt_Amount (not Taxable_Amount)
    if (exemptOut === 0 && amounts.grandTotal > 0) {
      exemptOut = amounts.grandTotal;
    }
    taxableOut = 0;
  } else if (billType === 'ABBR_VAT' && !hasVatLine) {
    // Leave taxable & VAT blank so accounting-engine auto-computes 13/113 cleanly
    taxableOut = 0;
    vatOut = 0;
  }

  if (typeof confidence === 'number' && confidence > 0 && confidence < 55) {
    conflictWarnings.push(
      `Low offline OCR confidence (${Math.round(confidence)}%) — verify or retry with Cloud AI`
    );
  }

  return {
    bill_type: billType,
    date_bs: dateBS,
    invoice_no: invoiceNo,
    party_name: partyName,
    party_pan: partyPan,
    exempt_amount: fmtAmount(exemptOut, billType === 'ABBR_VAT' || billType === 'ESTIMATE'),
    taxable_amount: fmtAmount(taxableOut, billType === 'ABBR_VAT' || billType === 'ESTIMATE'),
    discount: fmtAmount(amounts.discount, false),
    vat_amount: fmtAmount(vatOut, billType === 'ABBR_VAT' || billType === 'ESTIMATE'),
    grand_total: fmtAmount(amounts.grandTotal, false),
    _meta: {
      conflictWarnings,
      serviceCharge: amounts.serviceCharge,
      detectedPans,
      confidence,
    },
  };
}
