import { BILL_TYPES, GEMINI_ENDPOINT_BASE, MODES, QUEUE_CONFIG } from './config.js';

const RESPONSE_SCHEMA = Object.freeze({
  type: 'OBJECT',
  properties: {
    bill_type: {
      type: 'STRING',
      enum: [...BILL_TYPES],
    },
    date_bs: { type: 'STRING' },
    invoice_no: { type: 'STRING' },
    party_name: { type: 'STRING' },
    party_pan: { type: 'STRING' },
    exempt_amount: { type: 'STRING' },
    taxable_amount: { type: 'STRING' },
    discount: { type: 'STRING' },
    vat_amount: { type: 'STRING' },
    grand_total: { type: 'STRING' },
  },
  required: [
    'bill_type',
    'date_bs',
    'invoice_no',
    'party_name',
    'party_pan',
    'exempt_amount',
    'taxable_amount',
    'discount',
    'vat_amount',
    'grand_total',
  ],
});

function buildSystemPrompt(mode) {
  const partyInstruction =
    mode === MODES.SALES
      ? 'This is a SALES bill issued by the user. Extract the BUYER (customer / M/s / श्री) name and BUYER PAN into party_name and party_pan.'
      : 'This is a PURCHASE bill received by the user. Extract the SELLER (vendor / bill header letterhead) name and SELLER PAN into party_name and party_pan.';

  return [
    'You are a high-precision OCR transcription engine for Nepali bills and invoices (printed and handwritten, Nepali Devanagari and English).',
    partyInstruction,
    'STRICT RULES — LET AI READ, LET CODE CALCULATE:',
    '1. Transcribe printed and handwritten text VERBATIM. Do NOT calculate, infer, reconcile, round, or guess any totals, VAT, or missing numbers.',
    '2. If a field is blank, missing, crossed out, or unreadable, return an empty string "".',
    '3. Keep digits verbatim (Devanagari or ASCII as written) — our deterministic engine handles conversion.',
    '4. Classify bill_type strictly as one of:',
    '   - "VAT": Full Tax Invoice ("Tax Invoice" / "कर बीजक") with VAT/13% line.',
    '   - "ABBR_VAT": Abbreviated Tax Invoice ("Abbreviated Tax Invoice" / "संक्षिप्त कर बीजक").',
    '   - "PAN": Non-VAT bill ("Bill" / "बीजक" / "PAN Bill") with no VAT charge.',
    '   - "CREDIT_NOTE": Credit Note / Sales Return ("Credit Note" / "क्रेडिट नोट").',
    '   - "ESTIMATE": Estimate, Quotation, Proforma, Slip, or Kacha bill ("Estimate" / "इस्टिमेट" / "कच्चा बिल" / non-tax slip).',
    '5. Do not include commentary or markdown — return JSON matching the schema only.',
  ].join('\n');
}

export class GeminiApiError extends Error {
  constructor(message, { status = 0, isRetryable = true, isAuthError = false } = {}) {
    super(message);
    this.name = 'GeminiApiError';
    this.status = status;
    this.isRetryable = isRetryable;
    this.isAuthError = isAuthError;
  }
}

/**
 * Calls Gemini Vision generateContent with temperature=0 and strict responseSchema.
 * Never logs or leaks the API key in thrown error messages.
 */
export async function extractBillWithGemini({
  apiKey,
  model,
  base64Image,
  mode = MODES.PURCHASE,
  timeoutMs = QUEUE_CONFIG.REQUEST_TIMEOUT_MS,
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new GeminiApiError('Missing Gemini API key. Open Settings to enter your key.', {
      status: 0,
      isRetryable: true,
      isAuthError: true,
    });
  }
  if (!base64Image) {
    throw new GeminiApiError('Captured image buffer is empty.', {
      status: 0,
      isRetryable: false,
      isAuthError: false,
    });
  }

  const endpoint = `${GEMINI_ENDPOINT_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cleanKey)}`;

  const sendRequest = async (includeThinkingConfig) => {
    const generationConfig = {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
    };
    if (includeThinkingConfig) {
      // Disable thinking budget for minimum token burn & ~1–2s latency where supported
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const body = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: buildSystemPrompt(mode) },
            {
              inlineData: {
                mimeType: 'image/jpeg',
                data: base64Image,
              },
            },
          ],
        },
      ],
      generationConfig,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      return await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      const isAbort = err && err.name === 'AbortError';
      throw new GeminiApiError(
        isAbort ? 'Gemini request timed out — queued for retry.' : 'Network unavailable — queued for retry.',
        { status: 0, isRetryable: true, isAuthError: false }
      );
    } finally {
      clearTimeout(timer);
    }
  };

  let response = await sendRequest(true);

  if (!response.ok) {
    let apiMessage = `Gemini API error (HTTP ${response.status})`;
    try {
      const errJson = await response.json();
      if (errJson && errJson.error && errJson.error.message) {
        // Scrub any accidental key echo
        apiMessage = String(errJson.error.message).replaceAll(cleanKey, '[REDACTED]');
      }
    } catch {
      // ignore non-JSON error body
    }

    // Graceful fallback: retry once without thinkingConfig if model rejects it with HTTP 400
    if (response.status === 400 && /thinking/i.test(apiMessage)) {
      response = await sendRequest(false);
      if (!response.ok) {
        apiMessage = `Gemini API error (HTTP ${response.status})`;
        try {
          const retryErr = await response.json();
          if (retryErr && retryErr.error && retryErr.error.message) {
            apiMessage = String(retryErr.error.message).replaceAll(cleanKey, '[REDACTED]');
          }
        } catch {
          // ignore non-JSON error body
        }
      }
    }

    if (!response.ok) {
      const isRateOrServer = response.status === 429 || response.status >= 500;
      const isAuth =
        response.status === 401 ||
        response.status === 403 ||
        (response.status === 400 && /api[_ ]?key/i.test(apiMessage));

      throw new GeminiApiError(apiMessage, {
        status: response.status,
        isRetryable: isRateOrServer || !isAuth,
        isAuthError: isAuth,
      });
    }
  }

  const payload = await response.json();
  const candidate = payload && Array.isArray(payload.candidates) ? payload.candidates[0] : null;
  const rawText =
    candidate &&
    candidate.content &&
    Array.isArray(candidate.content.parts) &&
    candidate.content.parts[0] &&
    typeof candidate.content.parts[0].text === 'string'
      ? candidate.content.parts[0].text
      : '';

  if (!rawText) {
    throw new GeminiApiError('Empty response from Gemini Vision.', {
      status: 200,
      isRetryable: true,
      isAuthError: false,
    });
  }

  try {
    return JSON.parse(rawText);
  } catch {
    // Strip markdown code fences if a model ever wraps JSON
    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    return JSON.parse(cleaned);
  }
}
