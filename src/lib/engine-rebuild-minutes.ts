import type { AuditInput } from "./audit-model";
import {
  AUTO_GRID_REBUILD_MINUTES_MAX,
  gridLive,
  gridName,
} from "./auto-grid-policy";
import type { AutoGridDualRule } from "./auto-grid-dual-policy";
import type { RangeFollowRule } from "./types";

/** `POST /engine/control/auto-grid-rebuild-minutes`: the owner's local, narrow
 * way to bring the "Refazer acima do topo" waiting time (`rebuildAboveMinutes`)
 * of the rules ALREADY OPEN to one number: the Auto Grid rules (a range-follow
 * rule with `grid`) and the Auto Grid dual rules of the vault's wallet. A rule
 * keeps the value it was stored with when the default changes; this is how the
 * owner moves them all at once.
 *
 * The body is only `{ minutes, dryRun? }` (a whole number from 0 to 1440; 0
 * turns the clock off). It writes through DEDICATED, minimal paths, NOT the
 * panel's "Ajustar" (which also starts the clocks over and re-arms marks):
 * `setAutoGridRebuildMinutes` (range-follow.ts) and the dual control's
 * `setRebuildMinutes`. Each changes ONLY `settings.rebuildAboveMinutes` (and,
 * in the Auto Grid, the follower's copy `outMinutes` that derives from it), by
 * compare-and-swap, and keeps everything else exactly as it is: the time clock
 * (`outMs`, `outSeenAt`, `outBackSince`), `triggerSince`, `belowFloorDone`,
 * the half-rebalance mark, `mark`, `aboveSince`, the anchor, `lastBin`, the
 * book, the counters, the state and the band. So:
 *  - a rule that was already above the top for longer than the new wait
 *    rebuilds on its next look (that is the intent), and nothing is re-armed:
 *    a rule under the floor that already redistributed does not do it again
 *    because of this command;
 *  - the read-back checks the SETTINGS only (the value is there, no other
 *    setting changed); the state, the band and the anchors are the
 *    follower's to move and are not compared (a wake may start a move before
 *    the read-back);
 *  - nothing is paused, moved, signed or sent by the command itself (the Auto
 *    Grid follower is woken afterwards, as a rule is after any change);
 *  - a rule already at the value is left untouched (idempotent: no write), a
 *    rule moving right now is skipped and said so (run it again), an ended
 *    rule is ignored; active and paused rules are changed;
 *  - the dual's stored "último usado" (what the next dual opening starts
 *    with) gets the same minutes, per world with a record, changing only that
 *    field and listed in the answer. The Auto Grid has no such record for
 *    this field (its opening starts from the defaults, the link or the review).
 * `dryRun` only lists what would change. All I/O comes in through
 * `RebuildMinutesDependencies`, so tests run offline. */
export const REBUILD_MINUTES_ACTOR = "engine_control";

export type RebuildMinutesRequest = { minutes: number; dryRun: boolean };
export type RebuildMinutesStatus =
  | "would-change"
  | "changed"
  | "already"
  | "skipped"
  | "failed";
export type RebuildMinutesItem = {
  kind: "auto-grid" | "dual" | "dual-last-used";
  position: string;
  name: string;
  state: string;
  /** `rebuildAboveMinutes` before and after (after = the value read back). */
  before: number;
  after: number;
  status: RebuildMinutesStatus;
  detail?: string;
};
export type RebuildMinutesResult = {
  ok: boolean;
  dryRun: boolean;
  minutes: number;
  counts: Record<RebuildMinutesStatus, number> & { ended: number };
  items: RebuildMinutesItem[];
  message: string;
};

export function parseRebuildMinutesBody(
  raw: unknown,
):
  | { ok: true; request: RebuildMinutesRequest }
  | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, message: "Corpo inválido: envie { minutes }." };
  const body = raw as Record<string, unknown>;
  const extra = Object.keys(body).filter(
    (key) => key !== "minutes" && key !== "dryRun",
  );
  if (extra.length)
    return {
      ok: false,
      message: `Campo não aceito: ${extra.slice(0, 3).join(", ").slice(0, 60)}. Este comando só muda os minutos de "Refazer acima do topo".`,
    };
  const { minutes } = body;
  if (
    typeof minutes !== "number" ||
    !Number.isInteger(minutes) ||
    minutes < 0 ||
    minutes > AUTO_GRID_REBUILD_MINUTES_MAX
  )
    return {
      ok: false,
      message: `minutes deve ser inteiro de 0 a ${AUTO_GRID_REBUILD_MINUTES_MAX} (0 desliga).`,
    };
  if (body.dryRun !== undefined && typeof body.dryRun !== "boolean")
    return { ok: false, message: "dryRun deve ser true ou false." };
  return { ok: true, request: { minutes, dryRun: body.dryRun === true } };
}

