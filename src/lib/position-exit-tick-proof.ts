import { saleOutputOf } from "./sale-output";
import type { PositionExitCompletionProof } from "./position-exit-completion";
import { logSwallowed } from "./diagnostic-log";
import type { Operation } from "./types";
import type { TickRun } from "./position-exit-types";
import {
  EXIT_COSTS_UNPROVEN_AFTER_MS,
  EXIT_SALE_DOUBT,
  EXIT_SALE_UNREAD,
  EXIT_SALE_DOUBT_REMINDER_MS,
  EXIT_COMPLETED_UNPROVEN,
  EXIT_COMPLETED_ONLY_RENT,
  EXIT_UNPROVABLE_AFTER_MS,
  EXIT_UNPROVABLE,
  exitKindLabels,
} from "./position-exit-texts";
import {
  isSaleDoubt,
  lastSignature,
  completedMessage,
  saleDoubtLine,
  saleDoubtHoldLines,
} from "./position-exit-helpers";
import type { ExitService } from "./position-exit-context";

/** An exiting rule whose operation is final (position-exit-tick.ts,
 * followPendingOperation): completed once the exit is proven; otherwise the
 * wait for its proof, the doubt over a sale, or an exit that cannot be
 * proven, each told once. The evaluation ends here. */
export async function settleFinishedExit(
  service: ExitService,
  run: TickRun,
  op: Operation,
) {
  const { d, jobs, stamp, emit, record, update, detach } = service;
  const { id, job, trace } = run;
  const rule = run.rule!;
  const proved = await d.completed(op);
  if (jobs.get(id) !== job) return;
  if (!proved) {
    // Sold and final, with a receipt that came without its costs:
    // the proof asked for above cannot arrive. After a few minutes
    // the exit is ended as what it is, and the owner is told.
    let proof: PositionExitCompletionProof = false;
    try {
      proof = (await d.completionProof?.(op)) ?? false;
    } catch (error) {
      logSwallowed("position-exit:tick#2", error);
      /* no proof */
    }
    if (jobs.get(id) !== job) return;
    const blind =
      proof && proof !== "proven" && "costsUnproven" in proof
        ? proof.costsUnproven
        : undefined;
    // Records that can never prove this exit: waited for a few
    // minutes, then told once (below).
    const unprovable =
      proof && proof !== "proven" && "unprovable" in proof
        ? proof.unprovable
        : undefined;
    if (!unprovable) job.unprovableSince = undefined;
    if (!blind) job.costsUnprovenSince = undefined;
    else if (blind.noSol && isSaleDoubt(rule.message)) {
      // Told already (by this process or an earlier one): it
      // waits for the owner, who switches the rule off. He is
      // reminded while it lasts.
      trace.outcome = "sale-doubt";
      if (await service.remindSaleDoubt(rule, op, blind)) trace.reminded = true;
      return;
    } else if (
      d.now() - (job.costsUnprovenSince ??= d.now()) >=
      EXIT_COSTS_UNPROVEN_AFTER_MS
    ) {
      if (blind.noSol) {
        // The wallet's SOL did not grow in a sale whose costs are
        // unknown: it may have yielded nothing. Never ended by
        // itself; the owner is told, once, what to check.
        trace.outcome = "sale-doubt";
        // The state was left and came back (a proof that failed
        // for a while): the owner was told of this very exit, and
        // is told again only by the reminder, at its own pace.
        const before =
          rule.saleDoubt?.operation === op.id ? rule.saleDoubt : undefined;
        const told = await update(rule, {
          message: blind.unreadable ? EXIT_SALE_UNREAD : EXIT_SALE_DOUBT,
          saleDoubt: before ?? {
            operation: op.id,
            since: stamp(),
            toldAt: stamp(),
          },
        });
        if (told && !before) {
          const kind = rule.trigger?.kind;
          emit({
            type: "operation-attention",
            level: "warning",
            wallet: rule.wallet,
            pool: rule.pool,
            position: rule.position,
            title: `${kind ? exitKindLabels[kind] : "TP/SL"}: ${blind.unreadable ? "tokens vendidos, mas o resultado da venda não pôde ser lido" : "tokens vendidos, mas a venda pode não ter rendido SOL"}`,
            details: [
              "As transações desta saída estão finalizadas e os recibos comprovam que os tokens saíram da carteira.",
              saleDoubtLine(blind),
              "Por isso o TP/SL não foi dado como concluído e continua marcado como saindo.",
              ...saleDoubtHoldLines(rule),
              "O que conferir: a transação no explorador (assinatura abaixo), quanto SOL ela trouxe e o saldo de SOL e do token na carteira. Se estiver tudo certo, desligue o TP/SL desta posição para encerrar a regra.",
              `Enquanto continuar assim, lembro você a cada ${EXIT_SALE_DOUBT_REMINDER_MS / 3_600_000} h.`,
            ],
            signature: blind.signature ?? lastSignature(op),
            subject: `${op.id}:sale-doubt`,
          });
          void record({
            wallet: rule.wallet,
            category: "automation",
            level: "warning",
            position: rule.position,
            operation: op.id,
            message: blind.unreadable
              ? "TP/SL: venda finalizada com recibo de valor de SOL ilegível; não concluído sozinho"
              : "TP/SL: venda finalizada com recibo sem custos e sem aumento de SOL; não concluído sozinho",
            data: {
              record: rule.id,
              ...(blind.unreadable
                ? { signature: blind.signature }
                : { solDelta: blind.solDelta }),
            },
          }).catch(() => undefined);
        }
        return;
      }
      trace.outcome = "completed-costs-unproven";
      const ended = await update(rule, {
        state: "completed",
        completionNoticePending: true,
        completionUnproven: {
          receivedSol: blind.solDelta,
          ...(blind.onlyRent ? { onlyRent: blind.onlyRent } : {}),
        },
        message: blind.onlyRent
          ? EXIT_COMPLETED_ONLY_RENT
          : EXIT_COMPLETED_UNPROVEN,
      });
      if (ended) {
        service.completedNotice(ended, op);
        void record({
          wallet: rule.wallet,
          category: "automation",
          level: "warning",
          position: rule.position,
          operation: op.id,
          message:
            "TP/SL concluído com a venda comprovada e o resultado em SOL não comprovado (recibo sem os custos)",
          data: { record: rule.id, atomic: !!op.details.atomicZap },
        }).catch(() => undefined);
      }
      if (ended && jobs.get(id) === job) detach(id);
      return;
    }
    // Told already that its records can never prove it (by this
    // process or an earlier one): it waits for the owner, who
    // switches the rule off, and is not told again, whatever a
    // later reading says. Its message is written back only when
    // something else replaced it ("Retomar"); a proof that arrives
    // still ends it (above).
    if (rule.unprovable?.operation === op.id) {
      trace.outcome = "unprovable";
      if (rule.message !== EXIT_UNPROVABLE)
        await update(rule, { message: EXIT_UNPROVABLE });
      return;
    }
    if (unprovable) {
      trace.outcome = "unprovable";
      trace.unprovable = unprovable;
      if (
        d.now() - (job.unprovableSince ??= d.now()) >=
        EXIT_UNPROVABLE_AFTER_MS
      ) {
        const told = await update(rule, {
          message: EXIT_UNPROVABLE,
          unprovable: { operation: op.id, toldAt: stamp() },
        });
        if (told) {
          const kind = rule.trigger?.kind;
          emit({
            type: "operation-attention",
            level: "warning",
            wallet: rule.wallet,
            pool: rule.pool,
            position: rule.position,
            title: `${kind ? exitKindLabels[kind] : "TP/SL"}: saída feita, mas não comprovada`,
            details: [
              "A retirada e o Zap Out desta saída estão concluídos.",
              unprovable === "unsold"
                ? "Mas um token recebido na retirada ficou sem venda comprovada, e o Zap Out já terminou: nada mais vai vendê-lo."
                : "Mas as quantidades, os valores ou o mínimo registrados não batem com os recibos verificados.",
              "Por isso o TP/SL não foi dado como concluído e continua marcado como saindo. Isso não muda sozinho.",
              ...saleDoubtHoldLines(rule),
              "O que conferir: a operação no histórico (assinatura abaixo) e o saldo dos tokens na carteira. Se estiver tudo certo, desligue o TP/SL desta posição para encerrar a regra.",
              "Este aviso não se repete.",
            ],
            signature: lastSignature(op),
            subject: `${op.id}:unprovable`,
          });
          void record({
            wallet: rule.wallet,
            category: "automation",
            level: "warning",
            position: rule.position,
            operation: op.id,
            message:
              "TP/SL: saída concluída sem prova possível nos registros; não concluído sozinho",
            data: { record: rule.id, reason: unprovable },
          }).catch(() => undefined);
        }
        return;
      }
    }
    const waiting = `Aguardando finalização e comprovação dos tokens convertidos para ${saleOutputOf(op.quote ?? op.input.quote).name}.`;
    // Written once: the same words on every evaluation change
    // nothing the owner reads.
    if (rule.message !== waiting) await update(rule, { message: waiting });
    return;
  }
  const completed = await update(rule, {
    state: "completed",
    completionNoticePending: true,
    message: completedMessage(op),
  });
  if (completed) service.completedNotice(completed, op);
  if (completed && jobs.get(id) === job) detach(id);
  return;
}
