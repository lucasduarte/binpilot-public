import Decimal from "decimal.js";
import {
  DUAL_HALF_LANDED,
  dualRequestedHalf,
  type DualDeps,
} from "./auto-grid-dual-follower";
import {
  dualShapeText,
  type AutoGridDualRule,
  type DualSide,
} from "./auto-grid-dual-policy";
import { dualCurrentShape } from "./auto-grid-dual-auto-rebalance";
import type { NotificationEvent } from "./notify";
import { formatLocalTime, formatPrice } from "./telegram-format";
import { priceMove } from "./grid-notice";
import {
  dualAutoLeftoverAlert,
  dualAutoSentAlert,
  dualDirectionOffAlert,
  dualHalfAlert,
  dualMovedAlert,
  dualPausedAlert,
  type DualAlert,
  type DualRebalanceFacts,
} from "./telegram-dual";

/** The notices of the Auto Grid dual's follower, said as short phone lines
 * (texts in telegram-dual.ts). The follower (auto-grid-dual-follower.ts) is
 * not changed: this wraps its dependencies, so that
 * - the move and the rebalance it completed are ONE short line (grid-notice.ts):
 *   "⏫ PAIR moveu a faixa para cima · preço …", "📉 PAIR rebalanceou para
 *   baixo · preço … (−5,1%)" (the way of the price since the last reference,
 *   no bin ids; the rest is in the panel and the card);
 * - a rebalance that landed on one side only says "rebalanceou pela metade" ONCE,
 *   at the start of the episode, and that the follower redoes what is missing
 *   in seconds until it is whole (nothing to do, and no "Operação precisa de
 *   atenção" besides it: operation-recovery's `followerReportsPause` holds
 *   that one back); the attempts are not told one by one, the landing that
 *   completes it is ("rebalanceamento completo");
 * - a rule that paused itself says why in a few words;
 * - the AUTOMATIC rebalance says the same short line when it was sent (the
 *   one out of the band: "↩️ PAIR: fora da faixa, redistribuiu"); when the
 *   follower puts it off by the shape's dust (the daily
 *   budget and a side too large pause the rule instead) its once-per-episode
 *   notice is said in the short words with the way out (not sent twice); "já
 *   na forma" says nothing;
 * - the price leaving the band on a side whose direction is OFF says so once
 *   (nothing moves, and the plain "saiu da faixa" is not sent for a dual
 *   position: range-alerts.ts).
 * Every notice carries `autoGrid`, so its Telegram buttons leave out Zap Out
 * and Reshape (the position card has what a dual position offers). */

const event = (
  rule: Pick<AutoGridDualRule, "wallet" | "pool" | "position">,
  type: NotificationEvent["type"],
  alert: DualAlert,
  subject: string,
  extra: Partial<NotificationEvent> = {},
): NotificationEvent => ({
  type,
  wallet: rule.wallet,
  pool: rule.pool,
  position: rule.position,
  level: alert.level,
  title: alert.title,
  details: alert.details,
  ...(alert.headline ? { headline: alert.headline } : {}),
  autoGrid: true,
  // Its words (nothing moves, paused) are not folded into a digest of exits.
  noDigest: true,
  subject,
  ...extra,
});

const quoteLabel = (rule: Pick<AutoGridDualRule, "quote">) =>
  rule.quote === "USDC" ? "USDC" : "SOL";
/** The pool's price (the quote per token) at the bin of the last automatic
 * rebalance: the price of the fixed mark of the opening walked by the bins
 * since. Undefined when the opening or the step is not known (never guessed). */
export function autoPrice(
  rule: Pick<AutoGridDualRule, "openedBin" | "openedPrice" | "lastAuto">,
  binStep: number | undefined,
) {
  return binPrice(rule, rule.lastAuto?.bin, binStep);
}
/** The pool's price at `bin`: the opening's price walked by the bins since
 * (undefined when the opening or the step is not known; never guessed). */
export function binPrice(
  rule: Pick<AutoGridDualRule, "openedBin" | "openedPrice">,
  bin: number | undefined,
  binStep: number | undefined,
) {
  if (
    rule.openedBin === undefined ||
    rule.openedPrice === undefined ||
    !(rule.openedPrice > 0) ||
    bin === undefined ||
    !(binStep !== undefined && Number.isSafeInteger(binStep) && binStep > 0)
  )
    return undefined;
  const price = new Decimal(1)
    .plus(new Decimal(binStep).div(10_000))
    .pow(bin - rule.openedBin)
    .mul(rule.openedPrice)
    .toNumber();
  return Number.isFinite(price) && price > 0 ? price : undefined;
}

/** The side of the band the price is out of, by the chain read. */
export const dualOutSide = (read: {
  activeId: number;
  minBin: number;
  maxBin: number;
}): DualSide | undefined =>
  read.activeId > read.maxBin
    ? "up"
    : read.activeId < read.minBin
      ? "down"
      : undefined;

/** The owner already heard that the price is out of the band on a side whose
 * direction is off (by rule), until it is back or the direction is on. */
