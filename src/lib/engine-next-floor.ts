import Decimal from "decimal.js";
import type { AuditInput } from "./audit-model";
import { openingRefusedByPrice } from "./opening-reanchor";
import { openingTolerance } from "./opening-tolerance";
import { openingSequential } from "./opening-parameters";
import { operationSettled } from "./telegram-format";
import { sweepInterrupted, sweepRefusal } from "./wallet-sweep";
import { usdcSolReserveLamports } from "./usdc-limits";
import { dualSolAfterPlanProblem } from "./engine-open-dual";
import { splitLadderMissingLamports } from "./engine-split-ladder";
import { beforeAfter, type BeforeAfter } from "./before-after";
import { reshapeBlockAmounts } from "./reshape-blocks";
import {
  ladderBin,
  ladderPriceSpan,
  solOf,
  splitLadderSolSide,
} from "./split-ladder-model";
import { binPrice } from "./math";
import { operationNeverSigned, operationTerminal } from "./operation-state";
import { reshapeEpisodeOpen } from "./reshape-episode-view";
import { floorPlan, floorRamp, type FloorPlan } from "./next-floor";
import type { Operation, OperationInput, Position } from "./types";

/** The engine side of "próximo andar" (next-floor.ts): what the owner sees
 * before opening (the floor, its SOL, the wallet's SOL) and the opening
 * itself, through the vault's own plan and execution (the same review,
 * signing policy and guards as any opening). Opened from the panel's card
 * and from the Telegram card. The floor is read again at the opening and
 * must be the one the owner saw. Dependencies are injected so tests run
 * offline. */

export const NEXT_FLOOR_ACTOR = "proximo-andar";
export const NEXT_FLOOR_WAIT_MS = 240_000;
/** The SOL the opening asks may differ this much from what the owner saw
 * (the source's liquidity rounding as swaps go through it). */
const SEEN_TOLERANCE = new Decimal("0.01");
const POLL_MS = 2_000;

export type NextFloorDependencies = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  stopping?: () => boolean;
  vault: () => { wallet: string; grant: string } | null;
  settings: () => Promise<{
    slippageBps: number;
    priorityFeeLamports: number;
    depositMinBins: boolean;
  } | null>;
  /** The wallet's position read from the chain now (its bins, its pool
   * with the price), or null when the wallet has no such position. */
  position: (wallet: string, address: string) => Promise<Position | null>;
  /** The ranges of the wallet's positions in `pool`, read now. */
  poolPositions: (
    wallet: string,
    pool: string,
  ) => Promise<{ address: string; minBin: number; maxBin: number }[]>;
  /** The position is a part of a ladder (it has its own next part). */
  ladderPart: (wallet: string, address: string) => Promise<boolean>;
  /** The wallet's operations in the store, in any state: they outlive the
   * engine's memory (a floor opening still landing, a Reshape of the
   * source). */
  operations: (wallet: string) => Promise<Operation[]>;
  /** The automation that runs the position, if any: an Auto Grid (its own
   * rebuilds move the range) or an Auto Grid dual. The panel and Telegram
   * do not offer the floor on them; this is the engine's own refusal (a
   * stale screen, a hand-made request). */
  automation: (
    wallet: string,
    address: string,
  ) => Promise<"autoGrid" | "dual" | null>;
  /** The wallet's SOL, in lamports. */
  lamports: (wallet: string) => Promise<number>;
  plan: (
    input: OperationInput,
    wallet: string,
    grant: string,
    requestKey: string,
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
  audit: (entry: AuditInput) => Promise<unknown>;
  log: (message: string) => void;
  id: () => string;
};

/** The position as it is and the floor under it, bin by bin in the token's
 * price: the ramp going on is what the owner checks. */
