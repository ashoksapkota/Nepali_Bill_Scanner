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
      rawMessage = '',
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
    this.rawMessage = rawMessage || message;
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
 * Extracts exact HTTP status + error message from JSON or text error payloads.
 */
async function extractHttpErrorDetail(response, secret) {
  const status = response.status;
  let rawDetail = '';
  try {
    const bodyText = await response.text();
    if (bodyText) {
      try {
        const errJson = JSON.parse(bodyText);
        if (errJson) {
          if (typeof errJson.error === 'string') {
            rawDetail = errJson.error;
          } else if (errJson.error && typeof errJson.error.message === 'string') {
            rawDetail = errJson.error.message;
          } else if (typeof errJson.message === 'string') {
            rawDetail = errJson.message;
          } else if (typeof errJson.detail === 'string') {
            rawDetail = errJson.detail;
          } else if (Array.isArray(errJson.errors) && errJson.errors[0] && errJson.errors[0].message) {
            rawDetail = errJson.errors[0].message;
          }
        }
      } catch {
        rawDetail = bodyText.replace(/<[^>]*>/g, ' ');
      }
    }
  } catch {
    // ignore stream read error
  }

  rawDetail = scrubSecret(rawDetail, secret).replace(/\s+/g, ' ').trim();
  if (rawDetail.length > 180) {
    rawDetail = `${rawDetail.slice(0, 177)}...`;
  }
  const cleanDetail = rawDetail || response.statusText || 'Request failed';
  return {
    status,
    rawDetail: cleanDetail,
    formatted: `${status}: ${cleanDetail}`,
  };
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

  const fenceStripped = raw
    .replace(/^```(?:json|JSON)?\s*\n?/, '')
    .replace(/\n?\s*```$/, '')
    .trim();

  const candidates = [raw, fenceStripped];

  const fenceMatch = raw.match(/```(?:json|JSON)?\s*([\s\S]*?)\s*```/);
  if (fenceMatch && fenceMatch[1]) {
    candidates.push(fenceMatch[1].trim());
  }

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
    throw new OcrProviderError('Endpoint URL is empty.', {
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
 * Derives the OpenAI-compatible `/models` discovery endpoint from a chat or base URL.
 */
export function normalizeOpenAIModelsUrl(baseUrl) {
  let clean = String(baseUrl || '').trim();
  if (!clean) {
    throw new OcrProviderError('Endpoint URL is empty.', {
      providerId: 'custom',
      isAuthError: true,
    });
  }
  clean = clean.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(clean)) {
    return clean.replace(/\/chat\/completions$/i, '/models');
  }
  if (/\/models$/i.test(clean)) {
    return clean;
  }
  return `${clean}/models`;
}

/**
 * Google Gemini Vision adapter:
 * - For OCR scans: starts with temperature=0, responseMimeType='application/json',
 *   responseSchema, and thinkingConfig={thinkingBudget:0}. If Gemini returns HTTP 400
 *   due to thinkingConfig or schema strictness, automatically retries once with a
 *   minimal JSON prompt payload ({ temperature: 0 }).
 * - For Test Keys ping (isTestPing=true or base64Jpeg===null): sends a minimal text-only
 *   ping WITHOUT thinkingConfig, responseSchema, or responseMimeType.
 */
export async function callGemini(base64Jpeg, apiKey, model, prompt, options = {}) {
  const cleanKey = String(apiKey || '').trim();
  const cleanModel = String(model || 'gemini-3.5-flash-lite').trim();
  const timeoutMs = Number(options.timeoutMs) || QUEUE_CONFIG.REQUEST_TIMEOUT_MS;
  const endpointBase = String(options.endpoint || GEMINI_ENDPOINT_BASE).trim().replace(/\/+$/, '');
  const isPing = Boolean(options.isTestPing || base64Jpeg === null);

  if (!cleanKey) {
    throw new OcrProviderError('Missing Gemini API key.', {
      providerId: 'gemini',
      isAuthError: true,
    });
  }
  if (!cleanModel) {
    throw new OcrProviderError('Gemini model name is empty.', {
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

  const sendRequest = async (modeType) => {
    let generationConfig;
    if (modeType === 'ping') {
      generationConfig = { temperature: 0, maxOutputTokens: 16 };
    } else if (modeType === 'minimal') {
      generationConfig = { temperature: 0 };
    } else {
      generationConfig = {
        temperature: 0,
        responseMimeType: 'application/json',
        responseSchema: RESPONSE_SCHEMA,
        thinkingConfig: { thinkingBudget: 0 },
      };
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
        isAbort ? 'Request timed out' : 'Network error (check internet/CORS)',
        { providerId: 'gemini', status: 0, isNetworkError: true }
      );
    } finally {
      clearTimeout(timer);
    }
  };

  let response = await sendRequest(isPing ? 'ping' : 'full');
  if (!response.ok) {
    let detail = await extractHttpErrorDetail(response, cleanKey);
    const looksLikeAuth =
      response.status === 401 ||
      response.status === 403 ||
      (response.status === 400 && /api[_ ]?key/i.test(detail.rawDetail));

    // Safe OCR fallback: if 400 due to thinkingConfig, responseSchema, or JSON-mode strictness,
    // retry once with minimal JSON prompt payload ({ temperature: 0 })
    if (!isPing && response.status === 400 && !looksLikeAuth) {
      response = await sendRequest('minimal');
      if (!response.ok) {
        detail = await extractHttpErrorDetail(response, cleanKey);
      }
    }

    if (!response.ok) {
      const isAuth =
        response.status === 401 ||
        response.status === 403 ||
        (response.status === 400 && /api[_ ]?key/i.test(detail.rawDetail));
      throw new OcrProviderError(detail.formatted, {
        providerId: 'gemini',
        status: response.status,
        rawMessage: detail.rawDetail,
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

  if (isPing) {
    return { ok: true, text: rawText || 'OK' };
  }

  return parseModelJsonResponse(rawText, 'gemini');
}

/**
 * Unified OpenAI-compatible Vision adapter for Mistral AI, GitHub Models,
 * OpenRouter, NVIDIA NIM, Ollama, and any `/chat/completions` endpoint.
 */
export async function callOpenAICompatible(base64Jpeg, baseUrl, apiKey, model, prompt, options = {}) {
  const providerId = options.providerId || 'openai';
  const cleanKey = String(apiKey || '').trim();
  const cleanModel = String(model || '').trim();
  const timeoutMs = Number(options.timeoutMs) || QUEUE_CONFIG.REQUEST_TIMEOUT_MS;
  const isPing = Boolean(options.isTestPing || base64Jpeg === null);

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
      isAbort ? 'Request timed out' : 'Network error (check CORS or connectivity)',
      { providerId, status: 0, isNetworkError: true }
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const detail = await extractHttpErrorDetail(response, cleanKey);
    const isAuth = response.status === 401 || response.status === 403;
    throw new OcrProviderError(detail.formatted, {
      providerId,
      status: response.status,
      rawMessage: detail.rawDetail,
      shouldCooldown: shouldCooldownForStatus(response.status),
      isAuthError: isAuth,
    });
  }

  const payload = await response.json();
  const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
  const content = choice && choice.message ? choice.message.content : '';

  if (isPing) {
    return { ok: true, text: flattenMessageContent(content) || 'OK' };
  }

  return parseModelJsonResponse(content, providerId);
}

/**
 * Live Model Auto-Discovery:
 * - Gemini: GET /v1beta/models?key=... filtered to `generateContent` support.
 * - OpenAI-compatible (Mistral, GitHub Models, OpenRouter, Custom): GET {baseUrl}/models.
 */
export async function fetchProviderModels(providerConfig, timeoutMs = 15000) {
  const cleanKey = String(providerConfig?.apiKey || '').trim();
  const cleanEndpoint = String(providerConfig?.endpoint || '').trim();
  const providerId = providerConfig?.id || 'custom';

  if (providerId !== 'custom' && !cleanKey) {
    return {
      id: providerId,
      ok: false,
      status: 0,
      models: [],
      message: 'Enter an API key first to fetch models.',
    };
  }
  if (providerId === 'custom' && !cleanEndpoint) {
    return {
      id: providerId,
      ok: false,
      status: 0,
      models: [],
      message: 'Enter a Base URL first to fetch models.',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (providerConfig.adapter === 'gemini') {
      const base = (cleanEndpoint || GEMINI_ENDPOINT_BASE).replace(/\/+$/, '');
      const url = `${base}?key=${encodeURIComponent(cleanKey)}`;
      const response = await fetch(url, { method: 'GET', signal: controller.signal });
      if (!response.ok) {
        const detail = await extractHttpErrorDetail(response, cleanKey);
        return {
          id: providerId,
          ok: false,
          status: detail.status,
          models: [],
          message: detail.formatted,
        };
      }
      const data = await response.json();
      const rawList = Array.isArray(data && data.models) ? data.models : [];
      const models = Array.from(
        new Set(
          rawList
            .filter(
              (m) =>
                m &&
                typeof m.name === 'string' &&
                (!Array.isArray(m.supportedGenerationMethods) ||
                  m.supportedGenerationMethods.includes('generateContent'))
            )
            .map((m) => m.name.replace(/^models\//, '').trim())
            .filter(Boolean)
        )
      );
      return {
        id: providerId,
        ok: true,
        status: 200,
        models,
        message: `Found ${models.length} generateContent model${models.length === 1 ? '' : 's'}`,
      };
    }

    // OpenAI-compatible (Mistral, GitHub Models, OpenRouter, Custom)
    const modelsUrl = normalizeOpenAIModelsUrl(cleanEndpoint);
    const headers = {};
    if (cleanKey) {
      headers.Authorization = `Bearer ${cleanKey}`;
    }
    if (/openrouter\.ai/i.test(modelsUrl)) {
      headers['X-Title'] = 'Nepal Bill Scanner';
      if (typeof window !== 'undefined' && window.location && window.location.origin) {
        headers['HTTP-Referer'] = window.location.origin;
      }
    }

    const response = await fetch(modelsUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await extractHttpErrorDetail(response, cleanKey);
      return {
        id: providerId,
        ok: false,
        status: detail.status,
        models: [],
        message: detail.formatted,
      };
    }

    const json = await response.json();
    const list = Array.isArray(json)
      ? json
      : Array.isArray(json && json.data)
      ? json.data
      : Array.isArray(json && json.models)
      ? json.models
      : [];

    const models = Array.from(
      new Set(
        list
          .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (item && typeof item === 'object') {
              return String(item.id || item.name || item.model || '').trim();
            }
            return '';
          })
          .map((name) => name.replace(/^models\//, ''))
          .filter(Boolean)
      )
    );

    return {
      id: providerId,
      ok: true,
      status: 200,
      models,
      message: `Found ${models.length} model${models.length === 1 ? '' : 's'}`,
    };
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    return {
      id: providerId,
      ok: false,
      status: 0,
      models: [],
      message: isAbort ? 'Timed out fetching models' : 'Network/CORS error fetching models',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Smart Waterfall Failover Router.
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
 * Minimal universal text-only API key test ("Reply OK") WITHOUT thinkingConfig,
 * responseSchema, or responseMimeType. Surfaces exact HTTP status + error message.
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

  const pingPrompt = 'Reply OK';
  const started = performance.now();
  try {
    if (providerConfig.adapter === 'gemini') {
      await callGemini(null, providerConfig.apiKey, providerConfig.model, pingPrompt, {
        endpoint: providerConfig.endpoint,
        timeoutMs,
        isTestPing: true,
      });
    } else {
      await callOpenAICompatible(
        null,
        providerConfig.endpoint,
        providerConfig.apiKey,
        providerConfig.model,
        pingPrompt,
        { providerId: providerConfig.id, timeoutMs, isTestPing: true }
      );
    }
    const latencyMs = Math.round(performance.now() - started);
    cooldownMap.delete(providerConfig.id);
    return {
      id: providerConfig.id,
      ok: true,
      skipped: false,
      latencyMs,
      status: 200,
      message: `200 OK (${latencyMs}ms)`,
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
      message: err && err.message ? err.message : 'Request failed',
    };
  }
}
