import { uiLocale } from "@/lib/i18n";
// Module-level helpers of the panel (terminal.tsx): formatters, the names
// of the operations, the Histórico columns and the on-demand signing chunk.
import type { SortColumns } from "@/lib/table-sort";
import { numberFormat } from "@/lib/display-format";
import { cardAmount } from "@/lib/card-format";
import { isClaimSale } from "@/lib/claim-sale";
import { operationStateView } from "@/lib/operation-view";
import type { FollowLimits, Operation } from "@/lib/types";
import type { GridToggle } from "../auto-grid-toggle";
import type { createExitTriggerDraft } from "../position-exit-control";
// Transaction signing with an external wallet needs @solana/web3.js: its
// chunk loads on demand (prefetched when such a wallet connects).
export const walletSigning = () => import("@/lib/wallet");
export const money = (n: number | undefined) => cardAmount(n, "usd");
export const number = (n: number, d = 2) =>
  numberFormat({ maximumFractionDigits: d }).format(n);
/** A token amount in a dialog: thousands apart, up to 6 decimals ("37.561818",
 * never nine raw ones), "<0.000001" for dust, the text itself when it is not
 * a number. */
export function tokenFigure(value: string | undefined) {
  const n = Number(value || 0);
  if (!Number.isFinite(n)) return value || "—";
  if (n > 0 && n < 0.000001) return "<0.000001";
  return number(n, 6);
}
export const short = (s: string) =>
  s.length > 14 ? `${s.slice(0, 5)}…${s.slice(-5)}` : s;
/** Scrolls to an element of the page being opened, once it is there (best
 * effort, a few tries). */
export function revealElement(id: string) {
  let tries = 0;
  const look = () => {
    const found = document.getElementById(id);
    if (found?.offsetParent)
      found.scrollIntoView({ block: "center", behavior: "smooth" });
    else if (++tries < 12) setTimeout(look, 250);
  };
  setTimeout(look, 150);
}
/** "Ver a posição" of a finished opening: once the board has the card, it is
 * scrolled to the middle of the screen (best effort, a few tries). */
export function revealPosition(address: string) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return;
  let tries = 0;
  const look = () => {
    const card = document.querySelector(
      `article.position-card[aria-label$=" ${address}"]`,
    );
    if (card) card.scrollIntoView({ block: "center", behavior: "smooth" });
    else if (++tries < 12) setTimeout(look, 500);
  };
  setTimeout(look, 300);
}
export const time = (s: string) =>
  new Date(s).toLocaleTimeString(uiLocale(), {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
  });
export const alertTime = (s?: string) => (s ? time(s) : "agora");
/** "03/11 14:05": a notice of the bot's history may be days old. */
export const dateTime = (s: string) =>
  new Date(s).toLocaleString(uiLocale(), {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
export const actionNames: Record<string, string> = {
  open: "Abrir posição",
  add: "Adicionar liquidez",
  remove: "Retirar liquidez",
  claim: "Coletar taxas",
  close: "Encerrar posição",
  "create-pool": "Criar pool",
  swap: "Swap",
  burn: "Queimar poeira",
  reposition: "Mover faixa para o preço atual",
  reshape: "Redistribuir posição",
};
export const CLAIM_SALE_NAME = "Coletar + vender";
/** The wizard's send button says what it does:
 * it builds and sends at once, with no review screen; only
 * "Coletar + vender" stops at one, and keeps "Revisar venda". */
export const sendButtonLabel = (wizard: string | null) =>
  wizard === "reposition"
    ? "Mover faixa"
    : (wizard && actionNames[wizard]) || "Executar";
export const operationName = (op: Operation) =>
  isClaimSale(op) ? CLAIM_SALE_NAME : actionNames[op.input.action];
/** "Pool" of a Histórico row (the name, else the short pool address). */
export const ledgerPoolName = (op: Operation) =>
  String(
    op.details.name || short(op.input.pool || String(op.details.pool || "")),
  );
/** Net SOL of a Histórico row, undefined without events ("—"). */
export const ledgerSolFlow = (op: Operation) =>
  op.events?.length
    ? op.events.reduce((s, e) => s + Number(e.solDelta), 0)
    : undefined;
/** Sortable columns of the Histórico table (latest first by default). */
export const LEDGER_COLUMNS: SortColumns<Operation> = {
  time: { value: (op) => new Date(op.createdAt), first: "desc" },
  operation: { value: operationName, first: "asc" },
  pool: { value: ledgerPoolName, first: "asc" },
  flow: { value: ledgerSolFlow, first: "desc" },
  state: { value: (op) => operationStateView(op).label, first: "asc" },
};
/** What a deposit wizard left for a swap needs to come back as it was
 * (swap-return.ts): the opening fields the Auto Grid governs and the rest. */
export type DepositFields = {
  grid: GridToggle<ReturnType<typeof createExitTriggerDraft>>;
  upper: number;
  followLimits: FollowLimits;
  amountY: string;
};
