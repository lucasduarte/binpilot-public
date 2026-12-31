import { autoGridRebuild } from "./auto-grid-policy";
import { openingRefusedByPrice } from "./opening-reanchor";
import { operationSettled } from "./telegram-format";
import type { NotificationEvent } from "./notify";
import type { AuditInput } from "./audit-model";
import {
  solOf,
  splitLadderLayout,
  ladderBin,
  ladderRange,
  splitLadderNextBin,
  splitLadderPartOpening,
  splitLadderWaitingLamports,
  type SplitLadderPart,
  type SplitLadderRule,
} from "./split-ladder-policy";
import type { SplitLadderResult } from "./engine-split-ladder";
import type { Operation, OperationInput } from "./types";

/** The Auto Grid's defaults for the rebuild above the top (the owner's
 * experience with it): 1% above, or 3 minutes above. */
export const SPLIT_LADDER_REBUILD = {
  rebuildAbovePercent: 1,
  rebuildAboveMinutes: 3,
} as const;
/** Closes of one rebuild that fail with nothing sent before the ladder
 * pauses and asks the owner. */
export const SPLIT_LADDER_CLOSE_TRIES = 3;
/** An operation of the ladder still unsigned this long is released. */
export const SPLIT_LADDER_UNSIGNED_MS = 120_000;
/** A signed, unfinished operation whose position cannot be read this long
 * pauses the ladder. */
export const SPLIT_LADDER_UNKNOWN_MS = 600_000;
/** How long the watch waits for the redrawn first part (the rest is settled
 * by the next looks). */
export const SPLIT_LADDER_REOPEN_WAIT_MS = 15_000;

/** The redrawn ladder's first part that did not open is tried again by the
 * watch: this many tries in all, this far apart; then the owner is asked. */
export const SPLIT_LADDER_REOPEN_TRIES = 3;
export const SPLIT_LADDER_REOPEN_EVERY_MS = 60_000;

export const SPLIT_LADDER_REBUILDS_PER_HOUR = 3;
const HOUR_MS = 3_600_000;
/** The rebuilds of the last hour, oldest first. */
const recentRebuilds = (
  rule: Pick<SplitLadderRule, "rebuildTimes">,
  now: number,
) => (rule.rebuildTimes ?? []).filter((at) => now - Date.parse(at) < HOUR_MS);

export type SplitLadderWatchAction =
  | { kind: "rebuild" }
  /** A rebuild is due but the hour's limit is reached: told once, with when
   * the ladder may draw itself again. */
  | { kind: "held"; until: number }
  | { kind: "reopen" }
  | { kind: "next"; part: SplitLadderPart; atBin: number; skipped: number[] }
  | { kind: "below" };

/** What the watch does at `active` (pure): the action, if any, and the
 * marks to store (the clock above, the notices sent). The rebuild comes
 * first, then the next part's notice, then the one under the range. */
