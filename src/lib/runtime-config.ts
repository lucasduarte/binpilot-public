import { readFileSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";
import { Connection, clusterApiUrl } from "@solana/web3.js";
import { z } from "zod";
import type { IntegrationSettings } from "./types";
import { restrictToCurrentUser, writePrivateFileAtomic } from "./secure-file";
import { isLoopbackHost } from "./http-errors";
import { normalizePhone, phoneHint } from "./telegram-auth";
import { noteSettingsChange } from "./config-log";
import { parseStored } from "./stored-schema";

const httpUrl = (value: string) => {
  try {
    return ["https:", "http:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};
const optionalText = z
  .string()
  .trim()
  .optional()
  .transform((v) => v || undefined);
const positiveInt = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).catch(fallback);
/** Single source of truth for server environment variables. Every entry has a
 * safe default: a malformed value falls back instead of breaking a route. Read
 * per call (cheap) so tests and `.env` reloads see the current environment. */
const envSchema = z.object({
  BINPILOT_JITO_ADAPTIVE: z.enum(["off", "on"]).catch("off"),
  BINPILOT_V1_PREVIEW: z.enum(["off", "on", "sample"]).catch("off"),
  BINPILOT_V1_EXECUTION: z.enum(["off", "adaptive"]).catch("off"),
  BINPILOT_ATOMIC_JUPITER: z.enum(["v1", "v2"]).catch("v1"),
  BINPILOT_RESHAPE_RETRY: z.enum(["off", "on"]).catch("off"),
  SOLANA_NETWORK: z.enum(["mainnet-beta", "devnet"]).catch("mainnet-beta"),
  // A malformed RPC URL is ignored (public cluster RPC) and reported once.
  SOLANA_RPC_URL: optionalText.catch(undefined),
  METEORA_DATA_URL: z
    .string()
    .trim()
    .refine(httpUrl)
    .catch("https://dlmm.datapi.meteora.ag"),
  JUPITER_API_URL: z
    .string()
    .trim()
    .refine(httpUrl)
    .catch("https://api.jup.ag"),
  JUPITER_API_KEY: optionalText.catch(undefined),
  TWITTERAPI_IO_KEY: optionalText.catch(undefined),
  SOLANA_TRACKER_API_KEY: optionalText.catch(undefined),
  TERMINAL_DATA_DIR: optionalText.catch(undefined),
  TERMINAL_VAULT_PATH: optionalText.catch(undefined),
  TERMINAL_HTTPS: z
    .enum(["true", "false"])
    .catch("false")
    .transform((v) => v === "true"),
  MAX_PRIORITY_FEE_LAMPORTS: positiveInt(1000000, 0, 100000000),
  PLAN_TTL_SECONDS: positiveInt(90, 10, 3600),
  BINPILOT_USDC_WORLD: z.enum(["off", "on"]).catch("off"),
});
export type ServerEnv = z.infer<typeof envSchema>;
const warned = new Set<string>();
export function serverEnv(source: NodeJS.ProcessEnv = process.env): ServerEnv {
  const env = envSchema.parse(source);
  if (env.SOLANA_RPC_URL && !httpUrl(env.SOLANA_RPC_URL)) {
    if (!warned.has("SOLANA_RPC_URL")) {
      warned.add("SOLANA_RPC_URL");
      console.error(
        "[config] SOLANA_RPC_URL inválida; usando o RPC público da rede configurada.",
      );
    }
    env.SOLANA_RPC_URL = undefined;
  }
  return env;
}
/** Host only; never a path, query string or credential. Empty when invalid. */
function safeHost(value: string) {
  try {
    return new URL(value).host;
  } catch {
    return "";
  }
}

export const integrationSettingsSchema = z
  .object({
    twitterApiKey: z
      .string()
      .trim()
      .max(512)
      .regex(/^[\x21-\x7e]*$/, "Chave inválida.")
      .optional(),
    trackerApiKey: z
      .string()
      .trim()
      .max(512)
      .regex(/^[\x21-\x7e]*$/, "Chave inválida.")
      .optional(),
    transactionTransport: z
      .enum(["rpc", "jito", "jupiter", "sender"])
      .optional(),
    jitoTipLamports: z.number().int().min(1000).max(1000000).optional(),
    // Dynamic Jito tip: landed-tip percentile ("fixed" = jitoTipLamports only)
    // bounded below by jitoTipLamports and above by jitoTipMaxLamports.
    jitoTipPercentile: z
      .enum(["fixed", "p50", "p75", "p95", "p99", "ultra"])
      .optional(),
    jitoTipMaxLamports: z.number().int().min(1000).max(10_000_000).optional(),
    // Extra RPCs that receive the same signed bytes (RPC transport and the
    // RPC copy of Jito sends). Server only: status exposes hostnames, never
    // paths, query strings or keys.
    backupRpcUrls: z
      .array(z.string().trim().min(1).max(2048))
      .max(6)
      .optional(),
    // Helius Sender: SWQOS-only (min 5,000 lamports tip) or Sender Max
    // (min 1,000,000 lamports tip), as documented by helius-sdk.
    senderSwqosOnly: z.boolean().optional(),
    // Opt-in: after a Jito "Failed" bundle status plus a fresh empty history,
    // renew before the blockhash expires. Off by default: a misreported status
    // could otherwise let the original bytes land after a re-sign.
    jitoEarlyRenewal: z.boolean().optional(),
    // Single Jito transactions also go out through the RPC with the same
    // signed bytes (on by default): reaches the leader even when the bundle
    // loses the auction, at the cost of Jito's MEV-protected path only.
    jitoRpcFanout: z.boolean().optional(),
    // Send each bundle to every Jito region (default on; JSON-only switch).
    jitoMultiRegion: z.boolean().optional(),
    senderTipLamports: z.number().int().min(5000).max(10000000).optional(),
    // Accepted only to keep reading older settings. New Jupiter RPC sends are tipless.
    jupiterTipLamports: z.number().int().min(1000).max(10000000).optional(),
    // The atomic Zap Out's sale: Jupiter (default), the position's own
    // Meteora pool when it pairs the token with SOL, or the best of both.
    zapOutSaleRoute: z.enum(["jupiter", "meteora", "best"]).optional(),
    rpcMinIntervalMs: z.number().int().min(0).max(1000).optional(),
    // Simultaneous reads per RPC endpoint (JSON-only): 3 suits public RPCs;
    // a paid plan can take 8-16. One slot always stays free for execution.
    rpcMaxConcurrency: z.number().int().min(1).max(16).optional(),
    // RPC credits (rpc-credits.ts). Helius project ID (UUID, "" removes):
    // with it the panel reads Helius' real credit numbers (Admin API, with
    // the RPC URL's own key). Without it, an estimate against the plan's
    // monthly credits and its reset day (1-28, UTC).
    heliusProjectId: z
      .string()
      .trim()
      .regex(
        /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i,
        "ID do projeto Helius inválido (formato UUID).",
      )
      .optional(),
    rpcMonthlyCredits: z.number().int().min(0).max(100_000_000_000).optional(),
    rpcCreditResetDay: z.number().int().min(1).max(28).optional(),
    jitoRegion: z
      .enum(["mainnet", "ny", "amsterdam", "frankfurt", "tokyo"])
      .optional(),
    bundleSimulationRpc: z.string().trim().max(2048).optional(),
    rpcUrl: z.string().trim().max(2048).optional(),
    jupiterApiKey: z
      .string()
      .trim()
      .max(512)
      .regex(
        /^[\x21-\x7e]*$/,
        "A chave Jupiter não pode conter espaços ou caracteres de controle.",
      )
      .optional(),
    // Outbound notifications. "" removes a saved value. Never returned by GET.
    telegramBotToken: z
      .string()
      .trim()
      .max(128)
      .regex(
        /^(?:\d{5,15}:[A-Za-z0-9_-]{20,64})?$/,
        "Token do bot Telegram inválido (formato 123456:ABC…).",
      )
      .optional(),
    telegramChatId: z
      .string()
      .trim()
      .max(64)
      .regex(
        /^(?:-?\d{1,20}|@[A-Za-z0-9_]{5,32})?$/,
        "Chat ID do Telegram inválido (número ou @canal).",
      )
      .optional(),
    // Telegram command bot (same bot token). The owner's phone (E.164 digits
    // without "+") is the pairing whitelist; "" removes it. Never returned.
    telegramOwnerPhone: z
      .string()
      .trim()
      .max(32)
      .refine(
        (value) => value === "" || normalizePhone(value) !== null,
        "Telefone inválido: use o formato internacional com DDI (ex.: +55 11 91234-5678).",
      )
      .transform((value) => (value === "" ? "" : normalizePhone(value)!))
      .optional(),
    telegramCommandsEnabled: z.boolean().optional(),
    discordWebhookUrl: z.string().trim().max(512).optional(),
    webhookUrl: z.string().trim().max(2048).optional(),
    webhookSecret: z
      .string()
      .trim()
      .max(256)
      .regex(
        /^(?:[\x21-\x7e]{16,256})?$/,
        "O segredo do webhook precisa de 16 a 256 caracteres, sem espaços.",
      )
      .optional(),
  })
  .strict();
type SavedSettings = z.infer<typeof integrationSettingsSchema>;
const directory = () =>
  serverEnv().TERMINAL_DATA_DIR || join(process.cwd(), "data");
/** The data directory of the server's settings files (also used by the
 * dollar-world file, usdc-flag.ts). */
export const settingsDirectory = directory;
const file = () => join(directory(), "server-settings.json");
const securedFiles = new Map<string, string>();
// Parsed settings per file version (every broadcast reads several settings).
// A file changed within the last 2 s is re-read anyway: two writes inside one
// filesystem timestamp tick, with the same size, would share a version.
const RACY_MS = 2000;
let savedCache:
  | {
      path: string;
      version: string;
      value: SavedSettings;
      /** Keys a newer version wrote (readSaved leaves them out): kept in
       * the file when this version saves it. */
      unknown: Record<string, unknown>;
    }
  | undefined;
let savedReads = 0;
/** Tests only: how many times the settings file was actually parsed. */
export const savedSettingsReads = () => savedReads;
const fileVersion = (info: Stats) =>
  `${info.mtimeMs}:${info.ctimeMs}:${info.size}:${info.ino}`;
const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

/** `usdcWorld` once lived in this file (WP2.1). It moved to its own file
 * (usdc-flag.ts) so an older build never meets a key its strict schema does
 * not know; a file that still has it is read with the key ignored, and the
 * next save drops it. */
function withoutLegacyKeys(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const { usdcWorld: _legacy, ...rest } = raw as Record<string, unknown>;
  return rest;
}

function readSaved(): SavedSettings {
  try {
    const path = file();
    let info = statSync(path);
    let version = fileVersion(info);
    if (securedFiles.get(path) !== version) {
      // Also migrate settings written before Windows ACL protection existed.
      restrictToCurrentUser(path);
      info = statSync(path);
      version = fileVersion(info);
      if (securedFiles.size > 50) securedFiles.clear();
      securedFiles.set(path, version);
    }
    if (
      savedCache?.path === path &&
      savedCache.version === version &&
      Date.now() - info.mtimeMs > RACY_MS
    )
      return savedCache.value;
    savedReads++;
    // `usdcWorld` (legacy, see withoutLegacyKeys) is left out before the
    // parse: it is neither validated nor kept as an unknown key.
    const raw = withoutLegacyKeys(
      JSON.parse(readFileSync(path, "utf8")),
    ) as unknown;
    // The stored file, not a request: a key this version does not know (a
    // newer one wrote it, before a rollback) is left out and logged; every
    // known key is still validated, and a bad one fails closed below.
    const { result, dropped } = parseStored(
      integrationSettingsSchema,
      raw,
      "server-settings.json",
    );
    if (!result.success) throw result.error;
    // Frozen: callers share the cached object and must copy before changing.
    const value = deepFreeze(result.data);
    const unknown = Object.fromEntries(
      dropped
        .filter((key) => !key.includes("."))
        .map((key) => [key, (raw as Record<string, unknown>)[key]]),
    );
    savedCache = { path, version, value, unknown };
    return value;
  } catch (e) {
    savedCache = undefined;
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("Não foi possível ler as conexões salvas no servidor.");
  }
}
export function runtimeSettings() {
  const saved = readSaved(),
    env = serverEnv();
  return {
    twitterApiKey: saved.twitterApiKey ?? env.TWITTERAPI_IO_KEY ?? "",
    trackerApiKey: saved.trackerApiKey ?? env.SOLANA_TRACKER_API_KEY ?? "",
    rpcUrl: saved.rpcUrl ?? env.SOLANA_RPC_URL ?? "",
    jupiterApiKey: saved.jupiterApiKey ?? env.JUPITER_API_KEY ?? "",
    transactionTransport: saved.transactionTransport ?? "rpc",
    jitoTipLamports: saved.jitoTipLamports ?? 10000,
    jitoRegion: saved.jitoRegion ?? "mainnet",
    bundleSimulationRpc: saved.bundleSimulationRpc ?? "",
  };
}
/** Notification credentials, kept apart from runtimeSettings() so its public
 * shape is stable. Server-only: never serialize this object to a response. */
export function notificationSettings() {
  const saved = readSaved();
  return {
    telegramBotToken: saved.telegramBotToken ?? "",
    telegramChatId: saved.telegramChatId ?? "",
    discordWebhookUrl: saved.discordWebhookUrl ?? "",
    webhookUrl: saved.webhookUrl ?? "",
    webhookSecret: saved.webhookSecret ?? "",
  };
}
/** Telegram command bot settings. Server-only (token and phone). */
export function telegramCommandSettings() {
  const saved = readSaved();
  return {
    enabled: saved.telegramCommandsEnabled === true,
    botToken: saved.telegramBotToken ?? "",
    ownerPhone: saved.telegramOwnerPhone ?? "",
    notifyChatId: saved.telegramChatId ?? "",
  };
}
/** Discord webhooks only on Discord's own HTTPS hosts. */
export function validateDiscordWebhookUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Informe uma URL de webhook do Discord válida.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    ![
      "discord.com",
      "discordapp.com",
      "canary.discord.com",
      "ptb.discord.com",
    ].includes(url.hostname) ||
    !url.pathname.startsWith("/api/webhooks/")
  )
    throw new Error(
      "Use a URL HTTPS do webhook do Discord (https://discord.com/api/webhooks/…).",
    );
  return url.href;
}
/** Generic webhook: HTTPS anywhere, plain HTTP only on this machine. */
export function validateWebhookUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Informe uma URL de webhook válida.");
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error(
      "Use um webhook HTTP ou HTTPS, sem usuário, senha ou fragmento na URL.",
    );
  if (url.protocol === "http:" && !isLoopbackHost(url.host))
    throw new Error(
      "Use HTTPS para webhooks remotos; HTTP só é aceito em 127.0.0.1/localhost.",
    );
  return url.href;
}
/** Delivery tuning (tips, Sender, backup RPCs), kept apart from
 * runtimeSettings() so its public shape is stable. Server-only. */
