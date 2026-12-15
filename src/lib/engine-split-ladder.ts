import Decimal from "decimal.js";
import type { AuditInput } from "./audit-model";
import { openingRefusedByPrice } from "./opening-reanchor";
import { openingTolerance } from "./opening-tolerance";
import { operationSettled } from "./telegram-format";
import { sweepInterrupted, sweepRefusal } from "./wallet-sweep";
import { usdcSolReserveLamports } from "./usdc-limits";
import { dualSolAfterPlanProblem } from "./engine-open-dual";
import { openingSequential } from "./opening-parameters";
import { SOL_MINT } from "./quote";
import { splitLadderPartGone } from "./split-ladder-model";
import {
  solOf,
  splitLadderLayout,
  splitLadderPartOpening,
  splitLadderSettingsProblem,
  type SplitLadderPart,
  type SplitLadderRule,
  type SplitLadderSettings,
} from "./split-ladder-policy";
import type { Operation, OperationInput, Pool } from "./types";

/** The engine side of the ladder (split-ladder-policy.ts): drawing it and
 * opening one of its parts. Every opening goes through the vault's own plan
 * and execution (the same review, policy and guards as any opening); the
 * ladder only adds its range, its deposit and its own lock (one operation of
 * a ladder at a time, its `pendingOperation`). Dependencies are injected so
 * tests run offline. */

export const SPLIT_LADDER_ACTOR = "escada";
export const SPLIT_LADDER_WAIT_MS = 240_000;
const POLL_MS = 2_000;

export type SplitLadderDependencies = {
  /** The network the ladders of this engine belong to. */
  network: string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  vault: () => { wallet: string; grant: string } | null;
  stopping?: () => boolean;
  settings: () => Promise<{
    slippageBps: number;
    priorityFeeLamports: number;
    depositMinBins: boolean;
  } | null>;
  poolInfo: (address: string) => Promise<Pool>;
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
  ladders: {
    get: (wallet: string, id: string) => Promise<SplitLadderRule | null>;
    put: (rule: SplitLadderRule) => Promise<unknown>;
    replace: (
      before: SplitLadderRule,
      patch: Partial<SplitLadderRule>,
    ) => Promise<SplitLadderRule | null>;
    remove: (rule: SplitLadderRule) => Promise<unknown>;
  };
  audit: (entry: AuditInput) => Promise<unknown>;
  log: (message: string) => void;
  id: () => string;
};

export type SplitLadderResult = {
  ok: boolean;
  message: string;
  ladder?: SplitLadderRule;
  operation?: string;
  position?: string;
  signature?: string;
  /** Something may have been sent: do not repeat before checking. */
  pending?: boolean;
  /** Not enough SOL: how much is missing, in SOL. */
  missingSol?: string;
};

const signatureOf = (op: Operation) =>
  [...op.steps].reverse().find((step) => step.signature)?.signature;
const text = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const units = (lamports: bigint | number) =>
  new Decimal(lamports.toString()).div(1e9).toDecimalPlaces(4).toString();

/** The ladder with part `index` patched. Pure. */
export function withPart(
  rule: SplitLadderRule,
  index: number,
  patch: Partial<SplitLadderPart>,
): SplitLadderPart[] {
  return rule.parts.map((part) =>
    part.index === index ? { ...part, ...patch } : part,
  );
}

/** Why part `index` cannot be opened now (pt-BR), or undefined: the ladder
 * is running and free, the part is the next one (the parts open in order,
 * each right below the one opened before it) and still waiting. With the
 * price (`active`), a waiting part above it that the price already went
 * through whole does not hold it (it can no longer open). Pure. */
export function splitLadderPartProblem(
  rule: SplitLadderRule,
  index: number,
  active?: number,
): string | undefined {
  if (rule.state === "ended") return "Esta escada foi encerrada.";
  if (rule.state === "paused")
    return "Esta escada está pausada: retome antes de abrir uma parte.";
  if (rule.ending) return "A escada está sendo encerrada.";
  if (rule.rebuilding)
    return "A escada está sendo remontada abaixo do preço: aguarde terminar.";
  if (rule.pendingOperation)
    return "Esta escada já tem uma operação em andamento. Aguarde ela terminar.";
  const part = rule.parts.find((p) => p.index === index);
  if (!part) return "Essa parte não existe nesta escada.";
  if (part.state !== "waiting")
    return `A parte ${index + 1} já foi aberta${part.state === "closed" ? " e fechada" : ""}.`;
  const above = rule.parts.find((p) => p.index === index - 1);
  if (
    above &&
    above.state === "waiting" &&
    !(active !== undefined && splitLadderPartGone(rule, above, active))
  )
    return `Abra antes a parte ${index}: as partes entram em ordem, de cima para baixo.`;
  return undefined;
}

