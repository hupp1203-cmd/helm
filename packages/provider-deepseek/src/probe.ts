import {
  PROVIDER_PRESETS,
  resolvePresetConfig,
  type PresetOverrides,
  type ProviderPresetName,
  type ProviderProtocol,
} from "./presets.js";
import {
  normalizeAnthropicURL,
  type AnthropicAuthStyle,
} from "./anthropic-provider.js";

// ── Types ──────────────────────────────────────────────────────────────────

export interface ProbeProviderOptions extends PresetOverrides {
  /** Provider preset to probe (e.g. "openai", "anthropic", "cloudbase-anthropic"). */
  provider: ProviderPresetName;
  /** Optional Anthropic auth header style override ("x-api-key" | "bearer" | "auto"). */
  authStyle?: AnthropicAuthStyle;
  /** Optional Anthropic API version header override. Default: "2023-06-01". */
  anthropicVersion?: string;
  /** Request timeout in milliseconds. Default: 10000. */
  timeoutMs?: number;
  /** Optional external abort signal. */
  signal?: AbortSignal;
  /** Optional fetch implementation override (for testing). Defaults to `globalThis.fetch`. */
  fetchFn?: typeof fetch;
}

export interface ProbeProviderResult {
  ok: boolean;
  provider: ProviderPresetName;
  protocol: ProviderProtocol;
  model: string;
  requestedModel?: string;
  baseUrl: string;
  statusCode?: number;
  latencyMs: number;
  error?: string;
  errorCategory?: string;
  hint?: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

// ── Helpers ────────────────────────────────────────────────────────────────

function normalizeOpenAIChatURL(baseURL: string): string {
  const trimmed = baseURL.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

function resolveAnthropicAuthStyle(
  authStyle: AnthropicAuthStyle | undefined,
  baseURL: string,
): "x-api-key" | "bearer" {
  if (authStyle === "bearer" || authStyle === "x-api-key") {
    return authStyle;
  }
  return baseURL.toLowerCase().includes("tcloudbasegateway.com")
    ? "bearer"
    : "x-api-key";
}

/** Scrub any raw API key or Bearer/x-api-key credentials from probe diagnostics. */
function redactSecrets(text: string, apiKey?: string): string {
  let out = text;
  if (apiKey && apiKey.length >= 4) {
    out = out.split(apiKey).join("[REDACTED]");
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]");
  out = out.replace(/(x-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]");
  out = out.replace(/(authorization["']?\s*[:=]\s*["']?Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]");
  return out;
}

function extractBodyErrorMessage(bodyText: string, status: number, statusText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.error === "object" && rec.error !== null) {
          const nested = rec.error as Record<string, unknown>;
          if (typeof nested.message === "string" && nested.message.trim()) {
            return nested.message.trim();
          }
        }
        if (typeof rec.error === "string" && rec.error.trim()) {
          return rec.error.trim();
        }
        if (typeof rec.message === "string" && rec.message.trim()) {
          return rec.message.trim();
        }
      }
    } catch {
      // Not JSON — fall back to raw snippet
    }
    return trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed;
  }
  return statusText ? `HTTP ${status} ${statusText}` : `HTTP ${status}`;
}

function classifyProbeHttpFailure(status: number): { errorCategory: string; hint: string } {
  if (status === 401 || status === 403) {
    return {
      errorCategory: "auth_failure",
      hint: "Verify your API key/token and that it has access to this model and endpoint.",
    };
  }
  if (status === 404) {
    return {
      errorCategory: "not_found",
      hint: "Endpoint or model not found. Verify --base-url and --model.",
    };
  }
  if (status === 429) {
    return {
      errorCategory: "rate_limit",
      hint: "Rate limited by provider. Retry shortly or check account quota.",
    };
  }
  if (status === 408 || status === 504) {
    return {
      errorCategory: "timeout",
      hint: "Upstream provider timed out. Retry or increase probe timeout.",
    };
  }
  if (status >= 500) {
    return {
      errorCategory: "server_error",
      hint: "Provider returned a server error. Retry shortly.",
    };
  }
  return {
    errorCategory: "bad_request",
    hint: "Provider rejected the probe request. Check model ID and endpoint compatibility.",
  };
}

function classifyProbeTransportError(
  err: unknown,
  timedOut: boolean,
  timeoutMs: number,
): { error: string; errorCategory: string; hint: string } {
  const rawMsg = err instanceof Error ? err.message : String(err);
  if (timedOut) {
    return {
      error: `Probe timed out after ${timeoutMs}ms`,
      errorCategory: "timeout",
      hint: "Check network connectivity, --base-url, or increase timeout.",
    };
  }
  const name = err instanceof Error ? err.name : "";
  const code =
    typeof err === "object" && err !== null
      ? typeof (err as Record<string, unknown>).code === "string"
        ? String((err as Record<string, unknown>).code)
        : typeof (err as { cause?: { code?: unknown } }).cause?.code === "string"
          ? String((err as { cause: { code: string } }).cause.code)
          : undefined
      : undefined;

  if (name === "AbortError") {
    return {
      error: rawMsg || "Probe aborted",
      errorCategory: "aborted",
      hint: "Probe request was cancelled before completion.",
    };
  }
  if (
    name === "TimeoutError" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT"
  ) {
    return {
      error: rawMsg || `Probe timed out after ${timeoutMs}ms`,
      errorCategory: "timeout",
      hint: "Check network connectivity, --base-url, or increase timeout.",
    };
  }
  return {
    error: rawMsg || "Network error during provider probe",
    errorCategory: "network",
    hint: "Could not reach provider endpoint. Check --base-url, DNS, and proxy/firewall settings.",
  };
}

// ── Public probe function ──────────────────────────────────────────────────

/**
 * Send a minimal non-streaming `max_tokens: 1` connectivity & auth check against
 * any Helm provider preset (OpenAI-compatible or native Anthropic Messages API).
 * Never throws on HTTP/network/config failures and never leaks credentials.
 */
export async function probeProvider(
  options: ProbeProviderOptions,
): Promise<ProbeProviderResult> {
  const startMs = Date.now();
  const presetMeta = PROVIDER_PRESETS[options.provider];
  const fallbackProtocol: ProviderProtocol = presetMeta?.protocol ?? "openai";
  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? globalThis.fetch;

  let resolved;
  try {
    resolved = resolvePresetConfig(options.provider, {
      apiKey: options.apiKey,
      model: options.model,
      baseURL: options.baseURL,
      maxTokens: options.maxTokens,
      defaultHeaders: options.defaultHeaders,
      env: options.env,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      provider: options.provider,
      protocol: fallbackProtocol,
      model: options.model?.trim() || presetMeta?.defaultModel || "",
      ...(options.model?.trim() ? { requestedModel: options.model.trim() } : {}),
      baseUrl: options.baseURL?.trim() || presetMeta?.baseURL || "",
      latencyMs: Math.max(0, Date.now() - startMs),
      error: redactSecrets(rawMsg, options.apiKey),
      errorCategory: "config",
      hint: presetMeta
        ? `Set ${presetMeta.apiKeyEnv} (and base URL if required) or pass --api-key / --base-url.`
        : "Check provider preset name and configuration.",
    };
  }

  const protocol = resolved.preset.protocol;
  const endpointURL =
    protocol === "anthropic"
      ? normalizeAnthropicURL(resolved.baseURL)
      : normalizeOpenAIChatURL(resolved.baseURL);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };

  if (protocol === "anthropic") {
    headers["anthropic-version"] = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    const authStyle = resolveAnthropicAuthStyle(
      options.authStyle ?? resolved.preset.authStyle,
      resolved.baseURL,
    );
    if (authStyle === "bearer") {
      headers["Authorization"] = `Bearer ${resolved.apiKey}`;
    } else {
      headers["x-api-key"] = resolved.apiKey;
    }
  } else {
    headers["Authorization"] = `Bearer ${resolved.apiKey}`;
  }

  if (resolved.defaultHeaders) {
    for (const [k, v] of Object.entries(resolved.defaultHeaders)) {
      const lower = k.toLowerCase();
      for (const existingKey of Object.keys(headers)) {
        if (existingKey.toLowerCase() === lower && existingKey !== k) {
          delete headers[existingKey];
        }
      }
      headers[k] = v;
    }
  }

  const body = JSON.stringify({
    model: resolved.model,
    max_tokens: 1,
    messages: [{ role: "user", content: "ping" }],
    stream: false,
  });

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  let onExternalAbort: (() => void) | undefined;
  if (options.signal) {
    onExternalAbort = () => controller.abort();
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
    if (options.signal.aborted) {
      controller.abort();
    }
  }

  const requestedModelField =
    resolved.rawModel && resolved.rawModel !== resolved.model
      ? { requestedModel: resolved.rawModel }
      : {};

  try {
    const response = await fetchFn(endpointURL, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startMs);

    if (response.ok) {
      // Drain/cancel body cleanly so sockets are not leaked
      await response.body?.cancel().catch(() => {});
      return {
        ok: true,
        provider: options.provider,
        protocol,
        model: resolved.model,
        ...requestedModelField,
        baseUrl: resolved.baseURL,
        statusCode: response.status,
        latencyMs,
      };
    }

    const bodyText = await response.text().catch(() => "");
    const rawError = extractBodyErrorMessage(bodyText, response.status, response.statusText);
    const safeError = redactSecrets(rawError, resolved.apiKey);
    const { errorCategory, hint } = classifyProbeHttpFailure(response.status);

    return {
      ok: false,
      provider: options.provider,
      protocol,
      model: resolved.model,
      ...requestedModelField,
      baseUrl: resolved.baseURL,
      statusCode: response.status,
      latencyMs,
      error: safeError,
      errorCategory,
      hint,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startMs);
    const classified = classifyProbeTransportError(err, timedOut, timeoutMs);
    return {
      ok: false,
      provider: options.provider,
      protocol,
      model: resolved.model,
      ...requestedModelField,
      baseUrl: resolved.baseURL,
      latencyMs,
      error: redactSecrets(classified.error, resolved.apiKey),
      errorCategory: classified.errorCategory,
      hint: classified.hint,
    };
  } finally {
    clearTimeout(timer);
    if (options.signal && onExternalAbort) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}