function floorDrawing(
  position: Position,
  plan: FloorPlan,
  active: number,
  side: { solSide: "x" | undefined },
): BeforeAfter | undefined {
  const solX = side.solSide === "x";
  const held = (x: string | bigint, y: string | bigint) => ({
    quote: BigInt(solX ? x : y),
    token: BigInt(solX ? y : x),
  });
  try {
    return beforeAfter({
      bins: [
        ...(position.bins ?? []).map((bin) => ({
          bin: ladderBin(side, bin.id),
          before: held(bin.amountX ?? "0", bin.amountY ?? "0"),
        })),
        ...[
          ...reshapeBlockAmounts(
            plan.target,
            plan.range,
            active,
            position.pool.binStep,
          ),
        ].map(([bin, amount]) => ({
          bin: ladderBin(side, bin),
          after: held(amount.x, amount.y),
        })),
      ],
      active: ladderBin(side, active),
      binStep: position.pool.binStep,
    });
  } catch {
    // The drawing is only the drawing: the plan and its texts stand.
    return undefined;
  }
}

/** What the owner sees before opening a floor. */
export type NextFloorPreview = {
  source: string;
  pool: string;
  poolName: string;
  /** The floor's bins and the source's (the default). */
  width: number;
  sourceWidth: number;
  range: { minBin: number; maxBin: number };
  /** The token's price in SOL over the floor, low to high. */
  minPrice: number;
  maxPrice: number;
  /** The SOL it deposits (plain decimal) and in lamports. */
  sol: string;
  lamports: string;
  /** The SOL of its first bin (the top) and of its deepest one. */
  firstBinSol: string;
  lastBinSol: string;
  shape: "bidask" | "spot";
  /** The price is already below the source: the floor starts under it. */
  belowPrice: boolean;
  activeBin: number;
  balanceSol: string;
  /** Not enough SOL (with the fee reserve): how much is missing. */
  missingSol?: string;
  /** This position's bins and the floor's under them, for the drawing. */
  drawing?: BeforeAfter;
};

export type NextFloorResult = {
  ok: boolean;
  message: string;
  preview?: NextFloorPreview;
  operation?: string;
  position?: string;
  signature?: string;
  /** Something may have been sent: do not repeat before checking. */
  pending?: boolean;
  missingSol?: string;
};

/** What the owner saw: the opening goes only if the floor read again is the
 * same range and about the same SOL. */
export type NextFloorSeen = {
  minBin: number;
  maxBin: number;
  lamports: string;
};

const signatureOf = (op: Operation) =>
  [...op.steps].reverse().find((step) => step.signature)?.signature;
const text = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const units = (lamports: bigint | number) =>
  new Decimal(lamports.toString()).div(1e9).toDecimalPlaces(4).toString();

/** Why the floor read now is not the one the owner saw (pt-BR), or
 * undefined. Pure. */
export function nextFloorSeenProblem(
  seen: NextFloorSeen,
  now: Pick<FloorPlan, "range" | "lamports">,
): string | undefined {
  if (!/^\d{1,30}$/.test(seen.lamports))
    return "Prévia do andar inválida. Veja de novo.";
  const before = new Decimal(seen.lamports);
  const after = new Decimal(now.lamports.toString());
  if (
    seen.minBin !== now.range.minBin ||
    seen.maxBin !== now.range.maxBin ||
    after.minus(before).abs().gt(before.mul(SEEN_TOLERANCE))
  )
    return `O andar mudou desde a prévia: agora pede ${units(now.lamports)} SOL nos bins ${now.range.minBin} a ${now.range.maxBin} (a prévia mostrou ${units(BigInt(seen.lamports))} SOL nos bins ${seen.minBin} a ${seen.maxBin}). Nada foi aberto; veja de novo.`;
  return undefined;
}