export const DEFAULT_JITO_TIP_PERCENTILE = "p75" as const;
export const DEFAULT_JITO_TIP_MAX_LAMPORTS = 100000;
export const SENDER_MIN_TIP_SWQOS_LAMPORTS = 5000;
export const SENDER_MIN_TIP_MAX_LAMPORTS = 1000000;
export function deliveryTuning() {
  const saved = readSaved();
  const senderSwqosOnly = saved.senderSwqosOnly ?? true;
  const senderMinimum = senderSwqosOnly
    ? SENDER_MIN_TIP_SWQOS_LAMPORTS
    : SENDER_MIN_TIP_MAX_LAMPORTS;
  return {
    jitoTipPercentile: saved.jitoTipPercentile ?? DEFAULT_JITO_TIP_PERCENTILE,
    jitoTipMaxLamports: Math.max(
      saved.jitoTipMaxLamports ?? DEFAULT_JITO_TIP_MAX_LAMPORTS,
      saved.jitoTipLamports ?? 10000,
    ),
    senderSwqosOnly,
    jitoEarlyRenewal: saved.jitoEarlyRenewal === true,
    jitoRpcFanout: saved.jitoRpcFanout !== false,
    jitoMultiRegion: saved.jitoMultiRegion !== false,
    senderTipLamports: Math.max(
      senderMinimum,
      saved.senderTipLamports ?? senderMinimum,
    ),
  };
}
/** Never serialize: backup URLs usually embed provider API keys. */
export function backupRpcUrls() {
  return readSaved().backupRpcUrls ?? [];
}
/** Tuning values kept apart from runtimeSettings() so its public shape is stable. */
export const DEFAULT_RPC_MIN_INTERVAL_MS = 150;
export function rpcMinIntervalMs() {
  return readSaved().rpcMinIntervalMs ?? DEFAULT_RPC_MIN_INTERVAL_MS;
}
export const DEFAULT_RPC_MAX_CONCURRENCY = 3;
export function rpcMaxConcurrency() {
  return readSaved().rpcMaxConcurrency ?? DEFAULT_RPC_MAX_CONCURRENCY;
}
/** RPC credit settings (rpc-credits.ts). Monthly credits 0 = unknown (no
 * estimate of days left without Helius' own numbers); reset day 1. */
