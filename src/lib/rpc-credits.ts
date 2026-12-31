import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDirectory } from "./engine-control";
import { uiLocale } from "./i18n";
import { redactSecrets } from "./http-errors";
import { writePrivateFileAtomic } from "./secure-file";
import { rpcCreditSettings, runtimeSettings } from "./runtime-config";
import type { NotificationEvent } from "./notify";
import {
  DAY_MS,
  RPC_REFUSALS_WINDOW_MS,
  daysText,
  heliusCycleCurrent,
  heliusMethodCredits,
  heliusStreamCredits,
  isCreditExhaustedText,
  parseHeliusUsage,
  projectRpcCredits,
  rpcCreditsAlert,
  utcDay,
  type HeliusUsageSnapshot,
  type RpcCreditDay,
  type RpcCreditsAlert,
  type RpcCreditsProjection,
} from "./rpc-credits-model";

/** RPC credits of the main RPC (rpc-credits-model.ts has the math).
 *
 * Every call the scheduler sends to the main RPC is counted here (method,
 * Helius' price), with every refusal (429, or a rate-limit body) and the ones
 * that say the credits are gone. The engine's service flushes the counters
 * to `rpc-credits.json` once a minute, reads Helius' own numbers every 30
 * min when the project ID is saved, and tells the owner (Telegram, type
 * "rpc-credits", never silenced, 3 h cooldown) when the credits are about
 * to end or the RPC refuses calls. Nothing here may break an RPC call:
 * the counters never throw and the checks are best effort. */

export const RPC_CREDITS_FILE = "rpc-credits.json";
export const HELIUS_USAGE_INTERVAL_MS = 30 * 60_000;
/** After a failed reading of Helius' numbers (wrong ID, Admin API off). */
export const HELIUS_USAGE_RETRY_MS = 60 * 60_000;
const HELIUS_ADMIN_URL = "https://admin-api.helius.xyz/v0/admin/projects";
const KEEP_DAYS = 45;
const KEEP_SNAPSHOTS = 7 * 48 + 8;

type Pending = {
  credits: number;
  requests: number;
  refusals: number;
  exhausted: number;
  firstAt: number;
  lastAt: number;
};
type Saved = {
  version: 1;
  countingSince?: number;
  days: RpcCreditDay[];
  helius: HeliusUsageSnapshot[];
  /** Helius' snapshots belong to this project ID. */
  heliusProject?: string;
  lastExhaustedAt?: number;
};
type Runtime = {
  pending: Map<string, Pending>;
  /** Per-minute calls and refusals of the last minutes (alerts). */
  minutes: { minute: number; requests: number; refusals: number }[];
  lastExhaustedAt?: number;
  primary?: { at: number; endpoint: string };
  heliusAt?: number;
  heliusError?: string;
  /** The last write of rpc-credits.json failed (the panel reads the file). */
  saveFailed?: boolean;
  lastAlert?: RpcCreditsAlert | null;
};
const runtime = globalThis as unknown as { binpilotRpcCredits?: Runtime };
const state = (): Runtime =>
  (runtime.binpilotRpcCredits ??= { pending: new Map(), minutes: [] });
/** Tests only: forget the counters of this process. */
export function resetRpcCreditsForTests() {
  runtime.binpilotRpcCredits = undefined;
}

/** The RPC the credits are about: the main one (backups are other plans). */
function isPrimary(endpoint: string, now: number) {
  const current = state();
  if (!current.primary || now - current.primary.at > 5000) {
    let value = "";
    try {
      value = runtimeSettings().rpcUrl;
    } catch {
      /* unreadable settings: nothing counted until they are */
    }
    current.primary = { at: now, endpoint: value };
  }
  return !!current.primary.endpoint && current.primary.endpoint === endpoint;
}

function bump(
  now: number,
  change: Partial<Omit<Pending, "firstAt" | "lastAt">>,
) {
  const current = state();
  const day = utcDay(now);
  const entry = current.pending.get(day) ?? {
    credits: 0,
    requests: 0,
    refusals: 0,
    exhausted: 0,
    firstAt: now,
    lastAt: now,
  };
  entry.credits += change.credits ?? 0;
  entry.requests += change.requests ?? 0;
  entry.refusals += change.refusals ?? 0;
  entry.exhausted += change.exhausted ?? 0;
  entry.firstAt = Math.min(entry.firstAt, now);
  entry.lastAt = Math.max(entry.lastAt, now);
  current.pending.set(day, entry);
  const minute = Math.floor(now / 60_000);
  let slot = current.minutes.at(-1);
  if (!slot || slot.minute !== minute) {
    slot = { minute, requests: 0, refusals: 0 };
    current.minutes.push(slot);
    const oldest = minute - Math.ceil(RPC_REFUSALS_WINDOW_MS / 60_000);
    while (current.minutes.length && current.minutes[0].minute < oldest)
      current.minutes.shift();
  }
  slot.requests += change.requests ?? 0;
  slot.refusals += change.refusals ?? 0;
}

