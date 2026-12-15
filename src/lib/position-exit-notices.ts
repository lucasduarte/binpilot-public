import { saleOutputOf } from "./sale-output";
import { auditText } from "./audit-model";
import { keptLines } from "./kept-tokens";
import { leftUnsold } from "./sale-dust";
import { formatPercent, formatSol } from "./notify";
import { logSwallowed } from "./diagnostic-log";
import { completionPnlLines } from "./exit-notice-text";
import { cycleUnproven, type RealizedExitPnl } from "./realized-exit-pnl";
import type {
  Operation,
  PositionExitRule,
  PositionExitTriggerKind,
} from "./types";
import type {
  Job,
  ExitRefusedError,
  CostsUnproven,
} from "./position-exit-types";
import {
  EXIT_HELD_NOTICE_MS,
  POSITION_UNSEEN_NOTICE_MS,
  POSITION_UNSEEN_MESSAGE,
  EXIT_REALIZED_NOTICE_TIMEOUT_MS,
  EXIT_SALE_DOUBT_REMINDER_MS,
  exitKindLabels,
} from "./position-exit-texts";
import {
  lastSignature,
  soldOnLadderLines,
  unsoldLines,
  failuresOf,
  saleDoubtLine,
  saleDoubtHoldLines,
} from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";

/** Notices and records of the TP/SL monitor (position-exit.ts): a trigger
 * that did not become an exit, the completion notice, a reading held or
 * without its position, and the reminder of a sale in doubt. */