export function createNextFloor(d: NextFloorDependencies) {
  const record = (
    wallet: string,
    message: string,
    level: AuditInput["level"],
    data: Record<string, unknown>,
  ) => {
    d.log(`[${NEXT_FLOOR_ACTOR}] ${message}`);
    return d
      .audit({
        wallet,
        category: "system",
        level,
        message: `${NEXT_FLOOR_ACTOR}: ${message}`,
        data: { actor: NEXT_FLOOR_ACTOR, ...data },
      })
      .catch(() => undefined);
  };
  const ready = () => {
    if (d.stopping?.()) return { problem: "O engine está encerrando." };
    const vault = d.vault();
    if (!vault)
      return { problem: "Cofre travado: destrave antes de abrir o andar." };
    return { vault };
  };

  /** The floor of `width` bins (the source's width when absent) under the
   * wallet's position `source`, read now. */
  async function draw(
    wallet: string,
    source: string,
    width: number | undefined,
  ): Promise<
    | { problem: string }
    | { position: Position; plan: FloorPlan; preview: NextFloorPreview }
  > {
    let position: Position | null;
    try {
      position = await d.position(wallet, source);
    } catch (error) {
      return { problem: `Não consegui ler a posição: ${text(error)}.` };
    }
    if (!position) return { problem: "Posição não encontrada nesta carteira." };
    const pool = position.pool;
    const solSide = splitLadderSolSide(pool);
    if (solSide === null)
      return {
        problem:
          "O próximo andar exige uma pool com SOL (TOKEN-SOL ou SOL-TOKEN).",
      };
    if (await d.ladderPart(wallet, source))
      return {
        problem:
          "Esta posição é parte de uma escada: a próxima parte se abre pelo card da escada.",
      };
    let automation: "autoGrid" | "dual" | null;
    let operations: Operation[];
    try {
      [automation, operations] = await Promise.all([
        d.automation(wallet, source),
        d.operations(wallet),
      ]);
    } catch (error) {
      return {
        problem: `Não consegui ler as regras e operações da carteira: ${text(error)}.`,
      };
    }
    if (automation)
      return {
        problem: `Esta posição está no ${automation === "dual" ? "Auto Grid dual" : "Auto Grid"}, que refaz a faixa sozinho: o próximo andar é só para posições normais.`,
      };
    const now = d.now();
    /** Still holding: not ended, and not a plan never signed older than the
     * wait (an engine stopped between plan and send holds nothing). */
    const holds = (op: Operation) =>
      !operationTerminal(op) &&
      !(
        op.status === "review" &&
        operationNeverSigned(op) &&
        now - Date.parse(op.createdAt) > NEXT_FLOOR_WAIT_MS
      );
    // The source's own bins still changing (a Reshape, a redistribution in
    // blocks, paused half-way or running, a Zap Out): the ramp read now
    // would be a half-built one.
    const busy = operations.find(
      (op) =>
        op.input.position === source && (reshapeEpisodeOpen(op) || holds(op)),
    );
    if (busy)
      return {
        problem: `Esta posição tem uma operação em andamento (${busy.id}): termine, retome ou cancele ela antes de abrir o andar, para a forma ser lida inteira.`,
      };
    if (!position.bins?.length)
      return {
        problem:
          "Não consegui ler a liquidez por bin da posição. Tente de novo.",
      };
    const side = { solSide };
    const ramp = floorRamp(position.bins, pool.binStep, side);
    if (typeof ramp === "string") return { problem: ramp };
    const active = Number(position.activeId);
    const sourceWidth = position.maxBin - position.minBin + 1;
    const plan = floorPlan(
      ramp,
      { minBin: position.minBin, maxBin: position.maxBin },
      active,
      width ?? sourceWidth,
      pool.binStep,
      side,
    );
    if (typeof plan === "string") return { problem: plan };
    // A floor opening still running in these bins (a repeat after "Não
    // repita", another position's floor in the same bins, an engine restart
    // mid-opening): its position may not be on chain yet, so the bins look
    // free.
    const running = operations.find(
      (op) =>
        !!op.input.nextFloor &&
        op.input.action === "open" &&
        op.input.pool === pool.address &&
        holds(op) &&
        (op.input.minBin ?? Infinity) <= plan.range.maxBin &&
        (op.input.maxBin ?? -Infinity) >= plan.range.minBin,
    );
    if (running)
      return {
        problem: `Já há um andar sendo aberto nesses bins (bins ${running.input.minBin} a ${running.input.maxBin}, operação ${running.id}). Aguarde ele terminar e atualize antes de abrir outro.`,
      };
    const others = await d.poolPositions(wallet, pool.address);
    const clash = others.find(
      (other) =>
        other.address !== source &&
        other.minBin <= plan.range.maxBin &&
        other.maxBin >= plan.range.minBin,
    );
    if (clash)
      return {
        problem: `Você já tem uma posição nesses bins (${clash.minBin} a ${clash.maxBin}): o andar já foi aberto? Para seguir descendo, use o Próximo andar da posição de baixo.`,
      };
    const balance = await d.lamports(wallet).catch(() => undefined);
    if (balance === undefined)
      return {
        problem: "Não consegui ler o saldo de SOL da carteira. Tente de novo.",
      };
    const missing = splitLadderMissingLamports(balance, plan.lamports);
    const drawing = floorDrawing(position, plan, active, side);
    const [minPrice, maxPrice] = ladderPriceSpan(side, plan.range, (bin) =>
      binPrice(bin, pool.binStep, pool.x.decimals, pool.y.decimals),
    );
    return {
      position,
      plan,
      preview: {
        source,
        pool: pool.address,
        poolName: pool.name,
        width: plan.range.maxBin - plan.range.minBin + 1,
        sourceWidth,
        range: plan.range,
        minPrice,
        maxPrice,
        sol: solOf(plan.lamports),
        lamports: plan.lamports.toString(),
        firstBinSol: solOf(plan.firstBin),
        lastBinSol: solOf(plan.lastBin),
        shape: ramp.slope > 0n ? "bidask" : "spot",
        belowPrice: plan.belowPrice,
        activeBin: active,
        balanceSol: solOf(BigInt(Math.max(0, Math.floor(balance)))),
        ...(missing !== undefined ? { missingSol: solOf(missing) } : {}),
        ...(drawing ? { drawing } : {}),
      },
    };
  }

  /** What opening the floor under `source` would do now. */
  async function preview(request: {
    source: string;
    width?: number;
  }): Promise<NextFloorResult> {
    const gate = ready();
    if (!gate.vault) return { ok: false, message: gate.problem! };
    const drawn = await draw(gate.vault.wallet, request.source, request.width);
    if ("problem" in drawn) return { ok: false, message: drawn.problem };
    return { ok: true, message: "", preview: drawn.preview };
  }

  const busy = new Set<string>();
  /** Opens the floor the owner saw (`seen`) under `source`. */
  async function open(
    request: { source: string; width: number; seen: NextFloorSeen },
    options: { waitMs?: number } = {},
  ): Promise<NextFloorResult> {
    const gate = ready();
    if (!gate.vault) return { ok: false, message: gate.problem! };
    const { wallet, grant } = gate.vault;
    const key = `${wallet}:${request.source}`;
    if (busy.has(key))
      return {
        ok: false,
        message: "O andar desta posição já está sendo aberto. Aguarde.",
      };
    busy.add(key);
    try {
      return await openNow(wallet, grant, request, options.waitMs);
    } finally {
      busy.delete(key);
    }
  }

  async function openNow(
    wallet: string,
    grant: string,
    request: { source: string; width: number; seen: NextFloorSeen },
    waitMs = NEXT_FLOOR_WAIT_MS,
  ): Promise<NextFloorResult> {
    const refuse = (
      message: string,
      extra: Partial<NextFloorResult> = {},
    ): NextFloorResult => ({ ok: false, ...extra, message });
    const prefs = await d.settings();
    if (!prefs)
      return refuse("Ajustes (tolerância e taxa de prioridade) indisponíveis.");
    const drawn = await draw(wallet, request.source, request.width);
    if ("problem" in drawn) return refuse(`${drawn.problem} Nada foi aberto.`);
    const { position, plan, preview } = drawn;
    const changed = nextFloorSeenProblem(request.seen, plan);
    if (changed) return refuse(changed, { preview });
    if (preview.missingSol !== undefined)
      return refuse(
        `Falta SOL para o andar: ele pede ${units(plan.lamports)} SOL e a carteira precisa manter ${units(usdcSolReserveLamports)} SOL para taxas; há ${preview.balanceSol} SOL. Faltam ${preview.missingSol} SOL. Nada foi aberto.`,
        { missingSol: preview.missingSol, preview },
      );
    const pool = position.pool;
    const solX = splitLadderSolSide(pool) === "x";
    const amountSol = solOf(plan.lamports);
    const width = plan.range.maxBin - plan.range.minBin + 1;
    const input: OperationInput = {
      action: "open",
      pool: pool.address,
      strategy: preview.shape,
      minBin: plan.range.minBin,
      maxBin: plan.range.maxBin,
      amountX: solX ? amountSol : "0",
      amountY: solX ? "0" : amountSol,
      openingMode: openingSequential(width) ? "sequential" : "parallel",
      nextFloor: {
        source: request.source,
        target: plan.target,
        ...(solX ? { solSide: "x" as const } : {}),
      },
      slippageBps: openingTolerance(prefs.slippageBps, pool.binStep, {
        floor: prefs.depositMinBins,
      }).bps,
      priorityFeeLamports: prefs.priorityFeeLamports,
    };
    let planned: Operation | undefined;
    try {
      planned = await d.plan(
        input,
        wallet,
        grant,
        `engine-next-floor-${request.source}-${d.id()}`,
      );
      const op = planned;
      // The SOL again now that the plan says what the opening costs (the
      // rent of its accounts, the fees, the tips), read afresh.
      const fresh = await d.lamports(wallet).catch(() => undefined);
      const reserve =
        fresh === undefined
          ? "Não consegui conferir o saldo de SOL depois do plano. Nada foi aberto; tente de novo."
          : dualSolAfterPlanProblem("SOL", op, amountSol, fresh / 1e9);
      if (reserve) {
        await d.cancel(op.id, wallet).catch(() => undefined);
        planned = undefined;
        return refuse(reserve);
      }
      if (d.stopping?.()) {
        await d.cancel(op.id, wallet).catch(() => undefined);
        planned = undefined;
        return refuse("O engine está encerrando. Nada foi aberto.");
      }
      await record(wallet, "andar planejado", "info", {
        source: request.source,
        operation: op.id,
        position: op.input.position,
        amountSol,
        minBin: input.minBin,
        maxBin: input.maxBin,
      });
      let settled = await d.execute(op.id, wallet, grant, d.reviewHash(op));
      const started = d.now();
      while (
        !operationSettled(settled) &&
        !openingRefusedByPrice(settled) &&
        d.now() - started < waitMs
      ) {
        await d.sleep(POLL_MS);
        settled =
          (await d.getOperation(op.id, wallet).catch(() => null)) ?? settled;
      }
      const signature = signatureOf(settled);
      const opened = settled.input.position;
      const common = {
        operation: op.id,
        ...(opened ? { position: opened } : {}),
        ...(signature ? { signature } : {}),
      };
      if (!operationSettled(settled) && !openingRefusedByPrice(settled)) {
        await record(wallet, "andar ainda em andamento", "warning", common);
        return refuse(
          "A abertura do andar ainda está em andamento. Não repita: acompanhe em Operações.",
          { pending: true, ...common },
        );
      }
      if (settled.status !== "completed") {
        const reason = openingRefusedByPrice(settled)
          ? "o preço andou além da tolerância antes do envio"
          : settled.steps.find((step) => step.error)?.error ||
            settled.recovery?.message ||
            settled.status;
        await record(wallet, "andar não abriu", "warning", {
          ...common,
          reason: text(reason),
        });
        return refuse(
          `O andar não abriu: ${sweepRefusal(text(reason)) ?? text(reason)}.${signature ? " Confira em Operações antes de repetir: algo pode ter sido enviado." : ""}`,
          { ...common, ...(signature ? { pending: true as const } : {}) },
        );
      }
      await record(wallet, "andar aberto", "info", {
        source: request.source,
        ...common,
      });
      return {
        ok: true,
        ...common,
        message: `Próximo andar aberto em ${pool.name}: ${amountSol} SOL em ${width} bins (${input.minBin} a ${input.maxBin}), continuando a ${preview.shape === "bidask" ? "rampa" : "reta"} da posição de cima.`,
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
          // Unreadable or missing: something may still land.
          after == null || !!signatureOf(after) || after.status === "executing";
      }
      const why = sweepInterrupted(error) ?? sweepRefusal(message) ?? message;
      await record(wallet, `andar falhou: ${why}`, "warning", {
        source: request.source,
        ...(planned ? { operation: planned.id } : {}),
      });
      return landed
        ? refuse(
            `Falha com a abertura do andar possivelmente em andamento (${why}). Não repita: confira em Operações.`,
            { pending: true, ...(planned ? { operation: planned.id } : {}) },
          )
        : refuse(`Andar não aberto: ${why}. Nada foi assinado.`, {
            ...(planned ? { operation: planned.id } : {}),
          });
    }
  }

  return { preview, open };
}