/** A call answered by the RPC (any status but a refusal): its methods'
 * credits. Never throws. */
export function noteRpcCreditUse(
  endpoint: string,
  methods: string[],
  now = Date.now(),
) {
  try {
    if (!isPrimary(endpoint, now)) return;
    bump(now, {
      requests: methods.length,
      credits: methods.reduce(
        (sum, method) => sum + heliusMethodCredits(method),
        0,
      ),
    });
  } catch {
    /* counting never breaks a call */
  }
}

/** What the websocket of the main RPC cost (rpc-websocket.ts): sockets
 * opened and bytes of notifications, priced as Helius bills them. Never
 * throws. */
export function noteRpcStreamUse(
  endpoint: string,
  use: { bytes?: number; connections?: number },
  now = Date.now(),
) {
  try {
    if (!isPrimary(endpoint, now)) return;
    const credits = heliusStreamCredits(use.bytes ?? 0, use.connections ?? 0);
    if (credits > 0) bump(now, { credits });
  } catch {
    /* counting never breaks a socket */
  }
}

/** A refusal (429 or a rate-limit body); `text` is the provider's answer,
 * read for "max usage reached" (credits gone). Never throws. */
export function noteRpcRefusal(
  endpoint: string,
  text: string,
  now = Date.now(),
) {
  try {
    if (!isPrimary(endpoint, now)) return;
    const exhausted = isCreditExhaustedText(text);
    bump(now, { requests: 1, refusals: 1, exhausted: exhausted ? 1 : 0 });
    if (exhausted) state().lastExhaustedAt = now;
  } catch {
    /* counting never breaks a call */
  }
}

const file = () => join(dataDirectory(), RPC_CREDITS_FILE);
function readSaved(path = file()): Saved {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Saved>;
    return {
      version: 1,
      countingSince:
        typeof raw.countingSince === "number" ? raw.countingSince : undefined,
      days: Array.isArray(raw.days) ? raw.days : [],
      helius: Array.isArray(raw.helius) ? raw.helius : [],
      heliusProject:
        typeof raw.heliusProject === "string" ? raw.heliusProject : undefined,
      lastExhaustedAt:
        typeof raw.lastExhaustedAt === "number"
          ? raw.lastExhaustedAt
          : undefined,
    };
  } catch {
    return { version: 1, days: [], helius: [] };
  }
}

/** Adds the counters gathered since the last flush to the saved days. */
export function mergePending(
  saved: Saved,
  pending: Map<string, Pending>,
  now: number,
): Saved {
  const days = new Map(saved.days.map((entry) => [entry.day, { ...entry }]));
  for (const [day, add] of pending) {
    const entry = days.get(day);
    days.set(
      day,
      entry
        ? {
            day,
            credits: entry.credits + add.credits,
            requests: entry.requests + add.requests,
            refusals: entry.refusals + add.refusals,
            exhausted: entry.exhausted + add.exhausted,
            firstAt: Math.min(entry.firstAt, add.firstAt),
            lastAt: Math.max(entry.lastAt, add.lastAt),
          }
        : { day, ...add },
    );
  }
  const oldest = utcDay(now - KEEP_DAYS * DAY_MS);
  return {
    ...saved,
    countingSince:
      saved.countingSince ??
      (pending.size
        ? Math.min(...[...pending.values()].map((entry) => entry.firstAt))
        : undefined),
    days: [...days.values()]
      .filter((entry) => entry.day >= oldest)
      .sort((a, b) => (a.day < b.day ? -1 : 1)),
  };
}

export type RpcCreditsIo = {
  now: () => number;
  fetch: typeof fetch;
  read: () => Saved;
  write: (saved: Saved) => void;
  notify: (event: NotificationEvent) => void;
};
const defaultIo = (): RpcCreditsIo => ({
  now: Date.now,
  fetch: (...args) => fetch(...args),
  read: () => readSaved(),
  write: (saved) =>
    writePrivateFileAtomic(
      file(),
      JSON.stringify(saved),
      "Não foi possível salvar os créditos do RPC.",
    ),
  notify: (event) =>
    void import("./notify").then(({ notify }) => notify(event)),
});

