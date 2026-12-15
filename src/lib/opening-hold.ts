import {
  OPENING_HOLD_MAX_MS,
  openingOutcome,
  openingOutcomeNotice,
  type HeldNotice,
  type HeldOutcome,
} from "./opening-reanchor";
import { list, put, remove } from "./store";
import type { NotificationEvent } from "./notify";
import type { Operation } from "./types";
import { logSwallowed } from "./diagnostic-log";

/** The held notice of a refused opening, on record.
 *
 * While the bot plans a refused opening again, the "precisa de atenção" of
 * the attempt it replaces is held in memory (opening-reanchor.ts) and the
 * follow-up decides what the owner is told. A process that dies inside that
 * window took the notice with it, and a follow-up that never concludes kept
 * it forever. So each hold is also written here, with every attempt of its
 * opening, and it leaves the record only once the owner was told (or the
 * opening that replaced it was delivered to him):
 *
 * - a follow-up resumed after a restart takes the hold of its opening back
 *   (`adopt`) and ends like the one that held it;
 * - a hold nobody answers for (no follow-up of this process, none waiting to
 *   be resumed) is told by `sweep`, from the attempts as they stand;
 * - so is any hold older than OPENING_HOLD_MAX_MS, whoever answers for it.
 *
 * What is told is always `openingOutcome` of the attempts read again at that
 * moment. A hold leaves the record only when a channel took its notice: one
 * that no channel took (Telegram out past the notifier's own retries) is
 * tried again on later passes, and never again once it arrived. Nothing
 * here signs, sends or closes anything. */
export const OPENING_HOLD_KIND = "opening-hold";
export type OpeningHold = {
  /** The attempt whose notice is held. */
  opId: string;
  wallet: string;
  pool?: string;
  /** The recovery's reason for the pause: the notice as it was. */
  message: string;
  /** The opening's name in what the owner is told. */
  label: string;
  heldAt: number;
  /** Every attempt of the opening, in order, this one included. The bot adds
   * each new attempt BEFORE sending it (`extend`): an attempt missing here
   * could be the one that opened the position. */
  chain: string[];
  /** A notice of it was handed to the notifier and no channel is known to
   * have taken it yet: when. The hold stays on record until one does, and
   * is tried again from here, at a pace. */
  triedAt?: number;
  /** The bot's follow-up of the held attempt as it was saved (its chat and
   * card), opaque here: see `sweep`, `revive`. */
  card?: unknown;
};
/** Between two tries of a notice no channel took. The notifier itself keeps
 * trying a warning for about five minutes; this is the pace after that. */
export const OPENING_HOLD_RETRY_MS = 3 * 60_000;
/** A notice no channel took in all this time is dropped (and logged): with
 * no channel configured it would be tried forever. */
export const OPENING_HOLD_GIVE_UP_MS = 24 * 60 * 60_000;
export type OpeningHoldIo = {
  list: () => Promise<OpeningHold[]>;
  put: (hold: OpeningHold) => Promise<void>;
  remove: (opId: string) => Promise<void>;
};
const storeIo: OpeningHoldIo = {
  list: () => list<OpeningHold>(OPENING_HOLD_KIND),
  put: (hold) => put(OPENING_HOLD_KIND, hold.opId, hold.wallet, hold),
  remove: (opId) => remove(OPENING_HOLD_KIND, opId),
};
const unique = (ids: string[]) => [...new Set(ids)];
/** The attempts a hold is about, the held one included. */
export const holdChain = (hold: Pick<OpeningHold, "opId" | "chain">) =>
  unique(
    hold.chain.includes(hold.opId) ? hold.chain : [hold.opId, ...hold.chain],
  );

