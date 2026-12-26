import { round2 } from './accounting-engine.js';

export const REGISTER_HEADERS = Object.freeze([
  'Scan_SN',
  'Status',
  'Mode',
  'Date_BS',
  'Invoice_No',
  'Party_Name',
  'Party_PAN',
  'Bill_Type',
  'Exempt_Amount',
  'Taxable_Amount',
  'VAT_13_Percent',
  'Grand_Total',
  'Annex_13_Flag',
  'Remarks',
]);

export const SHEET_NAMES = Object.freeze([
  '1_Summary_Dashboard',
  '2_VAT_Register',
  '3_PAN_Register',
  '4_Abbreviated_VAT',
  '5_Estimates_NonTax',
  '6_Review_&_Duplicates',
]);

const REGISTER_MIN_WIDTHS = [
  10, // Scan_SN
  12, // Status
  11, // Mode
  13, // Date_BS
  14, // Invoice_No
  24, // Party_Name
  13, // Party_PAN
  13, // Bill_Type
  15, // Exempt_Amount
  16, // Taxable_Amount
  15, // VAT_13_Percent
  15, // Grand_Total
  14, // Annex_13_Flag
  28, // Remarks
];

const REGISTER_MAX_WIDTHS = [
  14, // Scan_SN
  16, // Status
  14, // Mode
  16, // Date_BS
  24, // Invoice_No
  42, // Party_Name
  16, // Party_PAN
  16, // Bill_Type
  20, // Exempt_Amount
  20, // Taxable_Amount
  20, // VAT_13_Percent
  20, // Grand_Total
  18, // Annex_13_Flag
  64, // Remarks
];

const NUM_FORMAT = '#,##0.00';
const INT_FORMAT = '#,##0';

/**
 * Computes auto-fitted column widths by scanning formatted cell display lengths.
 */
function computeAutoColWidths(XLSX, ws, colCount, minWidths = [], maxWidths = [], skipMergedRowZero = false) {
  const ref = ws['!ref'];
  const range = ref ? XLSX.utils.decode_range(ref) : { s: { r: 0, c: 0 }, e: { r: 0, c: colCount - 1 } };
  const cols = [];

  for (let c = 0; c < colCount; c++) {
    let maxLen = minWidths[c] != null ? minWidths[c] : 10;
    const cap = maxWidths[c] != null ? maxWidths[c] : 60;

    for (let r = range.s.r; r <= range.e.r; r++) {
      if (skipMergedRowZero && r === 0) continue;
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (!cell || cell.v == null) continue;

      let displayLen = 0;
      if (cell.t === 'n') {
        const num = Number(cell.v);
        if (Number.isFinite(num)) {
          const formatted =
            cell.z === INT_FORMAT
              ? Math.round(num).toLocaleString('en-US')
              : num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
          displayLen = formatted.length;
        }
      } else {
        const str = String(cell.v);
        // Handle potential multi-line strings
        displayLen = str.split('\n').reduce((m, line) => Math.max(m, line.length), 0);
      }

      if (displayLen + 3 > maxLen) {
        maxLen = displayLen + 3;
      }
    }

    cols.push({ wch: Math.min(cap, Math.max(minWidths[c] || 8, Math.ceil(maxLen))) });
  }

  return cols;
}

function getXLSX() {
  const xlsx = typeof window !== 'undefined' ? window.XLSX : globalThis.XLSX;
  if (!xlsx || !xlsx.utils) {
    throw new Error('SheetJS (xlsx.full.min.js) is not loaded yet.');
  }
  return xlsx;
}

function getTodayIsoDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function strCell(value) {
  return { t: 's', v: value == null ? '' : String(value) };
}

function numCell(value, format = NUM_FORMAT) {
  return { t: 'n', v: round2(Number(value) || 0), z: format };
}

function formulaCell(formula, cachedValue, format = NUM_FORMAT) {
  // SheetJS requires formulas WITHOUT a leading "="
  const cleanFormula = String(formula).replace(/^=/, '');
  return { t: 'n', f: cleanFormula, v: round2(Number(cachedValue) || 0), z: format };
}

function sumField(rows, field) {
  let total = 0;
  for (const r of rows) {
    total += Number(r[field]) || 0;
  }
  return round2(total);
}

/**
 * Builds a register worksheet (tabs 2–6) with exact 14 IRD columns and explicit cell types.
 */