export type RebuildMinutesDependencies = {
  stopping?: () => boolean;
  /** The vault's wallet (the vault unlocked, as the dual control asks). */
  wallet: () => string | undefined;
  /** The rules of the wallet in the engine's network, any state, ended ones
   * included. */
  gridRules: (wallet: string) => Promise<RangeFollowRule[]>;
  dualRules: (wallet: string) => Promise<AutoGridDualRule[]>;
  /** The dedicated path of the Auto Grid: setAutoGridRebuildMinutes. */
  setGrid: (
    wallet: string,
    position: string,
    minutes: number,
  ) => Promise<RangeFollowRule>;
  /** The dedicated path of the dual: the control's setRebuildMinutes. */
  setDual: (
    wallet: string,
    position: string,
    minutes: number,
  ) => Promise<AutoGridDualRule>;
  /** The rule as stored now (to prove the write and what it left alone). */
  rereadGrid: (
    wallet: string,
    position: string,
  ) => Promise<RangeFollowRule | null>;
  rereadDual: (
    wallet: string,
    position: string,
  ) => Promise<AutoGridDualRule | null>;
  /** The dual's stored "último usado" (one record per world, when there is
   * one): what the next opening starts with. */
  lastUsed?: {
    read: (
      wallet: string,
    ) => Promise<{ world: "SOL" | "USDC"; minutes: number }[]>;
    set: (
      wallet: string,
      world: "SOL" | "USDC",
      minutes: number,
    ) => Promise<{ before: number; after: number } | undefined>;
  };
  audit: (input: AuditInput) => Promise<unknown>;
  log: (message: string) => void;
};

/** JSON with the keys of every object sorted, undefined dropped: two values
 * with the same content in a different key order are the same. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : v,
  );
/** The keys whose values differ between two settings objects (absent and
 * undefined are the same), as a sorted list. */
export function changedKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((key) => canonical(before[key]) !== canonical(after[key]))
    .sort();
}

const text = (error: unknown) =>
  (error instanceof Error ? error.message : String(error ?? "")).split("\n")[0];
/** A rule that is busy (a rebalance or a move under way) or that changed
 * under the call: nothing was written, try again. */
const retryable = (message: string) =>
  /em andamento|mudou|tente de novo/i.test(message);

/** One run at a time per process: the writes are idempotent, but two runs
 * would only race each other. */
const runtime = globalThis as unknown as { rebuildMinutesRunning?: boolean };