// One writer at a time, in the order the writes were asked for: the hold put
// on record by the recovery is always there before the follow-up extends or
// forgets it, however fast the follow-up is.
const holdRuntime = globalThis as unknown as {
  binpilotOpeningHoldQueue?: Promise<unknown>;
};
function queued<T>(work: () => Promise<T>): Promise<T> {
  const run = (holdRuntime.binpilotOpeningHoldQueue ?? Promise.resolve()).then(
    work,
    work,
  );
  holdRuntime.binpilotOpeningHoldQueue = run.catch(() => undefined);
  return run;
}

/** Put a hold on record. Rejects when it could not be written: the caller
 * then does not keep the notice to itself. */
export function rememberOpeningHold(
  hold: OpeningHold,
  io: OpeningHoldIo = storeIo,
) {
  return queued(() => io.put({ ...hold, chain: holdChain(hold) }));
}
/** `next` is about to be sent as a new attempt of the opening whose attempts
 * so far are `chain`: every hold of that opening learns it. Rejects when it
 * could not be written, and the caller does not send `next`. */
export function extendOpeningHolds(
  chain: string[],
  next: string,
  wallet: string,
  io: OpeningHoldIo = storeIo,
) {
  return queued(async () => {
    for (const hold of await io.list()) {
      const known = holdChain(hold);
      if (hold.wallet !== wallet || !known.some((id) => chain.includes(id)))
        continue;
      await io.put({
        ...hold,
        // `next` last: the outcome reads the attempts in order.
        chain: unique([...chain, ...known])
          .filter((id) => id !== next)
          .concat(next),
      });
    }
  });
}
/** The owner was told (or the notice is no longer owed): off the record. */
export function forgetOpeningHolds(
  opIds: string[],
  io: OpeningHoldIo = storeIo,
) {
  return queued(async () => {
    for (const id of unique(opIds)) await io.remove(id);
  });
}

type AttentionSender = (
  op: Operation,
  message: string,
  send?: (event: NotificationEvent) => void,
  final?: HeldOutcome,
) => void;
export type OpeningHoldDependencies = {
  now: () => number;
  getOperation: (id: string, wallet: string) => Promise<Operation | null>;
  /** operation-recovery's notifyAttention: the notice as it was (no `final`)
   * or what became of the opening. Only used to build the notice. */
  notifyAttention: AttentionSender;
  /** Hand a notice to the notifier and wait for it: true once a channel
   * took it (notify.ts, notifyDelivered). */
  deliver: (event: NotificationEvent) => Promise<boolean>;
  /** The engine ends this half-way opening by itself and tells how the
   * position stands (opening-aftermath.ts): nobody says it twice. */
  toldByItself?: (op: Operation) => Promise<boolean>;
  log?: (text: string) => void;
  io?: OpeningHoldIo;
};
/** The holds on record, for the bot (its follow-ups know the openings) and
 * for the pass that tells the ones nobody answers for. */
