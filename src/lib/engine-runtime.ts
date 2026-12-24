import { createServer, type Server } from "node:http";
import { shortDuration } from "./display-format";
import { recordSystem, logSwallowed } from "./diagnostic-log";
import { noteProcessStopping } from "./process-log";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  createEngineLease,
  EngineLockedError,
  type EngineLease,
} from "./engine-lock";
import {
  engineListenPort,
  newControlToken,
  removeEngineControl,
  writeEngineControl,
  type EngineLauncher,
} from "./engine-control";
import {
  createEngineRequestListener,
  type EngineHandlers,
} from "./engine-http";
import { handleSellToken } from "./engine-sell-token";
import { handleBuyToken } from "./engine-buy-token";
import { handleExitPosition } from "./engine-exit-position";
import { handleOpenPosition } from "./engine-open-position";
import { registerEngineRuntime, type EngineStatusView } from "./engine-state";
import { logWriteFailures } from "./engine-log";
import {
  engineVaultGrant,
  lockVault,
  setSigningGate,
  vaultStatus,
} from "./server-wallet";
import { autoUnlockStatus, tryAutoUnlock } from "./auto-unlock";
import {
  recentServiceErrors,
  serverServicesStatus,
  startServerServices,
  stopServerServices,
} from "./server-services";
import { appendSystemEvent, closeStore, list, remove } from "./store";
import { drainV1Samples } from "./transaction-v1-sample";
import {
  LOCKED_START_SUBJECT,
  countWaitingAutomations,
  lockedStartNotice,
  looseKeyFolderNotice,
  type LockedStart,
} from "./locked-start-notice";
import type { Operation, PositionExitRule, RangeFollowRule } from "./types";
import { tellInertDollarExits } from "./usdc-exit-rules";
import {
  formatLocalStamp,
  notificationKey,
  notify,
  notifyAndWait,
} from "./notify";
import { startTelegramBot, stopTelegramBot } from "./telegram-bot";
import { describeError, ForbiddenError } from "./http-errors";
import { configureKeepAlive } from "./http-keepalive";
/** Exit code that asks the launcher to start a fresh engine immediately. */
export const RESTART_EXIT_CODE = 75;
/** Exit code after losing the single-instance lease (another engine won). */
export const LEASE_LOST_EXIT_CODE = 3;

export type EngineOptions = {
  launchedBy: EngineLauncher;
  port?: number;
  heartbeatMs?: number;
  staleMs?: number;
  handlers?: () => Promise<EngineHandlers>;
  autoUnlock?: boolean;
  services?: boolean;
  /** Telegram command bot (default: on with services, never embedded). */
  telegram?: boolean;
  closeStoreOnStop?: boolean;
  /** Called after stop() for restart/lease-loss exits (default: process.exit). */
  exit?: (code: number) => void;
  /** HTTP keep-alive (19 s, http-keepalive.ts) plus connection warm-up on
   * start and on each vault unlock (default: with services, never embedded
   * in Next). A function replaces the warm-up reads (tests). */
  warmUp?: boolean | (() => Promise<unknown>);
  log?: (message: string) => void;
  version?: string;
};
export type EngineInstance = Awaited<ReturnType<typeof startEngine>>;

export function packageVersion() {
  if (process.env.npm_package_version) return process.env.npm_package_version;
  try {
    return (
      JSON.parse(
        readFileSync(
          join(/* turbopackIgnore: true */ process.cwd(), "package.json"),
          "utf8",
        ),
      ).version || "0.0.0"
    );
  } catch {
    return "0.0.0";
  }
}
/** Auto-reload held back by code that does not import (launcher): one
 * notice per location (the notifier's cooldown), and the system log. */
