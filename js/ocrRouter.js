import {
  BILL_TYPES,
  GEMINI_ENDPOINT_BASE,
  MODES,
  QUEUE_CONFIG,
  getEnabledConfiguredProviders,
  isProviderConfigured,
} from './config.js';

export const COOLDOWN_MS = 60000;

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

/** In-memory cooldown tracker: providerId -> expiresAtMs */
const cooldownMap = new Map();

export function getProviderCooldownRemainingMs(providerId, now = Date.now()) {
  const until = cooldownMap.get(providerId);
  if (!until) return 0;
  const remaining = until - now;
  if (remaining <= 0) {
    cooldownMap.delete(providerId);
    return 0;
  }
  return remaining;
}

export function setProviderCooldown(providerId, durationMs = COOLDOWN_MS, now = Date.now()) {
  cooldownMap.set(providerId, now + Math.max(0, Number(durationMs) || COOLDOWN_MS));
}

export function clearCooldowns() {
  cooldownMap.clear();
}

export function getEarliestCooldownRemainingMs(providers = [], now = Date.now()) {
  let earliest = 0;
  for (const p of providers) {
    const rem = getProviderCooldownRemainingMs(p.id, now);
    if (rem > 0 && (earliest === 0 || rem < earliest)) {
      earliest = rem;
    }
  }
  return earliest;
}

export class OcrProviderError extends Error {
  constructor(
    message,
    {
      providerId = '',
      status = 0,
      shouldCooldown = false,
      isAuthError = false,
      isNetworkError = false,
      isParseError = false,
    } = {}
  ) {
    super(message);
    this.name = 'OcrProviderError';
    this.providerId = providerId;
    this.status = status;
    this.shouldCooldown = shouldCooldown;
    this.isAuthError = isAuthError;
    this.isNetworkError = isNetworkError;
    this.isParseError = isParseError;
  }
}

export class OcrRouterError extends Error {
  constructor(
    message,
    {
      allOnCooldown = false,
      allAuthFailed = false,
      earliestCooldownMs = 0,
      attempts = [],
    } = {}
  ) {
    super(message);
    this.name = 'OcrRouterError';
    this.allOnCooldown = allOnCooldown;
    this.allAuthFailed = allAuthFailed;
    this.earliestCooldownMs = earliestCooldownMs;
    this.attempts = attempts;
  }
}

function scrubSecret(message, secret) {
  const text = String(message || 'Unknown OCR error');
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) return text;
  return text.replaceAll(cleanSecret, '[REDACTED]');
}

function shouldCooldownForStatus(status) {
  return status === 429 || status === 402 || status >= 500;
}

/**
 * Shared verbatim Nepali/English OCR extraction prompt.
 */
export function buildOcrPrompt(mode = MODES.PURCHASE) {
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
    '5. Return ONLY a single valid JSON object with EXACT keys (no markdown fences, no commentary):',
    '{"bill_type":"","date_bs":"","invoice_no":"","party_name":"","party_pan":"","exempt_amount":"","taxable_amount":"","discount":"","vat_amount":"","grand_total":""}',
  ].join('\n');
}

/**
 * Extracts raw text from either a plain string or an OpenAI content-part array.
 */
function flattenMessageContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return '';
}

/**
 * Safely finds the outermost balanced `{ ... }` JSON object inside arbitrary text.
 */
function extractBalancedJsonObject(text) {
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          return text.slice(start, i + 1);
        }
      }
    }
  }
  return '';
}

/**
 * Parses model output safely into a plain JSON object.
 * Handles raw JSON, ```json fenced JSON, ``` fenced JSON, prose-wrapped JSON,
 * and OpenAI content-part arrays.
 */