function buildRegisterSheet(XLSX, rows) {
  const ws = {};
  // Header row (Row 1)
  REGISTER_HEADERS.forEach((header, cIdx) => {
    const addr = XLSX.utils.encode_cell({ r: 0, c: cIdx });
    ws[addr] = strCell(header);
  });

  // Data rows (Row 2..N+1)
  rows.forEach((bill, idx) => {
    const r = idx + 1;
    const cells = [
      strCell(bill.scan_sn || ''),
      strCell(bill.status || ''),
      strCell(bill.mode || ''),
      strCell(bill.date_bs || ''),
      strCell(bill.invoice_no || ''),
      strCell(bill.party_name || ''),
      strCell(bill.party_pan || ''),
      strCell(bill.bill_type || ''),
      numCell(bill.exempt_amount),
      numCell(bill.taxable_amount),
      numCell(bill.vat_amount),
      numCell(bill.grand_total),
      strCell(bill.annex_13_flag || 'NO'),
      strCell(bill.remarks || ''),
    ];
    cells.forEach((cell, cIdx) => {
      const addr = XLSX.utils.encode_cell({ r, c: cIdx });
      ws[addr] = cell;
    });
  });

  const lastRow = Math.max(rows.length, 0);
  ws['!ref'] = XLSX.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: lastRow, c: REGISTER_HEADERS.length - 1 },
  });
  ws['!cols'] = computeAutoColWidths(
    XLSX,
    ws,
    REGISTER_HEADERS.length,
    REGISTER_MIN_WIDTHS,
    REGISTER_MAX_WIDTHS
  );
  ws['!autofilter'] = {
    ref: XLSX.utils.encode_range({
      s: { r: 0, c: 0 },
      e: { r: Math.max(lastRow, 1), c: REGISTER_HEADERS.length - 1 },
    }),
  };

  return ws;
}

/**
 * Helper to create an Excel row range reference (e.g. '2_VAT_Register'!J2:J12).
 * Always stays safe (row 2..2) when a sheet has zero data rows.
 */
function sheetColRange(sheetName, colLetter, rowCount) {
  const safeName = `'${sheetName}'`;
  const endRow = rowCount > 0 ? rowCount + 1 : 2;
  return `${safeName}!${colLetter}2:${colLetter}${endRow}`;
}

/**
 * Builds the 1_Summary_Dashboard worksheet with live Excel formulas
 * (COUNTA, SUM, COUNTIF) and precomputed cached values.
 */