async function reloadBlocked(body: Buffer) {
  let location = "";
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { location?: unknown };
    if (typeof parsed.location === "string") location = parsed.location;
  } catch {
    /* no detail */
  }
  location =
    location
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim()
      .slice(0, 200) || "arquivo desconhecido";
  console.error(`[engine] Recarga adiada: código com erro (${location}).`);
  notify({
    type: "automation-error",
    level: "warning",
    title: "Recarga adiada: código com erro",
    details: [location, "Engine segue na versão anterior."],
    subject: `reload:${location}`,
  });
  await appendSystemEvent({
    wallet: "",
    category: "system",
    level: "warning",
    message: "Recarga automática adiada: código com erro.",
    data: { location },
  }).catch(() => undefined);
}
const loadHandlers = async (): Promise<EngineHandlers> => {
  const module = await import("./terminal-handlers");
  return { GET: module.GET, POST: module.POST };
};
function listen(server: Server, port: number) {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      reject(
        error.code === "EADDRINUSE"
          ? new Error(
              `A porta ${port} já está em uso. Defina BINPILOT_ENGINE_PORT para outra porta ou encerre o programa que a ocupa.`,
            )
          : error,
      );
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

/** Below this a clean stop and start (a reload, an update) says nothing. */
const STOPPED_NOTICE_MS = 30 * 60_000;
/** "Ficou parado 4 h 52 min (último sinal …, de volta …): …" for the start
 * notice, when the engine was away at least `minMs`; undefined for a short
 * gap or an unknown last sign of life. */
export function downtimeLine(
  lastSeenAt: number | undefined,
  backAt: number,
  minMs = 2 * 60_000,
): string | undefined {
  if (
    lastSeenAt === undefined ||
    !Number.isFinite(lastSeenAt) ||
    !Number.isFinite(backAt)
  )
    return undefined;
  const gap = backAt - lastSeenAt;
  if (!(gap >= minMs)) return undefined;
  return `Ficou parado ${shortDuration(gap)} (último sinal ${formatLocalStamp(lastSeenAt)}, de volta ${formatLocalStamp(backAt)}): nada rodou nesse tempo, nem stop-loss, take-profit ou Auto Grid.`;
}
export async function startEngine(options: EngineOptions) {
  const log = options.log ?? ((message: string) => console.log(message));
  const version = options.version ?? packageVersion();
  const heartbeatMs = options.heartbeatMs ?? 5000;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const warmUpOption =
    options.warmUp ??
    (options.services !== false && options.launchedBy !== "embedded");
  // Before any outbound request of this process (notices, RPC, providers).
  if (warmUpOption && options.launchedBy !== "embedded")
    await configureKeepAlive();
  let stopTipRefresh: (() => void) | undefined;
  const warmUp = !warmUpOption
    ? undefined
    : typeof warmUpOption === "function"
      ? warmUpOption
      : async () => {
          const warm = await import("./engine-warmup");
          stopTipRefresh ??= warm.startTipAccountRefresh();
          return warm.warmConnections();
        };
  const warm = () =>
    void warmUp?.().catch((error) =>
      console.error("[engine] Aquecimento das conexões:", describeError(error)),
    );
  const lease: EngineLease = createEngineLease({
    staleMs: options.staleMs ?? 30_000,
  });
  const startedAt = new Date();
  // The API answers before the auto-unlock below starts: until it settles the
  // vault is "opening", never a premature "locked".
  let vaultOpening = options.autoUnlock !== false;
  let port = options.port ?? engineListenPort();
  let stopping: Promise<void> | undefined;
  let lastBeatAt: number | null = null;

  const servicesView = () => {
    const services = serverServicesStatus();
    return Object.fromEntries(
      Object.entries(services).map(([name, s]) => [
        name,
        {
          running: s.running,
          busy: s.busy,
          heartbeatAt: s.heartbeatAt,
          error: s.error,
        },
      ]),
    );
  };
  /** Lines the logs and trails failed to write, by file name (no paths). */
  const logsView = () => {
    try {
      const { total, files } = logWriteFailures();
      return {
        lostLines: total,
        files: Object.fromEntries(
          Object.entries(files).map(([file, count]) => [basename(file), count]),
        ),
      };
    } catch {
      return { lostLines: 0, files: {} };
    }
  };
  const vaultView = () => {
    const engine = engineVaultGrant();
    return {
      state: engine
        ? ("unlocked" as const)
        : vaultOpening
          ? ("opening" as const)
          : ("locked" as const),
      source: engine?.source ?? null,
      wallet: engine?.wallet ?? null,
    };
  };
  /** Published in the store with every beat (no secrets, no grant ids). */
  const heartbeatStatus = (state = "running") => ({
    state,
    version,
    launchedBy: options.launchedBy,
    port,
    vault: vaultView(),
    services: servicesView(),
  });

  const { previous, takeover } = await lease.acquire(
    heartbeatStatus("starting"),
  );
  lastBeatAt = Date.now();
  // From here on nothing is signed unless this instance holds the lease.
  setSigningGate(() => {
    if (!lease.held())
      throw new ForbiddenError(
        "Este engine não detém mais a exclusividade (outra instância pode ter assumido). Nenhuma transação foi assinada.",
      );
  });
  const token = newControlToken();
  // Recovery jobs (operation-recovery.ts) live on globalThis; read the count
  // without importing the execution stack here.
  const activeOperations = () =>
    (
      globalThis as unknown as {
        binpilotRecoveryJobs?: Map<string, unknown>;
      }
    ).binpilotRecoveryJobs?.size ?? 0;
  const handlersPromise = (options.handlers ?? loadHandlers)();
  handlersPromise.catch(
    (error) => (logSwallowed("engine-runtime:startEngine#1", error), undefined),
  );
  const handle = {
    status: (): EngineStatusView => {
      const auto = autoUnlockStatus();
      return {
        online: true,
        version,
        pid: process.pid,
        instanceId: lease.instanceId,
        startedAt: startedAt.toISOString(),
        uptimeSeconds: Math.round((Date.now() - startedAt.getTime()) / 1000),
        launchedBy: options.launchedBy,
        canRestart: options.launchedBy === "task",
        port,
        heartbeat: {
          lastBeatAt: lastBeatAt ? new Date(lastBeatAt).toISOString() : null,
          ageMs: lastBeatAt ? Math.max(0, Date.now() - lastBeatAt) : null,
          intervalMs: heartbeatMs,
          held: lease.held(),
        },
        vault: vaultView(),
        autoUnlock: {
          available: auto.available,
          enabled: auto.enabled,
          broken: auto.broken?.reason,
          lockedByUser: auto.lockedByUser,
          lastAttempt: auto.lastAttempt
            ? {
                at: auto.lastAttempt.at,
                ok: auto.lastAttempt.ok,
                message: auto.lastAttempt.message,
              }
            : undefined,
        },
        services: servicesView(),
        lastErrors: recentServiceErrors(),
        logs: logsView(),
        activeOperations: activeOperations(),
        node: process.version,
        platform: process.platform,
      };
    },
    requestRestart(reason: string) {
      if (options.launchedBy !== "task") return false;
      log(`[engine] Reinício solicitado: ${reason}`);
      recordSystem("restart-requested", { reason, pid: process.pid });
      // Let the HTTP response flush before the process exits.
      const timer = setTimeout(
        () => void stop(reason).then(() => exit(RESTART_EXIT_CODE)),
        300,
      );
      timer.unref?.();
      return true;
    },
  };
  const server = createServer(
    createEngineRequestListener({
      token: () => token,
      instanceId: lease.instanceId,
      handlers: () => handlersPromise,
      log: (message) => console.error(message),
      // A request that comes in while stopping is never started: the stop
      // would kill it half way (a Zap Out whose withdrawal landed and whose
      // sale never began).
      accepting: () => stopping === undefined,
      control: async (method, pathname, body) => {
        if (method === "GET" && pathname === "/engine/control/status")
          return { status: 200, body: handle.status() };
        // The trigger advisor (trigger-advice.ts), read-only: GET answers
        // what is stored; POST runs it now (`{"dryRun": true}`: computes
        // only, nothing stored or told). It never changes a rule.
        if (pathname === "/engine/control/trigger-advice") {
          const { handleTriggerAdvice } = await import("./trigger-advice");
          return handleTriggerAdvice(method, body, async () =>
            (await import("./server-services")).engineTriggerAdvisor(),
          );
        }
        if (method !== "POST") return undefined;
        if (pathname === "/engine/control/reload-blocked") {
          // The launcher kept this engine: the changed code does not import.
          await reloadBlocked(body);
          return { status: 200, body: { ok: true } };
        }
        if (pathname === "/engine/control/sell-token") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(body.toString("utf8") || "null");
          } catch {
            parsed = null;
          }
          return handleSellToken(parsed, async () =>
            (await import("./server-services")).engineSellToken(),
          );
        }
        if (pathname === "/engine/control/buy-token") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(body.toString("utf8") || "null");
          } catch {
            parsed = null;
          }
          return handleBuyToken(parsed, async () =>
            (await import("./server-services")).engineBuyToken(),
          );
        }
        if (pathname === "/engine/control/exit-position") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(body.toString("utf8") || "null");
          } catch {
            parsed = null;
          }
          return handleExitPosition(parsed, async () =>
            (await import("./server-services")).engineExitPosition(),
          );
        }
        if (pathname === "/engine/control/open-position") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(body.toString("utf8") || "null");
          } catch {
            parsed = null;
          }
          return handleOpenPosition(parsed, async () =>
            (await import("./server-services")).engineOpenPosition(),
          );
        }
        if (pathname === "/engine/control/auto-grid-rebuild-minutes") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(body.toString("utf8") || "null");
          } catch {
            parsed = null;
          }
          const { handleRebuildMinutes } = await import(
            "./engine-rebuild-minutes"
          );
          return handleRebuildMinutes(parsed, async () =>
            (await import("./server-services")).engineRebuildMinutes(),
          );
        }
        // The Auto Grid dual (auto-grid-dual-engine.ts): its opening, and
        // the control of the rules that run (direction, settings, pause,
        // resume, end, "Rebalancear agora" with its preview).
        if (
          pathname === "/engine/control/open-dual" ||
          pathname === "/engine/control/auto-grid-dual"
        ) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(body.toString("utf8") || "null");
          } catch {
            parsed = null;
          }
          if (pathname === "/engine/control/open-dual") {
            const { handleOpenDual } = await import("./engine-open-dual");
            return handleOpenDual(parsed, async () =>
              (await import("./auto-grid-dual-engine")).engineOpenDual(),
            );
          }
          const { handleDualControl } = await import(
            "./auto-grid-dual-control"
          );
          const { engineVaultGrant } = await import("./server-wallet");
          return handleDualControl(
            parsed,
            () => engineVaultGrant()?.wallet,
            async () =>
              (await import("./auto-grid-dual-engine")).engineDualControl(),
          );
        }
        if (pathname === "/engine/control/stop") {
          const timer = setTimeout(
            () => void stop("engine:stop").then(() => exit(0)),
            100,
          );
          timer.unref?.();
          return { status: 200, body: { ok: true, stopping: true } };
        }
        if (pathname === "/engine/control/restart") {
          const ok = handle.requestRestart("engine:restart (CLI)");
          return ok
            ? { status: 200, body: { ok: true, restarting: true } }
            : {
                status: 409,
                body: {
                  error:
                    "Este engine não foi iniciado pela tarefa do Windows; reinicie manualmente.",
                },
              };
        }
        return undefined;
      },
    }),
  );
  server.keepAliveTimeout = 5000;
  // A crash or process.exit() skips stop(): remove engine.json synchronously
  // so the Next proxy never sends the token and cookies to whatever process
  // later reuses this PID or port. Only this instance's file is removed.
  const removeControlOnExit = () => {
    try {
      removeEngineControl(lease.instanceId);
    } catch {
      /* best effort at exit */
    }
  };
  try {
    port = await listen(server, port);
    writeEngineControl({
      version: 1,
      port,
      token,
      pid: process.pid,
      instanceId: lease.instanceId,
      startedAt: startedAt.toISOString(),
      launchedBy: options.launchedBy,
    });
    process.on("exit", removeControlOnExit);
  } catch (error) {
    setSigningGate(() => {
      throw new ForbiddenError("Engine não iniciado.");
    });
    server.close();
    await lease
      .release(heartbeatStatus("failed"))
      .catch(
        (error) => (
          logSwallowed("engine-runtime:startEngine#2", error),
          undefined
        ),
      );
    throw error;
  }
  registerEngineRuntime(handle);
  log(
    `[engine] BinPilot engine ${version} ouvindo em http://127.0.0.1:${port} (PID ${process.pid}, ${options.launchedBy}).`,
  );

  if (previous && !previous.released && takeover) {
    const detail = `Execução anterior (PID ${previous.pid}) terminou sem encerramento limpo (${takeover === "pid-gone" ? "processo ausente" : "sem sinal de vida"}).`;
    log(`[engine] ${detail}`);
    await appendSystemEvent({
      wallet: "",
      category: "system",
      level: "warning",
      message: "Engine reiniciado após falha.",
      data: { previousPid: previous.pid, reason: takeover },
    });
    const gap = downtimeLine(previous.lastBeatAt, startedAt.getTime());
    if (gap) log(`[engine] ${gap}`);
    notify({
      type: "engine-crash",
      level: "warning",
      title: "Engine reiniciado após falha",
      details: gap ? [gap, detail] : [detail],
    });
  }
  await appendSystemEvent({
    wallet: "",
    category: "system",
    level: "info",
    message: "Engine iniciado.",
    data: { pid: process.pid, launchedBy: options.launchedBy, version },
  });
  notify({
    type: "engine-lifecycle",
    level: "info",
    title: "Engine iniciado",
    // A unique subject per run: two starts are never deduplicated.
    subject: `start:${lease.instanceId}`,
    details: [
      `${options.launchedBy === "task" ? (process.platform === "win32" ? "Tarefa do Windows" : "Inicialização automática") : options.launchedBy === "embedded" ? "Modo embutido" : "Manual"} · ${formatLocalStamp(startedAt.getTime())}`,
      ...(previous?.released
        ? [
            downtimeLine(
              Date.parse(previous.stoppedAt ?? ""),
              startedAt.getTime(),
              STOPPED_NOTICE_MS,
            ),
          ].filter((line): line is string => !!line)
        : []),
    ],
  });

  if (options.services !== false)
    startServerServices({
      gate: () => lease.held(),
      includeReconciliation: true,
    });
  // The bot obeys commands only while this instance holds the lease. It idles
  // until enabled in the panel; the Next process never runs it.
  const telegram =
    (options.telegram ?? options.services !== false) &&
    options.launchedBy !== "embedded";
  if (telegram) startTelegramBot({ gate: () => lease.held(), version });
  warm();
  // Each unlock (auto or with the password) precedes automation sends:
  // reopen connections idle since the start.
  let vaultWasUnlocked = !!engineVaultGrant();

  const heartbeat = setInterval(() => {
    const unlocked = !!engineVaultGrant();
    if (unlocked && !vaultWasUnlocked) {
      warm();
      void remove(
        "notification-state",
        notificationKey({
          type: "vault-locked-start",
          subject: LOCKED_START_SUBJECT,
          title: "",
          level: "error",
        }),
      ).catch(
        (error) => (
          logSwallowed("engine-runtime:startEngine#3", error),
          undefined
        ),
      );
    }
    if (unlocked !== vaultWasUnlocked)
      recordSystem("vault-state", {
        unlocked,
        was: vaultWasUnlocked,
        source: "engine-heartbeat",
      });
    vaultWasUnlocked = unlocked;
    void lease
      .beat(heartbeatStatus())
      .then((ok) => {
        if (ok) {
          lastBeatAt = Date.now();
          return;
        }
        log(
          "[engine] Exclusividade perdida: outra instância assumiu. Bloqueando o cofre e encerrando.",
        );
        recordSystem("lease-lost", { pid: process.pid });
        lockVault();
        void stop("lease perdido").then(() => exit(LEASE_LOST_EXIT_CODE));
      })
      .catch((error) =>
        console.error("[engine] Falha no heartbeat:", describeError(error)),
      );
  }, heartbeatMs);
  heartbeat.unref?.();

  /** Once per start: the engine came up without the vault key (see
   * locked-start-notice.ts). Never throws. */
  const tellLockedStart = async (start: LockedStart) => {
    try {
      const waiting = await Promise.all([
        list<PositionExitRule>("position-exit"),
        list<RangeFollowRule>("range-follow"),
      ]).then(
        ([exits, followers]) => countWaitingAutomations(exits, followers),
        () => null,
      );
      const notice = lockedStartNotice(start, waiting, startedAt.getTime());
      if (!notice) return;
      log(
        `[engine] O engine iniciou com o cofre travado: ${(notice.details ?? []).slice(0, 2).join(" ")}`,
      );
      notify(notice);
    } catch (error) {
      console.error("[engine] Aviso de cofre travado:", describeError(error));
    }
  };
  let autoUnlockDone: Promise<void> = Promise.resolve();
  if (options.autoUnlock !== false) {
    vaultOpening = true;
    autoUnlockDone = (async () => {
      try {
        const result = await tryAutoUnlock(
          `engine:${randomBytes(24).toString("hex")}`,
        );
        if (result.state === "unlocked") {
          log(
            `[engine] Cofre aberto automaticamente (${autoUnlockStatus().keystoreId === "linux-user-keyfile" ? "chave local do usuário" : "DPAPI"}) para ${result.wallet}.`,
          );
          await appendSystemEvent({
            wallet: result.wallet,
            category: "system",
            level: "info",
            message: "Cofre aberto automaticamente pelo engine.",
          });
          // Linux: a folder above the key that other users can change does
          // not stop the vault from opening (availability), but is told. The
          // command to fix it stays in the local log and the panel.
          const { warnings } = autoUnlockStatus();
          if (warnings.length) {
            for (const warning of warnings)
              log(`[engine] Abertura automática: ${warning.message}`);
            notify(looseKeyFolderNotice(warnings.map((w) => w.short)));
          }
        } else if (result.state === "locked-by-user") {
          log(
            "[engine] Cofre bloqueado manualmente: a abertura automática fica desligada até abrir com a senha.",
          );
          await appendSystemEvent({
            wallet: "",
            category: "system",
            level: "info",
            message: "Cofre mantido travado (bloqueio manual).",
          });
          vaultOpening = false;
          await tellLockedStart({ state: "locked-by-user" });
        } else if (result.state === "failed") {
          log(`[engine] Abertura automática falhou: ${result.message}`);
          await appendSystemEvent({
            wallet: "",
            category: "system",
            level: "error",
            message: "Falha na abertura automática do cofre.",
            data: { reason: result.reason },
          });
          vaultOpening = false;
          await tellLockedStart({ state: "failed", notice: result.notice });
        } else {
          log("[engine] Cofre travado (abertura automática desativada).");
          vaultOpening = false;
          await tellLockedStart({ state: "absent" });
        }
      } finally {
        vaultOpening = false;
      }
    })().catch((error) =>
      console.error("[engine] Abertura automática:", describeError(error)),
    );
  }
  // Once the auto-unlock settled: the operations the previous process left
  // in the middle of their recovery are resumed (vault open, no global
  // pause) or paused with a notice (recovery-restart.ts); only those its
  // jobs were running moments before. Once per start.
  if (options.services !== false)
    void autoUnlockDone
      .then(async () => {
        if (stopping || !lease.held()) return;
        const { resumeAfterRestart, resumeInterruptedRecoveries } =
          await import("./recovery-restart");
        // Each on its own: a failure of the reshapes in blocks never skips
        // the other interrupted operations (a sale, a close), nor the
        // reverse.
        await resumeAfterRestart({
          recoveries: async () => {
            const { resumed, paused, old } = await resumeInterruptedRecoveries({
              run: {
                startedAt: startedAt.getTime(),
                previousStartedAt: previous?.startedAt,
              },
            });
            if (resumed.length || paused.length || old.length)
              log(
                `[engine] Recuperações interrompidas pelo reinício: ${resumed.length} retomada(s), ${paused.length} pausada(s) com aviso, ${old.length} de reinícios antigos pausada(s).`,
              );
          },
          // The owner's reshapes in blocks the previous process was running:
          // they go on (vault open, no global pause), or stop with the resume
          // (reshape-episode.ts).
          episodes: async () => {
            const [
              { resumeInterruptedReshapeEpisodes },
              { network: engineNetwork },
            ] = await Promise.all([
              import("./reshape-episode"),
              import("./meteora"),
            ]);
            const vault = engineVaultGrant();
            const episodes = await resumeInterruptedReshapeEpisodes({
              wallet: vault?.wallet ?? vaultStatus().address,
              grant: vault?.grant ?? null,
              network: engineNetwork,
              startedAt: startedAt.getTime(),
              previousStartedAt: previous?.startedAt,
            });
            if (episodes.resumed.length || episodes.paused.length)
              log(
                `[engine] Redistribuições em blocos interrompidas pelo reinício: ${episodes.resumed.length} retomada(s), ${episodes.paused.length} parada(s) com aviso.`,
              );
          },
          failed: (what, error) =>
            console.error(
              what === "episodes"
                ? "[engine] Redistribuições em blocos interrompidas pelo reinício:"
                : "[engine] Recuperações interrompidas pelo reinício:",
              describeError(error),
            ),
        });
      })
      .catch((error) =>
        console.error(
          "[engine] Recuperações interrompidas pelo reinício:",
          describeError(error),
        ),
      );
  // Once per start: a TP/SL armed in SOL before the dollar world, on a dollar
  // position, never fires and its exit is refused (usdc-exit-rules.ts). The
  // owner is told, rule by rule; the local store only, nothing is changed.
  // Like the recoveries above: only while this instance holds the lease and
  // is not stopping.
  if (options.services !== false)
    void autoUnlockDone
      .then(async () => {
        if (stopping || !lease.held()) return;
        await tellInertDollarExits({
          exits: () => list<PositionExitRule>("position-exit"),
          operations: () => list<Operation>("operation"),
          notify,
          log,
        });
      })
      .catch((error) =>
        console.error("[engine] TP/SL antigos em dólar:", describeError(error)),
      );

  async function stop(reason: string) {
    return (stopping ??= (async () => {
      noteProcessStopping(reason);
      log(`[engine] Encerrando (${reason}): concluindo o ciclo atual…`);
      clearInterval(heartbeat);
      stopTipRefresh?.();
      // No new connections; idle keep-alive sockets are dropped. Requests
      // already running (e.g. an execute from the panel) get the same bounded
      // window as the service cycles before the key is wiped: the lease is
      // still held (heartbeat stopped < staleMs/2 ago) while they finish.
      const requestsDone = new Promise<boolean>((resolve) =>
        server.close(() => resolve(true)),
      );
      server.closeIdleConnections?.();
      await autoUnlockDone.catch(
        (error) => (logSwallowed("engine-runtime:stop#1", error), undefined),
      );
      let requestTimer: ReturnType<typeof setTimeout> | undefined;
      const [finished, , requestsFinished] = await Promise.all([
        stopServerServices(),
        telegram ? stopTelegramBot() : Promise.resolve(),
        Promise.race([
          requestsDone,
          new Promise<boolean>((resolve) => {
            requestTimer = setTimeout(() => resolve(false), 10_000);
            requestTimer.unref?.();
          }),
        ]),
      ]);
      if (requestTimer) clearTimeout(requestTimer);
      if (!finished)
        console.error(
          "[engine] Um ciclo em andamento não terminou a tempo e foi interrompido pelo encerramento; confira o histórico após reiniciar.",
        );
      if (!requestsFinished)
        console.error(
          "[engine] Uma solicitação do painel ainda estava em andamento; confira o histórico após reiniciar.",
        );
      // The recovery jobs let go of their operations before the key is
      // wiped, writing nothing: still ticking, one would read the locked
      // vault and pause a manual operation for good. Their records stay
      // "running" for the next start (recovery-restart.ts). The jobs map
      // exists only once operation-recovery.ts was loaded.
      if (
        (globalThis as unknown as { binpilotRecoveryJobs?: unknown })
          .binpilotRecoveryJobs
      ) {
        const [{ stopRecoveryJobs }, { RESTART_RESUME_WINDOW_MS }] =
          await Promise.all([
            import("./operation-recovery"),
            import("./recovery-restart"),
          ]);
        const recoveries = await stopRecoveryJobs();
        if (recoveries.stopped)
          log(
            `[engine] ${recoveries.stopped} recuperação(ões) em andamento ficam salvas para o próximo início, que as retoma (cofre aberto, sem pausa global; as manuais, se ele vier em até ${Math.round(RESTART_RESUME_WINDOW_MS / 60_000)} min) ou as pausa com aviso.`,
          );
        if (!recoveries.settled)
          console.error(
            "[engine] Um ciclo de recuperação ainda estava em andamento quando o cofre foi bloqueado; confira o histórico após reiniciar.",
          );
      }
      // The jobs of the owner's reshapes in blocks let go the same way: their
      // records stay "running" for the next start (reshape-episode.ts).
      if (
        (globalThis as unknown as { binpilotReshapeEpisodeJobs?: unknown })
          .binpilotReshapeEpisodeJobs
      ) {
        const { stopReshapeEpisodeJobs } = await import("./reshape-episode");
        const stopped = stopReshapeEpisodeJobs();
        if (stopped)
          log(
            `[engine] ${stopped} redistribuição(ões) em blocos em andamento ficam salvas para o próximo início.`,
          );
      }
      // Wipe the key before releasing the lease; close the gate for good.
      lockVault();
      setSigningGate(() => {
        throw new ForbiddenError("Engine encerrado.");
      });
      registerEngineRuntime(undefined);
      removeEngineControl(lease.instanceId);
      process.off("exit", removeControlOnExit);
      await appendSystemEvent({
        wallet: "",
        category: "system",
        level: "info",
        message: "Engine encerrado.",
        data: { reason },
      });
      await notifyAndWait({
        type: "engine-lifecycle",
        level: "info",
        title: "Engine encerrado",
        subject: `stop:${lease.instanceId}`,
        details: [`${reason} · ${formatLocalStamp(Date.now())}`],
      });
      // No new work can be signed. Finish pending diagnostic inserts before
      // closing SQLite and exiting, without waiting on an unresponsive RPC.
      await drainV1Samples();
      await lease
        .release(heartbeatStatus("stopped"))
        .catch((error) =>
          console.error(
            "[engine] Falha ao liberar o lease:",
            describeError(error),
          ),
        );
      server.closeAllConnections?.();
      if (options.closeStoreOnStop !== false)
        await closeStore().catch((error) =>
          console.error("[store] Falha ao fechar:", describeError(error)),
        );
      log("[engine] Encerrado.");
    })());
  }
  return {
    port,
    token,
    instanceId: lease.instanceId,
    lease,
    server,
    status: handle.status,
    autoUnlockDone: () => autoUnlockDone,
    stop,
  };
}

/** Opt-in development fallback: run the engine inside the Next.js process
 * (BINPILOT_EMBEDDED_ENGINE=1). Same lease: if a standalone engine runs, the
 * embedded one stays off and Next only proxies. */
export async function startEmbeddedEngine() {
  const state = globalThis as unknown as {
    binpilotEmbeddedEngine?: Promise<EngineInstance | undefined>;
  };
  return (state.binpilotEmbeddedEngine ??= (async () => {
    try {
      const engine = await startEngine({
        launchedBy: "embedded",
        closeStoreOnStop: true,
        // Never kill the Next process on lease loss: stop the engine only.
        exit: () => undefined,
      });
      for (const signal of ["SIGINT", "SIGTERM"] as const)
        process.once(signal, () => void engine.stop(signal));
      return engine;
    } catch (error) {
      if (error instanceof EngineLockedError)
        console.error(
          `[engine] Modo embutido desativado: ${error.message} O Next apenas encaminha para ele.`,
        );
      else
        console.error("[engine] Modo embutido falhou:", describeError(error));
      return undefined;
    }
  })());
}
