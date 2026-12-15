import type { AuditInput } from "./audit-model";
import { isSweepMint } from "./keep-mints";
import {
  SELL_TOKEN_ACTOR,
  SELL_TOKEN_MAX_IMPACT_BPS,
} from "./engine-sell-token";
import { operationQuote, quoteOfPool, type Quote } from "./quote";
import { operationSettled } from "./telegram-format";
import type { Operation, OperationInput } from "./types";
import { sweepInterrupted, sweepRefusal } from "./wallet-sweep";

/** `POST /engine/control/exit-position`: the owner's local, narrow way to
 * end the Auto Grid rule of ONE position and then close it with the
 * manual Zap Out (action close, zapOut, impact limit, minimum output and
 * priority fee from the same planner the panel and the bot use). The body is
 * only `{ position, release?, maxImpactBps? }`: no destination, no amount,
 * no mint. Nothing is ever reopened: if the Zap Out fails after the rule
 * ended, the position stays as it is, without its rule, and the answer says
 * so. */
export const EXIT_POSITION_DEFAULT_IMPACT_BPS = 300;
export const EXIT_POSITION_WAIT_MS = 300_000;
const POLL_MS = 2_000;

export type ExitPositionRequest = {
  position: string;
  release: boolean;
  maxImpactBps: number;
  /** The engine's explicit command only: what the position is sold into.
   * Absent or "sol" = SOL (a SOL position, as ever); "usdc" = the dollar
   * world's position. A direction that does not match the position is
   * refused: a SOL position is never sold into USDC, nor a dollar one into
   * SOL, by a slip of the command line. */
  to?: "sol" | "usdc";
};
export type ExitPositionResult = {
  ok: boolean;
  operation?: string;
  signature?: string;
  solReceived?: number;
  /** A dollar position: the US$ (USDC) the closing brought, the withdrawal
   * and the sale together. */
  usdcReceived?: number;
  ruleEnded?: boolean;
  /** Another live Auto Grid of the wallet holds the same mint: only this
   * position's part of it was sold (the Zap Out sells what its own
   * withdrawal received), and the token stays on the 🔒 list for that grid. */
  lockedByOther?: true;
  pending?: true;
  message: string;
};

export function parseExitPositionBody(
  raw: unknown,
): { ok: true; request: ExitPositionRequest } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, message: "Corpo inválido: envie { position }." };
  const body = raw as Record<string, unknown>;
  const extra = Object.keys(body).filter(
    (key) => !["position", "release", "maxImpactBps", "to"].includes(key),
  );
  if (extra.length)
    return {
      ok: false,
      message: `Campo não aceito: ${extra.slice(0, 3).join(", ").slice(0, 60)}. Este comando só encerra e fecha uma posição com Zap Out.`,
    };
  if (body.to !== undefined && body.to !== "sol" && body.to !== "usdc")
    return { ok: false, message: 'to deve ser "sol" ou "usdc".' };
  if (!isSweepMint(body.position))
    return { ok: false, message: "Endereço de posição inválido." };
  if (body.release !== undefined && typeof body.release !== "boolean")
    return { ok: false, message: "release deve ser true ou false." };
  let maxImpactBps = EXIT_POSITION_DEFAULT_IMPACT_BPS;
  if (body.maxImpactBps !== undefined) {
    const value = body.maxImpactBps;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > SELL_TOKEN_MAX_IMPACT_BPS
    )
      return {
        ok: false,
        message: `maxImpactBps deve ser inteiro de 1 a ${SELL_TOKEN_MAX_IMPACT_BPS}.`,
      };
    maxImpactBps = value;
  }
  return {
    ok: true,
    request: {
      position: body.position,
      release: body.release === true,
      maxImpactBps,
      ...(body.to !== undefined ? { to: body.to } : {}),
    },
  };
}

/** What the wallet's open position tells (the portfolio's read): its pool,
 * and, for the owner's preview and its drift check, the active bin, the bin
 * step and the pending fees (SOL). The engine path needs only the pool. */