export function splitLadderWatchDecision(
  rule: SplitLadderRule,
  active: number,
  binStep: number,
  now: number,
): { patch: Partial<SplitLadderRule>; action?: SplitLadderWatchAction } {
  const patch: Partial<SplitLadderRule> = {};
  if (rule.rebuilding) return { patch, action: { kind: "rebuild" } };
  // The wait the owner was told about is over.
  const heldUntil = rule.rebuildHeldUntil
    ? Date.parse(rule.rebuildHeldUntil)
    : undefined;
  if (heldUntil !== undefined && !(now < heldUntil))
    patch.rebuildHeldUntil = undefined;
  const open = rule.parts.some((p) => p.state === "open");
  if (!open) {
    // Drawn again and the first part did not open (refused, or the engine
    // stopped between the drawing and the opening): tried again here.
    const first = rule.parts.find((p) => p.index === 0);
    if (
      rule.reopenTries !== undefined &&
      rule.state === "active" &&
      first?.state === "waiting" &&
      now - (rule.reopenAt ? Date.parse(rule.reopenAt) : 0) >=
        SPLIT_LADDER_REOPEN_EVERY_MS
    )
      return { patch, action: { kind: "reopen" } };
    return { patch };
  }
  if (rule.reopenTries !== undefined) {
    patch.reopenTries = undefined;
    patch.reopenAt = undefined;
  }
  const rebuild = autoGridRebuild(SPLIT_LADDER_REBUILD, binStep);
  // In the ladder's own direction (ladderBin): mirrored in SOL-TOKEN pools.
  const at = ladderBin(rule, active);
  const range = ladderRange(rule, rule.range);
  const out = at - range.maxBin;
  /** The rebuild that is due: now, or held by the hour's limit. */
  const due = (): {
    patch: Partial<SplitLadderRule>;
    action?: SplitLadderWatchAction;
  } => {
    const recent = recentRebuilds(rule, now);
    if (recent.length < SPLIT_LADDER_REBUILDS_PER_HOUR) {
      if (rule.rebuildHeldUntil) patch.rebuildHeldUntil = undefined;
      return { patch, action: { kind: "rebuild" } };
    }
    // Told already, and that wait is not over: a price going back and
    // forth over the top is not told at every crossing.
    if (heldUntil !== undefined && now < heldUntil) return { patch };
    const until = Date.parse(recent[0]) + HOUR_MS;
    patch.rebuildHeldUntil = new Date(until).toISOString();
    return { patch, action: { kind: "held", until } };
  };
  if (rebuild && out >= rebuild.outBins) return due();
  if (rebuild && out >= rebuild.clockOutBins) {
    const since = rule.aboveSince ? Date.parse(rule.aboveSince) : now;
    if (!rule.aboveSince) patch.aboveSince = new Date(now).toISOString();
    if (now - since >= SPLIT_LADDER_REBUILD.rebuildAboveMinutes * 60_000)
      return due();
  } else if (rule.aboveSince) patch.aboveSince = undefined;
  if (at >= range.minBin && rule.belowNoticed) patch.belowNoticed = undefined;
  const next = splitLadderNextBin(rule, active);
  if (next && at <= next.atBin && rule.nextNoticeFor !== next.part.index) {
    patch.nextNoticeFor = next.part.index;
    return { patch, action: { kind: "next", ...next } };
  }
  if (at < range.minBin && !rule.belowNoticed) {
    patch.belowNoticed = true;
    return { patch, action: { kind: "below" } };
  }
  return { patch };
}

/** What a ladder part becomes once its operation settled (pure): an
 * opening that landed is open, one that sent nothing is waiting again; a
 * close that landed is closed, one that sent nothing leaves the part open.
 * Something sent that did not complete is judged by whether the position is
 * still there (`alive`). */
export function splitLadderSettledPart(
  op: Pick<Operation, "status" | "steps" | "input">,
  alive: boolean | undefined,
): Partial<SplitLadderPart> {
  const signed = op.steps.some((step) => step.signature);
  if (op.input.action === "open") {
    if (op.status === "completed" || (signed && alive === true))
      return { state: "open" };
    return { state: "waiting", operation: undefined, position: undefined };
  }
  if (op.status === "completed" || (signed && alive === false))
    return { state: "closed", operation: undefined };
  return { state: "open", operation: undefined };
}

export type SplitLadderWatchDependencies = {
  now: () => number;
  stopping?: () => boolean;
  paused: (wallet: string) => Promise<boolean>;
  /** The pool's active bin and bin step, read now. */
  pool: (address: string) => Promise<{
    activeId: number;
    binStep: number;
    name: string;
  }>;
  /** Each position: true while it exists, false once its absence is proven
   * (twice, a few seconds apart); absent from the map when unknown yet. */
  alive: (wallet: string, positions: string[]) => Promise<Map<string, boolean>>;
  getOperation: (id: string, wallet: string) => Promise<Operation | null>;
  save: (
    before: SplitLadderRule,
    patch: Partial<SplitLadderRule>,
  ) => Promise<SplitLadderRule | null>;
  /** Plans a close of the part's position (withdraws everything, keeps the
   * tokens: no sale) and returns the plan, nothing signed yet. */
  planClose: (input: OperationInput, wallet: string) => Promise<Operation>;
  /** Signs and sends a planned operation (returns when it settled or was
   * handed to the recovery). */
  execute: (op: Operation) => Promise<Operation>;
  cancel: (op: Operation) => Promise<unknown>;
  /** The engine's own opening of a part (engine-split-ladder.ts openPart). */
  openPart: (
    request: { ladderId: string; part: number },
    options: { waitMs?: number },
  ) => Promise<SplitLadderResult>;
  settings: () => Promise<{
    slippageBps: number;
    priorityFeeLamports: number;
  } | null>;
  notify: (event: NotificationEvent) => unknown;
  audit: (entry: AuditInput) => Promise<unknown>;
  log: (message: string) => void;
};