export function createRebuildMinutes(d: RebuildMinutesDependencies) {
  async function run(
    request: RebuildMinutesRequest,
  ): Promise<RebuildMinutesResult & { status: number }> {
    const { minutes, dryRun } = request;
    const empty = (message: string, status: number) => ({
      ok: false,
      dryRun,
      minutes,
      counts: {
        "would-change": 0,
        changed: 0,
        already: 0,
        skipped: 0,
        failed: 0,
        ended: 0,
      },
      items: [],
      message,
      status,
    });
    if (d.stopping?.()) return empty("O engine está encerrando.", 409);
    const wallet = d.wallet();
    if (!wallet) return empty("Cofre travado: destrave antes.", 409);
    if (runtime.rebuildMinutesRunning)
      return empty("Já há uma execução deste comando em andamento.", 409);
    runtime.rebuildMinutesRunning = true;
    try {
      const items: RebuildMinutesItem[] = [];
      let ended = 0;
      const grids = (await d.gridRules(wallet)).filter((rule) => !!rule.grid);
      const duals = await d.dualRules(wallet);
      for (const rule of grids) {
        if (!gridLive(rule)) {
          ended++;
          continue;
        }
        const before = rule.grid!.settings;
        const item: RebuildMinutesItem = {
          kind: "auto-grid",
          position: rule.position,
          name: gridName(rule.grid),
          state: rule.state,
          before: before.rebuildAboveMinutes,
          after: before.rebuildAboveMinutes,
          status: "already",
        };
        items.push(item);
        if (before.rebuildAboveMinutes === minutes) continue;
        if (dryRun) {
          item.status = "would-change";
          item.after = minutes;
          continue;
        }
        try {
          await d.setGrid(wallet, rule.position, minutes);
          // Proof, from the store: the new value is there and no other
          // SETTING changed. The state, the band and the anchors are the
          // follower's to move (a wake may have started a move already).
          const now = await d.rereadGrid(wallet, rule.position);
          if (!now?.grid) throw new Error("A regra sumiu após a gravação.");
          item.after = now.grid.settings.rebuildAboveMinutes;
          const other = changedKeys(before, now.grid.settings).filter(
            (key) => key !== "rebuildAboveMinutes",
          );
          if (item.after !== minutes || other.length) {
            item.status = "failed";
            item.detail = `A regra gravada não confere com o esperado${other.length ? ` (mudou também: ${other.join(", ")})` : ""}; confira a posição no painel.`;
          } else item.status = "changed";
        } catch (error) {
          item.detail = text(error);
          item.status = retryable(item.detail) ? "skipped" : "failed";
        }
      }
      for (const rule of duals) {
        if (rule.endedAt) {
          ended++;
          continue;
        }
        const before = rule.settings;
        const item: RebuildMinutesItem = {
          kind: "dual",
          position: rule.position,
          name: "Auto Grid dual",
          state: rule.state,
          before: before.rebuildAboveMinutes,
          after: before.rebuildAboveMinutes,
          status: "already",
        };
        items.push(item);
        if (before.rebuildAboveMinutes === minutes) continue;
        if (dryRun) {
          item.status = "would-change";
          item.after = minutes;
          continue;
        }
        if (rule.state === "arming") {
          item.status = "skipped";
          item.detail = "A abertura ainda está em andamento; rode de novo.";
          continue;
        }
        try {
          await d.setDual(wallet, rule.position, minutes);
          const now = await d.rereadDual(wallet, rule.position);
          if (!now) throw new Error("A regra sumiu após a gravação.");
          item.after = now.settings.rebuildAboveMinutes;
          const other = changedKeys(before, now.settings).filter(
            (key) => key !== "rebuildAboveMinutes",
          );
          if (item.after !== minutes || other.length) {
            item.status = "failed";
            item.detail = `A regra gravada não confere com o esperado${other.length ? ` (mudou também: ${other.join(", ")})` : ""}; confira a posição no painel.`;
          } else item.status = "changed";
        } catch (error) {
          item.detail = text(error);
          item.status = retryable(item.detail) ? "skipped" : "failed";
        }
      }
      // The next dual opening starts from the stored "último usado".
      for (const record of (await d.lastUsed?.read(wallet)) ?? []) {
        const item: RebuildMinutesItem = {
          kind: "dual-last-used",
          position: record.world,
          name: `Último usado do dual (${record.world})`,
          state: "-",
          before: record.minutes,
          after: record.minutes,
          status: "already",
        };
        items.push(item);
        if (record.minutes === minutes) continue;
        if (dryRun) {
          item.status = "would-change";
          item.after = minutes;
          continue;
        }
        try {
          const done = await d.lastUsed!.set(wallet, record.world, minutes);
          item.after = done?.after ?? record.minutes;
          item.status = item.after === minutes ? "changed" : "failed";
          if (item.status === "failed")
            item.detail = "O último usado não ficou com o valor pedido.";
        } catch (error) {
          item.detail = text(error);
          item.status = retryable(item.detail) ? "skipped" : "failed";
        }
      }
      const counts = {
        "would-change": 0,
        changed: 0,
        already: 0,
        skipped: 0,
        failed: 0,
        ended,
      };
      for (const item of items) counts[item.status]++;
      const message = dryRun
        ? `Simulação (nada foi gravado): ${counts["would-change"]} regra(s) a mudar para ${minutes} min, ${counts.already} já em ${minutes}, ${ended} encerrada(s) ignorada(s).`
        : `${counts.changed} regra(s) levada(s) a ${minutes} min, ${counts.already} já em ${minutes}, ${counts.skipped} pulada(s) (rode de novo), ${counts.failed} com erro, ${ended} encerrada(s) ignorada(s).`;
      for (const item of items)
        d.log(
          `[${REBUILD_MINUTES_ACTOR}] auto-grid-rebuild-minutes ${item.kind} ${item.position} (${item.state}): ${item.before} → ${item.after} min · ${item.status}${item.detail ? ` · ${item.detail}` : ""}`,
        );
      if (!dryRun && (counts.changed || counts.failed || counts.skipped))
        await d
          .audit({
            wallet,
            category: "system",
            level: counts.failed ? "warning" : "info",
            message: `${REBUILD_MINUTES_ACTOR}: Refazer acima do topo · ${message}`,
            data: {
              actor: REBUILD_MINUTES_ACTOR,
              minutes,
              counts,
              items: items
                .filter((item) => item.status !== "already")
                .map((item) => ({
                  kind: item.kind,
                  position: item.position,
                  state: item.state,
                  before: item.before,
                  after: item.after,
                  status: item.status,
                })),
            },
          })
          .catch(() => undefined);
      return {
        ok: counts.failed === 0,
        dryRun,
        minutes,
        counts,
        items,
        message,
        status: counts.failed === 0 ? 200 : 409,
      };
    } finally {
      runtime.rebuildMinutesRunning = false;
    }
  }
  return { run };
}

export async function handleRebuildMinutes(
  raw: unknown,
  make: () => Promise<ReturnType<typeof createRebuildMinutes>>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = parseRebuildMinutesBody(raw);
  if (!parsed.ok)
    return { status: 400, body: { ok: false, message: parsed.message } };
  const { status, ...result } = await (await make()).run(parsed.request);
  return { status, body: { ...result } };
}