export function parseModelJsonResponse(content, providerId = '') {
  const raw = flattenMessageContent(content).trim();
  if (!raw) {
    throw new OcrProviderError('Empty response from OCR model.', {
      providerId,
      isParseError: true,
    });
  }

  // Attempt 1: Strip leading/trailing markdown code fences
  const fenceStripped = raw
    .replace(/^```(?:json|JSON)?\s*\n?/, '')
    .replace(/\n?\s*```$/, '')
    .trim();

  const candidates = [raw, fenceStripped];

  // Attempt 2: Extract any fenced block inside surrounding prose
  const fenceMatch = raw.match(/```(?:json|JSON)?\s*([\s\S]*?)\s*```/);
  if (fenceMatch && fenceMatch[1]) {
    candidates.push(fenceMatch[1].trim());
  }

  // Attempt 3: Extract outermost balanced JSON object from raw / fence-stripped text
  const balanced = extractBalancedJsonObject(fenceStripped);
  if (balanced) {
    candidates.push(balanced);
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // try next candidate
    }
  }

  throw new OcrProviderError('OCR model did not return valid JSON.', {
    providerId,
    isParseError: true,
  });
}

/**
 * Normalizes any OpenAI-compatible base URL so it ends with `/chat/completions`.
 */
export function normalizeOpenAIChatUrl(baseUrl) {
  let clean = String(baseUrl || '').trim();
  if (!clean) {
    throw new OcrProviderError('Custom endpoint URL is empty.', {
      providerId: 'custom',
      isAuthError: true,
    });
  }
  clean = clean.replace(/\/+$/, '');
  if (!/\/chat\/completions$/i.test(clean)) {
    clean = `${clean}/chat/completions`;
  }
  return clean;
}

/**
 * Google Gemini Vision adapter (supports both bill OCR and text-only ping when base64Jpeg === null).
 */
