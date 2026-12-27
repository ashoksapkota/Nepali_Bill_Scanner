export const APP_VERSION = 'v1.5.0';
export const APP_BUILD_TIME = '2026-12-27 11:55 NPT';

export const STORAGE_KEYS = Object.freeze({
  API_KEY: 'nbs_gemini_api_key',
  MODEL: 'nbs_gemini_model',
  ACTIVE_MODE: 'nbs_active_mode',
  PROVIDER_VAULT: 'nbs_ocr_providers_v1',
  OCR_ENGINE: 'nbs_ocr_engine',
});

export const OCR_ENGINES = Object.freeze({
  OFFLINE: 'offline',
  CLOUD: 'cloud',
});

export const MODELS = Object.freeze([
  {
    id: 'gemini-3.5-flash-lite',
    label: 'gemini-3.5-flash-lite',
    description: 'Fast — High-speed printed & clear bills',
  },
  {
    id: 'gemini-3.8-flash',
    label: 'gemini-3.8-flash',
    description: 'Accurate — Messy handwriting & faded carbon copies',
  },
  {
    id: 'gemini-helium',
    label: 'gemini-helium',
    description: 'Fallback — Gemini Helium model option',
  },
]);

export const DEFAULT_MODEL = MODELS[0].id;

export const PROVIDER_DEFAULTS = Object.freeze([
  {
    id: 'gemini',
    name: 'Google Gemini (Free Tier)',
    shortLabel: 'Gemini',
    adapter: 'gemini',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/models',
    model: 'gemini-3.5-flash-lite',
    modelOptions: ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-helium'],
    enabled: true,
    apiKey: '',
    placeholder: 'AIza...',
    help: 'Default fastest OCR; tap Fetch Models to list all live Gemini models',
  },
  {
    id: 'mistral',
    name: 'Mistral AI (Free Tier)',
    shortLabel: 'Mistral',
    adapter: 'openai',
    endpoint: 'https://api.mistral.ai/v1/chat/completions',
    model: 'mistral-small-latest',
    modelOptions: ['mistral-small-latest'],
    enabled: true,
    apiKey: '',
    placeholder: 'Mistral API key',
    help: 'Strong vision OCR backup (Mistral Small / Pixtral via Fetch Models)',
  },
  {
    id: 'github',
    name: 'GitHub Models (Free)',
    shortLabel: 'GitHub',
    adapter: 'openai',
    endpoint: 'https://models.inference.ai.azure.com/chat/completions',
    model: 'gpt-4o-mini',
    modelOptions: ['gpt-4o-mini'],
    enabled: true,
    apiKey: '',
    placeholder: 'github_pat_...',
    help: 'Uses GitHub personal access token with models scope',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter (:free)',
    shortLabel: 'OpenRouter',
    adapter: 'openai',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'openrouter/free',
    modelOptions: ['openrouter/free'],
    enabled: true,
    apiKey: '',
    placeholder: 'sk-or-v1-...',
    help: 'Auto-routes free community models (or pick any via Fetch Models)',
  },
  {
    id: 'custom',
    name: 'Custom OpenAI-Compatible',
    shortLabel: 'Custom',
    adapter: 'openai',
    endpoint: '',
    model: '',
    modelOptions: [],
    enabled: false,
    apiKey: '',
    placeholder: 'Optional API key (blank for local Ollama)',
    help: 'NVIDIA NIM, local Ollama, vLLM, or any /chat/completions endpoint',
  },
]);

export const MODES = Object.freeze({
  PURCHASE: 'PURCHASE',
  SALES: 'SALES',
});

export const BILL_TYPES = Object.freeze([
  'VAT',
  'PAN',
  'ABBR_VAT',
  'CREDIT_NOTE',
  'ESTIMATE',
]);

export const IRD = Object.freeze({
  ABBR_VAT_LIMIT: 10000,
  ANNEX_13_THRESHOLD: 100000,
  VAT_RATE: 0.13,
  MATH_TOLERANCE: 1,
  VAT_CHECK_TOLERANCE: 2,
});

export const IMAGE_CONFIG = Object.freeze({
  MAX_EDGE: 1280,
  JPEG_QUALITY: 0.72,
  CONTRAST_FACTOR: 1.3,
});

export const GEMINI_ENDPOINT_BASE =
  'https://generativelanguage.googleapis.com/v1beta/models';

export const QUEUE_CONFIG = Object.freeze({
  INITIAL_BACKOFF_MS: 2000,
  MAX_BACKOFF_MS: 60000,
  REQUEST_TIMEOUT_MS: 30000,
});

const VALID_MODEL_IDS = new Set(MODELS.map((m) => m.id));

function safeGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemove(key) {
  try {
    window.localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function getApiKey() {
  return (safeGet(STORAGE_KEYS.API_KEY) || '').trim();
}

export function setApiKey(key) {
  const trimmed = String(key || '').trim();
  if (!trimmed) {
    return safeRemove(STORAGE_KEYS.API_KEY);
  }
  return safeSet(STORAGE_KEYS.API_KEY, trimmed);
}

export function getSelectedModel() {
  const stored = safeGet(STORAGE_KEYS.MODEL);
  if (stored && VALID_MODEL_IDS.has(stored)) {
    return stored;
  }
  return DEFAULT_MODEL;
}

export function setSelectedModel(modelId) {
  const chosen = VALID_MODEL_IDS.has(modelId) ? modelId : DEFAULT_MODEL;
  safeSet(STORAGE_KEYS.MODEL, chosen);
  return chosen;
}

export function getActiveMode() {
  const stored = safeGet(STORAGE_KEYS.ACTIVE_MODE);
  return stored === MODES.SALES ? MODES.SALES : MODES.PURCHASE;
}

export function setActiveMode(mode) {
  const valid = mode === MODES.SALES ? MODES.SALES : MODES.PURCHASE;
  safeSet(STORAGE_KEYS.ACTIVE_MODE, valid);
  return valid;
}

export function getOcrEngine() {
  const stored = safeGet(STORAGE_KEYS.OCR_ENGINE);
  return stored === OCR_ENGINES.CLOUD ? OCR_ENGINES.CLOUD : OCR_ENGINES.OFFLINE;
}

export function setOcrEngine(engine) {
  const valid = engine === OCR_ENGINES.CLOUD ? OCR_ENGINES.CLOUD : OCR_ENGINES.OFFLINE;
  safeSet(STORAGE_KEYS.OCR_ENGINE, valid);
  return valid;
}

export function isProviderConfigured(provider) {
  if (!provider) return false;
  const model = String(provider.model || '').trim();
  const apiKey = String(provider.apiKey || '').trim();
  const endpoint = String(provider.endpoint || '').trim();
  if (!model) return false;
  if (provider.id === 'custom') {
    return Boolean(endpoint);
  }
  return Boolean(apiKey);
}

/**
 * Reads the ordered Multi-Provider Key Vault from localStorage, merging onto
 * defaults and migrating any legacy single Gemini API key/model on first load.
 */
export function getProviderConfigs() {
  let savedList = null;
  const raw = safeGet(STORAGE_KEYS.PROVIDER_VAULT);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        savedList = parsed;
      }
    } catch {
      savedList = null;
    }
  }

  const savedById = new Map();
  if (savedList) {
    for (const item of savedList) {
      if (item && typeof item.id === 'string') {
        savedById.set(item.id, item);
      }
    }
  }

  const legacyGeminiKey = getApiKey();
  const legacyGeminiModel = getSelectedModel();

  return PROVIDER_DEFAULTS.map((def) => {
    const saved = savedById.get(def.id);
    if (saved) {
      let modelVal =
        typeof saved.model === 'string' && saved.model.trim() ? saved.model.trim() : def.model;
      // Migrate deprecated defaults automatically
      if (def.id === 'mistral' && modelVal === 'pixtral-12b-2409') {
        modelVal = def.model;
      } else if (def.id === 'openrouter' && modelVal === 'nvidia/nemotron-3.5-super-vl:free') {
        modelVal = def.model;
      }
      return {
        ...def,
        enabled: typeof saved.enabled === 'boolean' ? saved.enabled : def.enabled,
        apiKey: typeof saved.apiKey === 'string' ? saved.apiKey.trim() : def.apiKey,
        model: modelVal,
        endpoint:
          def.id === 'custom' && typeof saved.endpoint === 'string'
            ? saved.endpoint.trim()
            : def.endpoint,
      };
    }
    if (def.id === 'gemini' && !savedList && legacyGeminiKey) {
      return {
        ...def,
        apiKey: legacyGeminiKey,
        model: legacyGeminiModel || def.model,
      };
    }
    return { ...def };
  });
}

/**
 * Persists the Multi-Provider Key Vault to localStorage and mirrors the Gemini
 * entry into legacy keys for backward compatibility.
 */
export function saveProviderConfigs(configs) {
  const byId = new Map();
  if (Array.isArray(configs)) {
    for (const item of configs) {
      if (item && typeof item.id === 'string') {
        byId.set(item.id, item);
      }
    }
  }

  const normalized = PROVIDER_DEFAULTS.map((def) => {
    const item = byId.get(def.id) || {};
    return {
      id: def.id,
      enabled: typeof item.enabled === 'boolean' ? item.enabled : def.enabled,
      apiKey: typeof item.apiKey === 'string' ? item.apiKey.trim() : '',
      model:
        def.id === 'custom'
          ? String(item.model || '').trim()
          : String(item.model || def.model).trim() || def.model,
      endpoint:
        def.id === 'custom'
          ? String(item.endpoint || '').trim()
          : def.endpoint,
    };
  });

  safeSet(STORAGE_KEYS.PROVIDER_VAULT, JSON.stringify(normalized));

  const gemini = normalized.find((p) => p.id === 'gemini');
  if (gemini) {
    setApiKey(gemini.apiKey);
    if (VALID_MODEL_IDS.has(gemini.model)) {
      setSelectedModel(gemini.model);
    }
  }

  return getProviderConfigs();
}

export function getEnabledConfiguredProviders() {
  return getProviderConfigs().filter((p) => p.enabled && isProviderConfigured(p));
}

export function hasAnyConfiguredProvider() {
  return getEnabledConfiguredProviders().length > 0;
}