export function rpcCreditSettings() {
  const saved = readSaved();
  return {
    heliusProjectId: saved.heliusProjectId ?? "",
    monthlyCredits: saved.rpcMonthlyCredits ?? 0,
    resetDay: saved.rpcCreditResetDay ?? 1,
  };
}
/** Sale route of the atomic Zap Out (atomic-zap.ts); Jupiter unless the
 * owner chose otherwise. The exit by steps always sells through Jupiter. */
export const DEFAULT_ZAP_OUT_SALE_ROUTE = "jupiter" as const;
export function zapOutSaleRoute() {
  return readSaved().zapOutSaleRoute ?? DEFAULT_ZAP_OUT_SALE_ROUTE;
}
// Only status and hostname leave the server. Never return keys or RPC paths/query strings.
export function integrationSettingsStatus(): IntegrationSettings {
  const saved = readSaved(),
    effective = runtimeSettings(),
    env = serverEnv();
  const network = env.SOLANA_NETWORK;
  return {
    twitterConfigured: !!effective.twitterApiKey,
    trackerConfigured: !!effective.trackerApiKey,
    transactionTransport: effective.transactionTransport,
    jitoTipLamports: effective.jitoTipLamports,
    jitoRegion: effective.jitoRegion,
    ...deliveryStatus(saved),
    executionFlags: {
      v1: env.BINPILOT_V1_EXECUTION === "adaptive",
      adaptiveTip: env.BINPILOT_JITO_ADAPTIVE === "on",
      reshapeRetry: env.BINPILOT_RESHAPE_RETRY === "on",
    },
    bundleSimulationConfigured: !!effective.bundleSimulationRpc,
    bundleSimulationHost: effective.bundleSimulationRpc
      ? safeHost(effective.bundleSimulationRpc)
      : "",
    rpcConfigured: !!effective.rpcUrl,
    jupiterConfigured: !!effective.jupiterApiKey,
    rpcHost: safeHost(effective.rpcUrl || clusterApiUrl(network)),
    rpcSource:
      saved.rpcUrl !== undefined
        ? "application"
        : env.SOLANA_RPC_URL
          ? "environment"
          : "default",
    jupiterSource:
      saved.jupiterApiKey !== undefined
        ? "application"
        : env.JUPITER_API_KEY
          ? "environment"
          : "default",
    ...notificationStatus(saved),
  };
}
/** Configured flags only; tokens, chat IDs and URLs never leave the server. */
function notificationStatus(saved: SavedSettings) {
  return {
    telegramConfigured: !!saved.telegramBotToken && !!saved.telegramChatId,
    discordConfigured: !!saved.discordWebhookUrl,
    webhookConfigured: !!saved.webhookUrl,
    webhookSecretConfigured: !!saved.webhookSecret,
    // Pairing details live in the store; the API handler adds them.
    telegramCommands: {
      enabled: saved.telegramCommandsEnabled === true,
      botConfigured: !!saved.telegramBotToken,
      phoneConfigured: !!saved.telegramOwnerPhone,
      phoneHint: phoneHint(saved.telegramOwnerPhone),
      paired: false,
    },
  };
}
/** Tip tuning and backup hostnames only; backup paths/keys stay server-side. */
function deliveryStatus(saved: SavedSettings) {
  const tuning = deliveryTuning();
  return {
    jitoTipPercentile: tuning.jitoTipPercentile,
    jitoTipMaxLamports: tuning.jitoTipMaxLamports,
    jitoEarlyRenewal: tuning.jitoEarlyRenewal,
    jitoRpcFanout: tuning.jitoRpcFanout,
    senderSwqosOnly: tuning.senderSwqosOnly,
    senderTipLamports: tuning.senderTipLamports,
    jupiterTipLamports: 0,
    backupRpcHosts: (saved.backupRpcUrls ?? []).map(safeHost),
    zapOutSaleRoute: saved.zapOutSaleRoute ?? DEFAULT_ZAP_OUT_SALE_ROUTE,
  };
}
export function validateRpcUrl(value: string) {
  // Masked URLs (rpc-url-mask.ts: "***", "•" before) are display-only:
  // saved back they would replace the real key.
  if (value.includes("***") || value.includes("•"))
    throw new Error("URL mascarada: use Editar e cole a URL completa.");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Informe uma URL de RPC válida.");
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error(
      "Use um RPC HTTP ou HTTPS, sem usuário, senha ou fragmento na URL.",
    );
  // Provider URLs usually embed an API key: plain HTTP only for a local node.
  if (url.protocol === "http:" && !isLoopbackHost(url.host))
    throw new Error(
      "Use HTTPS para RPCs remotos; HTTP só é aceito em 127.0.0.1/localhost.",
    );
  return url.href;
}
export async function saveIntegrationSettings(input: unknown) {
  const patch = integrationSettingsSchema.parse(input);
  if (patch.bundleSimulationRpc)
    patch.bundleSimulationRpc = validateRpcUrl(patch.bundleSimulationRpc);
  const effective = { ...runtimeSettings(), ...patch };
  if (
    effective.transactionTransport !== "rpc" &&
    serverEnv().SOLANA_NETWORK === "devnet"
  )
    throw new Error(
      "Envio Jito, Jupiter ou Helius Sender disponível somente na mainnet.",
    );
  if (effective.transactionTransport === "jupiter" && !effective.jupiterApiKey)
    throw new Error("Salve uma chave Jupiter para utilizar esse envio.");
  if (patch.rpcUrl) patch.rpcUrl = validateRpcUrl(patch.rpcUrl);
  if (patch.backupRpcUrls) {
    patch.backupRpcUrls = [...new Set(patch.backupRpcUrls.map(validateRpcUrl))];
    const primary = patch.rpcUrl ?? runtimeSettings().rpcUrl;
    if (primary && patch.backupRpcUrls.includes(validateRpcUrl(primary)))
      throw new Error("O RPC de reserva deve ser diferente do RPC principal.");
  }
  {
    const saved = readSaved();
    const minimum = patch.jitoTipLamports ?? saved.jitoTipLamports ?? 10000;
    const cap =
      patch.jitoTipMaxLamports ??
      saved.jitoTipMaxLamports ??
      Math.max(DEFAULT_JITO_TIP_MAX_LAMPORTS, minimum);
    if (patch.jitoTipMaxLamports !== undefined && cap < minimum)
      throw new Error(
        "O teto da gorjeta Jito deve ser maior ou igual à gorjeta mínima.",
      );
    const swqos = patch.senderSwqosOnly ?? saved.senderSwqosOnly ?? true;
    const senderTip = patch.senderTipLamports;
    if (
      senderTip !== undefined &&
      senderTip <
        (swqos ? SENDER_MIN_TIP_SWQOS_LAMPORTS : SENDER_MIN_TIP_MAX_LAMPORTS)
    )
      throw new Error(
        swqos
          ? "A gorjeta do Helius Sender (somente SWQOS) é de no mínimo 5,000 lamports."
          : "A gorjeta do Helius Sender Max é de no mínimo 1,000,000 lamports (0.001 SOL).",
      );
  }
  {
    const saved = readSaved();
    const token = patch.telegramBotToken ?? saved.telegramBotToken ?? "";
    const phone = patch.telegramOwnerPhone ?? saved.telegramOwnerPhone ?? "";
    // Removing the bot or the phone turns the commands off with them.
    if (
      (patch.telegramBotToken === "" || patch.telegramOwnerPhone === "") &&
      patch.telegramCommandsEnabled !== true
    )
      patch.telegramCommandsEnabled = false;
    if (patch.telegramCommandsEnabled ?? saved.telegramCommandsEnabled) {
      if (!token)
        throw new Error(
          "Salve o token do bot Telegram para ativar os comandos.",
        );
      if (!phone)
        throw new Error(
          "Informe o seu telefone para ativar os comandos pelo Telegram.",
        );
    }
  }
  if (patch.discordWebhookUrl)
    patch.discordWebhookUrl = validateDiscordWebhookUrl(
      patch.discordWebhookUrl,
    );
  if (patch.webhookUrl) patch.webhookUrl = validateWebhookUrl(patch.webhookUrl);
  for (const url of new Set(
    [
      patch.rpcUrl,
      patch.bundleSimulationRpc,
      ...(patch.backupRpcUrls ?? []),
    ].filter((value): value is string => !!value),
  )) {
    let hash: string;
    try {
      hash = await new Connection(url, {
        commitment: "confirmed",
        disableRetryOnRateLimit: true,
        fetch: (url, init) =>
          fetch(url, { ...init, signal: AbortSignal.timeout(10000) }),
      }).getGenesisHash();
    } catch {
      throw new Error(
        "O RPC não respondeu à verificação. Confira a URL e as credenciais do provedor.",
      );
    }
    const expected =
      serverEnv().SOLANA_NETWORK === "devnet"
        ? "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
        : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    if (hash !== expected)
      throw new Error(
        "Esse RPC pertence a outra rede Solana. Use a rede configurada no terminal.",
      );
  }
  // What a newer version saved that this one does not know stays in the
  // file: rolling forward again finds it as it was.
  const known = readSaved();
  const previous = { ...savedCache?.unknown, ...known };
  const saved = { ...previous, ...patch };
  writePrivateFileAtomic(
    file(),
    JSON.stringify(saved),
    "Não foi possível salvar as conexões no servidor.",
  );
  savedCache = undefined;
  noteSettingsChange(previous, saved);
  return integrationSettingsStatus();
}