export function createExitNotices(service: ExitService) {
  const { d, stamp, emit, record, update } = service;
  /** A trigger was observed and did not become an operation: durable record
   * and, when asked, a notice. Bounded per episode, not by a counter that the
   * next good reading resets. */
  async function notStarted(
    rule: PositionExitRule,
    job: Job,
    trigger: { kind: PositionExitTriggerKind; percent?: number; slot?: number },
    reason: string,
    extra: {
      step: string;
      retryInMs?: number;
      preview?: ExitRefusedError["preview"];
      positionStays?: boolean;
      notify?: boolean;
    },
  ) {
    const at = d.now();
    const count = failuresOf(trigger.kind);
    const attempt = (job[count] = (job[count] || 0) + 1);
    const label = exitKindLabels[trigger.kind];
    let limit = job.notStarted;
    if (!limit || at - limit.seenAt >= 30 * 60_000)
      limit = job.notStarted = {
        seenAt: at,
        recorded: 0,
        lastAt: -Infinity,
        suppressed: 0,
        notices: 0,
        noticeAt: -Infinity,
      };
    limit.seenAt = at;
    // The first 20 of an episode, then ever more spaced: the audit is never
    // pruned and a condition such as a reward without a route is permanent.
    const spacing =
      limit.recorded < 20
        ? 0
        : limit.recorded < 25
          ? 60_000
          : limit.recorded < 35
            ? 5 * 60_000
            : 15 * 60_000;
    if (at - limit.lastAt >= spacing) {
      const suppressed = limit.suppressed;
      limit.recorded++;
      limit.lastAt = at;
      limit.suppressed = 0;
      await record({
        wallet: rule.wallet,
        category: "automation",
        level: "error",
        position: rule.position,
        message: `TP/SL · ${label} atingido, saída não iniciada`,
        data: {
          record: rule.id,
          trigger: trigger.kind,
          unit: rule.config.unit,
          percent: trigger.percent,
          snapshotSlot: trigger.slot,
          attempt,
          step: extra.step,
          reason,
          ...(suppressed ? { suppressed } : {}),
          ...(extra.retryInMs !== undefined
            ? { nextAttemptAt: new Date(at + extra.retryInMs).toISOString() }
            : {}),
          ...(extra.preview ? { preview: extra.preview } : {}),
        },
      });
    } else limit.suppressed++;
    // First occurrence, then after 10 minutes, 1 hour and every 6 hours.
    const quiet = [0, 10 * 60_000, 60 * 60_000][limit.notices] ?? 6 * 3_600_000;
    if (!extra.notify || at - limit.noticeAt < quiet) return;
    limit.notices++;
    limit.noticeAt = at;
    emit({
      type: "exit-failed",
      wallet: rule.wallet,
      pool: rule.pool,
      position: rule.position,
      level: "error",
      title: `${label} atingido, mas a saída não começou`,
      details: [
        trigger.percent !== undefined
          ? `PnL em ${rule.config.unit.toUpperCase()}: ${formatPercent(trigger.percent)}`
          : "",
        // Provider errors may carry a URL with credentials.
        auditText(reason),
        extra.positionStays ? "A posição continua na pool." : "",
        extra.retryInMs !== undefined
          ? `Tentativa ${attempt}. Nova tentativa em cerca de ${Math.max(1, Math.round(extra.retryInMs / 1000))} s.`
          : `Tentativa ${attempt}.`,
      ],
      // Not the position: a later "falhou e foi pausada" notice of the same
      // type must not fall inside this one's cooldown.
      subject: `${rule.position}:not-started`,
    });
  }
  /** Completion notices this process already took in hand, by rule and
   * operation: while one waits for the realized result (or was sent and
   * its mark not cleared yet) `restore`, which runs on every services
   * cycle, must not send another. A new process starts empty, so a notice
   * a restart interrupted is sent again, once. */
  const noticed = new Set<string>();
  /** The completion notice, at least once: the rule carries
   * `completionNoticePending` from the write that completed it until the
   * notice was handed to the notifier, and `restore` sends the notice of a
   * rule still marked (`recovered`: the realized entry was recorded by the
   * process that completed it). */
  function completedNotice(
    rule: PositionExitRule,
    op?: Operation | null,
    recovered = false,
  ) {
    const key = `${rule.id}:${rule.pendingOperation ?? ""}`;
    if (noticed.has(key)) return;
    noticed.add(key);
    while (noticed.size > 1000) noticed.delete(noticed.values().next().value!);
    const kind = rule.trigger?.kind;
    const kept = op ? keptLines(op) : [];
    // Done without a sale (dust): said as left in the wallet, never sold.
    const unsold = unsoldLines(op);
    const sold = (op?.zapOut?.tokens ?? []).some((token) => !leftUnsold(token));
    // The world of the exit: its sale is paid in SOL or in USDC.
    const out = saleOutputOf(op ? (op.quote ?? op.input.quote) : rule.quote);
    const dollar = out.quote === "USDC";
    const delivered = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await d.get<PositionExitRule>(
          "position-exit",
          rule.id,
          rule.wallet,
        );
        if (
          !current?.completionNoticePending ||
          (await update(current, { completionNoticePending: undefined }))
        )
          return;
      }
    };
    const notice = (realized?: RealizedExitPnl) => {
      // Ended with the sale proven and its SOL result not: said as it is,
      // in a type the owner cannot silence, with what to check.
      if (rule.completionUnproven) {
        // The SOL that came in with a sale is the rent of an account the
        // transaction closed: said as that, never as what the sale paid.
        const onlyRent = rule.completionUnproven.onlyRent;
        // Exact: the two amounts may differ by a network fee.
        const solText = (value: string) => `${value} SOL`;
        const receipt = op?.details.atomicZap
          ? "o recibo da saída (retirada e venda na mesma transação)"
          : "o recibo de uma venda";
        emit({
          type: "operation-attention",
          level: "warning",
          wallet: rule.wallet,
          pool: rule.pool,
          position: rule.position,
          title: `${kind ? exitKindLabels[kind] : "TP/SL"} concluído: ${onlyRent ? "tokens vendidos, mas a venda não trouxe SOL além do aluguel devolvido" : "tokens vendidos, resultado em SOL não comprovado"}`,
          details: [
            kept.length
              ? "Liquidez retirada e o restante dos tokens vendido para SOL: as transações estão finalizadas e os recibos comprovam as quantidades de token."
              : "Liquidez retirada e tokens vendidos para SOL: as transações estão finalizadas e os recibos comprovam as quantidades de token.",
            ...(onlyRent
              ? [
                  `O resultado em SOL não pôde ser comprovado em detalhe: ${receipt} veio sem todos os custos comprovados, e essa prova não chega mais. O aluguel das contas está no recibo.`,
                  `Segundo esse recibo, o saldo de SOL da carteira subiu ${solText(onlyRent.solDelta)} na transação, e o aluguel de conta devolvido nela foi de ${solText(onlyRent.rentSol)} (a transação fechou uma conta). Tirando o aluguel, essa venda não trouxe SOL: o que entrou é aluguel devolvido, não resultado da venda. O mínimo em SOL da saída não foi conferido.`,
                ]
              : [
                  `O resultado em SOL não pôde ser comprovado em detalhe: ${receipt} veio sem os custos (taxa, gorjeta e aluguel das contas), e essa prova não chega mais.`,
                  `Segundo esse recibo, o saldo de SOL da carteira subiu ${formatSol(Number(rule.completionUnproven.receivedSol))} na transação (valor bruto: custos e aluguel não puderam ser separados). O mínimo em SOL da saída não foi conferido.`,
                ]),
            `O que conferir: o saldo de SOL da carteira e as transações desta operação no histórico.${rule.trigger?.pnlPercent !== undefined ? " O PnL abaixo é a estimativa do disparo, não um resultado comprovado." : ""}`,
            ...kept,
            ...unsold,
            ...soldOnLadderLines(op),
            ...completionPnlLines({
              unit: rule.config.unit,
              trigger: rule.trigger,
            }),
          ],
          signature:
            onlyRent?.signature ?? (op ? lastSignature(op) : undefined),
          subject: `${rule.pendingOperation || rule.position}:completed-unproven`,
        });
        void delivered().catch(
          (error) => (logSwallowed("position-exit:notice#1", error), undefined),
        );
        return;
      }
      emit({
        type: "exit-completed",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title: `${kind ? exitKindLabels[kind] : "TP/SL"} concluído`,
        details: [
          kept.length || unsold.length
            ? sold
              ? `Liquidez retirada; o restante foi convertido para ${out.name} (verificado).`
              : "Liquidez retirada (verificado). Nada foi vendido."
            : `Liquidez retirada e convertida para ${out.name} (verificado).`,
          ...kept,
          ...unsold,
          ...soldOnLadderLines(op),
          // The trigger's estimate values the whole position: a kept token
          // is in it at that instant's price. The proven result says the
          // same of itself when it counts one (completionPnlLines).
          ...completionPnlLines({
            unit: rule.config.unit,
            trigger: rule.trigger,
            realized:
              realized && op && cycleUnproven(op)
                ? { ...realized, unverified: true }
                : realized,
          }).map((line) =>
            kept.length && line.startsWith("PnL estimado no disparo")
              ? `${line} · estimativa: conta o token mantido pelo preço do disparo`
              : line,
          ),
        ],
        signature: op ? lastSignature(op) : undefined,
        subject: rule.pendingOperation || rule.position,
      });
      void delivered().catch(
        (error) => (logSwallowed("position-exit:notice#2", error), undefined),
      );
    };
    // The realized result comes from stored receipts: a lookup that fails,
    // proves nothing or does not answer in time leaves the trigger's
    // estimate, named as such. The notice never waits for it indefinitely.
    // (The dollar world has no SOL cycle to prove a realized result from: its
    // notice carries the trigger's estimate, in US$.)
    if (d.realized && op && !rule.completionUnproven && !dollar) {
      let cancel = () => {};
      const lookup = (async () => d.realized!(op))().catch(
        (error) => (
          logSwallowed("position-exit:completedNotice#1", error),
          undefined
        ),
      );
      void Promise.race([
        lookup,
        new Promise<undefined>((resolve) => {
          const timer = setTimeout(
            () => resolve(undefined),
            d.realizedTimeoutMs ?? EXIT_REALIZED_NOTICE_TIMEOUT_MS,
          );
          cancel = () => clearTimeout(timer);
        }),
      ]).then((realized) => {
        cancel();
        notice(realized);
      });
    } else notice();
    if (recovered) return;
    // The realized-loss breaker counts one SOL-world figure per unit: a
    // dollar-world exit is not entered in it (no SOL ledger is touched).
    if (rule.trigger && rule.pendingOperation && !dollar)
      try {
        d.recordRealized?.(rule.wallet, [
          {
            id: rule.pendingOperation,
            at: stamp(),
            sol: rule.trigger.pnlSol,
            usd: rule.trigger.pnlUsd,
            source: "estimate",
            // The trigger's PnL values the whole position, so the token
            // left in the wallet is in it at that instant's price.
            ...(kept.length ? { kept: true as const } : {}),
          },
        ]);
      } catch (error) {
        logSwallowed("position-exit:completedNotice#2", error);
        /* best effort */
      }
  }
  /** `conflict` held this reading: what holds it is written on the rule
   * (with `patch`), with since when, and the owner is told once the run
   * lasts EXIT_HELD_NOTICE_MS (once per run, in a type he cannot silence).
   * Nothing is written when nothing changed and `patch` is empty. */
  async function hold(
    rule: PositionExitRule,
    reason: string,
    patch: Partial<PositionExitRule> = {},
  ) {
    const now = d.now();
    const started = Date.parse(rule.evaluationHeld?.since ?? "");
    const since = Number.isFinite(started) && started <= now ? started : now;
    const told = rule.evaluationHeld?.toldAt;
    const due = !told && now - since >= EXIT_HELD_NOTICE_MS;
    if (
      !due &&
      rule.evaluationHeld &&
      rule.message === reason &&
      !Object.keys(patch).length
    )
      return rule;
    const held = {
      since: new Date(since).toISOString(),
      ...(told || due ? { toldAt: told ?? stamp() } : {}),
    };
    const written = await update(rule, {
      ...patch,
      message: reason,
      evaluationHeld: held,
    });
    if (written && due)
      emit({
        type: "operation-attention",
        level: "warning",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title: `TP/SL sem avaliar há ${Math.max(1, Math.round((now - since) / 60_000))} min`,
        details: [
          `Motivo: ${reason}`,
          "Enquanto isso, o stop loss e o take profit desta posição não disparam.",
          "O que conferir: as operações desta posição no histórico (uma que ainda pode confirmar, ou que parou no meio). Para sair agora, feche a posição manualmente.",
          "O TP/SL volta a avaliar sozinho quando o motivo acabar. Este aviso não se repete enquanto isso durar.",
        ],
        subject: `${rule.id}:held:${held.since}`,
      });
    return written;
  }
  /** A reading did not find the position. Never a pause: one reading may come
   * from a node behind its creation, or miss an account. The rule keeps its
   * state without evaluating, the closure check is asked to prove a real
   * close (rule-closure archives the rule then), and the owner is told once
   * when this lasts POSITION_UNSEEN_NOTICE_MS with no such proof. A reading
   * that finds the position ends it. */
  async function unseen(rule: PositionExitRule) {
    try {
      d.positionMissing?.(rule.wallet, rule.position);
    } catch {
      /* best effort */
    }
    const now = d.now();
    const started = Date.parse(rule.positionUnseen?.since ?? "");
    const since = Number.isFinite(started) && started <= now ? started : now;
    const told = rule.positionUnseen?.toldAt;
    const due = !told && now - since >= POSITION_UNSEEN_NOTICE_MS;
    const missing = {
      since: new Date(since).toISOString(),
      ...(told || due ? { toldAt: told ?? stamp() } : {}),
    };
    const written = await update(rule, {
      message: POSITION_UNSEEN_MESSAGE,
      lastCheckedAt: stamp(),
      lastPnlPercent: undefined,
      positionUnseen: missing,
    });
    if (written && due)
      emit({
        type: "operation-attention",
        level: "warning",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title: `TP/SL: posição não encontrada há ${Math.max(1, Math.round((now - since) / 60_000))} min`,
        details: [
          "As leituras do TP/SL não encontram esta posição, e o fechamento dela não foi comprovado na rede.",
          "Enquanto isso, o TP/SL não avalia: o stop loss e o take profit não disparam. Ele volta a avaliar sozinho quando a posição aparecer, e é arquivado se o fechamento for comprovado.",
          "O que conferir: a posição no painel ou no explorador, e o RPC configurado. Se você fechou a posição fora do BinPilot, ignore este aviso.",
        ],
        subject: `${rule.id}:unseen:${missing.since}`,
      });
    return written;
  }
  /** The reminder of an exit that waits for the owner with its sale in
   * doubt: one per EXIT_SALE_DOUBT_REMINDER_MS, counted from the last time
   * he was told, which is on the rule (written BEFORE the notice goes out:
   * a write that loses its turn sends nothing, and a restart neither
   * repeats one nor starts the count again). It stops with the state: a
   * rule the owner paused or switched off is no longer evaluated here.
   * True when one was sent. Never throws. */
  async function remindSaleDoubt(
    rule: PositionExitRule,
    op: Operation,
    blind: CostsUnproven,
  ) {
    try {
      const now = d.now();
      // A rule left in this state by a version that kept no record of it:
      // counted from its last write, which is the one that told the owner.
      const parsed = (value: string | undefined) => {
        const at = Date.parse(value ?? "");
        return Number.isFinite(at) && at <= now ? at : undefined;
      };
      const known =
        rule.saleDoubt?.operation === op.id ? rule.saleDoubt : undefined;
      const fallback = parsed(rule.updatedAt) ?? now;
      const since = parsed(known?.since) ?? fallback;
      const toldAt = parsed(known?.toldAt) ?? fallback;
      const due = now - toldAt >= EXIT_SALE_DOUBT_REMINDER_MS;
      // Without a record, it is written at once (its first reminder is due
      // a period after that last write); with one, only when a reminder is.
      if (known && !due) return false;
      const marked = await update(rule, {
        saleDoubt: {
          operation: op.id,
          since: new Date(since).toISOString(),
          toldAt: due ? stamp() : new Date(toldAt).toISOString(),
        },
      });
      if (!marked || !due) return false;
      const kind = rule.trigger?.kind;
      const hours = Math.max(1, Math.floor((now - since) / 3_600_000));
      emit({
        type: "operation-attention",
        level: "warning",
        wallet: rule.wallet,
        pool: rule.pool,
        position: rule.position,
        title: `${kind ? exitKindLabels[kind] : "TP/SL"}: saída ainda esperando você conferir a venda`,
        details: [
          `Há ${hours} h esta saída está parada como "saindo", esperando você: os tokens foram vendidos, mas não dá para comprovar que a venda rendeu SOL. Ela não é concluída sozinha.`,
          saleDoubtLine(blind),
          ...saleDoubtHoldLines(rule),
          "Para resolver: confira a transação no explorador (assinatura abaixo) e o saldo de SOL e do token na carteira. Depois abra a posição e desligue o TP/SL dela: isso encerra a regra e libera o que está em espera.",
          `Enquanto continuar assim, lembro de novo em ${EXIT_SALE_DOUBT_REMINDER_MS / 3_600_000} h.`,
        ],
        signature: blind.signature ?? lastSignature(op),
        // Its own subject: the first notice's cooldown never swallows it.
        subject: `${op.id}:sale-doubt-reminder`,
      });
      void record({
        wallet: rule.wallet,
        category: "automation",
        level: "warning",
        position: rule.position,
        operation: op.id,
        message:
          "TP/SL: lembrete de saída parada com a venda em dúvida (aguarda o dono)",
        data: { record: rule.id, since: new Date(since).toISOString() },
      }).catch(() => undefined);
      return true;
    } catch (error) {
      logSwallowed("position-exit:remindSaleDoubt", error);
      return false;
    }
  }
  return {
    notStarted,
    completedNotice,
    hold,
    unseen,
    remindSaleDoubt,
  };
}