const toldOut = new Map<string, { side: DualSide; since: number }>();
const remember = (map: Map<string, unknown>) => {
  while (map.size > 200) map.delete(map.keys().next().value!);
};

/** What a landed rebalance says (the Auto Grid's "Rebalanceamento N",
 * "pedido por você", the band, the active bin, the direction and the price),
 * from the rule before and after it. The price is the one at the active bin
 * the rebalance was built at (`builtBin`, the operation's), else at the new
 * reference when it moved; out of the band the reference stays where it
 * was, so its price is never said for a rebalance done there. */
export function dualRebalanceFacts(
  before: Pick<AutoGridDualRule, "referenceBin">,
  saved: Pick<
    AutoGridDualRule,
    | "rebalances"
    | "minBin"
    | "maxBin"
    | "referenceBin"
    | "openedBin"
    | "openedPrice"
    | "quote"
  >,
  manual: boolean,
  binStep: number | undefined,
  builtBin?: number,
): DualRebalanceFacts {
  const moved = saved.referenceBin !== before.referenceBin;
  const priceBin =
    builtBin !== undefined && Number.isSafeInteger(builtBin)
      ? builtBin
      : moved
        ? saved.referenceBin
        : undefined;
  const price =
    priceBin !== undefined ? binPrice(saved, priceBin, binStep) : undefined;
  return {
    number: saved.rebalances,
    manual,
    // The short line: the way and the percent from the last reference, the
    // price at the rebalance (the dual's pools are TOKEN-quote: never
    // inverted).
    move: priceMove({
      fromBin: before.referenceBin,
      toBin: saved.referenceBin,
      binStep,
      poolPrice: price,
      quote: saved.quote === "USDC" ? "USDC" : "SOL",
    }),
    minBin: saved.minBin,
    maxBin: saved.maxBin,
    // Out of the band the reference stays: the bin it was rebalanced at is
    // not known here, so none is said.
    ...(moved
      ? {
          activeBin: saved.referenceBin,
          direction:
            saved.referenceBin > before.referenceBin
              ? ("up" as const)
              : ("down" as const),
          fromBin: before.referenceBin,
        }
      : {}),
    ...(price !== undefined
      ? { priceText: `${formatPrice(price)} ${quoteLabel(saved)}` }
      : {}),
  };
}

