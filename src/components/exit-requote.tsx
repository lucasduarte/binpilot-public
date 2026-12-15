import { uiText } from "@/lib/i18n";
import Decimal from "decimal.js";
import type { ExitPreview, Operation } from "@/lib/types";
import { canRequoteExit } from "@/lib/exit-requote-policy";
import { formatNumber } from "@/lib/display-format";
import { fmtQuoteAmount } from "@/lib/quote";

export function exitReviewExpired(op: Operation, now: number) {
  const expires = Date.parse(op.expiresAt);
  const quote = op.details.atomicZap
    ? Date.parse(op.exitPreview?.quotedAt || "") + 30000
    : Infinity;
  return (
    !Number.isFinite(expires) ||
    Number.isNaN(quote) ||
    now >= Math.min(expires, quote)
  );
}

/** A Zap Out review renews its own quote while it is on screen: at most
 * this many times in a row, so a forgotten screen does not spend the
 * Jupiter quota forever (then "Recalcular cotação" as before). */
export const AUTO_REQUOTE_MAX = 10;
/** Renew now: the review is expired, still a review that can be requoted,
 * on a visible screen, with nothing being built, signed or sent, and the
 * renewals in a row are not used up. */
export function shouldAutoRequote(input: {
  op: Operation | null | undefined;
  now: number;
  wizardOpen: boolean;
  busy: boolean;
  visible: boolean;
  renewed: number;
}) {
  const { op } = input;
  return (
    !!op &&
    input.wizardOpen &&
    input.visible &&
    !input.busy &&
    op.status === "review" &&
    canRequoteExit(op) &&
    !!op.reviewHash &&
    input.renewed < AUTO_REQUOTE_MAX &&
    exitReviewExpired(op, input.now)
  );
}

const solText = (value: Decimal) =>
  formatNumber(value.toNumber(), { maximumFractionDigits: 9 });
/** The value as the screen shows it (9 digits), back as a number. */
const shownSol = (value: Decimal) =>
  new Decimal(solText(value).replace(/,/g, ""));
export function requoteChangeText(
  before: Pick<ExitPreview, "expectedOutputSol"> | undefined,
  after: Pick<ExitPreview, "expectedOutputSol" | "quote"> | undefined,
) {
  let old: Decimal, now: Decimal;
  try {
    old = shownSol(new Decimal(before?.expectedOutputSol ?? "NaN"));
    now = shownSol(new Decimal(after?.expectedOutputSol ?? "NaN"));
  } catch {
    return undefined;
  }
  if (!old.isFinite() || !now.isFinite() || now.eq(old)) return undefined;
  const diff = now.minus(old);
  // A dollar-world exit is quoted in USDC: the amounts are US$.
  if (after?.quote === "USDC") {
    const usd = (value: Decimal) => fmtQuoteAmount("USDC", value.toNumber());
    return `Cotação atualizada: ≈ ${usd(now)} (antes ${usd(old)}; ${diff.isNegative() ? "−" : "+"}${usd(diff.abs())})`;
  }
  return `Cotação atualizada: ≈ ${solText(now)} SOL (antes ${solText(old)}; ${diff.isNegative() ? "−" : "+"}${solText(diff.abs())} SOL)`;
}
/** The note in privacy mode ("Ocultar saldos"): that the quote changed,
 * without its amounts, as the rest of the review hides them. */
export const REQUOTE_CHANGE_HIDDEN = "Cotação atualizada. Valores ocultos.";

export type RequoteMark = { opId: string; text: string };
/** The mark after a renewal of review `sourceId` into `opId`: the change
 * it made to the expected SOL; with none, the last mark of that review is
 * carried on (its value is still the one on screen); anything else is
 * dropped. */
export function nextRequoteMark(
  last: RequoteMark | null,
  sourceId: string,
  opId: string,
  change: string | undefined,
): RequoteMark | null {
  if (change) return { opId, text: change };
  return last?.opId === sourceId ? { ...last, opId } : null;
}

export function ExitRequote({
  operation,
  now,
  busy,
  onRequote,
  auto = false,
  change,
  hidden = false,
}: {
  operation: Operation;
  now: number;
  busy: boolean;
  onRequote: () => void;
  /** The quote renews itself while this screen is open. */
  auto?: boolean;
  /** requoteChangeText of the last renewal that changed the expected SOL
   * of this review. */
  change?: string;
  /** Privacy mode: the change is said without its amounts. */
  hidden?: boolean;
}) {
  if (!canRequoteExit(operation)) return null;
  const expired = exitReviewExpired(operation, now);
  const seconds = Math.max(
    0,
    Math.ceil(
      (Math.min(
        Date.parse(operation.expiresAt),
        operation.details.atomicZap
          ? Date.parse(operation.exitPreview?.quotedAt || "") + 30000
          : Infinity,
      ) -
        now) /
        1000,
    ),
  );
  return (
    <div className={`notice exit-requote ${expired ? "amber" : ""}`}>
      <div>
        <strong>
          {expired
            ? uiText("Cotação expirada")
            : uiText(
                `Revisão válida por ${Number.isFinite(seconds) ? seconds : 0}s`,
              )}
        </strong>
        {expired && !auto && <p>{uiText("Recalcule antes de executar.")}</p>}
        {auto && (
          <p>
            {uiText(
              "A cotação se atualiza sozinha enquanto esta tela estiver aberta.",
            )}
          </p>
        )}
        {change && (
          <p className="exit-requote-change" role="status">
            {hidden ? uiText(REQUOTE_CHANGE_HIDDEN) : uiText(change)}
          </p>
        )}
      </div>
      <button
        className="button small"
        disabled={busy || !operation.reviewHash}
        onClick={onRequote}
      >
        {busy ? uiText("Aguarde…") : uiText("Recalcular cotação")}
      </button>
    </div>
  );
}

export function AtomicZapStatus({ operation }: { operation: Operation }) {
  if (!operation.input.zapOut) return null;
  if (operation.details.atomicZap)
    return (
      <div className="notice atomic-zap-status">
        <div>
          <strong>
            {uiText("Saída atômica · uma transação")}
            {operation.details.atomicZapRoute === "meteora"
              ? uiText(" · via pool Meteora")
              : operation.details.atomicZapRoute === "jupiter"
                ? uiText(" · via Jupiter")
                : ""}
          </strong>
          <p>
            {uiText("Se a venda falhar, a retirada também será revertida.")}
          </p>
        </div>
      </div>
    );
  const reason = operation.details.atomicZapFallbackReason;
  if (typeof reason !== "string" || !reason) return null;
  return (
    <div className="notice amber atomic-zap-status">
      <div>
        <strong>{uiText("Saída em etapas")}</strong>
        <p>
          {uiText(reason)}{" "}
          {uiText(
            "A retirada confirma antes da venda; a venda pode ficar pendente se a rota falhar.",
          )}
        </p>
      </div>
    </div>
  );
}