export type ExitPositionFound = {
  pool: string;
  activeId?: number;
  binStep?: number;
  feesSol?: number;
  symbolX?: string;
  mintX?: string;
  mintY?: string;
  /** Dollar world marker, when the reader knows it. */
  quote?: Quote;
};
export const EXIT_DOLLAR_REFUSAL =
  "Posição em dólar (USDC): o fechamento com venda é em USDC, nunca em SOL. Use o comando explícito com --to usdc. Nada foi feito.";
export const EXIT_SOL_TO_USDC_REFUSAL =
  "Posição em SOL: este comando não a vende em USDC (tire o --to usdc). Nada foi feito.";
/** Whether the position belongs to the dollar world: what the reader says,
 * what its mints say, or what any operation on it says. */
export function dollarPosition(
  found: ExitPositionFound,
  operations: readonly Operation[],
  position: string,
): boolean {
  if (found.quote === "USDC") return true;
  if (found.mintX && found.mintY && quoteOfPool(found) === "USDC") return true;
  return operations.some(
    (op) => op.input?.position === position && operationQuote(op) === "USDC",
  );
}
/** Who asks and how, for the owner's own use of the sequence ("Fechar e
 * vender", exit-and-sell.ts). Absent: the engine's control route. */
export type ExitPositionOptions = {
  /** Named in the audit and the log line (engine_control, manual_panel,
   * manual_bot). */
  actor?: string;
  /** The owner's tolerance and priority fee of this call. */
  settings?: { slippageBps: number; priorityFeeLamports: number };
  /** How long to wait for the Zap Out to settle before answering "ainda em
   * andamento" (the plan and the send are already done by then). */
  waitMs?: number;
  /** Runs once every refusal passed and BEFORE the rule is touched: a message
   * refuses the whole request with nothing done (the owner's preview token,
   * the price drift). */
  confirm?: (found: ExitPositionFound) => Promise<string | undefined>;
};
/** The engine's explicit command (`engine_control`): its dollar-world sale is
 * the owner's emergency path and never depends on the `sell` switch. The
 * panel's and the bot's "Fechar e vender" are not it: they need the switch. */
const isExplicitCommand = (actor: string) => actor === SELL_TOKEN_ACTOR;

export type ExitPositionDependencies = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  vault: () => { wallet: string; grant: string } | null;
  paused: (wallet: string) => Promise<boolean>;
  available: () => boolean;
  stopping?: () => boolean;
  settings: () => Promise<{
    slippageBps: number;
    priorityFeeLamports: number;
  } | null>;
  protectiveExits: () => number;
  /** The wallet's open position: its pool; null: not there. */
  position: (
    wallet: string,
    address: string,
  ) => Promise<ExitPositionFound | null>;
  operations: (wallet: string) => Promise<Operation[]>;
  /** Whether a live Auto Grid rule is on the position. */
  hasGrid: (wallet: string, position: string) => Promise<boolean>;
  /** endAutoGrid (the panel's "grid-end"). */
  endGrid: (
    wallet: string,
    position: string,
    release: boolean,
  ) => Promise<unknown>;
  /** planVaultOperation; `autoGrid`: the position's Auto Grid was ended
   * for this close (said on the close, `details.autoGrid`); `sellMint`: the
   * close sells this token although the 🔒 list keeps it. */
  plan: (
    input: OperationInput,
    wallet: string,
    grant: string,
    requestKey: string,
    options?: { autoGrid?: boolean; sellMint?: string },
  ) => Promise<Operation>;
  reviewHash: (op: Operation) => string;
  execute: (
    id: string,
    wallet: string,
    grant: string,
    reviewHash: string,
  ) => Promise<Operation>;
  getOperation: (id: string, wallet: string) => Promise<Operation | null>;
  cancel: (id: string, wallet: string) => Promise<unknown>;
  received: (op: Operation) => number | undefined;
  /** A dollar position: the US$ the closing brought (the withdrawal's USDC
   * and the sales'), read from the receipts. */
  receivedUsdc?: (op: Operation) => Promise<number | undefined>;
  /** A refusal text while the dollar world's `sell` switch is off, else
   * undefined. Asked for the panel's and the bot's flows BEFORE the rule is
   * ended (the engine's explicit command never asks it). */
  dollarSaleRefusal?: () => string | undefined;
  audit: (input: AuditInput) => Promise<unknown>;
  log: (message: string) => void;
  id: () => string;
};