function buildSummaryDashboard(XLSX, mode, exportDate, buckets) {
  const { vatRows, panRows, abbrRows, estimateRows, reviewRows, allModeRows } = buckets;
  const ws = {};
  const set = (r, c, cell) => {
    ws[XLSX.utils.encode_cell({ r, c })] = cell;
  };

  // Title block
  set(0, 0, strCell('NEPAL BILL SCANNER — IRD AUDIT SUMMARY DASHBOARD'));
  set(1, 0, strCell('Register Mode'));
  set(1, 1, strCell(mode));
  set(2, 0, strCell('Export Date'));
  set(2, 1, strCell(exportDate));
  set(3, 0, strCell('Generated By'));
  set(3, 1, strCell('Nepal Bill Scanner PWA (Offline SheetJS Engine)'));

  // Section 1: Register Breakdown (Row 6 headers -> 0-indexed r=5)
  const headers = [
    'Register Category',
    'Bill Count',
    'Exempt Amount (Rs.)',
    'Taxable Amount (Rs.)',
    'VAT 13% (Rs.)',
    'Grand Total (Rs.)',
    'Annex 13 (>=100k)',
  ];
  headers.forEach((h, c) => set(5, c, strCell(h)));

  const registerDefs = [
    { label: 'VAT / Credit Note Register', sheet: '2_VAT_Register', rows: vatRows },
    { label: 'PAN (Non-VAT) Register', sheet: '3_PAN_Register', rows: panRows },
    { label: 'Abbreviated VAT Register', sheet: '4_Abbreviated_VAT', rows: abbrRows },
  ];

  registerDefs.forEach((def, i) => {
    const r = 6 + i; // rows 7, 8, 9
    const n = def.rows.length;
    set(r, 0, strCell(def.label));
    set(r, 1, formulaCell(`COUNTA(${sheetColRange(def.sheet, 'A', n)})`, n, INT_FORMAT));
    set(r, 2, formulaCell(`SUM(${sheetColRange(def.sheet, 'I', n)})`, sumField(def.rows, 'exempt_amount')));
    set(r, 3, formulaCell(`SUM(${sheetColRange(def.sheet, 'J', n)})`, sumField(def.rows, 'taxable_amount')));
    set(r, 4, formulaCell(`SUM(${sheetColRange(def.sheet, 'K', n)})`, sumField(def.rows, 'vat_amount')));
    set(r, 5, formulaCell(`SUM(${sheetColRange(def.sheet, 'L', n)})`, sumField(def.rows, 'grand_total')));
    const a13 = def.rows.filter((x) => x.annex_13_flag === 'YES').length;
    set(
      r,
      6,
      formulaCell(`COUNTIF(${sheetColRange(def.sheet, 'M', n)},"YES")`, a13, INT_FORMAT)
    );
  });

  // Row 10 (r=9): Total Tax-Claimable Bills (excludes Estimates)
  const claimableRows = [...vatRows, ...panRows, ...abbrRows];
  set(9, 0, strCell('TOTAL TAX REGISTER (Excl. Estimates)'));
  set(9, 1, formulaCell('SUM(B7:B9)', claimableRows.length, INT_FORMAT));
  set(9, 2, formulaCell('SUM(C7:C9)', sumField(claimableRows, 'exempt_amount')));
  set(9, 3, formulaCell('SUM(D7:D9)', sumField(claimableRows, 'taxable_amount')));
  set(9, 4, formulaCell('SUM(E7:E9)', sumField(claimableRows, 'vat_amount')));
  set(9, 5, formulaCell('SUM(F7:F9)', sumField(claimableRows, 'grand_total')));
  set(
    9,
    6,
    formulaCell(
      'SUM(G7:G9)',
      claimableRows.filter((x) => x.annex_13_flag === 'YES').length,
      INT_FORMAT
    )
  );

  // Row 11 (r=10): Estimates / Non-Tax Slips
  const estCount = estimateRows.length;
  set(10, 0, strCell('Estimates / Kacha Bills (Non-Tax)'));
  set(10, 1, formulaCell(`COUNTA(${sheetColRange('5_Estimates_NonTax', 'A', estCount)})`, estCount, INT_FORMAT));
  set(10, 2, formulaCell(`SUM(${sheetColRange('5_Estimates_NonTax', 'I', estCount)})`, sumField(estimateRows, 'exempt_amount')));
  set(10, 3, formulaCell(`SUM(${sheetColRange('5_Estimates_NonTax', 'J', estCount)})`, sumField(estimateRows, 'taxable_amount')));
  set(10, 4, formulaCell(`SUM(${sheetColRange('5_Estimates_NonTax', 'K', estCount)})`, sumField(estimateRows, 'vat_amount')));
  set(10, 5, formulaCell(`SUM(${sheetColRange('5_Estimates_NonTax', 'L', estCount)})`, sumField(estimateRows, 'grand_total')));
  set(
    10,
    6,
    formulaCell(
      `COUNTIF(${sheetColRange('5_Estimates_NonTax', 'M', estCount)},"YES")`,
      estimateRows.filter((x) => x.annex_13_flag === 'YES').length,
      INT_FORMAT
    )
  );

  // Section 2: Audit Control KPIs (Row 14+)
  set(13, 0, strCell('AUDIT CONTROL METRICS'));
  set(13, 1, strCell('Count'));
  set(13, 2, strCell('Audit Action'));

  const revCount = reviewRows.length;
  const checkCount = reviewRows.filter((x) => x.status === 'CHECK').length;
  const dupCount = reviewRows.filter((x) => x.status === 'DUPLICATE').length;
  const okCount = allModeRows.filter((x) => x.status === 'OK').length;
  const annex13Total = allModeRows.filter((x) => x.annex_13_flag === 'YES').length;

  set(14, 0, strCell('Total Scanned Bills (All Tabs)'));
  set(14, 1, formulaCell('B10+B11', allModeRows.length, INT_FORMAT));
  set(14, 2, strCell('Total physical bills processed in this mode'));

  set(15, 0, strCell('Flagged Bills (Review & Duplicates Tab)'));
  set(15, 1, formulaCell(`COUNTA(${sheetColRange('6_Review_&_Duplicates', 'A', revCount)})`, revCount, INT_FORMAT));
  set(15, 2, strCell('Review tab 6_Review_&_Duplicates before filing'));

  set(16, 0, strCell('Amber CHECK Warnings'));
  set(16, 1, formulaCell(`COUNTIF(${sheetColRange('6_Review_&_Duplicates', 'B', revCount)},"CHECK")`, checkCount, INT_FORMAT));
  set(16, 2, strCell('Math mismatch, PAN issue, or Abbr VAT > 10k'));

  set(17, 0, strCell('Red DUPLICATE Flags'));
  set(17, 1, formulaCell(`COUNTIF(${sheetColRange('6_Review_&_Duplicates', 'B', revCount)},"DUPLICATE")`, dupCount, INT_FORMAT));
  set(17, 2, strCell('Repeated Invoice_No + Party_PAN detected'));

  set(18, 0, strCell('Non-Tax Estimates / Kacha Bills'));
  set(18, 1, formulaCell(`COUNTA(${sheetColRange('5_Estimates_NonTax', 'A', estCount)})`, estCount, INT_FORMAT));
  set(18, 2, strCell('Excluded from tax-claimable VAT/PAN totals'));

  set(19, 0, strCell('Clean Green (OK) Bills'));
  set(19, 1, formulaCell('MAX(0,B15-B16)', okCount, INT_FORMAT));
  set(19, 2, strCell('Passed all deterministic IRD checks'));

  set(20, 0, strCell('Annex 13 High-Value (>= Rs. 100,000)'));
  set(20, 1, formulaCell('G10+G11', annex13Total, INT_FORMAT));
  set(20, 2, strCell('Required for IRD Annex 13 reporting'));

  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: 20, c: 6 } });
  ws['!cols'] = computeAutoColWidths(
    XLSX,
    ws,
    7,
    [34, 14, 22, 22, 16, 20, 18],
    [48, 28, 48, 28, 24, 26, 24],
    true
  );
  ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 6 } }];

  return ws;
}