/** The API key of a Helius RPC URL (sent only to Helius' own Admin API). */
export function heliusApiKey(rpcUrl: string) {
  try {
    const url = new URL(rpcUrl);
    if (!/(^|\.)helius-rpc\.com$/i.test(url.hostname)) return undefined;
    return url.searchParams.get("api-key") || undefined;
  } catch {
    return undefined;
  }
}

async function readHelius(io: RpcCreditsIo, projectId: string, key: string) {
  const response = await io.fetch(
    `${HELIUS_ADMIN_URL}/${encodeURIComponent(projectId)}/usage`,
    {
      headers: { "X-Api-Key": key, Accept: "application/json" },
      // A redirect never carries the key to another host.
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(
      response.status === 400
        ? "A Helius não reconheceu o ID do projeto para esta chave (400)."
        : response.status === 401
          ? "A Helius recusou a chave do RPC (401)."
          : response.status === 403
            ? "A Admin API da Helius não está liberada para este projeto (403)."
            : `A Helius respondeu ${response.status} à consulta de créditos.`,
    );
  }
  const snapshot = parseHeliusUsage(await response.json(), io.now());
  if (!snapshot)
    throw new Error("Resposta de créditos da Helius em formato inesperado.");
  return snapshot;
}

/** One look (the engine's service, once a minute): flush the counters,
 * read Helius' numbers when due, tell the owner when needed. Never throws. */
export async function rpcCreditsTick(io: RpcCreditsIo = defaultIo()) {
  const current = state();
  const now = io.now();
  const flushed = current.pending;
  let saved: Saved;
  try {
    saved = mergePending(io.read(), flushed, now);
    current.pending = new Map();
    if (current.lastExhaustedAt !== undefined)
      saved.lastExhaustedAt = Math.max(
        saved.lastExhaustedAt ?? 0,
        current.lastExhaustedAt,
      );
  } catch {
    return;
  }
  try {
    const settings = rpcCreditSettings();
    const key = heliusApiKey(runtimeSettings().rpcUrl);
    if (saved.heliusProject !== settings.heliusProjectId) {
      saved.helius = [];
      saved.heliusProject = settings.heliusProjectId || undefined;
      current.heliusAt = undefined;
      current.heliusError = undefined;
    }
    if (!settings.heliusProjectId || !key) current.heliusError = undefined;
    else if (
      current.heliusAt === undefined ||
      now - current.heliusAt >=
        (current.heliusError ? HELIUS_USAGE_RETRY_MS : HELIUS_USAGE_INTERVAL_MS)
    ) {
      current.heliusAt = now;
      try {
        const snapshot = await readHelius(io, settings.heliusProjectId, key);
        saved.helius = [...saved.helius, snapshot].slice(-KEEP_SNAPSHOTS);
        current.heliusError = undefined;
      } catch (error) {
        current.heliusError = redactSecrets(
          error instanceof Error ? error.message : String(error),
        )
          .split(key)
          .join("••••");
      }
    }
  } catch {
    /* settings unreadable: the counters are still saved */
  }
  let written = true;
  try {
    io.write(saved);
  } catch {
    written = false;
  }
  current.saveFailed = !written;
  try {
    const view = buildView(saved, now);
    current.lastAlert = view.alert;
    if (view.alert) io.notify(alertEvent(view.alert, view, now));
  } catch {
    /* best effort */
  }
  // Not saved: the counters wait for the next minute instead of being lost
  // (after the view, which already counted them through `saved`).
  if (!written) restorePending(current, flushed);
}

/** Puts back counters a failed write did not save, next to the calls noted
 * since. */
function restorePending(current: Runtime, flushed: Map<string, Pending>) {
  for (const [day, add] of flushed) {
    const entry = current.pending.get(day);
    current.pending.set(
      day,
      entry
        ? {
            credits: entry.credits + add.credits,
            requests: entry.requests + add.requests,
            refusals: entry.refusals + add.refusals,
            exhausted: entry.exhausted + add.exhausted,
            firstAt: Math.min(entry.firstAt, add.firstAt),
            lastAt: Math.max(entry.lastAt, add.lastAt),
          }
        : add,
    );
  }
}

export type RpcCreditsView = {
  checkedAt: number;
  projection: RpcCreditsProjection;
  alert: RpcCreditsAlert | null;
  today?: RpcCreditDay;
  /** Last days, oldest first (estimate by method price). */
  days: RpcCreditDay[];
  countingSince?: number;
  helius: {
    configured: boolean;
    rpcIsHelius: boolean;
    /** The last reading, used or not (`projection.source` says). */
    lastAt?: number;
    /** That reading's cycle has ended (it is not used). */
    cycleEnded: boolean;
    plan?: string;
    error?: string;
  };
  /** The last write of the counters failed: the numbers may lag. */
  saveFailed: boolean;
  settings: { monthlyCredits: number; resetDay: number; projectId: string };
};

function recentCounts(now: number) {
  const oldest = Math.floor((now - RPC_REFUSALS_WINDOW_MS) / 60_000);
  return state()
    .minutes.filter((slot) => slot.minute > oldest)
    .reduce(
      (sum, slot) => ({
        requests: sum.requests + slot.requests,
        refusals: sum.refusals + slot.refusals,
      }),
      { requests: 0, refusals: 0 },
    );
}

function buildView(saved: Saved, now: number): RpcCreditsView {
  const settings = rpcCreditSettings();
  const days = mergePending(saved, state().pending, now).days;
  const helius = settings.heliusProjectId ? saved.helius : [];
  let rpcIsHelius = false;
  try {
    rpcIsHelius = !!heliusApiKey(runtimeSettings().rpcUrl);
  } catch {
    /* unknown */
  }
  // After a switch to another RPC, Helius' old numbers say nothing about
  // the new one (the model also drops a reading of an ended cycle, and
  // counts an old one down).
  const last = helius.at(-1);
  const projection = projectRpcCredits({
    now,
    days,
    helius: rpcIsHelius ? helius : [],
    monthlyCredits: settings.monthlyCredits,
    resetDay: settings.resetDay,
  });
  const recent = recentCounts(now);
  const lastExhaustedAt = Math.max(
    saved.lastExhaustedAt ?? 0,
    state().lastExhaustedAt ?? 0,
  );
  const alert = rpcCreditsAlert({
    now,
    projection,
    lastExhaustedAt: lastExhaustedAt || undefined,
    recentRequests: recent.requests,
    recentRefusals: recent.refusals,
  });
  return {
    checkedAt: now,
    projection,
    alert,
    today: days.find((entry) => entry.day === utcDay(now)),
    days: days.slice(-8),
    countingSince: saved.countingSince,
    helius: {
      configured: !!settings.heliusProjectId,
      rpcIsHelius,
      lastAt: last?.at,
      cycleEnded: !!last && !heliusCycleCurrent(last, now),
      plan: last?.plan,
      error: state().heliusError,
    },
    saveFailed: !!state().saveFailed,
    settings: {
      monthlyCredits: settings.monthlyCredits,
      resetDay: settings.resetDay,
      projectId: settings.heliusProjectId,
    },
  };
}

/** The panel's view (Sistema and the red banner). Never throws. */
export function rpcCreditsView(now = Date.now()): RpcCreditsView | null {
  try {
    return buildView(readSaved(), now);
  } catch {
    return null;
  }
}

const number = (value: number) =>
  Math.round(value).toLocaleString("en-US", { maximumFractionDigits: 0 });

/** The Telegram notice. The detail lines carry the numbers and the time, so
 * a repetition (after the 3 h cooldown) is never taken for a duplicate. */
export function alertEvent(
  alert: RpcCreditsAlert,
  view: Pick<RpcCreditsView, "projection">,
  now: number,
): NotificationEvent {
  const { projection } = view;
  const details: string[] = [];
  if (projection.remaining !== undefined)
    details.push(
      `Créditos restantes: ${number(projection.remaining)}${projection.source === "estimate" ? " (estimativa)" : projection.aged ? " (leitura antiga da Helius menos o uso desde então)" : ""}`,
    );
  if (projection.perDay !== undefined)
    details.push(`Uso médio: ~${number(projection.perDay)} créditos/dia`);
  if (projection.daysToReset !== undefined && projection.resetAt !== undefined)
    details.push(
      `Renovação em ~${daysText(projection.daysToReset)} dias (${new Date(projection.resetAt).toISOString().slice(0, 10)})`,
    );
  details.push(
    `Verificado em ${new Date(now).toLocaleString(uiLocale(), { timeZone: "America/Sao_Paulo" })}`,
  );
  return {
    type: "rpc-credits",
    subject: alert.kind,
    level: alert.level,
    title: alert.title,
    details,
  };
}
