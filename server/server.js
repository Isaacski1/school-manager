import fs from "fs";
import os from "os";
import path from "path";
import v8 from "v8";
import { fileURLToPath } from "url";
import express from "express";
import admin from "firebase-admin";
import cors from "cors";
import dotenv from "dotenv";
import crypto from "crypto";
import rateLimit from "express-rate-limit";
import {
  createTermRolloverService,
  TERM_ROLLOVER_INTERVAL_MS,
} from "./termRollover.js";
import { createManualPaymentService } from "./manualPayment.js";
import {
  loadCarryForwardReview,
  publishCarryForwardReview,
} from "./carryForwardReview.js";
import {
  createPaymentVerificationService,
  PaymentVerificationError,
} from "./paymentVerification.js";
import { createSecurityLoginLogHandler } from "./securityLoginLog.js";
import { sumDemandedAmounts } from "../services/ledgerFeeAssignment.js";
import { authorizeWebhookRequest } from "./paystackWebhookSecurity.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, ".env.local") });
dotenv.config({ path: path.join(__dirname, ".env") });
dotenv.config({ path: path.join(__dirname, "..", ".env") });

const NVIDIA_MODEL = String(process.env.NVIDIA_MODEL || "nvidia/nemotron-3.5-lightning-30b-a3b").trim();
const AI_PROVIDER = String(process.env.AI_PROVIDER || "nvidia").trim();
const AI_MODEL = String(process.env.AI_MODEL || NVIDIA_MODEL).trim();
const readOptionalPositiveInteger = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
};
const NVIDIA_AI_QUOTA_LIMITS = Object.freeze({
  requestsPerMinute: readOptionalPositiveInteger(
    process.env.NVIDIA_AI_FREE_RPM_LIMIT,
  ),
  tokensPerMinute: readOptionalPositiveInteger(
    process.env.NVIDIA_AI_FREE_TPM_LIMIT,
  ),
  requestsPerDay: readOptionalPositiveInteger(
    process.env.NVIDIA_AI_FREE_RPD_LIMIT,
  ),
});
let nvidiaClient = null;

const getNvidiaApiKey = () => {
  const apiKey = String(process.env.NVIDIA_API_KEY || "").trim();
  if (!apiKey) {
    const error = new Error("NVIDIA API key is not configured");
    error.code = "NVIDIA_AI_NOT_CONFIGURED";
    throw error;
  }
  return apiKey;
};

const getNvidiaModel = () => NVIDIA_MODEL;

import { registerProvider, resolveProvider } from "./aiProvider.js";
import { NvidiaProvider } from "./aiProviders/nvidia.js";
import { OpenAiProvider } from "./aiProviders/openai.js";
import { GeminiProvider } from "./aiProviders/gemini.js";

const nvidiaProviderInstance = new NvidiaProvider({
  apiKey: getNvidiaApiKey(),
  model: getNvidiaModel(),
});

registerProvider("nvidia", () => nvidiaProviderInstance);

if (process.env.OPENAI_API_KEY) {
  const openAiProviderInstance = new OpenAiProvider({
    apiKey: String(process.env.OPENAI_API_KEY).trim(),
    model: String(process.env.OPENAI_MODEL || "gpt-4o-mini").trim(),
  });
  registerProvider("openai", () => openAiProviderInstance);
}

if (process.env.GEMINI_API_KEY) {
  const geminiProviderInstance = new GeminiProvider({
    apiKey: String(process.env.GEMINI_API_KEY).trim(),
    model: String(process.env.GEMINI_MODEL || "gemini-3.7-flash").trim(),
  });
  registerProvider("gemini", () => geminiProviderInstance);
}

const resolveAiProvider = (providerName, modelOverride) => {
  const name = String(providerName || AI_PROVIDER || "nvidia").trim();
  const provider = resolveProvider(name);
  if (typeof provider.complete !== "function") {
    throw new Error(`AI provider "${name}" does not implement the complete() method`);
  }
  return { provider, model: String(modelOverride || AI_MODEL || "").trim() };
};

const getAiApiKey = () => {
  const provider = String(AI_PROVIDER || "nvidia").trim();
  if (provider === "nvidia") {
    return getNvidiaApiKey();
  }
  return String(process.env.AI_API_KEY || "").trim();
};

const AI_TIMING_LOGGING_ENABLED = String(process.env.AI_TIMING_LOGGING || "false").toLowerCase() === "true";

const generateAiRequestId = () => {
  const timestamp = Date.now().toString(36);
  const random = crypto.randomBytes(4).toString("hex");
  return `ai_${timestamp}_${random}`;
};

const logAiTiming = (event, data = {}) => {
  if (!AI_TIMING_LOGGING_ENABLED) return;
  const logLine = {
    event,
    timestamp: new Date().toISOString(),
    ...data,
  };
  console.log(`[AI_TIMING] ${event} ${JSON.stringify(logLine).slice(0, 500)}`);
};

const logAiError = (scope, error) => {
  console.error(`[${scope}] AI request failed:`, {
    name: error?.name || "Error",
    code: error?.code || error?.status || null,
    status: error?.status || error?.response?.status || null,
    message: String(error?.message || error || "Unknown AI error").slice(
      0,
      500,
    ),
  });
};

const generateNvidiaJson = async ({
  systemInstruction,
  messages,
  temperature = 0.2,
  maxOutputTokens = 900,
  timeoutMs = 15000,
  telemetryContext = {},
  tools = null,
  toolChoice = null,
  providerName,
  modelOverride,
}) => {
  const { provider, model } = resolveAiProvider(providerName, modelOverride);
  const effectiveTimeoutMs = Math.max(3000, timeoutMs);
  const requestStartedAt = Date.now();
  const contents = (Array.isArray(messages) ? messages : [])
    .filter(
      (message) =>
        message &&
        ["user", "assistant", "system", "tool"].includes(
          String(message.role || ""),
        ) &&
        (message.role !== "tool" || String(message.tool_call_id || "").trim()),
    )
    .map((message) => {
      const base = {
        role: message.role,
      };
      if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
        base.tool_calls = message.tool_calls;
        base.content = message.content;
      } else if (message.role === "tool") {
        base.tool_call_id = String(message.tool_call_id || "").trim();
        base.content = String(message.content || "").trim();
      } else {
        base.content = String(message.content || "").trim();
      }
      return base;
    });

  const apiMessages = [];
  if (typeof systemInstruction === "string" && systemInstruction.trim()) {
    apiMessages.push({
      role: "system",
      content: systemInstruction.trim(),
    });
  }
  apiMessages.push(...contents);

  const requestBody = {
    model,
    messages: apiMessages,
    temperature,
    max_tokens: maxOutputTokens,
  };
  if (tools && Array.isArray(tools) && tools.length > 0) {
    requestBody.tools = tools;
  }
  if (toolChoice) {
    requestBody.tool_choice = toolChoice;
  } else if (tools && Array.isArray(tools) && tools.length > 0) {
    requestBody.tool_choice = "auto";
  }

  const payloadBytes = Buffer.byteLength(JSON.stringify(requestBody), "utf8");
  const requestConstructionMs = Date.now() - requestStartedAt;

  logAiTiming("AI_MODEL_REQUEST_BUILT", {
    requestId: telemetryContext?.actorUid || "unknown",
    schoolId: telemetryContext?.schoolId || null,
    payloadBytes,
    messageCount: apiMessages.length,
    toolCount: Array.isArray(tools) ? tools.length : 0,
    requestConstructionMs,
  });

  let providerResult;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    try {
      const modelStart = Date.now();
      logAiTiming("AI_MODEL_START", {
        requestId: telemetryContext?.actorUid || "unknown",
        schoolId: telemetryContext?.schoolId || null,
        model,
        effectiveTimeoutMs,
        payloadBytes,
        messageCount: apiMessages.length,
        toolCount: Array.isArray(tools) ? tools.length : 0,
      });
      providerResult = await provider.complete({
        systemInstruction,
        messages,
        temperature,
        maxOutputTokens,
        timeoutMs,
        tools,
        toolChoice,
        telemetryContext,
      });
      const firstByteMs = providerResult.timing?.firstByteMs || Date.now() - modelStart;
      logAiTiming("AI_MODEL_FIRST_BYTE", {
        requestId: telemetryContext?.actorUid || "unknown",
        schoolId: telemetryContext?.schoolId || null,
        firstByteMs,
        httpStatus: 200,
      });
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (error) {
    const statusCode = Number(
      error?.status || error?.response?.status || error?.code || 0,
    );
    const errorMessage = String(error?.message || error || "");
    void recordAiTelemetry({
      type: "nvidia_ai_request",
      provider: String(error?.provider || "nvidia"),
      model,
      scope: telemetryContext?.scope || "unknown",
      schoolId: telemetryContext?.schoolId || null,
      actorUid: telemetryContext?.actorUid || null,
      success: false,
      statusCode: Number.isFinite(statusCode) ? statusCode : 0,
      responseMs: Date.now() - requestStartedAt,
      rateLimited:
        statusCode === 429 || /quota|resource exhausted|429/i.test(errorMessage),
      timedOut:
        error?.name === "AbortError" ||
        /timed out|abort|timeout/i.test(errorMessage),
      error: errorMessage.slice(0, 300),
    });
    if (error?.name === "AbortError") {
      const timeoutError = new Error(
        `AI provider did not respond within ${effectiveTimeoutMs} ms`,
      );
      timeoutError.name = "AiTimeoutError";
      timeoutError.code = "NVIDIA_AI_TIMEOUT";
      timeoutError.cause = error;
      throw timeoutError;
    }
    if (error?.code) {
      const mappedError = new Error(error.message || "AI provider request failed");
      mappedError.code = error.code;
      mappedError.status = error.status;
      mappedError.cause = error.cause;
      throw mappedError;
    }
    throw error;
  }

  const text = String(providerResult.content || "").trim();
  const toolCalls = Array.isArray(providerResult.toolCalls) ? providerResult.toolCalls : [];
  const finishReason = String(providerResult.finishReason || "stop");
  const usage = providerResult.usage || {};
  const promptTokens = Number(usage?.promptTokens || usage?.prompt_tokens || 0);
  const outputTokens = Number(usage?.outputTokens || usage?.completion_tokens || 0);
  const totalTokens = Number(usage?.totalTokens || usage?.total_tokens || promptTokens + outputTokens);

  const totalModelMs = providerResult.timing?.totalMs || Date.now() - requestStartedAt;
  const firstByteMs = providerResult.timing?.firstByteMs || totalModelMs;
  const jsonParseMs = 0;

  logAiTiming("AI_MODEL_END", {
    requestId: telemetryContext?.actorUid || "unknown",
    schoolId: telemetryContext?.schoolId || null,
    totalModelMs,
    firstByteMs: totalModelMs - jsonParseMs,
    jsonParseMs,
    httpStatus: 200,
    responseLength: null,
  });

  if (!text && toolCalls.length === 0) {
    const error = new Error("AI provider returned an empty response");
    error.code = "NVIDIA_AI_EMPTY_RESPONSE";
    throw error;
  }
  void recordAiTelemetry({
    type: "nvidia_ai_request",
    provider: String(providerResult.provider || "nvidia"),
    model,
    scope: telemetryContext?.scope || "unknown",
    schoolId: telemetryContext?.schoolId || null,
    actorUid: telemetryContext?.actorUid || null,
    success: true,
    statusCode: 200,
    responseMs: Date.now() - requestStartedAt,
    promptTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    totalTokens: Number.isFinite(totalTokens) ? totalTokens : 0,
  });
  return { text, toolCalls, finishReason, usage: { promptTokens, outputTokens, totalTokens } };
};

const escapeHtml = (unsafe) => {
  return String(unsafe || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
};

const normalizeWhatsappAddress = (addr) => {
  if (!addr) return "";
  let clean = String(addr).trim();
  // Ensure it starts with whatsapp: prefix and a +
  if (!clean.startsWith("whatsapp:")) {
    const phone = clean.startsWith("+") ? clean : "+" + clean;
    clean = `whatsapp:${phone}`;
  } else {
    // If it already has whatsapp: prefix, ensure the phone part has +
    const parts = clean.split(":");
    const phone = parts[1].startsWith("+") ? parts[1] : "+" + parts[1];
    clean = `whatsapp:${phone}`;
  }
  return clean;
};

const parseNumericBalance = (value) => {
  if (value === null || value === undefined) return 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const match = String(value).replace(/,/g, "").match(/-?\d+(\.\d+)?/);
  return match ? Number(match[0]) : 0;
};

const readJsonResponse = async (response) => {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
};

const fetchArkeselBalanceDetails = async (apiKey) => {
  const primaryRes = await fetch("https://sms.arkesel.com/api/v2/clients/balance-details", {
    method: "GET",
    headers: {
      "api-key": apiKey,
      "Content-Type": "application/json",
    },
  });
  const primaryData = await readJsonResponse(primaryRes);

  if (primaryRes.ok && primaryData?.status === "success") {
    const data = primaryData.data || {};
    const smsBalance = parseNumericBalance(data.sms_balance ?? data.balance);
    const mainBalance = parseNumericBalance(data.main_balance);
    return {
      smsBalance,
      mainBalance,
      raw: primaryData,
      source: "v2",
    };
  }

  const fallbackRes = await fetch("https://sms.arkesel.com/sms/api?action=check-balance", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      action: "check-balance",
      api_key: apiKey,
      response: "json",
    }),
  });
  const fallbackData = await readJsonResponse(fallbackRes);

  if (fallbackRes.ok && fallbackData && fallbackData.balance !== undefined) {
    return {
      smsBalance: parseNumericBalance(fallbackData.balance),
      mainBalance: parseNumericBalance(fallbackData.main_balance),
      raw: fallbackData,
      source: "v1",
    };
  }

  const message =
    fallbackData?.message ||
    primaryData?.message ||
    primaryData?.error ||
    `Arkesel balance request failed with status ${primaryRes.status}`;
  const error = new Error(message);
  error.primary = primaryData;
  error.fallback = fallbackData;
  throw error;
};

const app = express();

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
});


app.disable("x-powered-by");
app.set("trust proxy", 1);

const LOCAL_DEV_ORIGINS = [
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];

const PRODUCTION_APP_ORIGINS = [
  "https://schoolmanagergh.com",
  "https://www.schoolmanagergh.com",
];

const PRODUCTION_APP_ORIGIN_REGEXES = [
  /^https:\/\/([a-z0-9-]+\.)?schoolmanagergh\.com$/i,
];

const normalizeOriginValue = (value) =>
  String(value || "").trim().replace(/\/$/, "").toLowerCase();

const collectOrigins = (...values) =>
  values
    .flatMap((value) =>
      typeof value === "string" ? value.split(",") : [],
    )
    .map((value) => normalizeOriginValue(value))
    .filter(Boolean);

const configuredOrigins = collectOrigins(
  process.env.CORS_ALLOWED_ORIGINS,
  process.env.CLIENT_URL,
  process.env.FRONTEND_URL,
  process.env.APP_URL,
  process.env.PUBLIC_APP_URL,
  process.env.SITE_URL,
  process.env.VITE_FRONTEND_URL,
  process.env.VITE_SITE_URL,
);

const allowedOrigins = new Set([
  ...LOCAL_DEV_ORIGINS.map((origin) => normalizeOriginValue(origin)),
  ...PRODUCTION_APP_ORIGINS.map((origin) => normalizeOriginValue(origin)),
  ...configuredOrigins.filter((origin) => !origin.includes("*")),
]);

const wildcardOriginPatterns = configuredOrigins.filter((origin) =>
  origin.includes("*"),
);

const escapeRegex = (value) =>
  String(value || "").replace(/[|\\{}()[\]^$+?.]/g, "\\$&");

const wildcardToRegex = (pattern) => {
  const escaped = escapeRegex(pattern).replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
};

const wildcardOriginRegexes = wildcardOriginPatterns.map(wildcardToRegex);

const isAllowedOrigin = (origin) => {
  if (!origin) return true;
  const normalizedOrigin = normalizeOriginValue(origin);
  if (allowedOrigins.has(normalizedOrigin)) return true;
  if (PRODUCTION_APP_ORIGIN_REGEXES.some((regex) => regex.test(normalizedOrigin))) return true;
  return wildcardOriginRegexes.some((regex) => regex.test(normalizedOrigin));
};

const corsOptions = {
  origin(origin, callback) {
    const allowed = isAllowedOrigin(origin);
    if (origin && !allowed) {
      console.warn("[CORS] Blocked origin:", origin);
    }
    callback(null, allowed);
  },
  methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Authorization",
    "Content-Type",
    "X-Requested-With",
    "X-Paystack-Signature",
  ],
  optionsSuccessStatus: 204,
  preflightContinue: false,
};

app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !isAllowedOrigin(origin)) {
    console.warn("[CORS] Forbidden request origin:", origin, req.method, req.originalUrl);
    return res.status(403).json({
      error:
        "Forbidden: Request origin is not allowed. Configure CORS_ALLOWED_ORIGINS for this deployment.",
    });
  }
  next();
});

app.use((req, res, next) => {
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");

  const forwardedProto = (req.headers["x-forwarded-proto"] || "")
    .toString()
    .split(",")[0]
    .trim();
  if (req.secure || forwardedProto === "https") {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }

  next();
});

const REQUEST_LIMIT = process.env.REQUEST_BODY_LIMIT || "10mb";
app.use(
  express.json({
    limit: REQUEST_LIMIT,
    verify: (req, res, buf) => {
      req.rawBody = buf.toString();
    },
  }),
);

const API_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const API_LIMIT_MAX_REQUESTS = 300;
const AUTH_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const AUTH_LIMIT_MAX_REQUESTS = 120;

const parsePositiveNumber = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const REQUEST_METRICS_RETENTION_MS = Math.max(
  5 * 60 * 1000,
  parsePositiveNumber(process.env.REQUEST_METRICS_RETENTION_MS, 60 * 60 * 1000),
);
const REQUEST_METRICS_MAX_POINTS = Math.max(
  2000,
  Math.floor(parsePositiveNumber(process.env.REQUEST_METRICS_MAX_POINTS, 8000)),
);
const REQUEST_METRICS = [];
let ACTIVE_REQUESTS = 0;
let lastRequestMetricsPruneAt = 0;
const PLATFORM_HEALTH_CACHE_TTL_MS = Math.max(
  30 * 1000,
  parsePositiveNumber(process.env.PLATFORM_HEALTH_CACHE_TTL_MS, 60 * 1000),
);
let platformHealthCache = null;
const ADMIN_MFA_POLICY_CACHE_TTL_MS = Math.max(
  5 * 1000,
  parsePositiveNumber(process.env.ADMIN_MFA_POLICY_CACHE_TTL_MS, 15 * 1000),
);
const ADMIN_MFA_SETTINGS_CACHE_TTL_MS = Math.max(
  5 * 1000,
  parsePositiveNumber(process.env.ADMIN_MFA_SETTINGS_CACHE_TTL_MS, 30 * 1000),
);
const ADMIN_MFA_POLICY_CACHE = new Map();
let adminMfaSettingsCache = null;
const HAS_HRTIME_BIGINT = Boolean(
  process?.hrtime && typeof process.hrtime.bigint === "function",
);

const normalizeRequestPath = (value) => {
  const pathOnly = String(value || "/").split("?")[0] || "/";
  const segments = pathOnly.split("/");
  const normalized = segments
    .map((segment, index) => {
      if (!segment || index === 0) return segment;
      const isNumeric = /^\d+$/.test(segment);
      const isLongToken =
        /^[a-f0-9-]{12,}$/i.test(segment) || segment.length > 24;
      return isNumeric || isLongToken ? ":id" : segment;
    })
    .join("/");

  if (normalized.length <= 180) return normalized;
  return `${normalized.slice(0, 177)}...`;
};

const pruneRequestMetrics = (now = Date.now()) => {
  const cutoffMs = now - REQUEST_METRICS_RETENTION_MS;
  while (
    REQUEST_METRICS.length &&
    REQUEST_METRICS[0].timestampMs < cutoffMs
  ) {
    REQUEST_METRICS.shift();
  }
  if (REQUEST_METRICS.length > REQUEST_METRICS_MAX_POINTS) {
    REQUEST_METRICS.splice(
      0,
      REQUEST_METRICS.length - REQUEST_METRICS_MAX_POINTS,
    );
  }
  lastRequestMetricsPruneAt = now;
};

const maybePruneRequestMetrics = (now = Date.now()) => {
  if (
    REQUEST_METRICS.length < REQUEST_METRICS_MAX_POINTS &&
    now - lastRequestMetricsPruneAt < 15000
  ) {
    return;
  }
  pruneRequestMetrics(now);
};

const recordRequestMetric = (entry) => {
  REQUEST_METRICS.push(entry);
  maybePruneRequestMetrics(entry.timestampMs);
};

const resolveElapsedMs = ({ startedAtMs, startedAtNs, startedAtHr }) => {
  try {
    if (HAS_HRTIME_BIGINT && typeof startedAtNs === "bigint") {
      const elapsedNs = process.hrtime.bigint() - startedAtNs;
      const elapsedMs = Number(elapsedNs) / 1_000_000;
      if (Number.isFinite(elapsedMs) && elapsedMs >= 0) return elapsedMs;
    }
    if (
      Array.isArray(startedAtHr) &&
      process?.hrtime &&
      typeof process.hrtime === "function"
    ) {
      const diff = process.hrtime(startedAtHr);
      const elapsedMs = (Number(diff[0] || 0) * 1000) + Number(diff[1] || 0) / 1_000_000;
      if (Number.isFinite(elapsedMs) && elapsedMs >= 0) return elapsedMs;
    }
  } catch {
    // Fall back to Date-based timing below.
  }
  return Math.max(0, Date.now() - startedAtMs);
};

app.use((req, res, next) => {
  try {
    const startedAtMs = Date.now();
    const startedAtNs = HAS_HRTIME_BIGINT ? process.hrtime.bigint() : null;
    const startedAtHr =
      process?.hrtime && typeof process.hrtime === "function"
        ? process.hrtime()
        : null;
    const method = String(req.method || "GET").toUpperCase();
    const path = normalizeRequestPath(req.originalUrl || req.url || "/");
    const trackRequest = path !== "/api/superadmin/system-health";
    if (trackRequest) {
      ACTIVE_REQUESTS += 1;
    }

    let finalized = false;
    const finalizeMetric = (statusCode, aborted = false) => {
      if (finalized) return;
      finalized = true;
      if (!trackRequest) return;
      ACTIVE_REQUESTS = Math.max(0, ACTIVE_REQUESTS - 1);
      const elapsedMs = resolveElapsedMs({
        startedAtMs,
        startedAtNs,
        startedAtHr,
      });
      recordRequestMetric({
        timestampMs: startedAtMs,
        method,
        path,
        statusCode: Number(statusCode) || (aborted ? 499 : 0),
        durationMs: Number.isFinite(elapsedMs) ? elapsedMs : 0,
        aborted,
      });
    };

    res.on("finish", () => {
      finalizeMetric(res.statusCode, false);
    });

    res.on("close", () => {
      if (!res.writableEnded) {
        finalizeMetric(499, true);
        return;
      }
      finalizeMetric(res.statusCode, false);
    });
  } catch (error) {
    console.error("Request metrics middleware error:", error?.message || error);
  } finally {
    next();
  }
});

const apiLimiter = rateLimit({
  windowMs: API_LIMIT_WINDOW_MS,
  limit: API_LIMIT_MAX_REQUESTS,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    error: "Too many requests from this IP. Please wait and try again later.",
  },
});

const authLimiter = rateLimit({
  windowMs: AUTH_LIMIT_WINDOW_MS,
  limit: AUTH_LIMIT_MAX_REQUESTS,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    error: "Too many authentication attempts. Please wait and try again later.",
  },
});

app.use("/api/", apiLimiter);

// --- Robust Firebase Admin SDK Initialization ---

let serviceAccount;
const normalizeServiceAccount = (account) => {
  if (account && typeof account.private_key === "string") {
    account.private_key = account.private_key.replace(/\\n/g, "\n");
  }
  return account;
};
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    const resolvedPath = path.resolve(
      process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
    );
    const rawJson = fs.readFileSync(resolvedPath, "utf8");
    serviceAccount = normalizeServiceAccount(JSON.parse(rawJson));
  } else if (process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
    let rawKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY.trim();
    if (
      (rawKey.startsWith('"') && rawKey.endsWith('"')) ||
      (rawKey.startsWith("'") && rawKey.endsWith("'"))
    ) {
      rawKey = rawKey.slice(1, -1);
    }
    let parsedKey = JSON.parse(rawKey);
    if (typeof parsedKey === "string") {
      parsedKey = JSON.parse(parsedKey);
    }
    serviceAccount = normalizeServiceAccount(parsedKey);
  } else {
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT_PATH or FIREBASE_SERVICE_ACCOUNT_KEY is not set in the environment.",
    );
  }
} catch (error) {
  console.error("CRITICAL: Failed to parse Firebase Service Account Key.");
  console.error(
    "Set FIREBASE_SERVICE_ACCOUNT_PATH to the JSON file path or FIREBASE_SERVICE_ACCOUNT_KEY to a valid JSON string.",
  );
  console.error("Original Error:", error.message);
  process.exit(1);
}

if (!serviceAccount.project_id) {
  console.error(
    "CRITICAL: Service Account JSON is invalid or missing 'project_id'.",
  );
  process.exit(1);
}

const firebaseProjectId =
  serviceAccount.project_id ||
  process.env.FIREBASE_PROJECT_ID ||
  process.env.GCLOUD_PROJECT ||
  "";

const normalizeStorageBucketName = (value) =>
  String(value || "")
    .trim()
    .replace(/^gs:\/\//i, "")
    .replace(/\/+$/, "");

const getStorageBucketCandidates = () => {
  const configuredBucket = normalizeStorageBucketName(
    process.env.FIREBASE_STORAGE_BUCKET ||
      process.env.GCLOUD_STORAGE_BUCKET ||
      "",
  );
  const appBucket = normalizeStorageBucketName(
    admin.apps.length ? admin.app().options.storageBucket : "",
  );

  return [
    configuredBucket,
    appBucket,
    firebaseProjectId ? `${firebaseProjectId}.appspot.com` : "",
    firebaseProjectId ? `${firebaseProjectId}.firebasestorage.app` : "",
  ].filter((bucket, index, buckets) => bucket && buckets.indexOf(bucket) === index);
};

const FIRESTORE_INLINE_LOGO_MAX_BYTES = 700 * 1024;

const isTransientFirebaseAdminNetworkError = (error) => {
  const message = String(error?.message || error || "").toLowerCase();
  const code = String(error?.code || error?.errorInfo?.code || "").toLowerCase();
  return (
    code === "app/network-error" ||
    message.includes("enotfound") ||
    message.includes("etimedout") ||
    message.includes("econnreset") ||
    message.includes("eai_again") ||
    message.includes("socket hang up")
  );
};

const isFirestoreQuotaError = (error) => {
  const message = String(error?.message || error || "").toLowerCase();
  const code = String(error?.code || error?.errorInfo?.code || "").toLowerCase();
  return (
    code === "resource-exhausted" ||
    code === "8" ||
    message.includes("quota exceeded") ||
    message.includes("resource exhausted")
  );
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const retryFirebaseAdminNetworkCall = async (label, operation) => {
  const delays = [0, 750, 2000];
  let lastError = null;

  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    if (delays[attempt]) {
      await sleep(delays[attempt]);
    }

    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isTransientFirebaseAdminNetworkError(error) || attempt === delays.length - 1) {
        throw error;
      }
      console.warn(
        `[FirebaseAdmin] ${label} failed due to network issue. Retrying ${attempt + 2}/${delays.length}...`,
        error?.message || error,
      );
    }
  }

  throw lastError;
};

const retryFirebaseAdminQuotaCall = async (label, operation) => {
  const baseDelay = 5000;
  const maxDelay = 60_000;
  const maxAttempts = 4;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isFirestoreQuotaError(error) || attempt === maxAttempts - 1) {
        throw error;
      }
      const delay = Math.min(baseDelay * 2 ** attempt, maxDelay);
      console.warn(
        `[FirebaseAdmin] ${label} hit quota limit. Backing off ${delay}ms before retry ${attempt + 2}/${maxAttempts}...`,
      );
      await sleep(delay);
    }
  }

  throw lastError;
};

const withFirestoreQuotaRetry = async (label, fn) => {
  return retryFirebaseAdminQuotaCall(label, () => fn());
};

if (firebaseProjectId) {
  allowedOrigins.add(`https://${firebaseProjectId}.web.app`);
  allowedOrigins.add(`https://${firebaseProjectId}.firebaseapp.com`);
}

try {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: firebaseProjectId,
    storageBucket:
      normalizeStorageBucketName(process.env.FIREBASE_STORAGE_BUCKET) ||
      (firebaseProjectId ? `${firebaseProjectId}.appspot.com` : undefined),
  });

  const cred = admin.app().options.credential;
  console.log("✅ Firebase Admin SDK initialized successfully.");
  console.log("   Project ID:", admin.app().options.projectId);
  if (cred && cred.constructor.name === "ServiceAccountCredential") {
    console.log("   Credential Type: Service Account (Explicit)");
  } else {
    console.warn(
      "   Credential Type: Unknown or Application Default Credentials",
    );
  }
  console.log("   Allowed browser origins:", Array.from(allowedOrigins));
  } catch (error) {
    console.error("CRITICAL: Firebase Admin SDK initialization failed.");
    console.error("Original Error:", error.message);
    process.exit(1);
  }

  // --- Read-only credential verification ---
  // Performs a single authenticated read against Firestore to confirm the
  // service account credential is valid and targets the expected project.
  // Does not create or modify any document. A missing document is acceptable
  // because the purpose is to confirm the SDK can authenticate and reach
  // Firestore, not to verify document existence.
  try {
    const healthDoc = await admin
      .firestore()
      .collection("_health_checks")
      .doc("credential-verification")
      .get();
    console.log(
      "   Firestore credential verification:",
      healthDoc.exists
        ? "document found"
        : "document not found (authenticated read succeeded)",
    );
    console.log("   Verified project ID:", firebaseProjectId);
  } catch (error) {
    const safeCode =
      error?.code || error?.errorInfo?.code || "unknown";
    const safeMessage = String(error?.message || error)
      .replace(/private_key["\s]*:[^,}]*/gi, "private_key=[REDACTED]")
      .replace(
        /-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/gi,
        "[REDACTED]",
      );
    console.warn(
      "   Firestore credential verification failed:",
      safeCode,
      safeMessage,
    );
  }

  const termRolloverService = createTermRolloverService({
    db: admin.firestore(),
    FieldValue: admin.firestore.FieldValue,
    Timestamp: admin.firestore.Timestamp,
    });

  const manualPaymentService = createManualPaymentService({
    db: admin.firestore(),
    FieldValue: admin.firestore.FieldValue,
    Timestamp: admin.firestore.Timestamp,
  });

/**
 * Publish the administrator carry-forward review after a term rollover.
 *
 * This runs AFTER the rollover completed (and therefore after the operational
 * records were reset), because `admin_notifications` is cleared during the
 * rollover reset. The review is derived from the carry-forward entries already
 * persisted on the students' ledgers - nothing is recalculated here.
 *
 * Failures are logged but never break the rollover: the money has already been
 * carried forward at this point.
 */
const publishCarryForwardReviewAfterRollover = async (schoolId, result) => {
  if (!result?.changed) return null;
  const nextPeriod = result.nextPeriod || {};
  const academicYear = String(nextPeriod.academicYear || "");
  const term = String(nextPeriod.currentTerm || "");
  if (!academicYear || !term) return null;

  try {
    const published = await publishCarryForwardReview({
      db: admin.firestore(),
      schoolId,
      academicYear,
      term,
    });
    if (published?.notificationId) {
      console.log(
        `[CarryForwardReview] ${schoolId}: ${published.review?.totals?.studentCount || 0} student(s) carried GHS ${(
          published.review?.totals?.carriedAmount || 0
        ).toFixed(2)} into ${term}.`,
      );
    }
    return published;
  } catch (error) {
    console.error(
      "[CarryForwardReview] Failed to publish the carry-forward review:",
      error?.message || error,
    );
    return null;
  }
};

/**
 * Middleware: Verify Firebase ID token
 */
async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res
      .status(401)
      .json({ error: "Unauthorized: Missing Authorization header" });
  }

  const idToken = authHeader.split(" ")[1];
  try {
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    req.user = decodedToken;
    req.userIp =
      (req.headers["x-forwarded-for"] || "").toString().split(",")[0].trim() ||
      req.socket?.remoteAddress ||
      null;
    next();
  } catch (error) {
    console.error("Token verification error:", error.code, error.message);
    if (error.code === "auth/id-token-expired") {
      return res.status(401).json({
        code: "ID_TOKEN_EXPIRED",
        message: "ID token has expired. Please refresh and try again.",
      });
    }
    return res.status(403).json({ error: "Forbidden: Invalid token" });
  }
}

const SCHOOL_ASSISTANT_ROUTES = Object.freeze({
  "/admin": "Dashboard",
  "/admin/students": "Students",
  "/admin/student-history": "Student History",
  "/admin/teachers": "Teachers",
  "/admin/attendance": "Attendance",
  "/admin/teacher-attendance": "Teacher Attendance",
  "/admin/reports": "Academic Reports",
  "/admin/report-card": "Report Cards",
  "/admin/timetable": "Timetable",
  "/admin/assessment": "Assessment",
  "/admin/fees": "Fees & Payments",
  // "/admin/payroll": "Staff Payroll", // Temporarily hidden
  "/admin/activity": "Activity",
  "/admin/payment-settings": "Online Payment",
  "/admin/reminders": "SMS Reminders",
  "/admin/backups": "Backups",
  "/admin/billing": "Billing",
  "/admin/settings": "Settings",
});

const SCHOOL_ASSISTANT_GUIDE = `
School Manager GH admin navigation:
- Students manages learner records.
- Student History shows historical learner records.
- Teachers manages teacher profiles, assignments, and account access.
- Attendance records learner attendance by class and date.
- Teacher Attendance reviews staff attendance.
- Assessment manages assessment setup.
- Academic Reports reviews academic performance.
- Report Cards prepares, generates, and prints report cards.
- Timetable manages lessons, teachers, subjects, and times.
- Fees & Payments manages fees, invoices, balances, and payments.
- Online Payment configures online payment details.
- SMS Reminders sends reviewed messages to selected recipients.
- Staff Payroll manages staff payment profiles and payroll runs.
- Activity reviews account activity.
- Backups manages school backups.
- Billing reviews subscription and renewal status.
- Settings manages the school profile and academic settings.
`;

app.post("/api/admin/school-assistant/chat", authMiddleware, async (req, res) => {
  const requestId = generateAiRequestId();
  const routeStart = Date.now();
  let telemetrySchoolId = null;
  let authDurationMs = 0;
  let contextDurationMs = 0;
  let modelDurationMs = 0;
  let toolDurationMs = 0;
  let totalDurationMs = 0;
  let status = "failure";
  let errorCategory = null;

  logAiTiming("AI_REQUEST_START", {
    requestId,
    schoolId: null,
    pathname: typeof req.body?.pathname === "string" ? req.body.pathname : null,
    messageLength: typeof req.body?.message === "string" ? req.body.message.length : 0,
  });

  try {
    const authStart = Date.now();
    const apiKey = getAiApiKey();
    if (!apiKey) {
      logAiTiming("AI_REQUEST_END", {
        requestId,
        schoolId: null,
        totalDurationMs: Date.now() - routeStart,
        status: "failure",
        errorCategory: "NOT_CONFIGURED",
      });
      return res.status(503).json({
        code: "ASSISTANT_NOT_CONFIGURED",
        message: "The AI assistant has not been configured yet.",
      });
    }

    const userSnap = await admin.firestore().collection("users").doc(req.user.uid).get();
    const userData = userSnap.exists ? userSnap.data() || {} : {};
    authDurationMs = Date.now() - authStart;
    if (userData.role === "school_admin") {
      return res.status(403).json({
        code: "AI_TEMPORARILY_DISABLED",
        message: "The School Assistant is temporarily unavailable.",
      });
    }
    if (userData.role !== "school_admin") {
      return res.status(403).json({
        code: "ADMIN_ONLY",
        message: "The School Assistant is available to school administrators only.",
      });
    }

    const schoolId = String(userData.schoolId || "").trim();
    telemetrySchoolId = schoolId || null;
    if (!schoolId) {
      return res.status(400).json({
        code: "SCHOOL_CONTEXT_MISSING",
        message: "Your administrator account is not linked to a school.",
      });
    }

    const [
      schoolSnap,
      studentCountSnap,
      maleCountSnap,
      femaleCountSnap,
      teacherCountSnap,
      classCountSnap,
    ] = await Promise.all([
      admin.firestore().collection("schools").doc(schoolId).get(),
      admin
        .firestore()
        .collection("students")
        .where("schoolId", "==", schoolId)
        .count()
        .get(),
      admin
        .firestore()
        .collection("students")
        .where("schoolId", "==", schoolId)
        .where("gender", "==", "Male")
        .count()
        .get(),
      admin
        .firestore()
        .collection("students")
        .where("schoolId", "==", schoolId)
        .where("gender", "==", "Female")
        .count()
        .get(),
      admin
        .firestore()
        .collection("users")
        .where("schoolId", "==", schoolId)
        .where("role", "==", "teacher")
        .count()
        .get(),
      admin
        .firestore()
        .collection("classes")
        .where("schoolId", "==", schoolId)
        .count()
        .get(),
    ]);
    const schoolData = schoolSnap.exists ? schoolSnap.data() || {} : {};
    const featurePlan = String(schoolData.featurePlan || "standard").toLowerCase();
    if (featurePlan !== "standard" && featurePlan !== "starter") {
      return res.status(403).json({
        code: "FEATURE_ACCESS_DENIED",
        message: "School AI is available on the Complete School Management plan.",
      });
    }
    const schoolContext = {
      schoolName: String(schoolData.name || userData.schoolName || "Your school").slice(0, 160),
      totalStudents: Number(studentCountSnap.data().count || 0),
      maleStudents: Number(maleCountSnap.data().count || 0),
      femaleStudents: Number(femaleCountSnap.data().count || 0),
      totalTeachers: Number(teacherCountSnap.data().count || 0),
      totalClasses: Number(classCountSnap.data().count || 0),
    };

    const message =
      typeof req.body?.message === "string"
        ? req.body.message.trim().slice(0, 1500)
        : "";
    const pathname =
      typeof req.body?.pathname === "string" &&
      Object.hasOwn(SCHOOL_ASSISTANT_ROUTES, req.body.pathname)
        ? req.body.pathname
        : "/admin";
    const history = Array.isArray(req.body?.history)
      ? req.body.history
          .slice(-10)
          .filter(
            (item) =>
              item &&
              (item.role === "user" || item.role === "assistant") &&
              typeof item.content === "string",
          )
          .map((item) => ({
            role: item.role,
            content: item.content.trim().slice(0, 2000),
          }))
          .filter((item) => item.content)
      : [];

    if (!message) {
      return res.status(400).json({ message: "Please enter a question." });
    }

    const normalizedQuestion = message.toLowerCase().replace(/[^a-z0-9\s]/g, " ");
    const asksAboutAttendance =
      /\b(attendance|absent|absence|present|register|registers)\b/.test(
        normalizedQuestion,
      );
    const asksAboutSpecificStudentAttendance =
      /(\w+)'\s?s\s*(attendance|absent|present)\b/i.test(message);
    const asksAboutStudentFees =
      /\b(student|students|learner|learners|parent|parents)\b/.test(
        normalizedQuestion,
      ) &&
      /\b(fee|fees|payment|payments|paid|unpaid|owing|owe|owes|balance|balances|debt|debtor|defaulters?)\b/.test(
        normalizedQuestion,
      );
    const asksNeverPaidFees =
      asksAboutStudentFees &&
      /\b(hasn t paid|haven t paid|has not paid|have not paid|not paid at all|never paid|no payment|zero payment|completely unpaid)\b/.test(
        normalizedQuestion,
      );
    const asksPartPaidFees =
      asksAboutStudentFees &&
      /\b(part paid|partially paid|partial payment|paid some|still owe)\b/.test(
        normalizedQuestion,
      );
    const asksFullyPaidFees =
      asksAboutStudentFees &&
      /\b(fully paid|paid in full|completed payment|cleared (?:their )?fees|no balance)\b/.test(
        normalizedQuestion,
      );
    const asksForStudentCount =
      /\bhow many\b/.test(normalizedQuestion) &&
      /\b(student|students|learner|learners)\b/.test(normalizedQuestion) &&
      !asksAboutAttendance &&
      !asksAboutStudentFees;
    const asksForGenderBreakdown =
      /\b(male|males|boy|boys)\b/.test(normalizedQuestion) &&
      /\b(female|females|girl|girls)\b/.test(normalizedQuestion) &&
      /\b(how many|number|count|total)\b/.test(normalizedQuestion);
    const asksForTeacherCount =
      /\bhow many\b/.test(normalizedQuestion) &&
      /\b(teacher|teachers|staff)\b/.test(normalizedQuestion) &&
      !asksAboutAttendance;
    const asksForClassCount =
      /\bhow many\b/.test(normalizedQuestion) &&
      /\b(class|classes)\b/.test(normalizedQuestion) &&
      !asksAboutAttendance;
    if (asksAboutStudentFees) {
      const safeGet = async (promise) => {
        try {
          return await promise;
        } catch (error) {
          console.warn("[SchoolAssistant] Optional finance query failed:", {
            message: String(error?.message || error || "Unknown error").slice(
              0,
              240,
            ),
          });
          return null;
        }
      };
      const [
        configSnap,
        financeSettingsSnap,
        scopedLedgerSnap,
        rootLedgerSnap,
        scopedPaymentSnap,
        rootPaymentSnap,
        feeStudentsSnap,
      ] = await Promise.all([
        safeGet(admin.firestore().collection("settings").doc(schoolId).get()),
        safeGet(
          admin
            .firestore()
            .collection("schools")
            .doc(schoolId)
            .collection("financeSettings")
            .doc("main")
            .get(),
        ),
        safeGet(
          admin
            .firestore()
            .collection("schools")
            .doc(schoolId)
            .collection("feeLedgers")
            .get(),
        ),
        safeGet(
          admin
            .firestore()
            .collection("student_ledgers")
            .where("schoolId", "==", schoolId)
            .get(),
        ),
        safeGet(
          admin
            .firestore()
            .collection("schools")
            .doc(schoolId)
            .collection("payments")
            .get(),
        ),
        safeGet(
          admin
            .firestore()
            .collection("payments")
            .where("schoolId", "==", schoolId)
            .get(),
        ),
        safeGet(
          admin
            .firestore()
            .collection("students")
            .where("schoolId", "==", schoolId)
            .get(),
        ),
      ]);

      const config = configSnap?.exists ? configSnap.data() || {} : {};
      const academicYear = String(config.academicYear || "").trim();
      const currentTerm = String(config.currentTerm || "").trim();
      const financeVersion = financeSettingsSnap?.exists
        ? String(financeSettingsSnap.data()?.financeVersion || "v1")
        : "v1";
      const preferredLedgers =
        financeVersion === "v2"
          ? scopedLedgerSnap?.docs || []
          : rootLedgerSnap?.docs || [];
      const alternateLedgers =
        financeVersion === "v2"
          ? rootLedgerSnap?.docs || []
          : scopedLedgerSnap?.docs || [];
      const preferredPayments =
        financeVersion === "v2"
          ? scopedPaymentSnap?.docs || []
          : rootPaymentSnap?.docs || [];
      const alternatePayments =
        financeVersion === "v2"
          ? rootPaymentSnap?.docs || []
          : scopedPaymentSnap?.docs || [];
      const ledgerDocs =
        preferredLedgers.length > 0 ? preferredLedgers : alternateLedgers;
      const paymentDocs =
        preferredPayments.length > 0 ? preferredPayments : alternatePayments;
      const activeStudentIds = new Set(
        (feeStudentsSnap?.docs || [])
          .filter((studentDoc) => {
            const status = String(
              studentDoc.data()?.studentStatus || "active",
            ).toLowerCase();
            return status !== "graduated" && status !== "stopped";
          })
          .map((studentDoc) => studentDoc.id),
      );
      const scopedLedgers = ledgerDocs
        .map((ledgerDoc) => ({ id: ledgerDoc.id, ...ledgerDoc.data() }))
        .filter((ledger) => {
          if (!ledger.studentId || !Array.isArray(ledger.fees)) return false;
          if (
            activeStudentIds.size > 0 &&
            !activeStudentIds.has(String(ledger.studentId))
          ) {
            return false;
          }
          if (academicYear && String(ledger.academicYear || "") !== academicYear) {
            return false;
          }
          if (currentTerm && String(ledger.term || "") !== currentTerm) {
            return false;
          }
          return ledger.fees.length > 0;
        });
      const payments = paymentDocs
        .map((paymentDoc) => paymentDoc.data() || {})
        .filter((payment) => payment.studentId);
      const summaries = scopedLedgers.map((ledger) => {
        const totalDue = sumDemandedAmounts(ledger.fees);
        const openingPaid = ledger.fees
          .filter((fee) => !fee?.historicalOnly)
          .reduce((sum, fee) => sum + Number(fee?.openingPaidAmount || 0), 0);
        const recordedPaid = payments
          .filter(
            (payment) =>
              String(payment.studentId || "") === String(ledger.studentId) &&
              (!academicYear ||
                String(payment.academicYear || "") === academicYear) &&
              (!currentTerm || String(payment.term || "") === currentTerm),
          )
          .reduce(
            (sum, payment) => sum + Number(payment.amountPaid || 0),
            0,
          );
        const totalPaid = openingPaid + recordedPaid;
        const balance = Math.max(0, totalDue - totalPaid);
        return { totalDue, totalPaid, balance };
      });
      const neverPaid = summaries.filter(
        (summary) => summary.totalDue > 0 && summary.totalPaid <= 0,
      ).length;
      const partPaid = summaries.filter(
        (summary) => summary.totalPaid > 0 && summary.balance > 0,
      ).length;
      const fullyPaid = summaries.filter(
        (summary) => summary.totalDue > 0 && summary.balance <= 0,
      ).length;
      const outstanding = summaries.filter(
        (summary) => summary.balance > 0,
      ).length;
      const totalOutstanding = summaries.reduce(
        (sum, summary) => sum + summary.balance,
        0,
      );
      const scopeLabel = [academicYear, currentTerm]
        .filter(Boolean)
        .join(", ");

      let answer;
      if (summaries.length === 0) {
        answer = `I could not find any active student fee ledgers${scopeLabel ? ` for ${scopeLabel}` : ""}. Open Fees & Payments to confirm fees have been assigned to students.`;
      } else if (asksNeverPaidFees) {
        answer = `${neverPaid} student${neverPaid === 1 ? " has" : "s have"} made no fee payment at all${scopeLabel ? ` for ${scopeLabel}` : ""}.`;
      } else if (asksPartPaidFees) {
        answer = `${partPaid} student${partPaid === 1 ? " has" : "s have"} made a partial payment and still owe a balance${scopeLabel ? ` for ${scopeLabel}` : ""}.`;
      } else if (asksFullyPaidFees) {
        answer = `${fullyPaid} student${fullyPaid === 1 ? " has" : "s have"} fully paid the assigned fees${scopeLabel ? ` for ${scopeLabel}` : ""}.`;
      } else {
        answer = `${outstanding} student${outstanding === 1 ? " has" : "s have"} an outstanding fee balance${scopeLabel ? ` for ${scopeLabel}` : ""}, totalling GHS ${totalOutstanding.toFixed(2)}. Of these, ${neverPaid} have made no payment and ${partPaid} have paid partially.`;
      }

      return res.json({
        answer,
        action: {
          label: "Open Fees & Payments",
          path: "/admin/fees",
          target: "fees-outstanding",
        },
      });
    }
    if (asksForGenderBreakdown) {
      const unspecified =
        schoolContext.totalStudents -
        schoolContext.maleStudents -
        schoolContext.femaleStudents;
      const unspecifiedText =
        unspecified > 0
          ? ` ${unspecified} additional student${unspecified === 1 ? " has" : "s have"} no Male/Female value recorded.`
          : "";
      return res.json({
        answer: `${schoolContext.schoolName} has ${schoolContext.maleStudents} male students and ${schoolContext.femaleStudents} female students.${unspecifiedText}`,
        action: {
          label: "Open Students",
          path: "/admin/students",
          target: "students-summary",
        },
      });
    }
    if (asksForStudentCount) {
      const noun = schoolContext.totalStudents === 1 ? "student" : "students";
      return res.json({
        answer: `${schoolContext.schoolName} currently has ${schoolContext.totalStudents} ${noun} recorded in School Manager GH.`,
        action: {
          label: "Open Students",
          path: "/admin/students",
          target: "students-summary",
        },
      });
    }
    if (asksForTeacherCount) {
      const noun = schoolContext.totalTeachers === 1 ? "teacher" : "teachers";
      return res.json({
        answer: `${schoolContext.schoolName} currently has ${schoolContext.totalTeachers} ${noun} recorded in School Manager GH.`,
        action: {
          label: "Open Teachers",
          path: "/admin/teachers",
          target: "teachers-list",
        },
      });
    }
    if (asksForClassCount) {
      const noun = schoolContext.totalClasses === 1 ? "class" : "classes";
      return res.json({
        answer: `${schoolContext.schoolName} currently has ${schoolContext.totalClasses} ${noun} recorded in School Manager GH.`,
        action: {
          label: "Open Settings",
          path: "/admin/settings",
          target: "settings",
        },
      });
    }
    if (asksAboutAttendance && !asksAboutSpecificStudentAttendance) {
      const formatSchoolDate = (date) =>
        new Intl.DateTimeFormat("en-CA", {
          timeZone: "Africa/Accra",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(date);
      const explicitDate = message.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
      const targetDate = (() => {
        if (explicitDate) return explicitDate;
        const date = new Date();
        if (/\byesterday\b/.test(normalizedQuestion)) {
          date.setUTCDate(date.getUTCDate() - 1);
        }
        return formatSchoolDate(date);
      })();

      const [settingsSnap, studentsSnap, attendanceSnap] = await Promise.all([
        admin.firestore().collection("settings").doc(schoolId).get(),
        admin
          .firestore()
          .collection("students")
          .where("schoolId", "==", schoolId)
          .get(),
        admin
          .firestore()
          .collection("attendance")
          .where("schoolId", "==", schoolId)
          .where("date", "==", targetDate)
          .get(),
      ]);

      const configuredClasses = Array.isArray(settingsSnap.data()?.classRooms)
        ? settingsSnap
            .data()
            .classRooms.filter((classRoom) => classRoom?.isActive !== false)
            .map((classRoom) => ({
              id: String(classRoom.id || ""),
              name: String(classRoom.name || classRoom.id || "Unknown class"),
            }))
            .filter((classRoom) => classRoom.id)
        : [];
      const students = studentsSnap.docs
        .map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }))
        .filter(
          (student) =>
            student.studentStatus !== "graduated" &&
            student.studentStatus !== "stopped",
        );
      const attendanceRecords = attendanceSnap.docs
        .map((docSnap) => docSnap.data())
        .filter((record) => !record.isHoliday);
      const knownClassIds = new Set([
        ...configuredClasses.map((classRoom) => classRoom.id),
        ...students.map((student) => String(student.classId || "")).filter(Boolean),
      ]);
      const classNames = new Map(
        configuredClasses.map((classRoom) => [classRoom.id, classRoom.name]),
      );
      const requestedClass = [...knownClassIds].find((classId) => {
        const name = String(classNames.get(classId) || classId)
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        return (
          normalizedQuestion.includes(` ${classId.toLowerCase()} `) ||
          (name && normalizedQuestion.includes(name))
        );
      });
      const scopedClassIds = requestedClass ? [requestedClass] : [...knownClassIds];
      const summaries = scopedClassIds.map((classId) => {
        const classStudents = students.filter(
          (student) => String(student.classId || "") === classId,
        );
        const record = attendanceRecords.find(
          (item) => String(item.classId || "") === classId,
        );
        const presentIds = new Set(
          Array.isArray(record?.presentStudentIds) ? record.presentStudentIds : [],
        );
        const absentStudents = record
          ? classStudents.filter((student) => !presentIds.has(student.id))
          : [];
        return {
          classId,
          className: String(classNames.get(classId) || classId),
          registeredStudents: classStudents.length,
          registerSubmitted: Boolean(record),
          present: record
            ? classStudents.filter((student) => presentIds.has(student.id)).length
            : 0,
          absentStudents,
        };
      });
      const submitted = summaries.filter((summary) => summary.registerSubmitted);
      const missing = summaries.filter(
        (summary) => !summary.registerSubmitted && summary.registeredStudents > 0,
      );
      const present = submitted.reduce((sum, summary) => sum + summary.present, 0);
      const absent = submitted.reduce(
        (sum, summary) => sum + summary.absentStudents.length,
        0,
      );
      const rate = present + absent > 0 ? Math.round((present / (present + absent)) * 100) : 0;
      const wantsAbsentNames =
        /\b(who|which|list|name|names|absent)\b/.test(normalizedQuestion);
      const absentStudents = submitted.flatMap((summary) =>
        summary.absentStudents.map((student) => ({
          name: String(student.name || student.fullName || "Unnamed student"),
          className: summary.className,
        })),
      );

      const scopeLabel = requestedClass
        ? ` for ${String(classNames.get(requestedClass) || requestedClass)}`
        : "";
      const parts = [
        `Attendance for ${targetDate}${scopeLabel}: ${present} present and ${absent} absent across ${submitted.length} submitted register${submitted.length === 1 ? "" : "s"} (${rate}% attendance).`,
      ];
      if (missing.length > 0) {
        parts.push(
          `Missing registers: ${missing.map((summary) => summary.className).join(", ")}.`,
        );
      }
      if (wantsAbsentNames && absentStudents.length > 0) {
        const visible = absentStudents
          .slice(0, 25)
          .map((student) => `${student.name} (${student.className})`);
        parts.push(
          `Absent learners: ${visible.join(", ")}${absentStudents.length > visible.length ? `, plus ${absentStudents.length - visible.length} more` : ""}.`,
        );
      }
      if (submitted.length === 0) {
        parts.push("No attendance register has been submitted for this date.");
      }

      return res.json({
        answer: parts.join("\n"),
        action: {
          label: "View Attendance",
          path: "/admin/attendance",
          target: "attendance-summary",
        },
      });
    }

    const routeList = Object.entries(SCHOOL_ASSISTANT_ROUTES)
      .map(([path, label]) => `${path} = ${label}`)
      .join("\n");
    const systemPrompt = `You are School Assistant, a personal product guide for a school administrator using School Manager GH.
Be warm, concise, practical, and confident. Answer only questions about using School Manager GH or closely related school administration workflows.
Use the current page and conversation history to understand follow-up questions.
Never claim that you performed an action, changed data, sent a message, or saw school records. Never request passwords, API keys, card data, or secrets.
If this guide does not establish a fact, say so instead of inventing a feature. When useful, recommend exactly one approved route.

You have access to the following read-only school data tools. Use them when the user asks about specific students, attendance, assessments, or fees:
- searchStudents: Search for students by name or class. Use this when the user mentions a student name.
- getStudentProfile: Get detailed profile for a specific student by ID. Use after finding a student ID.
- getStudentAttendance: Get attendance records for a specific student across a date range. Use for attendance questions.
- getStudentAssessmentResults: Get assessment results for a specific student or class. Use for academic performance questions.
- getStudentFeeBalance: Get fee balance and payment history for a specific student. Use for fee-related questions.
- getDailyAttendanceSummary: Get daily attendance summary for the school or a specific class. Use for class-level attendance questions.

IMPORTANT RULES:
1. Do NOT guess student IDs. Always use searchStudents first to find the correct student ID.
2. Do NOT invent data. If a tool returns no records, clearly state that.
3. Do NOT calculate attendance percentages from missing registers. Only calculate from valid submitted registers.
4. Do NOT mark a student as absent if the attendance register is missing.
5. Do NOT mark a student as absent on a holiday.
6. If a search returns multiple students with similar names, ask for clarification.
7. Use the authenticated school's data only. Never access other schools' data.

Current page: ${SCHOOL_ASSISTANT_ROUTES[pathname]} (${pathname})
${SCHOOL_ASSISTANT_GUIDE}
Live school summary (read-only and authoritative):
${JSON.stringify(schoolContext)}
Approved routes:
${routeList}

When you have enough information to answer, return JSON only: {"answer":"A clear answer, usually 2-5 short sentences or steps.","action":{"label":"Open Students","path":"/admin/students"}}
Use null for action when navigation is unnecessary. The path must be approved.`;

     const contextEndAt = Date.now();
    contextDurationMs = contextEndAt - routeStart;
    logAiTiming("AI_CONTEXT_READY", {
      requestId,
      schoolId,
      contextDurationMs,
      totalStudents: schoolContext.totalStudents,
      totalTeachers: schoolContext.totalTeachers,
      totalClasses: schoolContext.totalClasses,
    });

    const modelStart = Date.now();
     const { text: rawContent, toolCallsMade, toolDurationsMs } = await callSchoolAssistantNvidia({
       systemInstruction: systemPrompt,
       messages: [...history, { role: "user", content: message }],
       temperature: 0.25,
       maxOutputTokens: 3000,
       timeoutMs: 30000,
       telemetryContext: {
         scope: "school_assistant",
         schoolId,
         actorUid: req.user.uid,
       },
       schoolId,
     });

     const modelEndAt = Date.now();
    modelDurationMs = modelEndAt - modelStart;
    toolDurationMs = Array.isArray(toolDurationsMs)
      ? toolDurationsMs.reduce((sum, ms) => sum + (Number(ms) || 0), 0)
      : 0;
    logAiTiming("AI_MODEL_END", {
      requestId,
      schoolId,
      modelDurationMs,
      toolDurationMs,
      toolCallsMade: toolCallsMade.length,
    });

     const normalizedContent = rawContent
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    let parsed;
    let answer = "";
    let actionPath = null;
    try {
      parsed = JSON.parse(normalizedContent);
      answer = typeof parsed?.answer === "string" ? parsed.answer.trim().slice(0, 4000) : "";
      actionPath =
        typeof parsed?.action?.path === "string" &&
        Object.hasOwn(SCHOOL_ASSISTANT_ROUTES, parsed.action.path)
          ? parsed.action.path
          : null;
    } catch {
      const jsonStart = normalizedContent.indexOf("{");
      const jsonEnd = normalizedContent.lastIndexOf("}");
      if (jsonStart >= 0 && jsonEnd > jsonStart) {
        try {
          parsed = JSON.parse(normalizedContent.slice(jsonStart, jsonEnd + 1));
          answer = typeof parsed?.answer === "string" ? parsed.answer.trim().slice(0, 4000) : "";
          actionPath =
            typeof parsed?.action?.path === "string" &&
            Object.hasOwn(SCHOOL_ASSISTANT_ROUTES, parsed.action.path)
              ? parsed.action.path
              : null;
        } catch {
          answer = normalizedContent.slice(0, 4000);
        }
      } else {
        answer = normalizedContent.slice(0, 4000);
      }
    }
    if (!answer) {
      throw new Error("AI provider returned an invalid assistant response.");
    }

    status = "success";
    totalDurationMs = Date.now() - routeStart;
    logAiTiming("AI_REQUEST_END", {
      requestId,
      schoolId,
      totalDurationMs,
      status,
      authDurationMs,
      contextDurationMs,
      modelDurationMs,
      toolDurationMs,
      answerLength: answer.length,
    });

    return res.json({
      answer,
      action: actionPath
        ? {
            path: actionPath,
            label:
              typeof parsed?.action?.label === "string"
                ? parsed.action.label.trim().slice(0, 50)
                : `Open ${SCHOOL_ASSISTANT_ROUTES[actionPath]}`,
          }
        : null,
    });
   } catch (error) {
     errorCategory = String(error?.code || error?.message || "UNKNOWN").slice(0, 50);
     status = "failure";
     totalDurationMs = Date.now() - routeStart;
     logAiTiming("AI_REQUEST_ERROR", {
       requestId,
       schoolId: telemetrySchoolId,
       totalDurationMs,
       status,
       authDurationMs,
       contextDurationMs,
       modelDurationMs,
       toolDurationMs,
       errorCategory,
     });
     logAiError("SchoolAssistant", error);
    void recordAiTelemetry({
      type: "school_assistant_error",
      provider: "nvidia",
      scope: "school_assistant",
      schoolId: telemetrySchoolId,
      actorUid: req.user?.uid || null,
      success: false,
      error: String(error?.message || error).slice(0, 300),
    });
    return res.status(502).json({
      code: "ASSISTANT_ERROR",
      message: "The AI assistant could not answer right now.",
    });
  }
});

app.post("/api/schools/branding", authMiddleware, async (req, res) => {
  try {
    const { uid } = req.user || {};
    const { schoolId, logoUrl, schoolName } = req.body || {};
    const resolvedSchoolId = String(schoolId || "").trim();
    const nextLogoUrl = typeof logoUrl === "string" ? logoUrl.trim() : "";
    const nextSchoolName = typeof schoolName === "string" ? schoolName.trim() : "";

    if (!resolvedSchoolId) {
      return res.status(400).json({ error: "School ID is required." });
    }
    if (!nextLogoUrl && !nextSchoolName) {
      return res.status(400).json({ error: "Logo or school name is required." });
    }

    const userSnap = await admin.firestore().collection("users").doc(uid).get();
    const userData = userSnap.exists ? userSnap.data() || {} : {};
    const isSuperAdmin = userData.role === "super_admin";
    const isSchoolAdminForSchool =
      userData.role === "school_admin" && String(userData.schoolId || "") === resolvedSchoolId;

    if (!isSuperAdmin && !isSchoolAdminForSchool) {
      return res.status(403).json({ error: "Forbidden: You cannot update this school branding." });
    }

    const updates = {
      ...(nextLogoUrl ? { logoUrl: nextLogoUrl } : {}),
      ...(nextSchoolName ? { schoolName: nextSchoolName } : {}),
      updatedAt: Date.now(),
    };
    const schoolUpdates = {
      ...(nextLogoUrl ? { logoUrl: nextLogoUrl } : {}),
      ...(nextSchoolName ? { name: nextSchoolName } : {}),
      updatedAt: Date.now(),
    };

    await Promise.all([
      admin.firestore().collection("settings").doc(resolvedSchoolId).set(
        {
          schoolId: resolvedSchoolId,
          ...updates,
        },
        { merge: true },
      ),
      admin.firestore().collection("schools").doc(resolvedSchoolId).set(
        schoolUpdates,
        { merge: true },
      ),
    ]);

    return res.json({ success: true, schoolId: resolvedSchoolId, logoUrl: nextLogoUrl || undefined });
  } catch (error) {
    console.error("[School Branding Update Error]:", error);
    return res.status(500).json({ error: error.message || "Failed to update school branding." });
  }
});

/**
 * Middleware: Check for super_admin role
 */
async function superAdminMiddleware(req, res, next) {
  const { uid } = req.user;
  try {
    const callerDoc = await admin
      .firestore()
      .collection("users")
      .doc(uid)
      .get();

    if (callerDoc.exists && callerDoc.data().role === "super_admin") {
      next();
    } else {
      res.status(403).json({
        error: "Forbidden: Only super admins can perform this action",
      });
    }
  } catch (error) {
    console.error("Error checking super admin role:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

const TRIAL_VACATION_SETTINGS_PATH = ["platformSettings", "trialVacation"];

const readTrialVacationSettings = async () => {
  const snapshot = await admin
    .firestore()
    .collection(TRIAL_VACATION_SETTINGS_PATH[0])
    .doc(TRIAL_VACATION_SETTINGS_PATH[1])
    .get();
  const data = snapshot.exists ? snapshot.data() || {} : {};
  const startedAt =
    typeof data.startedAt?.toMillis === "function"
      ? data.startedAt.toMillis()
      : Number(data.startedAt || 0);
  return {
    active: data.active === true,
    startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null,
    updatedBy: data.updatedBy || null,
  };
};

const buildTrialVacationFields = (settings, now = Date.now()) =>
  settings?.active
    ? {
        trialVacationPaused: true,
        trialVacationPausedAt: admin.firestore.Timestamp.fromMillis(now),
      }
    : {};

const normalizeMfaEnforcementMode = (value, fallback = "optional") => {
  const raw = trimToString(value || fallback, 24).toLowerCase();
  return ["off", "optional", "required"].includes(raw) ? raw : fallback;
};

const getCachedAdminMfaPolicy = (uid) => {
  const key = trimToString(uid, 120);
  if (!key) return null;
  const cached = ADMIN_MFA_POLICY_CACHE.get(key);
  if (!cached) return null;
  if (Number(cached.expiresAt || 0) <= Date.now()) {
    ADMIN_MFA_POLICY_CACHE.delete(key);
    return null;
  }
  return cached.payload || null;
};

const setCachedAdminMfaPolicy = (uid, payload) => {
  const key = trimToString(uid, 120);
  if (!key || !payload) return;
  setMapCacheEntry(
    ADMIN_MFA_POLICY_CACHE,
    key,
    {
      payload,
      expiresAt: Date.now() + ADMIN_MFA_POLICY_CACHE_TTL_MS,
    },
    1000,
  );
};

const getAdminMfaSettings = async (db) => {
  if (
    adminMfaSettingsCache?.payload &&
    Number(adminMfaSettingsCache.expiresAt || 0) > Date.now()
  ) {
    return adminMfaSettingsCache.payload;
  }

  const settingsDoc = await db
    .collection("platformSecuritySettings")
    .doc("2fa")
    .get();
  const settings = settingsDoc.exists ? settingsDoc.data() || {} : {};
  adminMfaSettingsCache = {
    payload: settings,
    expiresAt: Date.now() + ADMIN_MFA_SETTINGS_CACHE_TTL_MS,
  };
  return settings;
};

/**
 * Resolve current user's admin MFA policy status.
 * GET /api/auth/admin-mfa-policy
 */
app.get(
  "/api/auth/admin-mfa-policy",
  authLimiter,
  authMiddleware,
  async (req, res) => {
    try {
      const uid = trimToString(req.user?.uid, 120);
      if (!uid) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const cached = getCachedAdminMfaPolicy(uid);
      if (cached) {
        return res.json({
          success: true,
          cached: true,
          ...cached,
        });
      }

      const db = admin.firestore();
      const [callerDoc, settings] = await Promise.all([
        retryFirebaseAdminQuotaCall(`admin-mfa-policy user read ${uid}`, () =>
          db.collection("users").doc(uid).get(),
        ),
        getAdminMfaSettings(db),
      ]);
      const callerData = callerDoc.exists ? callerDoc.data() || {} : {};
      const role = trimToString(callerData.role, 40).toLowerCase() || null;

      const legacyEnforcementMode = normalizeMfaEnforcementMode(
        settings.enforcementMode,
        "optional",
      );
      const superAdminEnforcementMode = normalizeMfaEnforcementMode(
        settings.superAdminEnforcementMode,
        legacyEnforcementMode,
      );
      const schoolAdminEnforcementMode = normalizeMfaEnforcementMode(
        settings.schoolAdminEnforcementMode,
        legacyEnforcementMode,
      );

      const enabledForSuperAdmins = Boolean(settings.enabledForSuperAdmins);
      const enabledForSchoolAdmins = Boolean(settings.enabledForSchoolAdmins);
      const appliesTo =
        (role === "super_admin" && enabledForSuperAdmins) ||
        (role === "school_admin" && enabledForSchoolAdmins);
      const enforcementMode =
        role === "super_admin"
          ? superAdminEnforcementMode
          : role === "school_admin"
            ? schoolAdminEnforcementMode
            : "off";
      const required = appliesTo && enforcementMode === "required";

      const userRecord = appliesTo ? await admin.auth().getUser(uid) : null;
      const enrolledFactors = Array.isArray(
        userRecord?.multiFactor?.enrolledFactors,
      )
        ? userRecord.multiFactor.enrolledFactors
        : [];
      const enrolledFactorsCount = enrolledFactors.length;
      const compliant = !required || enrolledFactorsCount > 0;

      const message =
        required && !compliant
          ? "Admin MFA policy requires MFA enrollment for your role. Enroll at least one second factor before signing in."
          : "Admin MFA policy check passed.";

      const payload = {
        role,
        enforcementMode,
        superAdminEnforcementMode,
        schoolAdminEnforcementMode,
        enabledForSuperAdmins,
        enabledForSchoolAdmins,
        appliesTo,
        required,
        enrolledFactorsCount,
        compliant,
        message,
      };

      setCachedAdminMfaPolicy(uid, payload);

      return res.json({
        success: true,
        cached: false,
        ...payload,
      });
    } catch (error) {
      console.error("Admin MFA policy status error:", error.message || error);
      return res
        .status(500)
        .json({ error: error.message || "Failed to resolve MFA policy" });
    }
  },
);

/**
 * Free Parent Login using Phone Number + Child's Date of Birth
 * Bypasses Firebase SMS OTP limitations by minting a Custom Token.
 * POST /api/auth/parent-login
 */
app.post("/api/auth/parent-login", authLimiter, async (req, res) => {
  try {
    const { phone, dob } = req.body;

    if (!phone || !dob) {
      return res.status(400).json({
        success: false,
        error: "Phone number and Date of Birth are required."
      });
    }

    const rawPhone = String(phone).trim();
    const normalizedPhone = normalizeWhatsappAddress(rawPhone).replace("whatsapp:", "");
    console.log(`[Auth] Parent login attempt for phone: ${normalizedPhone}, DOB: ${dob}`);

    // Generate phone variants to check (normalized, local 0..., and raw digits)
    const phoneVariants = [normalizedPhone, rawPhone, normalizedPhone.replace(/^\+/, "")];
    if (normalizedPhone.startsWith("+233")) {
      phoneVariants.push("0" + normalizedPhone.substring(4));
      phoneVariants.push(normalizedPhone.substring(4));
      phoneVariants.push("233" + normalizedPhone.substring(4));
    }
    // Remove duplicates and empty strings
    const uniquePhoneVariants = [...new Set(phoneVariants.filter(Boolean))];

    // Generate DOB variants (YYYY-MM-DD, MM/DD/YYYY, M/D/YYYY)
    const [y, m, d] = dob.split("-");
    const dobVariants = [
      dob,
      `${m}/${d}/${y}`,
      `${parseInt(m)}/${parseInt(d)}/${y}`
    ];

    const startTime = Date.now();
    // Query by phone variants across all admission contact fields.
    // Wrap in quota/backoff so a Firestore quota error degrades gracefully
    // instead of returning the generic "Internal server error during login."
    const studentsRef = admin.firestore().collection("students");
    const phoneFields = ["fatherPhone", "motherPhone", "guardianPhone"];
    const snapshots = await Promise.all(
      phoneFields.map((field) =>
        retryFirebaseAdminQuotaCall(
          `parent-login-${field}`,
          () => studentsRef.where(field, "in", uniquePhoneVariants.slice(0, 10)).get(),
        ),
      ),
    );
    const studentDocsById = new Map();
    snapshots.forEach((snapshot) => {
      snapshot.docs.forEach((doc) => studentDocsById.set(doc.id, doc));
    });
    const candidateDocs = Array.from(studentDocsById.values());
    
    console.log(`[Auth] Phone query found ${candidateDocs.length} potential matches in ${Date.now() - startTime}ms.`);

    // Filter by DOB in memory to handle different date formats
    const matches = candidateDocs.filter(doc => {
      const studentDob = String(doc.data().dob || "").trim();
      return dobVariants.includes(studentDob);
    });

    if (matches.length === 0) {
      return res.status(401).json({
        success: false,
        error: "Invalid login credentials. Please verify the phone number and your child's Date of Birth."
      });
    }

    const normalizeDigits = (value) => String(value || "").replace(/\D/g, "");
    const loginDigits = normalizeDigits(normalizedPhone);
    const phoneMatchesLogin = (value) => {
      const digits = normalizeDigits(value);
      return (
        loginDigits &&
        digits &&
        (loginDigits === digits ||
          loginDigits.endsWith(digits) ||
          digits.endsWith(loginDigits))
      );
    };
    if (!matches || matches.length === 0) {
      return res.status(401).json({
        success: false,
        error: "Invalid login credentials. Please verify the phone number and your child's Date of Birth."
      });
    }
    const firstMatch = matches[0];
    const firstMatchData = firstMatch?.data ? firstMatch.data() : firstMatch.data || {};
    const matchedContact = phoneMatchesLogin(firstMatchData.fatherPhone)
      ? {
          role: "father",
          name: firstMatchData.fatherName || "Father",
          phone: firstMatchData.fatherPhone,
        }
      : phoneMatchesLogin(firstMatchData.motherPhone)
        ? {
            role: "mother",
            name: firstMatchData.motherName || "Mother",
            phone: firstMatchData.motherPhone,
          }
        : {
            role: "guardian",
            name: firstMatchData.guardianName || "Guardian",
            phone: firstMatchData.guardianPhone,
          };

    // Match found! Grant access to ALL students associated with this phone number
    // This allows parents with multiple children to manage all of them with one login
    const allChildren = candidateDocs;
    const uid = normalizedPhone;
    const schoolIds = [...new Set(allChildren.map(doc => doc.data().schoolId))].filter(Boolean);
    const studentIds = allChildren.map(doc => doc.id);

    console.log(`[Auth] Parent login success for ${normalizedPhone}. Granting access to ${studentIds.length} students in schools: ${schoolIds.join(', ')}`);

    const customToken = await admin.auth().createCustomToken(uid, {
      role: "parent",
      schoolIds: schoolIds,
      studentIds: studentIds,
      parentContactRole: matchedContact.role,
      parentContactName: matchedContact.name,
      parentPhone: matchedContact.phone || normalizedPhone,
    });

    // Persist a trusted parent identity document so the security login-history
    // handler can resolve parent identity from users/{uid} after ID-token
    // verification. Only server-derived, already-validated values are written.
    // Merge semantics preserve any pre-existing fields on this document.
    // Fire-and-forget: don't block the login response on Firestore write
    admin
      .firestore()
      .collection("users")
      .doc(uid)
      .set(
        {
          role: "parent",
          fullName: matchedContact.name,
          phoneNumber: normalizedPhone,
          schoolIds,
          studentIds,
          parentContactRole: matchedContact.role,
          parentContactName: matchedContact.name,
          parentPhone: matchedContact.phone || normalizedPhone,
        },
        { merge: true },
      )
      .then(() => console.log("[Auth] User doc written successfully for uid:", uid))
      .catch((firestoreError) => {
        console.error("[Auth] Firestore write error (non-blocking):", firestoreError);
        // Don't throw - login should succeed even if Firestore write fails
      });

    return res.json({
      success: true,
      token: customToken
    });

  } catch (error) {
    // Surface the actual failure so quota errors are distinguishable from a
    // generic "internal server error" — this also helps debugging without
    // exposing secrets.
    const isQuota = isFirestoreQuotaError(error);
    console.error("Parent Custom Login Error:", error);
    return res.status(500).json({
      success: false,
      error: isQuota
        ? "Login temporarily unavailable due to a data service limit. Please try again in a moment."
        : "Internal server error during login.",
      code: isQuota ? "FIRESTORE_QUOTA_EXCEEDED" : undefined,
    });
  }
});

/**
 * Setup School Payment (Paystack Subaccount)
 * POST /api/schools/setup-payment
 */
app.get("/api/payments/banks", authMiddleware, async (req, res) => {
  try {
    const { uid } = req.user;
    const userDoc = await admin.firestore().collection("users").doc(uid).get();
    const role = userDoc.data()?.role || req.user?.role || "";
    if (!userDoc.exists || !["school_admin", "super_admin"].includes(role)) {
      return res.status(403).json({ error: "Only administrators can load payout banks." });
    }

    if (!PAYSTACK_SECRET_KEY || !isLivePaystackSecret()) {
      return res.status(500).json({ error: "Live Paystack banking is not configured." });
    }

    const paystackResponse = await fetch(
      "https://api.paystack.co/bank?currency=GHS&type=ghipss",
      { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` } },
    );
    const paystackData = await paystackResponse.json().catch(() => ({}));
    if (!paystackResponse.ok || !paystackData.status) {
      throw new Error(paystackData.message || "Could not load Ghana banks from Paystack.");
    }

    const banks = Array.isArray(paystackData.data)
      ? paystackData.data
          .filter((bank) => bank?.name && bank?.code)
          .map((bank) => ({ name: bank.name, code: String(bank.code) }))
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];

    return res.json({ success: true, banks });
  } catch (error) {
    console.error("[Payment Banks Error]:", error);
    return res.status(500).json({ error: error.message || "Could not load payout banks." });
  }
});

app.post("/api/schools/setup-payment", authMiddleware, async (req, res) => {
  try {
    const {
      schoolId,
      businessName,
      bankCode,
      accountNumber,
      contactPhone,
      method,
      bankName,
      accountName,
      momoNetwork,
      momoNumber,
      momoName,
    } = req.body;
    const { uid } = req.user;

    // 1. Verify caller is admin of this school
    const userDoc = await admin.firestore().collection("users").doc(uid).get();
    const userData = userDoc.data();
    const role = userData?.role || req.user?.role || "";
    const callerSchoolId = userData?.schoolId || req.user?.schoolId || null;
    if (
      !userData ||
      (role !== "super_admin" && (callerSchoolId !== schoolId || role !== "school_admin"))
    ) {
      return res.status(403).json({ error: "Forbidden: You are not authorized to setup payments for this school." });
    }

    const resolvedBusinessName =
      businessName ||
      (method === "Bank" ? accountName : momoName) ||
      accountName ||
      momoName;
    const resolvedBankCode =
      bankCode ||
      (method === "Bank" ? bankName : momoNetwork) ||
      bankName ||
      momoNetwork;
    const resolvedAccountNumber =
      accountNumber ||
      (method === "MoMo" ? momoNumber : accountNumber) ||
      momoNumber;

    if (!schoolId || !resolvedBusinessName || !resolvedBankCode || !resolvedAccountNumber) {
      return res.status(400).json({ error: "Business name, bank, and account number are required." });
    }

    if (!PAYSTACK_SECRET_KEY) {
      return res.status(500).json({ error: "Server configuration error: Paystack secret key missing." });
    }
    if (!isLivePaystackSecret()) {
      return res.status(500).json({ error: "Server Paystack configuration is still in test mode." });
    }

    const schoolRef = admin.firestore().collection("schools").doc(schoolId);
    const schoolDoc = await schoolRef.get();
    if (!schoolDoc.exists) {
      return res.status(404).json({ error: "School not found." });
    }

    const existingPaymentSettings = schoolDoc.data()?.paymentSettings || {};
    const existingSubaccountCode = String(existingPaymentSettings.subaccountCode || "").trim();
    const paystackPayload = {
      business_name: resolvedBusinessName,
      settlement_bank: resolvedBankCode,
      bank_code: resolvedBankCode,
      account_number: resolvedAccountNumber,
      percentage_charge: PLATFORM_FEE_PERCENTAGE,
      primary_contact_phone: contactPhone || userData.phone || "",
    };

    const sendSubaccountRequest = async (subaccountCode = "") => {
      const isUpdate = Boolean(subaccountCode);
      const response = await fetch(
        isUpdate
          ? `https://api.paystack.co/subaccount/${encodeURIComponent(subaccountCode)}`
          : "https://api.paystack.co/subaccount",
        {
          method: isUpdate ? "PUT" : "POST",
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(paystackPayload),
        },
      );
      const data = await response.json().catch(() => ({}));
      return { response, data };
    };

    let subaccountAction = existingSubaccountCode ? "updated" : "created";
    let { response: paystackResponse, data: paystackData } =
      await sendSubaccountRequest(existingSubaccountCode);

    if (existingSubaccountCode && (!paystackResponse.ok || !paystackData.status)) {
      const message = String(paystackData.message || "");
      const previousSubaccountMissing =
        paystackResponse.status === 404 || /subaccount.*(not found|does not exist)|invalid subaccount/i.test(message);
      if (previousSubaccountMissing) {
        ({ response: paystackResponse, data: paystackData } = await sendSubaccountRequest());
        subaccountAction = "recreated";
      }
    }

    if (!paystackResponse.ok || !paystackData.status) {
      console.error("Paystack Subaccount Error:", paystackData);
      return res.status(400).json({
        error:
          paystackData.message ||
          `Failed to ${existingSubaccountCode ? "update" : "create"} Paystack subaccount.`,
      });
    }

    const subaccountCode = paystackData.data.subaccount_code || existingSubaccountCode;
    // Any payout destination change must be reviewed again before checkout is enabled.
    const isVerified = subaccountAction === "created" && paystackData.data.is_verified === true;

    // 3. Store subaccount details in Firestore
    const resolvedMethod = method || (momoNumber || momoNetwork || momoName ? "MoMo" : "Bank");
    const paymentSettings = {
      method: resolvedMethod,
      status: isVerified ? "active" : "pending_verification",
      verificationStatus: isVerified ? "verified" : "pending",
      isVerified,
      paystackAccountName: paystackData.data.account_name || null,
      lastVerificationCheckAt: admin.firestore.FieldValue.serverTimestamp(),
      subaccountCode,
      platformFeePercentage: PLATFORM_FEE_PERCENTAGE,
      schoolSettlementPercentage: SCHOOL_SETTLEMENT_PERCENTAGE,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      setupAt: existingPaymentSettings.setupAt || admin.firestore.FieldValue.serverTimestamp(),
      payoutDetailsChangedAt: admin.firestore.FieldValue.serverTimestamp(),
      bankName: resolvedMethod === "Bank" ? (bankName || resolvedBankCode) : null,
      accountNumber: resolvedMethod === "Bank" ? resolvedAccountNumber : null,
      accountName: resolvedMethod === "Bank" ? resolvedBusinessName : null,
      momoNetwork: resolvedMethod === "MoMo" ? (momoNetwork || resolvedBankCode) : null,
      momoNumber: resolvedMethod === "MoMo" ? resolvedAccountNumber : null,
      momoName: resolvedMethod === "MoMo" ? resolvedBusinessName : null,
    };

    await schoolRef.update({
      paymentSettings
    });

    return res.json({
      success: true,
      action: subaccountAction,
      subaccountCode,
      isVerified,
      paymentSettings
    });

  } catch (error) {
    console.error("Payment Setup Error:", error);
    return res.status(500).json({ error: "Internal server error during payment setup." });
  }
});

/**
 * Send SMS Reminders via Arkesel
 * POST /api/admin/reminders/send
 */
app.post("/api/admin/reminders/send", authMiddleware, async (req, res) => {
  try {
    const { message, phones } = req.body;
    const { uid } = req.user;

    // 1. Verify caller is admin
    const userDoc = await admin.firestore().collection("users").doc(uid).get();
    const userData = userDoc.data();
    if (!userData || userData.role !== "school_admin") {
      return res.status(403).json({ error: "Forbidden: Only school admins can send reminders." });
    }

    if (!message || !phones || !Array.isArray(phones) || phones.length === 0) {
      return res.status(400).json({ error: "Message and at least one phone number are required." });
    }

    const schoolId = userData.schoolId;
    if (!schoolId) {
      return res.status(400).json({ error: "School not linked to admin." });
    }

    const schoolDoc = await admin.firestore().collection("schools").doc(schoolId).get();
    if (!schoolDoc.exists) {
      return res.status(404).json({ error: "School not found." });
    }

    // Fetch the global dynamic SMS pricing structure
    const smsConfigDoc = await admin.firestore().collection("settings").doc("platform_sms").get();
    const smsConfig = smsConfigDoc.exists ? smsConfigDoc.data() : {};
    const retailRate = Number(smsConfig.retailRatePerSms ?? 0.05);
    const wholesaleRate = Number(smsConfig.wholesaleRatePerSms ?? 0.02);

    const schoolData = schoolDoc.data();
    const walletBalance = schoolData?.smsWallet?.balance ?? 0;
    
    // Format phones to international format (233...) and discard unusable entries.
    const formattedPhones = Array.from(
      new Set(phones.map((phone) => normalizeSmsPhone(phone)).filter(Boolean)),
    );

    if (!formattedPhones.length) {
      return res.status(400).json({ error: "No valid parent phone numbers were selected." });
    }

    const totalCost = formattedPhones.length * retailRate;

    if (walletBalance < totalCost) {
      return res.status(400).json({ 
        error: `Insufficient SMS wallet balance. Sending requires GH₵ ${totalCost.toFixed(2)}, but your current balance is GH₵ ${walletBalance.toFixed(2)}. Please top up.` 
      });
    }

    const ARKESEL_API_KEY = process.env.ARKESEL_API_KEY;
    const ARKESEL_SENDER_ID = smsConfig.providerSenderId || process.env.ARKESEL_SENDER_ID || "SMGH";

    let smsData;

    if (!ARKESEL_API_KEY) {
      console.warn("⚠️ ARKESEL_API_KEY is not configured. Mocking successful SMS delivery for testing.");
      smsData = { status: "success", message: "Mock SMS sent successfully (development mode)." };
    } else {
      // Call Arkesel v2 API
      const smsResponse = await fetch("https://sms.arkesel.com/api/v2/sms/send", {
        method: "POST",
        headers: {
          "api-key": ARKESEL_API_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          sender: ARKESEL_SENDER_ID,
          message: message,
          recipients: formattedPhones
        })
      });

      smsData = await smsResponse.json().catch(() => ({}));

      if (!smsResponse.ok || smsData.status !== "success") {
        console.error("Arkesel SMS Error:", smsData);
        return res.status(400).json({ error: smsData.message || `Failed to send SMS via Arkesel (${smsResponse.status}).` });
      }
    }

    // Deduct the cost from SMS balance
    await admin.firestore().collection("schools").doc(userData.schoolId).set({
      smsWallet: {
        balance: admin.firestore.FieldValue.increment(-totalCost),
        lastSendAt: Date.now()
      }
    }, { merge: true });

    const totalWholesaleCost = formattedPhones.length * wholesaleRate;
    const totalProfitMargin = totalCost - totalWholesaleCost;

    // Record audit log in Firestore
    await admin.firestore().collection("reminders").add({
      schoolId: userData.schoolId,
      sentBy: uid,
      message,
      recipientCount: formattedPhones.length,
      recipientPhones: formattedPhones,
      cost: totalCost,
      wholesaleCost: totalWholesaleCost,
      profitMargin: totalProfitMargin,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      status: "success",
      apiResponse: smsData
    });

    const smsSummaryRef = admin.firestore().collection("settings").doc("platform_sms_summary");
    const schoolSmsUsageRef = admin.firestore().collection("sms_school_usage").doc(userData.schoolId);
    await Promise.all([
      smsSummaryRef.set({
        totalSmsSent: admin.firestore.FieldValue.increment(formattedPhones.length),
        totalRevenue: admin.firestore.FieldValue.increment(totalCost),
        totalWholesaleCost: admin.firestore.FieldValue.increment(totalWholesaleCost),
        totalProfitMargin: admin.firestore.FieldValue.increment(totalProfitMargin),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true }),
      schoolSmsUsageRef.set({
        schoolId: userData.schoolId,
        schoolName: schoolData?.name || "Unknown School",
        totalSms: admin.firestore.FieldValue.increment(formattedPhones.length),
        totalCost: admin.firestore.FieldValue.increment(totalCost),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true }),
    ]);

    const updatedSchoolDoc = await admin.firestore().collection("schools").doc(userData.schoolId).get();
    const newBalance = updatedSchoolDoc.data()?.smsWallet?.balance ?? 0;

    return res.json({
      success: true,
      message: "Reminders sent successfully.",
      newBalance
    });

  } catch (error) {
    console.error("SMS Reminders Error:", error);
    return res.status(500).json({ error: "Internal server error during SMS sending." });
  }
});

/**
 * Send in-app reminder notices to parent dashboards.
 * POST /api/admin/parent-notices
 */
app.post("/api/admin/parent-notices", authMiddleware, async (req, res) => {
  try {
    const { uid } = req.user;
    const {
      message,
      type = "info",
      targetStudentIds,
      targetClassId,
      targetClassName,
    } = req.body || {};

    const callerDoc = await admin.firestore().collection("users").doc(uid).get();
    const callerData = callerDoc.data();
    if (!callerData || callerData.role !== "school_admin") {
      return res.status(403).json({ error: "Forbidden: Only school admins can send parent dashboard notices." });
    }

    const schoolId = callerData.schoolId;
    const safeMessage = String(message || "").trim();
    const safeType = type === "urgent" ? "urgent" : "info";
    const requestedStudentIds = Array.isArray(targetStudentIds)
      ? [...new Set(targetStudentIds.map((id) => String(id || "").trim()).filter(Boolean))]
      : [];

    if (!schoolId) {
      return res.status(400).json({ error: "School not linked to admin." });
    }
    if (!safeMessage) {
      return res.status(400).json({ error: "Message is required." });
    }
    if (requestedStudentIds.length === 0) {
      return res.status(400).json({ error: "Select at least one parent recipient." });
    }

    const studentRefs = requestedStudentIds.map((id) =>
      admin.firestore().collection("students").doc(id),
    );
    const studentDocs = await admin.firestore().getAll(...studentRefs);
    const allowedStudentIds = studentDocs
      .filter((snap) => snap.exists && snap.data()?.schoolId === schoolId)
      .map((snap) => snap.id);

    if (allowedStudentIds.length === 0) {
      return res.status(400).json({ error: "No selected students belong to your school." });
    }

    const noticeRef = admin.firestore().collection("parent_notices").doc();
    const createdAt = Date.now();
    const expiresAt = createdAt + 14 * 24 * 60 * 60 * 1000;
    const date = new Date(createdAt).toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });

    const noticeDoc = {
      id: noticeRef.id,
      schoolId,
      message: safeMessage,
      date,
      type: safeType,
      targetType: "students",
      targetClassId: targetClassId ? String(targetClassId) : null,
      targetClassName: targetClassName ? String(targetClassName) : null,
      targetStudentIds: allowedStudentIds,
      recipientCount: allowedStudentIds.length,
      createdAt,
      expiresAt,
      createdBy: uid,
      createdByName: callerData.fullName || callerData.email || null,
    };

    await noticeRef.set(noticeDoc);

    return res.json({
      success: true,
      notice: noticeDoc,
      message: "Parent dashboard notice sent successfully.",
    });
  } catch (error) {
    console.error("Parent dashboard notice send error:", error);
    return res.status(500).json({
      error: error.message || "Failed to send parent dashboard notice.",
    });
  }
});

/**
 * Load in-app parent notice history for the admin.
 * GET /api/admin/parent-notices/history
 */
app.get("/api/admin/parent-notices/history", authMiddleware, async (req, res) => {
  try {
    const { uid } = req.user;
    const callerDoc = await admin.firestore().collection("users").doc(uid).get();
    const callerData = callerDoc.data();
    if (!callerData || callerData.role !== "school_admin") {
      return res.status(403).json({ error: "Forbidden: Only school admins can view parent notice history." });
    }

    const schoolId = callerData.schoolId;
    if (!schoolId) {
      return res.status(400).json({ error: "School not linked to admin." });
    }

    const noticesSnap = await admin
      .firestore()
      .collection("parent_notices")
      .where("schoolId", "==", schoolId)
      .get();

    const noticeIds = noticesSnap.docs.map((docSnap) => docSnap.id);
    const readsByNotice = new Map();

    const readsSnap = await admin
      .firestore()
      .collection("parent_notice_reads")
      .where("schoolId", "==", schoolId)
      .get();

    const noticeIdSet = new Set(noticeIds);
    readsSnap.docs.forEach((readDoc) => {
      const read = { id: readDoc.id, ...readDoc.data() };
      if (!noticeIdSet.has(read.noticeId)) return;
      const existing = readsByNotice.get(read.noticeId) || [];
      existing.push(read);
      readsByNotice.set(read.noticeId, existing);
    });

    const now = Date.now();
    const notices = noticesSnap.docs
      .map((docSnap) => {
        const notice = { id: docSnap.id, ...docSnap.data() };
        const reads = (readsByNotice.get(docSnap.id) || []).sort(
          (a, b) => Number(b.readAt || 0) - Number(a.readAt || 0),
        );
        return {
          ...notice,
          status: notice.expiresAt && Number(notice.expiresAt) <= now ? "expired" : "active",
          readCount: reads.length,
          unreadCount: Math.max(0, Number(notice.recipientCount || 0) - reads.length),
          reads,
        };
      })
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
      .slice(0, 100);

    return res.json({ success: true, notices });
  } catch (error) {
    console.error("Parent dashboard notice history load error:", error);
    return res.status(500).json({
      error: error.message || "Failed to load parent dashboard notice history.",
    });
  }
});

/**
 * Delete one parent dashboard notice and its read receipt history.
 * DELETE /api/admin/parent-notices/:noticeId
 */
app.delete("/api/admin/parent-notices/:noticeId", authMiddleware, async (req, res) => {
  try {
    const { uid } = req.user;
    const noticeId = String(req.params.noticeId || "").trim();
    if (!noticeId) {
      return res.status(400).json({ error: "noticeId is required." });
    }

    const callerDoc = await admin.firestore().collection("users").doc(uid).get();
    const callerData = callerDoc.data();
    if (!callerData || callerData.role !== "school_admin") {
      return res.status(403).json({ error: "Forbidden: Only school admins can delete parent notice history." });
    }

    const schoolId = callerData.schoolId;
    if (!schoolId) {
      return res.status(400).json({ error: "School not linked to admin." });
    }

    const noticeRef = admin.firestore().collection("parent_notices").doc(noticeId);
    const noticeSnap = await noticeRef.get();
    if (!noticeSnap.exists || noticeSnap.data()?.schoolId !== schoolId) {
      return res.status(404).json({ error: "Parent notice not found." });
    }

    const readsSnap = await admin
      .firestore()
      .collection("parent_notice_reads")
      .where("schoolId", "==", schoolId)
      .get();

    const matchingReadDocs = readsSnap.docs.filter(
      (readDoc) => readDoc.data()?.noticeId === noticeId,
    );

    const deleteBatch = admin.firestore().batch();
    deleteBatch.delete(noticeRef);
    matchingReadDocs.slice(0, 450).forEach((readDoc) => {
      deleteBatch.delete(readDoc.ref);
    });
    await deleteBatch.commit();

    return res.json({
      success: true,
      deletedReadReceipts: matchingReadDocs.length,
      message: "Parent notice history deleted.",
    });
  } catch (error) {
    console.error("Parent dashboard notice delete error:", error);
    return res.status(500).json({
      error: error.message || "Failed to delete parent dashboard notice history.",
    });
  }
});

/**
 * Load parent dashboard reminder notices for one linked student.
 * GET /api/parent/notices?schoolId=...&studentId=...&classId=...
 */
app.get("/api/parent/notices", authMiddleware, async (req, res) => {
  try {
    const schoolId = String(req.query.schoolId || "").trim();
    const studentId = String(req.query.studentId || "").trim();
    const classId = String(req.query.classId || "").trim();

    if (!schoolId || !studentId) {
      return res.status(400).json({ error: "schoolId and studentId are required." });
    }

    const studentSnap = await admin.firestore().collection("students").doc(studentId).get();
    if (!studentSnap.exists || studentSnap.data()?.schoolId !== schoolId) {
      return res.status(404).json({ error: "Student not found." });
    }

    const tokenStudentIds = Array.isArray(req.user?.studentIds) ? req.user.studentIds : [];
    const isLinkedByClaim = tokenStudentIds.includes(studentId);
    const requesterRole = String(req.user?.role || req.user?.userRole || "").toLowerCase();
    const requesterUid = String(req.user?.uid || "");
    const requesterDigits = requesterUid.replace(/\D/g, "");
    const studentData = studentSnap.data() || {};
    const contactDigits = [
      studentData.fatherPhone,
      studentData.motherPhone,
      studentData.guardianPhone,
      studentData.parentPhone,
    ].map((phone) => String(phone || "").replace(/\D/g, ""));
    const isLinkedByPhone = contactDigits.some(
      (phone) =>
        phone &&
        requesterDigits &&
        (phone === requesterDigits ||
          phone.endsWith(requesterDigits) ||
          requesterDigits.endsWith(phone)),
    );

    const callerDoc = await admin.firestore().collection("users").doc(req.user.uid).get();
    const callerData = callerDoc.exists ? callerDoc.data() || {} : {};
    const isSchoolStaffForStudent =
      ["school_admin", "teacher"].includes(String(callerData.role || "").toLowerCase()) &&
      callerData.schoolId === schoolId;
    const isLinkedParent =
      requesterRole === "parent" && (isLinkedByClaim || isLinkedByPhone);

    if (!isLinkedParent && !isSchoolStaffForStudent) {
      return res.status(403).json({ error: "Forbidden: You can only read notices for linked students." });
    }

    const noticesSnap = await admin
      .firestore()
      .collection("parent_notices")
      .where("schoolId", "==", schoolId)
      .get();

    const className = String(req.query.className || "").trim();
    const now = Date.now();
    const expiredDocs = noticesSnap.docs.filter((docSnap) => {
      const expiresAt = Number(docSnap.data()?.expiresAt || 0);
      return expiresAt > 0 && expiresAt <= now;
    });
    if (expiredDocs.length > 0) {
      const batch = admin.firestore().batch();
      expiredDocs.slice(0, 450).forEach((docSnap) => batch.delete(docSnap.ref));
      await batch.commit().catch((error) => {
        console.warn("Expired parent notice cleanup skipped:", error?.message || error);
      });
    }

    const matchedNotices = noticesSnap.docs
      .map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }))
      .filter((notice) => {
        const expiresAt = Number(notice.expiresAt || 0);
        if (expiresAt > 0 && expiresAt <= now) return false;
        if (notice.targetType === "all") return true;
        if (notice.targetType === "class") {
          return notice.targetClassId === classId || notice.targetClassName === className;
        }
        return Array.isArray(notice.targetStudentIds) &&
          notice.targetStudentIds.includes(studentId);
      });

    const readRefs = matchedNotices.map((notice) => {
      const receiptId = crypto
        .createHash("sha256")
        .update(`${notice.id}:${studentId}:${req.user.uid}`)
        .digest("hex");
      return admin.firestore().collection("parent_notice_reads").doc(receiptId);
    });
    const readDocs = readRefs.length ? await admin.firestore().getAll(...readRefs) : [];
    const readNoticeIds = new Set(
      readDocs
        .filter((readDoc) => readDoc.exists)
        .map((readDoc) => String(readDoc.data()?.noticeId || "")),
    );

    const notices = matchedNotices
      .filter((notice) => !readNoticeIds.has(notice.id))
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
      .slice(0, 20);

    return res.json({ success: true, notices });
  } catch (error) {
    console.error("Parent dashboard notices load error:", error);
    return res.status(500).json({
      error: error.message || "Failed to load parent dashboard notices.",
    });
  }
});

/**
 * Mark a parent dashboard reminder notice as read for the current parent.
 * POST /api/parent/notices/:noticeId/read
 */
app.post("/api/parent/notices/:noticeId/read", authMiddleware, async (req, res) => {
  try {
    const noticeId = String(req.params.noticeId || "").trim();
    const schoolId = String(req.body?.schoolId || "").trim();
    const studentId = String(req.body?.studentId || "").trim();
    const parentName = String(req.body?.parentName || "").trim();

    if (!noticeId || !schoolId || !studentId) {
      return res.status(400).json({ error: "noticeId, schoolId, and studentId are required." });
    }

    const [noticeSnap, studentSnap] = await Promise.all([
      admin.firestore().collection("parent_notices").doc(noticeId).get(),
      admin.firestore().collection("students").doc(studentId).get(),
    ]);

    if (!noticeSnap.exists || noticeSnap.data()?.schoolId !== schoolId) {
      return res.status(404).json({ error: "Notice not found." });
    }
    if (!studentSnap.exists || studentSnap.data()?.schoolId !== schoolId) {
      return res.status(404).json({ error: "Student not found." });
    }

    const tokenStudentIds = Array.isArray(req.user?.studentIds) ? req.user.studentIds : [];
    const isLinkedByClaim = tokenStudentIds.includes(studentId);
    const requesterRole = String(req.user?.role || req.user?.userRole || "").toLowerCase();
    const requesterUid = String(req.user?.uid || "");
    const requesterDigits = requesterUid.replace(/\D/g, "");
    const studentData = studentSnap.data() || {};
    const contactDigits = [
      studentData.fatherPhone,
      studentData.motherPhone,
      studentData.guardianPhone,
      studentData.parentPhone,
    ].map((phone) => String(phone || "").replace(/\D/g, ""));
    const isLinkedByPhone = contactDigits.some(
      (phone) =>
        phone &&
        requesterDigits &&
        (phone === requesterDigits ||
          phone.endsWith(requesterDigits) ||
          requesterDigits.endsWith(phone)),
    );

    if (requesterRole !== "parent" || (!isLinkedByClaim && !isLinkedByPhone)) {
      return res.status(403).json({ error: "Forbidden: You can only mark notices for linked students." });
    }

    const notice = noticeSnap.data() || {};
    const now = Date.now();
    if (notice.expiresAt && Number(notice.expiresAt) <= now) {
      await noticeSnap.ref.delete().catch(() => {});
      return res.json({ success: true, message: "Notice expired and was removed." });
    }

    const targetMatches =
      notice.targetType === "all" ||
      (notice.targetType === "class" &&
        (notice.targetClassId === studentData.classId || notice.targetClassName === studentData.className)) ||
      (Array.isArray(notice.targetStudentIds) && notice.targetStudentIds.includes(studentId));

    if (!targetMatches) {
      return res.status(403).json({ error: "Forbidden: Notice is not linked to this student." });
    }

    const receiptId = crypto
      .createHash("sha256")
      .update(`${noticeId}:${studentId}:${req.user.uid}`)
      .digest("hex");
    const readAt = now;
    const readDoc = {
      noticeId,
      schoolId,
      studentId,
      studentName: studentData.name || studentData.fullName || null,
      parentUid: req.user.uid,
      parentName: parentName || req.user.parentContactName || req.user.name || null,
      parentPhone: req.user.parentPhone || req.user.phone_number || req.user.uid || null,
      readAt,
      expiresAt: readAt + 14 * 24 * 60 * 60 * 1000,
    };

    await admin
      .firestore()
      .collection("parent_notice_reads")
      .doc(receiptId)
      .set(readDoc, { merge: true });

    return res.json({ success: true, message: "Notice marked as read." });
  } catch (error) {
    console.error("Parent dashboard notice mark-read error:", error);
    return res.status(500).json({
      error: error.message || "Failed to mark parent dashboard notice as read.",
    });
  }
});

const PLATFORM_BROADCAST_ROLES = new Set([
  "school_admin",
  "teacher",
  "parent",
]);

const normalizeBroadcastMillis = (value) => {
  if (!value) return null;
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value?.toMillis === "function") return value.toMillis();
  if (typeof value?._seconds === "number") return value._seconds * 1000;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
};

const resolvePlatformBroadcastViewer = async (req) => {
  const uid = String(req.user?.uid || "").trim();
  const callerSnap = uid
    ? await admin.firestore().collection("users").doc(uid).get()
    : null;
  const caller = callerSnap?.exists ? callerSnap.data() || {} : {};
  const role = String(
    caller.role || req.user?.role || req.user?.userRole || "",
  ).toLowerCase();
  const schoolIds = new Set(
    [caller.schoolId, req.user?.schoolId]
      .map((value) => String(value || "").trim())
      .filter(Boolean),
  );

  if (role === "parent") {
    const linkedStudentIds = [
      ...(Array.isArray(caller.studentIds) ? caller.studentIds : []),
      ...(Array.isArray(caller.linkedStudentIds) ? caller.linkedStudentIds : []),
      ...(Array.isArray(req.user?.studentIds) ? req.user.studentIds : []),
      ...(Array.isArray(req.user?.linkedStudentIds)
        ? req.user.linkedStudentIds
        : []),
    ]
      .map((value) => String(value || "").trim())
      .filter(Boolean)
      .slice(0, 25);

    if (linkedStudentIds.length > 0) {
      const studentRefs = linkedStudentIds.map((studentId) =>
        admin.firestore().collection("students").doc(studentId),
      );
      const studentDocs = await admin.firestore().getAll(...studentRefs);
      studentDocs.forEach((studentDoc) => {
        if (!studentDoc.exists) return;
        const schoolId = String(studentDoc.data()?.schoolId || "").trim();
        if (schoolId) schoolIds.add(schoolId);
      });
    }
  }

  return { uid, role, schoolIds: [...schoolIds], caller };
};

const platformBroadcastMatchesViewer = (broadcast, viewer, now = Date.now()) => {
  const publishAt = normalizeBroadcastMillis(broadcast.publishAt);
  const expiresAt = normalizeBroadcastMillis(broadcast.expiresAt);
  const audienceRoles = Array.isArray(broadcast.audienceRoles)
    ? broadcast.audienceRoles.map((value) => String(value || "").toLowerCase())
    : [];
  const targetSchoolIds = Array.isArray(broadcast.targetSchoolIds)
    ? broadcast.targetSchoolIds.map((value) => String(value || ""))
    : [];

  const isPublished =
    broadcast.status === "PUBLISHED" || broadcast.status === "SCHEDULED";
  const isLive = !publishAt || publishAt <= now;
  const isActive = !expiresAt || expiresAt > now;
  const matchesRole =
    audienceRoles.length === 0 || audienceRoles.includes(viewer.role);
  const matchesSchool =
    broadcast.targetType === "ALL" ||
    (broadcast.targetType === "SCHOOLS" &&
      targetSchoolIds.some((schoolId) => viewer.schoolIds.includes(schoolId)));

  return isPublished && isLive && isActive && matchesRole && matchesSchool;
};

/**
 * Load the current dashboard user's eligible, unread platform broadcasts.
 * GET /api/platform-broadcasts/inbox
 */
app.get("/api/platform-broadcasts/inbox", authMiddleware, async (req, res) => {
  try {
    const viewer = await retryFirebaseAdminQuotaCall(
      "platform-broadcasts viewer resolve",
      () => resolvePlatformBroadcastViewer(req),
    );
    if (!viewer.uid || !PLATFORM_BROADCAST_ROLES.has(viewer.role)) {
      return res.json({ success: true, broadcasts: [] });
    }

    const broadcastSnap = await retryFirebaseAdminQuotaCall(
      "platform-broadcasts query",
      () =>
        admin
          .firestore()
          .collection("platformBroadcasts")
          .orderBy("createdAt", "desc")
          .limit(100)
          .get(),
    );
    const now = Date.now();
    const eligible = broadcastSnap.docs
      .map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }))
      .filter((broadcast) =>
        platformBroadcastMatchesViewer(broadcast, viewer, now),
      );

    const receiptRefs = eligible.map((broadcast) => {
      const receiptId = crypto
        .createHash("sha256")
        .update(`${broadcast.id}:${viewer.uid}`)
        .digest("hex");
      return admin
        .firestore()
        .collection("platformBroadcastReceipts")
        .doc(receiptId);
    });
    const receiptDocs = receiptRefs.length
      ? await retryFirebaseAdminQuotaCall(
          "platform-broadcast receipts",
          () => admin.firestore().getAll(...receiptRefs),
        )
      : [];
    const hiddenBroadcastIds = new Set();
    receiptDocs.forEach((receiptDoc) => {
      if (!receiptDoc.exists) return;
      const receipt = receiptDoc.data() || {};
      const snoozedUntil = Number(receipt.snoozedUntil || 0);
      if (
        receipt.acknowledgedAt ||
        receipt.dismissedAt ||
        (snoozedUntil > now)
      ) {
        hiddenBroadcastIds.add(String(receipt.broadcastId || ""));
      }
    });

    const priorityRank = { CRITICAL: 0, IMPORTANT: 1, NORMAL: 2 };
    const broadcasts = eligible
      .filter((broadcast) => !hiddenBroadcastIds.has(broadcast.id))
      .sort((left, right) => {
        const priorityDelta =
          (priorityRank[left.priority] ?? 3) -
          (priorityRank[right.priority] ?? 3);
        if (priorityDelta !== 0) return priorityDelta;
        return (
          Number(normalizeBroadcastMillis(right.createdAt) || 0) -
          Number(normalizeBroadcastMillis(left.createdAt) || 0)
        );
      })
      .slice(0, 10);

    return res.json({ success: true, broadcasts });
  } catch (error) {
    console.error("Platform broadcast inbox error:", error);
    return res.status(500).json({
      error: error.message || "Failed to load platform announcements.",
    });
  }
});

/**
 * Record an impression, dismissal, snooze, or acknowledgement.
 * POST /api/platform-broadcasts/:broadcastId/receipt
 */
app.post(
  "/api/platform-broadcasts/:broadcastId/receipt",
  authMiddleware,
  async (req, res) => {
    try {
      const broadcastId = String(req.params.broadcastId || "").trim();
      const action = String(req.body?.action || "").toLowerCase();
      const allowedActions = new Set([
        "impression",
        "read",
        "acknowledge",
        "dismiss",
        "snooze",
      ]);
      if (!broadcastId || !allowedActions.has(action)) {
        return res.status(400).json({ error: "A valid receipt action is required." });
      }

      const viewer = await resolvePlatformBroadcastViewer(req);
      if (!viewer.uid || !PLATFORM_BROADCAST_ROLES.has(viewer.role)) {
        return res.status(403).json({ error: "Broadcast receipt is not available for this role." });
      }

      const broadcastRef = admin
        .firestore()
        .collection("platformBroadcasts")
        .doc(broadcastId);
      const broadcastSnap = await broadcastRef.get();
      if (
        !broadcastSnap.exists ||
        !platformBroadcastMatchesViewer(
          { id: broadcastSnap.id, ...broadcastSnap.data() },
          viewer,
        )
      ) {
        return res.status(404).json({ error: "Announcement not found." });
      }

      const now = Date.now();
      const actionFields = {
        impression: { shownAt: now },
        read: { readAt: now },
        acknowledge: { readAt: now, acknowledgedAt: now, snoozedUntil: null },
        dismiss: { readAt: now, dismissedAt: now, snoozedUntil: null },
        snooze: { readAt: now, snoozedUntil: now + 4 * 60 * 60 * 1000 },
      }[action];
      const receiptId = crypto
        .createHash("sha256")
        .update(`${broadcastId}:${viewer.uid}`)
        .digest("hex");
      const receiptRef = admin
        .firestore()
        .collection("platformBroadcastReceipts")
        .doc(receiptId);
      const receipt = {
        broadcastId,
        userId: viewer.uid,
        userRole: viewer.role,
        schoolIds: viewer.schoolIds,
        updatedAt: now,
        ...actionFields,
      };

      await receiptRef.set(receipt, { merge: true });
      return res.json({ success: true, receipt });
    } catch (error) {
      console.error("Platform broadcast receipt error:", error);
      return res.status(500).json({
        error: error.message || "Failed to update announcement receipt.",
      });
    }
  },
);

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || "";
const PAYSTACK_PLAN_CODE = process.env.PAYSTACK_PLAN_CODE || "";
const PAYSTACK_CALLBACK_URL = process.env.PAYSTACK_CALLBACK_URL || "";
const PAYSTACK_WEBHOOK_SECRET = process.env.PAYSTACK_WEBHOOK_SECRET || "";
const PLATFORM_FEE_PERCENTAGE = 2.5;
const SCHOOL_SETTLEMENT_PERCENTAGE = 100 - PLATFORM_FEE_PERCENTAGE;
const isLivePaystackSecret = () => /^sk_live_/i.test(String(PAYSTACK_SECRET_KEY || "").trim());
// Production default: Paystack must use live keys. Set PAYSTACK_ALLOW_TEST_MODE=true
// to explicitly permit sk_test_ keys (for local/QA testing only — never in production).
const allowPaystackTestMode = () => String(process.env.PAYSTACK_ALLOW_TEST_MODE || "").toLowerCase() === "true";
const paystackConfigReady = () => Boolean(PAYSTACK_SECRET_KEY) && (isLivePaystackSecret() || allowPaystackTestMode());
const paystackWebhookConfigReady = () => Boolean(PAYSTACK_WEBHOOK_SECRET);

const APP_ENV = process.env.APP_ENV || "development";
const SUPERADMIN_NVIDIA_API_KEY = String(
  process.env.NVIDIA_API_KEY || "",
).trim();

const isAiProviderConfigured = () => {
  const provider = String(AI_PROVIDER || "nvidia").trim();
  if (provider === "nvidia") {
    return Boolean(SUPERADMIN_NVIDIA_API_KEY);
  }
  return Boolean(process.env.AI_API_KEY);
};
const DEMO_NOTIFY_EMAIL =
  process.env.DEMO_NOTIFY_EMAIL || "info@schoolmanagergh.com";
const DEMO_NOTIFY_WHATSAPP =
  process.env.DEMO_NOTIFY_WHATSAPP || "+233549175604";
const TRIAL_NOTIFY_EMAIL =
  process.env.TRIAL_NOTIFY_EMAIL || DEMO_NOTIFY_EMAIL || "info@schoolmanagergh.com";
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const RESEND_FROM_EMAIL = process.env.RESEND_FROM_EMAIL || "";
const RESEND_FROM_NAME = process.env.RESEND_FROM_NAME || "School Manager GH";
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || "";
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || "";
const TWILIO_WHATSAPP_FROM = process.env.TWILIO_WHATSAPP_FROM || "";
const SUPER_ADMIN_ASSISTANT_NAME = "School Manager GH AI";
const SUPERADMIN_AI_MODE = (
  process.env.SUPERADMIN_AI_MODE || "nvidia_first"
).toLowerCase();
const SUPERADMIN_AI_TIMEOUT_MS = Math.min(
  120000,
  Math.max(
    30000,
    Number(
      process.env.SUPERADMIN_AI_TIMEOUT_MS ||
        90000,
    ) || 90000,
  ),
);
const AI_CONTEXT_CACHE_TTL_MS = Number(
  process.env.SUPERADMIN_AI_CACHE_TTL_MS || 45000,
);
const AI_CONTEXT_CACHE_MAX_ENTRIES = Math.max(
  20,
  Math.floor(
    parsePositiveNumber(process.env.SUPERADMIN_AI_CACHE_MAX_ENTRIES, 80),
  ),
);
const AI_CONTEXT_CACHE = new Map();
const SUPERADMIN_VIEW_CACHE_TTL_MS = Number(
  process.env.SUPERADMIN_VIEW_CACHE_TTL_MS || 45000,
);
const SUPERADMIN_VIEW_CACHE_MAX_ENTRIES = Math.max(
  50,
  Math.floor(
    parsePositiveNumber(process.env.SUPERADMIN_VIEW_CACHE_MAX_ENTRIES, 500),
  ),
);
const SUPERADMIN_VIEW_CACHE = new Map();

const formatDemoRequestText = (demoDoc) => {
  const lines = [
    "New Book a Demo request",
    "",
    `School: ${demoDoc.schoolName || "Not provided"}`,
    `Contact: ${demoDoc.fullName || "Not provided"}`,
    `Role: ${demoDoc.role || "Not provided"}`,
    `Phone: ${demoDoc.phone || "Not provided"}`,
    `Email: ${demoDoc.email || "Not provided"}`,
    `Students: ${demoDoc.studentCount || "Not provided"}`,
    `School type: ${demoDoc.schoolType || "Not provided"}`,
    `Preferred date: ${demoDoc.preferredDate || "Not provided"}`,
    `Preferred time: ${demoDoc.preferredTime || "Not provided"}`,
  ];
  if (demoDoc.message) {
    lines.push("", `Message: ${demoDoc.message}`);
  }
  return lines.join("\n");
};

const buildDemoWhatsappUrl = (demoDoc) => {
  const phone = String(DEMO_NOTIFY_WHATSAPP || "")
    .replace(/^whatsapp:/i, "")
    .replace(/\D/g, "");
  return `https://wa.me/${phone}?text=${encodeURIComponent(formatDemoRequestText(demoDoc))}`;
};

const formatDemoRequestHtml = (demoDoc) => {
  const rows = [
    ["School", demoDoc.schoolName],
    ["Contact", demoDoc.fullName],
    ["Role", demoDoc.role],
    ["Phone", demoDoc.phone],
    ["Email", demoDoc.email],
    ["Students", demoDoc.studentCount],
    ["School type", demoDoc.schoolType],
    ["Preferred date", demoDoc.preferredDate],
    ["Preferred time", demoDoc.preferredTime],
    ["Message", demoDoc.message],
  ];

  return `
    <div style="font-family:Arial,sans-serif;line-height:1.5;color:#0f172a">
      <h2 style="margin:0 0 16px">New Book a Demo request</h2>
      <table cellpadding="8" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:640px">
        ${rows
          .map(
            ([label, value]) => `
              <tr>
                <td style="border:1px solid #e2e8f0;font-weight:700;background:#f8fafc;width:160px">${escapeHtml(label)}</td>
                <td style="border:1px solid #e2e8f0">${escapeHtml(value || "Not provided")}</td>
              </tr>
            `,
          )
          .join("")}
      </table>
    </div>
  `;
};

const sendDemoEmailNotification = async (demoDoc) => {
  if (!RESEND_API_KEY || !RESEND_FROM_EMAIL || !DEMO_NOTIFY_EMAIL) {
    return {
      sent: false,
      skipped: true,
      reason:
        "Missing RESEND_API_KEY, RESEND_FROM_EMAIL, or DEMO_NOTIFY_EMAIL.",
    };
  }

  const from = RESEND_FROM_NAME
    ? `${RESEND_FROM_NAME} <${RESEND_FROM_EMAIL}>`
    : RESEND_FROM_EMAIL;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [DEMO_NOTIFY_EMAIL],
      reply_to: demoDoc.email || undefined,
      subject: `Book a Demo: ${demoDoc.schoolName || "New school"}`,
      text: formatDemoRequestText(demoDoc),
      html: formatDemoRequestHtml(demoDoc),
    }),
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body?.message || `Resend failed with ${response.status}`);
  }
  return { sent: true, provider: "resend", id: body?.id || null };
};

const sendDemoNotifications = async (demoDoc) => {
  const [emailResult] = await Promise.allSettled([
    sendDemoEmailNotification(demoDoc),
  ]);

  const normalizeResult = (result) =>
    result.status === "fulfilled"
      ? result.value
      : {
          sent: false,
          skipped: false,
          error: result.reason?.message || String(result.reason),
        };

  const notifications = {
    email: normalizeResult(emailResult),
    whatsapp: {
      sent: false,
      skipped: true,
      provider: "direct_whatsapp_link",
      url: buildDemoWhatsappUrl(demoDoc),
      reason: "Demo WhatsApp alerts use the direct WhatsApp Business link, not Twilio.",
    },
  };

  console.info("[BookDemo] notification results", notifications);
  return notifications;
};

/**
 * POST /api/auth/send-password-reset-email
 * Sends a Firebase password reset link via Resend for improved deliverability
 */
app.post("/api/auth/send-password-reset-email", authLimiter, async (req, res) => {
  try {
    const { email } = req.body || {};

    if (!email || !String(email).trim()) {
      return res.status(400).json({ error: "Email is required" });
    }

    if (!RESEND_API_KEY || !RESEND_FROM_EMAIL) {
      return res.status(500).json({ error: "Email service not configured" });
    }

    const normalizedEmail = String(email).trim().toLowerCase();

// Generate a Firebase password reset link (handled by Firebase Admin)
    const resetLink = await admin.auth().generatePasswordResetLink(normalizedEmail);

    const from = RESEND_FROM_NAME
      ? `${RESEND_FROM_NAME} <${RESEND_FROM_EMAIL}>`
      : RESEND_FROM_EMAIL;

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [normalizedEmail],
        subject: "Reset your School Manager GH password",
        html: `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
    img { -ms-interpolation-mode: bicubic; border: 0; height: auto; line-height: 100%; outline: none; text-decoration: none; }
    body { margin: 0; padding: 0; width: 100% !important; min-width: 100%; background-color: #f3f4f6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; }
    .email-wrapper { width: 100%; max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 16px; overflow: hidden; }
    .header { background: linear-gradient(135deg, #0B4A82, #1160A8); padding: 32px 20px; text-align: center; }
    .header img { height: 48px; width: auto; display: block; margin: 0 auto; }
    .header-title { color: #ffffff; font-size: 24px; font-weight: 700; line-height: 1.3; margin: 20px 0 0; }
    .content { padding: 32px 20px; color: #0f172a; }
    .content p { font-size: 16px; line-height: 1.6; margin: 0 0 16px; }
    .button-container { text-align: center; }
    .cta-button { display: inline-block; background: #0B4A82; color: #ffffff !important; text-decoration: none; border-radius: 999px; padding: 14px 28px; font-size: 15px; font-weight: 700; min-width: 200px; }
    .link-text { color: #64748B; font-size: 13px; line-height: 1.6; word-break: break-all; }
    .link-text a { color: #0B4A82; text-decoration: none; }
    .footer { background: #F8FAFC; padding: 16px 20px; text-align: center; color: #94A3B8; font-size: 12px; }
    .footer p { margin: 0; }
    @media screen and (max-width: 600px) {
      .email-wrapper { border-radius: 0; }
      .header { padding: 24px 16px; }
      .header-title { font-size: 20px; }
      .content { padding: 24px 16px; }
      .cta-button { width: 100% !important; max-width: 100%; box-sizing: border-box; }
    }
  </style>
</head>
<body>
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color:#f3f4f6;">
    <tr>
      <td align="center" style="padding:20px;">
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" class="email-wrapper">
          <tr>
            <td class="header">
              <img src="https://school-manager-gh.web.app/logo.png" alt="School Manager GH" />
              <h1 class="header-title">Password Reset</h1>
            </td>
          </tr>
          <tr>
            <td class="content">
              <p>We received a request to reset your password. Click the button below to proceed.</p>
              <div class="button-container">
                <a href="${resetLink}" class="cta-button">Reset password</a>
              </div>
              <p class="link-text">Or paste this link into your browser: <a href="${resetLink}">${resetLink}</a></p>
              <p style="font-size:12px;color:#999;margin-top:18px;">If you didn't request this, you can ignore this email.</p>
            </td>
          </tr>
          <tr>
            <td class="footer">
              <p>School Manager GH</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
      `,
      }),
    });

    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("Resend send reset email error:", body);
      // Still return success to prevent email enumeration
      return res.json({ success: true, message: "If an account exists for that email, a password reset link has been sent." });
    }

    return res.json({ success: true, message: "If an account exists for that email, a password reset link has been sent." });
} catch (error) {
    console.error("/api/auth/send-password-reset-email error:", error);
    // Return generic success message to prevent email enumeration
    return res.json({ success: true, message: "If an account exists for that email, a password reset link has been sent." });
}
});

const summarizeNotificationFailure = (result = {}) =>
  result.reason || result.error || (result.skipped ? "Skipped" : "Not sent");

const writeTrialNotificationAudit = async ({ schoolId, adminEmail, schoolName, notifications }) => {
  try {
    await admin.firestore().collection("notification_logs").add({
      schoolId: schoolId || null,
      recipient: adminEmail || null,
      type: "start_trial_notifications",
      status: Object.values(notifications || {}).every((result) => result?.sent)
        ? "sent"
        : "partial_or_failed",
      errorMessage: Object.entries(notifications || {})
        .filter(([, result]) => !result?.sent)
        .map(([channel, result]) => `${channel}: ${summarizeNotificationFailure(result)}`)
        .join("; "),
      metadata: {
        schoolName: schoolName || null,
        notifications,
      },
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (error) {
    console.warn("[StartTrial] Failed to write notification audit log:", error?.message || error);
  }
};

const buildAiSystemPrompt = (dataContext) => {
  const base = `You are ${SUPER_ADMIN_ASSISTANT_NAME}, the owner-level AI agent for School Manager GH.
You are a precise operations command agent for the platform owner.
Answer directly, concretely, and helpfully.
For School Manager GH platform questions, answer accurately from DATA_CONTEXT only.
For general knowledge, planning, writing, troubleshooting, or explanation questions that do not depend on private platform data, answer normally using your general reasoning.
If the user asks for platform analysis, summarize with real numbers, names, IDs, dates, and notable exceptions when relevant.
If the user asks for an action and you have enough information, propose one action.
If fields are missing, ask only for the missing fields and do not invent values.
You can prepare owner actions, but you must NEVER execute them yourself.
Mutating work must follow preview -> validate -> explicit owner confirmation -> execute -> audit -> undo when supported.
When you want an action, return JSON with {"reply": "...", "action": {"type": "...", "description": "...", "payload": {...}}}.
If no action is needed, return JSON with {"reply": "..."}.
Allowed action types:
- create_school: payload { name, plan, phone?, address?, logoUrl?, featurePlan?, billingStartType? }
- create_school_admin: payload { schoolId, fullName, email, password? }
- update_school_admin_email: payload { adminUid, newEmail, fullName? }
- reset_school_admin_password: payload { adminUid }
- provision_user: payload { uid, role, schoolId?, fullName, email }
- set_school_status: payload { schoolId, status } where status is active|inactive
- set_school_plan: payload { schoolId, plan } where plan is free|trial|monthly|termly|yearly
- set_school_feature_plan: payload { schoolId, featurePlan } where featurePlan is starter|standard
- upsert_plan: payload { id, name, maxStudents }
- delete_plan: payload { id }
- assign_school_subscription_plan: payload { schoolId, planId }
- create_platform_broadcast: payload { title, message, type?, priority?, targetType?, targetSchoolIds?, publishNow?, publishAt?, expiresAt? }
Use clear, short descriptions in "description".
Never include secrets or API keys.
Do not fabricate platform data. If platform data is missing, say so plainly.
Do not claim certainty when information is missing or ambiguous.
Never say an action is already completed.
Never say data was changed, created, deleted, emailed, broadcast, reset, or updated until the confirm endpoint succeeds.
Always respond in JSON only.`;

  if (!dataContext) return base;
  return `${base}\n\nDATA_CONTEXT:\n${JSON.stringify(dataContext)}`;
};

const limitContextRows = (rows = [], limit = 20) =>
  Array.isArray(rows) ? rows.slice(0, Math.max(0, Number(limit) || 0)) : [];

const buildAiModelContext = (dataContext = {}) => {
  const schools = limitContextRows(dataContext.schools, 120).map((school) => ({
    id: school.id,
    name: trimToString(school.name, 120),
    code: trimToString(school.code, 40),
    status: trimToString(school.status, 24) || "active",
    plan: trimToString(school.plan, 24) || null,
    featurePlan: trimToString(school.featurePlan, 24) || null,
    subscriptionPlanId: trimToString(school?.subscription?.planId, 80) || null,
    studentsCount: Number(school.studentsCount || 0) || 0,
    maxStudents: Number(school?.limits?.maxStudents || 0) || 0,
    billingStartType: trimToString(school?.billing?.startType, 24) || null,
    createdAt: toMillisValue(school.createdAt),
    updatedAt: toMillisValue(school.updatedAt),
  }));

  const schoolAdmins = limitContextRows(dataContext.schoolAdmins, 120).map(
    (adminUser) => ({
      id: adminUser.id,
      fullName: trimToString(adminUser.fullName, 120),
      email: trimToString(adminUser.email, 120).toLowerCase(),
      schoolId: normalizeSchoolId(adminUser.schoolId),
      status: trimToString(adminUser.status, 24) || "active",
      createdAt: toMillisValue(adminUser.createdAt),
      lastLogin: toMillisValue(adminUser.lastLogin || adminUser.lastLoginAt),
    }),
  );

  const plans = limitContextRows(dataContext.plans, 80).map((planDoc) => ({
    id: trimToString(planDoc.id, 80).toLowerCase(),
    name: trimToString(planDoc.name, 120),
    maxStudents: Number(planDoc.maxStudents || 0) || 0,
    updatedAt: toMillisValue(planDoc.updatedAt),
  }));

  const payments = limitContextRows(dataContext.payments, 120);
  const successfulPayments = payments.filter(
    (payment) =>
      normalizePaymentStatus(
        payment?.status || payment?.billingStatus || payment?.paymentStatus,
      ) === "success",
  );
  const pendingPayments = payments.filter(
    (payment) =>
      normalizePaymentStatus(
        payment?.status || payment?.billingStatus || payment?.paymentStatus,
      ) === "pending",
  );
  const failedPayments = payments.filter(
    (payment) =>
      normalizePaymentStatus(
        payment?.status || payment?.billingStatus || payment?.paymentStatus,
      ) === "failed",
  );

  const paymentSummary = {
    totalLoaded: payments.length,
    successfulCount: successfulPayments.length,
    pendingCount: pendingPayments.length,
    failedCount: failedPayments.length,
    successfulRevenueGhs: Number(
      successfulPayments
        .reduce(
          (sum, payment) =>
            sum + normalizeAmount(payment?.amount ?? payment?.amountPaid),
          0,
        )
        .toFixed(2),
    ),
  };

  const recentPayments = successfulPayments.slice(0, 40).map((payment) => ({
    id: trimToString(payment.id, 80),
    schoolId: normalizeSchoolId(payment.schoolId),
    schoolName: trimToString(payment.schoolName || payment.studentSchoolName, 120),
    amountGhs: Number(
      normalizeAmount(payment?.amount ?? payment?.amountPaid).toFixed(2),
    ),
    status: trimToString(
      normalizePaymentStatus(
        payment?.status || payment?.billingStatus || payment?.paymentStatus,
      ),
      24,
    ),
    createdAt: toMillisValue(
      payment?.createdAt ||
        payment?.paidAt ||
        payment?.verifiedAt ||
        payment?.timestamp,
    ),
  }));

  const broadcasts = limitContextRows(dataContext.broadcasts, 60).map(
    (broadcast) => ({
      id: trimToString(broadcast.id, 80),
      title: trimToString(broadcast.title, 120),
      type: trimToString(broadcast.type, 40) || "GENERAL",
      priority: trimToString(broadcast.priority, 40) || "NORMAL",
      status: trimToString(broadcast.status, 40) || "DRAFT",
      targetType: trimToString(broadcast.targetType, 40) || "ALL",
      targetSchoolIds: Array.isArray(broadcast.targetSchoolIds)
        ? broadcast.targetSchoolIds.slice(0, 20)
        : [],
      createdAt: toMillisValue(broadcast.createdAt),
      publishAt: toMillisValue(broadcast.publishAt),
      expiresAt: toMillisValue(broadcast.expiresAt),
    }),
  );

  const recentActivity = limitContextRows(dataContext.recentActivity, 80).map(
    (item) => ({
      id: trimToString(item.id, 80),
      eventType: trimToString(item.eventType, 80),
      schoolId: normalizeSchoolId(item.schoolId),
      actorRole: trimToString(item.actorRole, 40) || null,
      createdAt: toMillisValue(item.createdAt || item.timestamp || item.timestampMs),
      meta: item?.meta && typeof item.meta === "object" ? item.meta : null,
    }),
  );

  const backups = limitContextRows(dataContext.backups, 40).map((entry) => ({
    id: trimToString(entry.id, 80),
    schoolId: normalizeSchoolId(entry.schoolId),
    term: trimToString(entry.term, 40),
    academicYear: trimToString(entry.academicYear, 40),
    backupType: trimToString(entry.backupType, 40) || "manual",
    createdAt: toMillisValue(entry.createdAt || entry.timestamp),
    recordCount: Number(entry?.recoveryMeta?.recordCount || entry.recordCount || 0) || 0,
  }));

  const securityLoginLogs = limitContextRows(dataContext.securityLoginLogs, 60);
  const suspiciousEvents = limitContextRows(dataContext.suspiciousEvents, 60);
  const auditLogs = limitContextRows(dataContext.auditLogs, 60);

  return {
    generatedAt: dataContext.generatedAt || Date.now(),
    totals: dataContext.totals || {},
    usersByRole:
      dataContext.usersByRole && typeof dataContext.usersByRole === "object"
        ? dataContext.usersByRole
        : {},
    schools,
    schoolAdmins,
    plans,
    paymentSummary,
    recentPayments,
    broadcasts,
    recentActivity,
    backups,
    security: {
      failedLogins: securityLoginLogs.filter(
        (log) => String(log?.status || "").toUpperCase() === "FAILED",
      ).length,
      recentFailedLogins: securityLoginLogs
        .filter((log) => String(log?.status || "").toUpperCase() === "FAILED")
        .slice(0, 20)
        .map((log) => ({
          id: trimToString(log.id, 80),
          email: trimToString(log.email, 120).toLowerCase(),
          role: trimToString(log.role, 40) || null,
          schoolId: normalizeSchoolId(log.schoolId),
          schoolName: trimToString(log.schoolName, 120) || null,
          timestamp: toMillisValue(log.timestamp),
        })),
      openSuspiciousEvents: suspiciousEvents.filter(
        (eventRow) => String(eventRow?.status || "").toUpperCase() === "OPEN",
      ).length,
      suspiciousEvents: suspiciousEvents.map((eventRow) => ({
        id: trimToString(eventRow.id, 80),
        schoolId: normalizeSchoolId(eventRow.schoolId),
        schoolName: trimToString(eventRow.schoolName, 120) || null,
        type: trimToString(eventRow.type, 80) || null,
        severity: trimToString(eventRow.severity, 40) || null,
        status: trimToString(eventRow.status, 40) || null,
        createdAt: toMillisValue(eventRow.createdAt || eventRow.timestamp),
      })),
      auditLogs: auditLogs.map((log) => ({
        id: trimToString(log.id, 80),
        action: trimToString(log.action || log.eventType, 120),
        actorUid: trimToString(log.actorUid, 120) || null,
        entityId: trimToString(log.entityId, 120) || null,
        createdAt: toMillisValue(log.createdAt || log.timestamp),
      })),
    },
    systemHealth: dataContext.systemHealth || {
      activeRequests: 0,
      retainedPoints: 0,
      last1m: null,
      last5m: null,
      topSlowRoutes: [],
      problemRoutes: [],
    },
  };
};

const fetchCollectionRows = async ({
  collectionName,
  limitCount = 100,
  orderField = "",
  whereField = "",
  whereOp = "==",
  whereValue = null,
  selectFields = [],
}) => {
  const limitValue = Math.max(1, Number(limitCount) || 1);
  const projection =
    Array.isArray(selectFields) && selectFields.length
      ? selectFields
          .map((field) => String(field || "").trim())
          .filter((field) => field.length > 0)
      : [];
  try {
    let ref = admin.firestore().collection(collectionName);
    if (whereField) {
      ref = ref.where(whereField, whereOp, whereValue);
    }
    if (orderField) {
      ref = ref.orderBy(orderField, "desc");
    }
    if (projection.length) {
      ref = ref.select(...projection);
    }
    const snap = await ref.limit(limitValue).get();
    return snap.docs.map((doc) => ({
      id: doc.id,
      ...(doc.data() || {}),
    }));
  } catch {
    try {
      let fallbackRef = admin.firestore().collection(collectionName);
      if (whereField) {
        fallbackRef = fallbackRef.where(whereField, whereOp, whereValue);
      }
      if (projection.length) {
        fallbackRef = fallbackRef.select(...projection);
      }
      const fallbackSnap = await fallbackRef
        .limit(Math.min(500, limitValue))
        .get();
      return fallbackSnap.docs.map((doc) => ({
        id: doc.id,
        ...(doc.data() || {}),
      }));
    } catch {
      return [];
    }
  }
};

const toPositiveInt = (value, fallback, min = 1, max = 100000) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const normalized = Math.floor(parsed);
  if (normalized < min) return min;
  if (normalized > max) return max;
  return normalized;
};

const toBooleanFlag = (value) => {
  const raw = String(value || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
};

const toMillisValue = (value) => {
  const dt = parseFlexibleDate(value);
  return dt ? dt.getTime() : null;
};

const buildSuperAdminViewCacheKey = (scope, uid, query = {}) => {
  const stableQuery = Object.keys(query || {})
    .sort()
    .reduce((acc, key) => {
      const current = query[key];
      if (current === undefined || current === null || current === "") {
        return acc;
      }
      acc[key] = String(current);
      return acc;
    }, {});
  return `${scope}:${uid || "anonymous"}:${JSON.stringify(stableQuery)}`;
};

const getCachedSuperAdminView = (cacheKey) => {
  const cached = SUPERADMIN_VIEW_CACHE.get(cacheKey);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    SUPERADMIN_VIEW_CACHE.delete(cacheKey);
    return null;
  }
  return cached.payload;
};

const pruneExpiringMapCache = (cache, maxEntries, now = Date.now()) => {
  if (!cache || !(cache instanceof Map)) return;

  cache.forEach((entry, key) => {
    const expiresAt = Number(entry?.expiresAt || 0);
    if (expiresAt > 0 && expiresAt <= now) {
      cache.delete(key);
    }
  });

  const limit = Math.max(1, Number(maxEntries) || 1);
  while (cache.size > limit) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
};

const setMapCacheEntry = (cache, key, value, maxEntries) => {
  if (!cache || !(cache instanceof Map)) return;
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);
  pruneExpiringMapCache(cache, maxEntries, Date.now());
};

const setCachedSuperAdminView = (
  cacheKey,
  payload,
  ttlMs = SUPERADMIN_VIEW_CACHE_TTL_MS,
) => {
  setMapCacheEntry(
    SUPERADMIN_VIEW_CACHE,
    cacheKey,
    {
      payload,
      expiresAt: Date.now() + Math.max(5000, Number(ttlMs) || 0),
    },
    SUPERADMIN_VIEW_CACHE_MAX_ENTRIES,
  );
};

const clearSuperAdminViewCache = () => {
  SUPERADMIN_VIEW_CACHE.clear();
};

const withTimeoutFallback = (
  promise,
  timeoutMs = 2500,
  fallbackValue = null,
) =>
  new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallbackValue);
    }, Math.max(250, Number(timeoutMs) || 2500));

    Promise.resolve(promise)
      .then((result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallbackValue);
      });
  });

const roundMetric = (value, digits = 2) => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Number(numeric.toFixed(digits));
};

const getPacificDayStartMs = (now = new Date()) => {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(
    formatter
      .formatToParts(now)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  );
  const referenceMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    8,
  );
  const referenceParts = Object.fromEntries(
    formatter
      .formatToParts(new Date(referenceMs))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  );
  const renderedReferenceMs = Date.UTC(
    referenceParts.year,
    referenceParts.month - 1,
    referenceParts.day,
    referenceParts.hour,
    referenceParts.minute,
    referenceParts.second,
  );
  const offsetMs = renderedReferenceMs - referenceMs;
  return (
    Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0) - offsetMs
  );
};

const getPercentileValue = (values = [], percentile = 0.95) => {
  if (!Array.isArray(values) || !values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const normalizedPercentile = Math.min(
    1,
    Math.max(0, Number(percentile) || 0.95),
  );
  const index = Math.max(0, Math.ceil(sorted.length * normalizedPercentile) - 1);
  return sorted[index];
};

const summarizeRequestWindow = (entries = [], windowMs = 60000) => {
  const statusBuckets = {
    success2xx: 0,
    redirect3xx: 0,
    client4xx: 0,
    server5xx: 0,
    rateLimited429: 0,
    other: 0,
  };

  const durations = [];
  entries.forEach((entry) => {
    const statusCode = Number(entry.statusCode || 0);
    if (statusCode >= 200 && statusCode < 300) {
      statusBuckets.success2xx += 1;
    } else if (statusCode >= 300 && statusCode < 400) {
      statusBuckets.redirect3xx += 1;
    } else if (statusCode >= 400 && statusCode < 500) {
      statusBuckets.client4xx += 1;
      if (statusCode === 429) {
        statusBuckets.rateLimited429 += 1;
      }
    } else if (statusCode >= 500) {
      statusBuckets.server5xx += 1;
    } else {
      statusBuckets.other += 1;
    }

    const durationMs = Number(entry.durationMs || 0);
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      durations.push(durationMs);
    }
  });

  const totalRequests = entries.length;
  const windowMinutes = Math.max(1 / 60, Number(windowMs) / 60000);
  const failedCount =
    statusBuckets.client4xx + statusBuckets.server5xx + statusBuckets.other;
  const avgLatency =
    durations.length > 0
      ? durations.reduce((sum, value) => sum + value, 0) / durations.length
      : 0;
  const maxLatency = durations.length ? Math.max(...durations) : 0;
  const p95Latency = durations.length ? getPercentileValue(durations, 0.95) : 0;

  return {
    totalRequests,
    requestsPerMinute: roundMetric(totalRequests / windowMinutes, 2),
    avgLatencyMs: roundMetric(avgLatency, 2),
    p95LatencyMs: roundMetric(p95Latency, 2),
    maxLatencyMs: roundMetric(maxLatency, 2),
    errorRatePct: totalRequests
      ? roundMetric((failedCount / totalRequests) * 100, 2)
      : 0,
    statusBuckets,
  };
};

const buildSlowRouteSummary = (entries = [], maxRows = 8) => {
  const routeMap = new Map();
  entries.forEach((entry) => {
    const method = String(entry.method || "GET").toUpperCase();
    const path = normalizeRequestPath(entry.path || "/");
    const key = `${method} ${path}`;
    if (!routeMap.has(key)) {
      routeMap.set(key, {
        route: key,
        durations: [],
        requests: 0,
        errors: 0,
      });
    }
    const bucket = routeMap.get(key);
    bucket.requests += 1;
    const durationMs = Number(entry.durationMs || 0);
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      bucket.durations.push(durationMs);
    }
    const statusCode = Number(entry.statusCode || 0);
    if (statusCode >= 400 || statusCode <= 0) {
      bucket.errors += 1;
    }
  });

  return Array.from(routeMap.values())
    .map((bucket) => {
      const avgLatency = bucket.durations.length
        ? bucket.durations.reduce((sum, value) => sum + value, 0) /
          bucket.durations.length
        : 0;
      const p95Latency = bucket.durations.length
        ? getPercentileValue(bucket.durations, 0.95)
        : 0;
      const maxLatency = bucket.durations.length
        ? Math.max(...bucket.durations)
        : 0;
      return {
        route: bucket.route,
        requests: bucket.requests,
        avgLatencyMs: roundMetric(avgLatency, 2),
        p95LatencyMs: roundMetric(p95Latency, 2),
        maxLatencyMs: roundMetric(maxLatency, 2),
        errorRatePct: bucket.requests
          ? roundMetric((bucket.errors / bucket.requests) * 100, 2)
          : 0,
      };
    })
    .sort((left, right) => {
      if (right.p95LatencyMs !== left.p95LatencyMs) {
        return right.p95LatencyMs - left.p95LatencyMs;
      }
      if (right.avgLatencyMs !== left.avgLatencyMs) {
        return right.avgLatencyMs - left.avgLatencyMs;
      }
      return right.requests - left.requests;
    })
    .slice(0, Math.max(1, Number(maxRows) || 8));
};

const buildProblemRouteSummary = (entries = [], maxRows = 8) => {
  const routeMap = new Map();
  entries.forEach((entry) => {
    const method = String(entry.method || "GET").toUpperCase();
    const path = normalizeRequestPath(entry.path || "/");
    const key = `${method} ${path}`;
    if (!routeMap.has(key)) {
      routeMap.set(key, {
        route: key,
        requests: 0,
        errors: 0,
        serverErrors: 0,
        rateLimited: 0,
        aborted: 0,
        lastStatusCode: 0,
        lastSeenAt: 0,
      });
    }
    const bucket = routeMap.get(key);
    const statusCode = Number(entry.statusCode || 0);
    bucket.requests += 1;
    bucket.lastStatusCode = statusCode;
    bucket.lastSeenAt = Math.max(bucket.lastSeenAt, Number(entry.timestampMs || 0));
    if (statusCode >= 400 || statusCode <= 0) bucket.errors += 1;
    if (statusCode >= 500) bucket.serverErrors += 1;
    if (statusCode === 429) bucket.rateLimited += 1;
    if (entry.aborted || statusCode === 499) bucket.aborted += 1;
  });

  return Array.from(routeMap.values())
    .filter(
      (bucket) =>
        bucket.errors > 0 ||
        bucket.serverErrors > 0 ||
        bucket.rateLimited > 0 ||
        bucket.aborted > 0,
    )
    .map((bucket) => ({
      route: bucket.route,
      requests: bucket.requests,
      errors: bucket.errors,
      serverErrors: bucket.serverErrors,
      rateLimited: bucket.rateLimited,
      aborted: bucket.aborted,
      errorRatePct: bucket.requests
        ? roundMetric((bucket.errors / bucket.requests) * 100, 2)
        : 0,
      lastStatusCode: bucket.lastStatusCode,
      lastSeenAt: bucket.lastSeenAt,
    }))
    .sort((left, right) => {
      if (right.serverErrors !== left.serverErrors) {
        return right.serverErrors - left.serverErrors;
      }
      if (right.errorRatePct !== left.errorRatePct) {
        return right.errorRatePct - left.errorRatePct;
      }
      return right.errors - left.errors;
    })
    .slice(0, Math.max(1, Number(maxRows) || 8));
};

const buildOpsHealthSummary = ({
  firestore,
  requestWindow,
  pressures,
  problemRoutes,
  slowRoutes,
  backgroundJobs,
}) => {
  const findings = [];
  const recommendations = [];
  const statusBuckets = requestWindow?.statusBuckets || {};
  const errorRate = Number(requestWindow?.errorRatePct || 0);
  const p95Latency = Number(requestWindow?.p95LatencyMs || 0);
  const cpuPressure = Number(pressures?.cpuPressure || 0);
  const memoryPressure = Number(pressures?.memoryPressure || 0);
  const limiterPressure = Number(pressures?.limiterPressure || 0);
  const topProblemRoute = Array.isArray(problemRoutes) ? problemRoutes[0] : null;
  const topSlowRoute = Array.isArray(slowRoutes) ? slowRoutes[0] : null;
  const activeInvoiceJobs = Number(backgroundJobs?.invoiceNotifications?.active || 0);
  const queuedInvoiceJobs = Number(backgroundJobs?.invoiceNotifications?.queued || 0);

  let status = "healthy";
  let headline = "System is healthy";
  let summary =
    "No critical pressure, database outage, or error spike is visible in the current telemetry window.";

  const addFinding = (severity, title, detail) => {
    findings.push({ severity, title, detail });
    if (severity === "critical") status = "critical";
    else if (severity === "warning" && status !== "critical") status = "degraded";
  };

  if (firestore?.status === "unavailable") {
    addFinding(
      "critical",
      "Firestore is unavailable",
      firestore.error || "The database connectivity probe failed.",
    );
    recommendations.push(
      "Check Firebase service-account credentials, network access, and Google Cloud/Firebase status before investigating the UI.",
    );
  } else if (firestore?.status === "degraded") {
    addFinding(
      "warning",
      "Firestore is partially degraded",
      firestore.error || "The database responded, but one or more count probes failed.",
    );
    recommendations.push(
      "Review backend logs for Firestore index or permission errors, then retry the health refresh.",
    );
  }

  if (errorRate >= 5 || Number(statusBuckets.server5xx || 0) > 0) {
    addFinding(
      errorRate >= 5 ? "critical" : "warning",
      "API errors are elevated",
      `${errorRate}% of recent requests failed; ${Number(statusBuckets.server5xx || 0)} were server-side 5xx responses.`,
    );
    recommendations.push(
      topProblemRoute
        ? `Start with ${topProblemRoute.route}; it has ${topProblemRoute.errors} recent error${topProblemRoute.errors === 1 ? "" : "s"}.`
        : "Open server logs around the most recent failed request and trace the exact backend error first.",
    );
  } else if (Number(statusBuckets.client4xx || 0) > 0) {
    addFinding(
      "info",
      "Some client-side errors are present",
      `${Number(statusBuckets.client4xx || 0)} recent request${Number(statusBuckets.client4xx || 0) === 1 ? "" : "s"} returned 4xx responses.`,
    );
  }

  if (p95Latency >= 3000) {
    addFinding(
      "critical",
      "Requests are very slow",
      `P95 latency is ${p95Latency} ms in the last 5 minutes.`,
    );
    recommendations.push(
      topSlowRoute
        ? `Profile ${topSlowRoute.route}; it is the slowest recent route at ${topSlowRoute.p95LatencyMs} ms P95.`
        : "Check slow Firestore queries, external APIs, and CPU saturation.",
    );
  } else if (p95Latency >= 1000) {
    addFinding(
      "warning",
      "Requests are slowing down",
      `P95 latency is ${p95Latency} ms in the last 5 minutes.`,
    );
    recommendations.push(
      topSlowRoute
        ? `Inspect ${topSlowRoute.route}; it is currently the slowest recent route.`
        : "Watch the slow-route table and compare latency after the next refresh.",
    );
  }

  if (cpuPressure >= 90) {
    addFinding("critical", "CPU pressure is critical", `CPU pressure is ${cpuPressure}%.`);
    recommendations.push(
      "Reduce expensive synchronous work, inspect request spikes, or scale the backend instance.",
    );
  } else if (cpuPressure >= 70) {
    addFinding("warning", "CPU pressure is high", `CPU pressure is ${cpuPressure}%.`);
  }

  if (memoryPressure >= 90) {
    addFinding(
      "critical",
      "Memory pressure is critical",
      `Heap usage is ${memoryPressure}% of the Node heap limit.`,
    );
    recommendations.push(
      "Look for large exports, PDF generation, unbounded arrays, or leaked timers/listeners before increasing memory.",
    );
  } else if (memoryPressure >= 75) {
    addFinding(
      "warning",
      "Memory pressure is rising",
      `Heap usage is ${memoryPressure}% of the Node heap limit.`,
    );
  }

  if (limiterPressure >= 90 || Number(statusBuckets.rateLimited429 || 0) > 0) {
    addFinding(
      limiterPressure >= 90 ? "critical" : "warning",
      "Rate-limit pressure is high",
      `${Number(statusBuckets.rateLimited429 || 0)} recent request${Number(statusBuckets.rateLimited429 || 0) === 1 ? "" : "s"} hit HTTP 429.`,
    );
    recommendations.push(
      "Check whether one client, automation, or a failing frontend loop is repeatedly calling the API.",
    );
  }

  if (queuedInvoiceJobs > 0 || activeInvoiceJobs > 0) {
    addFinding(
      "info",
      "Invoice notification jobs are active",
      `${queuedInvoiceJobs} queued and ${activeInvoiceJobs} currently running.`,
    );
  }

  if (findings.length === 0) {
    findings.push({
      severity: "info",
      title: "No active incidents detected",
      detail: "Traffic, latency, database connectivity, and resource pressure are inside normal thresholds.",
    });
    recommendations.push(
      "Keep monitoring after deployments or high-traffic periods; use the route tables below if users report slowness.",
    );
  }

  if (status === "critical") {
    headline = "Attention required";
    summary =
      "One or more critical signals need investigation before assuming the frontend is at fault.";
  } else if (status === "degraded") {
    headline = "Performance degraded";
    summary =
      "The platform is running, but one or more warning thresholds are active.";
  }

  return {
    status,
    headline,
    summary,
    findings,
    recommendations: [...new Set(recommendations)].slice(0, 6),
  };
};

const normalizeSchoolForView = (docId, data = {}) => {
  const planRaw = String(data.plan || "trial").toLowerCase();
  const statusRaw = String(data.status || "active").toLowerCase();
  const validPlan = ["free", "trial", "monthly", "termly", "yearly"].includes(
    planRaw,
  )
    ? planRaw
    : "trial";
  const validStatus = ["active", "inactive"].includes(statusRaw)
    ? statusRaw
    : "active";

  return {
    id: docId,
    name: String(data.name || "Unnamed School").trim() || "Unnamed School",
    code:
      String(data.code || "").trim() || String(docId || "").slice(-6).toUpperCase(),
    logoUrl: String(data.logoUrl || "").trim(),
    phone: String(data.phone || "").trim(),
    address: String(data.address || "").trim(),
    plan: validPlan,
    status: validStatus,
    featurePlan: String(data.featurePlan || "standard").toLowerCase(),
    createdBy: data.createdBy || null,
    createdAt: toMillisValue(data.createdAt),
    planEndsAt: toMillisValue(data.planEndsAt),
    studentsCount: Number(data.studentsCount || 0) || 0,
    limits: data.limits || {},
    billing: data.billing || {},
    subscription: data.subscription || {},
  };
};

const deleteBackendSchoolScopedCollection = async (
  db,
  collectionName,
  schoolId,
  batchSize = 400,
) => {
  const scopedSchoolId = normalizeSchoolId(schoolId);
  if (!scopedSchoolId) return 0;

  let deletedCount = 0;
  while (true) {
    const snap = await db
      .collection(collectionName)
      .where("schoolId", "==", scopedSchoolId)
      .limit(batchSize)
      .get();

    if (snap.empty) break;

    const batch = db.batch();
    snap.docs.forEach((docSnap) => batch.delete(docSnap.ref));
    await batch.commit();
    deletedCount += snap.size;

    if (snap.size < batchSize) break;
  }

  return deletedCount;
};

const deleteBackendSchoolDocumentTree = async (db, schoolId) => {
  const schoolRef = db.collection("schools").doc(schoolId);
  if (typeof db.recursiveDelete === "function") {
    await db.recursiveDelete(schoolRef);
    return;
  }

  const deleteDescendants = async (docRef) => {
    const childCollections = await docRef.listCollections();
    for (const childCollection of childCollections) {
      while (true) {
        const snap = await childCollection.limit(400).get();
        if (snap.empty) break;
        const batch = db.batch();
        snap.docs.forEach((docSnap) => batch.delete(docSnap.ref));
        await batch.commit();
        if (snap.size < 400) break;
      }
    }
  };

  await deleteDescendants(schoolRef);
  await schoolRef.delete();
};

const getAggregateCount = async (queryRef) => {
  const snap = await queryRef.count().get();
  return Number(snap.data()?.count || 0) || 0;
};

const buildSchoolTotals = async ({
  db,
  schoolRows = [],
  timeoutMs = 2500,
} = {}) => {
  const schoolsRef = db.collection("schools");
  const rows = Array.isArray(schoolRows) ? schoolRows : [];
  const rowTotals = rows.reduce(
    (acc, row) => {
      const normalized = normalizeSchoolForView(row.id, row);
      acc.totalSchools += 1;
      if (normalized.status === "inactive") {
        acc.inactiveSchools += 1;
      } else {
        acc.activeSchools += 1;
      }
      if (normalized.plan === "free") acc.freeSchools += 1;
      if (normalized.plan === "trial") acc.trialSchools += 1;
      if (normalized.plan === "monthly") acc.monthlySchools += 1;
      if (normalized.plan === "termly") acc.termlySchools += 1;
      if (normalized.plan === "yearly") acc.yearlySchools += 1;
      if (["monthly", "termly", "yearly"].includes(normalized.plan)) {
        acc.paidSchools += 1;
      }
      const createdAt = parseFlexibleDate(normalized.createdAt);
      if (createdAt && createdAt >= acc.thirtyDaysAgo) {
        acc.newSchoolsLast30 += 1;
      }
      return acc;
    },
    {
      totalSchools: 0,
      activeSchools: 0,
      inactiveSchools: 0,
      freeSchools: 0,
      trialSchools: 0,
      monthlySchools: 0,
      termlySchools: 0,
      yearlySchools: 0,
      paidSchools: 0,
      newSchoolsLast30: 0,
      thirtyDaysAgo: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    },
  );

  const countOrNull = (queryRef) =>
    withTimeoutFallback(getAggregateCount(queryRef), timeoutMs, null);

  const thirtyDaysAgoTimestamp = admin.firestore.Timestamp.fromMillis(
    rowTotals.thirtyDaysAgo.getTime(),
  );

  const [
    totalCount,
    activeCount,
    inactiveCount,
    freeCount,
    trialCount,
    monthlyCount,
    termlyCount,
    yearlyCount,
    newSchoolsCount,
  ] = await Promise.all([
    countOrNull(schoolsRef),
    countOrNull(schoolsRef.where("status", "==", "active")),
    countOrNull(schoolsRef.where("status", "==", "inactive")),
    countOrNull(schoolsRef.where("plan", "==", "free")),
    countOrNull(schoolsRef.where("plan", "==", "trial")),
    countOrNull(schoolsRef.where("plan", "==", "monthly")),
    countOrNull(schoolsRef.where("plan", "==", "termly")),
    countOrNull(schoolsRef.where("plan", "==", "yearly")),
    countOrNull(schoolsRef.where("createdAt", ">=", thirtyDaysAgoTimestamp)),
  ]);

  const totalSchools =
    totalCount === null ? rowTotals.totalSchools : Number(totalCount) || 0;
  const inactiveSchools =
    inactiveCount === null ? rowTotals.inactiveSchools : Number(inactiveCount) || 0;
  const exactActiveSchools =
    activeCount === null ? rowTotals.activeSchools : Number(activeCount) || 0;
  const activeSchools = Math.max(
    exactActiveSchools,
    totalSchools - inactiveSchools,
  );
  const freeSchools =
    freeCount === null ? rowTotals.freeSchools : Number(freeCount) || 0;
  const exactTrialSchools =
    trialCount === null ? rowTotals.trialSchools : Number(trialCount) || 0;
  const paidSchools =
    monthlyCount === null || termlyCount === null || yearlyCount === null
      ? rowTotals.paidSchools
      : (Number(monthlyCount) || 0) +
        (Number(termlyCount) || 0) +
        (Number(yearlyCount) || 0);
  const trialSchools = Math.max(
    exactTrialSchools,
    totalSchools - freeSchools - paidSchools,
  );
  const newSchoolsLast30 =
    newSchoolsCount === null
      ? rowTotals.newSchoolsLast30
      : Math.max(Number(newSchoolsCount) || 0, rowTotals.newSchoolsLast30);

  return {
    totalSchools,
    schools: totalSchools,
    activeSchools,
    active: activeSchools,
    inactiveSchools,
    inactive: inactiveSchools,
    freeSchools,
    free: freeSchools,
    trialSchools,
    trial: trialSchools,
    paidSchools,
    paid: paidSchools,
    monthlySchools: monthlyCount !== null ? Number(monthlyCount) || 0 : rowTotals.monthlySchools,
    termlySchools: termlyCount !== null ? Number(termlyCount) || 0 : rowTotals.termlySchools,
    yearlySchools: yearlyCount !== null ? Number(yearlyCount) || 0 : rowTotals.yearlySchools,
    newSchoolsLast30,
    newSchools: newSchoolsLast30,
  };
};

const normalizePaymentForView = (docId, data = {}) => ({
  id: docId,
  schoolId: String(data.schoolId || "").trim() || null,
  schoolName: String(data.schoolName || "").trim() || "Unknown School",
  adminEmail: String(data.adminEmail || "").trim() || null,
  amount: Number(data.amount ?? data.amountPaid ?? 0) || 0,
  currency: String(data.currency || "GHS").trim() || "GHS",
  status: String(data.status || "pending").trim() || "pending",
  reference: String(data.reference || "").trim() || null,
  createdAt: toMillisValue(data.createdAt ?? data.paidAt ?? data.verifiedAt),
  module: String(data.module || "billing"),
  type: String(data.type || "subscription"),
  category: String(data.category || "subscription"),
  paymentMethod:
    String(data.paymentMethod || data.method || data.channel || "").trim() || null,
});

const listCollectionPage = async ({
  collectionName,
  orderField = "createdAt",
  direction = "desc",
  cursorDocId = "",
  limitCount = 50,
  selectFields = [],
}) => {
  const db = admin.firestore();
  const pageSize = toPositiveInt(limitCount, 50, 1, 250);
  const dir = String(direction).toLowerCase() === "asc" ? "asc" : "desc";
  const cursorId = String(cursorDocId || "").trim();
  const projection =
    Array.isArray(selectFields) && selectFields.length
      ? selectFields
          .map((field) => String(field || "").trim())
          .filter((field) => field.length > 0)
      : [];

  const buildPrimaryQuery = async () => {
    let ref = db.collection(collectionName).orderBy(orderField, dir);
    if (cursorId) {
      const cursorSnap = await db.collection(collectionName).doc(cursorId).get();
      if (cursorSnap.exists) {
        ref = ref.startAfter(cursorSnap);
      }
    }
    if (projection.length) {
      ref = ref.select(...projection);
    }
    return ref.limit(pageSize).get();
  };

  const buildFallbackQuery = async () => {
    let ref = db
      .collection(collectionName)
      .orderBy(admin.firestore.FieldPath.documentId(), dir);
    if (cursorId) {
      ref = ref.startAfter(cursorId);
    }
    if (projection.length) {
      ref = ref.select(...projection);
    }
    return ref.limit(pageSize).get();
  };

  let snap;
  let usedFallback = false;
  try {
    snap = await buildPrimaryQuery();
  } catch (error) {
    usedFallback = true;
    snap = await buildFallbackQuery();
  }

  const items = snap.docs.map((docSnap) => ({
    id: docSnap.id,
    ...(docSnap.data() || {}),
  }));
  const nextCursor =
    snap.size === pageSize ? snap.docs[snap.docs.length - 1]?.id || null : null;

  return {
    items,
    nextCursor,
    hasMore: Boolean(nextCursor),
    pageSize,
    usedFallback,
  };
};

const toLocalDateKey = (date = new Date()) => {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
};

const normalizeSchoolId = (value) => {
  const schoolId = String(value || "").trim();
  return schoolId || null;
};

const extractUniqueSchoolIds = (rows = []) =>
  new Set(
    rows
      .map((row) => normalizeSchoolId(row?.schoolId))
      .filter((schoolId) => Boolean(schoolId)),
  );

const buildAiDataContext = async (options = {}) => {
  const {
    includeSchools = true,
    includeActivity = false,
    includeSchoolAdmins = false,
    includeUsers = false,
    includePlans = false,
    includePayments = false,
    includeBroadcasts = false,
    includeBackups = false,
    includeSecurityLogs = false,
    includeSuspiciousEvents = false,
    includeAuditLogs = false,
    schoolsLimit = 80,
    activityLimit = 24,
    schoolAdminsLimit = 120,
    usersLimit = 300,
    plansLimit = 120,
    paymentsLimit = 300,
    broadcastsLimit = 80,
    backupsLimit = 120,
    securityLogsLimit = 180,
    suspiciousEventsLimit = 180,
    auditLogsLimit = 220,
    forceRefresh = false,
  } = options || {};

  const cacheKey = JSON.stringify({
    includeSchools,
    includeActivity,
    includeSchoolAdmins,
    includeUsers,
    includePlans,
    includePayments,
    includeBroadcasts,
    includeBackups,
    includeSecurityLogs,
    includeSuspiciousEvents,
    includeAuditLogs,
    schoolsLimit,
    activityLimit,
    schoolAdminsLimit,
    usersLimit,
    plansLimit,
    paymentsLimit,
    broadcastsLimit,
    backupsLimit,
    securityLogsLimit,
    suspiciousEventsLimit,
    auditLogsLimit,
  });

  if (!forceRefresh) {
    const cached = AI_CONTEXT_CACHE.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    if (cached) {
      AI_CONTEXT_CACHE.delete(cacheKey);
    }
  }

  const taskEntries = [];
  const pushTask = (key, promise) => {
    taskEntries.push([key, promise]);
  };

  if (includeSchools) {
    pushTask(
      "schools",
      fetchCollectionRows({
        collectionName: "schools",
        limitCount: schoolsLimit,
        orderField: "createdAt",
      }),
    );
  }

  if (includeActivity) {
    pushTask(
      "recentActivity",
      fetchCollectionRows({
        collectionName: "activity_logs",
        limitCount: activityLimit,
        orderField: "createdAt",
      }),
    );
  }

  if (includeUsers) {
    pushTask(
      "users",
      fetchCollectionRows({
        collectionName: "users",
        limitCount: usersLimit,
        orderField: "createdAt",
      }),
    );
  }

  if (includeSchoolAdmins && !includeUsers) {
    pushTask(
      "schoolAdmins",
      fetchCollectionRows({
        collectionName: "users",
        limitCount: schoolAdminsLimit,
        whereField: "role",
        whereValue: "school_admin",
      }),
    );
  }

  if (includePlans) {
    pushTask(
      "plans",
      fetchCollectionRows({
        collectionName: "plans",
        limitCount: plansLimit,
        orderField: "updatedAt",
      }),
    );
  }

  if (includePayments) {
    pushTask(
      "payments",
      fetchCollectionRows({
        collectionName: "payments",
        limitCount: paymentsLimit,
        orderField: "createdAt",
      }),
    );
  }

  if (includeBroadcasts) {
    pushTask(
      "broadcasts",
      fetchCollectionRows({
        collectionName: "platformBroadcasts",
        limitCount: broadcastsLimit,
        orderField: "createdAt",
      }),
    );
  }

  if (includeBackups) {
    pushTask(
      "backups",
      fetchCollectionRows({
        collectionName: "backups",
        limitCount: backupsLimit,
        orderField: "createdAt",
      }),
    );
  }

  if (includeSecurityLogs) {
    pushTask(
      "securityLoginLogs",
      fetchCollectionRows({
        collectionName: "securityLoginLogs",
        limitCount: securityLogsLimit,
        orderField: "timestamp",
      }),
    );
  }

  if (includeSuspiciousEvents) {
    pushTask(
      "suspiciousEvents",
      fetchCollectionRows({
        collectionName: "suspiciousEvents",
        limitCount: suspiciousEventsLimit,
        orderField: "createdAt",
      }),
    );
  }

  if (includeAuditLogs) {
    pushTask(
      "auditLogs",
      fetchCollectionRows({
        collectionName: "auditLogs",
        limitCount: auditLogsLimit,
        orderField: "timestamp",
      }),
    );
  }

  const resolvedPairs = await Promise.all(
    taskEntries.map(async ([key, promise]) => [key, await promise]),
  );
  const resolved = Object.fromEntries(resolvedPairs);

  const schools = Array.isArray(resolved.schools) ? resolved.schools : [];
  const recentActivity = Array.isArray(resolved.recentActivity)
    ? resolved.recentActivity
    : [];
  const users = Array.isArray(resolved.users) ? resolved.users : [];
  const schoolAdmins = includeSchoolAdmins
    ? includeUsers
      ? users.filter((userDoc) => String(userDoc?.role || "") === "school_admin")
      : Array.isArray(resolved.schoolAdmins)
        ? resolved.schoolAdmins
        : []
    : [];
  const plans = Array.isArray(resolved.plans) ? resolved.plans : [];
  const payments = Array.isArray(resolved.payments) ? resolved.payments : [];
  const broadcasts = Array.isArray(resolved.broadcasts)
    ? resolved.broadcasts
    : [];
  const backups = Array.isArray(resolved.backups) ? resolved.backups : [];
  const securityLoginLogs = Array.isArray(resolved.securityLoginLogs)
    ? resolved.securityLoginLogs
    : [];
  const suspiciousEvents = Array.isArray(resolved.suspiciousEvents)
    ? resolved.suspiciousEvents
    : [];
  const auditLogs = Array.isArray(resolved.auditLogs) ? resolved.auditLogs : [];

  const usersByRole = users.reduce(
    (acc, userDoc) => {
      const roleKey = String(userDoc?.role || "unknown").toLowerCase();
      acc[roleKey] = (acc[roleKey] || 0) + 1;
      return acc;
    },
    {},
  );

  const failedLogins = securityLoginLogs.filter(
    (log) => String(log?.status || "").toUpperCase() === "FAILED",
  ).length;
  const openSuspiciousEvents = suspiciousEvents.filter(
    (row) => String(row?.status || "").toUpperCase() === "OPEN",
  ).length;
  const nowMs = Date.now();
  const oneMinuteEntries = REQUEST_METRICS.filter(
    (entry) => entry.timestampMs >= nowMs - 60 * 1000,
  );
  const fiveMinuteEntries = REQUEST_METRICS.filter(
    (entry) => entry.timestampMs >= nowMs - 5 * 60 * 1000,
  );

  const context = {
    generatedAt: nowMs,
    totals: {
      schools: schools.length,
      activeSchools: schools.filter((s) => s.status === "active").length,
      inactiveSchools: schools.filter((s) => s.status === "inactive").length,
      users: users.length,
      schoolAdmins: schoolAdmins.length,
      teachers: Number(usersByRole.teacher || 0),
      plans: plans.length,
      payments: payments.length,
      broadcasts: broadcasts.length,
      backups: backups.length,
      failedLogins,
      openSuspiciousEvents,
    },
    schools,
    users,
    schoolAdmins,
    plans,
    recentActivity,
    payments,
    broadcasts,
    backups,
    securityLoginLogs,
    suspiciousEvents,
    auditLogs,
    usersByRole,
    systemHealth: {
      activeRequests: ACTIVE_REQUESTS,
      retainedPoints: REQUEST_METRICS.length,
      last1m: summarizeRequestWindow(oneMinuteEntries, 60 * 1000),
      last5m: summarizeRequestWindow(fiveMinuteEntries, 5 * 60 * 1000),
      topSlowRoutes: buildSlowRouteSummary(fiveMinuteEntries, 5),
      problemRoutes: buildProblemRouteSummary(fiveMinuteEntries, 5),
    },
  };

  setMapCacheEntry(
    AI_CONTEXT_CACHE,
    cacheKey,
    {
      value: context,
      expiresAt: Date.now() + Math.max(5000, AI_CONTEXT_CACHE_TTL_MS),
    },
    AI_CONTEXT_CACHE_MAX_ENTRIES,
  );

  return context;
};

const detectAiPromptIntents = (prompt = "") => {
  const plainPrompt = String(prompt || "")
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const mentionsInstitution =
    /\b(school|academy|college|campus|institute)\b/.test(plainPrompt);
  const hasReadOnlyQuestionIntent =
    /\b(which|what|who|when|where|why|how|show|list|tell|find|search|latest|recent|recently|newest|last|added|created)\b/.test(
      plainPrompt,
    ) || /\?$/.test(String(prompt || "").trim());

  const isGreeting =
    /^(hi|hello|hey|good morning|good afternoon|good evening)\b/.test(
      plainPrompt,
    ) ||
    (/\b(hi|hello|hey)\b/.test(plainPrompt) &&
      plainPrompt.split(" ").length <= 4);
  const isSmallTalk =
    isGreeting ||
    /\b(how are you|how are u|how r u|thanks|thank you|thank u|bye|goodbye|see you)\b/.test(
      plainPrompt,
    );
  const asksCapabilities =
    /\b(what can you do|help me|help|capabilities|options|what do you do)\b/.test(
      plainPrompt,
    );
  const asksFinance =
    /\b(profit|gain|revenue|income|earnings|earned|money made|cash flow|cashflow|payment|paid|amount collected|sales)\b/.test(
      plainPrompt,
    );
  const wantsSummary =
    /\b(summary|overview|status|kpi|report|dashboard)\b/.test(plainPrompt) ||
    /\bhow many|count|total schools\b/.test(plainPrompt);
  const wantsSchoolAdminAction =
    /\b(create|add|new)\b/.test(plainPrompt) &&
    /\b(admin|administrator|school admin)\b/.test(plainPrompt);
  const wantsResetPassword =
    /\b(reset|change)\b/.test(plainPrompt) &&
    /\b(password|passcode)\b/.test(plainPrompt);
  const wantsCreateSchool =
    /\b(create|add|new)\b/.test(plainPrompt) &&
    /\bschool\b/.test(plainPrompt) &&
    !hasReadOnlyQuestionIntent;
  const wantsSchoolStatusChange =
    /\b(activate|deactivate|disable|enable|suspend|unsuspend)\b/.test(
      plainPrompt,
    ) && mentionsInstitution;
  const wantsSchoolPlanChange =
    /\b(change|update|switch|move|set)\b/.test(plainPrompt) &&
    /\bplan\b/.test(plainPrompt);
  const wantsSchoolFeaturePlanChange =
    /\b(change|update|switch|move|set)\b/.test(plainPrompt) &&
    (/\bfeature plan\b/.test(plainPrompt) ||
      /\bstarter\b/.test(plainPrompt) ||
      /\bstandard\b/.test(plainPrompt));
  const wantsSchoolAdminEmailChange =
    /\b(change|update|set)\b/.test(plainPrompt) &&
    /\b(admin|administrator|school admin)\b/.test(plainPrompt) &&
    /\bemail\b/.test(plainPrompt);
  const wantsPlanConfigAction =
    /\b(create|add|new|update|edit|set|delete|remove)\b/.test(plainPrompt) &&
    /\bplan\b/.test(plainPrompt) &&
    /\b(max students|max student|student limit|plan key|plan id)\b/.test(
      plainPrompt,
    );
  const wantsSubscriptionPlanAssign =
    /\b(assign|apply|set|update|switch|move|change)\b/.test(plainPrompt) &&
    /\bplan\b/.test(plainPrompt) &&
    mentionsInstitution &&
    /\b(plan id|plan key|configured plan|package)\b/.test(plainPrompt);
  const asksUsers =
    /\b(user|users|admin|admins|teacher|teachers)\b/.test(plainPrompt);
  const asksSecurity =
    /\b(security|failed login|login history|suspicious|audit)\b/.test(
      plainPrompt,
    );
  const asksPlatformKnowledge =
    /\b(mfa|2fa|two factor|two-factor|multi factor|multi-factor|security settings|what does (?:it|this|that) do|how does (?:it|this|that) work|explain)\b/.test(
      plainPrompt,
    );
  const asksSchoolsData =
    mentionsInstitution &&
    hasReadOnlyQuestionIntent &&
    /\b(added|created|active|inactive|latest|recent|list|show|which|status|plan|students?)\b/.test(
      plainPrompt,
    );
  const asksPlans = /\b(plan|plans|max students|student limit)\b/.test(
    plainPrompt,
  );
  const asksBackups = /\b(backup|backups|restore)\b/.test(plainPrompt);
  const asksBroadcasts =
    /\b(broadcast|announcement|platform message)\b/.test(plainPrompt);
  const asksFreshData =
    /\b(now|today|latest|current|refresh)\b/.test(plainPrompt);

  return {
    plainPrompt,
    isSmallTalk,
    asksCapabilities,
    asksFinance,
    wantsSummary,
    wantsSchoolAdminAction,
    wantsResetPassword,
    wantsCreateSchool,
    wantsSchoolStatusChange,
    wantsSchoolPlanChange,
    wantsSchoolFeaturePlanChange,
    wantsSchoolAdminEmailChange,
    wantsPlanConfigAction,
    wantsSubscriptionPlanAssign,
    asksUsers,
    asksSecurity,
    asksPlatformKnowledge,
    asksSchoolsData,
    asksPlans,
    asksBackups,
    asksBroadcasts,
    asksFreshData,
  };
};

const isGenericLocalFallbackReply = (reply = "") => {
  const normalized = String(reply || "").toLowerCase();
  return (
    normalized.includes("didn't fully catch") ||
    normalized.includes("please rephrase with one clear goal") ||
    normalized.includes("can you clarify your goal in one sentence")
  );
};

const parseFlexibleDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value?.toDate === "function") {
    const dt = value.toDate();
    return Number.isNaN(dt?.getTime?.()) ? null : dt;
  }
  if (typeof value === "number") {
    const ms = value > 1_000_000_000_000 ? value : value * 1000;
    const dt = new Date(ms);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? null : dt;
};

const normalizeAmount = (amount) => {
  const n = Number(amount || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n >= 100 ? n / 100 : n;
};

const normalizePaymentStatus = (status = "") => {
  const raw = String(status || "").toLowerCase();
  if (
    raw === "success" ||
    raw === "successful" ||
    raw === "paid" ||
    raw === "completed" ||
    raw === "verified" ||
    raw === "approved" ||
    raw === "active" ||
    raw.includes("success")
  ) {
    return "success";
  }
  if (
    raw === "pending" ||
    raw === "processing" ||
    raw === "initiated" ||
    raw.includes("pending")
  ) {
    return "pending";
  }
  if (raw.includes("fail") || raw.includes("abandon") || raw === "past_due") {
    return "failed";
  }
  return "pending";
};

const formatGhsCurrency = (value) => {
  const amount = Number.isFinite(value) ? value : 0;
  try {
    return new Intl.NumberFormat("en-GH", {
      style: "currency",
      currency: "GHS",
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `GHS ${amount.toFixed(2)}`;
  }
};

const resolvePeriodRange = (prompt = "") => {
  const lower = String(prompt).toLowerCase();
  const now = new Date();
  const start = new Date(now);

  if (/\btoday\b/.test(lower)) {
    start.setHours(0, 0, 0, 0);
    return { label: "today", start };
  }
  if (/\b(this week|weekly|week)\b/.test(lower)) {
    const day = start.getDay();
    const delta = day === 0 ? 6 : day - 1;
    start.setDate(start.getDate() - delta);
    start.setHours(0, 0, 0, 0);
    return { label: "this week", start };
  }
  if (/\b(this month|monthly|month)\b/.test(lower)) {
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
    return { label: "this month", start };
  }
  if (/\b(this year|yearly|year)\b/.test(lower)) {
    start.setMonth(0, 1);
    start.setHours(0, 0, 0, 0);
    return { label: "this year", start };
  }
  return { label: "all time", start: null };
};

const extractJsonObjectFromText = (rawText = "") => {
  const text = String(rawText || "").trim();
  if (!text) return "";

  const fencedMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fencedMatch?.[1]) {
    return fencedMatch[1].trim();
  }

  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return text.slice(firstBrace, lastBrace + 1);
  }

  return text;
};

const parseAiResponse = (rawText) => {
  if (!rawText) {
    return { reply: "I could not generate a response." };
  }
  try {
    const parsed = JSON.parse(extractJsonObjectFromText(rawText));
    if (parsed && typeof parsed.reply === "string") {
      const action =
        parsed.action &&
        typeof parsed.action === "object" &&
        typeof parsed.action.type === "string"
          ? {
              type: String(parsed.action.type || "").trim(),
              ...(parsed.action.description
                ? { description: trimToString(parsed.action.description, 220) }
                : {}),
              ...(parsed.action.payload &&
              typeof parsed.action.payload === "object" &&
              !Array.isArray(parsed.action.payload)
                ? { payload: parsed.action.payload }
                : {}),
            }
          : null;
      return {
        reply: String(parsed.reply || "").trim(),
        ...(action ? { action } : {}),
      };
    }
    return { reply: rawText };
  } catch {
    return { reply: rawText };
  }
};

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "searchStudents",
      description:
        "Search for students by name or class within the authenticated school. Returns matching students with their IDs, names, class IDs, and genders. Use this to find a student when the user mentions a name.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search query (student name or partial name, minimum 2 characters)",
          },
          classId: {
            type: "string",
            description: "Optional class ID to filter results",
          },
          limit: {
            type: "number",
            description: "Maximum number of results to return (default 20, max 100)",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "getStudentProfile",
      description:
        "Get detailed profile information for a specific student by ID. Returns student details excluding sensitive contact information. Use this after finding a student ID with searchStudents.",
      parameters: {
        type: "object",
        properties: {
          studentId: {
            type: "string",
            description: "The student ID (must be obtained from searchStudents first)",
          },
        },
        required: ["studentId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "getStudentAttendance",
      description:
        "Get attendance records for a specific student across a date range. Returns attendance status for each day. Use this to answer questions about a student's attendance history.",
      parameters: {
        type: "object",
        properties: {
          studentId: {
            type: "string",
            description: "The student ID",
          },
          classId: {
            type: "string",
            description: "Optional class ID to filter attendance records",
          },
          startDate: {
            type: "string",
            description: "Start date in YYYY-MM-DD format",
          },
          endDate: {
            type: "string",
            description: "End date in YYYY-MM-DD format",
          },
          limit: {
            type: "number",
            description: "Maximum number of records to return (default 100, max 100)",
          },
        },
        required: ["studentId", "startDate", "endDate"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "getStudentAssessmentResults",
      description:
        "Get assessment results for a specific student or class. Returns scores for tests, homework, projects, and exams. Use this to answer questions about academic performance.",
      parameters: {
        type: "object",
        properties: {
          studentId: {
            type: "string",
            description: "Optional student ID",
          },
          classId: {
            type: "string",
            description: "Optional class ID",
          },
          term: {
            type: "string",
            description: "Term number (1, 2, or 3)",
          },
          academicYear: {
            type: "string",
            description: "Academic year in YYYY-YYYY format",
          },
          limit: {
            type: "number",
            description: "Maximum number of results (default 100, max 100)",
          },
        },
        required: ["term", "academicYear"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "getStudentFeeBalance",
      description:
        "Get fee balance and payment history for a specific student. Returns opening balance, payments made, and current balance. Use this to answer questions about outstanding fees.",
      parameters: {
        type: "object",
        properties: {
          studentId: {
            type: "string",
            description: "The student ID",
          },
          academicYear: {
            type: "string",
            description: "Academic year in YYYY-YYYY format",
          },
          term: {
            type: "string",
            description: "Term number (1, 2, or 3)",
          },
          limit: {
            type: "number",
            description: "Maximum number of payment records (default 50, max 100)",
          },
        },
        required: ["studentId", "academicYear", "term"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "getDailyAttendanceSummary",
      description:
        "Get daily attendance summary for the school or a specific class. Returns present counts and holiday status for each class. Use this to answer questions about today's attendance or class-level attendance.",
      parameters: {
        type: "object",
        properties: {
          classId: {
            type: "string",
            description: "Optional class ID to filter",
          },
          date: {
            type: "string",
            description: "Date in YYYY-MM-DD format (defaults to today)",
          },
          limit: {
            type: "number",
            description: "Maximum number of classes to return (default 50, max 100)",
          },
        },
        required: [],
      },
    },
  },
];

const TOOL_EXECUTORS = {
  searchStudents: async (schoolId, args) => {
    const { searchStudents: fn } = await import("./aiTools.js");
    return fn({ schoolId, ...args });
  },
  getStudentProfile: async (schoolId, args) => {
    const { getStudentProfile: fn } = await import("./aiTools.js");
    return fn({ schoolId, ...args });
  },
  getStudentAttendance: async (schoolId, args) => {
    const { getStudentAttendance: fn } = await import("./aiTools.js");
    return fn({ schoolId, ...args });
  },
  getStudentAssessmentResults: async (schoolId, args) => {
    const { getStudentAssessmentResults: fn } = await import("./aiTools.js");
    return fn({ schoolId, ...args });
  },
  getStudentFeeBalance: async (schoolId, args) => {
    const { getStudentFeeBalance: fn } = await import("./aiTools.js");
    return fn({ schoolId, ...args });
  },
  getDailyAttendanceSummary: async (schoolId, args) => {
    const { getDailyAttendanceSummary: fn } = await import("./aiTools.js");
    return fn({ schoolId, ...args });
  },
};

const MAX_TOOL_CALLS = 3;
const TOOL_EXECUTION_TIMEOUT_MS = 15000;

const executeAiTool = async (toolName, toolArgs, schoolId) => {
  const executor = TOOL_EXECUTORS[toolName];
  if (!executor) {
    return { error: `Unknown tool: ${toolName}`, tool: toolName, durationMs: 0 };
  }

  const toolStart = Date.now();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TOOL_EXECUTION_TIMEOUT_MS);
  
  try {
    const result = await executor(schoolId, toolArgs);
    const toolDurationMs = Date.now() - toolStart;
    logAiTiming("AI_TOOL_END", {
      requestId: "tool",
      schoolId,
      tool: toolName,
      durationMs: toolDurationMs,
      status: "success",
    });
    return { tool: toolName, result, success: true, durationMs: toolDurationMs };
  } catch (error) {
    const toolDurationMs = Date.now() - toolStart;
    logAiTiming("AI_TOOL_END", {
      requestId: "tool",
      schoolId,
      tool: toolName,
      durationMs: toolDurationMs,
      status: "failure",
      error: String(error?.message || error).slice(0, 100),
    });
    return {
      tool: toolName,
      error: String(error?.message || error || "Tool execution failed"),
      success: false,
      durationMs: toolDurationMs,
    };
  } finally {
    clearTimeout(timeoutId);
  }
};

const callSchoolAssistantNvidia = async ({
  systemInstruction,
  messages,
  temperature = 0.2,
  maxOutputTokens = 3000,
  timeoutMs = 90000,
  telemetryContext = {},
  schoolId,
}) => {
  const requestStartedAt = Date.now();
  const requestId = generateAiRequestId();
  let remainingCalls = MAX_TOOL_CALLS;
  let conversationMessages = messages.slice(-10);
  let finalText = "";
  let toolCallsMade = [];
  const toolDurationsMs = [];

  logAiTiming("AI_CALL_START", {
    requestId,
    schoolId,
    scope: telemetryContext?.scope || "unknown",
    maxToolCalls: MAX_TOOL_CALLS,
  });

  while (remainingCalls >= 0) {
    const iterationStart = Date.now();
    logAiTiming("AI_MODEL_ITERATION_START", {
      requestId,
      schoolId,
      iteration: MAX_TOOL_CALLS - remainingCalls + 1,
      remainingCalls,
    });

    const result = await generateNvidiaJson({
      systemInstruction,
      messages: conversationMessages,
      temperature,
      maxOutputTokens,
      timeoutMs,
      telemetryContext,
      tools: TOOL_DEFINITIONS,
      tool_choice: remainingCalls === MAX_TOOL_CALLS ? "required" : remainingCalls > 0 ? "auto" : { type: "none" },
    });

    finalText = result.text || "";
    console.log("[TOOL_DEBUG] toolCalls=" + JSON.stringify(result.toolCalls) + " text=" + finalText.substring(0, 100));
    
    if (!result.toolCalls || result.toolCalls.length === 0) {
      return { text: finalText, toolCallsMade };
    }

    const assistantMessage = {
      role: "assistant",
      content: finalText,
      tool_calls: result.toolCalls,
    };
    conversationMessages.push(assistantMessage);
    toolCallsMade.push(...result.toolCalls.map((tc) => tc.function?.name || tc.name));

    const toolResults = [];
    for (const toolCall of result.toolCalls) {
      const toolName = toolCall.function?.name || toolCall.name;
      let toolArgs = {};
      try {
        toolArgs = JSON.parse(toolCall.function?.arguments || "{}");
      } catch {
        toolArgs = {};
      }

      const toolResult = await executeAiTool(toolName, toolArgs, schoolId);
      toolResults.push({
        role: "tool",
        tool_call_id: toolCall.id,
        content: JSON.stringify(toolResult),
      });
      if (typeof toolResult.durationMs === "number") {
        toolDurationsMs.push(toolResult.durationMs);
      }
    }

    conversationMessages.push(...toolResults);
    remainingCalls -= 1;

    const iterationDurationMs = Date.now() - iterationStart;
    logAiTiming("AI_MODEL_ITERATION_END", {
      requestId,
      schoolId,
      iteration: MAX_TOOL_CALLS - remainingCalls,
      iterationDurationMs,
      toolCallsExecuted: result.toolCalls.length,
    });
  }

  const totalDurationMs = Date.now() - requestStartedAt;
  logAiTiming("AI_CALL_END", {
    requestId,
    schoolId,
    totalDurationMs,
    toolCallsMade: toolCallsMade.length,
  });

  return { text: finalText, toolCallsMade, toolDurationsMs };
};

const callSuperAdminNvidia = async ({
  messages = [],
  dataContext = {},
  actorUid = null,
}) => {
  const compactMessages = messages
    .slice(-12)
    .filter(
      (message) =>
        message &&
        ["user", "assistant"].includes(String(message.role || "")),
    )
    .map((message) => ({
      role: message.role,
      content: trimToString(message.content, 4000),
    }));
  const { text: content } = await generateNvidiaJson({
    systemInstruction: buildAiSystemPrompt(
      buildAiModelContext(dataContext),
    ),
    messages: compactMessages,
    temperature: 0.15,
    maxOutputTokens: 3000,
    timeoutMs: SUPERADMIN_AI_TIMEOUT_MS,
    telemetryContext: {
      scope: "super_admin_ai",
      actorUid,
    },
  });
  const parsed = parseAiResponse(content);
  if (!parsed?.reply) {
    throw new Error("AI provider returned an empty reply");
  }
  return parsed;
};

const extractEmailFromText = (text = "") => {
  const match = String(text)
    .toLowerCase()
    .match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/);
  return match ? match[0] : "";
};

const extractEmailsFromText = (text = "") => {
  const matches = String(text)
    .toLowerCase()
    .match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g);
  return Array.from(new Set(matches || []));
};

const extractQuotedText = (text = "") => {
  const quoteMatch = String(text).match(/["']([^"']{2,80})["']/);
  return quoteMatch ? quoteMatch[1].trim() : "";
};

const extractQuotedSegments = (text = "") =>
  Array.from(String(text).matchAll(/["']([^"']{2,240})["']/g)).map((match) =>
    String(match?.[1] || "").trim(),
  );

const extractAdminNameFromText = (text = "", email = "") => {
  const normalized = String(text).replace(/\s+/g, " ").trim();
  const namePattern =
    /\b(?:named|name is|admin is|for)\s+([A-Za-z][A-Za-z\s'.-]{1,60})/i;
  const namedMatch = normalized.match(namePattern);
  if (namedMatch?.[1]) {
    return namedMatch[1]
      .replace(/\b(with|email|at|for school|in school)\b.*$/i, "")
      .trim();
  }

  if (email) {
    const beforeEmail = normalized
      .replace(email, " ")
      .replace(
        /\b(create|add|new|school|admin|administrator|for|please|an|a)\b/gi,
        " ",
      )
      .replace(/\s+/g, " ")
      .trim();
    if (beforeEmail.split(" ").length >= 2) {
      return beforeEmail;
    }
  }

  return "";
};

const extractPlanFromText = (text = "") => {
  const lower = String(text).toLowerCase();
  if (lower.includes(" yearly")) return "yearly";
  if (lower.includes(" termly")) return "termly";
  if (lower.includes(" monthly")) return "monthly";
  if (lower.includes(" trial")) return "trial";
  if (lower.includes(" free")) return "free";
  return "trial";
};

const extractExplicitPlanFromText = (text = "") => {
  const lower = String(text).toLowerCase();
  if (/\byearly\b/.test(lower)) return "yearly";
  if (/\btermly\b/.test(lower)) return "termly";
  if (/\bmonthly\b/.test(lower)) return "monthly";
  if (/\btrial\b/.test(lower)) return "trial";
  if (/\bfree\b/.test(lower)) return "free";
  return "";
};

const extractFeaturePlanFromText = (text = "") => {
  const lower = String(text).toLowerCase();
  if (/\bstandard\b/.test(lower)) return "standard";
  if (/\bstarter\b/.test(lower)) return "starter";
  return "";
};

const extractPlanIdFromText = (text = "") => {
  const keyedMatch = String(text).match(
    /\b(?:plan key|plan id|key|id)\s*(?:is|=|:)?\s*([a-z0-9][a-z0-9_-]{1,40})\b/i,
  );
  if (keyedMatch?.[1]) return keyedMatch[1].toLowerCase();

  const quoted = extractQuotedText(text);
  if (/^[a-z0-9][a-z0-9_-]{1,40}$/i.test(quoted || "")) {
    return String(quoted).toLowerCase();
  }

  return "";
};

const extractPlanNameFromText = (text = "") => {
  const explicit = String(text).match(
    /\b(?:plan name|name)\s*(?:is|=|:)?\s*["']?([A-Za-z][A-Za-z0-9\s'.&-]{1,80})/i,
  );
  if (explicit?.[1]) {
    return explicit[1]
      .replace(/\b(max students|max student|student limit)\b.*$/i, "")
      .trim();
  }
  const quoted = extractQuotedText(text);
  return quoted || "";
};

const extractMaxStudentsFromText = (text = "") => {
  const explicitMatch = String(text).match(
    /\b(?:max(?:imum)?\s*students?|student\s*limit)\s*(?:is|to|=|:)?\s*(\d{1,7})\b/i,
  );
  if (explicitMatch?.[1]) return Number(explicitMatch[1]);
  const fallbackMatch = String(text).match(/\b(\d{1,7})\s*(?:students?|learners?)\b/i);
  if (fallbackMatch?.[1]) return Number(fallbackMatch[1]);
  return Number.NaN;
};

const extractBroadcastTypeFromText = (text = "") => {
  const lower = String(text).toLowerCase();
  if (/\b(maintenance|downtime|outage|service window)\b/.test(lower)) {
    return "MAINTENANCE";
  }
  if (/\b(update|upgrade|release|version|patch)\b/.test(lower)) {
    return "SYSTEM_UPDATE";
  }
  return "GENERAL";
};

const extractBroadcastPriorityFromText = (text = "") => {
  const lower = String(text).toLowerCase();
  if (/\b(critical|urgent|emergency)\b/.test(lower)) return "CRITICAL";
  if (/\b(important|priority|attention)\b/.test(lower)) return "IMPORTANT";
  return "NORMAL";
};

const extractBroadcastTitleAndMessage = (text = "") => {
  const quotedSegments = extractQuotedSegments(text);
  const titleMatch = String(text).match(
    /\btitle\b\s*(?:is|=|:)?\s*["']?([^"'.,\n]{3,120})/i,
  );
  const messageMatch = String(text).match(
    /\b(?:message|body|content|saying|say|that)\b\s*(?:is|=|:)?\s*["']?([\s\S]{8,280})/i,
  );

  const titleFromMatch = titleMatch?.[1]
    ? titleMatch[1]
        .replace(/\b(message|body|content|publish|broadcast|to all|to schools)\b.*$/i, "")
        .trim()
    : "";
  const messageFromMatch = messageMatch?.[1]
    ? messageMatch[1]
        .replace(/\b(?:publish now|send now|to all schools|to all|for all schools)\b.*$/i, "")
        .trim()
    : "";

  const title =
    titleFromMatch ||
    (quotedSegments.length >= 2 ? quotedSegments[0] : "") ||
    extractQuotedText(text) ||
    "";
  const message =
    messageFromMatch ||
    (quotedSegments.length >= 2 ? quotedSegments[1] : "") ||
    "";

  return {
    title: trimToString(title, 120),
    message: trimToString(message, 600),
  };
};

const buildActionClarificationQuestion = (prompt = "", schools = []) => {
  const lower = String(prompt || "").toLowerCase();
  const sampleSchools = Array.isArray(schools)
    ? schools
        .slice(0, 3)
        .map((school) => school?.name)
        .filter(Boolean)
        .join(", ")
    : "";

  if (/\bplan\b/.test(lower)) {
    return `I can do that. Please confirm three details: school name (or ID), whether you mean subscription plan (free/trial/monthly/termly/yearly) or feature plan (starter/standard), and the target value.${sampleSchools ? ` Example schools: ${sampleSchools}.` : ""}`;
  }

  if (
    /\b(create|add)\b/.test(lower) &&
    /\b(admin|administrator|school admin)\b/.test(lower)
  ) {
    return "I can do that. Please provide: school name (or ID), admin full name, and admin email.";
  }

  if (/\breset\b/.test(lower) && /\bpassword\b/.test(lower)) {
    return "I can do that. Please provide the school admin email, full name, or UID for the password reset.";
  }

  if (
    /\b(activate|deactivate|disable|enable|suspend|unsuspend)\b/.test(lower) &&
    /\bschool\b/.test(lower)
  ) {
    return "I can do that. Please provide the exact school name (or ID) and confirm whether to set it active or inactive.";
  }

  return "I can take action for you, but I need one clear instruction with target details. Example: \"Set Star Academy feature plan to standard\" or \"Deactivate Star Academy school\".";
};

const normalizeText = (value = "") =>
  String(value).toLowerCase().replace(/\s+/g, " ").trim();

const findSchoolFromText = (text = "", schools = []) => {
  if (!Array.isArray(schools) || schools.length === 0) return null;
  const lowerText = normalizeText(text);

  const byId = schools.find((school) => lowerText.includes(String(school.id)));
  if (byId) return byId;

  const quoted = extractQuotedText(text);
  if (quoted) {
    const quotedLower = normalizeText(quoted);
    const exactQuoted = schools.find(
      (school) => normalizeText(school.name) === quotedLower,
    );
    if (exactQuoted) return exactQuoted;
  }

  const byName = schools.find((school) =>
    lowerText.includes(normalizeText(school.name)),
  );
  if (byName) return byName;

  const byCode = schools.find(
    (school) =>
      school.code && lowerText.includes(normalizeText(String(school.code))),
  );
  if (byCode) return byCode;

  if (quoted) {
    const partial = schools.find((school) =>
      normalizeText(school.name).includes(normalizeText(quoted)),
    );
    if (partial) return partial;
  }

  return null;
};

const findSchoolAdminFromText = (text = "", schoolAdmins = []) => {
  if (!Array.isArray(schoolAdmins) || schoolAdmins.length === 0) return null;
  const lowerText = normalizeText(text);
  const email = extractEmailFromText(text);
  if (email) {
    const byEmail = schoolAdmins.find(
      (adminUser) => normalizeText(adminUser.email) === normalizeText(email),
    );
    if (byEmail) return byEmail;
  }

  const byUid = schoolAdmins.find((adminUser) =>
    lowerText.includes(normalizeText(adminUser.id)),
  );
  if (byUid) return byUid;

  const byName = schoolAdmins.find((adminUser) =>
    lowerText.includes(normalizeText(adminUser.fullName)),
  );
  if (byName) return byName;

  return null;
};

const findPlanFromText = (text = "", plans = []) => {
  if (!Array.isArray(plans) || plans.length === 0) return null;
  const lowerText = normalizeText(text);

  const extractedPlanId = extractPlanIdFromText(text);
  if (extractedPlanId) {
    const byId = plans.find(
      (plan) => normalizeText(plan?.id) === normalizeText(extractedPlanId),
    );
    if (byId) return byId;
  }

  const byIdInText = plans.find((plan) =>
    lowerText.includes(normalizeText(plan?.id)),
  );
  if (byIdInText) return byIdInText;

  const quoted = extractQuotedText(text);
  if (quoted) {
    const quotedLower = normalizeText(quoted);
    const byQuotedName = plans.find(
      (plan) => normalizeText(plan?.name) === quotedLower,
    );
    if (byQuotedName) return byQuotedName;
  }

  const byName = plans.find((plan) =>
    lowerText.includes(normalizeText(plan?.name)),
  );
  if (byName) return byName;

  return null;
};

const buildLocalAiResponse = ({ messages = [], dataContext = {} }) => {
  const userMessage = [...messages]
    .reverse()
    .find((message) => message?.role === "user")?.content;

  const prompt = String(userMessage || "").trim();
  const plainPrompt = prompt
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const mentionsInstitution =
    /\b(school|academy|college|campus|institute)\b/.test(plainPrompt);
  const hasReadOnlyQuestionIntent =
    /\b(which|what|who|when|where|why|how|show|list|tell|find|search|latest|recent|recently|newest|last|added|created)\b/.test(
      plainPrompt,
    ) || /\?$/.test(String(prompt || "").trim());
  const hasActionVerb =
    /\b(create|add|new|update|change|switch|move|set|reset|activate|deactivate|enable|disable|suspend|delete|remove|assign|apply|provision)\b/i.test(
      prompt,
    ) && !hasReadOnlyQuestionIntent;
  const schools = Array.isArray(dataContext?.schools) ? dataContext.schools : [];
  const users = Array.isArray(dataContext?.users) ? dataContext.users : [];
  const schoolAdmins = Array.isArray(dataContext?.schoolAdmins)
    ? dataContext.schoolAdmins
    : users.filter((userDoc) => String(userDoc?.role || "") === "school_admin");
  const plans = Array.isArray(dataContext?.plans) ? dataContext.plans : [];
  const broadcasts = Array.isArray(dataContext?.broadcasts)
    ? dataContext.broadcasts
    : [];
  const backups = Array.isArray(dataContext?.backups) ? dataContext.backups : [];
  const payments = Array.isArray(dataContext?.payments) ? dataContext.payments : [];
  const securityLoginLogs = Array.isArray(dataContext?.securityLoginLogs)
    ? dataContext.securityLoginLogs
    : [];
  const suspiciousEvents = Array.isArray(dataContext?.suspiciousEvents)
    ? dataContext.suspiciousEvents
    : [];
  const auditLogs = Array.isArray(dataContext?.auditLogs) ? dataContext.auditLogs : [];
  const asOfLabel = dataContext?.generatedAt
    ? new Date(dataContext.generatedAt).toLocaleString()
    : null;
  const totals = dataContext?.totals || {
    schools: schools.length,
    activeSchools: schools.filter((school) => school.status === "active").length,
    inactiveSchools: schools.filter((school) => school.status === "inactive")
      .length,
  };
  const systemHealth =
    dataContext?.systemHealth && typeof dataContext.systemHealth === "object"
      ? dataContext.systemHealth
      : null;

  if (!prompt) {
    return {
      reply:
        "Ask for a dashboard summary or ask me to prepare actions like creating a school admin.",
      action: null,
    };
  }

  const isGreeting =
    /^(hi|hello|hey|good morning|good afternoon|good evening)\b/.test(
      plainPrompt,
    ) ||
    (/\b(hi|hello|hey)\b/.test(plainPrompt) &&
      plainPrompt.split(" ").length <= 4);
  if (isGreeting) {
    return {
      reply:
        "Hi. How can I help you today? You can ask for a revenue summary, school status, or admin management tasks.",
      action: null,
    };
  }

  if (/\b(how are you|how are u|how r u)\b/.test(plainPrompt)) {
      return {
        reply:
        "I'm ready to help. What would you like to check right now?",
        action: null,
      };
  }

  if (/\b(thanks|thank you|thank u)\b/.test(plainPrompt)) {
    return {
      reply: "You're welcome. If you want, I can continue with the next task.",
      action: null,
    };
  }

  if (/\b(bye|goodbye|see you)\b/.test(plainPrompt)) {
    return {
      reply: "Alright. I'll be here whenever you need help again.",
      action: null,
    };
  }

  const asksCapabilities =
    /\b(what can you do|help me|help|capabilities|options|what do you do)\b/.test(
      plainPrompt,
    );
  if (asksCapabilities) {
    return {
      reply:
        "I can read owner-level platform data across schools, users, plans, payments, activity, security, backups, broadcasts, and system health. I can also prepare confirmable actions like creating schools, creating school admins, updating admin emails, resetting passwords, changing school status or plans, managing configured plans, and drafting platform broadcasts.",
      action: null,
    };
  }

  if (
    /\b(mfa|2fa|two factor|two-factor|multi factor|multi-factor)\b/i.test(
      prompt,
    )
  ) {
    return {
      reply:
        "MFA (multi-factor authentication) adds a second verification step after an admin enters a password, which helps protect the platform if that password is stolen. In School Manager GH, Security Settings lets you choose whether the policy applies to Super Admins and/or School Admins, then set enforcement to Off, Optional, or Required. Important: the page currently stores and checks the intended policy, but the Firebase enrollment and sign-in challenge UI is not fully rolled out yet, so keep enforcement Optional until that flow is complete.",
      action: null,
    };
  }

  if (
    /\b(agent|make changes|do it for me|take action|perform action)\b/.test(
      plainPrompt,
    )
  ) {
    return {
      reply:
        "Yes. I can work as your owner-level command agent: I prepare the exact action, you confirm once, then I execute it. I support platform operations including schools, users, plans, billing reviews, security reviews, broadcasts, and reversible changes where supported.",
      action: null,
    };
  }

  const asksNextActions =
    /\b(what should i do next|next action|recommend|recommendation|priority|priorities|risks?|issues?|attention)\b/i.test(
      prompt,
    ) && !hasActionVerb;
  if (asksNextActions) {
    const failedLogins = securityLoginLogs.filter(
      (row) => String(row?.status || "").toUpperCase() === "FAILED",
    ).length;
    const openSuspiciousEvents = suspiciousEvents.filter(
      (row) => String(row?.status || "").toUpperCase() === "OPEN",
    ).length;
    const failedPayments = payments.filter(
      (payment) =>
        normalizePaymentStatus(
          payment?.status || payment?.billingStatus || payment?.paymentStatus,
        ) === "failed",
    ).length;
    const inactiveSchools = schools.filter(
      (school) => String(school?.status || "").toLowerCase() === "inactive",
    ).length;
    const schoolsWithoutRecentBackup = schools.filter((school) => {
      const schoolId = normalizeSchoolId(school?.id || school?.schoolId);
      if (!schoolId) return false;
      return !backups.some(
        (backup) => normalizeSchoolId(backup?.schoolId) === schoolId,
      );
    }).length;
    const healthProblemRoutes = Array.isArray(systemHealth?.problemRoutes)
      ? systemHealth.problemRoutes.length
      : 0;
    const recommendations = [];
    if (openSuspiciousEvents > 0) {
      recommendations.push(
        `Review ${openSuspiciousEvents} open suspicious security event${openSuspiciousEvents === 1 ? "" : "s"}.`,
      );
    }
    if (failedLogins > 0) {
      recommendations.push(
        `Check ${failedLogins} failed login event${failedLogins === 1 ? "" : "s"} for repeated emails or schools.`,
      );
    }
    if (failedPayments > 0) {
      recommendations.push(
        `Review ${failedPayments} failed payment record${failedPayments === 1 ? "" : "s"} before following up with schools.`,
      );
    }
    if (healthProblemRoutes > 0) {
      recommendations.push(
        `Inspect ${healthProblemRoutes} recent problem route${healthProblemRoutes === 1 ? "" : "s"} in System Health.`,
      );
    }
    if (inactiveSchools > 0) {
      recommendations.push(
        `Review ${inactiveSchools} inactive school${inactiveSchools === 1 ? "" : "s"} and decide whether to reactivate, follow up, or keep disabled.`,
      );
    }
    if (schoolsWithoutRecentBackup > 0) {
      recommendations.push(
        `Check backup coverage: ${schoolsWithoutRecentBackup} loaded school${schoolsWithoutRecentBackup === 1 ? "" : "s"} had no recent backup record in the loaded sample.`,
      );
    }
    if (!recommendations.length) {
      recommendations.push(
        "No urgent risk signal is visible in the loaded owner snapshot. Review revenue, latest schools, and System Health after deployments or high-traffic periods.",
      );
    }
    return {
      reply: `Recommended owner priorities: ${recommendations.slice(0, 5).join(" ")}${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const asksSystemHealth =
    /\b(system health|health|server|latency|slow route|problem route|errors?|api status|backend)\b/i.test(
      prompt,
    ) && !hasActionVerb;
  if (asksSystemHealth) {
    const last5m = systemHealth?.last5m || {};
    const problemRoutes = Array.isArray(systemHealth?.problemRoutes)
      ? systemHealth.problemRoutes
      : [];
    const slowRoutes = Array.isArray(systemHealth?.topSlowRoutes)
      ? systemHealth.topSlowRoutes
      : [];
    const topProblem = problemRoutes[0];
    const topSlow = slowRoutes[0];
    const parts = [
      `System health snapshot: ${Number(systemHealth?.activeRequests || 0)} active requests, ${Number(last5m.totalRequests || 0)} requests in the last 5 minutes, ${Number(last5m.errorRatePct || 0)}% error rate, and ${Number(last5m.p95LatencyMs || 0)} ms P95 latency.`,
    ];
    if (topProblem) {
      parts.push(
        `Top problem route: ${topProblem.route} with ${topProblem.errors} error${topProblem.errors === 1 ? "" : "s"}.`,
      );
    }
    if (topSlow) {
      parts.push(
        `Slowest route: ${topSlow.route} at ${topSlow.p95LatencyMs} ms P95.`,
      );
    }
    parts.push("Open System Health for full route tables and pressure meters.");
    return {
      reply: `${parts.join(" ")}${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const wantsSummary =
    /\b(summary|overview|status|kpi|report|dashboard)\b/i.test(prompt) ||
    /\bhow many|count|total schools\b/i.test(prompt);
  if (wantsSummary) {
    const activeAdmins = schoolAdmins.filter(
      (adminUser) => adminUser.status === "active",
    ).length;
    const teachersCount = users.filter(
      (userDoc) => String(userDoc?.role || "").toLowerCase() === "teacher",
    ).length;
    return {
      reply: `Current snapshot: ${totals.schools} schools (${totals.activeSchools} active, ${totals.inactiveSchools} inactive), ${schoolAdmins.length} school admin accounts (${activeAdmins} active), ${teachersCount} teachers, and ${plans.length} configured plans.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const asksLatestAddedSchool =
    /\bschools?\b/i.test(prompt) &&
    /\b(which|what|show|list|tell|find|latest|recent|recently|newest|last|added|created)\b/i.test(
      prompt,
    ) &&
    !hasActionVerb;
  if (asksLatestAddedSchool) {
    if (!schools.length) {
      return {
        reply:
          "I could not find any loaded schools yet. Please refresh and try again, or check that schools are being saved in the schools collection.",
        action: null,
      };
    }

    const sortedSchools = [...schools].sort((a, b) => {
      const aCreated = parseFlexibleDate(a?.createdAt)?.getTime() || 0;
      const bCreated = parseFlexibleDate(b?.createdAt)?.getTime() || 0;
      return bCreated - aCreated;
    });
    const newestSchool = sortedSchools[0];
    const createdAt = parseFlexibleDate(newestSchool?.createdAt);
    const latestPreview = sortedSchools
      .slice(0, 5)
      .map((school) => {
        const when = parseFlexibleDate(school?.createdAt);
        return `${school?.name || school?.id || "Unnamed school"} (${school?.code || school?.id || "no code"})${when ? ` - added ${when.toLocaleString()}` : ""}`;
      })
      .join("; ");

    return {
      reply: `The most recently added school I found is ${newestSchool?.name || newestSchool?.id || "Unnamed school"}${newestSchool?.code ? ` (${newestSchool.code})` : ""}${createdAt ? `, added on ${createdAt.toLocaleString()}` : ""}. Latest schools: ${latestPreview}.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const asksSchoolList =
    /\bschool|schools\b/i.test(prompt) &&
    /\b(list|show|which|inactive|active|trial|monthly|termly|yearly|free|starter|standard)\b/i.test(
      prompt,
    ) &&
    !hasActionVerb;
  if (asksSchoolList) {
    let filteredSchools = [...schools];
    if (/\binactive\b/i.test(prompt)) {
      filteredSchools = filteredSchools.filter(
        (school) => String(school?.status || "").toLowerCase() === "inactive",
      );
    } else if (/\bactive\b/i.test(prompt)) {
      filteredSchools = filteredSchools.filter(
        (school) => String(school?.status || "").toLowerCase() === "active",
      );
    }

    const planMatch = ["trial", "monthly", "termly", "yearly", "free"].find(
      (planValue) => new RegExp(`\\b${planValue}\\b`, "i").test(prompt),
    );
    if (planMatch) {
      filteredSchools = filteredSchools.filter(
        (school) => String(school?.plan || "").toLowerCase() === planMatch,
      );
    }

    const featurePlanMatch = ["starter", "standard"].find((planValue) =>
      new RegExp(`\\b${planValue}\\b`, "i").test(prompt),
    );
    if (featurePlanMatch) {
      filteredSchools = filteredSchools.filter(
        (school) =>
          String(school?.featurePlan || "").toLowerCase() === featurePlanMatch,
      );
    }

    if (!filteredSchools.length) {
      return {
        reply: `I did not find schools matching that filter.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
        action: null,
      };
    }

    const preview = filteredSchools
      .slice(0, 8)
      .map((school) => {
        const studentCount = Number(school?.studentsCount || 0) || 0;
        return `${school.name} (${school.code || school.id}) - ${school.status || "active"}, ${school.plan || "trial"}, ${school.featurePlan || "starter"}, ${studentCount} students`;
      })
      .join("; ");

    return {
      reply: `Matching schools (${filteredSchools.length}): ${preview}.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const asksPlansOverview =
    /\b(plan|plans|max students|student limit|pricing)\b/i.test(prompt) &&
    /\b(list|show|what|which|summary|overview|configured)\b/i.test(prompt) &&
    !hasActionVerb;
  if (asksPlansOverview) {
    if (!plans.length) {
      return {
        reply:
          "No configured plans were found in the plans collection. You can ask me to create one.",
        action: null,
      };
    }

    const topPlans = plans
      .slice(0, 8)
      .map(
        (planDoc) =>
          `${planDoc.name || planDoc.id} (${planDoc.id}) - max students ${Number(planDoc.maxStudents || 0)}`,
      )
      .join("; ");

    return {
      reply: `Configured plans (${plans.length}): ${topPlans}.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const asksUsersOverview =
    /\b(user|users|admin|admins|teacher|teachers)\b/i.test(prompt) &&
    /\b(list|count|how many|summary|overview|active|inactive|status)\b/i.test(
      prompt,
    ) &&
    !hasActionVerb;
  if (asksUsersOverview) {
    const activeUsers = users.filter(
      (userDoc) => String(userDoc?.status || "").toLowerCase() === "active",
    ).length;
    const inactiveUsers = users.filter(
      (userDoc) => String(userDoc?.status || "").toLowerCase() === "inactive",
    ).length;
    const teachersCount = users.filter(
      (userDoc) => String(userDoc?.role || "").toLowerCase() === "teacher",
    ).length;
    const superAdminsCount = users.filter(
      (userDoc) => String(userDoc?.role || "").toLowerCase() === "super_admin",
    ).length;

    return {
      reply: `Users snapshot: ${users.length} total users, ${activeUsers} active, ${inactiveUsers} inactive, ${schoolAdmins.length} school admins, ${teachersCount} teachers, and ${superAdminsCount} super admins.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const asksSecurityOverview =
    /\b(security|failed login|login history|suspicious|audit)\b/i.test(prompt) &&
    /\b(list|count|summary|overview|status|recent|open)\b/i.test(prompt) &&
    !hasActionVerb;
  if (asksSecurityOverview) {
    const failedLogins = securityLoginLogs.filter(
      (row) => String(row?.status || "").toUpperCase() === "FAILED",
    ).length;
    const successfulLogins = securityLoginLogs.filter(
      (row) => String(row?.status || "").toUpperCase() === "SUCCESS",
    ).length;
    const openSuspiciousEvents = suspiciousEvents.filter(
      (row) => String(row?.status || "").toUpperCase() === "OPEN",
    ).length;
    const resolvedSuspiciousEvents = suspiciousEvents.filter(
      (row) => String(row?.status || "").toUpperCase() === "RESOLVED",
    ).length;

    return {
      reply: `Security snapshot: ${failedLogins} failed logins, ${successfulLogins} successful logins, ${openSuspiciousEvents} open suspicious events, ${resolvedSuspiciousEvents} resolved suspicious events, and ${auditLogs.length} recent audit log entries loaded.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const asksRecentSecurityEntries =
    /\b(failed login|suspicious|audit)\b/i.test(prompt) &&
    /\b(show|list|recent|latest)\b/i.test(prompt) &&
    !hasActionVerb;
  if (asksRecentSecurityEntries) {
    if (/\bfailed login\b/i.test(prompt)) {
      const failedEntries = securityLoginLogs
        .filter((row) => String(row?.status || "").toUpperCase() === "FAILED")
        .slice(0, 8)
        .map((row) => {
          const when = parseFlexibleDate(row?.timestamp);
          return `${row?.email || "unknown email"}${row?.schoolName ? ` (${row.schoolName})` : ""}${when ? ` at ${when.toLocaleString()}` : ""}`;
        });
      return {
        reply: failedEntries.length
          ? `Recent failed logins: ${failedEntries.join("; ")}.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`
          : "No recent failed logins were loaded.",
        action: null,
      };
    }

    if (/\bsuspicious\b/i.test(prompt)) {
      const recentSuspicious = suspiciousEvents.slice(0, 8).map((row) => {
        const when = parseFlexibleDate(row?.createdAt || row?.timestamp);
        return `${row?.type || "event"}${row?.schoolName ? ` at ${row.schoolName}` : ""} - ${row?.status || "OPEN"}${when ? ` (${when.toLocaleString()})` : ""}`;
      });
      return {
        reply: recentSuspicious.length
          ? `Recent suspicious events: ${recentSuspicious.join("; ")}.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`
          : "No suspicious events were loaded.",
        action: null,
      };
    }

    const recentAuditLogs = auditLogs.slice(0, 8).map((row) => {
      const when = parseFlexibleDate(row?.createdAt || row?.timestamp);
      return `${row?.eventType || row?.action || "activity"}${row?.entityId ? ` (${row.entityId})` : ""}${when ? ` at ${when.toLocaleString()}` : ""}`;
    });
    return {
      reply: recentAuditLogs.length
        ? `Recent audit logs: ${recentAuditLogs.join("; ")}.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`
        : "No audit log entries were loaded.",
      action: null,
    };
  }

  const asksBackupsOverview =
    /\b(backup|backups|restore)\b/i.test(prompt) &&
    /\b(list|count|summary|overview|recent|status)\b/i.test(prompt) &&
    !hasActionVerb;
  if (asksBackupsOverview) {
    return {
      reply: `Backups snapshot: ${backups.length} recent backup records loaded.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const asksBroadcastsOverview =
    /\b(broadcast|announcement|platform message)\b/i.test(prompt) &&
    /\b(list|count|summary|overview|recent|status)\b/i.test(prompt) &&
    !hasActionVerb;
  if (asksBroadcastsOverview) {
    return {
      reply: `Broadcast snapshot: ${broadcasts.length} recent platform broadcast records loaded.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const asksRecentBroadcasts =
    /\b(broadcast|announcement|platform message)\b/i.test(prompt) &&
    /\b(show|list|recent|latest)\b/i.test(prompt) &&
    !hasActionVerb;
  if (asksRecentBroadcasts) {
    const recentBroadcasts = broadcasts.slice(0, 8).map((broadcast) => {
      const when = parseFlexibleDate(
        broadcast?.publishAt || broadcast?.createdAt || null,
      );
      return `${broadcast?.title || "Untitled"} - ${broadcast?.status || "DRAFT"}${broadcast?.type ? ` (${broadcast.type})` : ""}${when ? ` at ${when.toLocaleString()}` : ""}`;
    });
    return {
      reply: recentBroadcasts.length
        ? `Recent broadcasts: ${recentBroadcasts.join("; ")}.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`
        : "No platform broadcasts were loaded.",
      action: null,
    };
  }

  const asksSpecificSchoolOverview =
    /\b(details?|info|information|profile|overview|summary)\b/i.test(prompt) &&
    mentionsInstitution &&
    !hasActionVerb;
  if (asksSpecificSchoolOverview) {
    const targetSchool = findSchoolFromText(prompt, schools);
    if (!targetSchool) {
      return {
        reply:
          "I can provide school details. Please include the exact school name, code, or school ID.",
        action: null,
      };
    }

    const planLabel =
      targetSchool?.subscription?.planId ||
      targetSchool?.featurePlan ||
      targetSchool?.plan ||
      "unknown";
    const maxStudents = Number(targetSchool?.limits?.maxStudents || 0);
    const usedStudents = Number(targetSchool?.studentsCount || 0);
    const createdAt = parseFlexibleDate(targetSchool?.createdAt);

    return {
      reply: `${targetSchool.name} (${targetSchool.code || targetSchool.id}) is currently ${targetSchool.status || "active"}, plan ${planLabel}, student usage ${usedStudents}/${maxStudents || "N/A"}, and billing start type ${targetSchool?.billing?.startType || "term_start"}.${createdAt ? ` Created on ${createdAt.toLocaleDateString()}.` : ""}${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const asksFinance =
    /\b(profit|gain|revenue|income|earnings|earned|money made|cash flow|cashflow|payment|paid|amount collected|sales)\b/i.test(
      prompt,
    );
  if (asksFinance) {
    const { label: periodLabel, start: periodStart } = resolvePeriodRange(prompt);
    const filteredPayments = payments.filter((payment) => {
      const rawDate =
        payment?.createdAt ||
        payment?.paidAt ||
        payment?.verifiedAt ||
        payment?.timestamp;
      const paymentDate = parseFlexibleDate(rawDate);
      if (!paymentDate) return true;
      return periodStart ? paymentDate >= periodStart : true;
    });

    const successful = filteredPayments.filter(
      (payment) =>
        normalizePaymentStatus(
          payment?.status || payment?.billingStatus || payment?.paymentStatus,
        ) === "success",
    );
    const pending = filteredPayments.filter(
      (payment) =>
        normalizePaymentStatus(
          payment?.status || payment?.billingStatus || payment?.paymentStatus,
        ) === "pending",
    );
    const failed = filteredPayments.filter(
      (payment) =>
        normalizePaymentStatus(
          payment?.status || payment?.billingStatus || payment?.paymentStatus,
        ) === "failed",
    );

    const grossRevenue = successful.reduce(
      (sum, payment) =>
        sum + normalizeAmount(payment?.amount ?? payment?.amountPaid),
      0,
    );

    if (!payments.length) {
      return {
        reply:
          "I could not find payment records to compute revenue yet. Please confirm billing transactions are being saved in the payments collection.",
        action: null,
      };
    }

    return {
      reply: `For ${periodLabel}, recorded successful billing revenue is ${formatGhsCurrency(grossRevenue)} from ${successful.length} successful payments. Pending: ${pending.length}, failed: ${failed.length}. True profit (net profit) cannot be computed yet because operating expenses are not tracked in this dashboard.${asOfLabel ? ` Data as of ${asOfLabel}.` : ""}`,
      action: null,
    };
  }

  const wantsCreateBroadcast =
    /\b(create|draft|write|send|publish|post)\b/i.test(prompt) &&
    /\b(broadcast|announcement|platform message)\b/i.test(prompt);
  if (wantsCreateBroadcast) {
    const { title, message } = extractBroadcastTitleAndMessage(prompt);
    const targetSchool = findSchoolFromText(prompt, schools);
    const publishNow = !/\b(draft|later|save only)\b/i.test(prompt);
    const missingFields = [];
    if (!title) missingFields.push("broadcast title");
    if (!message) missingFields.push("broadcast message");

    if (missingFields.length) {
      return {
        reply: `I can prepare a platform broadcast, but I still need: ${missingFields.join(", ")}. Example: create broadcast title "Maintenance Notice" message "The platform will be offline tonight from 10 PM to 11 PM."`,
        action: null,
      };
    }

    const targetAllSchools = /\b(all schools|everyone|all users|entire platform)\b/i.test(
      prompt,
    );
    const targetType = targetSchool && !targetAllSchools ? "SCHOOLS" : "ALL";
    const broadcastType = extractBroadcastTypeFromText(prompt);
    const priority = extractBroadcastPriorityFromText(prompt);

    return {
      reply: `I prepared a ${publishNow ? "publish-ready" : "draft"} broadcast${targetType === "SCHOOLS" && targetSchool ? ` for ${targetSchool.name}` : " for all schools"}. Confirm to apply it.`,
      action: {
        type: "create_platform_broadcast",
        description: `Create ${publishNow ? "published" : "draft"} platform broadcast "${title}"`,
        payload: {
          title,
          message,
          type: broadcastType,
          priority,
          targetType,
          ...(targetType === "SCHOOLS" && targetSchool
            ? { targetSchoolIds: [targetSchool.id] }
            : {}),
          publishNow,
        },
      },
    };
  }

  const wantsCreateAdmin =
    /\b(create|add|new)\b/i.test(prompt) &&
    /\b(admin|administrator|school admin)\b/i.test(prompt);
  if (wantsCreateAdmin) {
    const targetSchool = findSchoolFromText(prompt, schools);
    const email = extractEmailFromText(prompt);
    const fullName = extractAdminNameFromText(prompt, email);
    const missingFields = [];
    if (!targetSchool) missingFields.push("school name (or school ID)");
    if (!fullName) missingFields.push("admin full name");
    if (!email) missingFields.push("admin email");

    if (missingFields.length) {
      const sampleSchools = schools
        .slice(0, 4)
        .map((school) => school.name)
        .join(", ");
      return {
        reply: `I can prepare that admin-creation action, but I still need: ${missingFields.join(", ")}.${sampleSchools ? ` Example schools: ${sampleSchools}.` : ""}`,
        action: null,
      };
    }

    return {
      reply: `I prepared an action to create admin ${fullName} for ${targetSchool.name}. Confirm to apply it.`,
      action: {
        type: "create_school_admin",
        description: `Create school admin ${fullName} (${email}) for ${targetSchool.name}`,
        payload: {
          schoolId: targetSchool.id,
          fullName,
          email,
        },
      },
    };
  }

  const wantsResetPassword =
    /\b(reset|change)\b/i.test(prompt) &&
    /\b(password|passcode)\b/i.test(prompt);
  if (wantsResetPassword) {
    const adminUser = findSchoolAdminFromText(prompt, schoolAdmins);
    if (!adminUser) {
      return {
        reply:
          "I can prepare a password reset action, but I need the admin email, full name, or UID.",
        action: null,
      };
    }

    return {
      reply: `I prepared a password reset action for ${adminUser.fullName} (${adminUser.email}). Confirm to generate a reset link.`,
      action: {
        type: "reset_school_admin_password",
        description: `Reset school admin password for ${adminUser.fullName}`,
        payload: {
          adminUid: adminUser.id,
        },
      },
    };
  }

  const wantsUpdateAdminEmail =
    /\b(change|update|set)\b/i.test(prompt) &&
    /\b(email)\b/i.test(prompt) &&
    /\b(admin|administrator|school admin)\b/i.test(prompt);
  if (wantsUpdateAdminEmail) {
    const allEmails = extractEmailsFromText(prompt);
    const newEmail = allEmails.length ? allEmails[allEmails.length - 1] : "";
    let adminUser = findSchoolAdminFromText(prompt, schoolAdmins);

    if (!adminUser && allEmails.length >= 2) {
      const currentEmail = allEmails[0];
      adminUser = schoolAdmins.find(
        (candidate) =>
          normalizeText(candidate?.email) === normalizeText(currentEmail),
      );
    }

    if (!adminUser) {
      return {
        reply:
          "I can prepare an admin email update, but I need the target admin (email, full name, or UID).",
        action: null,
      };
    }

    if (!newEmail) {
      return {
        reply:
          "I can prepare this update. Please include the new email address for the admin.",
        action: null,
      };
    }

    if (normalizeText(adminUser.email) === normalizeText(newEmail)) {
      return {
        reply:
          "The provided email matches the admin's current email. Please provide a different new email.",
        action: null,
      };
    }

    return {
      reply: `I prepared an action to update ${adminUser.fullName || "the admin"} email to ${newEmail}. Confirm to apply it.`,
      action: {
        type: "update_school_admin_email",
        description: `Update admin email for ${adminUser.fullName || adminUser.id}`,
        payload: {
          adminUid: adminUser.id,
          newEmail,
          ...(adminUser.fullName ? { fullName: adminUser.fullName } : {}),
        },
      },
    };
  }

  const wantsCreateSchool =
    /\b(create|add|new)\b/i.test(prompt) &&
    /\bschool\b/i.test(prompt) &&
    !hasReadOnlyQuestionIntent;
  if (wantsCreateSchool) {
    const schoolNameFromQuote = extractQuotedText(prompt);
    const schoolNameMatch = prompt.match(
      /\b(?:called|named|name is)\s+([A-Za-z0-9][A-Za-z0-9\s'.&-]{1,80})/i,
    );
    const name =
      schoolNameFromQuote ||
      (schoolNameMatch ? schoolNameMatch[1].trim() : "").replace(
        /\b(plan|with|phone|address)\b.*$/i,
        "",
      );
    if (!name) {
      return {
        reply:
          "I can prepare school creation. Please provide at least the school name, for example: create school \"Star Academy\" on trial plan.",
        action: null,
      };
    }
    const plan = extractPlanFromText(prompt);
    return {
      reply: `I prepared an action to create school ${name} on the ${plan} plan. Confirm to proceed.`,
      action: {
        type: "create_school",
        description: `Create school ${name} (${plan} plan)`,
        payload: {
          name,
          plan,
        },
      },
    };
  }

  const wantsDeletePlan =
    /\b(delete|remove)\b/i.test(prompt) && /\bplan\b/i.test(prompt);
  if (wantsDeletePlan && !mentionsInstitution) {
    const targetPlan = findPlanFromText(prompt, plans);
    if (!targetPlan) {
      const samplePlans = plans
        .slice(0, 5)
        .map((planDoc) => `${planDoc.name || planDoc.id} (${planDoc.id})`)
        .join(", ");
      return {
        reply: `I can prepare a plan delete action, but I need the plan name or plan key.${samplePlans ? ` Available plans: ${samplePlans}.` : ""}`,
        action: null,
      };
    }

    return {
      reply: `I prepared an action to delete plan ${targetPlan.name || targetPlan.id} (${targetPlan.id}). Confirm to proceed.`,
      action: {
        type: "delete_plan",
        description: `Delete configured plan ${targetPlan.name || targetPlan.id}`,
        payload: {
          id: targetPlan.id,
        },
      },
    };
  }

  const wantsUpsertPlan =
    /\b(create|add|new|update|edit|set)\b/i.test(prompt) &&
    /\bplan\b/i.test(prompt) &&
    /\b(max students|max student|student limit|plan key|plan id)\b/i.test(
      prompt,
    ) &&
    !mentionsInstitution;
  if (wantsUpsertPlan) {
    const existingPlan = findPlanFromText(prompt, plans);
    const planId = extractPlanIdFromText(prompt) || existingPlan?.id || "";
    const planName =
      extractPlanNameFromText(prompt) || existingPlan?.name || "";
    const maxStudents = extractMaxStudentsFromText(prompt);
    const missingFields = [];
    if (!planId) missingFields.push("plan key (id)");
    if (!planName) missingFields.push("plan name");
    if (!Number.isFinite(maxStudents) || maxStudents < 0) {
      missingFields.push("max students");
    }

    if (missingFields.length) {
      return {
        reply: `I can prepare a plan save action, but I still need: ${missingFields.join(", ")}.`,
        action: null,
      };
    }

    return {
      reply: `I prepared an action to save plan ${planName} (${planId}) with max students ${Math.floor(maxStudents)}. Confirm to apply it.`,
      action: {
        type: "upsert_plan",
        description: `Save plan ${planName} (${planId})`,
        payload: {
          id: planId,
          name: planName,
          maxStudents: Math.floor(maxStudents),
        },
      },
    };
  }

  const mentionsConfiguredPlan = Boolean(findPlanFromText(prompt, plans));
  const wantsAssignConfiguredPlan =
    /\b(assign|apply|switch|move|set|update|change)\b/i.test(prompt) &&
    /\bplan\b/i.test(prompt) &&
    mentionsInstitution &&
    mentionsConfiguredPlan;
  if (wantsAssignConfiguredPlan) {
    const targetSchool = findSchoolFromText(prompt, schools);
    const targetPlan = findPlanFromText(prompt, plans);
    if (!targetSchool || !targetPlan) {
      const samplePlans = plans
        .slice(0, 5)
        .map((planDoc) => `${planDoc.name || planDoc.id} (${planDoc.id})`)
        .join(", ");
      return {
        reply: `I can prepare a configured-plan assignment, but I need both school name/ID and plan key/name.${samplePlans ? ` Available plans: ${samplePlans}.` : ""}`,
        action: null,
      };
    }

    return {
      reply: `I prepared an action to assign configured plan ${targetPlan.name || targetPlan.id} to ${targetSchool.name}. Confirm to apply it.`,
      action: {
        type: "assign_school_subscription_plan",
        description: `Assign configured plan ${targetPlan.name || targetPlan.id} to ${targetSchool.name}`,
        payload: {
          schoolId: targetSchool.id,
          planId: targetPlan.id,
        },
      },
    };
  }

  const wantsSchoolStatusChange =
    /\b(activate|enable|unsuspend|reopen|deactivate|disable|suspend)\b/i.test(
      prompt,
    ) && mentionsInstitution;
  if (wantsSchoolStatusChange) {
    const targetSchool = findSchoolFromText(prompt, schools);
    if (!targetSchool) {
      return {
        reply:
          "I can prepare a school status change, but I need the school name or school ID.",
        action: null,
      };
    }

    const nextStatus = /\b(deactivate|disable|suspend)\b/i.test(prompt)
      ? "inactive"
      : "active";

    return {
      reply: `I prepared an action to set ${targetSchool.name} to ${nextStatus}. Confirm to apply it.`,
      action: {
        type: "set_school_status",
        description: `Set school status for ${targetSchool.name} to ${nextStatus}`,
        payload: {
          schoolId: targetSchool.id,
          status: nextStatus,
        },
      },
    };
  }

  const wantsSchoolPlanChange =
    /\b(change|update|switch|move|set)\b/i.test(prompt) &&
    /\bplan\b/i.test(prompt);
  const wantsSchoolFeaturePlanChange =
    /\b(change|update|switch|move|set)\b/i.test(prompt) &&
    (/\bfeature plan\b/i.test(prompt) ||
      /\bstarter\b/i.test(prompt) ||
      /\bstandard\b/i.test(prompt));
  if (wantsSchoolFeaturePlanChange) {
    const targetSchool = findSchoolFromText(prompt, schools);
    const featurePlan = extractFeaturePlanFromText(prompt);
    if (!targetSchool || !featurePlan) {
      return {
        reply:
          "I can prepare a feature plan change, but I need both the school name (or ID) and the target feature plan (starter or standard).",
        action: null,
      };
    }

    return {
      reply: `I prepared an action to set ${targetSchool.name} feature plan to ${featurePlan}. Confirm to apply it.`,
      action: {
        type: "set_school_feature_plan",
        description: `Set feature plan for ${targetSchool.name} to ${featurePlan}`,
        payload: {
          schoolId: targetSchool.id,
          featurePlan,
        },
      },
    };
  }

  if (wantsSchoolPlanChange) {
    const targetSchool = findSchoolFromText(prompt, schools);
    const explicitPlan = extractExplicitPlanFromText(prompt);
    const featurePlan = extractFeaturePlanFromText(prompt);
    if (targetSchool && !explicitPlan && featurePlan) {
      return {
        reply: `I prepared an action to set ${targetSchool.name} feature plan to ${featurePlan}. Confirm to apply it.`,
        action: {
          type: "set_school_feature_plan",
          description: `Set feature plan for ${targetSchool.name} to ${featurePlan}`,
          payload: {
            schoolId: targetSchool.id,
            featurePlan,
          },
        },
      };
    }

    if (!targetSchool || !explicitPlan) {
      return {
        reply:
          "I can prepare a school plan change, but I need both the school name (or ID) and the target plan (free, trial, monthly, termly, yearly).",
        action: null,
      };
    }

    return {
      reply: `I prepared an action to change ${targetSchool.name} to the ${explicitPlan} plan. Confirm to apply it.`,
      action: {
        type: "set_school_plan",
        description: `Change plan for ${targetSchool.name} to ${explicitPlan}`,
        payload: {
          schoolId: targetSchool.id,
          plan: explicitPlan,
        },
      },
    };
  }

  const soundsLikeActionRequest =
    /\b(create|add|update|change|switch|move|set|reset|activate|deactivate|enable|disable|suspend|provision|delete|remove|assign|apply)\b/i.test(
      prompt,
    );
  if (soundsLikeActionRequest) {
    return {
      reply: buildActionClarificationQuestion(prompt, schools),
      action: null,
    };
  }

  return {
    reply:
      'I want to help with that. Can you clarify your goal in one sentence? Example: "Set Star Academy feature plan to standard" or "Deactivate Star Academy school".',
    action: null,
  };
};

const paystackRequest = async (endpoint, method, body) => {
  if (!PAYSTACK_SECRET_KEY) {
    throw new Error("PAYSTACK_SECRET_KEY is not set in the environment.");
  }
  const response = await fetch(`https://api.paystack.co${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data?.message || "Paystack request failed");
  }
  return data;
};

const verifyPaystackTransaction = async (reference) => {
  if (!reference) {
    throw new Error("Payment reference is required for verification.");
  }
  return paystackRequest(`/transaction/verify/${reference}`, "GET");
};

const pesewasToGhs = (value) => {
  const amount = Number(value || 0);
  return Number.isFinite(amount) ? Math.round((amount / 100) * 100) / 100 : 0;
};

const payoutLedgerDocId = (prefix, rawId) =>
  `${prefix}_${String(rawId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, "_")}`;

const resolveSchoolBySubaccount = async (subaccountCode) => {
  const code = String(subaccountCode || "").trim();
  if (!code) return null;
  const snap = await admin
    .firestore()
    .collection("schools")
    .where("paymentSettings.subaccountCode", "==", code)
    .limit(1)
    .get();
  return snap.empty ? null : { id: snap.docs[0].id, data: snap.docs[0].data() || {} };
};

const writePayoutLedgerEntry = async (schoolId, entryId, entry) => {
  if (!schoolId || !entryId) return;
  await admin
    .firestore()
    .collection("schools")
    .doc(String(schoolId))
    .collection("payoutLedger")
    .doc(entryId)
    .set(
      {
        ...entry,
        schoolId: String(schoolId),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
};

const updateSchoolBilling = async (schoolId, updates) => {
  await admin
    .firestore()
    .collection("schools")
    .doc(schoolId)
    .set(
      {
        billing: {
          ...(updates.billing || {}),
        },
        plan: updates.plan || "monthly",
        planEndsAt: updates.planEndsAt || null,
        status: updates.status || "active",
      },
      { merge: true },
    );
};

const logActivity = async ({
  eventType,
  schoolId = null,
  actorUid = null,
  actorRole = null,
  entityId = null,
  meta = null,
}) => {
  try {
    await admin.firestore().collection("activity_logs").add({
      eventType,
      schoolId,
      actorUid,
      actorRole,
      entityId,
      meta,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (error) {
    console.warn("Failed to log activity", error?.message || error);
  }
};

const recordAiTelemetry = async (data = {}) => {
  try {
    await admin.firestore().collection("ai_telemetry").add({
      ...data,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      timestampMs: Date.now(),
    });
  } catch (error) {
    console.warn("Failed to record AI telemetry", error?.message || error);
  }
};

const trimToString = (value, maxLength = 200) =>
  String(value || "")
    .trim()
    .slice(0, maxLength);

const validateAiActionPayload = (action = {}) => {
  const type = String(action?.type || "").trim();
  const payload = action?.payload || {};
  const missingFields = [];
  const warnings = [];
  let normalizedPayload = {};
  let description = trimToString(action?.description, 220);
  let canUndo = false;

  switch (type) {
    case "create_school": {
      const name = trimToString(payload?.name, 120);
      const plan = trimToString(payload?.plan || "trial", 20).toLowerCase();
      const phone = trimToString(payload?.phone, 40);
      const address = trimToString(payload?.address, 200);
      const logoUrl = trimToString(payload?.logoUrl, 1000);
      const featurePlan = trimToString(payload?.featurePlan || "starter", 20);
      const billingStartType = trimToString(
        payload?.billingStartType || "term_start",
        20,
      );
      const validPlans = ["free", "trial", "monthly", "termly", "yearly"];
      const validFeaturePlans = ["starter", "standard"];
      const validBillingStartTypes = ["term_start", "mid_term"];
      if (!name) missingFields.push("name");
      if (!validPlans.includes(plan)) missingFields.push("plan");
      if (!validFeaturePlans.includes(featurePlan)) {
        warnings.push("featurePlan normalized to starter");
      }
      if (!validBillingStartTypes.includes(billingStartType)) {
        warnings.push("billingStartType normalized to term_start");
      }

      normalizedPayload = {
        name,
        plan: validPlans.includes(plan) ? plan : "trial",
        ...(phone ? { phone } : {}),
        ...(address ? { address } : {}),
        ...(logoUrl ? { logoUrl } : {}),
        featurePlan: validFeaturePlans.includes(featurePlan)
          ? featurePlan
          : "starter",
        billingStartType: validBillingStartTypes.includes(billingStartType)
          ? billingStartType
          : "term_start",
      };
      if (!description) {
        description = `Create school ${name || "New School"} (${normalizedPayload.plan} plan)`;
      }
      canUndo = true;
      break;
    }
    case "create_school_admin": {
      const schoolId = trimToString(payload?.schoolId, 80);
      const fullName = trimToString(payload?.fullName, 120);
      const email = trimToString(payload?.email, 120).toLowerCase();
      const password = trimToString(payload?.password, 120);
      if (!schoolId) missingFields.push("schoolId");
      if (!fullName) missingFields.push("fullName");
      if (!email) missingFields.push("email");
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        missingFields.push("valid email");
      }
      if (password && password.length < 6) {
        missingFields.push("password(min 6 chars)");
      }
      normalizedPayload = {
        schoolId,
        fullName,
        email,
        ...(password ? { password } : {}),
      };
      if (!description) {
        description = `Create school admin ${fullName || "Admin"} (${email || "email"})`;
      }
      canUndo = true;
      break;
    }
    case "update_school_admin_email": {
      const adminUid = trimToString(payload?.adminUid, 80);
      const newEmail = trimToString(payload?.newEmail, 120).toLowerCase();
      const fullName = trimToString(payload?.fullName, 120);
      if (!adminUid) missingFields.push("adminUid");
      if (!newEmail) missingFields.push("newEmail");
      if (newEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
        missingFields.push("valid newEmail");
      }
      normalizedPayload = {
        adminUid,
        newEmail,
        ...(fullName ? { fullName } : {}),
      };
      if (!description) {
        description = `Update admin email to ${newEmail || "new email"}`;
      }
      canUndo = true;
      break;
    }
    case "reset_school_admin_password": {
      const adminUid = trimToString(payload?.adminUid, 80);
      if (!adminUid) missingFields.push("adminUid");
      normalizedPayload = { adminUid };
      if (!description) {
        description = `Reset password for admin ${adminUid || "unknown"}`;
      }
      canUndo = false;
      break;
    }
    case "provision_user": {
      const uid = trimToString(payload?.uid, 120);
      const role = trimToString(payload?.role, 60).toLowerCase();
      const schoolId = trimToString(payload?.schoolId, 80);
      const fullName = trimToString(payload?.fullName, 120);
      const email = trimToString(payload?.email, 120).toLowerCase();
      const validRoles = ["super_admin", "school_admin", "teacher"];
      if (!uid) missingFields.push("uid");
      if (!fullName) missingFields.push("fullName");
      if (!email) missingFields.push("email");
      if (!validRoles.includes(role)) missingFields.push("role");
      if (
        (role === "school_admin" || role === "teacher") &&
        !schoolId
      ) {
        missingFields.push("schoolId");
      }
      normalizedPayload = {
        uid,
        role: validRoles.includes(role) ? role : "teacher",
        ...(schoolId ? { schoolId } : {}),
        fullName,
        email,
      };
      if (!description) {
        description = `Provision ${role || "user"} profile for ${fullName || uid || "user"}`;
      }
      canUndo = true;
      break;
    }
    case "set_school_status": {
      const schoolId = trimToString(payload?.schoolId, 80);
      const status = trimToString(payload?.status, 24).toLowerCase();
      const validStatuses = ["active", "inactive", "trial_active"];
      if (!schoolId) missingFields.push("schoolId");
      if (!validStatuses.includes(status)) missingFields.push("status");
      normalizedPayload = {
        schoolId,
        status: validStatuses.includes(status) ? status : "active",
      };
      if (!description) {
        description = `Set school ${schoolId || "unknown"} status to ${normalizedPayload.status}`;
      }
      canUndo = true;
      break;
    }
    case "set_school_plan": {
      const schoolId = trimToString(payload?.schoolId, 80);
      const plan = trimToString(payload?.plan, 24).toLowerCase();
      const validPlans = ["free", "trial", "monthly", "termly", "yearly"];
      if (!schoolId) missingFields.push("schoolId");
      if (!validPlans.includes(plan)) missingFields.push("plan");
      normalizedPayload = {
        schoolId,
        plan: validPlans.includes(plan) ? plan : "trial",
      };
      if (!description) {
        description = `Set school ${schoolId || "unknown"} plan to ${normalizedPayload.plan}`;
      }
      canUndo = true;
      break;
    }
    case "set_school_feature_plan": {
      const schoolId = trimToString(payload?.schoolId, 80);
      const featurePlan = trimToString(payload?.featurePlan, 24).toLowerCase();
      const validFeaturePlans = ["starter", "standard"];
      if (!schoolId) missingFields.push("schoolId");
      if (!validFeaturePlans.includes(featurePlan)) {
        missingFields.push("featurePlan");
      }
      normalizedPayload = {
        schoolId,
        featurePlan: validFeaturePlans.includes(featurePlan)
          ? featurePlan
          : "starter",
      };
      if (!description) {
        description = `Set school ${schoolId || "unknown"} feature plan to ${normalizedPayload.featurePlan}`;
      }
      canUndo = true;
      break;
    }
    case "upsert_plan": {
      const id = trimToString(payload?.id, 80).toLowerCase();
      const name = trimToString(payload?.name, 120);
      const maxStudents = Number(payload?.maxStudents);
      if (!id) missingFields.push("id");
      if (!name) missingFields.push("name");
      if (!Number.isFinite(maxStudents) || maxStudents < 0) {
        missingFields.push("maxStudents");
      }
      if (id.includes("/")) {
        missingFields.push("id(no slash)");
      }
      normalizedPayload = {
        id,
        name,
        maxStudents: Number.isFinite(maxStudents) ? Math.floor(maxStudents) : 0,
      };
      if (!description) {
        description = `Save plan ${name || id || "plan"}`;
      }
      canUndo = true;
      break;
    }
    case "delete_plan": {
      const id = trimToString(payload?.id, 80).toLowerCase();
      if (!id) missingFields.push("id");
      normalizedPayload = { id };
      if (!description) {
        description = `Delete plan ${id || "plan"}`;
      }
      canUndo = true;
      break;
    }
    case "assign_school_subscription_plan": {
      const schoolId = trimToString(payload?.schoolId, 80);
      const planId = trimToString(payload?.planId, 80).toLowerCase();
      if (!schoolId) missingFields.push("schoolId");
      if (!planId) missingFields.push("planId");
      normalizedPayload = { schoolId, planId };
      if (!description) {
        description = `Assign configured plan ${planId || "plan"} to school ${schoolId || "unknown"}`;
      }
      canUndo = true;
      break;
    }
    case "create_platform_broadcast": {
      const title = trimToString(payload?.title, 120);
      const message = trimToString(payload?.message, 2000);
      const type = trimToString(payload?.type || "GENERAL", 40).toUpperCase();
      const priority = trimToString(
        payload?.priority || "NORMAL",
        40,
      ).toUpperCase();
      const targetType = trimToString(
        payload?.targetType || "ALL",
        40,
      ).toUpperCase();
      const publishNow = Boolean(
        payload?.publishNow === undefined ? true : payload?.publishNow,
      );
      const validTypes = ["GENERAL", "SYSTEM_UPDATE", "MAINTENANCE"];
      const validPriorities = ["NORMAL", "IMPORTANT", "CRITICAL"];
      const validTargetTypes = ["ALL", "SCHOOLS"];
      const targetSchoolIds = Array.isArray(payload?.targetSchoolIds)
        ? payload.targetSchoolIds
            .map((value) => trimToString(value, 80))
            .filter(Boolean)
            .slice(0, 50)
        : [];
      const publishAt = payload?.publishAt
        ? toMillisValue(payload.publishAt)
        : null;
      const expiresAt = payload?.expiresAt
        ? toMillisValue(payload.expiresAt)
        : null;

      if (!title) missingFields.push("title");
      if (!message) missingFields.push("message");
      if (!validTypes.includes(type)) missingFields.push("type");
      if (!validPriorities.includes(priority)) missingFields.push("priority");
      if (!validTargetTypes.includes(targetType)) missingFields.push("targetType");
      if (targetType === "SCHOOLS" && targetSchoolIds.length === 0) {
        missingFields.push("targetSchoolIds");
      }

      normalizedPayload = {
        title,
        message,
        type: validTypes.includes(type) ? type : "GENERAL",
        priority: validPriorities.includes(priority) ? priority : "NORMAL",
        targetType: validTargetTypes.includes(targetType) ? targetType : "ALL",
        ...(targetSchoolIds.length ? { targetSchoolIds } : {}),
        publishNow,
        ...(publishAt ? { publishAt } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      };
      if (!description) {
        description = `Create platform broadcast ${title || "broadcast"}`;
      }
      canUndo = true;
      break;
    }
    default: {
      missingFields.push("valid action type");
      break;
    }
  }

  return {
    valid: missingFields.length === 0,
    type,
    description,
    payload: normalizedPayload,
    missingFields,
    warnings,
    canUndo,
  };
};

const createAiActionAudit = async ({
  actorUid,
  actionType,
  description,
  payload,
  result = null,
  entityId = null,
  schoolId = null,
  canUndo = false,
}) => {
  const now = Date.now();
  const undoToken = canUndo
    ? `undo_${crypto.randomUUID?.() || crypto.randomBytes(16).toString("hex")}`
    : null;
  const undoBefore = canUndo ? now + 15 * 60 * 1000 : null;
  const docRef = admin.firestore().collection("ai_action_history").doc();
  await docRef.set({
    actorUid: actorUid || null,
    actionType,
    description,
    payload: payload || {},
    result: result || {},
    entityId: entityId || null,
    schoolId: schoolId || null,
    canUndo: Boolean(canUndo),
    undoToken,
    undoBefore,
    undoneAt: null,
    undoneBy: null,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    timestampMs: now,
  });
  return canUndo && undoToken
    ? { undoToken, actionType, undoBefore }
    : null;
};

const DEFAULT_CLASS_SUBJECTS = {
  c_creche: [
    "Language & Literacy",
    "Numeracy",
    "Environmental Studies",
    "Creative Arts",
    "Physical Development",
    "Social & Emotional Development",
    "Rhymes, Songs & Storytelling",
  ],
  c_n1: [
    "Language & Literacy",
    "Numeracy",
    "Environmental Studies",
    "Creative Arts",
    "Physical Development",
    "Social & Emotional Development",
    "Rhymes, Songs & Storytelling",
  ],
  c_n2: [
    "Language & Literacy",
    "Numeracy",
    "Environmental Studies",
    "Creative Arts",
    "Physical Development",
    "Social & Emotional Development",
    "Rhymes, Songs & Storytelling",
  ],
  c_kg1: [
    "Literacy & Language",
    "Numeracy",
    "OWOP",
    "Creative Art",
    "Physical Education",
  ],
  c_kg2: [
    "Literacy & Language",
    "Numeracy",
    "OWOP",
    "Creative Art",
    "Physical Education",
  ],
  c_p1: [
    "English Language",
    "Mathematics",
    "Science",
    "ICT",
    "Religious & Moral Education (RME)",
    "Ghanaian Language",
    "Our World Our People (OWOP)",
    "Creative Arts",
    "Physical Education",
  ],
  c_p2: [
    "English Language",
    "Mathematics",
    "Science",
    "ICT",
    "Religious & Moral Education (RME)",
    "Ghanaian Language",
    "Our World Our People (OWOP)",
    "Creative Arts",
    "Physical Education",
  ],
  c_p3: [
    "English Language",
    "Mathematics",
    "Science",
    "ICT",
    "Religious & Moral Education (RME)",
    "Ghanaian Language",
    "Our World Our People (OWOP)",
    "Creative Arts",
    "Physical Education",
  ],
  c_p4: [
    "English Language",
    "Mathematics",
    "Science",
    "ICT",
    "Religious & Moral Education (RME)",
    "Ghanaian Language",
    "Our World Our People (OWOP)",
    "Creative Arts",
    "Physical Education",
  ],
  c_p5: [
    "English Language",
    "Mathematics",
    "Science",
    "ICT",
    "Religious & Moral Education (RME)",
    "Ghanaian Language",
    "Our World Our People (OWOP)",
    "Creative Arts",
    "Physical Education",
  ],
  c_p6: [
    "English Language",
    "Mathematics",
    "Science",
    "ICT",
    "Religious & Moral Education (RME)",
    "Ghanaian Language",
    "Our World Our People (OWOP)",
    "Creative Arts",
    "Physical Education",
  ],
  c_jhs1: [
    "English Language",
    "Mathematics",
    "Integrated Science",
    "Social Studies",
    "Religious & Moral Education (RME)",
    "ICT",
    "French",
    "Ghanaian Language",
    "Creative Arts & Design",
    "Physical Education",
    "Career Technology",
    "Computing / Coding",
  ],
  c_jhs2: [
    "English Language",
    "Mathematics",
    "Integrated Science",
    "Social Studies",
    "Religious & Moral Education (RME)",
    "ICT",
    "French",
    "Ghanaian Language",
    "Creative Arts & Design",
    "Physical Education",
    "Career Technology",
    "Computing / Coding",
  ],
  c_jhs3: [
    "English Language",
    "Mathematics",
    "Integrated Science",
    "Social Studies",
    "Religious & Moral Education (RME)",
    "ICT",
    "French",
    "Ghanaian Language",
    "Creative Arts & Design",
    "Physical Education",
    "Career Technology",
    "Computing / Coding",
  ],
};

/**
 * Super Admin Dashboard Overview (cached + aggregated)
 * GET /api/superadmin/dashboard-overview
 */
app.get(
  "/api/superadmin/dashboard-overview",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const forceRefresh = toBooleanFlag(req.query?.forceRefresh);
      const schoolsLimit = toPositiveInt(req.query?.schoolsLimit, 800, 25, 100000);
      const activityLimit = toPositiveInt(req.query?.activityLimit, 120, 10, 500);
      const paymentsLimit = toPositiveInt(
        req.query?.paymentsLimit,
        1200,
        50,
        8000,
      );
      const checklistLimit = toPositiveInt(
        req.query?.checklistLimit,
        12000,
        100,
        100000,
      );
      const DASHBOARD_QUERY_TIMEOUT_MS = 3500;
      const CHECKLIST_QUERY_TIMEOUT_MS = 1200; // Reduced from 2200

      const cacheKey = buildSuperAdminViewCacheKey(
        "dashboard-overview",
        req.user?.uid,
        {
          schoolsLimit,
          activityLimit,
          paymentsLimit,
          checklistLimit,
        },
      );

      if (!forceRefresh) {
        const cached = getCachedSuperAdminView(cacheKey);
        if (cached) {
          return res.json({
            success: true,
            cached: true,
            ...cached,
          });
        }
      }

      const db = admin.firestore();
      const safeGetRows = async (loader) => {
        const rows = await withTimeoutFallback(
          Promise.resolve().then(loader),
          DASHBOARD_QUERY_TIMEOUT_MS,
          [],
        );
        return Array.isArray(rows) ? rows : [];
      };

      // Smart schools fetcher with fast fallback for better reliability
      // Aligned with the reliable /api/superadmin/schools-page path.
      const safeGetSchools = async () => {
        try {
          const page = await listCollectionPage({
            collectionName: "schools",
            orderField: "createdAt",
            direction: "desc",
            limitCount: Math.min(schoolsLimit, 250),
          });
          return Array.isArray(page.items) ? page.items : [];
        } catch (err) {
          console.error("Error fetching schools:", err?.message);
          return [];
        }
      };

      const [schoolRows, activityRows, paymentRows] = await Promise.all([
        safeGetSchools(),
        safeGetRows(() =>
          fetchCollectionRows({
            collectionName: "activity_logs",
            limitCount: activityLimit,
            orderField: "createdAt",
            selectFields: [
              "schoolId",
              "eventType",
              "actionType",
              "actorUid",
              "actorRole",
              "createdAt",
              "timestamp",
              "timestampMs",
              "meta",
            ],
          }),
        ),
        safeGetRows(() =>
          fetchCollectionRows({
            collectionName: "payments",
            limitCount: paymentsLimit,
            orderField: "createdAt",
            selectFields: [
              "schoolId",
              "schoolName",
              "adminEmail",
              "amount",
              "amountPaid",
              "currency",
              "status",
              "reference",
              "createdAt",
              "paidAt",
              "verifiedAt",
              "module",
              "type",
              "category",
              "paymentMethod",
              "method",
              "channel",
            ],
          }),
        ),
      ]);

      const schools = schoolRows.map((row) => normalizeSchoolForView(row.id, row));
      const schoolTotalsPromise = buildSchoolTotals({
        db,
        schoolRows,
        timeoutMs: 2500,
      });
      const activity = activityRows.map((row) => ({
        id: row.id,
        schoolId: normalizeSchoolId(row.schoolId),
        eventType: String(row.eventType || row.actionType || "activity"),
        actorUid: row.actorUid || null,
        actorRole: row.actorRole || null,
        createdAt: toMillisValue(row.createdAt || row.timestamp || row.timestampMs),
        meta: row.meta || null,
      }));
      const payments = paymentRows.map((row) => normalizePaymentForView(row.id, row));

      const now = new Date();
      const today = toLocalDateKey(now);
      const startOfDay = new Date(now);
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date(now);
      endOfDay.setHours(23, 59, 59, 999);
      const startMs = startOfDay.getTime();
      const endMs = endOfDay.getTime();

      const getRowsFromSnap = (snap) =>
        Array.isArray(snap?.docs) ? snap.docs.map((docSnap) => docSnap.data()) : [];

      const checklistScanLimit = Math.min(
        checklistLimit,
        Math.max(
          300,
          Math.max(schools.length || 0, 1) * 80,
        ),
      );

      const runChecklistQuery = (loader) =>
        withTimeoutFallback(
          Promise.resolve()
            .then(loader)
            .catch(() => null),
          CHECKLIST_QUERY_TIMEOUT_MS,
          null,
        );

      const [
        schoolTotals,
        attendanceSnap,
        teacherAttendanceSnap,
        assessmentsSnap,
        timetablesSnap,
        noticesSnap,
      ] = await Promise.all([
        schoolTotalsPromise,
        runChecklistQuery(() =>
          db
            .collection("attendance")
            .select("schoolId")
            .where("date", "==", today)
            .limit(checklistScanLimit)
            .get(),
        ),
        runChecklistQuery(() =>
          db
            .collection("teacher_attendance")
            .select("schoolId")
            .where("date", "==", today)
            .limit(checklistScanLimit)
            .get(),
        ),
        runChecklistQuery(() =>
          db
            .collection("assessments")
            .select("schoolId")
            .where("createdAt", ">=", startMs)
            .where("createdAt", "<=", endMs)
            .limit(checklistScanLimit)
            .get(),
        ),
        runChecklistQuery(() =>
          db
            .collection("timetables")
            .select("schoolId")
            .limit(checklistScanLimit)
            .get(),
        ),
        runChecklistQuery(() =>
          db
            .collection("notices")
            .select("schoolId")
            .where("createdAt", ">=", startMs)
            .where("createdAt", "<=", endMs)
            .limit(checklistScanLimit)
            .get(),
        ),
      ]);

      const attendanceSchools = extractUniqueSchoolIds(getRowsFromSnap(attendanceSnap));
      const teacherAttendanceSchools = extractUniqueSchoolIds(
        getRowsFromSnap(teacherAttendanceSnap),
      );
      const assessmentSchools = extractUniqueSchoolIds(getRowsFromSnap(assessmentsSnap));
      const timetableSchools = extractUniqueSchoolIds(getRowsFromSnap(timetablesSnap));
      const noticeSchools = extractUniqueSchoolIds(getRowsFromSnap(noticesSnap));

      const totalSchools = schoolTotals.totalSchools;
      const dailyChecklistSummary = {
        attendance: { completed: 0, total: totalSchools },
        teacherAttendance: { completed: 0, total: totalSchools },
        assessments: { completed: 0, total: totalSchools },
        timetable: { completed: 0, total: totalSchools },
        notices: { completed: 0, total: totalSchools },
      };
      const dailyChecklistPerSchool = {};

      schools.forEach((school) => {
        const schoolId = normalizeSchoolId(school.id);
        if (!schoolId) return;

        const status = {
          attendance: attendanceSchools.has(schoolId),
          teacherAttendance: teacherAttendanceSchools.has(schoolId),
          assessments: assessmentSchools.has(schoolId),
          timetable: timetableSchools.has(schoolId),
          notices: noticeSchools.has(schoolId),
        };
        dailyChecklistPerSchool[schoolId] = status;

        if (status.attendance) dailyChecklistSummary.attendance.completed += 1;
        if (status.teacherAttendance) {
          dailyChecklistSummary.teacherAttendance.completed += 1;
        }
        if (status.assessments) dailyChecklistSummary.assessments.completed += 1;
        if (status.timetable) dailyChecklistSummary.timetable.completed += 1;
        if (status.notices) dailyChecklistSummary.notices.completed += 1;
      });

      const payload = {
        generatedAt: Date.now(),
        schools,
        activity,
        payments,
        totals: schoolTotals,
        dailyChecklist: {
          summary: dailyChecklistSummary,
          perSchool: dailyChecklistPerSchool,
        },
        limits: {
          schoolsLimit,
          activityLimit,
          paymentsLimit,
          checklistLimit,
          checklistScanLimit,
        },
      };

      setCachedSuperAdminView(cacheKey, payload);
      return res.json({
        success: true,
        cached: false,
        ...payload,
      });
    } catch (error) {
      console.error("Dashboard overview error:", error.message || error);
      return res.status(500).json({
        error: error.message || "Failed to build dashboard overview",
      });
    }
  },
);

/**
 * Super Admin Analytics Overview (cached + aggregated)
 * GET /api/superadmin/analytics-overview
 */
app.get(
  "/api/superadmin/analytics-overview",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const forceRefresh = toBooleanFlag(req.query?.forceRefresh);
      const schoolsLimit = toPositiveInt(req.query?.schoolsLimit, 1200, 50, 5000);
      const paymentsLimit = toPositiveInt(
        req.query?.paymentsLimit,
        2000,
        50,
        10000,
      );
      const eventsLimit = toPositiveInt(req.query?.eventsLimit, 2000, 50, 10000);
      const activityLimit = toPositiveInt(
        req.query?.activityLimit,
        2000,
        50,
        10000,
      );
      const ANALYTICS_QUERY_TIMEOUT_MS = 2800;

      const cacheKey = buildSuperAdminViewCacheKey(
        "analytics-overview",
        req.user?.uid,
        {
          schoolsLimit,
          paymentsLimit,
          eventsLimit,
          activityLimit,
        },
      );

      if (!forceRefresh) {
        const cached = getCachedSuperAdminView(cacheKey);
        if (cached) {
          return res.json({
            success: true,
            cached: true,
            ...cached,
          });
        }
      }

      const safeGetRows = async (loader) => {
        const rows = await withTimeoutFallback(
          Promise.resolve().then(loader),
          ANALYTICS_QUERY_TIMEOUT_MS,
          [],
        );
        return Array.isArray(rows) ? rows : [];
      };

      // Smart schools fetcher with fast fallback for better reliability
      const safeGetSchools = async () => {
        try {
          // Try ordered query first with timeout
          const orderedRows = await withTimeoutFallback(
            fetchCollectionRows({
              collectionName: "schools",
              limitCount: schoolsLimit,
              orderField: "createdAt",
              selectFields: [
                "name",
                "code",
                "logoUrl",
                "phone",
                "address",
                "plan",
                "status",
                "featurePlan",
                "createdBy",
                "createdAt",
                "planEndsAt",
                "studentsCount",
                "limits",
                "billing",
                "subscription",
              ],
            }),
            Math.max(500, ANALYTICS_QUERY_TIMEOUT_MS - 1000),
            null,
          );

          if (Array.isArray(orderedRows) && orderedRows.length > 0) {
            return orderedRows;
          }

          // If ordered query fails/times out, use unordered query as fallback
          const unorderedRows = await withTimeoutFallback(
            fetchCollectionRows({
              collectionName: "schools",
              limitCount: schoolsLimit,
              orderField: "", // No ordering for faster response
              selectFields: [
                "name",
                "code",
                "logoUrl",
                "phone",
                "address",
                "plan",
                "status",
                "featurePlan",
                "createdBy",
                "createdAt",
                "planEndsAt",
                "studentsCount",
                "limits",
                "billing",
                "subscription",
              ],
            }),
            1500,
            [],
          );

          return Array.isArray(unorderedRows) ? unorderedRows : [];
        } catch (err) {
          console.error("Error fetching schools for analytics:", err?.message);
          return [];
        }
      };

      const [schoolRows, paymentRows, eventRows, activityRows] = await Promise.all([
        safeGetSchools(),
        safeGetRows(() =>
          fetchCollectionRows({
            collectionName: "payments",
            limitCount: paymentsLimit,
            orderField: "createdAt",
            selectFields: [
              "schoolId",
              "schoolName",
              "adminEmail",
              "amount",
              "amountPaid",
              "currency",
              "status",
              "reference",
              "createdAt",
              "paidAt",
              "verifiedAt",
              "module",
              "type",
              "category",
              "paymentMethod",
              "method",
              "channel",
            ],
          }),
        ),
        safeGetRows(() =>
          fetchCollectionRows({
            collectionName: "analyticsEvents",
            limitCount: eventsLimit,
            orderField: "createdAt",
            selectFields: ["schoolId", "actionType", "userRole", "createdAt"],
          }),
        ),
        safeGetRows(() =>
          fetchCollectionRows({
            collectionName: "activity_logs",
            limitCount: activityLimit,
            orderField: "createdAt",
            selectFields: ["schoolId", "eventType", "createdAt", "timestamp", "timestampMs"],
          }),
        ),
      ]);

      const schools = schoolRows.map((row) => normalizeSchoolForView(row.id, row));
      const schoolTotals = await buildSchoolTotals({
        db: admin.firestore(),
        schoolRows,
        timeoutMs: 2500,
      });
      const payments = paymentRows.map((row) => normalizePaymentForView(row.id, row));
      const events = eventRows.map((row) => ({
        id: row.id,
        schoolId: normalizeSchoolId(row.schoolId),
        actionType: row.actionType || null,
        userRole: row.userRole || null,
        createdAt: toMillisValue(row.createdAt),
      }));
      const activityLogs = activityRows.map((row) => ({
        id: row.id,
        schoolId: normalizeSchoolId(row.schoolId),
        eventType: row.eventType || null,
        createdAt: toMillisValue(row.createdAt || row.timestamp || row.timestampMs),
      }));

      const now = new Date();
      const months = [];
      for (let offset = 11; offset >= 0; offset -= 1) {
        const dt = new Date(now.getFullYear(), now.getMonth() - offset, 1);
        months.push({
          key: `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`,
          label: dt.toLocaleDateString("en-US", {
            month: "short",
            year: "numeric",
          }),
        });
      }

      const growthMap = Object.fromEntries(months.map((month) => [month.key, 0]));
      const revenueMap = Object.fromEntries(months.map((month) => [month.key, 0]));
      const activityMap = Object.fromEntries(months.map((month) => [month.key, 0]));

      const activityBySchool = {};
      const featureUsageMap = {};

      schools.forEach((school) => {
        const createdDate = parseFlexibleDate(school.createdAt);
        if (!createdDate) return;
        const key = `${createdDate.getFullYear()}-${String(createdDate.getMonth() + 1).padStart(2, "0")}`;
        if (growthMap[key] !== undefined) {
          growthMap[key] += 1;
        }
      });

      let successfulRevenue = 0;
      let successfulPayments = 0;
      let issuePayments = 0;
      payments.forEach((payment) => {
        const status = normalizePaymentStatus(payment.status);
        const createdDate = parseFlexibleDate(payment.createdAt);
        if (!createdDate) return;
        const key = `${createdDate.getFullYear()}-${String(createdDate.getMonth() + 1).padStart(2, "0")}`;
        if (status === "success") {
          const amount = normalizeAmount(payment.amount);
          successfulRevenue += amount;
          successfulPayments += 1;
          if (revenueMap[key] !== undefined) {
            revenueMap[key] += amount;
          }
        }
        if (status === "failed") {
          issuePayments += 1;
        }
      });

      const recordActivity = (schoolId, createdAt) => {
        const createdDate = parseFlexibleDate(createdAt);
        if (!createdDate) return;
        const key = `${createdDate.getFullYear()}-${String(createdDate.getMonth() + 1).padStart(2, "0")}`;
        if (activityMap[key] !== undefined) {
          activityMap[key] += 1;
        }
        const normalizedSchoolId = normalizeSchoolId(schoolId);
        if (!normalizedSchoolId) return;
        if (!activityBySchool[normalizedSchoolId]) {
          activityBySchool[normalizedSchoolId] = { count: 0, last: null };
        }
        activityBySchool[normalizedSchoolId].count += 1;
        const createdMs = createdDate.getTime();
        if (
          !activityBySchool[normalizedSchoolId].last ||
          createdMs > activityBySchool[normalizedSchoolId].last
        ) {
          activityBySchool[normalizedSchoolId].last = createdMs;
        }
      };

      events.forEach((eventRow) => {
        const usageKey = String(
          eventRow.actionType || eventRow.userRole || "unknown_event",
        );
        featureUsageMap[usageKey] = (featureUsageMap[usageKey] || 0) + 1;
        recordActivity(eventRow.schoolId, eventRow.createdAt);
      });
      activityLogs.forEach((row) => {
        if (!events.length) {
          const usageKey = String(row.eventType || "platform_activity");
          featureUsageMap[usageKey] = (featureUsageMap[usageKey] || 0) + 1;
        }
        recordActivity(row.schoolId, row.createdAt);
      });

      const studentCounts = Object.fromEntries(
        schools.map((school) => [school.id, Number(school.studentsCount || 0) || 0]),
      );

      const totalSchools = schoolTotals.totalSchools;
      const activeSchools = schoolTotals.activeSchools;
      const totalStudents = Object.values(studentCounts).reduce(
        (sum, value) => sum + Number(value || 0),
        0,
      );
      const avgStudents = totalSchools ? Math.round(totalStudents / totalSchools) : 0;

      const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const getMonthCount = (targetDate) =>
        schools.filter((school) => {
          const created = parseFlexibleDate(school.createdAt);
          if (!created) return false;
          return (
            created.getFullYear() === targetDate.getFullYear() &&
            created.getMonth() === targetDate.getMonth()
          );
        }).length;
      const newSchoolsThisMonth = getMonthCount(thisMonth);
      const newSchoolsLastMonth = getMonthCount(lastMonth);
      const growthRate =
        newSchoolsLastMonth === 0
          ? newSchoolsThisMonth === 0
            ? 0
            : 100
          : Math.round(
              ((newSchoolsThisMonth - newSchoolsLastMonth) / newSchoolsLastMonth) *
                100,
            );

      const topActiveSchools = schools
        .map((school) => ({
          ...school,
          activityScore: activityBySchool[school.id]?.count || 0,
          lastActive: activityBySchool[school.id]?.last || null,
        }))
        .sort((left, right) => right.activityScore - left.activityScore)
        .slice(0, 8);

      const featureUsage = Object.entries(featureUsageMap)
        .map(([key, value]) => ({ key, value }))
        .sort((left, right) => right.value - left.value)
        .slice(0, 16);

      const payload = {
        generatedAt: Date.now(),
        schools,
        payments,
        events,
        activityLogs,
        studentCounts,
        months,
        growthSeries: months.map((month) => ({
          label: month.label,
          value: growthMap[month.key] || 0,
        })),
        revenueSeries: months.map((month) => ({
          label: month.label,
          value: revenueMap[month.key] || 0,
        })),
        activitySeries: months.map((month) => ({
          label: month.label,
          value: activityMap[month.key] || 0,
        })),
        totals: {
          totalSchools,
          activeSchools,
          totalStudents,
          avgStudents,
          newSchoolsThisMonth,
          newSchoolsLastMonth,
          growthRate,
          successfulRevenue,
          successfulPayments,
          issuePayments,
        },
        topActiveSchools,
        featureUsage,
      };

      setCachedSuperAdminView(cacheKey, payload);
      return res.json({
        success: true,
        cached: false,
        ...payload,
      });
    } catch (error) {
      console.error("Analytics overview error:", error.message || error);
      return res.status(500).json({
        error: error.message || "Failed to build analytics overview",
      });
    }
  },
);

/**
 * Super Admin system health + load metrics
 * GET /api/superadmin/system-health
 */
app.get(
  "/api/superadmin/system-health",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const now = Date.now();
      pruneRequestMetrics(now);

      let platformSnapshot = platformHealthCache;
      let platformSnapshotCached = Boolean(
        platformSnapshot &&
          now - platformSnapshot.generatedAt < PLATFORM_HEALTH_CACHE_TTL_MS,
      );

      if (!platformSnapshotCached) {
        const firestoreStartedAt = Date.now();
        try {
          const db = admin.firestore();
          // Probe basic connectivity separately. Aggregate count failures should
          // degrade the scale panel, not incorrectly mark Firestore offline.
          await db.collection("schools").limit(1).get();

          const countCollection = async (collectionName, filters = []) => {
            let query = db.collection(collectionName);
            filters.forEach(([field, operator, value]) => {
              query = query.where(field, operator, value);
            });
            const snapshot = await query.count().get();
            return Number(snapshot.data().count || 0);
          };

          const countEntries = [
            ["schools", countCollection("schools")],
            ["activeSchools", countCollection("schools", [["status", "==", "active"]])],
            ["students", countCollection("students")],
            ["users", countCollection("users")],
            ["schoolAdmins", countCollection("users", [["role", "==", "school_admin"]])],
            ["teachers", countCollection("users", [["role", "==", "teacher"]])],
            ["parents", countCollection("users", [["role", "==", "parent"]])],
          ];
          const countResults = await Promise.allSettled(
            countEntries.map(([, promise]) => promise),
          );
          const previousTotals = platformHealthCache?.totals || {};
          const totals = {};
          const failedCounts = [];

          countResults.forEach((result, index) => {
            const key = countEntries[index][0];
            if (result.status === "fulfilled") {
              totals[key] = result.value;
            } else {
              totals[key] = Number(previousTotals[key] || 0);
              failedCounts.push(key);
              console.error(
                `System health count failed (${key}):`,
                result.reason?.message || result.reason,
              );
            }
          });

          platformSnapshot = {
            generatedAt: Date.now(),
            firestore: {
              status: failedCounts.length ? "degraded" : "healthy",
              latencyMs: Date.now() - firestoreStartedAt,
              checkedAt: Date.now(),
              error: failedCounts.length
                ? `Unavailable counts: ${failedCounts.join(", ")}`
                : null,
            },
            totals,
          };
          platformHealthCache = platformSnapshot;
          platformSnapshotCached = false;
        } catch (firestoreError) {
          console.error(
            "System health Firestore probe failed:",
            firestoreError.message || firestoreError,
          );
          platformSnapshot = {
            generatedAt: Date.now(),
            firestore: {
              status: "unavailable",
              latencyMs: null,
              checkedAt: Date.now(),
              error: "Firestore health check failed",
            },
            totals: platformHealthCache?.totals || {
              schools: 0,
              activeSchools: 0,
              students: 0,
              users: 0,
              schoolAdmins: 0,
              teachers: 0,
              parents: 0,
            },
          };
        }
      }

      const oneMinuteEntries = REQUEST_METRICS.filter(
        (entry) => entry.timestampMs >= now - 60 * 1000,
      );
      const fiveMinuteEntries = REQUEST_METRICS.filter(
        (entry) => entry.timestampMs >= now - 5 * 60 * 1000,
      );
      const oneMinuteSummary = summarizeRequestWindow(oneMinuteEntries, 60 * 1000);
      const fiveMinuteSummary = summarizeRequestWindow(
        fiveMinuteEntries,
        5 * 60 * 1000,
      );
      const topSlowRoutes = buildSlowRouteSummary(fiveMinuteEntries, 8);
      const problemRoutes = buildProblemRouteSummary(fiveMinuteEntries, 8);

      const memoryUsage = process.memoryUsage();
      const heapStatistics = v8.getHeapStatistics();
      const bytesToMb = (value) => roundMetric(Number(value || 0) / (1024 * 1024), 2);

      const cpuCores = Math.max(1, Array.isArray(os.cpus()) ? os.cpus().length : 1);
      const loadAverageRaw =
        typeof os.loadavg === "function" ? os.loadavg() : [0, 0, 0];
      const loadAverage = loadAverageRaw.map((value) => roundMetric(value, 2));
      const heapLimitMb = bytesToMb(heapStatistics.heap_size_limit);
      const heapUsedMb = bytesToMb(memoryUsage.heapUsed);
      const cpuPressure = roundMetric((loadAverageRaw[0] / cpuCores) * 100, 2);
      const memoryPressure = heapLimitMb
        ? roundMetric((heapUsedMb / Math.max(1, heapLimitMb)) * 100, 2)
        : 0;
      const estimated15MinCalls =
        Number(fiveMinuteSummary.requestsPerMinute || 0) * 15;
      const limiterPressure = roundMetric(
        (estimated15MinCalls / Math.max(1, API_LIMIT_MAX_REQUESTS)) * 100,
        2,
      );
      const backgroundJobs = {
        invoiceNotifications: {
          queued: invoiceNotificationQueue.length,
          active: activeInvoiceNotificationJobs,
          concurrency: INVOICE_NOTIFICATION_CONCURRENCY,
        },
      };
      const ops = buildOpsHealthSummary({
        firestore: platformSnapshot.firestore,
        requestWindow: fiveMinuteSummary,
        pressures: {
          cpuPressure,
          memoryPressure,
          limiterPressure,
        },
        problemRoutes,
        slowRoutes: topSlowRoutes,
        backgroundJobs,
      });

      return res.json({
        success: true,
        generatedAt: now,
        runtime: {
          environment: APP_ENV,
          nodeVersion: process.version,
          pid: process.pid,
          platform: process.platform,
          uptimeSeconds: Math.floor(process.uptime()),
          cpuCores,
          loadAverage,
          normalizedLoadPct: {
            oneMinute: cpuPressure,
            fiveMinutes: roundMetric((loadAverageRaw[1] / cpuCores) * 100, 2),
            fifteenMinutes: roundMetric((loadAverageRaw[2] / cpuCores) * 100, 2),
          },
          memoryMb: {
            rss: bytesToMb(memoryUsage.rss),
            heapUsed: heapUsedMb,
            heapTotal: bytesToMb(memoryUsage.heapTotal),
            heapLimit: heapLimitMb,
            external: bytesToMb(memoryUsage.external),
            arrayBuffers: bytesToMb(memoryUsage.arrayBuffers),
          },
        },
        requests: {
          active: ACTIVE_REQUESTS,
          retainedPoints: REQUEST_METRICS.length,
          retentionMinutes: Math.round(REQUEST_METRICS_RETENTION_MS / 60000),
          last1m: oneMinuteSummary,
          last5m: fiveMinuteSummary,
          topSlowRoutes,
          problemRoutes,
        },
        limiters: {
          api: {
            windowMs: API_LIMIT_WINDOW_MS,
            limit: API_LIMIT_MAX_REQUESTS,
          },
          auth: {
            windowMs: AUTH_LIMIT_WINDOW_MS,
            limit: AUTH_LIMIT_MAX_REQUESTS,
          },
        },
        dependencies: {
          firestore: platformSnapshot.firestore,
        },
        platform: {
          cached: platformSnapshotCached,
          cacheAgeMs: Math.max(0, now - platformSnapshot.generatedAt),
          totals: platformSnapshot.totals,
        },
        backgroundJobs,
        ops,
      });
    } catch (error) {
      console.error("System health metrics error:", error.message || error);
      return res.status(500).json({
        error: error.message || "Failed to load system health metrics",
      });
    }
  },
);

/**
 * Super Admin schools list (paginated)
 * GET /api/superadmin/schools-page
 */
app.get(
  "/api/superadmin/schools-page",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const limitCount = toPositiveInt(req.query?.limit, 50, 5, 200);
      const cursorDocId = String(req.query?.cursor || "").trim();
      const forceRefresh = toBooleanFlag(req.query?.forceRefresh);

      const cacheKey = buildSuperAdminViewCacheKey(
        "schools-page",
        req.user?.uid,
        { limitCount, cursorDocId },
      );
      if (!forceRefresh) {
        const cached = getCachedSuperAdminView(cacheKey);
        if (cached) {
          return res.json({
            success: true,
            cached: true,
            ...cached,
          });
        }
      }

      const page = await listCollectionPage({
        collectionName: "schools",
        orderField: "createdAt",
        direction: "desc",
        cursorDocId,
        limitCount,
      });
      const items = page.items.map((row) => normalizeSchoolForView(row.id, row));

      const payload = {
        items,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      };
      setCachedSuperAdminView(cacheKey, payload);
      return res.json({
        success: true,
        cached: false,
        ...payload,
      });
    } catch (error) {
      console.error("Schools page error:", error.message || error);
      return res.status(500).json({
        error: error.message || "Failed to load schools page",
      });
    }
  },
);

/**
 * Delete a school and its scoped data through the backend admin SDK.
 * POST /api/superadmin/delete-school
 */
app.post(
  "/api/superadmin/delete-school",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    const db = admin.firestore();
    const schoolId = normalizeSchoolId(req.body?.schoolId);

    if (!schoolId) {
      return res.status(400).json({ error: "schoolId is required." });
    }

    const schoolRef = db.collection("schools").doc(schoolId);
    const schoolSnap = await schoolRef.get();
    if (!schoolSnap.exists) {
      return res.status(404).json({ error: "School not found." });
    }

    const schoolData = schoolSnap.data() || {};
    const deletedDocs = {};
    const deletionErrors = {};
    let deletedUsers = 0;

    try {
      const usersSnap = await db
        .collection("users")
        .where("schoolId", "==", schoolId)
        .get();

      const authDeleteResults = await Promise.allSettled(
        usersSnap.docs
          .filter((userDoc) =>
            ["school_admin", "teacher"].includes(
              String(userDoc.data()?.role || ""),
            ),
          )
          .map((userDoc) => admin.auth().deleteUser(userDoc.id)),
      );
      const authFailures = authDeleteResults.filter((result) => {
        if (result.status !== "rejected") return false;
        return result.reason?.code !== "auth/user-not-found";
      });
      if (authFailures.length) {
        deletionErrors.authUsers = `${authFailures.length} Auth user(s) could not be deleted.`;
      }

      for (let i = 0; i < usersSnap.docs.length; i += 400) {
        const batch = db.batch();
        usersSnap.docs.slice(i, i + 400).forEach((userDoc) => {
          batch.delete(userDoc.ref);
        });
        await batch.commit();
      }
      deletedUsers = usersSnap.size;

      const rootCollectionsToDelete = [
        "students",
        "classes",
        "attendance",
        "assessments",
        "teacher_attendance",
        "notices",
        "student_remarks",
        "student_skills",
        "admin_remarks",
        "admin_notifications",
        "timetables",
        "class_subjects",
        "fees",
        "student_ledgers",
        "payments",
        "backups",
        "activity_logs",
        "activityLogs",
        "analyticsEvents",
      ];

      for (const collectionName of rootCollectionsToDelete) {
        try {
          deletedDocs[collectionName] = await deleteBackendSchoolScopedCollection(
            db,
            collectionName,
            schoolId,
          );
        } catch (error) {
          deletedDocs[collectionName] = 0;
          deletionErrors[collectionName] = error.message || String(error);
          console.error(`Failed to delete ${collectionName}:`, error);
        }
      }

      try {
        const settingsRef = db.collection("settings").doc(schoolId);
        const settingsSnap = await settingsRef.get();
        if (settingsSnap.exists) {
          await settingsRef.delete();
          deletedDocs.settings = 1;
        } else {
          deletedDocs.settings = 0;
        }
      } catch (error) {
        deletedDocs.settings = 0;
        deletionErrors.settings = error.message || String(error);
      }

      await deleteBackendSchoolDocumentTree(db, schoolId);

      await logActivity({
        eventType: "school_deleted",
        schoolId: null,
        actorUid: req.user.uid,
        actorRole: "super_admin",
        entityId: schoolId,
        meta: {
          schoolName: schoolData.name || null,
          deletedUsers,
          deletedDocs,
          deletionErrors,
        },
      });

      clearSuperAdminViewCache();
      return res.json({
        success: true,
        deletedUsers,
        deletedDocs,
        deletionErrors,
        message: "School deleted successfully.",
      });
    } catch (error) {
      console.error("Delete school error:", error);
      return res.status(500).json({
        error: error.message || "Failed to delete school.",
        deletionErrors,
      });
    }
  },
);

/**
 * Super Admin users list (paginated)
 * GET /api/superadmin/users-page
 */
app.get(
  "/api/superadmin/users-page",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const limitCount = toPositiveInt(req.query?.limit, 100, 10, 300);
      const cursorDocId = String(req.query?.cursor || "").trim();
      const excludeSuperAdmins = toBooleanFlag(
        req.query?.excludeSuperAdmins ?? "1",
      );
      const forceRefresh = toBooleanFlag(req.query?.forceRefresh);

      const cacheKey = buildSuperAdminViewCacheKey(
        "users-page",
        req.user?.uid,
        {
          limitCount,
          cursorDocId,
          excludeSuperAdmins: excludeSuperAdmins ? "1" : "0",
        },
      );
      if (!forceRefresh) {
        const cached = getCachedSuperAdminView(cacheKey);
        if (cached) {
          return res.json({
            success: true,
            cached: true,
            ...cached,
          });
        }
      }

      const page = await listCollectionPage({
        collectionName: "users",
        orderField: "createdAt",
        direction: "desc",
        cursorDocId,
        limitCount,
      });

      const items = page.items
        .map((row) => ({
          id: row.id,
          fullName: String(row.fullName || "").trim(),
          email: String(row.email || "").trim(),
          role: String(row.role || row.userRole || "").trim() || null,
          schoolId: normalizeSchoolId(row.schoolId),
          status: String(row.status || "active").trim() || "active",
          createdAt: toMillisValue(row.createdAt),
          lastLogin: toMillisValue(row.lastLogin),
          lastLoginAt:
            Number(row.lastLoginAt || 0) ||
            toMillisValue(row.lastLoginAt) ||
            null,
        }))
        .filter((row) =>
          excludeSuperAdmins ? String(row.role) !== "super_admin" : true,
        );

      const payload = {
        items,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      };
      setCachedSuperAdminView(cacheKey, payload);
      return res.json({
        success: true,
        cached: false,
        ...payload,
      });
    } catch (error) {
      console.error("Users page error:", error.message || error);
      return res.status(500).json({
        error: error.message || "Failed to load users page",
      });
    }
  },
);

/**
 * Super Admin payments list (paginated)
 * GET /api/superadmin/payments-page
 */
app.get(
  "/api/superadmin/payments-page",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const limitCount = toPositiveInt(req.query?.limit, 120, 10, 300);
      const cursorDocId = String(req.query?.cursor || "").trim();
      const forceRefresh = toBooleanFlag(req.query?.forceRefresh);

      const cacheKey = buildSuperAdminViewCacheKey(
        "payments-page",
        req.user?.uid,
        { limitCount, cursorDocId },
      );
      if (!forceRefresh) {
        const cached = getCachedSuperAdminView(cacheKey);
        if (cached) {
          return res.json({
            success: true,
            cached: true,
            ...cached,
          });
        }
      }

      const page = await listCollectionPage({
        collectionName: "payments",
        orderField: "createdAt",
        direction: "desc",
        cursorDocId,
        limitCount,
      });
      const items = page.items.map((row) => normalizePaymentForView(row.id, row));

      const payload = {
        items,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      };
      setCachedSuperAdminView(cacheKey, payload);
      return res.json({
        success: true,
        cached: false,
        ...payload,
      });
    } catch (error) {
      console.error("Payments page error:", error.message || error);
      return res.status(500).json({
        error: error.message || "Failed to load payments page",
      });
    }
  },
);

/**
 * Super Admin backups list (paginated)
 * GET /api/superadmin/backups-page
 */
app.get(
  "/api/superadmin/backups-page",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const limitCount = toPositiveInt(req.query?.limit, 80, 10, 200);
      const cursorDocId = String(req.query?.cursor || "").trim();
      const includeSchools = toBooleanFlag(req.query?.includeSchools ?? "1");
      const forceRefresh = toBooleanFlag(req.query?.forceRefresh);

      const cacheKey = buildSuperAdminViewCacheKey(
        "backups-page",
        req.user?.uid,
        {
          limitCount,
          cursorDocId,
          includeSchools: includeSchools ? "1" : "0",
        },
      );
      if (!forceRefresh) {
        const cached = getCachedSuperAdminView(cacheKey);
        if (cached) {
          return res.json({
            success: true,
            cached: true,
            ...cached,
          });
        }
      }

      const page = await listCollectionPage({
        collectionName: "backups",
        orderField: "timestamp",
        direction: "desc",
        cursorDocId,
        limitCount,
        selectFields: [
          "schoolId",
          "term",
          "academicYear",
          "backupType",
          "timestamp",
          "createdAt",
          "recoveryMeta",
          "recordCounts",
        ],
      });

      const computeBackupRecordCount = (entry = {}) => {
        const explicit = Number(entry?.recoveryMeta?.recordCount || 0);
        if (explicit > 0) return explicit;
        if (entry?.recordCounts && typeof entry.recordCounts === "object") {
          return Object.values(entry.recordCounts).reduce(
            (sum, value) => sum + Math.max(0, Number(value) || 0),
            0,
          );
        }
        const data = entry?.data || {};
        return [
          Array.isArray(data.students) ? data.students.length : 0,
          Array.isArray(data.teacherAttendanceRecords)
            ? data.teacherAttendanceRecords.length
            : 0,
          Array.isArray(data.users) ? data.users.length : 0,
          Array.isArray(data.notices) ? data.notices.length : 0,
          Array.isArray(data.classSubjects) ? data.classSubjects.length : 0,
          Array.isArray(data.payments) ? data.payments.length : 0,
          Array.isArray(data.fees) ? data.fees.length : 0,
          Array.isArray(data.studentLedgers) ? data.studentLedgers.length : 0,
        ].reduce((sum, value) => sum + value, 0);
      };

      const items = page.items.map((row) => {
        const recoveryMeta = row.recoveryMeta || {};
        return {
          id: row.id,
          schoolId: normalizeSchoolId(row.schoolId),
          term: String(row.term || "").trim() || null,
          academicYear: String(row.academicYear || "").trim() || null,
          backupType: String(row.backupType || "manual").trim() || "manual",
          timestamp: Number(row.timestamp || 0) || toMillisValue(row.createdAt) || 0,
          createdAt: toMillisValue(row.createdAt),
          recoveryMeta: {
            title: recoveryMeta.title || null,
            description: recoveryMeta.description || null,
            recordCount:
              Number(recoveryMeta.recordCount || 0) ||
              computeBackupRecordCount(row),
            collections: Array.isArray(recoveryMeta.collections)
              ? recoveryMeta.collections
              : [],
          },
          recordCount: computeBackupRecordCount(row),
        };
      });

      let schools = [];
      if (includeSchools) {
        const schoolRows = await fetchCollectionRows({
          collectionName: "schools",
          limitCount: 3000,
          orderField: "createdAt",
          selectFields: ["name"],
        });
        schools = schoolRows.map((row) => ({
          id: row.id,
          name: String(row.name || "Unnamed School").trim() || "Unnamed School",
        }));
      }

      const payload = {
        items,
        schools,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      };
      setCachedSuperAdminView(cacheKey, payload);
      return res.json({
        success: true,
        cached: false,
        ...payload,
      });
    } catch (error) {
      console.error("Backups page error:", error.message || error);
      return res.status(500).json({
        error: error.message || "Failed to load backups page",
      });
    }
  },
);

const normalizeSpecialPricingRequest = (value) => {
  if (!value || typeof value !== "object") return null;

  const enabled = Boolean(value.enabled);
  const rawAmount = Number(value.amount);
  const amount =
    Number.isFinite(rawAmount) && rawAmount > 0
      ? Number(rawAmount.toFixed(2))
      : null;
  const cycle = String(value.cycle || "")
    .trim()
    .toLowerCase();
  const note = String(value.note || "").trim().slice(0, 240);
  const validCycle = ["monthly", "termly", "yearly"].includes(cycle)
    ? cycle
    : null;

  if (!enabled && amount === null && !validCycle && !note) {
    return null;
  }

  return {
    enabled,
    amount,
    cycle: validCycle,
    note,
  };
};

/**
 * Create School
 * POST /api/superadmin/create-school
 */
app.post(
  "/api/superadmin/create-school",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    console.log("Received POST /api/superadmin/create-school");
    console.log("Caller (super_admin):", req.user.email);

    try {
      const {
        name,
        schoolAdminFullName,
        phone,
        address,
        logoUrl,
        plan,
        schoolType,
        cloneFromTemplate,
        templateType,
        templateSchoolId,
        planId,
        featurePlan,
        billingStartType,
        specialPricing,
      } = req.body;

      if (!name || typeof name !== "string" || name.trim().length === 0) {
        return res.status(400).json({
          error: "School name is required and must be a non-empty string",
        });
      }

      const validPlans = ["free", "trial", "monthly", "termly", "yearly"];
      if (!validPlans.includes(plan)) {
        return res.status(400).json({ error: "Invalid plan type" });
      }

      const validFeaturePlans = ["starter", "standard"];
      if (featurePlan && !validFeaturePlans.includes(featurePlan)) {
        return res.status(400).json({ error: "Invalid feature plan type" });
      }

      const normalizedSpecialPricing =
        normalizeSpecialPricingRequest(specialPricing);
      if (normalizedSpecialPricing?.enabled) {
        if (normalizedSpecialPricing.amount === null) {
          return res.status(400).json({
            error: "Special pricing amount must be greater than 0",
          });
        }
        if (!normalizedSpecialPricing.cycle) {
          return res.status(400).json({
            error: "Special pricing cycle must be monthly, termly, or yearly",
          });
        }
      }

      // Generate unique school code
      const baseCode = name
        .replace(/[^a-zA-Z0-9]/g, "")
        .toUpperCase()
        .substring(0, 6);
      let schoolCode = baseCode;
      let counter = 1;

      // Ensure unique code
      while (true) {
        const existingSchool = await admin
          .firestore()
          .collection("schools")
          .where("code", "==", schoolCode)
          .limit(1)
          .get();

        if (existingSchool.empty) break;
        schoolCode = `${baseCode}${counter}`;
        counter++;
        if (counter > 999) {
          schoolCode = `${baseCode}${Math.floor(Math.random() * 1000)}`;
        }
      }

      const schoolRef = admin.firestore().collection("schools").doc();
      const schoolId = schoolRef.id;

      const now = Date.now();
      const trialEndsAt = new Date(now + 30 * 24 * 60 * 60 * 1000);
      const trialVacationSettings = await readTrialVacationSettings();
      const postTrialPlan = ["monthly", "termly", "yearly"].includes(plan)
        ? plan
        : "monthly";

      const schoolData = {
        schoolId,
        name: name.trim(),
        schoolAdminFullName: schoolAdminFullName
          ? String(schoolAdminFullName).trim()
          : "",
        code: schoolCode,
        phone: phone ? phone.trim() : "",
        address: address ? address.trim() : "",
        logoUrl: logoUrl ? logoUrl.trim() : "",
        schoolType: schoolType ? String(schoolType).trim() : "Basic School",
        status: "trial_active",
        plan: "trial",
        planEndsAt: admin.firestore.Timestamp.fromDate(trialEndsAt),
        ...buildTrialVacationFields(trialVacationSettings, now),
        featurePlan: featurePlan || "starter",
        billing: {
          status: "trialing",
          postTrialPlan,
          startType:
            billingStartType === "mid_term" ? "mid_term" : "term_start",
          ...(normalizedSpecialPricing
            ? {
                specialPricing: {
                  enabled: normalizedSpecialPricing.enabled,
                  amount: normalizedSpecialPricing.amount,
                  cycle: normalizedSpecialPricing.cycle,
                  note: normalizedSpecialPricing.note,
                  createdAt: admin.firestore.FieldValue.serverTimestamp(),
                  createdBy: req.user.uid,
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                  updatedBy: req.user.uid,
                },
              }
            : {}),
        },
        subscription: planId ? { planId: String(planId) } : {},
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        createdBy: req.user.uid,
      };

      await schoolRef.set(schoolData);

      const shouldClone = Boolean(cloneFromTemplate);
      let clonedFrom = null;

      if (shouldClone) {
        const settingsRef = admin.firestore().collection("settings");
        const classSubjectsRef = admin.firestore().collection("class_subjects");
        const targetSettingsRef = settingsRef.doc(schoolId);

        const existingSettings = await targetSettingsRef.get();
        if (existingSettings.exists) {
          return res.status(409).json({
            error: "Settings already exist for this school; cloning skipped",
          });
        }

        let sourceSettings = null;
        let sourceLabel = null;

        if (templateType === "school" && templateSchoolId) {
          const sourceSettingsDoc = await settingsRef
            .doc(String(templateSchoolId))
            .get();
          if (!sourceSettingsDoc.exists) {
            return res
              .status(404)
              .json({ error: "Template school settings not found" });
          }
          sourceSettings = sourceSettingsDoc.data();
          sourceLabel = String(templateSchoolId);
        } else {
          const systemTemplateDoc = await settingsRef.doc("default").get();
          sourceSettings = systemTemplateDoc.exists
            ? systemTemplateDoc.data()
            : {
                academicYear: "",
                currentTerm: "Term 1",
                schoolReopenDate: "",
                vacationDate: "",
                nextTermBegins: "",
                termTransitionProcessed: false,
                headTeacherRemark:
                  "An outstanding performance. The school is proud of you.",
                termEndDate: "",
                holidayDates: [],
                gradingScale: { A: 80, B: 70, C: 60, D: 45 },
                positionRule: "total",
              };
          sourceLabel = "default";
        }

        const clonedSettings = {
          ...(sourceSettings || {}),
          schoolId,
          schoolName: name.trim(),
          address: address ? address.trim() : "",
          phone: phone ? phone.trim() : "",
          email: "",
          logoUrl: logoUrl ? logoUrl.trim() : "",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        };

        await targetSettingsRef.set(clonedSettings, { merge: true });

        if (templateType === "school" && templateSchoolId) {
          const sourceSubjectsSnap = await classSubjectsRef
            .where("schoolId", "==", String(templateSchoolId))
            .get();
          if (!sourceSubjectsSnap.empty) {
            const batch = admin.firestore().batch();
            sourceSubjectsSnap.docs.forEach((docSnap) => {
              const data = docSnap.data() || {};
              const classId = data.classId;
              if (!classId) return;
              batch.set(classSubjectsRef.doc(`${schoolId}_${classId}`), {
                schoolId,
                classId,
                subjects: Array.isArray(data.subjects) ? data.subjects : [],
              });
            });
            await batch.commit();
          }
        } else {
          const batch = admin.firestore().batch();
          Object.entries(DEFAULT_CLASS_SUBJECTS).forEach(
            ([classId, subjects]) => {
              batch.set(classSubjectsRef.doc(`${schoolId}_${classId}`), {
                schoolId,
                classId,
                subjects,
              });
            },
          );
          await batch.commit();
        }

        clonedFrom = sourceLabel;
      }

      if (planId) {
        const planDoc = await admin
          .firestore()
          .collection("plans")
          .doc(String(planId))
          .get();
        if (!planDoc.exists) {
          return res.status(400).json({ error: "Invalid planId" });
        }
        const planData = planDoc.data() || {};
        const maxStudents = Number(planData.maxStudents || 0);
        await schoolRef.set(
          {
            limits: { maxStudents },
          },
          { merge: true },
        );
      }

      await logActivity({
        eventType: "school_created",
        schoolId,
        actorUid: req.user.uid,
        actorRole: "super_admin",
        entityId: schoolId,
        meta: {
          name: name.trim(),
          plan,
          ...(normalizedSpecialPricing?.enabled
            ? {
                specialPricing: {
                  amount: normalizedSpecialPricing.amount,
                  cycle: normalizedSpecialPricing.cycle,
                },
              }
            : {}),
          ...(clonedFrom ? { clonedFrom } : {}),
        },
      });

      if (clonedFrom) {
        await logActivity({
          eventType: "school_settings_cloned",
          schoolId,
          actorUid: req.user.uid,
          actorRole: "super_admin",
          entityId: schoolId,
          meta: { templateId: clonedFrom },
        });
      }

      console.log(`School created successfully: ${schoolId}`);
      clearSuperAdminViewCache();
      return res.json({
        success: true,
        schoolId,
        code: schoolCode,
        ...(clonedFrom ? { clonedFrom } : {}),
        message: "School created successfully",
      });
    } catch (error) {
      console.error("Error creating school:", error.message);
      return res.status(500).json({
        error: error.message || "Failed to create school",
      });
    }
  },
);

/**
 * Log security login events
 * POST /api/security/log-login
 */
app.post("/api/security/log-login", authLimiter, createSecurityLoginLogHandler(admin));

/**
 * Create or update a plan
 * POST /api/superadmin/upsert-plan
 */
app.post(
  "/api/superadmin/upsert-plan",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const { id, name, maxStudents } = req.body || {};
      if (!id || !name || typeof maxStudents !== "number") {
        return res
          .status(400)
          .json({ error: "id, name, and maxStudents are required" });
      }

      await admin
        .firestore()
        .collection("plans")
        .doc(String(id))
        .set(
          {
            name: String(name).trim(),
            maxStudents: Number(maxStudents),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true },
        );

      clearSuperAdminViewCache();
      return res.json({
        success: true,
        id: String(id),
        message: "Plan saved successfully",
      });
    } catch (error) {
      console.error("Error saving plan:", error.message || error);
      return res.status(500).json({
        error: error.message || "Failed to save plan",
      });
    }
  },
);

/**
 * Update school plan assignment
 * POST /api/superadmin/update-school-plan
 */
app.post(
  "/api/superadmin/update-school-plan",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const { schoolId, planId } = req.body || {};
      if (!schoolId || !planId) {
        return res
          .status(400)
          .json({ error: "schoolId and planId are required" });
      }

      const planDoc = await admin
        .firestore()
        .collection("plans")
        .doc(String(planId))
        .get();

      if (!planDoc.exists) {
        return res.status(400).json({ error: "Invalid planId" });
      }

      const planData = planDoc.data() || {};
      const maxStudents = Number(planData.maxStudents || 0);

      await admin
        .firestore()
        .collection("schools")
        .doc(String(schoolId))
        .set(
          {
            subscription: { planId: String(planId) },
            limits: { maxStudents },
          },
          { merge: true },
        );

      clearSuperAdminViewCache();
      return res.json({
        success: true,
        message: "School plan updated successfully",
      });
    } catch (error) {
      console.error("Error updating school plan:", error.message || error);
      return res.status(500).json({
        error: error.message || "Failed to update school plan",
      });
    }
  },
);

/**
 * Create School Admin
 * POST /api/superadmin/create-school-admin
 */
app.post(
  "/api/superadmin/create-school-admin",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    console.log("Received POST /api/superadmin/create-school-admin");
    console.log("Caller (super_admin):", req.user.email);

    try {
      const { schoolId, fullName, email, password } = req.body;

      // Validate input
      if (!schoolId || !fullName || !email) {
        return res.status(400).json({
          error: "Missing required fields: schoolId, fullName, email",
        });
      }

      const schoolDoc = await admin
        .firestore()
        .collection("schools")
        .doc(schoolId.trim())
        .get();

      if (!schoolDoc.exists) {
        return res.status(404).json({ error: "School not found" });
      }

      if (schoolDoc.data().status !== "active") {
        return res
          .status(400)
          .json({ error: "Cannot create admin for inactive school" });
      }

      // Check if email already exists
      try {
        await admin.auth().getUserByEmail(email);
        return res
          .status(400)
          .json({ error: "A user with this email already exists" });
      } catch (error) {
        if (error.code !== "auth/user-not-found") {
          throw error;
        }
      }

      // Determine password
      const authPassword = password
        ? password
        : Math.random().toString(36).slice(-12) + "Aa1!";

      if (password && password.length < 6) {
        return res
          .status(400)
          .json({ error: "Password must be at least 6 characters long" });
      }

      // Create Auth user
      const userRecord = await admin.auth().createUser({
        email: email.trim(),
        password: authPassword,
        displayName: fullName.trim(),
      });

      console.log("Auth user created for school admin, uid:", userRecord.uid);

      // Create Firestore document
      const userData = {
        fullName: fullName.trim(),
        email: email.trim(),
        role: "school_admin",
        schoolId: schoolId.trim(),
        status: "active",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      await admin
        .firestore()
        .collection("users")
        .doc(userRecord.uid)
        .set(userData);

      console.log("Firestore profile created for school admin");

      await logActivity({
        eventType: "school_admin_created",
        schoolId: schoolId.trim(),
        actorUid: req.user.uid,
        actorRole: "super_admin",
        entityId: userRecord.uid,
        meta: { email: email.trim(), fullName: fullName.trim() },
      });

      // Generate password reset link when password not provided
      const resetLink = password
        ? null
        : await admin.auth().generatePasswordResetLink(email);

      clearSuperAdminViewCache();
      return res.json({
        success: true,
        uid: userRecord.uid,
        email: userRecord.email,
        ...(resetLink && { resetLink }),
        message: "School admin created successfully",
      });
    } catch (error) {
      console.error("Error creating school admin:", error.message);
      return res.status(500).json({
        error: error.message || "Failed to create school admin",
      });
    }
  },
);

/**
 * Super Admin AI chat (read + propose actions)
 * POST /api/superadmin/ai-chat
 */
const buildLightweightAiContext = () => ({
  generatedAt: Date.now(),
  totals: {},
  schools: [],
  users: [],
  schoolAdmins: [],
  plans: [],
  recentActivity: [],
  payments: [],
  broadcasts: [],
  backups: [],
  securityLoginLogs: [],
  suspiciousEvents: [],
  auditLogs: [],
  usersByRole: {},
  systemHealth: {
    activeRequests: ACTIVE_REQUESTS,
    retainedPoints: REQUEST_METRICS.length,
    last1m: summarizeRequestWindow(
      REQUEST_METRICS.filter(
        (entry) => entry.timestampMs >= Date.now() - 60 * 1000,
      ),
      60 * 1000,
    ),
    last5m: summarizeRequestWindow(
      REQUEST_METRICS.filter(
        (entry) => entry.timestampMs >= Date.now() - 5 * 60 * 1000,
      ),
      5 * 60 * 1000,
    ),
    topSlowRoutes: [],
    problemRoutes: [],
  },
});

const withAiContextDeadline = async (contextPromise, timeoutMs = 7000) => {
  let timeoutId;
  try {
    return await Promise.race([
      contextPromise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error("AI data context timed out")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
};

app.post(
  "/api/superadmin/ai-chat",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    const responseStart = Date.now();
    try {
      const { messages } = req.body;
      if (!Array.isArray(messages) || messages.length === 0) {
        return res.status(400).json({ error: "messages array is required" });
      }

      const latestUserMessage = [...messages]
        .reverse()
        .find((message) => message?.role === "user")?.content;
      const latestPrompt = String(latestUserMessage || "");
      const promptIntent = detectAiPromptIntents(latestPrompt);
      const nvidiaAiEnabled = isAiProviderConfigured() && SUPERADMIN_AI_MODE !== "local_only";
      const nvidiaAiPreferred =
        nvidiaAiEnabled && SUPERADMIN_AI_MODE !== "local_first";
      const needsSchoolContext =
        promptIntent.asksSchoolsData ||
        promptIntent.wantsSummary ||
        promptIntent.wantsCreateSchool ||
        promptIntent.wantsSchoolAdminAction ||
        promptIntent.wantsSchoolStatusChange ||
        promptIntent.wantsSchoolPlanChange ||
        promptIntent.wantsSchoolFeaturePlanChange ||
        promptIntent.wantsSubscriptionPlanAssign ||
        promptIntent.asksBroadcasts;
      const needsUserContext =
        promptIntent.asksUsers ||
        promptIntent.wantsSummary ||
        promptIntent.wantsSchoolAdminAction ||
        promptIntent.wantsResetPassword ||
        promptIntent.wantsSchoolAdminEmailChange;
      const needsSecurityContext =
        promptIntent.asksSecurity && !promptIntent.asksPlatformKnowledge;
      const needsPrivatePlatformData =
        needsSchoolContext ||
        needsUserContext ||
        needsSecurityContext ||
        promptIntent.asksFinance ||
        promptIntent.asksPlans ||
        promptIntent.asksBackups ||
        promptIntent.asksBroadcasts ||
        promptIntent.wantsPlanConfigAction ||
        promptIntent.wantsSubscriptionPlanAssign;
      const shouldSkipContext =
        promptIntent.isSmallTalk ||
        promptIntent.asksCapabilities ||
        promptIntent.asksPlatformKnowledge ||
        !needsPrivatePlatformData;

      let dataContext = buildLightweightAiContext();
      let contextFallbackReason = null;
      if (!shouldSkipContext) {
        try {
          dataContext = await withAiContextDeadline(
            buildAiDataContext({
            includeSchools: needsSchoolContext,
            includeActivity: false,
            includeSchoolAdmins: needsUserContext,
            includeUsers: needsUserContext,
            includePlans:
              promptIntent.asksPlans ||
              promptIntent.wantsSummary ||
              promptIntent.wantsPlanConfigAction ||
              promptIntent.wantsSubscriptionPlanAssign,
            includePayments: promptIntent.asksFinance,
            includeBroadcasts: promptIntent.asksBroadcasts,
            includeBackups: promptIntent.asksBackups,
            includeSecurityLogs: needsSecurityContext,
            includeSuspiciousEvents: needsSecurityContext,
            includeAuditLogs: needsSecurityContext,
            schoolsLimit: 140,
            schoolAdminsLimit: 140,
            usersLimit: 240,
            plansLimit: 80,
            paymentsLimit: 240,
            broadcastsLimit: 80,
            backupsLimit: 100,
            securityLogsLimit: 140,
            suspiciousEventsLimit: 100,
            auditLogsLimit: 120,
            forceRefresh: promptIntent.asksFreshData,
            }),
          );
        } catch (contextError) {
          contextFallbackReason = String(
            contextError?.message || "Platform data context unavailable",
          );
          console.warn(
            "AI data context unavailable, continuing without private data:",
            contextFallbackReason,
          );
        }
      }
      const localParsed =
        contextFallbackReason && needsPrivatePlatformData
          ? {
              reply:
                "I could not load the current platform records quickly enough to answer accurately. I will not guess or present empty totals as real data. Please try the question again in a moment.",
              action: null,
            }
          : buildLocalAiResponse({
              messages,
              dataContext,
            });
      let parsed = localParsed;
      let aiMode = "local";
      let aiFallbackReason = null;
      const hasTrustedLocalKnowledge =
        promptIntent.asksPlatformKnowledge &&
        !isGenericLocalFallbackReply(localParsed?.reply);
      const shouldTryNvidia =
        nvidiaAiEnabled &&
        !promptIntent.isSmallTalk &&
        !promptIntent.asksCapabilities &&
        !hasTrustedLocalKnowledge;
      const promptLooksActionOrComplex =
        /\b(create|add|new|update|change|switch|move|set|reset|activate|deactivate|enable|disable|suspend|delete|remove|assign|apply|provision|publish|broadcast|announcement|compare|analyze|why|which|best|worst|top|recent)\b/i.test(
          latestPrompt,
        );
      const shouldUseNvidia =
        shouldTryNvidia &&
        (nvidiaAiPreferred ||
          isGenericLocalFallbackReply(localParsed?.reply) ||
          (!localParsed?.action && promptLooksActionOrComplex));

      if (shouldUseNvidia) {
        try {
          const parsedNvidia = await callSuperAdminNvidia({
            messages,
            dataContext,
            actorUid: req.user.uid,
          });
          if (parsedNvidia?.reply) {
            const nvidiaReply = String(parsedNvidia.reply || "").trim();
            const shouldMergeLocalAction =
              !parsedNvidia.action && Boolean(localParsed?.action);
            parsed = shouldMergeLocalAction
              ? {
                  reply: /\bconfirm\b/i.test(nvidiaReply)
                    ? nvidiaReply
                    : `${nvidiaReply}${/[.!?]$/.test(nvidiaReply) ? "" : "."} I also prepared the matching action. Confirm when ready.`,
                  action: localParsed.action,
                }
              : parsedNvidia;
            aiMode = "deepseek";
          }
        } catch (nvidiaError) {
          const nvidiaErrorMessage = String(
            nvidiaError?.message || nvidiaError || "",
          );
          if (/quota|resource exhausted|429/i.test(nvidiaErrorMessage)) {
            aiFallbackReason = "AI quota is temporarily unavailable";
          } else if (/timed out|abort|timeout/i.test(nvidiaErrorMessage)) {
            aiFallbackReason = "AI request timed out";
          } else if (/api key|unauthorized|permission|401|403/i.test(nvidiaErrorMessage)) {
            aiFallbackReason = "AI authentication failed";
          } else if (/not found|404|model/i.test(nvidiaErrorMessage)) {
            aiFallbackReason = "AI model is unavailable";
          } else {
            aiFallbackReason = "AI request failed";
          }
          logAiError("SuperAdminAI", nvidiaError);
          if (
            !localParsed?.reply ||
            isGenericLocalFallbackReply(localParsed?.reply)
          ) {
            parsed = {
              reply: `${aiFallbackReason}. I am running in Limited mode, so I can still answer supported platform snapshots and prepare safe owner actions, but broad personal-AI questions need the AI provider to be available.`,
              action: null,
            };
          } else {
            parsed = localParsed;
          }
        }
      } else if (!parsed?.reply) {
        parsed = {
          reply:
            "I didn't fully catch that. Please rephrase with one clear goal.",
          action: null,
        };
      }

      const responseMs = Date.now() - responseStart;
      const fallbackUsed =
        nvidiaAiEnabled && shouldUseNvidia && aiMode !== "deepseek";
      const limitedMode =
        aiMode === "local" &&
        !hasTrustedLocalKnowledge &&
        !promptIntent.isSmallTalk &&
        !promptIntent.asksCapabilities;

      void logActivity({
        eventType: "superadmin_ai_chat",
        schoolId: null,
        actorUid: req.user.uid,
        actorRole: "super_admin",
        entityId: null,
        meta: {
          promptCount: messages.length,
          actionType: parsed?.action?.type || null,
          mode: aiMode,
          responseMs,
          contextFallbackReason,
        },
      });

      void recordAiTelemetry({
        type: "chat",
        actorUid: req.user.uid,
        mode: aiMode,
        responseMs,
        fallbackUsed,
        actionSuggested: Boolean(parsed?.action?.type),
      });

      return res.json({
        reply: parsed.reply || "",
        action: parsed.action || null,
        mode: aiMode,
        limitedMode,
        dataAsOf: dataContext?.generatedAt || null,
        responseMs,
        contextWarning: contextFallbackReason,
      });
    } catch (error) {
      console.error("AI chat error:", error.message || error);
      void recordAiTelemetry({
        type: "chat",
        actorUid: req.user?.uid || null,
        mode: "error",
        responseMs: Date.now() - responseStart,
        fallbackUsed: false,
        actionSuggested: false,
        success: false,
        error: String(error?.message || error),
      });
      return res.status(500).json({ error: error.message || "AI chat failed" });
    }
  },
);

/**
 * Super Admin AI action validator
 * POST /api/superadmin/ai-action-validate
 */
app.post(
  "/api/superadmin/ai-action-validate",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const { action } = req.body || {};
      if (!action || !action.type) {
        return res.status(400).json({ error: "action.type is required" });
      }

      const validation = validateAiActionPayload(action);
      return res.json(validation);
    } catch (error) {
      console.error("AI action validation error:", error.message || error);
      return res
        .status(500)
        .json({ error: error.message || "AI action validation failed" });
    }
  },
);

/**
 * Super Admin AI action confirmation executor
 * POST /api/superadmin/ai-action
 */
app.post(
  "/api/superadmin/ai-action",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    const actionStart = Date.now();
    try {
      const { action } = req.body || {};
      if (!action || !action.type) {
        return res.status(400).json({ error: "action.type is required" });
      }
      const validation = validateAiActionPayload(action);
      if (!validation.valid) {
        return res.status(400).json({
          error: `Action is missing required fields: ${validation.missingFields.join(", ")}`,
          validation,
        });
      }

      const payload = validation.payload || {};
      let actionResult = null;
      let entityId = null;
      let schoolId = null;
      let actionType = validation.type;

      switch (actionType) {
        case "create_school": {
          const { name, phone, address, logoUrl, plan, featurePlan, billingStartType } =
            payload;
          const baseCode = name
            .replace(/[^a-zA-Z0-9]/g, "")
            .toUpperCase()
            .substring(0, 6);
          let schoolCode = baseCode;
          let counter = 1;

          while (true) {
            const existingSchool = await admin
              .firestore()
              .collection("schools")
              .where("code", "==", schoolCode)
              .limit(1)
              .get();

            if (existingSchool.empty) break;
            schoolCode = `${baseCode}${counter}`;
            counter += 1;
            if (counter > 999) {
              schoolCode = `${baseCode}${Math.floor(Math.random() * 1000)}`;
            }
          }

          const schoolRef = admin.firestore().collection("schools").doc();
          schoolId = schoolRef.id;
          entityId = schoolId;

          const now = Date.now();
          const trialEndsAt = new Date(now + 30 * 24 * 60 * 60 * 1000);
          const trialVacationSettings = await readTrialVacationSettings();
          const postTrialPlan = ["monthly", "termly", "yearly"].includes(plan)
            ? plan
            : "monthly";

          await schoolRef.set({
            schoolId,
            name: name.trim(),
            code: schoolCode,
            phone: phone ? phone.trim() : "",
            address: address ? address.trim() : "",
            logoUrl: logoUrl ? logoUrl.trim() : "",
            status: "trial_active",
            plan: "trial",
            planEndsAt: admin.firestore.Timestamp.fromDate(trialEndsAt),
            ...buildTrialVacationFields(trialVacationSettings, now),
        featurePlan: featurePlan || "standard",
            billing: {
              status: "trialing",
              postTrialPlan,
              startType:
                billingStartType === "mid_term" ? "mid_term" : "term_start",
            },
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            createdBy: req.user.uid,
          });

          await logActivity({
            eventType: "school_created",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId: schoolId,
            meta: { name: name.trim(), plan },
          });

          actionResult = {
            schoolId,
            code: schoolCode,
            message: "School created successfully",
          };
          break;
        }
        case "create_school_admin": {
          const { schoolId: targetSchoolId, fullName, email, password } = payload;
          const schoolDoc = await admin
            .firestore()
            .collection("schools")
            .doc(targetSchoolId.trim())
            .get();

          if (!schoolDoc.exists) {
            return res.status(404).json({ error: "School not found" });
          }

          if (schoolDoc.data().status !== "active") {
            return res
              .status(400)
              .json({ error: "Cannot create admin for inactive school" });
          }

          try {
            await admin.auth().getUserByEmail(email);
            return res
              .status(400)
              .json({ error: "A user with this email already exists" });
          } catch (error) {
            if (error.code !== "auth/user-not-found") {
              throw error;
            }
          }

          const authPassword = password
            ? password
            : `${Math.random().toString(36).slice(-8)}Aa1!`;

          const userRecord = await admin.auth().createUser({
            email: email.trim(),
            password: authPassword,
            displayName: fullName.trim(),
          });

          await admin
            .firestore()
            .collection("users")
            .doc(userRecord.uid)
            .set({
              fullName: fullName.trim(),
              email: email.trim(),
              role: "school_admin",
              schoolId: targetSchoolId.trim(),
              status: "active",
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
            });

          schoolId = targetSchoolId.trim();
          entityId = userRecord.uid;

          await logActivity({
            eventType: "school_admin_created",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId: userRecord.uid,
            meta: { email: email.trim(), fullName: fullName.trim() },
          });

          actionResult = {
            uid: userRecord.uid,
            email: email.trim(),
            message: "School admin created successfully",
          };
          break;
        }
        case "update_school_admin_email": {
          const { adminUid, newEmail, fullName } = payload;
          const trimmedEmail = trimToString(newEmail, 120).toLowerCase();
          const trimmedFullName = trimToString(fullName, 120);

          const userRecord = await admin.auth().getUser(adminUid);
          if (!userRecord) {
            return res.status(404).json({ error: "Admin user not found" });
          }

          if (userRecord.email && userRecord.email !== trimmedEmail) {
            try {
              const existingUser = await admin.auth().getUserByEmail(trimmedEmail);
              if (existingUser.uid !== adminUid) {
                return res
                  .status(400)
                  .json({ error: "A user with this email already exists" });
              }
            } catch (error) {
              if (error.code !== "auth/user-not-found") {
                throw error;
              }
            }
          }

          const userRef = admin.firestore().collection("users").doc(adminUid);
          const userDoc = await userRef.get();
          if (!userDoc.exists) {
            return res.status(404).json({ error: "Admin profile not found" });
          }
          const userData = userDoc.data() || {};
          if (trimToString(userData.role, 32) !== "school_admin") {
            return res
              .status(400)
              .json({ error: "Target user is not a school admin" });
          }

          const previousEmail = trimToString(
            userRecord.email || userData.email,
            120,
          ).toLowerCase();
          const previousFullName = trimToString(
            userData.fullName || userRecord.displayName,
            120,
          );

          await admin.auth().updateUser(adminUid, {
            email: trimmedEmail,
            ...(trimmedFullName ? { displayName: trimmedFullName } : {}),
          });

          await userRef.set(
            {
              email: trimmedEmail,
              ...(trimmedFullName ? { fullName: trimmedFullName } : {}),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          );

          schoolId = trimToString(userData.schoolId, 80) || null;
          entityId = adminUid;

          await logActivity({
            eventType: "school_admin_email_updated",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId: adminUid,
            meta: {
              previousEmail,
              newEmail: trimmedEmail,
            },
          });

          actionResult = {
            adminUid,
            previousEmail,
            newEmail: trimmedEmail,
            previousFullName: previousFullName || null,
            fullName: trimmedFullName || previousFullName || null,
            message: "Admin email updated successfully",
          };
          break;
        }
        case "reset_school_admin_password": {
          const { adminUid } = payload;
          const userRecord = await admin.auth().getUser(adminUid);
          if (!userRecord.email) {
            return res.status(400).json({ error: "Admin email not found" });
          }

          const resetLink = await admin
            .auth()
            .generatePasswordResetLink(userRecord.email);

          entityId = adminUid;
          schoolId = null;

          await logActivity({
            eventType: "school_admin_password_reset",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId: adminUid,
            meta: { email: userRecord.email },
          });

          actionResult = {
            email: userRecord.email,
            resetLink,
            message: "Password reset link generated successfully",
          };
          break;
        }
        case "provision_user": {
          const { uid, role, schoolId: targetSchoolId, fullName, email } = payload;
          try {
            await admin.auth().getUser(uid);
          } catch (error) {
            return res.status(404).json({
              error: "User not found in Firebase Auth",
            });
          }

          const existingDoc = await admin
            .firestore()
            .collection("users")
            .doc(uid)
            .get();

          if (existingDoc.exists) {
            return res.status(400).json({
              error: "User profile already exists in Firestore",
            });
          }

          await admin.firestore().collection("users").doc(uid).set({
            fullName: fullName.trim(),
            email: email.trim(),
            role: role.trim(),
            ...(targetSchoolId && { schoolId: targetSchoolId.trim() }),
            status: "active",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          schoolId = targetSchoolId || null;
          entityId = uid;

          await logActivity({
            eventType: "user_provisioned",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId: uid,
            meta: { role, email: email.trim(), fullName: fullName.trim() },
          });

          actionResult = {
            uid,
            message: "User profile provisioned successfully",
          };
          break;
        }
        case "set_school_status": {
          const { schoolId: targetSchoolId, status } = payload;
          const schoolRef = admin
            .firestore()
            .collection("schools")
            .doc(targetSchoolId.trim());
          const schoolDoc = await schoolRef.get();
          if (!schoolDoc.exists) {
            return res.status(404).json({ error: "School not found" });
          }

          const schoolData = schoolDoc.data() || {};
          const previousStatus = trimToString(schoolData.status || "active", 24);
          await schoolRef.set(
            {
              status,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          );

          schoolId = targetSchoolId.trim();
          entityId = schoolId;

          await logActivity({
            eventType: "school_status_updated",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId: schoolId,
            meta: { previousStatus, status },
          });

          actionResult = {
            schoolId,
            previousStatus,
            status,
            message: `School status updated to ${status}`,
          };
          break;
        }
        case "set_school_plan": {
          const { schoolId: targetSchoolId, plan } = payload;
          const schoolRef = admin
            .firestore()
            .collection("schools")
            .doc(targetSchoolId.trim());
          const schoolDoc = await schoolRef.get();
          if (!schoolDoc.exists) {
            return res.status(404).json({ error: "School not found" });
          }

          const schoolData = schoolDoc.data() || {};
          const previousPlan = trimToString(schoolData.plan || "trial", 24);
          await schoolRef.set(
            {
              plan,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          );

          schoolId = targetSchoolId.trim();
          entityId = schoolId;

          await logActivity({
            eventType: "school_plan_updated",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId: schoolId,
            meta: { previousPlan, plan },
          });

          actionResult = {
            schoolId,
            previousPlan,
            plan,
            message: `School plan updated to ${plan}`,
          };
          break;
        }
        case "set_school_feature_plan": {
          const { schoolId: targetSchoolId, featurePlan } = payload;
          const schoolRef = admin
            .firestore()
            .collection("schools")
            .doc(targetSchoolId.trim());
          const schoolDoc = await schoolRef.get();
          if (!schoolDoc.exists) {
            return res.status(404).json({ error: "School not found" });
          }

          const schoolData = schoolDoc.data() || {};
          const previousFeaturePlan = trimToString(
            schoolData.featurePlan || "starter",
            24,
          );
          await schoolRef.set(
            {
              featurePlan,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          );

          schoolId = targetSchoolId.trim();
          entityId = schoolId;

          await logActivity({
            eventType: "school_feature_plan_updated",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId: schoolId,
            meta: { previousFeaturePlan, featurePlan },
          });

          actionResult = {
            schoolId,
            previousFeaturePlan,
            featurePlan,
            message: `School feature plan updated to ${featurePlan}`,
          };
          break;
        }
        case "upsert_plan": {
          const { id, name, maxStudents } = payload;
          const planId = trimToString(id, 80).toLowerCase();
          const planName = trimToString(name, 120);
          const max = Math.max(0, Math.floor(Number(maxStudents) || 0));
          const planRef = admin.firestore().collection("plans").doc(planId);
          const existingPlanDoc = await planRef.get();
          const previousPlan = existingPlanDoc.exists
            ? { id: planId, ...(existingPlanDoc.data() || {}) }
            : null;

          const nextPlanData = {
            name: planName,
            maxStudents: max,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            ...(existingPlanDoc.exists
              ? {}
              : { createdAt: admin.firestore.FieldValue.serverTimestamp() }),
          };
          await planRef.set(nextPlanData, { merge: true });

          entityId = planId;
          schoolId = null;

          await logActivity({
            eventType: "plan_upserted",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId: planId,
            meta: {
              previousName: previousPlan?.name || null,
              previousMaxStudents: Number(previousPlan?.maxStudents || 0),
              name: planName,
              maxStudents: max,
            },
          });

          actionResult = {
            id: planId,
            previousPlan,
            plan: {
              id: planId,
              name: planName,
              maxStudents: max,
            },
            message: "Plan saved successfully",
          };
          break;
        }
        case "delete_plan": {
          const { id } = payload;
          const planId = trimToString(id, 80).toLowerCase();
          const planRef = admin.firestore().collection("plans").doc(planId);
          const planDoc = await planRef.get();
          if (!planDoc.exists) {
            return res.status(404).json({ error: "Plan not found" });
          }

          const assignedSchools = await admin
            .firestore()
            .collection("schools")
            .where("subscription.planId", "==", planId)
            .limit(10)
            .get();

          if (!assignedSchools.empty) {
            const sampleSchoolNames = assignedSchools.docs
              .slice(0, 3)
              .map((docSnap) => trimToString(docSnap.data()?.name, 80))
              .filter(Boolean)
              .join(", ");
            return res.status(400).json({
              error: `Cannot delete plan because it is assigned to ${assignedSchools.size} school(s)${sampleSchoolNames ? `: ${sampleSchoolNames}` : ""}`,
            });
          }

          const deletedPlan = { id: planId, ...(planDoc.data() || {}) };
          await planRef.delete();

          entityId = planId;
          schoolId = null;

          await logActivity({
            eventType: "plan_deleted",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId: planId,
            meta: {
              name: deletedPlan?.name || null,
              maxStudents: Number(deletedPlan?.maxStudents || 0),
            },
          });

          actionResult = {
            id: planId,
            deletedPlan,
            message: "Plan deleted successfully",
          };
          break;
        }
        case "assign_school_subscription_plan": {
          const { schoolId: targetSchoolId, planId } = payload;
          const schoolRef = admin
            .firestore()
            .collection("schools")
            .doc(targetSchoolId.trim());
          const schoolDoc = await schoolRef.get();
          if (!schoolDoc.exists) {
            return res.status(404).json({ error: "School not found" });
          }

          const planDoc = await admin
            .firestore()
            .collection("plans")
            .doc(trimToString(planId, 80).toLowerCase())
            .get();
          if (!planDoc.exists) {
            return res.status(404).json({ error: "Plan not found" });
          }

          const planData = planDoc.data() || {};
          const schoolData = schoolDoc.data() || {};
          const previousPlanId = trimToString(
            schoolData?.subscription?.planId,
            80,
          );
          const previousMaxStudents = Number(
            schoolData?.limits?.maxStudents || 0,
          );
          const nextPlanId = trimToString(planDoc.id, 80);
          const maxStudents = Number(planData.maxStudents || 0);

          await schoolRef.set(
            {
              subscription: { planId: nextPlanId },
              limits: { maxStudents },
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          );

          schoolId = targetSchoolId.trim();
          entityId = schoolId;

          await logActivity({
            eventType: "school_subscription_plan_assigned",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId: schoolId,
            meta: {
              previousPlanId: previousPlanId || null,
              planId: nextPlanId,
              maxStudents,
            },
          });

          actionResult = {
            schoolId,
            previousPlanId: previousPlanId || null,
            planId: nextPlanId,
            previousMaxStudents,
            maxStudents,
            message: "Configured plan assigned successfully",
          };
          break;
        }
        case "create_platform_broadcast": {
          const {
            title,
            message,
            type,
            priority,
            targetType,
            targetSchoolIds = [],
            publishNow = true,
            publishAt = null,
            expiresAt = null,
          } = payload;
          const broadcastRef = admin
            .firestore()
            .collection("platformBroadcasts")
            .doc();
          const now = Date.now();
          const scheduledPublishAt = publishNow
            ? now
            : Number(publishAt || 0) || null;
          const status = publishNow
            ? "PUBLISHED"
            : scheduledPublishAt
              ? "SCHEDULED"
              : "DRAFT";

          await broadcastRef.set({
            title: trimToString(title, 120),
            message: trimToString(message, 2000),
            type: trimToString(type || "GENERAL", 40).toUpperCase(),
            priority: trimToString(priority || "NORMAL", 40).toUpperCase(),
            targetType: trimToString(targetType || "ALL", 40).toUpperCase(),
            targetSchoolIds:
              targetType === "SCHOOLS" && Array.isArray(targetSchoolIds)
                ? targetSchoolIds
                    .map((value) => trimToString(value, 80))
                    .filter(Boolean)
                : [],
            createdAt: now,
            createdBy: req.user.uid,
            publishAt: scheduledPublishAt,
            expiresAt: Number(expiresAt || 0) || null,
            status,
          });

          entityId = broadcastRef.id;
          schoolId =
            targetType === "SCHOOLS" && Array.isArray(targetSchoolIds)
              ? trimToString(targetSchoolIds[0], 80) || null
              : null;

          await logActivity({
            eventType: "platform_broadcast_created",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "super_admin",
            entityId,
            meta: {
              title: trimToString(title, 120),
              type: trimToString(type || "GENERAL", 40).toUpperCase(),
              priority: trimToString(priority || "NORMAL", 40).toUpperCase(),
              status,
              targetType: trimToString(targetType || "ALL", 40).toUpperCase(),
            },
          });

          actionResult = {
            broadcastId: broadcastRef.id,
            title: trimToString(title, 120),
            status,
            targetType: trimToString(targetType || "ALL", 40).toUpperCase(),
            publishAt: scheduledPublishAt,
            expiresAt: Number(expiresAt || 0) || null,
            message: "Platform broadcast created successfully",
          };
          break;
        }
        default: {
          return res.status(400).json({ error: "Unknown action type" });
        }
      }

      await logActivity({
        eventType: "superadmin_ai_action_confirmed",
        schoolId,
        actorUid: req.user.uid,
        actorRole: "super_admin",
        entityId,
        meta: { actionType },
      });

      const undo = await createAiActionAudit({
        actorUid: req.user.uid,
        actionType,
        description: validation.description,
        payload,
        result: actionResult,
        entityId,
        schoolId,
        canUndo: validation.canUndo,
      });
      clearSuperAdminViewCache();

      void recordAiTelemetry({
        type: "action_confirm",
        actorUid: req.user.uid,
        actionType,
        success: true,
        responseMs: Date.now() - actionStart,
      });

      return res.json({
        success: true,
        actionType,
        result: actionResult,
        undo: undo || null,
      });
    } catch (error) {
      console.error("AI action error:", error.message || error);
      void recordAiTelemetry({
        type: "action_confirm",
        actorUid: req.user?.uid || null,
        actionType: String(req.body?.action?.type || ""),
        success: false,
        responseMs: Date.now() - actionStart,
        error: String(error?.message || error),
      });
      return res
        .status(500)
        .json({ error: error.message || "AI action failed" });
    }
  },
);

/**
 * Super Admin AI undo action
 * POST /api/superadmin/ai-action-undo
 */
app.post(
  "/api/superadmin/ai-action-undo",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    const undoStart = Date.now();
    try {
      const undoToken = trimToString(req.body?.undoToken, 160);
      if (!undoToken) {
        return res.status(400).json({ error: "undoToken is required" });
      }

      const historySnap = await admin
        .firestore()
        .collection("ai_action_history")
        .where("undoToken", "==", undoToken)
        .limit(1)
        .get();

      if (historySnap.empty) {
        return res.status(404).json({ error: "Undo token not found" });
      }

      const historyDoc = historySnap.docs[0];
      const history = historyDoc.data() || {};
      if (!history.canUndo) {
        return res.status(400).json({ error: "This action cannot be undone" });
      }
      if (history.undoneAt) {
        return res.status(409).json({ error: "This action was already undone" });
      }
      if (history.undoBefore && Date.now() > Number(history.undoBefore)) {
        return res
          .status(410)
          .json({ error: "Undo window has expired for this action" });
      }

      const actionType = trimToString(history.actionType, 80);
      const result = history.result || {};
      const payload = history.payload || {};

      switch (actionType) {
        case "create_school": {
          const schoolId = trimToString(result.schoolId || payload.schoolId, 80);
          if (schoolId) {
            await admin.firestore().collection("schools").doc(schoolId).delete();
          }
          break;
        }
        case "create_school_admin": {
          const adminUid = trimToString(result.uid || payload.adminUid, 120);
          if (!adminUid) {
            return res
              .status(400)
              .json({ error: "Missing admin UID for undo operation" });
          }
          await admin.auth().updateUser(adminUid, { disabled: true });
          await admin.firestore().collection("users").doc(adminUid).delete();
          break;
        }
        case "update_school_admin_email": {
          const adminUid = trimToString(result.adminUid || payload.adminUid, 120);
          const previousEmail = trimToString(
            result.previousEmail || payload.previousEmail,
            120,
          ).toLowerCase();
          const previousFullName = trimToString(result.previousFullName, 120);
          if (!adminUid || !previousEmail) {
            return res.status(400).json({
              error: "Missing adminUid or previousEmail for undo operation",
            });
          }
          await admin.auth().updateUser(adminUid, {
            email: previousEmail,
            ...(previousFullName ? { displayName: previousFullName } : {}),
          });
          await admin
            .firestore()
            .collection("users")
            .doc(adminUid)
            .set(
              {
                email: previousEmail,
                ...(previousFullName ? { fullName: previousFullName } : {}),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          break;
        }
        case "provision_user": {
          const uid = trimToString(result.uid || payload.uid, 120);
          if (!uid) {
            return res
              .status(400)
              .json({ error: "Missing UID for undo operation" });
          }
          await admin.firestore().collection("users").doc(uid).delete();
          break;
        }
        case "set_school_status": {
          const schoolId = trimToString(result.schoolId || payload.schoolId, 80);
          const previousStatus = trimToString(result.previousStatus, 24);
          if (!schoolId || !previousStatus) {
            return res.status(400).json({
              error: "Missing schoolId or previousStatus for undo operation",
            });
          }
          await admin
            .firestore()
            .collection("schools")
            .doc(schoolId)
            .set(
              {
                status: previousStatus,
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          break;
        }
        case "set_school_plan": {
          const schoolId = trimToString(result.schoolId || payload.schoolId, 80);
          const previousPlan = trimToString(result.previousPlan, 24);
          if (!schoolId || !previousPlan) {
            return res.status(400).json({
              error: "Missing schoolId or previousPlan for undo operation",
            });
          }
          await admin
            .firestore()
            .collection("schools")
            .doc(schoolId)
            .set(
              {
                plan: previousPlan,
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          break;
        }
        case "set_school_feature_plan": {
          const schoolId = trimToString(result.schoolId || payload.schoolId, 80);
          const previousFeaturePlan = trimToString(result.previousFeaturePlan, 24);
          if (!schoolId || !previousFeaturePlan) {
            return res.status(400).json({
              error:
                "Missing schoolId or previousFeaturePlan for undo operation",
            });
          }
          await admin
            .firestore()
            .collection("schools")
            .doc(schoolId)
            .set(
              {
                featurePlan: previousFeaturePlan,
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          break;
        }
        case "upsert_plan": {
          const planId = trimToString(result.id || payload.id, 80).toLowerCase();
          if (!planId) {
            return res
              .status(400)
              .json({ error: "Missing id for undo operation" });
          }
          const previousPlan = result.previousPlan || null;
          if (previousPlan && typeof previousPlan === "object") {
            const restoredPlan = { ...(previousPlan || {}) };
            delete restoredPlan.id;
            await admin
              .firestore()
              .collection("plans")
              .doc(planId)
              .set(
                {
                  ...restoredPlan,
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                },
                { merge: true },
              );
          } else {
            await admin.firestore().collection("plans").doc(planId).delete();
          }
          break;
        }
        case "delete_plan": {
          const planId = trimToString(result.id || payload.id, 80).toLowerCase();
          const deletedPlan = result.deletedPlan || null;
          if (!planId || !deletedPlan) {
            return res.status(400).json({
              error: "Missing id or deletedPlan for undo operation",
            });
          }
          const restoredPlan = { ...(deletedPlan || {}) };
          delete restoredPlan.id;
          await admin
            .firestore()
            .collection("plans")
            .doc(planId)
            .set(
              {
                ...restoredPlan,
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                ...(restoredPlan.createdAt
                  ? {}
                  : { createdAt: admin.firestore.FieldValue.serverTimestamp() }),
              },
              { merge: true },
            );
          break;
        }
        case "assign_school_subscription_plan": {
          const schoolId = trimToString(result.schoolId || payload.schoolId, 80);
          if (!schoolId) {
            return res
              .status(400)
              .json({ error: "Missing schoolId for undo operation" });
          }
          const previousPlanId = trimToString(result.previousPlanId, 80);
          const previousMaxStudents = Number(result.previousMaxStudents || 0);
          await admin
            .firestore()
            .collection("schools")
            .doc(schoolId)
            .set(
              {
                subscription: previousPlanId ? { planId: previousPlanId } : {},
                limits: { maxStudents: previousMaxStudents },
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          break;
        }
        case "create_platform_broadcast": {
          const broadcastId = trimToString(
            result.broadcastId || payload.broadcastId || result.id,
            120,
          );
          if (!broadcastId) {
            return res
              .status(400)
              .json({ error: "Missing broadcastId for undo operation" });
          }
          await admin
            .firestore()
            .collection("platformBroadcasts")
            .doc(broadcastId)
            .delete();
          break;
        }
        default:
          return res
            .status(400)
            .json({ error: "Undo is not supported for this action type" });
      }

      await historyDoc.ref.set(
        {
          undoneAt: admin.firestore.FieldValue.serverTimestamp(),
          undoneBy: req.user.uid,
          undoResult: { success: true },
        },
        { merge: true },
      );
      clearSuperAdminViewCache();

      await logActivity({
        eventType: "superadmin_ai_action_undone",
        schoolId: history.schoolId || null,
        actorUid: req.user.uid,
        actorRole: "super_admin",
        entityId: history.entityId || null,
        meta: { actionType },
      });

      void recordAiTelemetry({
        type: "action_undo",
        actorUid: req.user.uid,
        actionType,
        success: true,
        responseMs: Date.now() - undoStart,
      });

      return res.json({
        success: true,
        actionType,
        message: "Action undone successfully",
      });
    } catch (error) {
      console.error("AI undo error:", error.message || error);
      void recordAiTelemetry({
        type: "action_undo",
        actorUid: req.user?.uid || null,
        success: false,
        responseMs: Date.now() - undoStart,
        error: String(error?.message || error),
      });
      return res
        .status(500)
        .json({ error: error.message || "AI undo failed" });
    }
  },
);

/**
 * Super Admin AI feedback
 * POST /api/superadmin/ai-feedback
 */
app.post(
  "/api/superadmin/ai-feedback",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const messageId = trimToString(req.body?.messageId, 160);
      const conversationId = trimToString(req.body?.conversationId, 120);
      const rating = trimToString(req.body?.rating, 10).toLowerCase();
      const message = trimToString(req.body?.message, 2000);
      if (!messageId || !conversationId) {
        return res
          .status(400)
          .json({ error: "messageId and conversationId are required" });
      }
      if (!["up", "down"].includes(rating)) {
        return res.status(400).json({ error: "rating must be up or down" });
      }

      await admin.firestore().collection("ai_feedback").add({
        actorUid: req.user.uid,
        actorRole: "super_admin",
        messageId,
        conversationId,
        rating,
        message,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        timestampMs: Date.now(),
      });

      void recordAiTelemetry({
        type: "feedback",
        actorUid: req.user.uid,
        success: true,
        rating,
      });

      return res.json({ success: true });
    } catch (error) {
      console.error("AI feedback error:", error.message || error);
      return res
        .status(500)
        .json({ error: error.message || "AI feedback failed" });
    }
  },
);

/**
 * Super Admin AI metrics
 * GET /api/superadmin/ai-metrics
 */
app.get(
  "/api/superadmin/ai-metrics",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const periodDays = Math.max(1, Math.min(90, Number(req.query.days) || 14));
      const cutoffMs = Date.now() - periodDays * 24 * 60 * 60 * 1000;

      const telemetrySnap = await admin
        .firestore()
        .collection("ai_telemetry")
        .where("timestampMs", ">=", cutoffMs)
        .orderBy("timestampMs", "desc")
        .limit(5000)
        .get();
      const feedbackSnap = await admin
        .firestore()
        .collection("ai_feedback")
        .where("timestampMs", ">=", cutoffMs)
        .orderBy("timestampMs", "desc")
        .limit(5000)
        .get();

      const telemetryRows = telemetrySnap.docs.map((doc) => doc.data() || {});
      const feedbackRows = feedbackSnap.docs.map((doc) => doc.data() || {});

      const chatRows = telemetryRows.filter(
        (row) => row.type === "chat" && row.success !== false,
      );
      const responseSeries = chatRows
        .map((row) => Number(row.responseMs || 0))
        .filter(
          (value) =>
            Number.isFinite(value) &&
            value > 0 &&
            value <= 30000,
        )
        .sort((a, b) => a - b);
      const totalChats = chatRows.length;
      const avgResponseMs = responseSeries.length
        ? Math.round(
            responseSeries.reduce((sum, value) => sum + value, 0) /
              responseSeries.length,
          )
        : 0;
      const p95ResponseMs = responseSeries.length
        ? responseSeries[Math.max(0, Math.floor(responseSeries.length * 0.95) - 1)]
        : 0;
      const fallbackUsedCount = chatRows.filter((row) => row.fallbackUsed).length;
      const fallbackRate = totalChats
        ? Number(((fallbackUsedCount / totalChats) * 100).toFixed(2))
        : 0;

      const actionRows = telemetryRows.filter((row) => row.type === "action_confirm");
      const successfulActionCount = actionRows.filter((row) => row.success).length;
      const actionSuccessRate = actionRows.length
        ? Number(((successfulActionCount / actionRows.length) * 100).toFixed(2))
        : 0;

      const positiveFeedback = feedbackRows.filter(
        (row) => String(row.rating) === "up",
      ).length;
      const negativeFeedback = feedbackRows.filter(
        (row) => String(row.rating) === "down",
      ).length;
      const feedbackTotal = positiveFeedback + negativeFeedback;
      const feedbackPositiveRate = feedbackTotal
        ? Number(((positiveFeedback / feedbackTotal) * 100).toFixed(2))
        : 0;
      const nowMs = Date.now();
      const minuteCutoffMs = nowMs - 60 * 1000;
      const pacificDayStartMs = getPacificDayStartMs(new Date(nowMs));
      const nvidiaRows = telemetryRows.filter(
        (row) => row.type === "nvidia_ai_request",
      );
      const nvidiaMinuteRows = nvidiaRows.filter(
        (row) => Number(row.timestampMs || 0) >= minuteCutoffMs,
      );
      const nvidiaTodayRows = nvidiaRows.filter(
        (row) => Number(row.timestampMs || 0) >= pacificDayStartMs,
      );
      const sumNvidiaMetric = (rows, field) =>
        rows.reduce((sum, row) => sum + Math.max(0, Number(row[field] || 0)), 0);
      const quotaHitsToday = nvidiaTodayRows.filter(
        (row) => row.rateLimited || Number(row.statusCode || 0) === 429,
      ).length;
      const timeoutsToday = nvidiaTodayRows.filter((row) => row.timedOut).length;
      const failedToday = nvidiaTodayRows.filter(
        (row) => row.success === false,
      ).length;
      const lastQuotaErrorAt = nvidiaRows.reduce(
        (latest, row) =>
          row.rateLimited || Number(row.statusCode || 0) === 429
            ? Math.max(latest, Number(row.timestampMs || 0))
            : latest,
        0,
      );
      const requestsThisMinute = nvidiaMinuteRows.length;
      const tokensThisMinute = sumNvidiaMetric(
        nvidiaMinuteRows,
        "totalTokens",
      );
      const requestsToday = nvidiaTodayRows.length;
      const totalTokensToday = sumNvidiaMetric(nvidiaTodayRows, "totalTokens");
      const promptTokensToday = sumNvidiaMetric(
        nvidiaTodayRows,
        "promptTokens",
      );
      const outputTokensToday = sumNvidiaMetric(
        nvidiaTodayRows,
        "outputTokens",
      );
      const utilizationPct = (value, limit) =>
        limit
          ? Math.min(100, Number(((Number(value || 0) / limit) * 100).toFixed(2)))
          : null;
      const utilization = {
        requestsPerMinute: utilizationPct(
          requestsThisMinute,
          NVIDIA_AI_QUOTA_LIMITS.requestsPerMinute,
        ),
        tokensPerMinute: utilizationPct(
          tokensThisMinute,
          NVIDIA_AI_QUOTA_LIMITS.tokensPerMinute,
        ),
        requestsPerDay: utilizationPct(
          requestsToday,
          NVIDIA_AI_QUOTA_LIMITS.requestsPerDay,
        ),
      };
      const knownUtilizationValues = Object.values(utilization).filter(
        (value) => Number.isFinite(value),
      );
      const highestKnownUtilization = knownUtilizationValues.length
        ? Math.max(...knownUtilizationValues)
        : null;
      let nvidiaAiStatus = "healthy";
      if (quotaHitsToday > 0) {
        nvidiaAiStatus = "exhausted";
      } else if (
        highestKnownUtilization !== null &&
        highestKnownUtilization >= 90
      ) {
        nvidiaAiStatus = "critical";
      } else if (
        highestKnownUtilization !== null &&
        highestKnownUtilization >= 75
      ) {
        nvidiaAiStatus = "warning";
      } else if (failedToday > 0 || timeoutsToday > 0) {
        nvidiaAiStatus = "degraded";
      } else if (knownUtilizationValues.length === 0) {
        nvidiaAiStatus = "tracking";
      }
      const schoolUsageMap = new Map();
      nvidiaTodayRows.forEach((row) => {
        const rowSchoolId = String(row.schoolId || "").trim();
        if (!rowSchoolId) return;
        const current = schoolUsageMap.get(rowSchoolId) || {
          schoolId: rowSchoolId,
          requests: 0,
          tokens: 0,
          failures: 0,
        };
        current.requests += 1;
        current.tokens += Math.max(0, Number(row.totalTokens || 0));
        if (row.success === false) current.failures += 1;
        schoolUsageMap.set(rowSchoolId, current);
      });
      const topSchools = Array.from(schoolUsageMap.values())
        .sort(
          (left, right) =>
            right.requests - left.requests || right.tokens - left.tokens,
        )
        .slice(0, 8);

      return res.json({
        success: true,
        periodDays,
        totalChats,
        avgResponseMs,
        p95ResponseMs,
        fallbackRate,
        actionSuccessRate,
        feedbackPositiveRate,
        positiveFeedback,
        negativeFeedback,
        googleAi: {
          status: nvidiaAiStatus,
          model: NVIDIA_MODEL,
          resetTimeZone: "America/Los_Angeles",
          limits: NVIDIA_AI_QUOTA_LIMITS,
          utilization,
          thisMinute: {
            requests: requestsThisMinute,
            tokens: tokensThisMinute,
          },
          today: {
            requests: requestsToday,
            promptTokens: promptTokensToday,
            outputTokens: outputTokensToday,
            totalTokens: totalTokensToday,
            failures: failedToday,
            quotaHits: quotaHitsToday,
            timeouts: timeoutsToday,
            activeSchools: schoolUsageMap.size,
          },
          lastQuotaErrorAt: lastQuotaErrorAt || null,
          topSchools,
        },
      });
    } catch (error) {
      console.error("AI metrics error:", error.message || error);
      return res
        .status(500)
        .json({ error: error.message || "AI metrics failed" });
    }
  },
);

const resolveSubscriptionRenewal = (cycleValue, paidAt = new Date()) => {
  const cycle = ["monthly", "termly", "yearly"].includes(
    String(cycleValue || "").toLowerCase(),
  )
    ? String(cycleValue).toLowerCase()
    : "monthly";
  const months = cycle === "yearly" ? 12 : cycle === "termly" ? 4 : 1;
  const planEndsAt = new Date(paidAt);
  planEndsAt.setMonth(planEndsAt.getMonth() + months);
  return { cycle, planEndsAt };
};

app.get(
  "/api/superadmin/trial-vacation",
  authMiddleware,
  superAdminMiddleware,
  async (_req, res) => {
    try {
      const settings = await readTrialVacationSettings();
      return res.json({ success: true, ...settings });
    } catch (error) {
      console.error("Failed to load trial vacation settings:", error);
      return res.status(500).json({ error: "Failed to load vacation mode." });
    }
  },
);

app.post(
  "/api/superadmin/trial-vacation",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const active = req.body?.active === true;
      const db = admin.firestore();
      const settingsRef = db
        .collection(TRIAL_VACATION_SETTINGS_PATH[0])
        .doc(TRIAL_VACATION_SETTINGS_PATH[1]);
      const current = await readTrialVacationSettings();

      const now = Date.now();
      const vacationStartedAt =
        active && current.active && current.startedAt ? current.startedAt : now;
      if (active) {
        await settingsRef.set(
          {
            active: true,
            startedAt: admin.firestore.Timestamp.fromMillis(vacationStartedAt),
            lastEndedAt: admin.firestore.FieldValue.delete(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedBy: req.user.uid,
          },
          { merge: true },
        );
      }
      const trialSnapshot = await db
        .collection("schools")
        .where("plan", "==", "trial")
        .get();
      let batch = db.batch();
      let writes = 0;
      let updatedSchools = 0;
      const commitBatch = async () => {
        if (!writes) return;
        await batch.commit();
        batch = db.batch();
        writes = 0;
      };

      for (const schoolDoc of trialSnapshot.docs) {
        const school = schoolDoc.data() || {};
        if (active) {
          if (school.trialVacationPaused === true) continue;
          batch.set(
            schoolDoc.ref,
            {
              trialVacationPaused: true,
              trialVacationPausedAt:
                admin.firestore.Timestamp.fromMillis(vacationStartedAt),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        } else {
          if (school.trialVacationPaused !== true) continue;
          const pausedAt =
            typeof school.trialVacationPausedAt?.toMillis === "function"
              ? school.trialVacationPausedAt.toMillis()
              : current.startedAt || now;
          const planEndsAt =
            typeof school.planEndsAt?.toMillis === "function"
              ? school.planEndsAt.toMillis()
              : new Date(school.planEndsAt || 0).getTime();
          const extensionMs = Math.max(0, now - pausedAt);
          batch.set(
            schoolDoc.ref,
            {
              ...(Number.isFinite(planEndsAt) && planEndsAt > 0
                ? {
                    planEndsAt: admin.firestore.Timestamp.fromMillis(
                      planEndsAt + extensionMs,
                    ),
                  }
                : {}),
              trialVacationPaused: false,
              trialVacationPausedAt: admin.firestore.FieldValue.delete(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
        writes += 1;
        updatedSchools += 1;
        if (writes >= 450) await commitBatch();
      }
      await commitBatch();

      if (!active) {
        await settingsRef.set(
          {
            active: false,
            startedAt: admin.firestore.FieldValue.delete(),
            lastEndedAt: admin.firestore.Timestamp.fromMillis(now),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedBy: req.user.uid,
          },
          { merge: true },
        );
      }
      return res.json({ success: true, active, updatedSchools });
    } catch (error) {
      console.error("Failed to update trial vacation settings:", error);
      return res.status(500).json({ error: "Failed to update vacation mode." });
    }
  },
);

const readSubscriptionVacationSettings = async () => {
  const snapshot = await admin
    .firestore()
    .collection("platformSettings")
    .doc("subscriptionVacation")
    .get();
  const data = snapshot.exists ? snapshot.data() || {} : {};
  const startedAt =
    typeof data.startedAt?.toMillis === "function"
      ? data.startedAt.toMillis()
      : Number(data.startedAt || 0);
  return {
    active: data.active === true,
    startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null,
    updatedBy: data.updatedBy || null,
  };
};

app.get(
  "/api/superadmin/subscription-vacation",
  authMiddleware,
  superAdminMiddleware,
  async (_req, res) => {
    try {
      return res.json({
        success: true,
        ...(await readSubscriptionVacationSettings()),
      });
    } catch (error) {
      console.error("Failed to load subscription vacation settings:", error);
      return res.status(500).json({ error: "Failed to load subscription vacation mode." });
    }
  },
);

app.post(
  "/api/superadmin/subscription-vacation",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const active = req.body?.active === true;
      const db = admin.firestore();
      const settingsRef = db
        .collection("platformSettings")
        .doc("subscriptionVacation");
      const current = await readSubscriptionVacationSettings();
      const now = Date.now();
      const vacationStartedAt =
        active && current.active && current.startedAt ? current.startedAt : now;

      if (active) {
        await settingsRef.set(
          {
            active: true,
            startedAt: admin.firestore.Timestamp.fromMillis(vacationStartedAt),
            lastEndedAt: admin.firestore.FieldValue.delete(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedBy: req.user.uid,
          },
          { merge: true },
        );
      }

      const schoolsSnapshot = await db.collection("schools").get();
      let batch = db.batch();
      let writes = 0;
      let updatedSchools = 0;
      const commitBatch = async () => {
        if (!writes) return;
        await batch.commit();
        batch = db.batch();
        writes = 0;
      };

      for (const schoolDoc of schoolsSnapshot.docs) {
        const school = schoolDoc.data() || {};
        if (!["monthly", "termly", "yearly"].includes(school.plan)) continue;
        if (active) {
          if (school.subscriptionVacationPaused === true) continue;
          batch.set(
            schoolDoc.ref,
            {
              subscriptionVacationPaused: true,
              subscriptionVacationPausedAt:
                admin.firestore.Timestamp.fromMillis(vacationStartedAt),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        } else {
          if (school.subscriptionVacationPaused !== true) continue;
          const pausedAt =
            typeof school.subscriptionVacationPausedAt?.toMillis === "function"
              ? school.subscriptionVacationPausedAt.toMillis()
              : current.startedAt || now;
          const planEndsAt =
            typeof school.planEndsAt?.toMillis === "function"
              ? school.planEndsAt.toMillis()
              : new Date(school.planEndsAt || 0).getTime();
          const extensionMs = Math.max(0, now - pausedAt);
          batch.set(
            schoolDoc.ref,
            {
              ...(Number.isFinite(planEndsAt) && planEndsAt > 0
                ? {
                    planEndsAt: admin.firestore.Timestamp.fromMillis(
                      planEndsAt + extensionMs,
                    ),
                  }
                : {}),
              subscriptionVacationPaused: false,
              subscriptionVacationPausedAt:
                admin.firestore.FieldValue.delete(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
        writes += 1;
        updatedSchools += 1;
        if (writes >= 450) await commitBatch();
      }
      await commitBatch();

      if (!active) {
        await settingsRef.set(
          {
            active: false,
            startedAt: admin.firestore.FieldValue.delete(),
            lastEndedAt: admin.firestore.Timestamp.fromMillis(now),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedBy: req.user.uid,
          },
          { merge: true },
        );
      }
      return res.json({ success: true, active, updatedSchools });
    } catch (error) {
      console.error("Failed to update subscription vacation settings:", error);
      return res.status(500).json({ error: "Failed to update subscription vacation mode." });
    }
  },
);

/**
 * Initialize Paystack subscription for school admin
 * POST /api/billing/initiate
 */
/**
 * GET /api/superadmin/sms/overview
 * Fetch provider status, pricing configs, usage metrics, school consumption, and recharge logs.
 */
app.get(
  "/api/superadmin/sms/overview",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      // 1. Fetch Global config
      const smsConfigDoc = await admin.firestore().collection("settings").doc("platform_sms").get();
      const config = smsConfigDoc.exists ? smsConfigDoc.data() : {
        retailRatePerSms: 0.05,
        wholesaleRatePerSms: 0.02,
        providerSenderId: "SMGH",
        smsBundleExpiryType: "unexpiring",
        smsBundleExpiresAt: null,
        smsBundles: []
      };

      // 2. Fetch real-time Arkesel balance if API key is present
      const ARKESEL_API_KEY = process.env.ARKESEL_API_KEY;
      let providerBalance = 0;
      let providerError = null;
      let provider;

      if (ARKESEL_API_KEY) {
        try {
          const balanceDetails = await fetchArkeselBalanceDetails(ARKESEL_API_KEY);
          providerBalance = balanceDetails.smsBalance;
          provider = {
            balance: providerBalance,
            error: null,
            senderId: config.providerSenderId || process.env.ARKESEL_SENDER_ID || "SMGH",
            apiStatus: "connected",
            credits: {
              totalCredits: providerBalance,
              availableCredits: providerBalance,
              reservedCredits: 0,
              currency: "SMS",
              lastUpdated: new Date().toISOString()
            },
            balanceBreakdown: {
              smsBalance: providerBalance,
              voiceBalance: 0,
              ussdBalance: 0,
              totalBalance: providerBalance
            },
            mainBalanceGhs: balanceDetails.mainBalance,
            source: balanceDetails.source,
            lastRefreshed: new Date().toISOString()
          };
        } catch (err) {
          providerError = err.message || "Arkesel balance API call failed";
          provider = {
            balance: 0,
            error: providerError,
            senderId: config.providerSenderId || process.env.ARKESEL_SENDER_ID || "SMGH",
            apiStatus: "error"
          };
        }
      } else {
        providerError = "Arkesel API key is not configured on the backend server. Set ARKESEL_API_KEY in the production backend environment variables and restart the service.";
        provider = {
          balance: 0,
          error: providerError,
          senderId: config.providerSenderId || process.env.ARKESEL_SENDER_ID || "SMGH",
          apiStatus: "unconfigured"
        };
      }

      // 3. Fetch Platform analytics & history from bounded summary collections.
      const summaryDoc = await admin.firestore().collection("settings").doc("platform_sms_summary").get();
      const summary = summaryDoc.exists ? summaryDoc.data() || {} : {};

      let totalSmsSent = Number(summary.totalSmsSent || 0);
      let totalRevenue = Number(summary.totalRevenue || 0);
      let totalWholesaleCost = Number(summary.totalWholesaleCost || 0);
      let totalProfitMargin = Number(summary.totalProfitMargin || 0);

      // Migration fallback for older data: scan only recent reminder docs if summary is empty.
      if (!totalSmsSent && !totalRevenue) {
        const recentRemindersSnap = await admin.firestore()
          .collection("reminders")
          .orderBy("createdAt", "desc")
          .limit(1000)
          .get()
          .catch(() => admin.firestore().collection("reminders").limit(1000).get());

        recentRemindersSnap.forEach(doc => {
          const data = doc.data();
          const count = Number(data.recipientCount || 0);
          const cost = Number(data.cost || 0);
          const wCost = Number(data.wholesaleCost || (count * (config.wholesaleRatePerSms || 0.02)));
          const profit = Number(data.profitMargin || (cost - wCost));

          totalSmsSent += count;
          totalRevenue += cost;
          totalWholesaleCost += wCost;
          totalProfitMargin += profit;
        });
      }

      const usageSnap = await admin.firestore()
        .collection("sms_school_usage")
        .orderBy("totalSms", "desc")
        .limit(100)
        .get()
        .catch(() => admin.firestore().collection("sms_school_usage").limit(100).get());

      const leaderboard = usageSnap.docs.map(doc => {
        const data = doc.data() || {};
        return {
          schoolId: data.schoolId || doc.id,
          schoolName: data.schoolName || "Unknown School",
          totalSms: Number(data.totalSms || 0),
          totalCost: Number(data.totalCost || 0)
        };
      }).sort((a, b) => b.totalSms - a.totalSms);

      // 4. Fetch only recent recharge transaction history.
      const paymentsSnap = await admin.firestore()
        .collection("payments")
        .where("type", "==", "sms_topup")
        .orderBy("createdAt", "desc")
        .limit(100)
        .get()
        .catch(() => admin.firestore()
          .collection("payments")
          .where("type", "==", "sms_topup")
          .limit(100)
          .get());

      const transactions = paymentsSnap.docs.map(doc => {
        const data = doc.data();
        return {
          id: doc.id,
          schoolId: data.schoolId,
          schoolName: data.schoolName || "Unknown School",
          amount: data.amount,
          status: data.status,
          reference: data.reference,
          adminEmail: data.adminEmail,
          createdAt: data.createdAt ? (data.createdAt.toMillis ? data.createdAt.toMillis() : data.createdAt) : Date.now()
        };
      }).sort((a, b) => b.createdAt - a.createdAt);

      const successfulTopupRevenueFromTransactions = transactions.reduce((sum, tx) => {
        const status = String(tx.status || "").toLowerCase();
        if (status !== "success" && status !== "paid") return sum;
        return sum + (Number(tx.amount || 0) / 100);
      }, 0);
      const recordedTopupRevenue = Number(summary.totalTopupAmount || 0);
      const retailRate = Number(config.retailRatePerSms || 0.05);
      const wholesaleRate = Number(config.wholesaleRatePerSms || 0.02);
      const topupRevenue =
        recordedTopupRevenue > 0
          ? recordedTopupRevenue
          : successfulTopupRevenueFromTransactions;

      if (topupRevenue > 0) {
        const estimatedSmsSold = retailRate > 0 ? topupRevenue / retailRate : totalSmsSent;
        totalRevenue = topupRevenue;
        totalWholesaleCost = estimatedSmsSold * wholesaleRate;
        totalProfitMargin = totalRevenue - totalWholesaleCost;
      }

      res.json({
        success: true,
        provider: {
          ...provider,
          balance: providerBalance,
          error: providerError,
          senderId: config.providerSenderId || provider.senderId || "SMGH"
        },
        config,
        analytics: {
          totalSmsSent,
          totalRevenue,
          totalWholesaleCost,
          totalProfitMargin
        },
        leaderboard,
        transactions
      });

    } catch (error) {
      console.error("SMS Overview error:", error.message);
      res.status(500).json({ error: error.message });
    }
  }
);

/**
 * POST /api/superadmin/sms/config
 * Update global pricing rate structures and gateway credentials.
 */
app.post(
  "/api/superadmin/sms/config",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const {
        retailRatePerSms,
        wholesaleRatePerSms,
        providerSenderId,
        smsBundleExpiryType,
        smsBundleExpiresAt,
        smsBundles
      } = req.body;

      if (retailRatePerSms === undefined || wholesaleRatePerSms === undefined) {
        return res.status(400).json({ error: "retailRatePerSms and wholesaleRatePerSms are required." });
      }

      const retail = Number(retailRatePerSms);
      const wholesale = Number(wholesaleRatePerSms);

      if (isNaN(retail) || retail <= 0 || isNaN(wholesale) || wholesale <= 0) {
        return res.status(400).json({ error: "Rates must be valid positive numbers." });
      }

      const expiryType = smsBundleExpiryType === "expiring" ? "expiring" : "unexpiring";
      const expiresAt = expiryType === "expiring" ? Number(smsBundleExpiresAt || 0) : null;

      if (expiryType === "expiring" && (!Number.isFinite(expiresAt) || expiresAt <= 0)) {
        return res.status(400).json({ error: "Select a valid SMS bundle expiry date." });
      }

      const normalizedBundles = Array.isArray(smsBundles)
        ? smsBundles.slice(0, 50).map((bundle) => {
            const type = bundle?.type === "expiring" ? "expiring" : "unexpiring";
            const messageCount = Math.max(0, Math.floor(Number(bundle?.messageCount || 0)));
            const purchasedAt = Number(bundle?.purchasedAt || Date.now());
            const bundleExpiresAt = type === "expiring" ? Number(bundle?.expiresAt || 0) : null;
            return {
              id: String(bundle?.id || crypto.randomUUID?.() || crypto.randomBytes(8).toString("hex")),
              type,
              messageCount,
              purchasedAt: Number.isFinite(purchasedAt) && purchasedAt > 0 ? purchasedAt : Date.now(),
              expiresAt: type === "expiring" && Number.isFinite(bundleExpiresAt) && bundleExpiresAt > 0
                ? bundleExpiresAt
                : null,
              label: String(bundle?.label || "").slice(0, 80)
            };
          }).filter((bundle) => bundle.messageCount > 0 && (bundle.type === "unexpiring" || bundle.expiresAt))
        : [];

      await admin.firestore().collection("settings").doc("platform_sms").set({
        retailRatePerSms: retail,
        wholesaleRatePerSms: wholesale,
        providerSenderId: providerSenderId || "SMGH",
        smsBundleExpiryType: expiryType,
        smsBundleExpiresAt: expiresAt,
        smsBundles: normalizedBundles,
        updatedAt: Date.now(),
        updatedBy: req.user.uid
      }, { merge: true });

      await logActivity({
        eventType: "sms_config_updated",
        schoolId: "system",
        actorUid: req.user.uid,
        actorRole: "super_admin",
        entityId: "platform_sms",
        meta: { retail, wholesale, providerSenderId, smsBundleExpiryType: expiryType, smsBundleExpiresAt: expiresAt }
      });

      res.json({
        success: true,
        message: "SMS pricing configuration updated successfully."
      });
    } catch (error) {
      console.error("SMS Config Update error:", error.message);
      res.status(500).json({ error: error.message });
    }
  }
);

app.post(
  "/api/billing/initiate",
  authLimiter,
  authMiddleware,
  schoolAdminMiddleware,
  async (req, res) => {
    try {
      const { uid, email } = req.user;
      const { amount, currency = "GHS", metadata = {} } = req.body;

      const userDoc = await admin
        .firestore()
        .collection("users")
        .doc(uid)
        .get();
      if (!userDoc.exists) {
        return res.status(404).json({ error: "User profile not found" });
      }

      const userData = userDoc.data();
      const schoolId = userData.schoolId;
      if (!schoolId) {
        return res.status(400).json({ error: "School not linked to admin" });
      }

      const schoolDoc = await admin
        .firestore()
        .collection("schools")
        .doc(schoolId)
        .get();
      if (!schoolDoc.exists) {
        return res.status(404).json({ error: "School not found" });
      }

      const schoolData = schoolDoc.data() || {};
      const specialPricing = schoolData?.billing?.specialPricing || {};
      const specialAmount = Number(specialPricing.amount);
      const specialCycle = String(specialPricing.cycle || "").toLowerCase();
      const hasSpecialPricing =
        specialPricing.enabled === true &&
        Number.isFinite(specialAmount) &&
        specialAmount > 0 &&
        ["monthly", "termly", "yearly"].includes(specialCycle);
      const requestedAmount = Number(amount);
      const resolvedAmount = hasSpecialPricing
        ? Math.round(specialAmount * 100)
        : Math.round(requestedAmount);
      if (!Number.isFinite(resolvedAmount) || resolvedAmount <= 0) {
        return res.status(400).json({ error: "A valid billing amount is required" });
      }
      const configuredCycle = String(
        schoolData?.billing?.postTrialPlan || schoolData.plan || "monthly",
      ).toLowerCase();
      const billingCycle = hasSpecialPricing
        ? specialCycle
        : ["monthly", "termly", "yearly"].includes(configuredCycle)
          ? configuredCycle
          : "monthly";
      const requestOrigin = normalizeOriginValue(req.headers.origin);
      const callbackUrl = requestOrigin
        ? `${requestOrigin}/admin/billing`
        : PAYSTACK_CALLBACK_URL || undefined;
      const reference = `sch_${schoolId}_${Date.now()}`;
      const payload = {
        email: email || userData.email,
        amount: resolvedAmount,
        currency,
        reference,
        callback_url: callbackUrl,
        metadata: {
          ...metadata,
          schoolId,
          adminUid: uid,
          reference,
          billingCycle,
          specialPricingApplied: hasSpecialPricing,
        },
      };

      const response = await paystackRequest(
        "/transaction/initialize",
        "POST",
        payload,
      );

      await admin
        .firestore()
        .collection("payments")
        .doc(reference)
        .set(
          {
            reference,
            amount: resolvedAmount,
            currency,
            status: "pending",
            schoolId,
            schoolName: schoolDoc.data()?.name || "",
            adminUid: uid,
            adminEmail: email || userData.email || "",
            module: "billing",
            type: "subscription",
            category: "subscription",
            billingCycle,
            specialPricingApplied: hasSpecialPricing,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true },
        );

      await logActivity({
        eventType: "billing_initiated",
        schoolId,
        actorUid: uid,
        actorRole: "school_admin",
        entityId: reference,
        meta: { amount, currency, reference },
      });

      await admin
        .firestore()
        .collection("schools")
        .doc(schoolId)
        .set(
          {
            billing: {
              ...(PAYSTACK_PLAN_CODE ? { planCode: PAYSTACK_PLAN_CODE } : {}),
              reference,
              status: "pending",
            },
          },
          { merge: true },
        );

      res.json({
        authorizationUrl: response.data.authorization_url,
        reference: response.data.reference,
      });
    } catch (error) {
      console.error("Billing initiate error:", error.message);
      res.status(500).json({ error: error.message });
    }
  },
);

/**
 * Initialize SMS balance Top Up via Paystack central keys
 * POST /api/billing/sms-initiate
 */
app.post(
  "/api/billing/sms-initiate",
  authLimiter,
  authMiddleware,
  schoolAdminMiddleware,
  async (req, res) => {
    try {
      const { uid, email } = req.user;
      const { amount, currency = "GHS", metadata = {} } = req.body;

      if (!amount || Number(amount) <= 0) {
        return res.status(400).json({ error: "Invalid top up amount." });
      }

      const userDoc = await admin
        .firestore()
        .collection("users")
        .doc(uid)
        .get();
      if (!userDoc.exists) {
        return res.status(404).json({ error: "User profile not found" });
      }

      const userData = userDoc.data();
      const schoolId = userData.schoolId;
      if (!schoolId) {
        return res.status(400).json({ error: "School not linked to admin" });
      }

      const schoolDoc = await admin
        .firestore()
        .collection("schools")
        .doc(schoolId)
        .get();
      if (!schoolDoc.exists) {
        return res.status(404).json({ error: "School not found" });
      }

      const reference = `sms_${schoolId}_${Date.now()}`;
      const payload = {
        email: email || userData.email,
        amount: Math.round(Number(amount) * 100), // convert to pesewas/kobo
        currency,
        reference,
        callback_url: PAYSTACK_CALLBACK_URL || undefined,
        metadata: {
          schoolId,
          adminUid: uid,
          reference,
          type: "sms_topup",
          ...metadata,
        },
      };

      const response = await paystackRequest(
        "/transaction/initialize",
        "POST",
        payload,
      );

      await admin
        .firestore()
        .collection("payments")
        .doc(reference)
        .set(
          {
            reference,
            amount: Math.round(Number(amount) * 100),
            currency,
            status: "pending",
            schoolId,
            schoolName: schoolDoc.data()?.name || "",
            adminUid: uid,
            adminEmail: email || userData.email || "",
            module: "billing",
            type: "sms_topup",
            category: "sms_topup",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true },
        );

      await logActivity({
        eventType: "sms_wallet_topup_initiated",
        schoolId,
        actorUid: uid,
        actorRole: "school_admin",
        entityId: reference,
        meta: { amount, currency, reference },
      });

      res.json({
        authorizationUrl: response.data.authorization_url,
        reference: response.data.reference,
      });
    } catch (error) {
      console.error("SMS Topup initiate error:", error.message);
      res.status(500).json({ error: error.message });
    }
  },
);

/**
 * Verify and backfill a payment status by reference
 * POST /api/billing/verify
 */
app.post(
  "/api/billing/verify",
  authLimiter,
  authMiddleware,
  schoolAdminMiddleware,
  async (req, res) => {
    try {
      const { reference } = req.body;
      if (!reference) {
        return res.status(400).json({ error: "reference is required" });
      }

      const paymentDoc = await admin
        .firestore()
        .collection("payments")
        .doc(reference)
        .get();

      if (!paymentDoc.exists) {
        return res.status(404).json({ error: "Payment not found" });
      }

      const paymentData = paymentDoc.data();
      const schoolId = paymentData?.schoolId;

      if (!schoolId || schoolId !== req.callerDoc.schoolId) {
        return res.status(403).json({ error: "Forbidden" });
      }

      const isSmsTopup = paymentData?.type === "sms_topup";
      const wasAlreadySuccessful = String(paymentData?.status || "").toLowerCase() === "success";
      const verification = await verifyPaystackTransaction(reference);
      const data = verification?.data || {};
      const mappedStatus = String(data.status || "pending");

      await admin
        .firestore()
        .collection("payments")
        .doc(reference)
        .set(
          {
            status: mappedStatus,
            paidAt: data.paid_at ? new Date(data.paid_at).getTime() : null,
            gatewayResponse: data.gateway_response || null,
            channel: data.channel || null,
            reference,
            schoolId,
            verifiedAt: Date.now(),
            module: "billing",
            type: isSmsTopup ? "sms_topup" : "subscription",
            category: isSmsTopup ? "sms_topup" : "subscription",
          },
          { merge: true },
        );

      if (mappedStatus === "success") {
        if (isSmsTopup) {
          const amountGhs = (paymentData.amount || 0) / 100;
          if (!wasAlreadySuccessful) {
            await admin
              .firestore()
              .collection("schools")
              .doc(schoolId)
              .set(
                {
                  smsWallet: {
                    balance: admin.firestore.FieldValue.increment(amountGhs),
                    lastTopupAt: Date.now(),
                  },
                },
                { merge: true },
              );
            await admin
              .firestore()
              .collection("settings")
              .doc("platform_sms_summary")
              .set(
                {
                  totalTopupAmount: admin.firestore.FieldValue.increment(amountGhs),
                  totalTopupCount: admin.firestore.FieldValue.increment(1),
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                },
                { merge: true },
              );
          }
          await logActivity({
            eventType: "sms_wallet_topup_success",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "school_admin",
            entityId: reference,
            meta: { status: mappedStatus, amount: amountGhs },
          });
          return res.json({
            success: true,
            status: mappedStatus,
            reference,
          });
        }
        const renewal = resolveSubscriptionRenewal(
          paymentData?.billingCycle,
          data.paid_at ? new Date(data.paid_at) : new Date(),
        );
        await admin
          .firestore()
          .collection("schools")
          .doc(schoolId)
          .set(
            {
              billing: {
                status: "active",
                customerCode: data.customer?.customer_code || null,
                subscriptionCode: data.subscription?.subscription_code || null,
                email: data.customer?.email || null,
                lastPaymentAt: Date.now(),
              },
              plan: renewal.cycle,
              planEndsAt: admin.firestore.Timestamp.fromDate(
                renewal.planEndsAt,
              ),
              status: "active",
            },
            { merge: true },
          );
        clearSuperAdminViewCache();

        await logActivity({
          eventType: "billing_verified_success",
          schoolId,
          actorUid: req.user.uid,
          actorRole: "school_admin",
          entityId: reference,
          meta: { status: mappedStatus },
        });
      }

      if (["failed", "abandoned"].includes(mappedStatus)) {
        if (isSmsTopup) {
          await logActivity({
            eventType: "sms_wallet_topup_failed",
            schoolId,
            actorUid: req.user.uid,
            actorRole: "school_admin",
            entityId: reference,
            meta: { status: mappedStatus },
          });
          return res.json({
            success: false,
            status: mappedStatus,
            reference,
          });
        }
        await admin
          .firestore()
          .collection("schools")
          .doc(schoolId)
          .set(
            {
              billing: { status: "past_due" },
            },
            { merge: true },
          );

        await logActivity({
          eventType: "billing_verified_failed",
          schoolId,
          actorUid: req.user.uid,
          actorRole: "school_admin",
          entityId: reference,
          meta: { status: mappedStatus },
        });
      }

      return res.json({
        success: true,
        status: mappedStatus,
        reference,
      });
    } catch (error) {
      console.error("Billing verify error:", error.message);
      return res.status(500).json({ error: error.message });
    }
  },
);

/**
 * Paystack webhook
 * POST /api/billing/webhook
 */
app.post("/api/billing/webhook", async (req, res) => {
  try {
    if (!PAYSTACK_SECRET_KEY) {
      return res.status(500).send("Paystack not configured");
    }

    // Verify signature using new Paystack-Signature header.
    // If present, ONLY accept if the new signature is valid.
    // Only fall back to legacy x-paystack-signature when the new header is absent.
    const newSignatureHeader = req.headers["paystack-signature"];
    const isValid = authorizeWebhookRequest(
      newSignatureHeader,
      req.headers["x-paystack-signature"],
      req.rawBody || "",
      PAYSTACK_WEBHOOK_SECRET,
      PAYSTACK_SECRET_KEY,
    );
    if (!isValid) {
      console.log("PAYSTACK_WEBHOOK_SIGNATURE signature_rejected");
      return res.status(401).send("Invalid signature");
    }
    if (newSignatureHeader) {
      console.log("PAYSTACK_WEBHOOK_SIGNATURE new_signature_accepted");
    } else {
      console.log("PAYSTACK_WEBHOOK_SIGNATURE legacy_signature_accepted");
    }

    const event = req.body;
    const data = event?.data || {};
    const metadata = data?.metadata || {};
    const schoolId = metadata.schoolId;
    const paymentReference = data?.reference || metadata?.reference;

    if (
      paymentReference &&
      String(paymentReference).startsWith("PAYROLL-") &&
      (event.event === "transfer.success" || event.event === "transfer.failed")
    ) {
      const payrollStatus =
        event.event === "transfer.success" ? "success" : "failed";
      const payrollPaymentSnap = await admin
        .firestore()
        .collection("payrollPayments")
        .where("transferReference", "==", paymentReference)
        .limit(1)
        .get();

      if (!payrollPaymentSnap.empty) {
        const paymentRef = payrollPaymentSnap.docs[0].ref;
        const paymentData = payrollPaymentSnap.docs[0].data() || {};
        await paymentRef.set(
          {
            status: payrollStatus,
            failureReason:
              payrollStatus === "failed"
                ? data?.reason || data?.gateway_response || "Transfer failed"
                : null,
            paidAt:
              payrollStatus === "success"
                ? admin.firestore.FieldValue.serverTimestamp()
                : paymentData.paidAt || null,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            webhookEvent: event.event,
          },
          { merge: true },
        );

        if (payrollStatus === "success") {
          try {
            await sendStaffPayrollNotification(paymentRef.id);
          } catch (notificationError) {
            console.error("[Payroll notification] Error:", notificationError?.message || notificationError);
          }
        }

        if (paymentData.payrollRunId) {
          await refreshPayrollRunStatus(paymentData.payrollRunId);
        }
      }

      return res.status(200).send("OK");
    }

    if (String(event.event || "").startsWith("settlement.")) {
      const settlementSubaccount =
        data?.subaccount?.subaccount_code ||
        data?.subaccount?.subaccountCode ||
        data?.subaccount_code ||
        data?.subaccount;
      const resolvedSchool =
        schoolId ? { id: schoolId, data: null } : await resolveSchoolBySubaccount(settlementSubaccount);

      if (!resolvedSchool?.id) {
        return res.status(200).send("No schoolId or subaccount match for settlement webhook");
      }

      const settlementId =
        data?.id ||
        data?.reference ||
        data?.settlement_code ||
        `${resolvedSchool.id}_${data?.settlement_date || data?.createdAt || Date.now()}`;
      const amountGhs = pesewasToGhs(
        data?.effective_amount ?? data?.total_amount ?? data?.total_processed ?? data?.amount,
      );
      const status = String(data?.status || event.event.replace("settlement.", "") || "unknown").toLowerCase();

      await writePayoutLedgerEntry(
        resolvedSchool.id,
        payoutLedgerDocId("settlement", settlementId),
        {
          type: "settlement",
          direction: "debit",
          reference: String(settlementId),
          amount: amountGhs,
          currency: data?.currency || "GHS",
          status,
          paystackEvent: event.event,
          subaccountCode: settlementSubaccount || null,
          settledAt:
            data?.settlement_date ||
            data?.createdAt ||
            data?.paid_at ||
            data?.paidAt ||
            null,
          paystackData: {
            id: data?.id || null,
            status: data?.status || null,
            total_amount: data?.total_amount ?? null,
            effective_amount: data?.effective_amount ?? null,
            total_processed: data?.total_processed ?? null,
            settlement_date: data?.settlement_date || null,
          },
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        },
      );

      await logActivity({
        eventType: "payout_settlement_webhook",
        schoolId: resolvedSchool.id,
        actorUid: null,
        actorRole: "system",
        entityId: String(settlementId),
        meta: { event: event.event, amount: amountGhs, status },
      });

      return res.status(200).send("OK");
    }

    if (!schoolId) {
      return res.status(200).send("No schoolId on webhook metadata");
    }

    if (event.event === "charge.success" && metadata?.type === "sms_topup") {
      const amountGhs = Number(data.amount || 0) / 100;
      const paymentRef = paymentReference
        ? admin.firestore().collection("payments").doc(paymentReference)
        : null;
      const previousPayment = paymentRef ? await paymentRef.get() : null;
      const wasAlreadySuccessful =
        previousPayment?.exists &&
        String(previousPayment.data()?.status || "").toLowerCase() === "success";

      if (paymentRef) {
        await paymentRef.set(
          {
            status: "success",
            paidAt: Date.now(),
            gatewayResponse: data.gateway_response || null,
            channel: data.channel || null,
            event: event.event,
            reference: paymentReference,
            schoolId,
            module: "billing",
            type: "sms_topup",
            category: "sms_topup",
          },
          { merge: true },
        );
      }

      if (!wasAlreadySuccessful && amountGhs > 0) {
        await Promise.all([
          admin.firestore().collection("schools").doc(schoolId).set(
            {
              smsWallet: {
                balance: admin.firestore.FieldValue.increment(amountGhs),
                lastTopupAt: Date.now(),
              },
            },
            { merge: true },
          ),
          admin.firestore().collection("settings").doc("platform_sms_summary").set(
            {
              totalTopupAmount: admin.firestore.FieldValue.increment(amountGhs),
              totalTopupCount: admin.firestore.FieldValue.increment(1),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          ),
        ]);
      }

      await logActivity({
        eventType: "sms_wallet_topup_webhook_success",
        schoolId,
        actorUid: null,
        actorRole: "system",
        entityId: paymentReference,
        meta: { reference: paymentReference, event: event.event, amount: amountGhs },
      });

      return res.status(200).send("OK");
    }

    if (event.event === "charge.success" && /^FEES-/i.test(String(paymentReference || ""))) {
      const schoolSnap = await admin.firestore().collection("schools").doc(String(schoolId)).get();
      const schoolData = schoolSnap.exists ? schoolSnap.data() || {} : {};
      const paymentSettings = schoolData.paymentSettings || {};
      const schoolSettlementPercentage = Number.isFinite(Number(paymentSettings.schoolSettlementPercentage))
        ? Number(paymentSettings.schoolSettlementPercentage)
        : SCHOOL_SETTLEMENT_PERCENTAGE;
      const grossAmount = pesewasToGhs(data.amount);
      const schoolShareAmount =
        grossAmount * Math.max(0, Math.min(100, schoolSettlementPercentage)) / 100;

      await writePayoutLedgerEntry(
        schoolId,
        payoutLedgerDocId("payment", paymentReference),
        {
          type: "payment_received",
          direction: "credit",
          reference: paymentReference,
          amount: Number(schoolShareAmount.toFixed(2)),
          grossAmount,
          schoolShareAmount: Number(schoolShareAmount.toFixed(2)),
          platformFeePercentage: Number(paymentSettings.platformFeePercentage ?? PLATFORM_FEE_PERCENTAGE),
          schoolSettlementPercentage,
          currency: data.currency || "GHS",
          status: "success",
          paystackEvent: event.event,
          subaccountCode:
            data?.subaccount?.subaccount_code ||
            data?.subaccount?.subaccountCode ||
            paymentSettings.subaccountCode ||
            null,
          studentId: metadata.studentId || null,
          studentName: metadata.studentName || null,
          feeId: metadata.feeId || null,
          feeName: metadata.feeName || null,
          academicYear: metadata.academicYear || null,
          term: metadata.term || null,
          paidAt: data.paid_at || data.paidAt || Date.now(),
          paystackData: {
            id: data.id || null,
            status: data.status || null,
            channel: data.channel || null,
            gateway_response: data.gateway_response || null,
            amount: data.amount || null,
            fees: data.fees || null,
          },
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        },
      );

      if (paymentReference) {
        await admin.firestore().collection("payments").doc(paymentReference).set(
          {
            status: "success",
            paidAt: Date.now(),
            gatewayResponse: data.gateway_response || null,
            channel: data.channel || null,
            event: event.event,
            reference: paymentReference,
            schoolId,
            module: "fees",
            type: "fee_payment",
            category: "fee_payment",
            amount: grossAmount,
            schoolShareAmount: Number(schoolShareAmount.toFixed(2)),
          },
          { merge: true },
        );
      }

      await logActivity({
        eventType: "fee_payment_payout_ledger_success",
        schoolId,
        actorUid: null,
        actorRole: "system",
        entityId: paymentReference,
        meta: {
          reference: paymentReference,
          event: event.event,
          grossAmount,
          schoolShareAmount: Number(schoolShareAmount.toFixed(2)),
        },
      });

      return res.status(200).send("OK");
    }

    if (event.event === "charge.success") {
      const subscription = data.subscription || {};
      const renewal = resolveSubscriptionRenewal(
        metadata?.billingCycle,
        data.paid_at ? new Date(data.paid_at) : new Date(),
      );
      if (paymentReference) {
        await admin
          .firestore()
          .collection("payments")
          .doc(paymentReference)
          .set(
            {
              status: "success",
              paidAt: Date.now(),
              gatewayResponse: data.gateway_response || null,
              channel: data.channel || null,
              event: event.event,
              reference: paymentReference,
              schoolId,
              module: "billing",
              type: "subscription",
              category: "subscription",
              billingCycle: renewal.cycle,
              specialPricingApplied:
                metadata?.specialPricingApplied === true ||
                metadata?.specialPricingApplied === "true",
            },
            { merge: true },
          );
      }
      await admin
        .firestore()
        .collection("schools")
        .doc(schoolId)
        .set(
          {
            billing: {
              status: "active",
              customerCode: data.customer?.customer_code || null,
              subscriptionCode: subscription.subscription_code || null,
              email: data.customer?.email || null,
              lastPaymentAt: Date.now(),
            },
            plan: renewal.cycle,
            planEndsAt: admin.firestore.Timestamp.fromDate(
              renewal.planEndsAt,
            ),
            status: "active",
          },
          { merge: true },
        );
      clearSuperAdminViewCache();

      await logActivity({
        eventType: "billing_webhook_success",
        schoolId,
        actorUid: null,
        actorRole: "system",
        entityId: paymentReference,
        meta: { reference: paymentReference, event: event.event },
      });
    }

    if (
      event.event === "subscription.disable" ||
      event.event === "invoice.payment_failed"
    ) {
      if (paymentReference) {
        await admin.firestore().collection("payments").doc(data.reference).set(
          {
            status: "failed",
            failedAt: Date.now(),
            event: event.event,
            reference: paymentReference,
            schoolId,
            module: "billing",
            type: "subscription",
            category: "subscription",
          },
          { merge: true },
        );
      }
      await admin
        .firestore()
        .collection("schools")
        .doc(schoolId)
        .set(
          {
            billing: { status: "past_due" },
          },
          { merge: true },
        );

      await logActivity({
        eventType: "billing_webhook_failed",
        schoolId,
        actorUid: null,
        actorRole: "system",
        entityId: paymentReference,
        meta: { reference: paymentReference, event: event.event },
      });
    }

    if (paymentReference && data?.status) {
      await admin
        .firestore()
        .collection("payments")
        .doc(paymentReference)
        .set(
          {
            status: String(data.status),
            event: event.event || null,
            reference: paymentReference,
            schoolId,
          },
          { merge: true },
        );
    }

    res.status(200).send("OK");
  } catch (error) {
    console.error("Webhook error:", error.message);
    res.status(500).send("Webhook error");
  }
});

const maskAccountNumber = (value) => {
  const raw = String(value || "").replace(/\s+/g, "");
  if (raw.length <= 4) return raw ? "****" : "";
  return `${raw.slice(0, 3)}****${raw.slice(-3)}`;
};

const toMoneyAmount = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) / 100 : 0;
};

const resolveSchoolAdmin = async (req, res) => {
  const userSnap = await admin.firestore().collection("users").doc(req.user.uid).get();
  const user = userSnap.exists ? userSnap.data() || {} : {};
  if (user.role !== "school_admin" || !user.schoolId) {
    res.status(403).json({ error: "Forbidden. Only school admins can manage payroll." });
    return null;
  }

  const schoolSnap = await admin.firestore().collection("schools").doc(String(user.schoolId)).get();
  const schoolData = schoolSnap.exists ? schoolSnap.data() || {} : {};
  const featurePlan = String(schoolData.featurePlan || "standard").toLowerCase();
  if (featurePlan !== "standard" && featurePlan !== "starter") {
    res.status(403).json({
      code: "FEATURE_ACCESS_DENIED",
      error: "Staff Payroll is available on the Complete School Management plan.",
    });
    return null;
  }

  return { uid: req.user.uid, ...user };
};

const refreshPayrollRunStatus = async (payrollRunId) => {
  const db = admin.firestore();
  const paymentsSnap = await db
    .collection("payrollPayments")
    .where("payrollRunId", "==", payrollRunId)
    .get();
  const payments = paymentsSnap.docs.map((docSnap) => docSnap.data() || {});
  const successCount = payments.filter((p) => p.status === "success").length;
  const failedCount = payments.filter((p) => p.status === "failed").length;
  const pendingCount = payments.filter((p) =>
    ["pending", "otp", "draft"].includes(String(p.status || "")),
  ).length;
  let status = "processing";
  if (payments.length && successCount === payments.length) status = "completed";
  else if (payments.length && failedCount === payments.length) status = "failed";
  else if (payments.length && pendingCount === 0) status = "partial";

  await db.collection("payrollRuns").doc(payrollRunId).set(
    {
      status,
      successCount,
      failedCount,
      pendingCount,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
};

const callPaystack = async (path, options = {}) => {
  if (!PAYSTACK_SECRET_KEY) {
    throw new Error("PAYSTACK_SECRET_KEY is not set in the environment.");
  }
  if (!isLivePaystackSecret()) {
    throw new Error("Server Paystack configuration is still in test mode.");
  }

  const response = await fetch(`https://api.paystack.co${path}`, {
    method: options.method || "GET",
    headers: {
      Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
      "Content-Type": "application/json",
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.status === false) {
    throw new Error(data.message || `Paystack request failed with ${response.status}`);
  }
  return data;
};

const STAFF_PAYROLL_ENABLED =
  String(process.env.ENABLE_STAFF_PAYROLL || "").trim().toLowerCase() === "true";

const requireStaffPayrollEnabled = (req, res, next) => {
  if (!STAFF_PAYROLL_ENABLED) {
    return res.status(503).json({
      error: "Staff Payroll is coming soon and is not enabled for this deployment.",
    });
  }
  next();
};

const formatGhsAmount = (amount) =>
  `GHS ${Number(amount || 0).toLocaleString("en-GH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const normalizeSmsPhone = (phone) => {
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("233")) return digits;
  if (digits.startsWith("0")) return `233${digits.slice(1)}`;
  if (digits.length === 9 && /^[235]\d{8}$/.test(digits)) return `233${digits}`;
  return digits;
};

const extractArkeselMessageIds = (smsData) => {
  const rows = Array.isArray(smsData?.data)
    ? smsData.data
    : smsData?.data
      ? [smsData.data]
      : [];
  return rows
    .map((row) => row?.ID || row?.id || row?.sms_id || row?.message_id || row?.uuid)
    .filter(Boolean)
    .map(String);
};

const scheduleArkeselDeliveryReportLog = ({ apiKey, messageIds, context }) => {
  if (!apiKey || !messageIds.length) return;
  setTimeout(async () => {
    for (const messageId of messageIds) {
      try {
        const reportRes = await fetch(`https://sms.arkesel.com/api/v2/sms/${encodeURIComponent(messageId)}`, {
          headers: { "api-key": apiKey },
        });
        const reportData = await reportRes.json().catch(() => ({}));
        const deliveryStatus = String(reportData?.data?.status || "").toUpperCase();
        const logMethod = deliveryStatus.includes("PENDING APPROVAL") ? console.warn : console.log;
        logMethod("[SMS Receipt] Arkesel delivery report:", JSON.stringify({
          ...context,
          messageId,
          statusCode: reportRes.status,
          report: reportData,
        }, null, 2));
      } catch (err) {
        console.warn("[SMS Receipt] Arkesel delivery report lookup failed:", {
          ...context,
          messageId,
          error: err?.message || String(err),
        });
      }
    }
  }, 20000);
};

const sendSmsWithWallet = async ({ schoolId, phone, message }) => {
  const arkeselKey = process.env.ARKESEL_API_KEY;
  if (!arkeselKey) {
    return { success: false, skipped: true, error: "ARKESEL_API_KEY is not configured." };
  }

  const normalizedPhone = normalizeSmsPhone(phone);
  if (!normalizedPhone) {
    return { success: false, skipped: true, error: "No valid SMS phone number." };
  }

  const resolvedSchoolId = String(schoolId || "").trim();
  if (!resolvedSchoolId) {
    return { success: false, skipped: true, error: "School ID is missing for SMS wallet lookup." };
  }

  const db = admin.firestore();
  const schoolRef = db.collection("schools").doc(resolvedSchoolId);
  const smsConfigSnap = await db.collection("settings").doc("platform_sms").get();
  const smsConfig = smsConfigSnap.exists ? smsConfigSnap.data() || {} : {};
  const retailRate = Number(smsConfig.retailRatePerSms ?? 0.05);
  const messageCost = Number.isFinite(retailRate) && retailRate > 0 ? retailRate : 0.05;
  const senderId = smsConfig.providerSenderId || process.env.ARKESEL_SENDER_ID || "SMGH";
  const reservation = await db.runTransaction(async (tx) => {
    const schoolSnap = await tx.get(schoolRef);
    const balance = Number(schoolSnap.data()?.smsWallet?.balance || 0);
    if (balance < messageCost) {
      return { reserved: false, balance, messageCost };
    }
    tx.update(schoolRef, {
      "smsWallet.balance": balance - messageCost,
      "smsWallet.lastSendAt": Date.now(),
    });
    return { reserved: true, balance, messageCost };
  });

  if (!reservation.reserved) {
    return {
      success: false,
      skipped: true,
      error: `Insufficient SMS wallet balance. Sending requires GHS ${messageCost.toFixed(2)}, but the current balance is GHS ${Number(reservation.balance || 0).toFixed(2)}.`,
    };
  }

  try {
    const smsRes = await fetch("https://sms.arkesel.com/api/v2/sms/send", {
      method: "POST",
      headers: {
        "api-key": arkeselKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sender: senderId,
        message,
        recipients: [normalizedPhone],
      }),
    });
    const smsData = await smsRes.json().catch(() => ({}));
    const messageIds = extractArkeselMessageIds(smsData);
    const logContext = {
      schoolId: resolvedSchoolId,
      phone: normalizedPhone,
      sender: senderId,
    };
    console.log("[SMS Receipt] Arkesel response:", JSON.stringify({
      ...logContext,
      statusCode: smsRes.status,
      status: smsData?.status,
      message: smsData?.message,
      messageIds,
      response: smsData,
    }, null, 2));
    if (!smsRes.ok || smsData.status !== "success") {
      await schoolRef.update({
        "smsWallet.balance": admin.firestore.FieldValue.increment(messageCost),
      });
      return {
        success: false,
        error: smsData.message || `Arkesel failed with ${smsRes.status}`,
        providerResponse: smsData,
      };
    }
    scheduleArkeselDeliveryReportLog({
      apiKey: arkeselKey,
      messageIds,
      context: logContext,
    });
    await Promise.all([
      db.collection("settings").doc("platform_sms_summary").set(
        {
          totalSmsSent: admin.firestore.FieldValue.increment(1),
          totalRevenue: admin.firestore.FieldValue.increment(messageCost),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      ),
      db.collection("sms_school_usage").doc(resolvedSchoolId).set(
        {
          schoolId: resolvedSchoolId,
          totalSms: admin.firestore.FieldValue.increment(1),
          totalCost: admin.firestore.FieldValue.increment(messageCost),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      ),
    ]);
    return {
      success: true,
      provider: "arkesel",
      phone: normalizedPhone,
      senderId,
      cost: messageCost,
      messageIds,
      providerMessage: smsData?.message || "",
      providerResponse: smsData,
    };
  } catch (error) {
    await schoolRef.update({
      "smsWallet.balance": admin.firestore.FieldValue.increment(messageCost),
    });
    return { success: false, error: error.message || "SMS send failed." };
  }
};

const sendStaffPayrollNotification = async (paymentId) => {
  const db = admin.firestore();
  const paymentRef = db.collection("payrollPayments").doc(String(paymentId));
  const paymentSnap = await paymentRef.get();
  if (!paymentSnap.exists) return { success: false, skipped: true, error: "Payment not found." };

  const payment = paymentSnap.data() || {};
  if (payment.status !== "success") {
    return { success: false, skipped: true, error: "Payment is not successful yet." };
  }
  if (payment.notificationStatus === "sent") {
    return { success: true, skipped: true, channel: payment.notificationChannel || null };
  }

  let staffPhone = String(payment.staffPhoneNumber || "").trim();
  if (!staffPhone && payment.staffId) {
    const staffSnap = await db.collection("users").doc(String(payment.staffId)).get();
    staffPhone = String(staffSnap.data()?.phoneNumber || "").trim();
  }
  if (!staffPhone) {
    await paymentRef.set(
      {
        notificationStatus: "skipped",
        notificationError: "No staff phone number on profile.",
        notificationUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    return { success: false, skipped: true, error: "No staff phone number." };
  }

  const [schoolSnap, runSnap] = await Promise.all([
    db.collection("schools").doc(String(payment.schoolId)).get(),
    payment.payrollRunId
      ? db.collection("payrollRuns").doc(String(payment.payrollRunId)).get()
      : Promise.resolve(null),
  ]);
  const schoolName = schoolSnap.data()?.name || "Your school";
  const period = runSnap?.exists ? runSnap.data()?.period : "";
  const referenceText = payment.transferReference
    ? ` Reference: ${payment.transferReference}.`
    : "";
  const message = [
    `Hello ${payment.staffName || "Staff"},`,
    `${schoolName} has paid your staff salary${period ? ` for ${period}` : ""}.`,
    `Amount: ${formatGhsAmount(payment.amount)}.`,
    `Please check your bank or MoMo account.${referenceText}`,
  ].join(" ");

  await paymentRef.set(
    {
      notificationStatus: "sending",
      notificationUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  let whatsappResult = { success: false, skipped: true, error: "WhatsApp not attempted." };
  try {
    const svc = await loadWhatsAppService();
    const readiness = svc?.ensureWhatsAppReady
      ? await svc.ensureWhatsAppReady()
      : { ready: false, status: "unavailable" };
    if (svc?.sendWhatsAppMessage && readiness.ready) {
      whatsappResult = await svc.sendWhatsAppMessage(staffPhone, message);
    } else {
      whatsappResult = {
        success: false,
        skipped: true,
        error: `WhatsApp is not ready (${readiness.status || "unavailable"}).`,
      };
    }
  } catch (error) {
    whatsappResult = { success: false, error: error.message || "WhatsApp send failed." };
  }

  if (whatsappResult.success) {
    await paymentRef.set(
      {
        notificationStatus: "sent",
        notificationChannel: "whatsapp",
        notificationPhone: normalizeSmsPhone(staffPhone),
        notificationSentAt: admin.firestore.FieldValue.serverTimestamp(),
        notificationUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
        notificationError: null,
      },
      { merge: true },
    );
    return { success: true, channel: "whatsapp" };
  }

  const smsResult = await sendSmsWithWallet({
    schoolId: payment.schoolId,
    phone: staffPhone,
    message,
  });

  await paymentRef.set(
    {
      notificationStatus: smsResult.success ? "sent" : "failed",
      notificationChannel: smsResult.success ? "sms" : null,
      notificationPhone: normalizeSmsPhone(staffPhone),
      notificationSentAt: smsResult.success
        ? admin.firestore.FieldValue.serverTimestamp()
        : payment.notificationSentAt || null,
      notificationUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
      notificationError: smsResult.success
        ? null
        : smsResult.error || whatsappResult.error || "Notification failed.",
      whatsappNotificationError: whatsappResult.error || null,
      smsNotificationError: smsResult.error || null,
    },
    { merge: true },
  );

  return smsResult.success
    ? { success: true, channel: "sms" }
    : { success: false, error: smsResult.error || whatsappResult.error };
};

app.get("/api/payroll/banks", authMiddleware, requireStaffPayrollEnabled, async (req, res) => {
  try {
    const caller = await resolveSchoolAdmin(req, res);
    if (!caller) return;
    const type = String(req.query.type || "mobile_money").trim();
    if (!["mobile_money", "ghipss"].includes(type)) {
      return res.status(400).json({ error: "Invalid payout account type." });
    }

    const data = await callPaystack(
      `/bank?currency=GHS&type=${encodeURIComponent(type)}`,
    );
    const banks = Array.isArray(data.data)
      ? data.data.map((bank) => ({
          name: bank.name,
          code: bank.code,
          type: bank.type || type,
        }))
      : [];
    return res.json({ success: true, banks });
  } catch (error) {
    console.error("[Payroll banks] Error:", error);
    return res.status(500).json({ error: error.message || "Failed to load payout providers." });
  }
});

app.get("/api/payroll/overview", authMiddleware, requireStaffPayrollEnabled, async (req, res) => {
  try {
    const caller = await resolveSchoolAdmin(req, res);
    if (!caller) return;
    const db = admin.firestore();
    const [profilesSnap, runsSnap, paymentsSnap] = await Promise.all([
      db.collection("staffPaymentProfiles").where("schoolId", "==", caller.schoolId).get(),
      db.collection("payrollRuns").where("schoolId", "==", caller.schoolId).get(),
      db.collection("payrollPayments").where("schoolId", "==", caller.schoolId).get(),
    ]);

    const mapDoc = (docSnap) => ({ id: docSnap.id, ...docSnap.data() });
    const byCreatedDesc = (a, b) =>
      Number(b.createdAt?.toMillis?.() || b.createdAt || 0) -
      Number(a.createdAt?.toMillis?.() || a.createdAt || 0);

    return res.json({
      success: true,
      profiles: profilesSnap.docs.map(mapDoc),
      runs: runsSnap.docs.map(mapDoc).sort(byCreatedDesc).slice(0, 20),
      payments: paymentsSnap.docs.map(mapDoc).sort(byCreatedDesc).slice(0, 100),
    });
  } catch (error) {
    console.error("[Payroll overview] Error:", error);
    return res.status(500).json({ error: "Failed to load payroll overview." });
  }
});

app.post("/api/payroll/profiles", authMiddleware, requireStaffPayrollEnabled, async (req, res) => {
  try {
    const caller = await resolveSchoolAdmin(req, res);
    if (!caller) return;
    const {
      staffId,
      staffName,
      staffEmail,
      staffPhoneNumber,
      paymentMethod,
      accountName,
      accountNumber,
      bankCode,
      bankName,
      salaryAmount,
    } = req.body || {};

    if (!staffId || !staffName || !accountName || !accountNumber || !bankCode) {
      return res.status(400).json({ error: "Staff name and payout account details are required." });
    }
    if (!["mobile_money", "ghipss"].includes(String(paymentMethod))) {
      return res.status(400).json({ error: "Choose Mobile Money or Bank Account." });
    }
    const salary = toMoneyAmount(salaryAmount);
    if (salary <= 0) {
      return res.status(400).json({ error: "Enter a valid salary amount." });
    }

    const staffSnap = await admin.firestore().collection("users").doc(String(staffId)).get();
    const staff = staffSnap.exists ? staffSnap.data() || {} : {};
    if (staff.schoolId !== caller.schoolId || staff.role !== "teacher") {
      return res.status(403).json({ error: "This staff member does not belong to your school." });
    }

    const recipientPayload = {
      type: paymentMethod,
      name: accountName,
      account_number: String(accountNumber).replace(/\s+/g, ""),
      bank_code: bankCode,
      currency: "GHS",
      metadata: {
        schoolId: caller.schoolId,
        staffId,
        staffName,
      },
    };
    const recipientData = await callPaystack("/transferrecipient", {
      method: "POST",
      body: recipientPayload,
    });
    const recipientCode = recipientData?.data?.recipient_code;
    if (!recipientCode) {
      return res.status(400).json({ error: "Paystack did not return a transfer recipient code." });
    }

    const profileRef = admin.firestore().collection("staffPaymentProfiles").doc(String(staffId));
    const profile = {
      schoolId: caller.schoolId,
      staffId: String(staffId),
      staffName: String(staffName).trim(),
      staffEmail: staffEmail || staff.email || null,
      staffPhoneNumber: String(staffPhoneNumber || staff.phoneNumber || "").trim() || null,
      paymentMethod,
      accountName: String(accountName).trim(),
      accountNumberMasked: maskAccountNumber(accountNumber),
      bankCode: String(bankCode).trim(),
      bankName: String(bankName || bankCode).trim(),
      salaryAmount: salary,
      recipientCode,
      isVerified: true,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: caller.uid,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    await profileRef.set(profile, { merge: true });
    await logActivity({
      eventType: "staff_payroll_profile_saved",
      schoolId: caller.schoolId,
      actorUid: caller.uid,
      actorRole: "school_admin",
      entityId: String(staffId),
      meta: { staffName, paymentMethod, bankName, salary },
    });
    return res.json({ success: true, profile: { id: profileRef.id, ...profile } });
  } catch (error) {
    console.error("[Payroll profile] Error:", error);
    return res.status(500).json({ error: error.message || "Failed to save payroll profile." });
  }
});

app.post("/api/payroll/runs", authMiddleware, requireStaffPayrollEnabled, async (req, res) => {
  try {
    const caller = await resolveSchoolAdmin(req, res);
    if (!caller) return;
    const period = String(req.body?.period || "").trim();
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!period) return res.status(400).json({ error: "Payroll period is required." });
    if (!items.length) return res.status(400).json({ error: "Select at least one staff member." });

    const db = admin.firestore();
    const duplicateSnap = await db
      .collection("payrollRuns")
      .where("schoolId", "==", caller.schoolId)
      .where("period", "==", period)
      .where("status", "in", ["draft", "processing", "completed", "partial"])
      .limit(1)
      .get();
    if (!duplicateSnap.empty) {
      return res.status(400).json({ error: "A payroll run already exists for this period." });
    }

    const runRef = db.collection("payrollRuns").doc();
    const payments = [];
    let totalAmount = 0;
    const batch = db.batch();

    for (const item of items) {
      const profileSnap = await db.collection("staffPaymentProfiles").doc(String(item.staffId)).get();
      if (!profileSnap.exists) continue;
      const profile = profileSnap.data() || {};
      if (profile.schoolId !== caller.schoolId || !profile.recipientCode) continue;
      const allowance = toMoneyAmount(item.allowance || 0);
      const deduction = toMoneyAmount(item.deduction || 0);
      const baseAmount = toMoneyAmount(item.amount || profile.salaryAmount);
      const netPay = Math.max(0, toMoneyAmount(baseAmount + allowance - deduction));
      if (netPay <= 0) continue;
      totalAmount += netPay;
      const paymentRef = db.collection("payrollPayments").doc();
      const payment = {
        id: paymentRef.id,
        schoolId: caller.schoolId,
        payrollRunId: runRef.id,
        staffId: profile.staffId,
        staffName: profile.staffName,
        staffPhoneNumber: profile.staffPhoneNumber || null,
        amount: netPay,
        baseAmount,
        allowance,
        deduction,
        recipientCode: profile.recipientCode,
        status: "draft",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      payments.push(payment);
      batch.set(paymentRef, payment);
    }

    if (!payments.length || totalAmount <= 0) {
      return res.status(400).json({ error: "No valid staff payment profiles were selected." });
    }

    const run = {
      id: runRef.id,
      schoolId: caller.schoolId,
      period,
      status: "draft",
      totalAmount: toMoneyAmount(totalAmount),
      staffCount: payments.length,
      createdBy: caller.uid,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    batch.set(runRef, run);
    await batch.commit();
    await logActivity({
      eventType: "payroll_run_created",
      schoolId: caller.schoolId,
      actorUid: caller.uid,
      actorRole: "school_admin",
      entityId: runRef.id,
      meta: { period, totalAmount: run.totalAmount, staffCount: payments.length },
    });
    return res.json({ success: true, run, payments });
  } catch (error) {
    console.error("[Payroll run create] Error:", error);
    return res.status(500).json({ error: error.message || "Failed to create payroll run." });
  }
});

app.post("/api/payroll/runs/:runId/pay", authMiddleware, requireStaffPayrollEnabled, async (req, res) => {
  try {
    const caller = await resolveSchoolAdmin(req, res);
    if (!caller) return;
    if (String(req.body?.confirmation || "").trim().toUpperCase() !== "PAY STAFF") {
      return res.status(400).json({ error: "Type PAY STAFF to confirm this payroll payout." });
    }

    const db = admin.firestore();
    const runRef = db.collection("payrollRuns").doc(String(req.params.runId));
    const runSnap = await runRef.get();
    if (!runSnap.exists) return res.status(404).json({ error: "Payroll run not found." });
    const run = runSnap.data() || {};
    if (run.schoolId !== caller.schoolId) return res.status(403).json({ error: "Forbidden." });
    if (run.status !== "draft") {
      return res.status(400).json({ error: "Only draft payroll runs can be paid." });
    }

    const paymentsSnap = await db
      .collection("payrollPayments")
      .where("payrollRunId", "==", runRef.id)
      .where("schoolId", "==", caller.schoolId)
      .get();
    const paymentDocs = paymentsSnap.docs.filter((docSnap) => docSnap.data()?.status === "draft");
    if (!paymentDocs.length) {
      return res.status(400).json({ error: "No draft payments found for this payroll run." });
    }

    await runRef.set(
      {
        status: "processing",
        processedAt: admin.firestore.FieldValue.serverTimestamp(),
        processedBy: caller.uid,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    const results = [];
    for (const paymentDoc of paymentDocs) {
      const payment = paymentDoc.data() || {};
      const reference = `PAYROLL-${runRef.id.slice(0, 8)}-${paymentDoc.id.slice(0, 8)}-${Date.now()}`;
      try {
        const transferData = await callPaystack("/transfer", {
          method: "POST",
          body: {
            source: "balance",
            amount: Math.round(Number(payment.amount || 0) * 100),
            recipient: payment.recipientCode,
            reference,
            reason: `Staff salary - ${run.period}`,
            currency: "GHS",
          },
        });
        const status = transferData?.data?.status || "pending";
        await paymentDoc.ref.set(
          {
            status,
            transferReference: reference,
            paystackTransferCode: transferData?.data?.transfer_code || null,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
        if (status === "success") {
          try {
            await sendStaffPayrollNotification(paymentDoc.id);
          } catch (notificationError) {
            console.error("[Payroll notification] Error:", notificationError?.message || notificationError);
          }
        }
        results.push({ id: paymentDoc.id, ...payment, status, transferReference: reference });
      } catch (transferError) {
        await paymentDoc.ref.set(
          {
            status: "failed",
            transferReference: reference,
            failureReason: transferError.message || "Transfer failed",
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
        results.push({
          id: paymentDoc.id,
          ...payment,
          status: "failed",
          transferReference: reference,
          failureReason: transferError.message || "Transfer failed",
        });
      }
    }

    await refreshPayrollRunStatus(runRef.id);
    const refreshedRun = await runRef.get();
    await logActivity({
      eventType: "payroll_run_processed",
      schoolId: caller.schoolId,
      actorUid: caller.uid,
      actorRole: "school_admin",
      entityId: runRef.id,
      meta: { period: run.period, totalAmount: run.totalAmount, staffCount: paymentDocs.length },
    });
    return res.json({
      success: true,
      run: { id: refreshedRun.id, ...refreshedRun.data() },
      payments: results,
    });
  } catch (error) {
    console.error("[Payroll run pay] Error:", error);
    return res.status(500).json({ error: error.message || "Failed to process payroll." });
  }
});

app.post("/api/payroll/payments/:paymentId/finalize", authMiddleware, requireStaffPayrollEnabled, async (req, res) => {
  try {
    const caller = await resolveSchoolAdmin(req, res);
    if (!caller) return;
    const otp = String(req.body?.otp || "").trim();
    if (!otp) return res.status(400).json({ error: "Transfer OTP is required." });

    const db = admin.firestore();
    const paymentRef = db.collection("payrollPayments").doc(String(req.params.paymentId));
    const paymentSnap = await paymentRef.get();
    if (!paymentSnap.exists) return res.status(404).json({ error: "Payroll payment not found." });
    const payment = paymentSnap.data() || {};
    if (payment.schoolId !== caller.schoolId) return res.status(403).json({ error: "Forbidden." });
    if (payment.status !== "otp" || !payment.paystackTransferCode) {
      return res.status(400).json({ error: "This payroll payment is not waiting for an OTP." });
    }

    const finalizeData = await callPaystack("/transfer/finalize_transfer", {
      method: "POST",
      body: {
        transfer_code: payment.paystackTransferCode,
        otp,
      },
    });
    const status = finalizeData?.data?.status || "pending";
    await paymentRef.set(
      {
        status,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        finalizedBy: caller.uid,
      },
      { merge: true },
    );
    if (status === "success") {
      try {
        await sendStaffPayrollNotification(paymentRef.id);
      } catch (notificationError) {
        console.error("[Payroll notification] Error:", notificationError?.message || notificationError);
      }
    }
    if (payment.payrollRunId) {
      await refreshPayrollRunStatus(payment.payrollRunId);
    }
    await logActivity({
      eventType: "payroll_transfer_finalized",
      schoolId: caller.schoolId,
      actorUid: caller.uid,
      actorRole: "school_admin",
      entityId: paymentRef.id,
      meta: { payrollRunId: payment.payrollRunId, staffId: payment.staffId, status },
    });
    const updatedSnap = await paymentRef.get();
    return res.json({ success: true, payment: { id: updatedSnap.id, ...updatedSnap.data() } });
  } catch (error) {
    console.error("[Payroll transfer finalize] Error:", error);
    return res.status(500).json({ error: error.message || "Failed to finalize payroll transfer." });
  }
});

/**
 * Reset School Admin Password
 * POST /api/superadmin/reset-school-admin-password
 */
app.post(
  "/api/superadmin/reset-school-admin-password",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    console.log("Received POST /api/superadmin/reset-school-admin-password");
    console.log("Caller (super_admin):", req.user.email);

    try {
      const { adminUid } = req.body;

      if (!adminUid) {
        return res.status(400).json({ error: "adminUid is required" });
      }

      const userRecord = await admin.auth().getUser(adminUid);
      if (!userRecord.email) {
        return res.status(400).json({ error: "Admin email not found" });
      }

      const resetLink = await admin
        .auth()
        .generatePasswordResetLink(userRecord.email);

      await logActivity({
        eventType: "school_admin_password_reset",
        schoolId: null,
        actorUid: req.user.uid,
        actorRole: "super_admin",
        entityId: adminUid,
        meta: { email: userRecord.email },
      });

      clearSuperAdminViewCache();
      return res.json({
        success: true,
        email: userRecord.email,
        resetLink,
        message: "Password reset link generated successfully",
      });
    } catch (error) {
      console.error("Error resetting admin password:", error.message);
      return res.status(500).json({
        error: error.message || "Failed to reset admin password",
      });
    }
  },
);

/**
 * Delete School Admin
 * POST /api/superadmin/delete-school-admin
 */
app.post(
  "/api/superadmin/delete-school-admin",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    console.log("Received POST /api/superadmin/delete-school-admin");
    console.log("Caller (super_admin):", req.user.email);

    try {
      const { adminUid } = req.body;

      if (!adminUid) {
        return res.status(400).json({ error: "adminUid is required" });
      }

      const userRecord = await admin.auth().getUser(adminUid);
      const userDoc = await admin.firestore().collection("users").doc(adminUid).get();
      const userData = userDoc.exists ? userDoc.data() : {};
      const role = String(userData?.role || userRecord.customClaims?.role || "");

      if (role !== "school_admin") {
        return res
          .status(403)
          .json({ error: "Only school admin accounts can be deleted here" });
      }

      await admin.auth().deleteUser(adminUid);
      await admin.firestore().collection("users").doc(adminUid).delete();

      await logActivity({
        eventType: "school_admin_deleted",
        schoolId: String(userData?.schoolId || ""),
        actorUid: req.user.uid,
        actorRole: "super_admin",
        entityId: adminUid,
        meta: { email: userRecord.email },
      });

      clearSuperAdminViewCache();
      return res.json({
        success: true,
        email: userRecord.email,
        message: "School admin account deleted successfully",
      });
    } catch (error) {
      console.error("Error deleting admin account:", error.message);
      return res.status(500).json({
        error: error.message || "Failed to delete admin account",
      });
    }
  },
);

/**
 * Update School Admin Email
 * POST /api/superadmin/update-school-admin-email
 */
app.post(
  "/api/superadmin/update-school-admin-email",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    console.log("Received POST /api/superadmin/update-school-admin-email");
    console.log("Caller (super_admin):", req.user.email);

    try {
      const { adminUid, newEmail, fullName } = req.body;

      if (!adminUid || !newEmail) {
        return res
          .status(400)
          .json({ error: "adminUid and newEmail are required" });
      }

      const trimmedEmail = String(newEmail).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
        return res.status(400).json({ error: "Invalid email address" });
      }

      const userRecord = await admin.auth().getUser(adminUid);

      if (!userRecord) {
        return res.status(404).json({ error: "Admin user not found" });
      }

      if (userRecord.email && userRecord.email !== trimmedEmail) {
        try {
          const existing = await admin.auth().getUserByEmail(trimmedEmail);
          if (existing.uid !== adminUid) {
            return res
              .status(400)
              .json({ error: "A user with this email already exists" });
          }
        } catch (error) {
          if (error.code !== "auth/user-not-found") {
            throw error;
          }
        }
      }

      await admin.auth().updateUser(adminUid, {
        email: trimmedEmail,
        ...(fullName ? { displayName: String(fullName).trim() } : {}),
      });

      const userDocRef = admin.firestore().collection("users").doc(adminUid);
      await userDocRef.set(
        {
          email: trimmedEmail,
          ...(fullName ? { fullName: String(fullName).trim() } : {}),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );

      await logActivity({
        eventType: "school_admin_email_updated",
        schoolId: null,
        actorUid: req.user.uid,
        actorRole: "super_admin",
        entityId: adminUid,
        meta: { email: trimmedEmail },
      });

      clearSuperAdminViewCache();
      return res.json({
        success: true,
        email: trimmedEmail,
        message: "Admin email updated successfully",
      });
    } catch (error) {
      console.error("Error updating admin email:", error.message || error);
      return res.status(500).json({
        error: error.message || "Failed to update admin email",
      });
    }
  },
);

/**
 * Provision Missing User Profile
 * POST /api/superadmin/provision-user
 * For backfilling existing Auth-only users with Firestore profiles
 */
app.post(
  "/api/superadmin/provision-user",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    console.log("Received POST /api/superadmin/provision-user");
    console.log("Caller (super_admin):", req.user.email);

    try {
      const { uid, role, schoolId, fullName, email } = req.body;

      // Validate input
      if (!uid || !role || !fullName || !email) {
        return res.status(400).json({
          error: "Missing required fields: uid, role, fullName, email",
        });
      }

      // Verify the user exists in Firebase Auth
      try {
        await admin.auth().getUser(uid);
      } catch (error) {
        return res.status(404).json({
          error: "User not found in Firebase Auth",
        });
      }

      // Check if Firestore doc already exists
      const existingDoc = await admin
        .firestore()
        .collection("users")
        .doc(uid)
        .get();

      if (existingDoc.exists) {
        return res.status(400).json({
          error: "User profile already exists in Firestore",
        });
      }

      // Create Firestore document
      const userData = {
        fullName: fullName.trim(),
        email: email.trim(),
        role: role.trim(),
        ...(schoolId && { schoolId: schoolId.trim() }),
        status: "active",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      await admin.firestore().collection("users").doc(uid).set(userData);

      console.log(`Firestore profile created for user ${uid}`);

      await logActivity({
        eventType: "user_provisioned",
        schoolId: schoolId || null,
        actorUid: req.user.uid,
        actorRole: "super_admin",
        entityId: uid,
        meta: { role, email: email.trim(), fullName: fullName.trim() },
      });

      clearSuperAdminViewCache();
      return res.json({
        success: true,
        uid,
        message: "User profile provisioned successfully",
      });
    } catch (error) {
      console.error("Error provisioning user:", error.message);
      return res.status(500).json({
        error: error.message || "Failed to provision user",
      });
    }
  },
);

/**
 * Middleware: Check for school_admin or super_admin role
 */
async function schoolAdminMiddleware(req, res, next) {
  const { uid } = req.user;
  try {
    const callerDoc = await admin
      .firestore()
      .collection("users")
      .doc(uid)
      .get();

    if (!callerDoc.exists) {
      return res.status(403).json({
        error:
          "Forbidden: Your admin account is not provisioned. Contact your Super Admin.",
      });
    }

    const { role, schoolId } = callerDoc.data();

    if (role !== "school_admin") {
      res.status(403).json({
        error: "Forbidden: Only school admins can perform this action",
      });
      return;
    }

    if (!schoolId) {
      res.status(400).json({
        error:
          "Your admin profile is missing schoolId. Please contact support.",
      });
      return;
    }

    req.callerDoc = callerDoc.data();
    next();
  } catch (error) {
    console.error("Error checking admin role:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

/**
 * Create Teacher Account
 * POST /api/createTeacher
 */
app.post(
  "/api/createTeacher",
  authLimiter,
  authMiddleware,
  schoolAdminMiddleware,
  async (req, res) => {
    console.log("Received /api/createTeacher request from", req.user.email);

    try {
      const { fullName, email, password, assignedClassIds } = req.body;
      const callerId = req.user.uid;
      const callerSchoolId = req.callerDoc.schoolId;

      // Validate input
      if (!fullName || !email) {
        return res
          .status(400)
          .json({ error: "Missing required fields: fullName, email" });
      }

      if (!callerSchoolId) {
        return res.status(400).json({
          error:
            "Your admin profile is missing schoolId. Please contact support.",
        });
      }

      // Check if email already exists
      try {
        await admin.auth().getUserByEmail(email);
        return res
          .status(400)
          .json({ error: "A user with this email already exists" });
      } catch (error) {
        if (error.code !== "auth/user-not-found") {
          throw error;
        }
      }

      // Validate password if provided
      if (password && password.length < 6) {
        return res
          .status(400)
          .json({ error: "Password must be at least 6 characters long" });
      }

      // Determine password and whether to send reset email
      const authPassword =
        password || Math.random().toString(36).slice(-12) + "Aa1!";
      const sendResetEmail = !password;

      // Create Auth user
      const userRecord = await admin.auth().createUser({
        email: email.trim(),
        password: authPassword,
        displayName: fullName.trim(),
      });

      console.log("Auth user created with uid:", userRecord.uid);

      // Create Firestore document
      const userData = {
        id: userRecord.uid,
        fullName: fullName.trim(),
        email: email.trim(),
        role: "teacher",
        schoolId: callerSchoolId,
        assignedClassIds: Array.isArray(assignedClassIds)
          ? assignedClassIds
          : [],
        status: "active",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      await admin
        .firestore()
        .collection("users")
        .doc(userRecord.uid)
        .set(userData);

      // Generate password reset link if needed
      let resetLink = null;
      if (sendResetEmail) {
        resetLink = await admin.auth().generatePasswordResetLink(email);
      }

      // Generate email verification link
      let emailVerificationLink = "";
      const requestOrigin = normalizeOriginValue(
        req.headers.origin || "",
      );
      const configuredAppOrigin = normalizeOriginValue(
        process.env.PUBLIC_APP_URL ||
          process.env.FRONTEND_URL ||
          process.env.CLIENT_URL ||
          process.env.APP_URL ||
          "https://school-manager-gh.web.app",
      );
      const origin =
        requestOrigin && isAllowedOrigin(requestOrigin)
          ? requestOrigin
          : configuredAppOrigin || "https://school-manager-gh.web.app";
      const verificationContinueUrl = `${origin}/?${new URLSearchParams({
        authAction: "emailVerified",
        email: email.trim(),
      }).toString()}`;

      try {
        emailVerificationLink = await retryFirebaseAdminNetworkCall(
          "generate teacher verification email link",
          () =>
            admin.auth().generateEmailVerificationLink(email.trim(), {
              url: verificationContinueUrl,
              handleCodeInApp: true,
            }),
        );
      } catch (linkError) {
        console.error(
          "[CreateTeacher] Failed to generate email verification link:",
          linkError?.message || linkError,
        );
        // Continue without verification email — administrator can use Resend Verification later
      }

      // Send verification email via Resend (same template as /api/public/resend-verification-email)
      const resendKey = RESEND_API_KEY;
      const resendFrom = RESEND_FROM_EMAIL;
      if (resendKey && resendFrom && emailVerificationLink) {
        try {
          let displayName = fullName.trim();
          // Try to get display name from user profile if available
          try {
            const userDoc = await admin.firestore()
              .collection("users")
              .doc(userRecord.uid)
              .get();
            if (userDoc.exists) {
              displayName = userDoc.data()?.fullName || fullName.trim();
            }
          } catch (_profileError) {
            // Ignore — use provided fullName
          }

          const from = RESEND_FROM_NAME
            ? `${RESEND_FROM_NAME} <${resendFrom}>`
            : resendFrom;

          const html = `
            <!DOCTYPE html>
            <html>
            <head>
              <meta charset="UTF-8">
              <meta name="viewport" content="width=device-width, initial-scale=1.0">
              <style>
                body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
                table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
                img { -ms-interpolation-mode: bicubic; border: 0; height: auto; line-height: 100%; outline: none; text-decoration: none; }
                body { margin: 0; padding: 0; width: 100% !important; min-width: 100%; background-color: #f3f4f6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; }
                .email-body { width: 100%; }
                .email-wrapper { width: 100%; max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 16px; overflow: hidden; }
                .header { background: linear-gradient(135deg, #0B4A82, #1160A8); padding: 32px 20px; text-align: center; }
                .logo img { height: 48px; width: auto; display: block; margin: 0 auto; }
                .header-title { color: #ffffff; font-size: 24px; font-weight: 700; line-height: 1.3; margin: 20px 0 0; }
                .content { padding: 32px 20px; color: #0f172a; }
                .content p { font-size: 16px; line-height: 1.6; margin: 0 0 16px; }
                .greeting { font-weight: 600; }
                .description { color: #475569; margin-bottom: 24px; }
                .button-container { text-align: center; }
                .cta-button { display: inline-block; background: #0B4A82; color: #ffffff !important; text-decoration: none; border-radius: 999px; padding: 14px 28px; font-size: 15px; font-weight: 700; min-width: 200px; }
                .link-text { color: #64748B; font-size: 13px; line-height: 1.6; word-break: break-all; }
                .link-text a { color: #0B4A82; text-decoration: none; }
                .footer { background: #F8FAFC; padding: 16px 20px; text-align: center; color: #94A3B8; font-size: 12px; }
                .footer p { margin: 0; }
                @media screen and (max-width: 600px) {
                  .email-wrapper { border-radius: 0; }
                  .header { padding: 24px 16px; }
                  .header-title { font-size: 20px; }
                  .content { padding: 24px 16px; }
                  .cta-button { width: 100% !important; max-width: 100%; box-sizing: border-box; }
                }
              </style>
            </head>
            <body>
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" class="email-body">
                <tr>
                  <td align="center" style="padding: 20px;">
                    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" class="email-wrapper">
                      <tr>
                        <td class="header">
                          <div class="logo">
                            <img src="https://school-manager-gh.web.app/logo.png" alt="School Manager GH" width="48" style="display:block; margin:0 auto;" />
                          </div>
                          <h1 class="header-title">Verify your School Manager GH account</h1>
                        </td>
                      </tr>
                      <tr>
                        <td class="content">
                          <p class="greeting">Hi ${escapeHtml(displayName)},</p>
                          <p class="description">Click the button below to verify your email address and activate your school workspace.</p>
                          <div class="button-container">
                            <a href="${escapeHtml(emailVerificationLink)}" class="cta-button">Verify Email Address</a>
                          </div>
                          <p class="link-text">If the button does not work, copy and paste this link into your browser:<br /><a href="${escapeHtml(emailVerificationLink)}">${escapeHtml(emailVerificationLink)}</a></p>
                        </td>
                      </tr>
                      <tr>
                        <td class="footer">
                          <p>School Manager GH</p>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </body>
            </html>
          `;

          const text = [
            `Hi ${displayName},`,
            "",
            "Click this link to verify your School Manager GH account:",
            emailVerificationLink,
            "",
            "School Manager GH",
          ].join("\n");

          const response = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${resendKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              from,
              to: [email.trim()],
              subject: "Verify your School Manager GH account",
              text,
              html,
            }),
          });
          let resBody = null;
          try {
            resBody = await response.json();
          } catch (parseErr) {
            resBody = { parseError: true, raw: "(non-json response)" };
          }
          if (!response.ok) {
            const providerMessage =
              (resBody && (resBody.message || resBody.error || JSON.stringify(resBody))) ||
              `Resend failed with ${response.status}`;
            console.error(
              "[CreateTeacher] Resend provider rejected verification email:",
              {
                status: response.status,
                email: email.trim(),
                providerResponse: resBody,
                message: providerMessage,
              },
            );
            // Verification link was generated but email delivery failed — continue
            // and still report success so admin can use Resend Verification later
          }
        } catch (sendError) {
          console.error(
            "[CreateTeacher] Failed to send verification email:",
            sendError?.message || sendError,
          );
        }
      }

      // Log activity
      await logActivity({
        eventType: "teacher_created",
        schoolId: callerSchoolId,
        actorUid: callerId,
        actorRole: "school_admin",
        entityId: userRecord.uid,
        meta: { email: email.trim(), fullName: fullName.trim() },
      });

      // Return success
      res.json({
        success: true,
        teacherUid: userRecord.uid,
        ...(sendResetEmail && { resetLink }),
        emailVerificationLinkGenerated: Boolean(emailVerificationLink),
        message: "Teacher account created successfully",
      });
    } catch (error) {
      console.error("Error creating teacher:", error);
      res.status(500).json({
        error: error.message || "Failed to create teacher account",
      });
    }
  },
);

/**
 * Health check endpoint
 */
/**
 * Public Marketing Endpoints
 */
app.post("/api/public/book-demo", async (req, res) => {
  try {
    const {
      fullName,
      schoolName,
      role,
      phone,
      email,
      studentCount,
      schoolType,
      preferredDate,
      preferredTime,
      message,
      source,
    } = req.body;

    const safeFullName = String(fullName || "").trim();
    const safeSchoolName = String(schoolName || "").trim();
    const safeEmail = String(email || "").trim().toLowerCase();

    if (!safeFullName || !safeSchoolName || !safeEmail) {
      return res.status(400).json({
        error: "Full name, school name, and email are required.",
      });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(safeEmail)) {
      return res.status(400).json({ error: "Please enter a valid email address." });
    }

    const demoDoc = {
      fullName: safeFullName,
      schoolName: safeSchoolName,
      role: String(role || "").trim(),
      phone: String(phone || "").trim(),
      email: safeEmail,
      studentCount: Number(studentCount) || 0,
      schoolType: String(schoolType || "").trim(),
      preferredDate: String(preferredDate || "").trim(),
      preferredTime: String(preferredTime || "").trim(),
      message: String(message || "").trim(),
      source: String(source || "").trim(),
      status: "new",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const demoRef = await admin.firestore().collection("demo_requests").add(demoDoc);
    const notifications = await sendDemoNotifications(demoDoc);
    await demoRef.set(
      {
        notifications,
        notifiedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    if (!notifications.email?.sent) {
      console.warn("[BookDemo] request saved but owner email was not delivered", {
        demoRequestId: demoRef.id,
        email: summarizeNotificationFailure(notifications.email),
      });
    }

    res.json({
      success: true,
      message: notifications.email?.sent
        ? "Demo request received"
        : "Demo request received. Owner email was not delivered, but WhatsApp link is available.",
      demoRequestId: demoRef.id,
      whatsappUrl: notifications.whatsapp?.url,
      notifications,
    });
  } catch (error) {
    console.error("Error booking demo:", error);
    res.status(500).json({ error: error.message || "Failed to book demo" });
  }
});

app.post("/api/public/start-trial", async (req, res) => {
  try {
    const {
      schoolName,
      schoolPhone,
      schoolEmail,
      address,
      schoolType,
      studentEstimate,
      adminFullName,
      adminEmail,
      password,
      academicYear,
      currentTerm,
      onboardingTemplate,
      logoData, // New: base64 logo data
      logoFileName, // New: logo filename
      plan,
      featurePlan,
    } = req.body;

    const safeEmail = String(adminEmail || "").trim().toLowerCase();
    if (!safeEmail) {
      return res.status(400).json({ error: "Admin email is required" });
    }

    try {
      await retryFirebaseAdminNetworkCall("check trial admin email", () =>
        admin.auth().getUserByEmail(safeEmail),
      );
      return res.status(409).json({
        error:
          "A school admin account already exists with this email. Please verify the email or sign in.",
        code: "ADMIN_EMAIL_EXISTS",
      });
    } catch (error) {
      if (error.code !== "auth/user-not-found") {
        throw error;
      }
    }

    if (!password || password.length < 6) {
      return res.status(400).json({ error: "Password must be at least 6 characters long" });
    }

    const schoolRef = admin.firestore().collection("schools").doc();
    const schoolId = schoolRef.id;

    // Store trial logos as Firebase Storage download URLs so they render
    // outside the uploader preview, including dashboards and admin lists.
    let finalLogoUrl = "";
    if (typeof logoData === "string" && logoData.includes("base64,")) {
      try {
        const logoDataMatch = String(logoData).match(
          /^data:(image\/(?:png|jpe?g|webp|gif|svg\+xml));base64,(.+)$/i,
        );
        if (!logoDataMatch) {
          return res.status(400).json({
            error: "Logo must be a PNG, JPG, WEBP, GIF, or SVG image",
          });
        }

        const [, contentType, base64String] = logoDataMatch;
        console.log(`[StartTrial] Processing logo: ${logoFileName} (${base64String.length} chars)`);
        const buffer = Buffer.from(base64String, "base64");
        if (buffer.length > 2 * 1024 * 1024) {
          return res.status(400).json({ error: "Logo size must be less than 2MB" });
        }

        const extensionByType = {
          "image/png": "png",
          "image/jpeg": "jpg",
          "image/jpg": "jpg",
          "image/webp": "webp",
          "image/gif": "gif",
          "image/svg+xml": "svg",
        };
        const ext = extensionByType[contentType.toLowerCase()] || "png";
        const fileName = `schools/${schoolId}/logo/brand.${ext}`;
        const downloadToken = crypto.randomUUID();
        const bucketCandidates = getStorageBucketCandidates();
        if (!bucketCandidates.length) {
          throw new Error("No Firebase Storage bucket is configured for this project.");
        }

        let uploadedBucketName = "";
        let lastBucketError = null;
        for (const bucketName of bucketCandidates) {
          try {
            const bucket = admin.storage().bucket(bucketName);
            const file = bucket.file(fileName);

            console.log("[StartTrial] Saving file to bucket:", bucketName, fileName);
            await file.save(buffer, {
              metadata: {
                contentType,
                cacheControl: "public, max-age=31536000",
                metadata: {
                  firebaseStorageDownloadTokens: downloadToken,
                },
              },
            });

            uploadedBucketName = bucket.name;
            break;
          } catch (bucketError) {
            lastBucketError = bucketError;
            const status = bucketError?.code || bucketError?.status || bucketError?.response?.status;
            console.warn("[StartTrial] Logo upload failed for bucket:", bucketName, status || bucketError?.message || bucketError);
          }
        }

        if (!uploadedBucketName) {
          if (buffer.length <= FIRESTORE_INLINE_LOGO_MAX_BYTES) {
            finalLogoUrl = `data:${contentType};base64,${base64String}`;
            console.warn(
              "[StartTrial] Storage upload failed for all buckets. Using inline logo data URL fallback.",
              {
                bytes: buffer.length,
                attemptedBuckets: bucketCandidates,
              },
            );
          } else {
            const attemptedBuckets = bucketCandidates.join(", ");
            const error = new Error(
              "Logo upload failed because no configured Firebase Storage bucket exists. " +
                `Tried: ${attemptedBuckets}. Configure FIREBASE_STORAGE_BUCKET or create a Firebase Storage bucket.`,
            );
            error.cause = lastBucketError;
            throw error;
          }
        }

        if (uploadedBucketName) {
          finalLogoUrl = `https://firebasestorage.googleapis.com/v0/b/${uploadedBucketName}/o/${encodeURIComponent(fileName)}?alt=media&token=${downloadToken}`;
          console.log("[StartTrial] Logo upload successful. URL:", finalLogoUrl);
        }
      } catch (uploadError) {
        console.error("[StartTrial] Backend logo upload failed:", uploadError);
        return res.status(500).json({
          error:
            uploadError?.message ||
            "Logo upload failed. Please try a smaller image or continue without a logo.",
        });
      }
    }

    const featurePlanSafe = String(featurePlan || "standard").trim().toLowerCase();
    const maxStudents = 0;

    // Calculate trial end date (30 days from now) - store as Firestore Timestamp
    const trialEndDate = new Date();
    trialEndDate.setDate(trialEndDate.getDate() + 30);
    const trialVacationSettings = await readTrialVacationSettings();
    
    const schoolDoc = {
      name: String(schoolName || "").trim(),
      phone: String(schoolPhone || "").trim(),
      email: String(schoolEmail || "").trim().toLowerCase(),
      address: String(address || "").trim(),
      schoolType: String(schoolType || "").trim(),
      studentsCount: 0,
      limits: { maxStudents }, // Enforce hard limits based on plan
      status: "trial_active",
      plan: "trial",
      featurePlan: featurePlanSafe,
      logoUrl: finalLogoUrl, // Store the URL immediately
      onboardingTemplate: String(onboardingTemplate || "default"),
      planEndsAt: admin.firestore.Timestamp.fromDate(trialEndDate),
      ...buildTrialVacationFields(trialVacationSettings),
      billing: {
        status: "trialing",
        postTrialPlan: ["monthly", "termly", "yearly"].includes(
          String(plan || "").trim().toLowerCase(),
        )
          ? String(plan).trim().toLowerCase()
          : "monthly",
      },
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const settingsDoc = {
      academicYear: String(academicYear || "").trim(),
      currentTerm: String(currentTerm || "").trim(),
      logoUrl: finalLogoUrl,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const userRecord = await retryFirebaseAdminNetworkCall(
      "create trial admin auth user",
      () =>
        admin.auth().createUser({
          email: safeEmail,
          password: password,
          displayName: String(adminFullName || "").trim(),
        }),
    );

    const requestOrigin = normalizeOriginValue(req.headers.origin || "");
    const configuredAppOrigin = normalizeOriginValue(
      process.env.PUBLIC_APP_URL ||
        process.env.FRONTEND_URL ||
        process.env.CLIENT_URL ||
        process.env.APP_URL ||
        "https://school-manager-gh.web.app",
    );
    let emailVerificationLink = "";
    let verificationLinkError = null;
    const verificationOrigins = [
      requestOrigin && isAllowedOrigin(requestOrigin) ? requestOrigin : "",
      configuredAppOrigin,
      "https://school-manager-gh.web.app",
    ].filter((origin, index, origins) => origin && origins.indexOf(origin) === index);

    for (const origin of verificationOrigins) {
      const verificationContinueUrl = `${origin}/?${new URLSearchParams({
        authAction: "emailVerified",
        email: safeEmail,
      }).toString()}`;
      try {
        emailVerificationLink = await retryFirebaseAdminNetworkCall(
          "generate trial admin email verification link",
          () =>
            admin.auth().generateEmailVerificationLink(safeEmail, {
              url: verificationContinueUrl,
              handleCodeInApp: true,
            }),
        );
        break;
      } catch (error) {
        verificationLinkError = error;
        console.error(
          "[StartTrial] Failed to generate email verification link for origin:",
          origin,
          error?.message || error,
        );
      }
    }

    // If all origins failed due to rate limiting, queue for retry
    if (!emailVerificationLink && verificationLinkError) {
      const rawError = String(verificationLinkError?.message || "").toUpperCase();
      if (rawError.includes("TOO_MANY_ATTEMPTS_TRY_LATER") || rawError.includes("RATE_LIMIT")) {
        try {
          const queueRef = admin.firestore().collection("email_verification_queue");
          await queueRef.add({
            email: safeEmail,
            displayName: String(adminFullName || "").trim() || "School Admin",
            reason: "TOO_MANY_ATTEMPTS_TRY_LATER",
            attempts: 1,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            nextAttemptAt: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 5 * 60 * 1000)),
          });
          console.warn("[StartTrial] Enqueued verification email due to rate limit:", safeEmail);
        } catch (queueErr) {
          console.error("[StartTrial] Failed to enqueue verification retry:", queueErr);
        }
      }
    }

    const userDoc = {
      fullName: String(adminFullName || "").trim(),
      email: safeEmail,
      role: "school_admin",
      schoolId: schoolId,
      status: "active",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const batch = admin.firestore().batch();
    batch.set(schoolRef, schoolDoc);
    batch.set(admin.firestore().collection("settings").doc(schoolId), settingsDoc);
    batch.set(admin.firestore().collection("users").doc(userRecord.uid), userDoc);

    const onboardingRef = admin.firestore().collection("onboarding_sessions").doc();
    batch.set(onboardingRef, {
      schoolId,
      adminUid: userRecord.uid,
      source: "start_free_trial",
      step: "completed",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await batch.commit();

    // --- Notifications (fire-and-forget, don't block response) ---
    const safeSchoolName = String(schoolName || "").trim() || "Unknown School";
    const safeAdminName  = String(adminFullName || "").trim() || "Unknown";
    const safeSchoolType = String(schoolType || "").trim() || "Not specified";
    const safeSchoolPhone = String(schoolPhone || "").trim() || "Not provided";
    const safeSchoolEmail = String(schoolEmail || "").trim().toLowerCase() || "Not provided";
    const safeAddress = String(address || "").trim() || "Not provided";
    const safeStudentEstimate = studentEstimate || "Not provided";
    const safeFeaturePlan = String(featurePlan || "standard").toUpperCase();
    const safeBillingCycle = String(plan || "trial").toUpperCase();
    const safeAcademicYear = String(academicYear || "").trim() || "N/A";
    const safeCurrentTerm = String(currentTerm || "").trim() || "N/A";

    const trialNotificationText = [
      "New School Registration",
      "",
      `School: ${safeSchoolName}`,
      `School Email: ${safeSchoolEmail}`,
      `School Phone: ${safeSchoolPhone}`,
      `Address: ${safeAddress}`,
      `School Type: ${safeSchoolType}`,
      `Estimated Students: ${safeStudentEstimate}`,
      "",
      `Admin Name: ${safeAdminName}`,
      `Admin Email: ${safeEmail}`,
      "",
      `Feature Plan: ${safeFeaturePlan}`,
      `Billing Cycle: ${safeBillingCycle}`,
      `Academic Year: ${safeAcademicYear}`,
      `Current Term: ${safeCurrentTerm}`,
      "",
      `School ID: ${schoolId}`,
    ].join("\n");

    const trialNotificationHtml = `
      <div style="font-family:Arial,sans-serif;line-height:1.5;color:#0f172a">
        <h2 style="margin:0 0 16px">New School Registration</h2>
        <table cellpadding="8" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:680px">
          ${[
            ["School", safeSchoolName],
            ["School Email", safeSchoolEmail],
            ["School Phone", safeSchoolPhone],
            ["Address", safeAddress],
            ["School Type", safeSchoolType],
            ["Estimated Students", safeStudentEstimate],
            ["Admin Name", safeAdminName],
            ["Admin Email", safeEmail],
            ["Feature Plan", safeFeaturePlan],
            ["Billing Cycle", safeBillingCycle],
            ["Academic Year", safeAcademicYear],
            ["Current Term", safeCurrentTerm],
            ["School ID", schoolId],
          ].map(([label, value]) => `
            <tr>
              <td style="border:1px solid #e2e8f0;font-weight:700;background:#f8fafc;width:180px">${escapeHtml(label)}</td>
              <td style="border:1px solid #e2e8f0">${escapeHtml(value || "Not provided")}</td>
            </tr>
          `).join("")}
        </table>
      </div>
    `;

    // 1. WhatsApp alert to super admin via Twilio
    const sendTrialWhatsapp = async () => {
      console.log("[StartTrial] Sending WhatsApp...");
      const whatsappFrom = process.env.TWILIO_WHATSAPP_FROM;
      const whatsappTo = process.env.TRIAL_NOTIFY_WHATSAPP || process.env.DEMO_NOTIFY_WHATSAPP;

      if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN || !whatsappFrom || !whatsappTo) {
        console.warn("[StartTrial] WhatsApp skipped: missing Twilio env vars", {
          sid: !!process.env.TWILIO_ACCOUNT_SID,
          token: !!process.env.TWILIO_AUTH_TOKEN,
          from: !!whatsappFrom,
          to: !!whatsappTo
        });
        return { sent: false, skipped: true };
      }
      const form = new URLSearchParams();
      form.set("From", normalizeWhatsappAddress(whatsappFrom));
      form.set("To", normalizeWhatsappAddress(whatsappTo));
      form.set("Body", trialNotificationText);

      const authHeader = Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString("base64");
      const response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(process.env.TWILIO_ACCOUNT_SID)}/Messages.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${authHeader}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form,
        },
      );
      const resBody = await response.json().catch(() => ({}));
      console.log("[StartTrial] Twilio status:", response.status);
      if (!response.ok) {
        console.error("[StartTrial] Twilio error:", resBody);
        throw new Error(resBody?.message || `Twilio failed with ${response.status}`);
      }
      console.log("[StartTrial] WhatsApp sent:", resBody?.sid);
      return { sent: true, provider: "twilio", sid: resBody?.sid || null };
    };

    // 2. Owner email alert with the submitted registration details.
    const sendTrialOwnerEmail = async () => {
      const resendKey = process.env.RESEND_API_KEY;
      const resendFrom = process.env.RESEND_FROM_EMAIL;
      if (!resendKey || !resendFrom || !TRIAL_NOTIFY_EMAIL) {
        console.warn("[StartTrial] Owner email skipped: missing Resend or recipient env vars");
        return { sent: false, skipped: true };
      }
      const from = process.env.RESEND_FROM_NAME
        ? `${process.env.RESEND_FROM_NAME} <${resendFrom}>`
        : resendFrom;

      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from,
          to: [TRIAL_NOTIFY_EMAIL],
          reply_to: safeEmail || undefined,
          subject: `New School Registration: ${safeSchoolName}`,
          text: trialNotificationText,
          html: trialNotificationHtml,
        }),
      });
      const resBody = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(resBody?.message || `Resend failed with ${response.status}`);
      }
      return { sent: true, provider: "resend", id: resBody?.id || null };
    };

    // 3. Welcome + verification guidance email to the new school admin via Resend
    const sendTrialWelcomeEmail = async () => {
      const resendKey = process.env.RESEND_API_KEY;
      const resendFrom = process.env.RESEND_FROM_EMAIL;
      if (!resendKey || !resendFrom) {
        console.warn("[StartTrial] Welcome email skipped: missing Resend env vars");
        return { sent: false, skipped: true };
      }
      const from = process.env.RESEND_FROM_NAME ? `${process.env.RESEND_FROM_NAME} <${resendFrom}>` : resendFrom;

      const html = `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#0f172a">
          <div style="background:linear-gradient(135deg,#0B4A82,#1160A8);padding:40px 32px;border-radius:16px 16px 0 0;text-align:center">
            <h1 style="color:white;margin:0;font-size:24px">Welcome to School Manager GH 🇬🇭</h1>
            <p style="color:rgba(255,255,255,0.85);margin:8px 0 0;font-size:15px">Your free trial workspace is ready</p>
          </div>
          <div style="background:white;padding:32px;border:1px solid #DBEAFE;border-top:none">
            <p style="font-size:16px;margin:0 0 16px">Hi <strong>${escapeHtml(safeAdminName)}</strong>,</p>
            <p style="color:#475569;line-height:1.7;margin:0 0 24px">
              Your school workspace for <strong>${escapeHtml(safeSchoolName)}</strong> has been created successfully on School Manager GH.
            </p>

            <div style="background:#EFF6FF;border-radius:12px;padding:20px;border:1px solid #BFDBFE;margin-bottom:24px">
              <h3 style="margin:0 0 12px;color:#0B4A82;font-size:15px">✅ Next Step: Verify your email</h3>
              <p style="color:#374151;font-size:14px;line-height:1.7;margin:0">
                You should receive a separate <strong>verification email from Firebase</strong> shortly.
                Please click the link in that email to activate your account and gain access to your dashboard.
              </p>
            </div>

            ${
              emailVerificationLink
                ? `<p style="margin:-10px 0 24px"><a href="${escapeHtml(emailVerificationLink)}" style="display:inline-block;background:#0B4A82;color:white;text-decoration:none;border-radius:999px;padding:12px 20px;font-size:14px;font-weight:700">Verify Email Address</a></p>`
                : ""
            }

            <div style="background:#F8FAFC;border-radius:12px;padding:20px;border:1px solid #E2E8F0;margin-bottom:24px">
              <h3 style="margin:0 0 12px;color:#0f172a;font-size:15px">Your Account Details</h3>
              <table cellpadding="6" cellspacing="0" style="width:100%;font-size:14px">
                <tr><td style="color:#64748B;width:140px">School Name</td><td><strong>${escapeHtml(safeSchoolName)}</strong></td></tr>
                <tr><td style="color:#64748B">Your Email</td><td><strong>${escapeHtml(safeEmail)}</strong></td></tr>
                <tr><td style="color:#64748B">School Type</td><td>${escapeHtml(safeSchoolType)}</td></tr>
                <tr><td style="color:#64748B">Academic Year</td><td>${escapeHtml(String(academicYear || "").trim() || "N/A")}</td></tr>
                <tr><td style="color:#64748B">Current Term</td><td>${escapeHtml(String(currentTerm || "").trim() || "N/A")}</td></tr>
              </table>
            </div>

            <p style="color:#64748B;font-size:13px;line-height:1.7;margin:0">
              Once verified, you can log in at <a href="https://schoolmanagergh.com" style="color:#0B4A82">schoolmanagergh.com</a>
              and start managing your school — add teachers, enrol students, configure classes and more.
            </p>
          </div>
          <div style="background:#F8FAFC;padding:16px 32px;border-radius:0 0 16px 16px;border:1px solid #DBEAFE;border-top:none;text-align:center">
            <p style="color:#94A3B8;font-size:12px;margin:0">School Manager GH &bull; Powering Ghanaian Schools 🇬🇭</p>
          </div>
        </div>
      `;

      const text = [
        `Hi ${safeAdminName},`,
        "",
        `Your school workspace "${safeSchoolName}" has been created on School Manager GH.`,
        "",
        "NEXT STEP: Verify your email",
        emailVerificationLink
          ? `Click this link to activate your account: ${emailVerificationLink}`
          : "Please log in and request a new verification email.",
        "",
        "Once verified, log in at: https://schoolmanagergh.com",
        "",
        "School Manager GH",
      ].join("\n");

      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from,
          to: [safeEmail],
          subject: `Welcome to School Manager GH — Verify your account, ${safeAdminName}`,
          text,
          html,
        }),
      });
      const resBody = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(resBody?.message || `Resend failed with ${response.status}`);
      }
      return { sent: true, provider: "resend", id: resBody?.id || null };
    };

    // Fire notifications concurrently but don't let them block the response
    const [whatsappResult, ownerEmailResult, welcomeEmailResult] = await Promise.allSettled([
      sendTrialWhatsapp(),
      sendTrialOwnerEmail(),
      sendTrialWelcomeEmail(),
    ]);

    const normalizeResult = (r) =>
      r.status === "fulfilled"
        ? r.value
        : { sent: false, error: r.reason?.message || String(r.reason) };

    const notifications = {
      whatsapp: normalizeResult(whatsappResult),
      ownerEmail: normalizeResult(ownerEmailResult),
      welcomeEmail: normalizeResult(welcomeEmailResult),
    };

    await writeTrialNotificationAudit({
      schoolId,
      adminEmail: safeEmail,
      schoolName: safeSchoolName,
      notifications,
    });

    console.info("[StartTrial] notifications", notifications);

    const failedNotifications = Object.entries(notifications)
      .filter(([, result]) => !result?.sent)
      .map(([channel, result]) => `${channel}: ${summarizeNotificationFailure(result)}`);

    res.json({
      success: true,
      schoolId: schoolId,
      adminUid: userRecord.uid,
      logoUrl: finalLogoUrl,
      message: failedNotifications.length
        ? `School trial started, but some notifications were not delivered: ${failedNotifications.join("; ")}`
        : "School trial started successfully",
      notifications,
    });
  } catch (error) {
    console.error("Error starting trial:", error);
    if (isTransientFirebaseAdminNetworkError(error)) {
      return res.status(503).json({
        error:
          "Firebase Auth is unreachable from the backend right now. Check your internet/DNS connection and try again.",
        code: "FIREBASE_AUTH_UNREACHABLE",
      });
    }
    res.status(500).json({ error: error.message || "Failed to start school setup" });
  }
});

app.post("/api/public/resend-verification-email", async (req, res) => {
  try {
    const safeEmail = String(req.body?.email || "").trim().toLowerCase();

    if (!safeEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(safeEmail)) {
      return res.status(400).json({ error: "Please provide a valid email address." });
    }

    const resendKey = RESEND_API_KEY;
    const resendFrom = RESEND_FROM_EMAIL;
    if (!resendKey || !resendFrom) {
      return res.status(503).json({
        error:
          "Email delivery is not configured on the server. Please set RESEND_API_KEY and RESEND_FROM_EMAIL.",
        code: "EMAIL_NOT_CONFIGURED",
      });
    }

    const userRecord = await retryFirebaseAdminNetworkCall(
      "lookup verification email auth user",
      () => admin.auth().getUserByEmail(safeEmail),
    );

    if (userRecord.emailVerified) {
      return res.json({
        success: true,
        message: "This email address is already verified. You can sign in now.",
      });
    }

    const requestOrigin = normalizeOriginValue(req.headers.origin || "");
    const configuredAppOrigin = normalizeOriginValue(
      process.env.PUBLIC_APP_URL ||
        process.env.FRONTEND_URL ||
        process.env.CLIENT_URL ||
        process.env.APP_URL ||
        "https://school-manager-gh.web.app",
    );
    const origin =
      requestOrigin && isAllowedOrigin(requestOrigin)
        ? requestOrigin
        : configuredAppOrigin || "https://school-manager-gh.web.app";

    const verificationContinueUrl = `${origin}/?${new URLSearchParams({
      authAction: "emailVerified",
      email: safeEmail,
    }).toString()}`;

    // Extract display name early for error handling
    let displayName = userRecord.displayName || "School Admin";

    let emailVerificationLink = "";
    try {
      emailVerificationLink = await retryFirebaseAdminNetworkCall(
        "generate public verification email link",
        () =>
          admin.auth().generateEmailVerificationLink(safeEmail, {
            url: verificationContinueUrl,
            handleCodeInApp: true,
          }),
      );
    } catch (linkError) {
      const message = linkError?.message || "Failed to generate verification link.";
      console.error("[VerifyEmail] Failed to generate verification link:", {
        email: safeEmail,
        code: linkError?.code || null,
        message,
      });

      // Detect Firebase rate limiting / throttling and enqueue for retry
      const raw = String(linkError?.message || "").toUpperCase();
      if (raw.includes("TOO_MANY_ATTEMPTS_TRY_LATER") || raw.includes("RATE_LIMIT")) {
        try {
          const queueRef = admin.firestore().collection("email_verification_queue");
          await queueRef.add({
            email: safeEmail,
            displayName,
            reason: "TOO_MANY_ATTEMPTS_TRY_LATER",
            attempts: 1,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            nextAttemptAt: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 5 * 60 * 1000)),
          });
          console.warn("[VerifyEmail] Enqueued verification email due to rate limit:", safeEmail);
          return res.status(202).json({
            success: true,
            message:
              "Verification is temporarily rate limited. Your request has been queued and will be retried shortly.",
          });
        } catch (queueErr) {
          console.error("[VerifyEmail] Failed to enqueue verification retry:", queueErr);
          return res.status(502).json({
            error: `Firebase could not generate the verification link: ${message}`,
            code: "VERIFICATION_LINK_FAILED",
          });
        }
      }

      return res.status(502).json({
        error: `Firebase could not generate the verification link: ${message}`,
        code: "VERIFICATION_LINK_FAILED",
      });
    }
    try {
      const userDoc = await admin.firestore().collection("users").doc(userRecord.uid).get();
      const userData = userDoc.exists ? userDoc.data() : null;
      displayName = userData?.fullName || displayName;
    } catch (profileError) {
      console.warn("[VerifyEmail] Failed to load user profile for resend", profileError?.message || profileError);
    }

    const from = RESEND_FROM_NAME
      ? `${RESEND_FROM_NAME} <${resendFrom}>`
      : resendFrom;

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
          table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
          img { -ms-interpolation-mode: bicubic; border: 0; height: auto; line-height: 100%; outline: none; text-decoration: none; }
          body { margin: 0; padding: 0; width: 100% !important; min-width: 100%; background-color: #f3f4f6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; }
          .email-body { width: 100%; }
          .email-wrapper { width: 100%; max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 16px; overflow: hidden; }
          .header { background: linear-gradient(135deg, #0B4A82, #1160A8); padding: 32px 20px; text-align: center; }
          .logo img { height: 48px; width: auto; display: block; margin: 0 auto; }
          .header-title { color: #ffffff; font-size: 24px; font-weight: 700; line-height: 1.3; margin: 20px 0 0; }
          .content { padding: 32px 20px; color: #0f172a; }
          .content p { font-size: 16px; line-height: 1.6; margin: 0 0 16px; }
          .greeting { font-weight: 600; }
          .description { color: #475569; margin-bottom: 24px; }
          .button-container { text-align: center; }
          .cta-button { display: inline-block; background: #0B4A82; color: #ffffff !important; text-decoration: none; border-radius: 999px; padding: 14px 28px; font-size: 15px; font-weight: 700; min-width: 200px; }
          .link-text { color: #64748B; font-size: 13px; line-height: 1.6; word-break: break-all; }
          .link-text a { color: #0B4A82; text-decoration: none; }
          .footer { background: #F8FAFC; padding: 16px 20px; text-align: center; color: #94A3B8; font-size: 12px; }
          .footer p { margin: 0; }
          @media screen and (max-width: 600px) {
            .email-wrapper { border-radius: 0; }
            .header { padding: 24px 16px; }
            .header-title { font-size: 20px; }
            .content { padding: 24px 16px; }
            .cta-button { width: 100% !important; max-width: 100%; box-sizing: border-box; }
          }
        </style>
      </head>
      <body>
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" class="email-body">
          <tr>
            <td align="center" style="padding: 20px;">
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" class="email-wrapper">
                <tr>
                  <td class="header">
                    <div class="logo">
                      <img src="https://school-manager-gh.web.app/logo.png" alt="School Manager GH" width="48" style="display:block; margin:0 auto;" />
                    </div>
                    <h1 class="header-title">Verify your School Manager GH account</h1>
                  </td>
                </tr>
                <tr>
                  <td class="content">
                    <p class="greeting">Hi ${escapeHtml(displayName)},</p>
                    <p class="description">Click the button below to verify your email address and activate your school workspace.</p>
                    <div class="button-container">
                      <a href="${escapeHtml(emailVerificationLink)}" class="cta-button">Verify Email Address</a>
                    </div>
                    <p class="link-text">If the button does not work, copy and paste this link into your browser:<br /><a href="${escapeHtml(emailVerificationLink)}">${escapeHtml(emailVerificationLink)}</a></p>
                  </td>
                </tr>
                <tr>
                  <td class="footer">
                    <p>School Manager GH</p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
      </html>
    `;

    const text = [
      `Hi ${displayName},`,
      "",
      "Click this link to verify your School Manager GH account:",
      emailVerificationLink,
      "",
      "School Manager GH",
    ].join("\n");

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [safeEmail],
        subject: "Verify your School Manager GH account",
        text,
        html,
      }),
    });
    let resBody = null;
    try {
      resBody = await response.json();
    } catch (parseErr) {
      resBody = { parseError: true, raw: "(non-json response)" };
    }
    if (!response.ok) {
      const providerMessage =
        (resBody && (resBody.message || resBody.error || JSON.stringify(resBody))) ||
        `Resend failed with ${response.status}`;
      console.error("[VerifyEmail] Resend provider rejected verification email:", {
        status: response.status,
        email: safeEmail,
        providerResponse: resBody,
        message: providerMessage,
      });
      return res.status(502).json({
        error: `Email provider rejected the verification email: ${providerMessage}`,
        code: "EMAIL_DELIVERY_FAILED",
      });
    }

    res.json({
      success: true,
      message: "Verification email sent. Please check your inbox, spam, or promotions folder.",
    });
  } catch (error) {
    console.error("[VerifyEmail] Failed to resend verification email:", error);
    if (error?.code === "auth/user-not-found") {
      return res.status(404).json({ error: "No account was found for this email address." });
    }
    if (isTransientFirebaseAdminNetworkError(error)) {
      return res.status(503).json({
        error:
          "Firebase Auth is unreachable from the backend right now. Check your internet/DNS connection and try again.",
        code: "FIREBASE_AUTH_UNREACHABLE",
      });
    }
    res.status(502).json({
      error: error.message || "Failed to send verification email.",
      code: "VERIFICATION_EMAIL_FAILED",
    });
  }
});

// Health check endpoint to help diagnose email / Firebase connectivity issues
app.get("/api/public/health", async (req, res) => {
  const results = {
    uptime: process.uptime(),
    firebaseAdminInitialized: false,
    firebaseAuthCheck: null,
    resendConfigured: Boolean(RESEND_API_KEY && RESEND_FROM_EMAIL),
    resendTestStatus: null,
  };

  try {
    results.firebaseAdminInitialized = !!(admin && admin.apps && admin.apps.length > 0);
  } catch (err) {
    results.firebaseAdminInitialized = false;
  }

  // Try a lightweight Firebase Admin call to validate connectivity
  try {
    const list = await admin.auth().listUsers(1);
    results.firebaseAuthCheck = { success: true, usersReturned: (list && list.users && list.users.length) || 0 };
  } catch (err) {
    results.firebaseAuthCheck = { success: false, error: String(err?.message || err) };
  }

  // If Resend is configured, ping the Resend root URL with the API key to get a status code
  if (results.resendConfigured) {
    try {
      const r = await fetch("https://api.resend.com/", {
        method: "GET",
        headers: { Authorization: `Bearer ${RESEND_API_KEY}` },
        // short timeout handled by the host platform
      });
      results.resendTestStatus = { ok: r.ok, status: r.status };
    } catch (err) {
      results.resendTestStatus = { ok: false, error: String(err?.message || err) };
    }
  }

  res.json(results);
});

// Background worker: process email_verification_queue with controlled rate and backoff
  // Poll interval is environment-configurable so Firestore quota can be conserved
  // without changing any application logic. Defaults to 60s.
  const EMAIL_QUEUE_POLL_INTERVAL_MS = Number(
    process.env.EMAIL_QUEUE_POLL_INTERVAL_MS || 60 * 1000,
  );
  const EMAIL_QUEUE_BATCH_SIZE = Number(process.env.EMAIL_QUEUE_BATCH_SIZE || 2); // process up to 2 items per poll
  const EMAIL_QUEUE_BASE_DELAY_MS = Number(process.env.EMAIL_QUEUE_BASE_DELAY_MS || 5 * 60 * 1000); // 5 minutes base retry

async function processEmailVerificationQueueOnce() {
  try {
    const now = admin.firestore.Timestamp.now();
    const queueRef = admin.firestore().collection("email_verification_queue");
    let qSnap;
    try {
      qSnap = await withFirestoreQuotaRetry("email queue read", () =>
        queueRef
          .where("nextAttemptAt", "<=", now)
          .orderBy("nextAttemptAt")
          .limit(EMAIL_QUEUE_BATCH_SIZE)
          .get(),
      );
    } catch (err) {
      console.error("[EmailQueue] Failed to read queue:", err?.message || err);
      return;
    }

    if (qSnap.empty) return;

    for (const docSnap of qSnap.docs) {
      const docId = docSnap.id;
      const data = docSnap.data();
      const email = String(data.email || "").toLowerCase();
      const displayName = String(data.displayName || "");
      const attempts = Number(data.attempts || 0);

      try {
        console.log(`[EmailQueue] Processing ${docId} for ${email} (attempt ${attempts + 1})`);

        // Re-check that user exists
        let userRecord;
        try {
          userRecord = await admin.auth().getUserByEmail(email);
        } catch (err) {
          console.warn(`[EmailQueue] Auth user not found for ${email}, removing queue item`);
          try {
            await withFirestoreQuotaRetry(`email queue delete ${docId}`, () =>
              queueRef.doc(docId).delete(),
            );
          } catch (deleteErr) {
            console.warn(`[EmailQueue] Failed to delete queue item ${docId}:`, deleteErr?.message || deleteErr);
          }
          continue;
        }

        // Generate verification link
        const requestOrigin = normalizeOriginValue(process.env.PUBLIC_APP_URL || process.env.FRONTEND_URL || process.env.CLIENT_URL || process.env.APP_URL || "https://school-manager-gh.web.app");
        const verificationContinueUrl = `${requestOrigin}/?${new URLSearchParams({ authAction: "emailVerified", email }).toString()}`;
        let link = null;
        try {
          link = await retryFirebaseAdminNetworkCall("generate queued verification link", () =>
            admin.auth().generateEmailVerificationLink(email, { url: verificationContinueUrl, handleCodeInApp: true }),
          );
        } catch (linkErr) {
          const raw = String(linkErr?.message || "").toUpperCase();
          console.warn(`[EmailQueue] generateEmailVerificationLink failed for ${email}:`, raw);
          // Update attempts and schedule next try with backoff
          const nextAttempts = attempts + 1;
          const backoffMs = Math.pow(nextAttempts, 2) * EMAIL_QUEUE_BASE_DELAY_MS;
          const nextAt = admin.firestore.Timestamp.fromDate(new Date(Date.now() + backoffMs));
          try {
            await withFirestoreQuotaRetry(`email queue update ${docId}`, () =>
              queueRef.doc(docId).update({ attempts: nextAttempts, lastError: String(linkErr?.message || linkErr), nextAttemptAt: nextAt }),
            );
          } catch (updateErr) {
            console.warn(`[EmailQueue] Failed to update queue item ${docId}:`, updateErr?.message || updateErr);
          }
          continue;
        }

        if (!link) {
          // Unexpected — schedule retry
          const nextAttempts = attempts + 1;
          const backoffMs = Math.pow(nextAttempts, 2) * EMAIL_QUEUE_BASE_DELAY_MS;
          const nextAt = admin.firestore.Timestamp.fromDate(new Date(Date.now() + backoffMs));
          try {
            await withFirestoreQuotaRetry(`email queue update ${docId}`, () =>
              queueRef.doc(docId).update({ attempts: nextAttempts, lastError: "no-link-generated", nextAttemptAt: nextAt }),
            );
          } catch (updateErr) {
            console.warn(`[EmailQueue] Failed to update queue item ${docId}:`, updateErr?.message || updateErr);
          }
          continue;
        }

        // Send via Resend
        try {
          const resendKey = RESEND_API_KEY;
          const resendFrom = RESEND_FROM_EMAIL;
          const from = RESEND_FROM_NAME ? `${RESEND_FROM_NAME} <${resendFrom}>` : resendFrom;
          const html = `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#0f172a">
              <div style="background:linear-gradient(135deg,#0B4A82,#1160A8);padding:24px;border-radius:12px;text-align:center">
                <h1 style="color:white;margin:0;font-size:20px">Verify your School Manager GH account</h1>
              </div>
              <div style="background:white;padding:20px;border:1px solid #DBEAFE;border-top:none">
                <p>Hi <strong>${escapeHtml(displayName || email)}</strong>,</p>
                <p>Click the button below to verify your email address and activate your school workspace.</p>
                <p style="margin:16px 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#0B4A82;color:white;text-decoration:none;border-radius:999px;padding:10px 16px;font-size:14px;font-weight:700">Verify Email Address</a></p>
                <p>If the button does not work, copy and paste this link into your browser:<br/><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>
              </div>
            </div>
          `;
          const text = `Verify your School Manager GH account: ${link}`;
          const r = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({ from, to: [email], subject: "Verify your School Manager GH account", text, html }),
          });
          const respBody = await (async () => { try { return await r.json(); } catch { return null; } })();
          if (!r.ok) {
            console.error(`[EmailQueue] Resend failed for ${email}:`, r.status, respBody);
            // schedule retry
            const nextAttempts = attempts + 1;
            const backoffMs = Math.pow(nextAttempts, 2) * EMAIL_QUEUE_BASE_DELAY_MS;
            const nextAt = admin.firestore.Timestamp.fromDate(new Date(Date.now() + backoffMs));
            try {
              await withFirestoreQuotaRetry(`email queue update ${docId}`, () =>
                queueRef.doc(docId).update({ attempts: nextAttempts, lastError: `resend:${r.status}`, nextAttemptAt: nextAt }),
              );
            } catch (updateErr) {
              console.warn(`[EmailQueue] Failed to update queue item ${docId}:`, updateErr?.message || updateErr);
            }
            continue;
          }

          console.log(`[EmailQueue] Verification email sent for ${email}, removing queue item`);
          try {
            await withFirestoreQuotaRetry(`email queue delete ${docId}`, () =>
              queueRef.doc(docId).delete(),
            );
          } catch (deleteErr) {
            console.warn(`[EmailQueue] Failed to delete queue item ${docId}:`, deleteErr?.message || deleteErr);
          }
          // small pause between sends to avoid hitting limits
          await new Promise((r) => setTimeout(r, 1000));
        } catch (sendErr) {
          console.error(`[EmailQueue] Failed to send verification email for ${email}:`, sendErr);
          const nextAttempts = attempts + 1;
          const backoffMs = Math.pow(nextAttempts, 2) * EMAIL_QUEUE_BASE_DELAY_MS;
          const nextAt = admin.firestore.Timestamp.fromDate(new Date(Date.now() + backoffMs));
          try {
            await withFirestoreQuotaRetry(`email queue update ${docId}`, () =>
              queueRef.doc(docId).update({ attempts: nextAttempts, lastError: String(sendErr?.message || sendErr), nextAttemptAt: nextAt }),
            );
          } catch (updateErr) {
            console.warn(`[EmailQueue] Failed to update queue item ${docId}:`, updateErr?.message || updateErr);
          }
          continue;
        }
      } catch (itemErr) {
        console.error("[EmailQueue] Unexpected error processing queue item", itemErr);
      }
    }
  } catch (err) {
    console.error("[EmailQueue] Worker error:", err);
  }
}

// Start periodic worker
setInterval(() => {
  void processEmailVerificationQueueOnce();
}, EMAIL_QUEUE_POLL_INTERVAL_MS);


// ─── Paystack Integration Endpoints ──────────────────────────────────────────
/**
 * POST /api/schools/setup-payment
 * Configures Paystack subaccount for a school.
 */
false && app.post("/api/schools/setup-payment", authMiddleware, async (req, res) => {
  const { schoolId, method, bankName, accountNumber, accountName, momoNetwork, momoNumber, momoName } = req.body;

  if (!schoolId) return res.status(400).json({ error: "School ID is required." });

  try {
    const { uid } = req.user;
    const userDoc = await admin.firestore().collection("users").doc(uid).get();
    const userData = userDoc.data();
    
    if (userData?.role !== "school_admin" || userData?.schoolId !== schoolId) {
      if (userData?.role !== "super_admin") {
        return res.status(403).json({ error: "Unauthorized to configure payment for this school." });
      }
    }

    const paystackSecret = process.env.PAYSTACK_SECRET_KEY;
    if (!paystackSecret) {
      return res.status(500).json({ error: "Paystack is not configured on the server." });
    }
    if (!isLivePaystackSecret()) {
      return res.status(500).json({ error: "Server Paystack configuration is still in test mode." });
    }

    const business_name = method === "Bank" ? accountName : momoName;
    const settlement_bank = method === "Bank" ? bankName : momoNetwork;
    const account_number = method === "Bank" ? accountNumber : momoNumber;

    console.log("[Paystack Setup] Final Payload:", { method, business_name, settlement_bank, account_number });

    if (!business_name || !settlement_bank || !account_number) {
      return res.status(400).json({ error: `Missing required ${method} details.` });
    }

    const response = await fetch("https://api.paystack.co/subaccount", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${paystackSecret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        business_name,
        settlement_bank,
        account_number,
        percentage_charge: PLATFORM_FEE_PERCENTAGE,
      }),
    });

    const data = await response.json();

    if (!data.status) {
      return res.status(400).json({ error: data.message });
    }

    const subaccountCode = data.data.subaccount_code;

    // Explicit mapping to ensure no fields are lost
    const paymentSettings = {
      method,
      subaccountCode,
      status: "active",
      platformFeePercentage: PLATFORM_FEE_PERCENTAGE,
      schoolSettlementPercentage: SCHOOL_SETTLEMENT_PERCENTAGE,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      // Bank specific fields
      bankName: method === "Bank" ? (bankName || settlement_bank) : null,
      accountNumber: method === "Bank" ? (accountNumber || account_number) : null,
      accountName: method === "Bank" ? (accountName || business_name) : null,
      // MoMo specific fields
      momoNetwork: method === "MoMo" ? (momoNetwork || settlement_bank) : null,
      momoNumber: method === "MoMo" ? (momoNumber || account_number) : null,
      momoName: method === "MoMo" ? (momoName || business_name) : null,
    };

    await admin.firestore().collection("schools").doc(schoolId).update({
      paymentSettings,
    });

    return res.json({ success: true, subaccountCode });
  } catch (err) {
    console.error("[Setup Payment] Error:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.get("/", (req, res) => {
  res.send("School Manager GH Backend is running ✅");
});

app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

app.get("/version", (req, res) => {
  res.json({
    version: APP_VERSION,
    environment: APP_ENV,
    timestamp: new Date().toISOString(),
  });
});

// ─── WhatsApp Broadcast Endpoints ────────────────────────────────────────────
let whatsappService = null;

const isWhatsAppPaused = () => {
  const setting = String(process.env.WHATSAPP_PAUSED || "").trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(setting)) return false;
  return true;
};

const getPausedWhatsAppStatus = () => ({
  status: "unavailable",
  qr: null,
  available: false,
  paused: true,
  lastError: "WhatsApp is temporarily paused.",
});

const loadWhatsAppService = async () => {
  if (isWhatsAppPaused()) return null;
  if (!whatsappService) {
    try {
      whatsappService = await import("./whatsappService.js");
    } catch (err) {
      console.error("[WhatsApp] Failed to load whatsappService:", err.message);
    }
  }
  return whatsappService;
};

const requireSuperAdminForWhatsApp = async (req, res) => {
  const hasSuperAdminAccess = (value) => {
    if (!value || typeof value !== "object") return false;
    const role = String(value.role || value.userRole || value.claimRole || "").trim().toLowerCase();
    const roles = Array.isArray(value.roles) ? value.roles.map((item) => String(item).toLowerCase()) : [];
    return (
      role === "super_admin" ||
      role === "superadmin" ||
      roles.includes("super_admin") ||
      roles.includes("superadmin") ||
      value.super_admin === true ||
      value.superAdmin === true ||
      value.isSuperAdmin === true
    );
  };

  if (hasSuperAdminAccess(req.user)) return true;

  try {
    const uid = req.user?.uid;
    if (!uid) {
      res.status(403).json({ error: "Forbidden. Super Admin access required." });
      return false;
    }
    const callerDoc = await admin.firestore().collection("users").doc(uid).get();
    if (callerDoc.exists && hasSuperAdminAccess(callerDoc.data() || {})) return true;
  } catch (err) {
    console.error("[WhatsApp] Super Admin check failed:", err.message);
  }

  res.status(403).json({ error: "Forbidden. Super Admin access required." });
  return false;
};

/**
 * GET /api/whatsapp/status
 * Returns current WhatsApp connection status and QR code if pending.
 */
app.get("/api/whatsapp/status", authMiddleware, async (req, res) => {
  if (!(await requireSuperAdminForWhatsApp(req, res))) return;
  if (isWhatsAppPaused()) {
    return res.json({
      ...getPausedWhatsAppStatus(),
      centralNumber: "+233201008784",
      autoInit: false,
    });
  }
  const svc = whatsappService;
  const status = svc?.getWhatsAppStatus
    ? svc.getWhatsAppStatus()
    : {
        status: "disconnected",
        qr: null,
        available: true,
        lastError: null,
      };
  return res.json({
    ...status,
    centralNumber: "+233201008784",
    autoInit: shouldAutoInitWhatsApp(),
  });
});

/**
 * POST /api/whatsapp/init
 * Initializes the WhatsApp client and starts QR generation.
 */
app.post("/api/whatsapp/init", authMiddleware, async (req, res) => {
  if (!(await requireSuperAdminForWhatsApp(req, res))) return;
  if (isWhatsAppPaused()) {
    return res.status(503).json({ error: "WhatsApp pairing is temporarily paused.", ...getPausedWhatsAppStatus() });
  }
  const svc = await loadWhatsAppService();
  if (!svc?.initWhatsAppClient) {
    return res.status(503).json({ error: "WhatsApp service unavailable." });
  }
  svc.initWhatsAppClient();
  return res.json({ success: true, ...svc.getWhatsAppStatus() });
});

/**
 * POST /api/whatsapp/pairing-code
 * Requests a pairing code for a specific phone number.
 */
app.post("/api/whatsapp/pairing-code", authMiddleware, async (req, res) => {
  if (!(await requireSuperAdminForWhatsApp(req, res))) return;
  if (isWhatsAppPaused()) {
    return res.status(503).json({ error: "WhatsApp pairing is temporarily paused.", ...getPausedWhatsAppStatus() });
  }
  const { phone } = req.body || {};
  if (!phone) return res.status(400).json({ error: "Phone number is required." });
  const svc = await loadWhatsAppService();
  if (!svc?.requestPairingCode) {
    return res.status(503).json({ error: "WhatsApp service unavailable." });
  }
  try {
    if (svc.getWhatsAppStatus && svc.initWhatsAppClient) {
      const currentStatus = svc.getWhatsAppStatus();
      if (["disconnected", "error", "unavailable"].includes(currentStatus.status)) {
        svc.initWhatsAppClient();
      }
    }
    const code = await svc.requestPairingCode(phone);
    return res.json({ success: true, code });
  } catch (err) {
    return res.status(400).json({ error: err.message || "Failed to generate pairing code." });
  }
});

/**
 * POST /api/whatsapp/disconnect
 * Disconnects and destroys the WhatsApp session.
 */
app.post("/api/whatsapp/disconnect", authMiddleware, async (req, res) => {
  if (!(await requireSuperAdminForWhatsApp(req, res))) return;
  if (isWhatsAppPaused()) {
    return res.status(503).json({ error: "WhatsApp pairing is temporarily paused.", ...getPausedWhatsAppStatus() });
  }
  const svc = await loadWhatsAppService();
  if (!svc?.disconnectWhatsApp) {
    return res.status(503).json({ error: "WhatsApp service unavailable." });
  }
  await svc.disconnectWhatsApp();
  return res.json({ success: true, ...svc.getWhatsAppStatus() });
});

/**
 * POST /api/whatsapp/clear-session
 * Disconnects and deletes the local session folder.
 */
app.post("/api/whatsapp/clear-session", authMiddleware, async (req, res) => {
  if (!(await requireSuperAdminForWhatsApp(req, res))) return;
  if (isWhatsAppPaused()) {
    return res.status(503).json({ error: "WhatsApp pairing is temporarily paused.", ...getPausedWhatsAppStatus() });
  }
  const svc = await loadWhatsAppService();
  if (!svc?.clearWhatsAppSession) {
    return res.status(503).json({ error: "WhatsApp service unavailable." });
  }
  const result = await svc.clearWhatsAppSession();
  if (!result.success) return res.status(500).json(result);
  return res.json({ ...result, ...svc.getWhatsAppStatus() });
});

app.post("/api/whatsapp/refresh-qr", authMiddleware, async (req, res) => {
  if (!(await requireSuperAdminForWhatsApp(req, res))) return;
  if (isWhatsAppPaused()) {
    return res.status(503).json({ error: "WhatsApp pairing is temporarily paused.", ...getPausedWhatsAppStatus() });
  }
  const svc = await loadWhatsAppService();
  if (!svc?.refreshWhatsAppQr) {
    return res.status(503).json({ error: "WhatsApp service unavailable." });
  }
  const status = await svc.refreshWhatsAppQr();
  return res.json({ success: true, ...status });
});

app.get("/api/whatsapp/debug", authMiddleware, async (req, res) => {
  if (!(await requireSuperAdminForWhatsApp(req, res))) return;
  if (isWhatsAppPaused()) {
    return res.status(503).json({ success: false, error: "WhatsApp pairing is temporarily paused.", ...getPausedWhatsAppStatus() });
  }
  const svc = await loadWhatsAppService();
  if (!svc?.testPuppeteer) {
    return res.status(503).json({ success: false, error: "WhatsApp service unavailable." });
  }
  const result = await svc.testPuppeteer();
  return res.status(result.success ? 200 : 500).json(result);
});

/**
 * POST /api/whatsapp/broadcast
 * Sends a WhatsApp message to multiple parents.
 * Body: { message: string, phones: string[] }
 */
const WHATSAPP_BROADCAST_LIMIT = 100;
const WHATSAPP_DAILY_LIMIT = 100;

const normalizeBroadcastPhone = (phone) => {
  let digits = String(phone || "").replace(/[^\d]/g, "");
  if (digits.startsWith("0") && digits.length === 10) digits = `233${digits.slice(1)}`;
  if (digits.length === 9) digits = `233${digits}`;
  return digits;
};

app.post("/api/whatsapp/broadcast", authMiddleware, async (req, res) => {
  return res.status(410).json({
    error:
      "WhatsApp broadcasting is temporarily disabled for production stability. Payment and invoice notifications use the centralized School Manager GH WhatsApp service.",
  });

  /*
  // Validate caller is a school_admin
  const { uid } = req.user;
  try {
    const callerDoc = await admin.firestore().collection("users").doc(uid).get();
    const role = callerDoc.exists ? (callerDoc.data().role || "") : "";
    const schoolId = callerDoc.exists ? (callerDoc.data().schoolId || null) : null;
    
    if (role !== "school_admin") {
      return res.status(403).json({ error: "Only school admins can send WhatsApp broadcasts." });
    }

    const { message, phones } = req.body;
    if (!message || typeof message !== "string" || !message.trim()) {
      return res.status(400).json({ error: "Message is required." });
    }
    if (!Array.isArray(phones) || phones.length === 0) {
      return res.status(400).json({ error: "At least one phone number is required." });
    }
    if (!schoolId) {
      return res.status(400).json({ error: "Your admin profile is missing schoolId." });
    }
    if (phones.length > WHATSAPP_BROADCAST_LIMIT) {
      return res.status(400).json({ error: `Maximum ${WHATSAPP_BROADCAST_LIMIT} recipients per broadcast.` });
    }

    const svc = await loadWhatsAppService();
    if (!svc) return res.status(503).json({ error: "WhatsApp service unavailable. Ensure whatsapp-web.js is installed." });

    const { status } = svc.getWhatsAppStatus();
    if (status !== "ready") {
      return res.status(400).json({ error: `WhatsApp is not connected. Current status: ${status}` });
    }

    const uniquePhones = [...new Set(
      phones
        .map(normalizeBroadcastPhone)
        .filter((p) => p.length >= 10)
    )];

    if (uniquePhones.length === 0) {
      return res.status(400).json({ error: "No valid parent phone numbers were selected." });
    }

    const db = admin.firestore();
    const optOutRefs = uniquePhones.map((phone) =>
      db.collection("schools").doc(schoolId).collection("whatsapp_opt_outs").doc(phone)
    );
    const optOutDocs = optOutRefs.length ? await db.getAll(...optOutRefs) : [];
    const optedOut = new Set(optOutDocs.filter((doc) => doc.exists).map((doc) => doc.id));
    const cleanPhones = uniquePhones.filter((phone) => !optedOut.has(phone));

    if (cleanPhones.length === 0) {
      return res.status(400).json({ error: "All selected recipients have opted out or have invalid phone numbers." });
    }
    if (cleanPhones.length > WHATSAPP_BROADCAST_LIMIT) {
      return res.status(400).json({ error: `Maximum ${WHATSAPP_BROADCAST_LIMIT} valid recipients per broadcast.` });
    }

    const todayKey = new Date().toISOString().slice(0, 10);
    const quotaRef = db.collection("whatsapp_daily_quotas").doc(`${schoolId}_${todayKey}`);
    const quotaResult = await db.runTransaction(async (tx) => {
      const quotaSnap = await tx.get(quotaRef);
      const used = quotaSnap.exists ? Number(quotaSnap.data().attempted || 0) : 0;
      const remaining = Math.max(0, WHATSAPP_DAILY_LIMIT - used);
      if (cleanPhones.length > remaining) {
        return { allowed: false, used, remaining };
      }
      tx.set(
        quotaRef,
        {
          schoolId,
          date: todayKey,
          attempted: admin.firestore.FieldValue.increment(cleanPhones.length),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      return { allowed: true, used: used + cleanPhones.length, remaining: remaining - cleanPhones.length };
    });

    if (!quotaResult.allowed) {
      return res.status(429).json({
        error: `Daily WhatsApp safe-send limit reached. Remaining today: ${quotaResult.remaining}. Try a smaller class group or send tomorrow.`,
      });
    }

    // 1. Create Background Job in Firestore
    const jobId = `broadcast_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const jobRef = admin.firestore().collection("whatsapp_jobs").doc(jobId);
    
    await jobRef.set({
      status: "processing",
      total: cleanPhones.length,
      sent: 0,
      failed: 0,
      skippedOptOut: optedOut.size,
      safeLimit: WHATSAPP_DAILY_LIMIT,
      createdBy: uid,
      schoolId,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      results: []
    });

    // 2. Run broadcast asynchronously in the background
    (async () => {
      try {
        await svc.broadcastWhatsAppMessages(
          cleanPhones,
          message.trim(),
          async (progress) => {
            if (progress.type === "pause") {
              await jobRef.update({ 
                status: "paused_anti_ban", 
                resumeAt: Date.now() + progress.duration 
              });
              return;
            }
            
            let finalSuccess = progress.success;
            let finalError = progress.error || null;
            let usedFallback = false;

            // ── SMS FALLBACK LOGIC ──
            if (!progress.success && schoolId) {
              const schoolRef = admin.firestore().collection("schools").doc(schoolId);
              try {
                await admin.firestore().runTransaction(async (t) => {
                  const doc = await t.get(schoolRef);
                  if (!doc.exists) return;
                  const balance = doc.data().smsWallet?.balance || 0;
                  
                  if (balance > 0) {
                    const arkeselKey = process.env.ARKESEL_API_KEY;
                    if (arkeselKey) {
                      const smsRes = await fetch("https://sms.arkesel.com/api/v2/sms/send", {
                        method: "POST",
                        headers: { "api-key": arkeselKey, "Content-Type": "application/json" },
                        body: JSON.stringify({
                          sender: "SCHOOL", // Note: Arkesel requires an approved sender ID
                          message: progress.message || message.trim(),
                          recipients: [progress.phone]
                        })
                      });
                      const smsData = await smsRes.json();
                      if (smsData.status === "success") {
                        finalSuccess = true;
                        finalError = null;
                        usedFallback = true;
                        t.update(schoolRef, { "smsWallet.balance": balance - 1 });
                      } else {
                        finalError = `WhatsApp failed & SMS fallback failed: ${smsData.message || 'Unknown Arkesel error'}`;
                      }
                    } else {
                      finalError = `WhatsApp failed & No Arkesel API Key configured for fallback.`;
                    }
                  } else {
                    finalError = `WhatsApp failed & Out of SMS credits.`;
                  }
                });
              } catch (fallbackErr) {
                console.error("[SMS Fallback Transaction Error]:", fallbackErr);
                finalError = `WhatsApp failed & SMS error: ${fallbackErr.message}`;
              }
            }
            // ──────────────────────────
            
            // Only update Firestore every 2 messages or if it's the last few to save writes
            const isSignificant = progress.count % 2 === 0 || progress.count === cleanPhones.length;
            
            const updateData = {
              status: "processing",
              results: admin.firestore.FieldValue.arrayUnion({
                phone: progress.phone,
                success: finalSuccess,
                usedFallback: usedFallback,
                error: finalError
              })
            };
            
            if (finalSuccess) {
              updateData.sent = admin.firestore.FieldValue.increment(1);
            } else {
              updateData.failed = admin.firestore.FieldValue.increment(1);
            }
            
            await jobRef.update(updateData);
          }
        );
        
        await jobRef.update({ 
          status: "completed", 
          completedAt: admin.firestore.FieldValue.serverTimestamp() 
        });
      } catch (bgErr) {
        console.error("[WhatsApp Background Job Error]:", bgErr.message);
        await jobRef.update({ status: "error", error: bgErr.message });
      }
    })();

    // 3. Return Job ID immediately
    return res.json({ success: true, jobId });
  } catch (err) {
    console.error("[WhatsApp Broadcast] Error:", err.message);
    return res.status(500).json({ error: err.message });
  }
  */
});

/**
 * Get WhatsApp Broadcast Job Status
 * GET /api/whatsapp/job/:id
 */
app.get("/api/whatsapp/job/:id", authMiddleware, async (req, res) => {
  try {
    const { uid } = req.user;
    const callerDoc = await admin.firestore().collection("users").doc(uid).get();
    const callerData = callerDoc.exists ? callerDoc.data() || {} : {};
    const role = callerData.role || req.user.role || "";
    const callerSchoolId = callerData.schoolId || req.user.schoolId || null;

    if (role !== "school_admin" && role !== "super_admin") {
      return res.status(403).json({ error: "Forbidden." });
    }
    const docRef = await admin.firestore().collection("whatsapp_jobs").doc(req.params.id).get();
    if (!docRef.exists) {
      return res.status(404).json({ error: "Job not found." });
    }
    const job = docRef.data() || {};
    if (
      role === "school_admin" &&
      job.createdBy !== uid &&
      (!callerSchoolId || job.schoolId !== callerSchoolId)
    ) {
      return res.status(403).json({ error: "Forbidden." });
    }
    return res.json({ success: true, job });
  } catch (err) {
    console.error("[WhatsApp Job] Error:", err.message);
    return res.status(500).json({ error: "Failed to fetch job status." });
  }
});

/**
 * Top Up SMS Wallet
 * POST /api/sms/topup
 */
app.post("/api/sms/topup", authMiddleware, async (req, res) => {
  try {
    const { reference, amount, credits, schoolId } = req.body;
    const { role, uid } = req.user;
    
    if (role !== "school_admin" && role !== "super_admin") {
      return res.status(403).json({ error: "Forbidden. Only admins can top up SMS." });
    }
    if (!reference || !amount || !credits || !schoolId) {
      return res.status(400).json({ error: "Missing required fields." });
    }
    
    // Verify with Paystack
    const paystackSecret = process.env.PAYSTACK_SECRET_KEY;
    if (!paystackSecret) {
      return res.status(500).json({ error: "Server missing Paystack configuration." });
    }
    if (!isLivePaystackSecret()) {
      return res.status(500).json({ error: "Server Paystack configuration is still in test mode." });
    }
    
    const verifyRes = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${paystackSecret}` }
    });
    
    const verifyData = await verifyRes.json();
    if (!verifyData.status || verifyData.data.status !== "success") {
      return res.status(400).json({ error: "Payment verification failed." });
    }
    
    // Verify amount matches (Paystack amount is in pesewas)
    const expectedPesewas = amount * 100;
    if (verifyData.data.amount < expectedPesewas) {
       return res.status(400).json({ error: "Payment amount mismatch." });
    }
    
    // Update Firestore
    const schoolRef = admin.firestore().collection("schools").doc(schoolId);
    
    await admin.firestore().runTransaction(async (t) => {
       const doc = await t.get(schoolRef);
       if (!doc.exists) throw new Error("School not found");
       
       const currentBalance = doc.data().smsWallet?.balance || 0;
       const newBalance = currentBalance + credits;
       
       t.update(schoolRef, {
         "smsWallet.balance": newBalance,
         "smsWallet.lastRechargeAt": admin.firestore.FieldValue.serverTimestamp()
       });
       
       // Log the topup
       const logRef = admin.firestore().collection("sms_recharges").doc();
       t.set(logRef, {
         schoolId,
         amount,
         creditsAdded: credits,
         reference,
         rechargedBy: uid,
         createdAt: admin.firestore.FieldValue.serverTimestamp()
       });
    });
    
    return res.json({ success: true, message: `Successfully added ${credits} SMS credits.` });
  } catch (err) {
    console.error("[SMS TopUp Error]:", err.message);
    return res.status(500).json({ error: err.message || "Top-up failed." });
  }
});

/**
 * Initialize a parent fee payment with Paystack on the server so the
 * configured school subaccount is validated before checkout opens.
 * POST /api/payments/initialize-fee-payment
 */
app.post("/api/payments/initialize-fee-payment", authMiddleware, async (req, res) => {
  try {
    const {
      studentId,
      schoolId,
      amount,
      email,
      guardianName,
      studentName,
      feeId,
      feeName,
      academicYear,
      term,
    } = req.body || {};

    const amountNumber = Number(amount);
    if (!studentId || !schoolId || !Number.isFinite(amountNumber) || amountNumber <= 0) {
      return res.status(400).json({ error: "Missing or invalid payment details." });
    }

    if (!PAYSTACK_SECRET_KEY) {
      return res.status(500).json({ error: "Server missing Paystack configuration." });
    }
    if (!paystackConfigReady()) {
      return res.status(500).json({ error: "Server Paystack configuration is still in test mode." });
    }

    const db = admin.firestore();
    const [schoolSnap, studentSnap, userSnap] = await Promise.all([
      db.collection("schools").doc(String(schoolId)).get(),
      db.collection("students").doc(String(studentId)).get(),
      db.collection("users").doc(req.user.uid).get(),
    ]);

    if (!schoolSnap.exists) {
      return res.status(404).json({ error: "School not found." });
    }
    if (!studentSnap.exists) {
      return res.status(404).json({ error: "Student not found." });
    }

    const schoolData = schoolSnap.data() || {};
    const studentData = studentSnap.data() || {};
    const userData = userSnap.exists ? userSnap.data() || {} : {};

    if (studentData.schoolId !== schoolId) {
      return res.status(400).json({ error: "Student does not belong to this school." });
    }

    const role = userData.role || req.user.role;
    if (role === "parent") {
      const parentPhone = String(userData.phoneNumber || req.user.phoneNumber || req.user.uid || "");
      const normalized = (value) => String(value || "").replace(/\D/g, "");
      const studentContactPhones = [
        studentData.fatherPhone,
        studentData.motherPhone,
        studentData.guardianPhone,
      ]
        .map(normalized)
        .filter(Boolean);
      const normalizedParentPhone = normalized(parentPhone);
      const phoneMatches =
        normalizedParentPhone &&
        studentContactPhones.some(
          (studentPhone) =>
            normalizedParentPhone === studentPhone ||
            normalizedParentPhone.endsWith(studentPhone) ||
            studentPhone.endsWith(normalizedParentPhone),
        );
      const linkedStudentIds = [
        ...(Array.isArray(userData.linkedStudentIds) ? userData.linkedStudentIds : []),
        ...(Array.isArray(userData.studentIds) ? userData.studentIds : []),
        ...(Array.isArray(req.user.studentIds) ? req.user.studentIds : []),
      ];

      if (!phoneMatches && !linkedStudentIds.includes(studentId)) {
        return res.status(403).json({ error: "You are not authorized to pay for this student." });
      }
    } else if (role !== "school_admin" && role !== "super_admin") {
      return res.status(403).json({ error: "Forbidden." });
    }

    // In test mode the school's live subaccount is not usable by the Paystack
    // test API, and no real money moves — skip the payout-account checks and
    // the subaccount split so the checkout flow can be exercised end-to-end.
    const paystackTestMode = allowPaystackTestMode() && !isLivePaystackSecret();

    const paymentSettings = schoolData.paymentSettings || {};
    const subaccountCode = String(paymentSettings.subaccountCode || "").trim();
    if (!paystackTestMode) {
      if (!subaccountCode) {
        return res.status(400).json({ error: "The school has not configured an online payout account yet." });
      }
      if (paymentSettings.status !== "active" || paymentSettings.isVerified !== true) {
        return res.status(400).json({
          error: "The school's payout account is awaiting Paystack verification. Online payments will be available after verification.",
        });
      }
    }

    const reference = `FEES-${String(studentId).slice(0, 5)}-${Date.now()}`;
    const payload = {
      email: email || `${String(studentId).slice(0, 8)}@schoolmanagergh.com`,
      amount: Math.round(amountNumber * 100),
      currency: "GHS",
      reference,
      metadata: {
        studentId,
        studentName: studentName || studentData.name || "",
        guardianName: guardianName || studentData.guardianName || "",
        schoolId,
        feeId: feeId || "general",
        feeName: feeName || "School Fees",
        academicYear,
        term,
      },
    };
    if (!paystackTestMode) {
      payload.subaccount = subaccountCode;
    }

    const paystackRes = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const paystackData = await paystackRes.json();

    if (!paystackRes.ok || !paystackData.status) {
      console.error("[Fee Payment Initialize] Paystack error:", paystackData);
      const paystackMessage = String(paystackData.message || "");
      if (/invalid subaccount/i.test(paystackMessage)) {
        await db.collection("schools").doc(String(schoolId)).update({
          "paymentSettings.status": "error",
          "paymentSettings.lastError": "Invalid Paystack subaccount. Recreate the payout account in Paystack live mode.",
          "paymentSettings.lastErrorAt": admin.firestore.FieldValue.serverTimestamp(),
        });
      }
      return res.status(400).json({
        error: /invalid subaccount/i.test(paystackMessage)
          ? "Invalid school payout account. The admin must re-activate Online Payments with a live Paystack subaccount."
          : paystackData.message || "Could not initialize payment.",
      });
    }

    return res.json({
      success: true,
      reference,
      accessCode: paystackData.data.access_code,
      authorizationUrl: paystackData.data.authorization_url,
      paystackMode: paystackTestMode ? "test" : "live",
    });
  } catch (err) {
    console.error("[Fee Payment Initialize Error]:", err.message);
    return res.status(500).json({ error: "Could not initialize payment." });
  }
});

/**
 * Verify a completed Paystack fee payment and record the authoritative
 * student payment document(s) server-side.
 * POST /api/payments/verify-and-record
 */
app.post("/api/payments/verify-and-record", authMiddleware, async (req, res) => {
  try {
    if (!paystackConfigReady()) {
      return res
        .status(500)
        .json({ error: "Server Paystack configuration is unavailable." });
    }

    const verifyPaystackTransaction = async (reference) => {
      const response = await fetch(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        {
          headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` },
          signal: AbortSignal.timeout(15000),
        },
      );
      const payload = await response.json().catch(() => null);
      if (!payload) return { ok: false, status: false };
      return { ok: response.ok, status: payload.status === true, data: payload.data };
    };

    const paymentVerificationService = createPaymentVerificationService({
      db: admin.firestore(),
      FieldValue: admin.firestore.FieldValue,
      verifyTransaction: verifyPaystackTransaction,
    });

    const result = await paymentVerificationService.verifyAndRecordPayment(
      req.user,
      req.body || {},
    );
    return res.json(result);
  } catch (error) {
    if (error instanceof PaymentVerificationError) {
      return res
        .status(error.httpStatus)
        .json({ code: error.code, error: error.message });
    }
    console.error("[VerifyAndRecordPayment] Error:", error?.message || error);
    return res.status(500).json({ error: "Could not verify and record this payment." });
  }
});

/**
 * Get admin payout status for a school's Paystack subaccount.
 * GET /api/payments/:schoolId/payout-status
 */
app.get("/api/payments/:schoolId/payout-status", authMiddleware, async (req, res) => {
  const minimumSettlementAmount = 50;
  const currency = "GHS";

  try {
    const schoolId = String(req.params.schoolId || "").trim();
    if (!schoolId) {
      return res.status(400).json({ error: "School ID is required." });
    }

    const db = admin.firestore();
    const [userSnap, schoolSnap] = await Promise.all([
      db.collection("users").doc(req.user.uid).get(),
      db.collection("schools").doc(schoolId).get(),
    ]);

    if (!schoolSnap.exists) {
      return res.status(404).json({ error: "School not found." });
    }

    const userData = userSnap.data() || {};
    const isSchoolAdmin =
      userData.role === "school_admin" && String(userData.schoolId || "") === schoolId;
    const isSuperAdmin = userData.role === "super_admin";
    if (!isSchoolAdmin && !isSuperAdmin) {
      return res.status(403).json({ error: "Unauthorized to view payout status for this school." });
    }

    const schoolData = schoolSnap.data() || {};
    const paymentSettings = schoolData.paymentSettings || {};
    const paymentAccountStatus = String(paymentSettings.status || "inactive");
    const subaccountCode = String(paymentSettings.subaccountCode || "").trim();
    const schoolSettlementPercentage = Number.isFinite(Number(paymentSettings.schoolSettlementPercentage))
      ? Number(paymentSettings.schoolSettlementPercentage)
      : SCHOOL_SETTLEMENT_PERCENTAGE;

    if (paymentAccountStatus !== "active" || !subaccountCode) {
      return res.json({
        success: true,
        schoolId,
        currency,
        minimumSettlementAmount,
        grossOnlineCollections: 0,
        estimatedSchoolShare: 0,
        settledAmount: 0,
        availableBalance: 0,
        remainingToThreshold: minimumSettlementAmount,
        progressPercent: 0,
        status: "unconfigured",
        paymentAccountStatus,
        lastSettlement: null,
        warnings: [],
        lastRefreshed: new Date().toISOString(),
      });
    }

    const ledgerSnap = await db
      .collection("schools")
      .doc(schoolId)
      .collection("payoutLedger")
      .limit(5000)
      .get();

    if (!ledgerSnap.empty) {
      const ledgerEntries = ledgerSnap.docs.map((docSnap) => ({
        id: docSnap.id,
        ...(docSnap.data() || {}),
      }));
      const creditEntries = ledgerEntries.filter(
        (entry) =>
          entry.type === "payment_received" &&
          entry.direction === "credit" &&
          String(entry.status || "").toLowerCase() === "success",
      );
      const settlementEntries = ledgerEntries.filter(
        (entry) =>
          entry.type === "settlement" &&
          entry.direction === "debit" &&
          ["success", "processing", "pending"].includes(String(entry.status || "").toLowerCase()),
      );

      const grossOnlineCollections = creditEntries.reduce(
        (sum, entry) => sum + Math.max(0, Number(entry.grossAmount ?? entry.amount ?? 0)),
        0,
      );
      const estimatedSchoolShare = creditEntries.reduce(
        (sum, entry) => sum + Math.max(0, Number(entry.schoolShareAmount ?? entry.amount ?? 0)),
        0,
      );
      const settledAmount = settlementEntries.reduce(
        (sum, entry) => sum + Math.max(0, Number(entry.amount || 0)),
        0,
      );
      const availableBalance = Math.max(0, estimatedSchoolShare - settledAmount);
      const remainingToThreshold = Math.max(0, minimumSettlementAmount - availableBalance);
      const progressPercent = Math.min(
        100,
        Math.max(0, (availableBalance / minimumSettlementAmount) * 100),
      );
      const [latestSettlementEntry] = settlementEntries.sort((a, b) => {
        const aTime = new Date(a.settledAt || a.createdAt || a.updatedAt || 0).getTime();
        const bTime = new Date(b.settledAt || b.createdAt || b.updatedAt || 0).getTime();
        return bTime - aTime;
      });

      return res.json({
        success: true,
        schoolId,
        currency,
        minimumSettlementAmount,
        grossOnlineCollections: Number(grossOnlineCollections.toFixed(2)),
        estimatedSchoolShare: Number(estimatedSchoolShare.toFixed(2)),
        settledAmount: Number(settledAmount.toFixed(2)),
        availableBalance: Number(availableBalance.toFixed(2)),
        remainingToThreshold: Number(remainingToThreshold.toFixed(2)),
        progressPercent: Number(progressPercent.toFixed(2)),
        status: availableBalance >= minimumSettlementAmount ? "ready" : "pending",
        paymentAccountStatus,
        source: "payoutLedger",
        lastSettlement: latestSettlementEntry
          ? {
              id: latestSettlementEntry.reference || latestSettlementEntry.id,
              status: latestSettlementEntry.status || "unknown",
              amount: Math.max(0, Number(latestSettlementEntry.amount || 0)),
              settledAt: latestSettlementEntry.settledAt || null,
            }
          : null,
        warnings: [],
        lastRefreshed: new Date().toISOString(),
      });
    }

    return res.json({
      success: true,
      schoolId,
      currency,
      minimumSettlementAmount,
      grossOnlineCollections: 0,
      estimatedSchoolShare: 0,
      settledAmount: 0,
      availableBalance: 0,
      remainingToThreshold: minimumSettlementAmount,
      progressPercent: 0,
      status: "pending",
      paymentAccountStatus,
      source: "payoutLedger",
      lastSettlement: null,
      warnings: ["No live payout ledger entries have been recorded yet."],
      lastRefreshed: new Date().toISOString(),
    });

  } catch (err) {
    console.error("[Payout Status Error]:", err.message);
    return res.status(500).json({ error: "Could not load payout status." });
  }
});

/**
 * Send Payment Invoice via WhatsApp
 * POST /api/payments/send-invoice
 */

const SCHOOL_MANAGER_GH_WHATSAPP_NUMBER = "233201008784";

const writeNotificationLog = async ({ schoolId, recipient, type, status, errorMessage = "", metadata = {} }) => {
  try {
    await admin.firestore().collection("notification_logs").add({
      schoolId: schoolId || null,
      recipient: recipient || "",
      type,
      status,
      errorMessage,
      metadata,
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
      createdAt: Date.now(),
    });
  } catch (err) {
    console.warn("[NotificationLog] Failed:", err.message);
  }
};

const writeAdminNotification = async (schoolId, message) => {
  if (!schoolId) return;
  try {
    const id = `${schoolId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    await admin.firestore().collection("admin_notifications").doc(id).set({
      id,
      schoolId,
      message,
      createdAt: Date.now(),
      isRead: false,
      type: "system",
    });
  } catch (err) {
    console.warn("[AdminNotification] Failed:", err.message);
  }
};

const enqueueWhatsAppRetry = async (payload) => {
  try {
    const ref = await admin.firestore().collection("whatsapp_retry_queue").add({
      ...payload,
      status: "pending",
      attempts: 0,
      maxAttempts: 3,
      nextAttemptAt: Date.now() + 10 * 60 * 1000,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`[WhatsAppRetryQueue] Enqueued retry ${ref.id} type=${payload.type || 'unknown'} recipient=${payload.recipient || (payload.payload && payload.payload.recipient) || 'unknown'}`);
  } catch (err) {
    console.warn("[WhatsAppRetryQueue] Failed:", err.message);
  }
};

const resolvePaymentNotificationRecipients = (studentData, body) => {
  const candidates = [
    body.guardianPhone,
    body.recipientPhone,
    studentData?.guardianPhone,
    studentData?.guardianWhatsApp,
    body.fatherPhone,
    studentData?.fatherPhone,
    studentData?.fatherWhatsApp,
    body.motherPhone,
    studentData?.motherPhone,
    studentData?.motherWhatsApp,
  ];
  return [...new Set(candidates.map(normalizeBroadcastPhone).filter((phone) => /^233\d{9}$/.test(phone)))];
};

const resolvePaymentParentName = (studentData = {}, body = {}) =>
  String(
    body.guardianName ||
      body.parentName ||
      studentData.guardianName ||
      studentData.parentName ||
      studentData.fatherName ||
      studentData.motherName ||
      "Parent",
  ).trim();

const resolvePaymentClassName = (studentData = {}, body = {}) =>
  String(
    body.className ||
      studentData.className ||
      studentData.class ||
      studentData.classLevel ||
      body.classId ||
      studentData.classId ||
      "N/A",
  ).trim();

const resolveSchoolAdminSmsRecipient = async ({ schoolId, settings = {}, schoolData = {}, body = {} }) => {
  const notificationSettings = settings.notificationSettings || {};
  const directCandidates = [
    notificationSettings.adminSmsNumber,
    notificationSettings.adminPhone,
    notificationSettings.adminWhatsAppNumber,
    body.adminPhone,
    schoolData.phone,
    schoolData.contactPhone,
    settings.phone,
    settings.contactPhone,
    schoolData.paymentSettings?.contactPhone,
  ];
  const directRecipient = directCandidates
    .map(normalizeBroadcastPhone)
    .find((phone) => /^233\d{9}$/.test(phone));
  if (directRecipient) return directRecipient;

  if (!schoolId) return "";
  try {
    const adminSnap = await admin
      .firestore()
      .collection("users")
      .where("schoolId", "==", String(schoolId))
      .where("role", "==", "school_admin")
      .limit(5)
      .get();
    for (const docSnap of adminSnap.docs) {
      const userData = docSnap.data() || {};
      const phone = normalizeBroadcastPhone(
        userData.phoneNumber || userData.phone || userData.contactPhone || userData.whatsapp || "",
      );
      if (/^233\d{9}$/.test(phone)) return phone;
    }
  } catch (err) {
    console.warn("[SMS Invoice] Could not resolve school admin phone:", err?.message || err);
  }
  return "";
};

const sendPaymentInvoiceSmsNotifications = async ({
  resolvedSchoolId,
  settings,
  schoolData,
  studentData,
  body,
}) => {
  const {
    amount,
    reference,
    studentId,
    studentName,
    feeName,
    paymentId,
  } = body || {};
  const notificationSettings = settings.notificationSettings || {};
  const schoolName = settings.schoolName || schoolData.name || "School Manager GH";
  const effectiveStudentName = studentName || studentData.name || "Student";
  const effectiveFeeName = feeName || "School Fees";
  const parentName = resolvePaymentParentName(studentData, body);
  const className = resolvePaymentClassName(studentData, body);
  const shouldSendAdminAlert =
    body?.notifyAdmin !== false && body?.source !== "admin_manual_receipt";
  const results = [];
  const smsNotificationsEnabled =
    notificationSettings.enableSmsNotifications ??
    notificationSettings.enableWhatsAppNotifications ??
    true;

  if (!smsNotificationsEnabled) {
    results.push({
      success: false,
      skipped: true,
      channel: "sms",
      type: "payment_invoice_parent",
      error: "SMS notifications are disabled.",
    });
    results.push({
      success: false,
      skipped: true,
      channel: "sms",
      type: "payment_alert_admin",
      error: "SMS notifications are disabled.",
    });
    return results;
  }

  if (notificationSettings.enableInvoiceNotifications !== false) {
    const parentRecipients = resolvePaymentNotificationRecipients(studentData, body);
    const customParentMessage =
      body?.source === "admin_manual_receipt" && typeof body?.customParentMessage === "string"
        ? body.customParentMessage.trim().slice(0, 480)
        : "";
    const parentMessage = customParentMessage || [
      `${schoolName} receipt: GHS ${amount} received.`,
      `Child: ${effectiveStudentName}.`,
      `Fee: ${effectiveFeeName}.`,
      `Ref: ${reference}.`,
    ].join(" ");

    for (const recipient of parentRecipients) {
      const smsResult = await sendSmsWithWallet({
        schoolId: resolvedSchoolId,
        phone: recipient,
        message: parentMessage,
      });
      const result = { recipient, ...smsResult, channel: "sms", type: "payment_invoice_parent" };
      results.push(result);
      await writeNotificationLog({
        schoolId: resolvedSchoolId,
        recipient,
        type: "payment_invoice_parent",
        status: smsResult.success ? "sent" : "failed",
        errorMessage: smsResult.success ? "" : smsResult.error || "SMS send failed.",
        metadata: {
          reference,
          studentId,
          channel: "sms",
          senderId: smsResult.senderId || null,
          providerMessage: smsResult.providerMessage || "",
          providerResponse: smsResult.providerResponse || null,
        },
      });
    }
  }

  if (notificationSettings.enablePaymentAlerts !== false && shouldSendAdminAlert) {
    const adminRecipient = await resolveSchoolAdminSmsRecipient({
      schoolId: resolvedSchoolId,
      settings,
      schoolData,
      body,
    });
    if (adminRecipient) {
      const adminMessage = [
        `${schoolName} notification: ${parentName} made payment for ${effectiveStudentName}.`,
        `Amount: GHS ${amount}.`,
        `Class: ${className}.`,
        `Fee: ${effectiveFeeName}.`,
        `Ref: ${reference}.`,
      ].join(" ");
      const adminResult = await sendSmsWithWallet({
        schoolId: resolvedSchoolId,
        phone: adminRecipient,
        message: adminMessage,
      });
      results.push({ recipient: adminRecipient, ...adminResult, channel: "sms", type: "payment_alert_admin" });
      await writeNotificationLog({
        schoolId: resolvedSchoolId,
        recipient: adminRecipient,
        type: "payment_alert_admin",
        status: adminResult.success ? "sent" : "failed",
        errorMessage: adminResult.success ? "" : adminResult.error || "SMS send failed.",
        metadata: {
          reference,
          studentId,
          channel: "sms",
          senderId: adminResult.senderId || null,
          providerMessage: adminResult.providerMessage || "",
          providerResponse: adminResult.providerResponse || null,
        },
      });
    } else {
      results.push({
        success: false,
        skipped: true,
        channel: "sms",
        type: "payment_alert_admin",
        error: "No school admin phone number found.",
      });
      await writeNotificationLog({
        schoolId: resolvedSchoolId,
        recipient: "",
        type: "payment_alert_admin",
        status: "skipped",
        errorMessage: "No school admin phone number found.",
        metadata: { reference, studentId, channel: "sms" },
      });
    }
  } else if (!shouldSendAdminAlert) {
    results.push({
      success: false,
      skipped: true,
      channel: "sms",
      type: "payment_alert_admin",
      error: "Admin alert skipped for manual receipt send.",
    });
  }

  if (paymentId) {
    const sentResult = results.find((item) => item.success && item.type === "payment_invoice_parent") ||
      results.find((item) => item.success);
    await admin.firestore().collection("payments").doc(String(paymentId)).set(
      {
        invoiceNotificationStatus: sentResult ? "sent" : "failed",
        invoiceNotificationChannel: "sms",
        invoiceNotificationPhone: sentResult?.phone || sentResult?.recipient || null,
        invoiceNotificationSentAt: admin.firestore.FieldValue.serverTimestamp(),
        invoiceNotificationError: sentResult ? null : results.find((item) => item.error)?.error || "SMS notification failed.",
      },
      { merge: true },
    );
  }

  const failures = results.filter((result) => !result.success && !result.skipped);
  if (failures.length) {
    await writeAdminNotification(
      resolvedSchoolId,
      `Some SMS payment notifications failed for ${effectiveStudentName}. Check SMS wallet balance and phone numbers.`,
    );
  }

  return results;
};

const resolveInvoicePdfBase64 = async ({ base64Pdf, invoiceStoragePath, invoiceDownloadUrl }) => {
  if (typeof base64Pdf === "string" && base64Pdf.trim()) {
    const cleanBase64 = base64Pdf.includes("base64,")
      ? base64Pdf.split("base64,")[1]
      : base64Pdf;
    return {
      cleanBase64,
      source: "base64",
    };
  }

  const storagePath = String(invoiceStoragePath || "").trim();
  if (storagePath) {
    const bucket = admin.storage().bucket();
    const [buffer] = await bucket.file(storagePath).download();
    return {
      cleanBase64: buffer.toString("base64"),
      source: "storage",
    };
  }

  const downloadUrl = String(invoiceDownloadUrl || "").trim();
  if (downloadUrl) {
    const response = await fetch(downloadUrl);
    if (!response.ok) {
      throw new Error(`Invoice PDF download failed with status ${response.status}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    return {
      cleanBase64: Buffer.from(arrayBuffer).toString("base64"),
      source: "url",
    };
  }

  throw new Error("Student ID and PDF data are required.");
};

const persistInvoicePdfToStorage = async ({
  base64Pdf,
  invoiceStoragePath,
  resolvedSchoolId,
  studentId,
  reference,
}) => {
  const requestedPath = String(invoiceStoragePath || "").trim();
  if (requestedPath) {
    return requestedPath;
  }

  if (!base64Pdf || !base64Pdf.trim()) {
    return "";
  }

  const safeReference = String(reference || Date.now())
    .replace(/[^a-z0-9_-]/gi, "_")
    .slice(0, 128);
  const path = `invoice-pdfs/${resolvedSchoolId || "unknown"}/${studentId}/${safeReference}.pdf`;
  const cleanBase64 = base64Pdf.includes("base64,")
    ? base64Pdf.split("base64,")[1]
    : base64Pdf;
  const buffer = Buffer.from(cleanBase64, "base64");
  const downloadToken = crypto.randomUUID?.() || crypto.randomBytes(16).toString("hex");
  const bucketCandidates = getStorageBucketCandidates();
  
  if (!bucketCandidates.length) {
    console.warn("[Invoice] No Firebase Storage bucket configured. Proceeding without storage persistence.");
    return "";
  }

  let lastError = null;
  for (const bucketName of bucketCandidates) {
    try {
      const bucket = admin.storage().bucket(bucketName);
      const file = bucket.file(path);
      await file.save(buffer, {
        metadata: {
          contentType: "application/pdf",
          cacheControl: "public, max-age=31536000",
          metadata: {
            firebaseStorageDownloadTokens: downloadToken,
          },
        },
      });
      return path;
    } catch (err) {
      lastError = err;
      console.warn("[Invoice] Storage save failed for bucket:", bucketName, err?.message || err);
    }
  }
  
  console.warn("[Invoice] PDF storage persistence failed. Will proceed with base64 transmission:", lastError?.message || "Unknown error");
  return "";
};

const shouldProcessInvoiceNotificationsInline = () => {
  const setting = String(process.env.INVOICE_NOTIFICATIONS_INLINE || "")
    .trim()
    .toLowerCase();
  return ["1", "true", "yes", "on"].includes(setting);
};

const INVOICE_NOTIFICATION_CONCURRENCY = Math.max(
  1,
  Math.min(5, Math.floor(parsePositiveNumber(process.env.INVOICE_NOTIFICATION_CONCURRENCY, 1))),
);
const invoiceNotificationQueue = [];
let activeInvoiceNotificationJobs = 0;

const processPaymentInvoiceNotification = async ({
  svc,
  resolvedSchoolId,
  settings,
  schoolData,
  studentData,
  body,
  cleanBase64,
  payloadSize,
}) => {
  const {
    amount,
    reference,
    studentId,
    studentName,
    feeName,
    adminPhone,
  } = body || {};
  const notificationSettings = settings.notificationSettings || {};
  const schoolName = settings.schoolName || schoolData.name || "School Manager GH";
  const effectiveStudentName = studentName || studentData.name || "Student";
  const caption = `School Manager GH Notification\n\n${schoolName}\n\nPayment received successfully for:\nStudent: ${effectiveStudentName}\nAmount: GHS ${amount}\n\nInvoice attached.\n\nSent via School Manager GH WhatsApp Service\n+233201008784`;
  const filename = `Invoice_${reference}.pdf`;
  const mimetype = "application/pdf";
  const results = [];

  if (notificationSettings.enableInvoiceNotifications !== false) {
    const recipients = resolvePaymentNotificationRecipients(studentData, body);
    for (const recipient of recipients) {
      const result = await svc.sendWhatsAppMedia(recipient, caption, cleanBase64, filename, mimetype);
      if (!result.success) {
        const smsMessage = [
          `Payment received for ${effectiveStudentName}.`,
          `Amount: GHS ${amount}.`,
          `Fee: ${feeName || "School Fees"}.`,
          `Reference: ${reference}.`,
          `This is a notification from ${schoolName}.`,
        ].join(" ");

        const smsResult = await sendSmsWithWallet({
          schoolId: resolvedSchoolId,
          phone: recipient,
          message: smsMessage,
        });

        const finalResult = smsResult.success
          ? { recipient, ...smsResult, channel: "sms", fallback: true }
          : { recipient, ...result, channel: "whatsapp", fallback: true };

        results.push(finalResult);
        await writeNotificationLog({
          schoolId: resolvedSchoolId,
          recipient,
          type: "payment_invoice_parent",
          status: smsResult.success ? "sent" : "failed",
          errorMessage: smsResult.success ? "" : smsResult.error || result.error || "",
          metadata: {
            reference,
            studentId,
            centralNumber: SCHOOL_MANAGER_GH_WHATSAPP_NUMBER,
            payloadSize,
            fallback: "sms",
          },
        });

        if (!smsResult.success) {
          await enqueueWhatsAppRetry({
            schoolId: resolvedSchoolId,
            recipient,
            type: "payment_invoice_parent",
            payload: { caption, cleanBase64, filename, mimetype },
            lastError: smsResult.error || result.error || "Send failed",
          });
        }
        continue;
      }

      results.push({ recipient, ...result, channel: "whatsapp" });
      await writeNotificationLog({
        schoolId: resolvedSchoolId,
        recipient,
        type: "payment_invoice_parent",
        status: "sent",
        errorMessage: "",
        metadata: { reference, studentId, centralNumber: SCHOOL_MANAGER_GH_WHATSAPP_NUMBER, payloadSize },
      });
    }
  }

  const adminRecipient = normalizeBroadcastPhone(
    notificationSettings.adminWhatsAppNumber || adminPhone || schoolData.phone || settings.phone || "",
  );
  if (notificationSettings.enablePaymentAlerts !== false && /^233\d{9}$/.test(adminRecipient)) {
    const adminMessage = `School Manager GH Notification\n\n${schoolName}\n\nPayment received successfully for:\nStudent: ${effectiveStudentName}\nAmount: GHS ${amount}\nFee: ${feeName || "School Fees"}\nReference: ${reference}\n\nSent via School Manager GH WhatsApp Service\n+233201008784`;
    const adminResult = await svc.sendWhatsAppMessage(adminRecipient, adminMessage);
    results.push({ recipient: adminRecipient, ...adminResult });
    await writeNotificationLog({
      schoolId: resolvedSchoolId,
      recipient: adminRecipient,
      type: "payment_alert_admin",
      status: adminResult.success ? "sent" : "failed",
      errorMessage: adminResult.error || "",
      metadata: { reference, studentId, centralNumber: SCHOOL_MANAGER_GH_WHATSAPP_NUMBER },
    });
  }

  if (results.some((result) => !result.success)) {
    await writeAdminNotification(
      resolvedSchoolId,
      `Some WhatsApp payment notifications failed for ${effectiveStudentName}. They were added to the retry queue.`,
    );
  }

  return results;
};

const schedulePaymentInvoiceNotification = (job) => {
  invoiceNotificationQueue.push(job);
  drainPaymentInvoiceNotificationQueue();
};

const drainPaymentInvoiceNotificationQueue = () => {
  while (
    activeInvoiceNotificationJobs < INVOICE_NOTIFICATION_CONCURRENCY &&
    invoiceNotificationQueue.length
  ) {
    const job = invoiceNotificationQueue.shift();
    activeInvoiceNotificationJobs += 1;
    runPaymentInvoiceNotificationJob(job).finally(() => {
      activeInvoiceNotificationJobs = Math.max(0, activeInvoiceNotificationJobs - 1);
      drainPaymentInvoiceNotificationQueue();
    });
  }
};

const runPaymentInvoiceNotificationJob = async (job) => {
  const run = async () => {
    try {
      const results = await processPaymentInvoiceNotification(job);
      console.log(
        `[Invoice] Background notification completed for ${job.body?.reference || "unknown"} (${results.length} sends).`,
      );
    } catch (error) {
      console.error("[Invoice] Background notification failed:", error?.message || error);
      await writeNotificationLog({
        schoolId: job.resolvedSchoolId,
        recipient: "multiple",
        type: "payment_invoice",
        status: "failed",
        errorMessage: error?.message || "Background notification failed.",
        metadata: {
          reference: job.body?.reference,
          studentId: job.body?.studentId,
          background: true,
        },
      });
      await enqueueWhatsAppRetry({
        schoolId: job.resolvedSchoolId,
        type: "payment_invoice",
        payload: { ...job.body, schoolId: job.resolvedSchoolId },
        lastError: error?.message || "Background notification failed.",
      });
    }
  };

  if (typeof setImmediate === "function") {
    await new Promise((resolve) => setImmediate(resolve));
    await run();
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  await run();
};

// Send Payment Invoice via WhatsApp
// POST /api/payments/send-invoice
app.post("/api/payments/send-invoice", authMiddleware, async (req, res) => {
  try {
    {
      const {
        studentId,
        schoolId,
        amount,
        reference,
        base64Pdf,
        invoiceStoragePath,
        invoiceDownloadUrl,
        studentName,
        feeName,
        adminPhone,
        paymentId,
        forceInline,
      } = req.body || {};
      if (!studentId) {
        return res.status(400).json({ error: "Student ID is required." });
      }

      const db = admin.firestore();
      const studentSnap = await db.collection("students").doc(String(studentId)).get();
      const studentData = studentSnap.exists ? studentSnap.data() || {} : {};
      const resolvedSchoolId = String(schoolId || studentData.schoolId || "").trim();
      const [settingsSnap, schoolSnap] = await Promise.all([
        resolvedSchoolId ? db.collection("settings").doc(resolvedSchoolId).get() : Promise.resolve(null),
        resolvedSchoolId ? db.collection("schools").doc(resolvedSchoolId).get() : Promise.resolve(null),
      ]);
      const settings = settingsSnap?.exists ? settingsSnap.data() || {} : {};
      const schoolData = schoolSnap?.exists ? schoolSnap.data() || {} : {};
      const notificationSettings = settings.notificationSettings || {};
      // An admin_manual_receipt send must carry the exact message the admin
      // reviewed in the SMS composer. If it arrives without one, the server
      // would silently fall back to its own default template — which has a
      // different format and no outstanding balance. Reject it here so the
      // admin gets a toast and retries instead of the parent receiving a
      // receipt that never went through review.
      if (
        req.body?.source === "admin_manual_receipt" &&
        typeof req.body?.customParentMessage !== "string"
      ) {
        return res.status(400).json({
          error:
            "Admin receipt sends must include the reviewed parent message (customParentMessage).",
        });
      }
      const recipientPhones = resolvePaymentNotificationRecipients(studentData, req.body);
      const firstRecipient = recipientPhones[0] || null;
      const inlineProcessing = Boolean(forceInline) || shouldProcessInvoiceNotificationsInline();

      if (
        (notificationSettings.enablePaymentAlerts === false &&
          notificationSettings.enableInvoiceNotifications === false)
      ) {
        await writeNotificationLog({
          schoolId: resolvedSchoolId,
          recipient: "",
          type: "payment_invoice",
          status: "skipped",
          metadata: { reason: "Notification settings disabled", reference, studentId },
        });
        return res.json({ success: true, skipped: true });
      }

      const smsResults = await sendPaymentInvoiceSmsNotifications({
        resolvedSchoolId,
        settings,
        schoolData,
        studentData,
        body: req.body,
      });
      const parentSmsResults = smsResults.filter((item) => item.type === "payment_invoice_parent");
      const adminSmsResults = smsResults.filter((item) => item.type === "payment_alert_admin");
      const firstParentFailure = parentSmsResults.find((item) => !item.success);
      const parentSmsSent = parentSmsResults.some((item) => item.success && item.channel === "sms");
      const adminSmsSent = adminSmsResults.some((item) => item.success && item.channel === "sms");
      const smsNotificationSummary = {
        smsSent: smsResults.some((item) => item.success && item.channel === "sms"),
        parentSmsSent,
        adminSmsSent,
        anyFailed: smsResults.some((item) => !item.success && !item.skipped),
        error: firstParentFailure?.error || null,
        channels: ["sms"],
      };
      return res.json({
        success: parentSmsSent,
        channel: "sms",
        results: smsResults,
        notificationSummary: smsNotificationSummary,
        error: parentSmsSent
          ? undefined
          : firstParentFailure?.error || "No parent receipt SMS was sent.",
      });

      const invoiceStoragePathToUse = await persistInvoicePdfToStorage({
        base64Pdf,
        invoiceStoragePath,
        resolvedSchoolId,
        studentId: String(studentId),
        reference,
      });
      const invoicePdf = await resolveInvoicePdfBase64({
        base64Pdf,
        invoiceStoragePath: invoiceStoragePathToUse,
        invoiceDownloadUrl,
      });
      const cleanBase64 = invoicePdf.cleanBase64;
      const payloadSize = cleanBase64.length;
      if (payloadSize < 1000) {
        return res.status(400).json({ error: "Invalid PDF payload (too small)." });
      }

      const svc = await loadWhatsAppService();
      const statusInfo = svc?.getWhatsAppStatus ? svc.getWhatsAppStatus() : { status: "unavailable" };
      if (svc && statusInfo.status !== "ready" && svc.initWhatsAppClient) {
        console.log("[WhatsApp] Central client not ready. Initializing on demand...");
        svc.initWhatsAppClient();
        const ready = await new Promise((resolve) => {
          const timeout = setTimeout(() => resolve(false), 30000);
          const checkReady = () => {
            const freshStatus = svc.getWhatsAppStatus();
            if (freshStatus.status === "ready") {
              clearTimeout(timeout);
              resolve(true);
            } else if (freshStatus.status === "error") {
              clearTimeout(timeout);
              resolve(false);
            } else {
              setTimeout(checkReady, 1000);
            }
          };
          checkReady();
        });
        if (ready) {
          console.log("[WhatsApp] Central client became ready during invoice send.");
        }
      }

      const currentStatusInfo = svc?.getWhatsAppStatus ? svc.getWhatsAppStatus() : { status: "unavailable" };
      if (!svc || currentStatusInfo.status !== "ready") {
        const errorMessage = `Central WhatsApp session is not ready (${currentStatusInfo.status}).`;
        if (inlineProcessing && firstRecipient) {
          const smsMessage = [
            `Payment received for ${studentName || studentData.name || "Student"}.`,
            `Amount: GHS ${amount}.`,
            `Fee: ${feeName || "School Fees"}.`,
            `Reference: ${reference}.`,
            `This is a notification from ${settings.schoolName || schoolData.name || "School Manager GH"}.`,
          ].join(" ");
          const smsResult = await sendSmsWithWallet({
            schoolId: resolvedSchoolId,
            phone: firstRecipient,
            message: smsMessage,
          });
          if (paymentId) {
            await db.collection("payments").doc(String(paymentId)).set(
              {
                invoiceNotificationStatus: smsResult.success ? "sent" : "failed",
                invoiceNotificationChannel: smsResult.success ? "sms" : null,
                invoiceNotificationPhone: firstRecipient,
                invoiceNotificationSentAt: smsResult.success
                  ? admin.firestore.FieldValue.serverTimestamp()
                  : admin.firestore.FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          }
          if (smsResult.success) {
            return res.json({ success: true, channel: "sms", fallback: true, result: smsResult });
          }
        }

        await writeNotificationLog({
          schoolId: resolvedSchoolId,
          recipient: "multiple",
          type: "payment_invoice",
          status: "queued",
          errorMessage,
          metadata: { reference, studentId, centralNumber: SCHOOL_MANAGER_GH_WHATSAPP_NUMBER },
        });
        await writeAdminNotification(
          resolvedSchoolId,
          `WhatsApp notification queued for ${studentName || studentData.name || "student"} because the central sender is not ready.`,
        );
        await enqueueWhatsAppRetry({
          schoolId: resolvedSchoolId,
          type: "payment_invoice",
          payload: {
            ...req.body,
            schoolId: resolvedSchoolId,
            invoiceStoragePath: invoiceStoragePathToUse,
          },
          lastError: errorMessage,
        });
        if (paymentId) {
          await db.collection("payments").doc(String(paymentId)).set(
            {
              invoiceNotificationStatus: "queued",
              invoiceNotificationChannel: "whatsapp",
              invoiceNotificationPhone: firstRecipient,
              invoiceNotificationSentAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
        return res.json({ success: true, queued: true, whatsappStatus: statusInfo.status });
      }

      const invoiceJob = {
        svc,
        resolvedSchoolId,
        settings,
        schoolData,
        studentData,
        body: {
          ...req.body,
          invoiceStoragePath: invoiceStoragePathToUse,
        },
        cleanBase64,
        payloadSize,
      };

      if (!inlineProcessing) {
        await writeNotificationLog({
          schoolId: resolvedSchoolId,
          recipient: "multiple",
          type: "payment_invoice",
          status: "queued",
          metadata: {
            reference,
            studentId,
            centralNumber: SCHOOL_MANAGER_GH_WHATSAPP_NUMBER,
            background: true,
            payloadSize,
            invoiceSource: invoicePdf.source,
          },
        });
        if (paymentId) {
          await db.collection("payments").doc(String(paymentId)).set(
            {
              invoiceNotificationStatus: "queued",
              invoiceNotificationChannel: "whatsapp",
              invoiceNotificationPhone: firstRecipient,
              invoiceNotificationSentAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
        schedulePaymentInvoiceNotification(invoiceJob);
        return res.json({ success: true, queued: true, background: true, size: payloadSize });
      }

      const results = await processPaymentInvoiceNotification(invoiceJob);
      if (paymentId) {
        const sentResult = results.find((item) => item.success);
        const status = sentResult ? "sent" : "failed";
        const channel = sentResult?.channel || results[0]?.channel || "whatsapp";
        const phone = sentResult?.phone || results[0]?.phone || firstRecipient;
        await db.collection("payments").doc(String(paymentId)).set(
          {
            invoiceNotificationStatus: status,
            invoiceNotificationChannel: channel,
            invoiceNotificationPhone: phone,
            invoiceNotificationSentAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }
      const notificationSummary = {
        whatsappSent: results.some((item) => item.success && item.channel === "whatsapp"),
        smsFallbackSent: results.some((item) => item.success && item.channel === "sms"),
        anyFailed: results.some((item) => !item.success),
        channels: Array.from(new Set(results.map((item) => item.channel).filter(Boolean))),
      };
      return res.json({ success: true, size: payloadSize, results, notificationSummary });
    }

    const { studentId, amount, reference, base64Pdf, studentName, guardianPhone, feeName, adminPhone } = req.body;
    console.log(`[Invoice] Received request payload for: ${studentName}`);
    if (!guardianPhone || !base64Pdf) {
      console.warn('[Invoice] Missing guardianPhone or base64Pdf');
      return res.status(400).json({ error: "Guardian phone and PDF data are required." });
    }
    const svc = await loadWhatsAppService();
    if (!svc) {
      console.error('[Invoice] WhatsApp service unavailable');
      return res.status(503).json({ error: "WhatsApp service unavailable." });
    }

    const readiness = svc.ensureWhatsAppReady
      ? await svc.ensureWhatsAppReady()
      : { ready: false, status: "unavailable" };
    if (!readiness.ready) {
      console.error("[Invoice] WhatsApp is not ready:", readiness);
      return res.status(503).json({
        error:
          readiness.status === "qr_ready"
            ? "WhatsApp is waiting for admin pairing. Open the Admin Panel and connect WhatsApp."
            : `WhatsApp client is not ready (Status: ${readiness.status}). Please reconnect WhatsApp in the Admin Panel.`,
        whatsappStatus: readiness.status,
        lastError: readiness.lastError || null,
      });
    }

    const caption = `Dear Parent, please find attached the receipt for your fee payment of GHS ${amount} for ${studentName}. Reference: ${reference}. Thank you!`;
    const filename = `Invoice_${reference}.pdf`;
    const mimetype = "application/pdf";
    console.log(`[Invoice] Attempting to send WhatsApp invoice to ${guardianPhone} for ${studentName} (Ref: ${reference})`);
    const cleanBase64 = base64Pdf.includes("base64,") ? base64Pdf.split("base64,")[1] : base64Pdf;
    
    // Diagnostic Logging
    const payloadSize = cleanBase64.length;
    const isPDF = cleanBase64.startsWith("JVBERi0"); // %PDF- in base64 usually starts with this
    console.log(`[Invoice] Payload Analysis: Size=${(payloadSize/1024).toFixed(2)}KB, isPDFHeader=${isPDF}`);

    if (payloadSize < 1000) {
      console.error("[Invoice] Payload size too small - possibly corrupted or blank PDF");
      return res.status(400).json({ error: "Invalid PDF payload (too small)." });
    }
    
    // Add a tiny stability delay before sending media to prevent frame detachment
    await new Promise(resolve => setTimeout(resolve, 500));
    
    const result = await svc.sendWhatsAppMedia(guardianPhone, caption, cleanBase64, filename, mimetype);
    console.log(`[Invoice] Parent WhatsApp result for ${studentName}:`, result.success ? "✅ Success" : `❌ Failed: ${result.error}`);
    
    // ANTI-BAN: Add an 8 second delay before sending the admin notification to prevent "burst" flags
    console.log(`[Invoice] Waiting 8 seconds before sending admin notification to simulate human typing...`);
    await new Promise(resolve => setTimeout(resolve, 8000));
    
    // Notify the school admin about the payment
    const adminMessage = `🟢 *New Payment Received*\n\nStudent: *${studentName}*\nAmount: *GHS ${amount}*\nFee: *${feeName || "School Fees"}*\nReference: ${reference}`;
    
    try {
      if (adminPhone) {
        console.log(`[Invoice] Attempting Admin notification to ${adminPhone}`);
        const adminResult = await svc.sendWhatsAppMessage(adminPhone, adminMessage);
        if (!adminResult.success && svc.sendWhatsAppToSelf) {
          console.log(`[Invoice] Admin notify failed, falling back to Send-To-Self`);
          await svc.sendWhatsAppToSelf(adminMessage);
        }
      } else if (svc.sendWhatsAppToSelf) {
        console.log(`[Invoice] No adminPhone provided, using Send-To-Self`);
        await svc.sendWhatsAppToSelf(adminMessage);
      }
    } catch (adminErr) {
      console.warn(`[Invoice] Admin notification secondary failure (non-critical):`, adminErr.message);
    }
    
    if (!result.success) {
      console.error(`[Invoice] Final failure returning to client: ${result.error}`);
      return res.status(500).json({ error: result.error });
    }
    return res.json({ success: true, size: payloadSize });
  } catch (error) {
    console.error("Error sending WhatsApp invoice:", error);
    await writeNotificationLog({
      schoolId: req.body?.schoolId || null,
      recipient: "multiple",
      type: "payment_invoice",
      status: "failed",
      errorMessage: error?.message || "Internal server error.",
      metadata: { reference: req.body?.reference, studentId: req.body?.studentId },
    });
    return res.json({ success: true, queued: true, warning: "Notification failed and was logged for review." });
  }
});

/**
 * Setup Paystack Subaccount for Schools
 * POST /api/schools/setup-payment
 */
false && app.post("/api/schools/setup-payment", authMiddleware, async (req, res) => {
  try {
    const { role } = req.user;
    if (role !== "school_admin" && role !== "super_admin") {
      return res.status(403).json({ error: "Forbidden. Only admins can setup payments." });
    }

    const { schoolId, businessName, bankCode, accountNumber, contactPhone, method, bankName, accountName, momoNetwork, momoNumber, momoName } = req.body;

    if (!schoolId || !businessName || !bankCode || !accountNumber) {
      return res.status(400).json({ error: "Missing required fields for Paystack subaccount." });
    }

    const paystackSecret = process.env.PAYSTACK_SECRET_KEY;
    if (!paystackSecret) {
      return res.status(500).json({ error: "Server missing Paystack configuration." });
    }
    if (!isLivePaystackSecret()) {
      return res.status(500).json({ error: "Server Paystack configuration is still in test mode." });
    }

    const payload = {
      business_name: businessName,
      settlement_bank: bankCode,
      account_number: accountNumber,
      percentage_charge: PLATFORM_FEE_PERCENTAGE,
      primary_contact_phone: contactPhone || ""
    };
    
    console.log("[Setup Payment] Sending payload to Paystack:", { ...payload, secret_key: paystackSecret.substring(0, 10) + "..." });

    const psRes = await fetch("https://api.paystack.co/subaccount", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${paystackSecret}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    const psData = await psRes.json();
    console.log("[Setup Payment] Paystack response:", JSON.stringify(psData, null, 2));

    if (!psData.status) {
      return res.status(400).json({ error: psData.message || "Failed to create Paystack subaccount" });
    }

    const subaccountCode = psData.data.subaccount_code;
    console.log("[Setup Payment] Successfully extracted subaccount code:", subaccountCode);

    // Save configuration back to the school document
    const paymentSettings = {
      method,
      status: "active",
      subaccountCode,
      platformFeePercentage: PLATFORM_FEE_PERCENTAGE,
      schoolSettlementPercentage: SCHOOL_SETTLEMENT_PERCENTAGE,
      ...(method === "Bank" ? { bankName, accountNumber, accountName } : { momoNetwork, momoNumber, momoName })
    };

    await admin.firestore().collection("schools").doc(schoolId).update({
      paymentSettings
    });

    return res.json({ success: true, subaccountCode, paymentSettings });
  } catch (err) {
    console.error("[Setup Payment Error]:", err.message);
    return res.status(500).json({ error: "Internal server error." });
  }
});

/**
 * Refresh the real verification state of a school's Paystack subaccount.
 * GET /api/schools/:schoolId/payment-verification
 */
app.get("/api/schools/:schoolId/payment-verification", authMiddleware, async (req, res) => {
  try {
    const schoolId = String(req.params.schoolId || "").trim();
    const userDoc = await admin.firestore().collection("users").doc(req.user.uid).get();
    const userData = userDoc.data() || {};
    const isSchoolAdmin = userData.role === "school_admin" && String(userData.schoolId || "") === schoolId;
    const isSuperAdmin = userData.role === "super_admin";
    if (!schoolId || (!isSchoolAdmin && !isSuperAdmin)) {
      return res.status(403).json({ error: "Unauthorized to check this payment account." });
    }

    const schoolRef = admin.firestore().collection("schools").doc(schoolId);
    const schoolDoc = await schoolRef.get();
    if (!schoolDoc.exists) {
      return res.status(404).json({ error: "School not found." });
    }

    const subaccountCode = String(schoolDoc.data()?.paymentSettings?.subaccountCode || "").trim();
    if (!subaccountCode) {
      return res.status(400).json({ error: "No Paystack subaccount has been configured." });
    }
    if (!PAYSTACK_SECRET_KEY || !isLivePaystackSecret()) {
      return res.status(500).json({ error: "Live Paystack verification is not configured." });
    }

    const paystackResponse = await fetch(
      `https://api.paystack.co/subaccount/${encodeURIComponent(subaccountCode)}`,
      { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` } },
    );
    const paystackData = await paystackResponse.json();
    if (!paystackResponse.ok || !paystackData.status) {
      return res.status(400).json({
        error: paystackData.message || "Could not retrieve Paystack verification status.",
      });
    }

    const isVerified = paystackData.data?.is_verified === true;
    const isActive = paystackData.data?.active !== false;
    const status = !isActive ? "error" : isVerified ? "active" : "pending_verification";
    const verificationStatus = !isActive ? "inactive" : isVerified ? "verified" : "pending";
    const updates = {
      "paymentSettings.status": status,
      "paymentSettings.verificationStatus": verificationStatus,
      "paymentSettings.isVerified": isVerified,
      "paymentSettings.paystackAccountName": paystackData.data?.account_name || null,
      "paymentSettings.lastVerificationCheckAt": admin.firestore.FieldValue.serverTimestamp(),
    };
    if (isVerified) {
      updates["paymentSettings.verifiedAt"] = admin.firestore.FieldValue.serverTimestamp();
    }
    await schoolRef.update(updates);

    return res.json({
      success: true,
      subaccountCode,
      status,
      verificationStatus,
      isVerified,
      paystackAccountName: paystackData.data?.account_name || null,
    });
  } catch (error) {
    console.error("[Payment Verification] Error:", error?.message || error);
    return res.status(500).json({ error: "Could not refresh payment verification status." });
  }
});

app.post(
  "/api/schools/term-rollover/check",
  authLimiter,
  authMiddleware,
  schoolAdminMiddleware,
  async (req, res) => {
    try {
      const schoolId = req.callerDoc?.schoolId;
      const result = await retryFirebaseAdminQuotaCall(
        `term-rollover check ${schoolId}`,
        () =>
          termRolloverService.rolloverSchool(schoolId, {
            source: "school_admin_dashboard",
          }),
      );
      await publishCarryForwardReviewAfterRollover(schoolId, result);
      return res.json({ success: true, ...result });
    } catch (error) {
      console.error("[TermRollover] Admin check failed:", error);
      return res.status(500).json({
        error: error?.message || "Term rollover check failed",
      });
    }
  },
);

app.post(
  "/api/superadmin/schools/:schoolId/term-rollover",
  authLimiter,
  authMiddleware,
  superAdminMiddleware,
  async (req, res) => {
    try {
      const result = await termRolloverService.rolloverSchool(
        String(req.params.schoolId || ""),
        { source: "super_admin_manual" },
      );
      await publishCarryForwardReviewAfterRollover(
        String(req.params.schoolId || ""),
        result,
      );
      return res.json({ success: true, ...result });
    } catch (error) {
      console.error("[TermRollover] Super Admin run failed:", error);
      return res.status(500).json({
        error: error?.message || "Term rollover failed",
      });
    }
  },
);

app.get(
  "/api/schools/finance/carry-forward-review",
  authLimiter,
  authMiddleware,
  schoolAdminMiddleware,
  async (req, res) => {
    try {
      const schoolId = req.callerDoc?.schoolId;
      const settingsSnap = await admin
        .firestore()
        .collection("settings")
        .doc(schoolId)
        .get();
      const settings = settingsSnap.exists ? settingsSnap.data() || {} : {};
      const academicYear = String(
        req.query.academicYear || settings.academicYear || "",
      );
      const term = String(req.query.term || settings.currentTerm || "");

      const review = await loadCarryForwardReview({
        db: admin.firestore(),
        schoolId,
        academicYear,
        term,
      });
      return res.json({ success: true, ...review });
    } catch (error) {
      console.error("[CarryForwardReview] Review read failed:", error);
      return res.status(500).json({
        error: error?.message || "Could not load the carry-forward review",
      });
    }
  },
);

app.post("/api/jobs/term-rollovers", async (req, res) => {
  const configuredSecret = String(process.env.TERM_ROLLOVER_JOB_SECRET || "");
  const suppliedSecret = String(req.headers["x-job-secret"] || "");
  if (!configuredSecret) {
    return res.status(503).json({ error: "Term rollover job secret is not configured" });
  }
  const expected = Buffer.from(configuredSecret);
  const supplied = Buffer.from(suppliedSecret);
  if (
    expected.length !== supplied.length ||
    !crypto.timingSafeEqual(expected, supplied)
  ) {
    return res.status(403).json({ error: "Forbidden" });
  }

  try {
    const results = await termRolloverService.runDueRollovers({
      source: "external_scheduler",
    });
    for (const result of results) {
      await publishCarryForwardReviewAfterRollover(result.schoolId, result);
    }
    return res.json({ success: true, results });
  } catch (error) {
    console.error("[TermRollover] External scheduler failed:", error);
    return res.status(500).json({
      error: error?.message || "Term rollover job failed",
    });
  }
});

const termRolloverEnabled =
  String(process.env.TERM_ROLLOVER_ENABLED || "true").toLowerCase() !== "false";
if (termRolloverEnabled) {
  let schedulerCooldownUntil = 0;
  const runScheduledTermRollovers = async () => {
    if (Date.now() < schedulerCooldownUntil) {
      console.log(
        `[TermRollover] Scheduler in cooldown until ${new Date(schedulerCooldownUntil).toISOString()}; skipping run.`,
      );
      return;
    }
    try {
      const results = await termRolloverService.runDueRollovers({
        source: "server_scheduler",
      });
      for (const result of results) {
        await publishCarryForwardReviewAfterRollover(result.schoolId, result);
      }
      const changed = results.filter((result) => result.changed).length;
      if (changed > 0) {
        console.log(`[TermRollover] Completed ${changed} scheduled rollover(s).`);
      }
      schedulerCooldownUntil = 0;
    } catch (error) {
      console.error("[TermRollover] Scheduler failed:", error);
      if (isFirestoreQuotaError(error)) {
        schedulerCooldownUntil = Date.now() + 15 * 60 * 1000;
        console.warn(
          "[TermRollover] Backing off scheduler for 15 minutes due to Firestore quota error.",
        );
      }
    }
  };
  const initialTermRolloverTimer = setTimeout(
    () => void runScheduledTermRollovers(),
    10_000,
  );
  initialTermRolloverTimer.unref?.();
  const termRolloverTimer = setInterval(
    () => void runScheduledTermRollovers(),
    Number(process.env.TERM_ROLLOVER_INTERVAL_MS || TERM_ROLLOVER_INTERVAL_MS),
  );
  termRolloverTimer.unref?.();
}

// Start server
const PORT = process.env.PORT || 3001;
const shouldAutoInitWhatsApp = () => {
  if (isWhatsAppPaused()) return false;
  const setting = String(process.env.WHATSAPP_AUTO_INIT || "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(setting)) return true;
  if (["0", "false", "no", "off"].includes(setting)) return false;
  return true; // default to auto-init for production reliability
};

const server = app.listen(PORT);

server.on("listening", async () => {
  console.log(`Server running on port ${PORT}`);

  if (isWhatsAppPaused()) {
    console.log("[WhatsApp] Temporarily paused. Set WHATSAPP_PAUSED=false to enable pairing and background sending.");
    return;
  }

  // Auto-initialize WhatsApp on startup if possible
  if (!shouldAutoInitWhatsApp()) {
    console.log("[WhatsApp] Auto-initialization skipped. Set WHATSAPP_AUTO_INIT=true to enable startup connection.");
    return;
  }

  try {
    const svc = await loadWhatsAppService();
    if (svc) {
      console.log("[WhatsApp] Auto-initializing client on startup...");
      svc.initWhatsAppClient();
    }
  } catch (err) {
    console.error("[WhatsApp] Failed to auto-initialize on startup:", err.message);
  }

  // Start a lightweight retry worker to process pending WhatsApp retry queue entries.
  const startWhatsAppRetryWorker = () => {
    const INTERVAL = Number(process.env.WHATSAPP_RETRY_INTERVAL_MS || 60000);
    console.log(`[WhatsAppRetryWorker] Starting; interval=${INTERVAL}ms`);
    setInterval(async () => {
      try {
        const db = admin.firestore();
        const now = Date.now();
        const q = db
          .collection("whatsapp_retry_queue")
          .where("nextAttemptAt", "<=", now)
          .orderBy("nextAttemptAt")
          .limit(10);

        const snap = await q.get();
        if (snap.empty) return;
        const pendingDocs = snap.docs.filter((doc) => doc.data()?.status === "pending");
        if (pendingDocs.length === 0) return;

        const svc = await loadWhatsAppService();
        const readiness = svc?.ensureWhatsAppReady ? await svc.ensureWhatsAppReady() : { ready: false };

        for (const doc of pendingDocs) {
          const data = doc.data();
          const id = doc.id;
          console.log(`[WhatsAppRetryWorker] Processing queued item ${id} type=${data.type || 'unknown'} recipient=${data.recipient || (data.payload && data.payload.recipient) || 'unknown'} attempts=${data.attempts || 0}`);
          try {
            await doc.ref.update({ status: "processing", updatedAt: admin.firestore.FieldValue.serverTimestamp() });

            if (!svc) throw new Error("WhatsApp service unavailable");

            const payload = data.payload || {};
            let sendResult = { success: false, error: "No action taken" };

            if (!readiness.ready) {
              // Try to ensure client is started if saved session exists
              await svc.initWhatsAppClient?.();
              const fresh = await svc.ensureWhatsAppReady?.();
              if (!fresh || !fresh.ready) throw new Error(`WhatsApp not ready (${fresh?.status || 'unknown'})`);
            }

            if (payload && payload.cleanBase64) {
              sendResult = await svc.sendWhatsAppMedia(data.recipient || payload.recipient, payload.caption || "", payload.cleanBase64, payload.filename || "file.pdf", payload.mimetype || "application/pdf");
            } else if (payload && payload.message) {
              sendResult = await svc.sendWhatsAppMessage(data.recipient || payload.recipient, payload.message);
            } else if (data.type === "payment_invoice" && payload && payload.reference) {
              // best-effort: try to send media if invoice PDF exists in payload
              if (payload.cleanBase64) {
                sendResult = await svc.sendWhatsAppMedia(data.recipient || payload.recipient, payload.caption || "", payload.cleanBase64, payload.filename || "invoice.pdf", payload.mimetype || "application/pdf");
              } else if (payload.message) {
                sendResult = await svc.sendWhatsAppMessage(data.recipient || payload.recipient, payload.message);
              } else {
                sendResult = { success: false, error: "Unknown invoice payload" };
              }
            } else {
              // Fallback: try to send a simple text using any message field
              const text = payload.message || payload.caption || data.message || "";
              if (text) sendResult = await svc.sendWhatsAppMessage(data.recipient || payload.recipient, text);
            }

            if (sendResult && sendResult.success) {
              await doc.ref.update({ status: "done", attempts: (data.attempts || 0) + 1, updatedAt: admin.firestore.FieldValue.serverTimestamp(), lastError: "" });
              console.log(`[WhatsAppRetryWorker] Sent retry ${id} -> ${data.recipient}`);
            } else {
              const attempts = (data.attempts || 0) + 1;
              const maxAttempts = data.maxAttempts || 3;
              const backoff = attempts * 10 * 60 * 1000; // attempts * 10 minutes
              const nextAttemptAt = Date.now() + backoff;
              const update = {
                status: attempts >= maxAttempts ? "failed" : "pending",
                attempts,
                nextAttemptAt,
                lastError: (sendResult && sendResult.error) || "Send failed",
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              };
              await doc.ref.update(update);
              console.warn(`[WhatsAppRetryWorker] Retry ${id} failed: ${update.lastError}`);
            }
          } catch (err) {
            const attempts = (doc.data()?.attempts || 0) + 1;
            const nextAttemptAt = Date.now() + 10 * 60 * 1000;
            await doc.ref.update({ status: attempts >= (doc.data()?.maxAttempts || 3) ? "failed" : "pending", attempts, nextAttemptAt, lastError: err.message || String(err), updatedAt: admin.firestore.FieldValue.serverTimestamp() });
            console.warn(`[WhatsAppRetryWorker] Processing ${doc.id} error:`, err.message || err);
          }
        }
      } catch (err) {
        console.warn("[WhatsAppRetryWorker] Error:", err?.message || err);
      }
    }, INTERVAL);
  };

  try {
    startWhatsAppRetryWorker();
  } catch (err) {
    console.warn("[WhatsAppRetryWorker] Failed to start:", err?.message || err);
  }
});

const resolveLifecycleCaller = (req) => ({
  uid: req.user?.uid,
  role: req.callerDoc?.role,
  schoolId: req.callerDoc?.schoolId,
});

app.post(
  "/api/schools/payments/manual",
  authLimiter,
  authMiddleware,
  schoolAdminMiddleware,
  async (req, res) => {
    try {
      const result = await manualPaymentService.recordManualPayment({
        caller: resolveLifecycleCaller(req),
        body: req.body || {},
      });
      return res.json({ success: true, ...result });
    } catch (error) {
      if (error?.code && error?.httpStatus) {
        return res.status(error.httpStatus).json({
          error: error.message,
          code: error.code,
        });
      }
      console.error("[ManualPayment] route failed:", error?.message || error);
      return res
        .status(500)
        .json({ error: "The payment could not be recorded.", code: "UNEXPECTED_ERROR" });
    }
  },
);

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use. Stop the other server process or run with a different port, for example: $env:PORT=3002; npm run server:dev`,
    );
    process.exit(1);
  }

  console.error("Server failed to start:", err);
  process.exit(1);
});