/**
 * Builds the 6-tab IRD-compliant SheetJS workbook for the requested mode.
 */
export function buildWorkbook(bills, mode, exportDateStr = null) {
  const XLSX = getXLSX();
  const activeMode = mode === 'SALES' ? 'SALES' : 'PURCHASE';
  const exportDate = exportDateStr || getTodayIsoDate();

  const allModeRows = (Array.isArray(bills) ? bills : [])
    .filter((b) => b.mode === activeMode)
    .sort((a, b) => (a.scan_sn_num || 0) - (b.scan_sn_num || 0));

  const vatRows = allModeRows.filter(
    (b) => b.bill_type === 'VAT' || b.bill_type === 'CREDIT_NOTE'
  );
  const panRows = allModeRows.filter((b) => b.bill_type === 'PAN');
  const abbrRows = allModeRows.filter((b) => b.bill_type === 'ABBR_VAT');
  const estimateRows = allModeRows.filter((b) => b.bill_type === 'ESTIMATE');
  const reviewRows = allModeRows.filter((b) => b.status !== 'OK');

  const wb = XLSX.utils.book_new();
  wb.Props = {
    Title: `Nepal Bill Scanner - ${activeMode} Register`,
    Subject: `IRD-Compliant Audit Export (${exportDate})`,
    Author: 'Nepal Bill Scanner PWA',
    CreatedDate: new Date(),
  };

  const summarySheet = buildSummaryDashboard(XLSX, activeMode, exportDate, {
    vatRows,
    panRows,
    abbrRows,
    estimateRows,
    reviewRows,
    allModeRows,
  });

  XLSX.utils.book_append_sheet(wb, summarySheet, SHEET_NAMES[0]);
  XLSX.utils.book_append_sheet(wb, buildRegisterSheet(XLSX, vatRows), SHEET_NAMES[1]);
  XLSX.utils.book_append_sheet(wb, buildRegisterSheet(XLSX, panRows), SHEET_NAMES[2]);
  XLSX.utils.book_append_sheet(wb, buildRegisterSheet(XLSX, abbrRows), SHEET_NAMES[3]);
  XLSX.utils.book_append_sheet(wb, buildRegisterSheet(XLSX, estimateRows), SHEET_NAMES[4]);
  XLSX.utils.book_append_sheet(wb, buildRegisterSheet(XLSX, reviewRows), SHEET_NAMES[5]);

  return {
    workbook: wb,
    filename: `${activeMode}_Bills_${exportDate}.xlsx`,
    counts: {
      total: allModeRows.length,
      vat: vatRows.length,
      pan: panRows.length,
      abbr: abbrRows.length,
      estimates: estimateRows.length,
      review: reviewRows.length,
    },
  };
}

/**
 * Triggers a 100% offline Excel (.xlsx) download named `{Mode}_Bills_{YYYY-MM-DD}.xlsx`.
 */
export function exportBillsToExcel(bills, mode) {
  const XLSX = getXLSX();
  const { workbook, filename, counts } = buildWorkbook(bills, mode);
  XLSX.writeFile(workbook, filename, { bookType: 'xlsx', compression: true });
  return { filename, counts };
}
