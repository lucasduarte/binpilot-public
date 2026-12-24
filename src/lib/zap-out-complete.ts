import { countOf } from "./plural";
import Decimal from "decimal.js";
import { isFeesAboveSale } from "./fees-above-policy";
import { leftUnsold } from "./sale-dust";
import { keptSummary, RENT_UNPROVEN_NOTE, turns, ZapOutPause } from "./zap-out";
import type { ZapCycle } from "./zap-out-cycle";
import type { Operation } from "./types";
/** No token left to try (zap-out.ts, runZapOut): a pause when some are
 * pending, else the Zap Out completed with its final message. */
export async function completeZapOut(c: ZapCycle): Promise<Operation> {
  const { op, out, protective, onLadder, save } = c;
  const pending = op.zapOut.tokens.filter((t) => !t.completed);
  if (pending.length)
    throw new ZapOutPause(
      pending.every(onLadder)
        ? // The reason reaches the phone, not only the panel.
          `${protective ? "Venda de proteção" : "Venda"} pausada com ${countOf(pending.length, "token", "tokens")} na carteira. ${pending
            .map(
              (t) =>
                `${t.mint.slice(0, 4)}…${t.mint.slice(-4)}: ${t.pauseReason || "pausado"}`,
            )
            .join(" ")}`.slice(0, 900)
        : "Conversões disponíveis concluídas. Tokens pendentes preservados; revise as rotas e retome dentro dos mesmos limites.",
    );
  turns.delete(op.id);
  const before = structuredClone(op);
  op.zapOut.state = "completed";
  const workflowStartedAt = op.metrics?.workflowStartedAt;
  const workflowCompletedAt =
    op.metrics?.workflowCompletedAt ?? new Date(Date.now()).toISOString();
  const workflowMs =
    Date.parse(workflowCompletedAt) - Date.parse(workflowStartedAt || "");
  if (workflowStartedAt && Number.isFinite(workflowMs) && workflowMs >= 0)
    op.metrics = { ...op.metrics, workflowCompletedAt, workflowMs };
  const keptText = keptSummary(op);
  // Every token to sell was left without a sale (dust, or gone from the
  // wallet): nothing was sold, and the lines below say why.
  const noneSold =
    op.zapOut.tokens.length > 0 && op.zapOut.tokens.every(leftUnsold);
  op.zapOut.message =
    op.input.action === "claim"
      ? isFeesAboveSale(op)
        ? `Taxas ao sair por cima: ${noneSold ? "nada vendido" : `tokens coletados vendidos para ${out.name}`}.${keptText ? ` ${keptText}.` : ""}`
        : op.zapOut.tokens.length
          ? `Coletar + vender concluído: ${noneSold ? "nada vendido" : `tokens coletados vendidos para ${out.name}`}.${keptText ? ` ${keptText}.` : ""}`
          : "Coleta concluída: nada a vender; os tokens ficam na carteira."
      : keptText
        ? op.zapOut.tokens.length && !noneSold
          ? `Zap Out concluído: liquidez retirada e os demais tokens convertidos para ${out.name}. ${keptText}.`
          : `Zap Out concluído: liquidez retirada. ${keptText}; nada ${noneSold ? "vendido" : "a vender"}.`
        : noneSold
          ? "Zap Out concluído: liquidez retirada."
          : `Zap Out concluído: liquidez retirada e tokens recebidos convertidos para ${out.name}.`;
  const outside = op.zapOut.tokens.filter(
    (t) => t.outside && t.outside.held !== t.outside.amount,
  );
  if (outside.length)
    op.zapOut.message += ` ${outside
      .map(
        (t) =>
          `${t.mint.slice(0, 4)}…${t.mint.slice(-4)}: ${new Decimal(t.outside!.held).isZero() ? "já não estava na carteira" : `só ${t.outside!.held} de ${t.outside!.amount} ainda estavam na carteira`} (vendido ou movido fora desta venda).`,
      )
      .join(" ")}`;
  const dust = op.zapOut.tokens.filter((t) => t.dust);
  if (dust.length)
    op.zapOut.message += ` ${dust
      .map(
        (t) =>
          `${t.mint.slice(0, 4)}…${t.mint.slice(-4)}: poeira (${t.amount}, cerca de ${t.dust!.expectedOutput} ${out.name}) deixada na carteira; vender custaria mais que o valor.`,
      )
      .join(" ")}`;
  if (op.zapOut.rentUnproven) op.zapOut.message += ` ${RENT_UNPROVEN_NOTE}`;
  op.recovery = {
    state: "stopped",
    renewals: op.recovery?.renewals || 0,
    message: op.zapOut.message,
  };
  return save(before);
}