export function openingHoldService(d: OpeningHoldDependencies) {
  const io = d.io ?? storeIo;
  /** Notices handed to the notifier and not answered yet, by held attempt:
   * not handed a second time meanwhile. */
  const delivering = new Map<string, Promise<void>>();
  /** Delivered in this process: never told again, even while the record
   * could not be removed. */
  const delivered = new Set<string>();
  /** Who the notice is about when the held attempt cannot be read: only
   * what a notice with `final` takes from the operation. */
  const about = (hold: OpeningHold, op: Operation | null | undefined) =>
    op ??
    ({
      id: hold.opId,
      wallet: hold.wallet,
      input: { pool: hold.pool },
    } as unknown as Operation);
  /** The notice, as the recovery builds it. */
  function build(
    hold: OpeningHold,
    op: Operation | null | undefined,
    final?: HeldOutcome,
  ) {
    let event: NotificationEvent | undefined;
    const capture = (built: NotificationEvent) => void (event = built);
    if (final) d.notifyAttention(about(hold, op), hold.message, capture, final);
    else if (op) d.notifyAttention(op, hold.message, capture);
    return event;
  }
  const unread = (hold: OpeningHold) =>
    openingOutcomeNotice({ kind: "unread" }, hold.label);
  const mine = (hold: OpeningHold, wallet: string, chain: string[]) =>
    hold.wallet === wallet && holdChain(hold).some((id) => chain.includes(id));

  /** Hand the notice over and keep the hold until a channel took it. The
   * record is marked first: a process that dies meanwhile tries again. */
  async function hand(
    hold: OpeningHold,
    ids: string[],
    event: NotificationEvent | undefined,
    why: string,
  ) {
    if (!event) {
      // Nothing to say (told elsewhere): nothing is owed.
      await forgetOpeningHolds(ids, io);
      return;
    }
    const tried = { ...hold, triedAt: d.now() };
    await queued(() => io.put(tried));
    const run = (async () => {
      const ok = await d
        .deliver(event)
        .catch((error) => (logSwallowed("opening-hold:hand#1", error), false));
      if (!ok) {
        d.log?.(
          `[opening-hold] Aviso retido de ${hold.opId} não chegou a nenhum canal (${why}); nova tentativa em ${OPENING_HOLD_RETRY_MS / 60_000} min.`,
        );
        return;
      }
      delivered.add(hold.opId);
      d.log?.(`[opening-hold] Aviso retido de ${hold.opId} entregue (${why}).`);
      await forgetOpeningHolds(ids, io).catch(
        (error) => (logSwallowed("opening-hold:hand#2", error), undefined),
      );
    })().finally(() => delivering.delete(hold.opId));
    delivering.set(hold.opId, run);
  }

  /** The hold of this opening left by an earlier process: `opId` is the
   * attempt it was held for, `chain` every attempt the record knows (the
   * follow-up's own may be shorter). `notice` sends it without the record
   * (only when `tell` cannot). */
  async function adopt(chain: string[], wallet: string) {
    const hold = (await io.list())
      .filter((h) => mine(h, wallet, chain))
      .sort((a, b) => b.heldAt - a.heldAt)[0];
    if (!hold) return undefined;
    const notice: HeldNotice = async (final) => {
      const op = await d
        .getOperation(hold.opId, hold.wallet)
        .catch((error) => (logSwallowed("opening-hold:notice#1", error), null));
      const event = build(hold, op, final) ?? build(hold, op, unread(hold));
      if (event)
        await d
          .deliver(event)
          .catch(
            (error) => (logSwallowed("opening-hold:notice#2", error), false),
          );
    };
    return { opId: hold.opId, chain: holdChain(hold), notice };
  }

  /** The follow-up decided what the owner is told about its opening (`final`,
   * or the held notice as it was): handed over from the record, which keeps
   * it until a channel took it. False: no hold of this opening is on record,
   * and the caller sends what it holds. */
  async function tell(chain: string[], wallet: string, final?: HeldOutcome) {
    const holds = (await io.list())
      .filter((h) => mine(h, wallet, chain))
      .sort((a, b) => b.heldAt - a.heldAt);
    const hold = holds[0];
    if (!hold) return false;
    const ids = unique([...holds.flatMap(holdChain), ...chain]);
    // Already handed over (by this process, or by one that died before a
    // channel answered): the pass that tries again answers for it.
    if (
      delivered.has(hold.opId) ||
      delivering.has(hold.opId) ||
      hold.triedAt !== undefined
    )
      return true;
    const op = await d
      .getOperation(hold.opId, hold.wallet)
      .catch((error) => (logSwallowed("opening-hold:tell#1", error), null));
    // As it was needs the attempt itself; unreadable, nothing is claimed.
    const event = build(hold, op, final) ?? build(hold, op, unread(hold));
    // One hold answers for the opening from here on.
    await forgetOpeningHolds(
      holds.slice(1).map((other) => other.opId),
      io,
    ).catch((error) => (logSwallowed("opening-hold:tell#2", error), undefined));
    await hand(hold, ids, event, "acompanhamento");
    return true;
  }

  /** Tell every hold nobody answers for (`claimed`: an attempt a follow-up
   * of this process has in hand, or will resume), every hold past its
   * deadline, and again every hold whose notice no channel took. One notice
   * per opening, from its attempts read now. It does not wait for the
   * deliveries (`idle` does). */
  async function sweep(
    claimed: (opId: string) => boolean,
    /** A hold nobody answers for, before it is told: true when the caller
     * took it (the bot follows the opening again, from the card on the
     * hold), and then nothing is told here. */
    revive?: (hold: OpeningHold) => boolean,
  ) {
    const holds = (await io.list()).sort((a, b) => b.heldAt - a.heldAt);
    const told = new Set<string>();
    for (const hold of holds) {
      const ids = holdChain(hold);
      // Delivered, and its record could not be removed then.
      if (delivered.has(hold.opId)) {
        await forgetOpeningHolds([hold.opId], io).catch(
          (error) => (logSwallowed("opening-hold:sweep#1", error), undefined),
        );
        continue;
      }
      // Another hold of the same opening answers for it in this pass.
      if (ids.some((id) => told.has(id))) {
        await forgetOpeningHolds([hold.opId], io);
        continue;
      }
      if (delivering.has(hold.opId)) {
        for (const id of ids) told.add(id);
        continue;
      }
      const age = d.now() - hold.heldAt;
      if (age > OPENING_HOLD_GIVE_UP_MS) {
        d.log?.(
          `[opening-hold] Aviso retido de ${hold.opId} descartado: nenhum canal o recebeu em ${OPENING_HOLD_GIVE_UP_MS / 3_600_000} h.`,
        );
        await forgetOpeningHolds([hold.opId], io);
        continue;
      }
      const expired = age > OPENING_HOLD_MAX_MS;
      const retry = hold.triedAt !== undefined;
      if (retry) {
        // Owed to the owner since a try nobody took: whoever answers.
        const since = d.now() - hold.triedAt!;
        if (since >= 0 && since < OPENING_HOLD_RETRY_MS) {
          for (const id of ids) told.add(id);
          continue;
        }
      } else if (!expired && (ids.some(claimed) || revive?.(hold))) continue;
      let failed = false;
      const chain = await Promise.all(
        ids.map((id) =>
          d.getOperation(id, hold.wallet).catch((error) => {
            logSwallowed("opening-hold:sweep#2", error);
            failed = true;
            return null;
          }),
        ),
      );
      // A read that failed says nothing of the attempt: tried again on the
      // next pass. Past the deadline the owner is told what could be read.
      if (failed && !expired) continue;
      const outcome = openingOutcome(chain);
      const last = chain[chain.length - 1];
      const event =
        outcome.kind === "nothing" && !outcome.closed && last?.id === hold.opId
          ? // The refused attempt is still open and nothing came after it:
            // its notice as it was, whose buttons are its way out.
            build(hold, last)
          : outcome.kind === "partial" &&
              (await d
                .toldByItself?.(outcome.op)
                .catch(
                  (error) => (
                    logSwallowed("opening-hold:sweep#3", error),
                    false
                  ),
                ))
            ? undefined /* told there */
            : build(
                hold,
                chain[ids.indexOf(hold.opId)],
                openingOutcomeNotice(outcome, hold.label),
              );
      for (const id of ids) told.add(id);
      await hand(
        hold,
        ids,
        event,
        `${retry ? "nova tentativa" : expired ? "prazo" : "sem acompanhamento"}: ${outcome.kind}`,
      );
    }
  }
  return {
    adopt,
    tell,
    extend: (chain: string[], next: string, wallet: string) =>
      extendOpeningHolds(chain, next, wallet, io),
    forget: (opIds: string[]) => forgetOpeningHolds(opIds, io),
    sweep,
    /** Resolves when the notices handed over were answered (tests). */
    idle: async () => {
      while (delivering.size)
        await Promise.allSettled([...delivering.values()]);
    },
  };
}
export type OpeningHoldService = ReturnType<typeof openingHoldService>;