const sol = (lamports: bigint | string) =>
  Number(solOf(BigInt(lamports))).toLocaleString("en-US", {
    maximumFractionDigits: 4,
  });

export function createSplitLadderWatch(d: SplitLadderWatchDependencies) {
  const event = (
    rule: SplitLadderRule,
    name: string,
    title: string,
    details: string[],
    level: NotificationEvent["level"] = "info",
  ): NotificationEvent => ({
    ...(rule.state === "ended"
      ? {}
      : {
          ladder: {
            ref: rule.id.slice(rule.id.lastIndexOf(":") + 1),
            rebuilds: rule.rebuilds ?? 0,
          },
        }),
    type: "split-ladder",
    wallet: rule.wallet,
    pool: rule.pool,
    level,
    title: `Escada ${name}: ${title}`,
    details,
    subject: `${rule.id}:${title}:${rule.rebuilds ?? 0}`,
  });
  const record = (
    rule: SplitLadderRule,
    message: string,
    level: AuditInput["level"],
    data: Record<string, unknown> = {},
  ) => {
    d.log(`[escada] ${rule.id} ${message}`);
    return d
      .audit({
        wallet: rule.wallet,
        category: "system",
        level,
        message: `escada: ${message}`,
        data: { ladder: rule.id, pool: rule.pool, ...data },
      })
      .catch(() => undefined);
  };
  const failures = new Map<string, number>();

  /** The ladder's operation `id`, if it never signed anything and is not
   * running, is cancelled and the lock released (its part back to what it
   * was). Returns the ladder saved, or undefined when it kept the lock. */
  async function releaseUnsigned(rule: SplitLadderRule, id: string) {
    if (rule.pendingOperation !== id) return undefined;
    const op = await d.getOperation(id, rule.wallet).catch(() => null);
    if (!op || op.status === "executing" || op.steps.some((s) => s.signature))
      return undefined;
    await d.cancel(op).catch(() => undefined);
    const after = await d.getOperation(id, rule.wallet).catch(() => null);
    if (
      !after ||
      after.status === "executing" ||
      after.steps.some((s) => s.signature)
    )
      return undefined;
    const close = op.input.action === "close";
    if (close) failures.set(rule.id, (failures.get(rule.id) ?? 0) + 1);
    return (
      (await d.save(rule, {
        pendingOperation: undefined,
        parts: rule.parts.map((p) =>
          p.operation === id
            ? close
              ? { ...p, state: "open" as const, operation: undefined }
              : {
                  ...p,
                  state: "waiting" as const,
                  operation: undefined,
                  position: undefined,
                }
            : p,
        ),
      })) ?? undefined
    );
  }
  /** Since when a signed, unfinished operation's position could not be
   * read, by operation. */
  const unknownSince = new Map<string, number>();

  /** The ladder's operation in flight, settled when it is. */
  async function settle(rule: SplitLadderRule) {
    const id = rule.pendingOperation!;
    const op = await d.getOperation(id, rule.wallet);
    if (!op) return rule;
    // A plan left unsigned (its send refused before signing, the process
    // gone between the plan and the send): released after two minutes.
    if (
      op.status === "review" &&
      !op.steps.some((s) => s.signature) &&
      d.now() - Date.parse(op.createdAt) > SPLIT_LADDER_UNSIGNED_MS
    )
      return (await releaseUnsigned(rule, id)) ?? rule;
    if (!operationSettled(op) && !openingRefusedByPrice(op)) return rule;
    const part = rule.parts.find((p) => p.operation === id);
    let patch: Partial<SplitLadderPart> = {};
    if (part) {
      const signed = op.steps.some((step) => step.signature);
      const alive =
        signed && op.status !== "completed" && part.position
          ? (await d.alive(rule.wallet, [part.position])).get(part.position)
          : undefined;
      // Something sent and not completed, with the position not read yet:
      // asked again at the next look.
      if (signed && op.status !== "completed" && alive === undefined) {
        const since = unknownSince.get(id) ?? d.now();
        unknownSince.set(id, since);
        if (d.now() - since < SPLIT_LADDER_UNKNOWN_MS) return rule;
        // Too long without knowing whether the position is there: the
        // ladder pauses and asks the owner (the lock stays).
        unknownSince.delete(id);
        const paused = await d.save(rule, {
          state: "paused",
          rebuilding: undefined,
        });
        if (paused)
          await d.notify(
            event(
              paused,
              "",
              "pausada: não sei se uma operação entrou",
              [
                `A operação ${id} enviou transações e não terminou, e não consegui ler a posição da parte ${part.index + 1}. Confira em Operações e no painel.`,
              ],
              "warning",
            ),
          );
        return undefined;
      }
      unknownSince.delete(id);
      patch = splitLadderSettledPart(op, alive);
      if (op.input.action === "close" && patch.state === "open") {
        const tries = (failures.get(rule.id) ?? 0) + 1;
        failures.set(rule.id, tries);
      } else failures.delete(rule.id);
    }
    const next = await d.save(rule, {
      pendingOperation: undefined,
      parts: part
        ? rule.parts.map((p) =>
            p.index === part.index ? { ...p, ...patch } : p,
          )
        : rule.parts,
    });
    if (next && part)
      await record(
        rule,
        `parte ${part.index + 1}: ${op.input.action === "open" ? "abertura" : "fechamento"} ${op.status === "completed" ? "concluído" : `terminou (${op.status})`}`,
        op.status === "completed" ? "info" : "warning",
        { operation: id, state: patch.state },
      );
    return next;
  }

  /** Since when an open part's position was not found by the look at it (its
   * absence is only proven by a second one, seconds later), by position. */
  const unseenSince = new Map<string, number>();
  /** Closed by hand, most likely: no close of it is planned while the look
   * proves it (each would fail and count toward the pause). Not for ever. */
  const unseen = (part: SplitLadderPart) => {
    const since = unseenSince.get(part.position!);
    return since !== undefined && d.now() - since < SPLIT_LADDER_UNKNOWN_MS;
  };

  /** One step of closing every open part (the rebuild above, the owner's
   * "Encerrar"): the next open part's close planned and sent, one at a
   * time. "done" once no part is open or in flight; three closes that never
   * sent pause the ladder. */
  async function closeStep(
    rule: SplitLadderRule,
    poolName: string,
  ): Promise<"busy" | "done"> {
    if ((failures.get(rule.id) ?? 0) >= SPLIT_LADDER_CLOSE_TRIES) {
      failures.delete(rule.id);
      const paused = await d.save(rule, {
        state: "paused",
        rebuilding: undefined,
        ending: undefined,
      });
      if (paused)
        await d.notify(
          event(
            paused,
            poolName,
            "pausada: não consegui fechar uma parte",
            [
              `O fechamento falhou ${SPLIT_LADDER_CLOSE_TRIES} vezes sem enviar nada. A escada ficou pausada; confira as partes no painel.`,
            ],
            "warning",
          ),
        );
      return "busy";
    }
    const parts = rule.parts.filter((p) => p.state === "open" && p.position);
    const open = parts.find((p) => !unseen(p));
    if (!open && parts.length) return "busy";
    if (open) {
      const prefs = await d.settings();
      if (!prefs) return "busy";
      let op: Operation;
      try {
        op = await d.planClose(
          {
            action: "close",
            pool: rule.pool,
            position: open.position,
            slippageBps: prefs.slippageBps,
            priorityFeeLamports: prefs.priorityFeeLamports,
          },
          rule.wallet,
        );
      } catch (error) {
        // Nothing was signed: counted like a close that sent nothing.
        failures.set(rule.id, (failures.get(rule.id) ?? 0) + 1);
        await record(
          rule,
          `plano de fechamento da parte ${open.index + 1} falhou: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
        return "busy";
      }
      const locked = await d.save(rule, {
        pendingOperation: op.id,
        parts: rule.parts.map((p) =>
          p.index === open.index
            ? { ...p, state: "closing", operation: op.id }
            : p,
        ),
      });
      if (!locked) {
        await d.cancel(op).catch(() => undefined);
        return "busy";
      }
      await record(locked, `fechando a parte ${open.index + 1}`, "info", {
        operation: op.id,
        position: open.position,
      });
      try {
        await d.execute(op);
      } catch (error) {
        await record(
          locked,
          `fechamento da parte ${open.index + 1} falhou ao enviar: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
          { operation: op.id },
        );
        // Refused before anything was signed: the lock goes now (counted as
        // a close that sent nothing); something signed keeps it.
        await releaseUnsigned(locked, op.id);
      }
      return "busy";
    }
    if (rule.parts.some((p) => p.state === "opening" || p.state === "closing"))
      return "busy";
    return "done";
  }

  /** One step of the rebuild above: close the next open part, or, with
   * none left, draw the ladder again below the price and open its first
   * part. */
  async function rebuildStep(
    rule: SplitLadderRule,
    pool: { activeId: number; binStep: number; name: string },
  ) {
    if (!rule.rebuilding) {
      const marked = await d.save(rule, {
        rebuilding: true,
        aboveSince: undefined,
        // Counted when it starts (the hour's limit: the decision above).
        rebuildTimes: [
          ...recentRebuilds(rule, d.now()),
          new Date(d.now()).toISOString(),
        ],
      });
      if (!marked) return;
      rule = marked;
      await d.notify(
        event(rule, pool.name, "saiu por cima, remontando abaixo do preço", [
          "O preço passou do topo da primeira parte. Fecho as partes abertas (os tokens voltam para a carteira, nada é vendido) e reabro a primeira parte logo abaixo do preço.",
        ]),
      );
      await record(rule, "saiu por cima: remontando", "info", {
        active: pool.activeId,
      });
    }
    if ((await closeStep(rule, pool.name)) === "busy") return;
    // Every part is closed (or never opened): drawn again at the price now.
    let layout: ReturnType<typeof splitLadderLayout>;
    try {
      layout = splitLadderLayout(
        rule.settings,
        pool.binStep,
        pool.activeId,
        rule.solSide,
      );
    } catch (error) {
      const paused = await d.save(rule, {
        state: "paused",
        rebuilding: undefined,
      });
      if (paused)
        await d.notify(
          event(
            paused,
            pool.name,
            "pausada: não consegui remontar",
            [`${error instanceof Error ? error.message : String(error)}`],
            "warning",
          ),
        );
      return;
    }
    const drawn = await d.save(rule, {
      target: layout.target,
      range: layout.range,
      parts: layout.parts,
      rebuilding: undefined,
      aboveSince: undefined,
      nextNoticeFor: undefined,
      belowNoticed: undefined,
      rebuilds: (rule.rebuilds ?? 0) + 1,
      // The first try is the one below; the watch makes the others.
      reopenTries: 1,
      reopenAt: new Date(d.now()).toISOString(),
    });
    if (!drawn) return;
    await record(drawn, "remontada abaixo do preço", "info", {
      active: pool.activeId,
      parts: layout.parts.map((p) => ({
        minBin: p.minBin,
        maxBin: p.maxBin,
        sol: solOf(BigInt(p.lamports)),
      })),
    });
    const opened = await d.openPart(
      { ladderId: drawn.id, part: 0 },
      { waitMs: SPLIT_LADDER_REOPEN_WAIT_MS },
    );
    await d.notify(
      event(
        drawn,
        pool.name,
        opened.ok
          ? "remontada abaixo do preço"
          : "remontada, mas a parte 1 não abriu",
        opened.ok
          ? [
              `Parte 1 reaberta logo abaixo do preço: ${sol(layout.parts[0].lamports)} SOL.`,
              `Esperando na carteira para as próximas partes: ${sol(splitLadderWaitingLamports({ parts: layout.parts.slice(1) }))} SOL.`,
            ]
          : [
              opened.message,
              `A escada continua desenhada. Tento abrir a parte 1 de novo sozinho (mais ${SPLIT_LADDER_REOPEN_TRIES - 1} vezes, uma por minuto); se não der, aviso com o botão para abrir.`,
            ],
        opened.ok ? "info" : "warning",
      ),
    );
  }

  /** The redrawn ladder's first part, tried again (it did not open at the
   * rebuild); after the last try the owner is asked, with the button. */
  async function reopenStep(
    rule: SplitLadderRule,
    pool: { activeId: number; binStep: number; name: string },
  ) {
    const made = rule.reopenTries ?? 0;
    // Every try made and the part still waits: the owner is asked, once.
    // (The mark is dropped only here, after the last try's minute: an
    // engine that stops in the middle of a try takes it up again.)
    if (made >= SPLIT_LADDER_REOPEN_TRIES) {
      const asked = await d.save(rule, {
        reopenTries: undefined,
        reopenAt: undefined,
      });
      if (!asked) return;
      const first = asked.parts.find((p) => p.index === 0);
      const opening =
        first &&
        splitLadderPartOpening(asked, first, pool.activeId, pool.binStep);
      const notice = event(
        asked,
        pool.name,
        "a parte 1 não abriu",
        [
          opening
            ? `Tentei ${SPLIT_LADDER_REOPEN_TRIES} vezes e parei. A parte 1 pede ${sol(opening.lamports)} SOL: toque em Abrir ou abra pelo painel.`
            : `Tentei ${SPLIT_LADDER_REOPEN_TRIES} vezes e parei. Abra a parte 1 pelo painel quando puder, ou encerre a escada.`,
        ],
        "warning",
      );
      await d.notify(
        opening
          ? {
              ...notice,
              ladder: {
                ...notice.ladder!,
                openPart: 0,
                sol: sol(opening.lamports),
              },
            }
          : notice,
      );
      await record(asked, "parte 1 não abriu: pedi ao dono", "warning");
      return;
    }
    const marked = await d.save(rule, {
      reopenTries: made + 1,
      reopenAt: new Date(d.now()).toISOString(),
    });
    if (!marked) return;
    const opened = await d.openPart(
      { ladderId: marked.id, part: 0 },
      { waitMs: SPLIT_LADDER_REOPEN_WAIT_MS },
    );
    await record(
      marked,
      opened.ok
        ? "parte 1 reaberta depois de remontar"
        : `parte 1 não abriu depois de remontar (tentativa ${made + 1})`,
      opened.ok ? "info" : "warning",
      opened.ok ? {} : { message: opened.message },
    );
    if (opened.ok)
      await d.notify(
        event(marked, pool.name, "parte 1 reaberta", [
          "A parte 1 da escada remontada abriu logo abaixo do preço.",
        ]),
      );
  }

  /** One step of the owner's "Encerrar". */
  async function endStep(rule: SplitLadderRule) {
    const pool = await d.pool(rule.pool).catch(() => undefined);
    const name = pool?.name ?? "";
    if ((await closeStep(rule, name)) === "busy") return;
    const ended = await d.save(rule, {
      state: "ended",
      ending: undefined,
      rebuilding: undefined,
    });
    if (!ended) return;
    const waiting = splitLadderWaitingLamports(ended);
    await d.notify(
      event(ended, name, "encerrada", [
        "Todas as partes abertas foram fechadas: SOL, tokens e taxas voltaram para a carteira (nada foi vendido).",
        ...(waiting > 0n
          ? [
              `${sol(waiting)} SOL de partes que não entraram já estavam na carteira.`,
            ]
          : []),
      ]),
    );
    await record(ended, "encerrada pelo dono", "info");
  }

  /** One look at one ladder. */
  async function tick(rule: SplitLadderRule) {
    if (rule.state === "ended" || d.stopping?.()) return;
    if (rule.pendingOperation) {
      const settled = await settle(rule);
      if (!settled || settled.pendingOperation) return;
      rule = settled;
    }
    // A part closed outside the ladder (by hand).
    const open = rule.parts.filter((p) => p.state === "open" && p.position);
    if (open.length) {
      const alive = await d.alive(
        rule.wallet,
        open.map((p) => p.position!),
      );
      for (const { position } of open)
        if (alive.has(position!)) unseenSince.delete(position!);
        else if (!unseenSince.has(position!))
          unseenSince.set(position!, d.now());
      const gone = open.filter((p) => alive.get(p.position!) === false);
      if (gone.length) {
        const parts = rule.parts.map((p) =>
          gone.some((g) => g.index === p.index)
            ? { ...p, state: "closed" as const, operation: undefined }
            : p,
        );
        const lastGone = !parts.some(
          (p) =>
            p.state === "open" ||
            p.state === "opening" ||
            p.state === "closing",
        );
        const next = await d.save(rule, {
          parts,
          ...(lastGone && !rule.rebuilding ? { state: "ended" as const } : {}),
        });
        if (!next) return;
        const pool = await d.pool(rule.pool).catch(() => undefined);
        await d.notify(
          event(
            next,
            pool?.name ?? "",
            lastGone && !rule.rebuilding
              ? "encerrada (partes fechadas fora da escada)"
              : `parte ${gone.map((p) => p.index + 1).join(", ")} fechada fora da escada`,
            [
              lastGone && !rule.rebuilding
                ? "Todas as partes abertas foram fechadas por fora. A escada foi encerrada; o SOL que esperava continua na carteira."
                : "A parte fechada não volta sozinha; as outras seguem na escada.",
            ],
            "warning",
          ),
        );
        await record(next, "parte fechada fora da escada", "warning", {
          parts: gone.map((p) => p.index + 1),
        });
        if (next.state === "ended") return;
        rule = next;
      }
    }
    // The owner's "Encerrar": every open part closed (tokens kept), then
    // the ladder ends. Runs even while the ladder or the automations are
    // paused: it is the owner's own command.
    if (rule.ending) return endStep(rule);
    if (rule.state === "paused") return;
    if (await d.paused(rule.wallet)) return;
    const pool = await d.pool(rule.pool);
    const decision = splitLadderWatchDecision(
      rule,
      pool.activeId,
      pool.binStep,
      d.now(),
    );
    if (Object.keys(decision.patch).length) {
      const next = await d.save(rule, decision.patch);
      if (!next) return;
      rule = next;
    }
    const action = decision.action;
    if (!action) return;
    if (action.kind === "rebuild") return rebuildStep(rule, pool);
    if (action.kind === "reopen") return reopenStep(rule, pool);
    if (action.kind === "held") {
      const until = new Date(action.until).toLocaleTimeString("pt-BR", {
        timeZone: "America/Sao_Paulo",
        hour: "2-digit",
        minute: "2-digit",
      });
      await d.notify(
        event(rule, pool.name, "remontagem em espera", [
          `O preço saiu por cima de novo, mas a escada já remontou ${SPLIT_LADDER_REBUILDS_PER_HOUR} vezes na última hora. Para não pagar taxas no vaivém do preço, só remonto de novo a partir das ${until}, se o preço ainda pedir.`,
          "As partes abertas ficam como estão (todas em SOL, abaixo do preço). Nada é vendido.",
        ]),
      );
      await record(rule, "remontagem em espera (limite por hora)", "info", {
        until: new Date(action.until).toISOString(),
      });
      return;
    }
    if (action.kind === "next") {
      const opening = splitLadderPartOpening(
        rule,
        action.part,
        pool.activeId,
        pool.binStep,
      );
      const notice = event(
        rule,
        pool.name,
        `hora da parte ${action.part.index + 1}`,
        [
          action.skipped.length
            ? `O preço passou direto pela parte ${action.skipped.map((i) => i + 1).join(", ")}, que não abre mais.`
            : `O preço chegou nos 20% finais da parte ${action.part.index}.`,
          opening
            ? `A parte ${action.part.index + 1} pede ${sol(opening.lamports)} SOL${opening.cut ? " (só os bins ainda abaixo do preço)" : ""}. Toque em Abrir ou abra pelo painel.`
            : `O preço já passou da parte ${action.part.index + 1}.`,
        ],
        // Nothing opens by itself: a notice Telegram dropped must be sent
        // again (only warnings are retried: notify.ts).
        "warning",
      );
      await d.notify(
        opening
          ? {
              ...notice,
              ladder: {
                ...notice.ladder!,
                openPart: action.part.index,
                sol: sol(opening.lamports),
              },
            }
          : notice,
      );
      await record(
        rule,
        `aviso: hora da parte ${action.part.index + 1}`,
        "info",
        {
          active: pool.activeId,
          atBin: action.atBin,
        },
      );
      return;
    }
    const waiting = splitLadderWaitingLamports(rule);
    await d.notify(
      event(
        rule,
        pool.name,
        "preço abaixo da escada",
        [
          "O preço caiu abaixo da última parte: as partes abertas estão todas em token. Nada é vendido; a escada segura e espera.",
          ...(waiting > 0n
            ? [
                `${sol(waiting)} SOL de partes que não entraram seguem na carteira.`,
              ]
            : []),
        ],
        "warning",
      ),
    );
    await record(rule, "aviso: preço abaixo da escada", "warning", {
      active: pool.activeId,
    });
  }

  return { tick };
}