/** The wallet keeps the fee reserve after the deposit (taxes and rent).
 * Returns how much is missing, in lamports, or undefined. Pure. */
export function splitLadderMissingLamports(
  balance: number,
  deposit: bigint,
): bigint | undefined {
  const need = deposit + BigInt(usdcSolReserveLamports);
  const have = BigInt(Math.max(0, Math.floor(balance)));
  return have >= need ? undefined : need - have;
}

export function createSplitLadder(d: SplitLadderDependencies) {
  const record = (
    wallet: string,
    message: string,
    level: AuditInput["level"],
    data: Record<string, unknown>,
  ) => {
    d.log(`[${SPLIT_LADDER_ACTOR}] ${message}`);
    return d
      .audit({
        wallet,
        category: "system",
        level,
        message: `${SPLIT_LADDER_ACTOR}: ${message}`,
        data: { actor: SPLIT_LADDER_ACTOR, ...data },
      })
      .catch(() => undefined);
  };

  /** Opens part `index` of `rule` (already checked free) at the price read
   * now. The ladder holds the operation as its lock from the plan on; the
   * lock is released when the opening settles, or right away when nothing
   * was signed. */
  async function openPartOf(
    rule: SplitLadderRule,
    index: number,
    vault: { wallet: string; grant: string },
    waitMs: number,
  ): Promise<SplitLadderResult> {
    const { wallet, grant } = vault;
    const refuse = (
      message: string,
      extra: Partial<SplitLadderResult> = {},
    ): SplitLadderResult => ({ ok: false, ladder: rule, ...extra, message });
    const prefs = await d.settings();
    if (!prefs)
      return refuse("Ajustes (tolerância e taxa de prioridade) indisponíveis.");
    let pool: Pool;
    try {
      pool = await d.poolInfo(rule.pool);
    } catch (error) {
      return refuse(
        `Não consegui ler a pool: ${text(error)}. Nada foi aberto.`,
      );
    }
    const part = rule.parts.find((p) => p.index === index)!;
    const active = Number(pool.activeId);
    if (!Number.isSafeInteger(active))
      return refuse("Não consegui ler o preço atual da pool. Nada foi aberto.");
    const opening = splitLadderPartOpening(rule, part, active, pool.binStep);
    if (!opening)
      return refuse(
        `O preço já passou da parte ${index + 1}: não sobrou nenhum bin dela abaixo do preço. Nada foi aberto.`,
      );
    const balance = await d.lamports(wallet).catch(() => undefined);
    if (balance === undefined)
      return refuse(
        "Não consegui ler o saldo de SOL da carteira. Nada foi aberto; tente de novo.",
      );
    const missing = splitLadderMissingLamports(balance, opening.lamports);
    if (missing !== undefined)
      return refuse(
        `Falta SOL para a parte ${index + 1}: ela pede ${units(opening.lamports)} SOL e a carteira precisa manter ${units(usdcSolReserveLamports)} SOL para taxas; há ${units(balance)} SOL. Faltam ${units(missing)} SOL. Nada foi aberto.`,
        { missingSol: solOf(missing) },
      );
    const amountSol = solOf(opening.lamports);
    const solX = rule.solSide === "x";
    const width = opening.window.maxBin - opening.window.minBin + 1;
    const input: OperationInput = {
      action: "open",
      pool: rule.pool,
      strategy: rule.settings.shape,
      minBin: opening.window.minBin,
      maxBin: opening.window.maxBin,
      amountX: solX ? amountSol : "0",
      amountY: solX ? "0" : amountSol,
      openingMode: openingSequential(width) ? "sequential" : "parallel",
      splitLadderPart: {
        ladderId: rule.id,
        part: index,
        target: rule.target,
        ...(solX ? { solSide: "x" as const } : {}),
      },
      slippageBps: openingTolerance(prefs.slippageBps, pool.binStep, {
        floor: prefs.depositMinBins,
      }).bps,
      priorityFeeLamports: prefs.priorityFeeLamports,
    };
    let planned: Operation | undefined;
    let locked: SplitLadderRule | undefined;
    const release = async (patch: Partial<SplitLadderPart>) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await d.ladders.get(wallet, rule.id);
        if (!current || current.pendingOperation !== planned?.id)
          return current;
        const next = await d.ladders.replace(current, {
          pendingOperation: undefined,
          parts: withPart(current, index, patch),
        });
        if (next) return next;
      }
      return undefined;
    };
    try {
      planned = await d.plan(
        input,
        wallet,
        grant,
        `engine-split-ladder-${rule.id}-${index}-${d.id()}`,
      );
      const op = planned;
      const drop = async (message: string) => {
        await d.cancel(op.id, wallet).catch(() => undefined);
        const after = await release({
          state: "waiting",
          operation: undefined,
          position: undefined,
        });
        planned = undefined;
        return refuse(message, after ? { ladder: after } : {});
      };
      // The SOL reserve again now that the plan says what the opening costs
      // (the rent of its accounts, the fees, the tips), read afresh.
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
      // The ladder's lock: written before anything is signed, or nothing is.
      locked =
        (await d.ladders.replace(rule, {
          pendingOperation: op.id,
          parts: withPart(rule, index, {
            state: "opening",
            operation: op.id,
            position: op.input.position,
          }),
        })) ?? undefined;
      if (!locked) {
        await d.cancel(op.id, wallet).catch(() => undefined);
        planned = undefined;
        return refuse(
          "A escada mudou enquanto a abertura era preparada. Nada foi aberto; tente de novo.",
        );
      }
      if (d.stopping?.()) return await drop("O engine está encerrando.");
      await record(wallet, `parte ${index + 1} planejada`, "info", {
        ladder: rule.id,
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
      const position = settled.input.position;
      const common = {
        operation: op.id,
        ...(position ? { position } : {}),
        ...(signature ? { signature } : {}),
      };
      if (!operationSettled(settled) && !openingRefusedByPrice(settled)) {
        // Still running: the lock stays (the ladder's watch settles it).
        await record(
          wallet,
          `parte ${index + 1} ainda em andamento`,
          "warning",
          {
            ladder: rule.id,
            ...common,
          },
        );
        return refuse(
          `A abertura da parte ${index + 1} ainda está em andamento. Não repita: acompanhe em Operações.`,
          { pending: true, ladder: locked, ...common },
        );
      }
      if (settled.status !== "completed") {
        const reason = openingRefusedByPrice(settled)
          ? "o preço andou além da tolerância antes do envio"
          : settled.steps.find((step) => step.error)?.error ||
            settled.recovery?.message ||
            settled.status;
        // Something signed may still have landed: the part stays "opening"
        // under the lock until the watch reads the position.
        const after = signature
          ? locked
          : await release({
              state: "waiting",
              operation: undefined,
              position: undefined,
            });
        await record(wallet, `parte ${index + 1} não abriu`, "warning", {
          ladder: rule.id,
          ...common,
          reason: text(reason),
        });
        return refuse(
          `A parte ${index + 1} não abriu: ${sweepRefusal(text(reason)) ?? text(reason)}.${signature ? " Confira em Operações antes de repetir: algo pode ter sido enviado." : ""}`,
          {
            ...common,
            ...(after ? { ladder: after } : {}),
            ...(signature ? { pending: true as const } : {}),
          },
        );
      }
      const after = await release({ state: "open" });
      await record(wallet, `parte ${index + 1} aberta`, "info", {
        ladder: rule.id,
        ...common,
      });
      return {
        ok: true,
        ...common,
        ...(after ? { ladder: after } : {}),
        message: `Parte ${index + 1} da escada aberta em ${pool.name}: ${amountSol} SOL, bins ${input.minBin} a ${input.maxBin}${opening.cut ? " (só os bins abaixo do preço: o preço já tinha entrado nela)" : ""}.`,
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
        if (!landed && locked)
          await release({
            state: "waiting",
            operation: undefined,
            position: undefined,
          }).catch(() => undefined);
      }
      const why = sweepInterrupted(error) ?? sweepRefusal(message) ?? message;
      await record(wallet, `parte ${index + 1} falhou: ${why}`, "warning", {
        ladder: rule.id,
        ...(planned ? { operation: planned.id } : {}),
      });
      return landed
        ? refuse(
            `Falha com a abertura da parte ${index + 1} possivelmente em andamento (${why}). Não repita: confira em Operações.`,
            { pending: true, ...(planned ? { operation: planned.id } : {}) },
          )
        : refuse(`Parte ${index + 1} não aberta: ${why}. Nada foi assinado.`, {
            ...(planned ? { operation: planned.id } : {}),
          });
    }
  }

  let busy = false;
  const exclusive = async (
    run: () => Promise<SplitLadderResult>,
  ): Promise<SplitLadderResult> => {
    if (busy)
      return {
        ok: false,
        message: "Já há uma abertura da escada em andamento neste engine.",
      };
    busy = true;
    try {
      return await run();
    } finally {
      busy = false;
    }
  };
  const ready = () => {
    if (d.stopping?.()) return { problem: "O engine está encerrando." };
    const vault = d.vault();
    if (!vault) return { problem: "Cofre travado: destrave antes de abrir." };
    return { vault };
  };

  /** Draws a ladder at the price read now and opens its first part. A
   * first part that does not open leaves no ladder behind (unless something
   * may have been sent). */
  async function create(
    request: { pool: string; settings: SplitLadderSettings },
    options: { waitMs?: number } = {},
  ): Promise<SplitLadderResult> {
    return exclusive(async () => {
      const gate = ready();
      if (!gate.vault) return { ok: false, message: gate.problem! };
      const { wallet } = gate.vault;
      let pool: Pool;
      try {
        pool = await d.poolInfo(request.pool);
      } catch (error) {
        return {
          ok: false,
          message: `Não consegui ler a pool: ${text(error)}. Nada foi aberto.`,
        };
      }
      const solSide =
        pool.y.mint === SOL_MINT
          ? undefined
          : pool.x.mint === SOL_MINT
            ? ("x" as const)
            : null;
      if (solSide === null)
        return {
          ok: false,
          message:
            "A escada exige uma pool com SOL (TOKEN-SOL ou SOL-TOKEN). Nada foi aberto.",
        };
      const problem = splitLadderSettingsProblem(
        request.settings,
        pool.binStep,
      );
      if (problem) return { ok: false, message: `${problem} Nada foi aberto.` };
      let layout: ReturnType<typeof splitLadderLayout>;
      try {
        layout = splitLadderLayout(
          request.settings,
          pool.binStep,
          Number(pool.activeId),
          solSide,
        );
      } catch (error) {
        return { ok: false, message: `${text(error)} Nada foi aberto.` };
      }
      const at = new Date(d.now()).toISOString();
      const rule: SplitLadderRule = {
        id: `${wallet}:ladder:${d.id()}`,
        wallet,
        network: d.network,
        pool: pool.address,
        settings: request.settings,
        target: layout.target,
        range: layout.range,
        parts: layout.parts,
        ...(solSide ? { solSide } : {}),
        state: "active",
        createdAt: at,
        updatedAt: at,
      };
      await d.ladders.put(rule);
      await record(wallet, `escada criada em ${pool.name}`, "info", {
        ladder: rule.id,
        pool: pool.address,
        settings: request.settings,
        parts: layout.parts.map((p) => ({
          minBin: p.minBin,
          maxBin: p.maxBin,
          sol: solOf(BigInt(p.lamports)),
        })),
      });
      const opened = await openPartOf(
        rule,
        0,
        gate.vault,
        options.waitMs ?? SPLIT_LADDER_WAIT_MS,
      );
      if (!opened.ok && !opened.pending) {
        const current = await d.ladders.get(wallet, rule.id);
        if (current && !current.pendingOperation)
          await d.ladders.remove(current);
        return { ...opened, ladder: undefined };
      }
      return opened;
    });
  }

  /** Opens part `index` of ladder `ladderId` (the owner's tap). */
  async function openPart(
    request: { ladderId: string; part: number },
    options: { waitMs?: number } = {},
  ): Promise<SplitLadderResult> {
    return exclusive(async () => {
      const gate = ready();
      if (!gate.vault) return { ok: false, message: gate.problem! };
      const rule = await d.ladders.get(gate.vault.wallet, request.ladderId);
      if (!rule) return { ok: false, message: "Escada não encontrada." };
      // The price, for the order rule only (a part the price went through
      // does not hold the next); unreadable: the strict order.
      const active = await d
        .poolInfo(rule.pool)
        .then((pool) => Number(pool.activeId))
        .catch(() => undefined);
      const problem = splitLadderPartProblem(
        rule,
        request.part,
        Number.isSafeInteger(active) ? active : undefined,
      );
      if (problem) return { ok: false, ladder: rule, message: problem };
      return openPartOf(
        rule,
        request.part,
        gate.vault,
        options.waitMs ?? SPLIT_LADDER_WAIT_MS,
      );
    });
  }

  return { create, openPart };
}