export function withDualAlerts(deps: DualDeps): DualDeps {
  /** The last write of each rule: what it was and what it became. */
  const latest = new Map<
    string,
    { before: AutoGridDualRule; saved: AutoGridDualRule }
  >();
  /** The pool's bin step by a chain read (the rule does not carry it), if it
   * can be read now. */
  const binStepOf = async (rule: AutoGridDualRule) => {
    try {
      const read = await deps.read(rule);
      return read.missing ? undefined : read.binStep;
    } catch {
      return undefined;
    }
  };
  /** The notice the follower raises ONCE per episode when it puts the
   * automatic rebalance off by the shape's dust (its subject already names
   * the kind and the episode, so the notifier's per-subject cooldown and 24 h
   * dedupe let each episode pass). Here it is only SAID in the short phone
   * words, with the way out; the decision to tell, and when, is the
   * follower's. */
  const deferred = (rule: AutoGridDualRule, raw: NotificationEvent) =>
    deps.notify({
      ...raw,
      ...event(
        rule,
        "follow-failed",
        dualAutoLeftoverAlert(dualShapeText(dualCurrentShape(rule))),
        raw.subject ?? "",
      ),
    });
  /** The automatic rebalance that landed: the price at it (the opening's price
   * walked by the bins since, when the opening is known), the trigger and the
   * shape it used. */
  const sent = async (
    rule: AutoGridDualRule,
    raw: NotificationEvent,
    before: AutoGridDualRule,
    outOfBand = false,
    builtBin?: number,
  ): Promise<void> => {
    const binStep = await binStepOf(rule);
    const facts = dualRebalanceFacts(before, rule, false, binStep, builtBin);
    deps.notify({
      ...raw,
      ...event(
        rule,
        "follow-moved",
        dualAutoSentAlert({
          ...facts,
          // The operation says it was the one out of the band.
          outOfBand,
          completesHalf: !!before.halfRebalance,
        }),
        raw.subject ?? "",
        { move: "end" },
      ),
      ...(raw.signature ? { signature: raw.signature } : {}),
    });
  };
  return {
    ...deps,
    save: async (before, patch) => {
      const saved = await deps.save(before, patch);
      if (!saved) return saved;
      latest.delete(saved.id);
      latest.set(saved.id, { before, saved });
      remember(latest);
      const now = deps.now();
      if (
        saved.halfRebalance &&
        // The start of the episode only: an attempt to finish it that again
        // landed one side alone is retried quietly (no notice per attempt).
        !before.halfRebalance &&
        saved.message.startsWith(DUAL_HALF_LANDED)
      ) {
        const seconds = saved.retryAfter ? (saved.retryAfter - now) / 1000 : 5;
        deps.notify(
          event(
            saved,
            "follow-failed",
            dualHalfAlert(seconds, dualRequestedHalf(saved)),
            // One subject per episode AND try: the notifier keeps a state per
            // subject and drops an identical notice for 24 h, so a second
            // episode with the same words must not share one.
            `${saved.position}:dual-half:${saved.halfRebalance.since}:${saved.halfRebalance.tries}`,
            // Finished by itself, unless the owner asked otherwise.
            dualRequestedHalf(saved) ? {} : { move: "step", quiet: true },
          ),
        );
      }
      return saved;
    },
    read: async (rule) => {
      const read = await deps.read(rule);
      const side =
        !read.missing && rule.state === "watching"
          ? dualOutSide(read)
          : undefined;
      if (!side || rule.settings[side].follow) {
        toldOut.delete(rule.id);
      } else if (toldOut.get(rule.id)?.side !== side) {
        // A new episode: its start is in the subject (the notifier's cooldown
        // and 24 h dedupe are per subject and fingerprint) and in the words.
        const since = deps.now();
        toldOut.set(rule.id, { side, since });
        remember(toldOut);
        deps.notify(
          event(
            rule,
            "range-exit",
            dualDirectionOffAlert(side, formatLocalTime(since)),
            `${rule.position}:dual-off:${side}:${since}`,
          ),
        );
      }
      return read;
    },
    notify: (raw) => {
      const last = raw.position
        ? [...latest.values()].find((w) => w.saved.position === raw.position)
        : undefined;
      if (!last) return deps.notify({ ...raw, autoGrid: true });
      const { before, saved } = last;
      // The follower's once-per-episode notice of a deferred automatic
      // rebalance: said in the short words, not sent twice.
      if (
        raw.type === "follow-failed" &&
        /:dual-auto-leftover:/.test(raw.subject ?? "")
      )
        return deferred(saved, raw);
      // Each notice is its own subject: the notifier drops an identical one
      // inside 24 h, and the next pause or race of this rule may say the same.
      const at = saved.updatedAt;
      if (raw.type === "follow-moved") {
        // The follower's own automatic rebalance (not the owner's "Rebalancear
        // agora"): the operation says so; the counters only when it cannot be
        // read.
        const autoGuess =
          saved.lastAuto?.outcome === "sent" &&
          saved.autoRebalances !== before.autoRebalances;
        const send = (
          kind: "up" | "down" | "rebalance",
          auto = autoGuess,
          manual = false,
          outOfBand = false,
          /** The active bin the operation was built at, when read. */
          builtBin?: number,
        ) => {
          if (kind === "rebalance" && auto) {
            void sent(saved, raw, before, outOfBand, builtBin).catch(
              () => undefined,
            );
            return;
          }
          const say = (facts?: DualRebalanceFacts) =>
            deps.notify({
              ...raw,
              ...event(
                saved,
                "follow-moved",
                dualMovedAlert(kind, facts),
                raw.subject ?? "",
                { move: "end" },
              ),
              ...(raw.signature ? { signature: raw.signature } : {}),
            });
          // binStepOf never throws (an unreadable pool says no price).
          void binStepOf(saved)
            .then((binStep) =>
              say({
                ...dualRebalanceFacts(before, saved, manual, binStep, builtBin),
                ...(kind === "rebalance" && before.halfRebalance
                  ? { completesHalf: true }
                  : {}),
              }),
            )
            .catch(() => undefined);
        };
        // The direction is the operation's own (what the follower asked), not
        // a guess from the bands; the bands only when it cannot be read.
        const guess = () =>
          saved.moves === before.moves
            ? ("rebalance" as const)
            : saved.maxBin > before.maxBin
              ? ("up" as const)
              : ("down" as const);
        const op = before.pendingOperation;
        if (!op) return send(guess());
        void deps
          .getOperation(op, saved.wallet)
          .then((found) => {
            const dual = found?.input.autoGridDual;
            const built = Number(found?.details.activeId);
            return dual?.kind === "move"
              ? { kind: dual.direction, auto: false, manual: false }
              : dual?.kind === "rebalance"
                ? {
                    kind: "rebalance" as const,
                    auto: dual.auto === true,
                    manual: dual.now === true,
                    outOfBand: !!dual.outOfBand,
                    ...(Number.isSafeInteger(built) ? { builtBin: built } : {}),
                  }
                : { kind: guess(), auto: autoGuess, manual: false };
          })
          .catch(() => ({ kind: guess(), auto: autoGuess, manual: false }))
          .then((how) =>
            send(
              how.kind,
              how.auto,
              how.manual,
              "outOfBand" in how ? how.outOfBand : false,
              "builtBin" in how ? how.builtBin : undefined,
            ),
          );
        return;
      }
      if (raw.type === "follow-stopped")
        return deps.notify({
          ...raw,
          ...event(
            saved,
            "follow-stopped",
            dualPausedAlert(
              raw.details?.[0] || saved.message,
              raw.details?.slice(1) ?? [],
            ),
            `${raw.subject ?? saved.position}:paused:${at}`,
          ),
        });
      return deps.notify({
        ...raw,
        autoGrid: true,
        subject: `${raw.subject ?? saved.position}:${at}`,
      });
    },
  };
}