/** The position's operation still in flight (executing, or landed and not
 * settled yet), if any: nothing is closed under it. */
export const positionBusyOperation = (
  operations: readonly Operation[],
  position: string,
) =>
  operations.find(
    (op) =>
      op.input.position === position &&
      (op.status === "executing" ||
        ((op.status === "completed" || op.status === "partial") &&
          !operationSettled(op))),
  );

const text = (error: unknown) =>
  (error instanceof Error ? error.message : String(error ?? "")).split("\n")[0];
const signatureOf = (op: Operation) =>
  [...op.steps].reverse().find((step) => step.signature)?.signature;

/** Positions with a closing under way in this process, whoever asked (the
 * engine's route, the panel, the bot): one at a time per position. */
const runtime = globalThis as unknown as { exitPositionInFlight?: Set<string> };
const inFlight = (runtime.exitPositionInFlight ||= new Set<string>());
export const EXIT_TOKEN_LOCKED_NOTE =
  "Outro Auto Grid do mesmo token continua: só o token desta posição foi vendido; o do outro fica com ele, e o token segue na lista 🔒 Não vender por causa dele.";

export function createExitPosition(d: ExitPositionDependencies) {
  async function exit(
    request: ExitPositionRequest,
    options: ExitPositionOptions = {},
  ): Promise<ExitPositionResult> {
    const { position } = request;
    const actor = options.actor ?? SELL_TOKEN_ACTOR;
    const waitMs = options.waitMs ?? EXIT_POSITION_WAIT_MS;
    let lockedByOther = false;
    let sellMint: string | undefined;
    const refuse = (
      message: string,
      ruleEnded?: boolean,
    ): ExitPositionResult => ({
      ok: false,
      ...(ruleEnded !== undefined ? { ruleEnded } : {}),
      message,
    });
    if (d.stopping?.()) return refuse("O engine está encerrando.");
    if (!d.available())
      return refuse("Saída indisponível: exige mainnet e a chave Jupiter.");
    const vault = d.vault();
    if (!vault) return refuse("Cofre travado: destrave antes de fechar.");
    const { wallet, grant } = vault;
    if (await d.paused(wallet))
      return refuse(
        "Pausa global/kill switch ligado: nada é fechado enquanto estiver ativo.",
      );
    if (inFlight.has(position))
      return refuse("Já há um fechamento desta posição em andamento.");
    inFlight.add(position);
    let ruleEnded = false;
    let planned: Operation | undefined;
    const record = (
      message: string,
      level: AuditInput["level"],
      data: Record<string, unknown>,
    ) => {
      d.log(
        `[${actor}] exit-position ${position}: ${message}${data.signature ? ` (assinatura ${data.signature})` : ""}`,
      );
      return d
        .audit({
          wallet,
          category: "system",
          level,
          message: `${actor}: fechamento de posição · ${message}`,
          data: {
            actor,
            position,
            ruleEnded,
            ...(lockedByOther ? { lockedByOther } : {}),
            ...data,
          },
        })
        .catch(() => undefined);
    };
    try {
      if (d.protectiveExits() > 0)
        return refuse(
          "Há uma saída de proteção vendendo agora. Tente de novo quando ela terminar.",
        );
      const settings = options.settings ?? (await d.settings());
      if (!settings)
        return refuse(
          "Ajustes (tolerância e taxa de prioridade) indisponíveis.",
        );
      const found = await d.position(wallet, position);
      if (!found) return refuse("Posição não encontrada na carteira.");
      const operations = await d.operations(wallet);
      // Before anything is touched (no rule ended, no plan): refusal only.
      const dollar = dollarPosition(found, operations, position);
      const explicit = isExplicitCommand(actor);
      if (explicit) {
        // The explicit command names its direction, and it must match.
        if (dollar && request.to !== "usdc") return refuse(EXIT_DOLLAR_REFUSAL);
        if (!dollar && request.to === "usdc")
          return refuse(EXIT_SOL_TO_USDC_REFUSAL);
      } else if (dollar) {
        // The owner's "Fechar e vender": the dollar world sells with its
        // switch on (asked before the rule ends, so a refusal leaves it).
        const off = d.dollarSaleRefusal?.();
        if (off) return refuse(off);
      }
      const busy = positionBusyOperation(operations, position);
      if (busy)
        return refuse(
          `Há uma operação desta posição em andamento (${busy.id}): nada foi feito.`,
        );
      const refusedBy = await options.confirm?.(found);
      if (refusedBy) return refuse(refusedBy);
      const grid = await d.hasGrid(wallet, position);
      if (d.stopping?.()) return refuse("O engine está encerrando.");
      const current = d.vault();
      if (!current || current.wallet !== wallet)
        return refuse("Cofre travado: destrave antes de fechar.");
      if (grid) {
        try {
          const ended = (await d.endGrid(wallet, position, request.release)) as
            | { keptForOtherGrid?: boolean; mint?: string }
            | undefined;
          // Sold although another live Auto Grid of the same token keeps
          // it on the 🔒 list (so the wallet sweep never sells what that one
          // has in the wallet): this Zap Out sells only what this position's
          // own withdrawal received, sized from its receipts (zap-out.ts).
          if (
            request.release &&
            ended?.keptForOtherGrid === true &&
            typeof ended.mint === "string"
          ) {
            lockedByOther = true;
            sellMint = ended.mint;
          }
        } catch (error) {
          await record(
            `não foi possível encerrar a regra: ${text(error)}`,
            "warning",
            {},
          );
          return refuse(
            `Não foi possível encerrar o Auto Grid: ${text(error)}. Nada foi fechado.`,
            false,
          );
        }
        ruleEnded = true;
        await record("regra Auto Grid encerrada", "info", {
          release: request.release,
        });
      }
      const id = d.id();
      const op = await d.plan(
        {
          action: "close",
          pool: found.pool,
          position,
          zapOut: true,
          zapMaxPriceImpactBps: request.maxImpactBps,
          slippageBps: settings.slippageBps,
          priorityFeeLamports: settings.priorityFeeLamports,
          // The explicit command's dollar sale passes the dollar guard with
          // the switch off (a position that exists must be able to leave).
          ...(dollar && explicit ? { usdcEmergency: true as const } : {}),
        },
        wallet,
        grant,
        actor === SELL_TOKEN_ACTOR
          ? `engine-control-exit-${id}`
          : `exit-sell-${actor}-${id}`,
        // The rule is gone by now: the close says the position was a grid
        // (the panel's closed list reads it, panel-summary closedKinds).
        {
          ...(ruleEnded ? { autoGrid: true } : {}),
          ...(sellMint ? { sellMint } : {}),
        },
      );
      planned = op;
      await record("plano de Zap Out criado", "info", {
        operation: op.id,
        maxImpactBps: request.maxImpactBps,
        slippageBps: settings.slippageBps,
        priorityFeeLamports: settings.priorityFeeLamports,
      });
      let settled = await d.execute(op.id, wallet, grant, d.reviewHash(op));
      const started = d.now();
      while (!operationSettled(settled) && d.now() - started < waitMs) {
        await d.sleep(POLL_MS);
        settled =
          (await d.getOperation(op.id, wallet).catch(() => null)) ?? settled;
      }
      const signature = signatureOf(settled);
      if (!operationSettled(settled)) {
        await record("Zap Out ainda em andamento", "warning", {
          operation: op.id,
          signature,
        });
        return {
          ok: false,
          pending: true,
          ruleEnded,
          ...(lockedByOther ? { lockedByOther: true as const } : {}),
          operation: op.id,
          ...(signature ? { signature } : {}),
          message:
            "O Zap Out ainda está em andamento. Não reenvie: acompanhe em Operações.",
        };
      }
      if (
        settled.status !== "completed" ||
        settled.zapOut?.state === "paused"
      ) {
        const reason =
          settled.zapOut?.state === "paused"
            ? settled.zapOut.message
            : settled.steps.find((step) => step.error)?.error ||
              settled.recovery?.message ||
              settled.status;
        await record("Zap Out não concluiu", "warning", {
          operation: op.id,
          signature,
          reason: text(reason),
        });
        return {
          ok: false,
          ruleEnded,
          ...(lockedByOther ? { lockedByOther: true as const } : {}),
          operation: op.id,
          ...(signature ? { signature } : {}),
          message:
            `O Zap Out não concluiu: ${sweepRefusal(text(reason)) ?? text(reason)}. ${ruleEnded ? "A regra já foi encerrada; nada foi reaberto." : ""}`.trim(),
        };
      }
      const usdc = dollar
        ? await d.receivedUsdc?.(settled).catch(() => undefined)
        : undefined;
      const sol = dollar ? undefined : d.received(settled);
      await record("posição fechada com Zap Out", "info", {
        operation: op.id,
        signature,
        ...(dollar ? { usdcReceived: usdc } : { solReceived: sol }),
      });
      return {
        ok: true,
        ruleEnded,
        operation: op.id,
        ...(signature ? { signature } : {}),
        ...(sol !== undefined ? { solReceived: sol } : {}),
        ...(usdc !== undefined ? { usdcReceived: usdc } : {}),
        ...(lockedByOther ? { lockedByOther: true as const } : {}),
        message: `Posição fechada com Zap Out.${lockedByOther ? ` ${EXIT_TOKEN_LOCKED_NOTE}` : ""}`,
      };
    } catch (error) {
      const message = text(error);
      let landed = false;
      if (planned) {
        await d.cancel(planned.id, wallet).catch(() => undefined);
        const after = await d
          .getOperation(planned.id, wallet)
          .catch(() => undefined);
        landed =
          after === undefined ||
          (!!after && (!!signatureOf(after) || after.status === "executing"));
      }
      const why = sweepInterrupted(error) ?? sweepRefusal(message) ?? message;
      await record(`falhou: ${why}`, "warning", {
        ...(planned ? { operation: planned.id } : {}),
      });
      return {
        ok: false,
        ruleEnded,
        ...(lockedByOther ? { lockedByOther: true as const } : {}),
        ...(planned ? { operation: planned.id } : {}),
        ...(landed ? { pending: true as const } : {}),
        message: landed
          ? `Falha com o fechamento possivelmente em andamento (${why}). Não reenvie: confira em Operações.`
          : `Posição não fechada: ${why}.${ruleEnded ? " A regra Auto Grid já foi encerrada e a posição segue aberta sem regra; nada foi reaberto." : ""}`,
      };
    } finally {
      inFlight.delete(position);
    }
  }
  return { exit };
}

let shared: ReturnType<typeof createExitPosition> | undefined;
export async function handleExitPosition(
  raw: unknown,
  make: () => Promise<ReturnType<typeof createExitPosition>>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = parseExitPositionBody(raw);
  if (!parsed.ok)
    return { status: 400, body: { ok: false, message: parsed.message } };
  shared ??= await make();
  const result = await shared.exit(parsed.request);
  return {
    status: result.ok ? 200 : result.pending ? 202 : 409,
    body: { ...result },
  };
}