export async function callGemini(base64Jpeg, apiKey, model, prompt, options = {}) {
  const cleanKey = String(apiKey || '').trim();
  const cleanModel = String(model || 'gemini-3.5-flash-lite').trim();
  const timeoutMs = Number(options.timeoutMs) || QUEUE_CONFIG.REQUEST_TIMEOUT_MS;
  const endpointBase = String(options.endpoint || GEMINI_ENDPOINT_BASE).trim().replace(/\/+$/, '');
  const isPing = base64Jpeg === null;

  if (!cleanKey) {
    throw new OcrProviderError('Missing Gemini API key.', {
      providerId: 'gemini',
      isAuthError: true,
    });
  }

  const endpoint = `${endpointBase}/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(cleanKey)}`;

  const parts = [{ text: prompt }];
  if (!isPing) {
    if (!base64Jpeg) {
      throw new OcrProviderError('Captured image buffer is empty.', {
        providerId: 'gemini',
      });
    }
    parts.push({
      inlineData: {
        mimeType: 'image/jpeg',
        data: base64Jpeg,
      },
    });
  }

  const sendRequest = async (includeThinkingConfig) => {
    const generationConfig = {
      temperature: 0,
      responseMimeType: 'application/json',
    };
    if (isPing) {
      generationConfig.maxOutputTokens = 16;
    } else {
      generationConfig.responseSchema = RESPONSE_SCHEMA;
    }
    if (includeThinkingConfig) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      const isAbort = err && err.name === 'AbortError';
      throw new OcrProviderError(
        isAbort ? 'Gemini request timed out.' : 'Gemini network error.',
        { providerId: 'gemini', status: 0, isNetworkError: true }
      );
    } finally {
      clearTimeout(timer);
    }
  };

  let response = await sendRequest(true);
  if (!response.ok) {
    let msg = `HTTP ${response.status}`;
    try {
      const errJson = await response.json();
      if (errJson && errJson.error && errJson.error.message) {
        msg = scrubSecret(errJson.error.message, cleanKey);
      }
    } catch {
      // ignore non-JSON body
    }

    if (response.status === 400 && /thinking/i.test(msg)) {
      response = await sendRequest(false);
      if (!response.ok) {
        msg = `HTTP ${response.status}`;
        try {
          const retryErr = await response.json();
          if (retryErr && retryErr.error && retryErr.error.message) {
            msg = scrubSecret(retryErr.error.message, cleanKey);
          }
        } catch {
          // ignore
        }
      }
    }

    if (!response.ok) {
      const isAuth =
        response.status === 401 ||
        response.status === 403 ||
        (response.status === 400 && /api[_ ]?key/i.test(msg));
      throw new OcrProviderError(msg, {
        providerId: 'gemini',
        status: response.status,
        shouldCooldown: shouldCooldownForStatus(response.status),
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

  return parseModelJsonResponse(rawText, 'gemini');
}

/**
 * Unified OpenAI-compatible Vision adapter for Mistral AI, GitHub Models,
 * OpenRouter (:free), NVIDIA NIM, Ollama, and any `/chat/completions` endpoint.
 */
export async function callOpenAICompatible(base64Jpeg, baseUrl, apiKey, model, prompt, options = {}) {
  const providerId = options.providerId || 'openai';
  const cleanKey = String(apiKey || '').trim();
  const cleanModel = String(model || '').trim();
  const timeoutMs = Number(options.timeoutMs) || QUEUE_CONFIG.REQUEST_TIMEOUT_MS;
  const isPing = base64Jpeg === null;

  if (!cleanModel) {
    throw new OcrProviderError('Model name is missing.', {
      providerId,
      isAuthError: true,
    });
  }

  const url = normalizeOpenAIChatUrl(baseUrl);
  const headers = {
    'Content-Type': 'application/json',
  };
  if (cleanKey) {
    headers.Authorization = `Bearer ${cleanKey}`;
  }
  if (/openrouter\.ai/i.test(url)) {
    headers['X-Title'] = 'Nepal Bill Scanner';
    if (typeof window !== 'undefined' && window.location && window.location.origin) {
      headers['HTTP-Referer'] = window.location.origin;
    }
  }

  const messages = isPing
    ? [{ role: 'user', content: prompt }]
    : [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            {
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${base64Jpeg}` },
            },
          ],
        },
      ];

  const body = {
    model: cleanModel,
    temperature: 0,
    messages,
  };
  if (isPing) {
    body.max_tokens = 16;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    throw new OcrProviderError(
      isAbort ? 'Request timed out.' : 'Network error (check CORS or connectivity).',
      { providerId, status: 0, isNetworkError: true }
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    let msg = `HTTP ${response.status}`;
    try {
      const errJson = await response.json();
      if (errJson && errJson.error) {
        msg = scrubSecret(
          typeof errJson.error === 'string' ? errJson.error : errJson.error.message || msg,
          cleanKey
        );
      } else if (errJson && errJson.message) {
        msg = scrubSecret(errJson.message, cleanKey);
      }
    } catch {
      // ignore non-JSON body
    }

    const isAuth = response.status === 401 || response.status === 403;
    throw new OcrProviderError(msg, {
      providerId,
      status: response.status,
      shouldCooldown: shouldCooldownForStatus(response.status),
      isAuthError: isAuth,
    });
  }

  const payload = await response.json();
  const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
  const content = choice && choice.message ? choice.message.content : '';
  return parseModelJsonResponse(content, providerId);
}

/**
 * Smart Waterfall Failover Router:
 * - Tries enabled & configured providers in priority order.
 * - On 429 / 402 / 5xx, puts that provider on a 60s cooldown and immediately
 *   retries the exact same in-RAM image on the next enabled provider.
 * - Throws OcrRouterError only if every enabled provider fails or is on cooldown.
 */
export async function extractBillWithRouter({
  base64Image,
  mode = MODES.PURCHASE,
  providers = null,
  timeoutMs = QUEUE_CONFIG.REQUEST_TIMEOUT_MS,
}) {
  const candidates = Array.isArray(providers) ? providers : getEnabledConfiguredProviders();
  if (!candidates.length) {
    throw new OcrRouterError('No OCR providers configured. Open Settings to add a key.', {
      allAuthFailed: true,
    });
  }

  const prompt = buildOcrPrompt(mode);
  const attempts = [];
  let sawFailure = false;
  let allFailedWereAuth = true;
  let skippedCooldownCount = 0;

  for (let i = 0; i < candidates.length; i += 1) {
    const provider = candidates[i];
    const cooldownRemaining = getProviderCooldownRemainingMs(provider.id);
    if (cooldownRemaining > 0) {
      skippedCooldownCount += 1;
      attempts.push({
        providerId: provider.id,
        label: provider.shortLabel || provider.name,
        skipped: true,
        reason: `Cooldown (${Math.ceil(cooldownRemaining / 1000)}s left)`,
      });
      continue;
    }

    try {
      const data =
        provider.adapter === 'gemini'
          ? await callGemini(base64Image, provider.apiKey, provider.model, prompt, {
              endpoint: provider.endpoint,
              timeoutMs,
            })
          : await callOpenAICompatible(
              base64Image,
              provider.endpoint,
              provider.apiKey,
              provider.model,
              prompt,
              { providerId: provider.id, timeoutMs }
            );

      attempts.push({
        providerId: provider.id,
        label: provider.shortLabel || provider.name,
        ok: true,
      });

      return {
        data,
        providerId: provider.id,
        providerLabel: provider.shortLabel || provider.name,
        model: provider.model,
        failedOver: attempts.length > 1,
        attempts,
      };
    } catch (err) {
      sawFailure = true;
      const status = err && err.status ? err.status : 0;
      const shouldCooldown = Boolean(
        (err && err.shouldCooldown) || shouldCooldownForStatus(status)
      );
      if (shouldCooldown) {
        setProviderCooldown(provider.id, COOLDOWN_MS);
      }
      if (!(err && err.isAuthError)) {
        allFailedWereAuth = false;
      }
      attempts.push({
        providerId: provider.id,
        label: provider.shortLabel || provider.name,
        ok: false,
        status,
        cooldown: shouldCooldown,
        reason: err && err.message ? err.message : 'Provider failed',
      });
    }
  }

  const earliestCooldownMs = getEarliestCooldownRemainingMs(candidates);
  const allOnCooldown =
    skippedCooldownCount === candidates.length ||
    (earliestCooldownMs > 0 && attempts.every((a) => a.skipped || a.cooldown));

  const summaryMsg = allOnCooldown
    ? `All providers on cooldown — retry in ${Math.max(1, Math.ceil(earliestCooldownMs / 1000))}s`
    : 'All configured OCR providers failed — queued for retry';

  throw new OcrRouterError(summaryMsg, {
    allOnCooldown,
    allAuthFailed: sawFailure && allFailedWereAuth && !allOnCooldown,
    earliestCooldownMs,
    attempts,
  });
}

/**
 * Lightweight text-only API key check for the Settings "Test Keys" button.
 */
export async function testProviderKey(providerConfig, timeoutMs = 15000) {
  if (!isProviderConfigured(providerConfig)) {
    return {
      id: providerConfig.id,
      ok: false,
      skipped: true,
      latencyMs: 0,
      status: 0,
      message: 'Not configured',
    };
  }

  const pingPrompt = 'Reply with JSON only: {"ok":true}';
  const started = performance.now();
  try {
    if (providerConfig.adapter === 'gemini') {
      await callGemini(null, providerConfig.apiKey, providerConfig.model, pingPrompt, {
        endpoint: providerConfig.endpoint,
        timeoutMs,
      });
    } else {
      await callOpenAICompatible(
        null,
        providerConfig.endpoint,
        providerConfig.apiKey,
        providerConfig.model,
        pingPrompt,
        { providerId: providerConfig.id, timeoutMs }
      );
    }
    const latencyMs = Math.round(performance.now() - started);
    // Clear any stale cooldown after a successful key test
    cooldownMap.delete(providerConfig.id);
    return {
      id: providerConfig.id,
      ok: true,
      skipped: false,
      latencyMs,
      status: 200,
      message: `OK (${latencyMs}ms)`,
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    const status = err && err.status ? err.status : 0;
    return {
      id: providerConfig.id,
      ok: false,
      skipped: false,
      latencyMs,
      status,
      message: status ? `HTTP ${status}` : (err && err.message ? err.message : 'Failed'),
    };
  }
}
