import {
  escapeHtml,
  CARD_LINE_MAX,
  CARD_LINKS_WIDTH,
  fitLine,
} from "./telegram-format";
import {
  keepSymbol,
  SWEEP_KEEP_MAX,
  sweepAlwaysProtected,
  type SweepKeepToken,
} from "./wallet-sweep";
import { FAST_CARD_MARK } from "./telegram-menu-prefs-chips";

/** The card's mark of a keep list that cannot be read: never "nothing
 * marked" for a list that may hold this pool's token. */
export const KEEP_UNREADABLE_MARK = "📌 ilegível";
/** The card's last line, always one phone line and always there: what the
 * position has pending, ⚡ Modo rápido, the tokens marked not to sell (or a
 * list that cannot be read) and the links. Each says less before any is
 * dropped. Keeping them on this line means none of them moves the buttons
 * when it comes or goes. */
export function cardFootLine(input: {
  blocking?: boolean;
  fast?: boolean;
  /** Symbols marked; null: the list could not be read. */
  kept: readonly string[] | null;
  links: string;
  /** When the card's numbers were read ("14:32"), at the end of the line. */
  time?: string;
}) {
  const { kept } = input;
  const names = kept?.join(" e ");
  const room =
    CARD_LINE_MAX -
    CARD_LINKS_WIDTH -
    3 -
    (input.time ? input.time.length + 3 : 0);
  // The bare sign only where the word leaves no room for the others.
  const pending = ["⚠️ Operação pendente", "⚠️ Op. pendente", "⚠️ Pendente"];
  const parts = (bare: boolean) => [
    ...(input.blocking ? [bare ? ["⚠️"] : pending] : []),
    ...(input.fast ? [[FAST_CARD_MARK, "⚡"]] : []),
    ...(kept === null
      ? [[KEEP_UNREADABLE_MARK, "📌 ?"]]
      : names
        ? [[`📌 ${names}`, "📌"]]
        : []),
  ];
  const worded = parts(false);
  const shortest = worded.map((forms) => forms.at(-1)).join(" · ");
  const head = worded.length
    ? escapeHtml(fitLine("", parts(shortest.length > room), room))
    : "";
  return `${head}${head ? " · " : ""}${input.links}${input.time ? ` · ${input.time}` : ""}`;
}
/** A bulk row whose plan keeps something else than its review showed. */
export const KEEP_CHANGED =
  "a lista de tokens marcados mudou desde a revisão: revise de novo";
/** The pool's tokens the owner can mark (neither SOL nor a stable: those
 * are always protected), with the symbol as it is safe to show. */
export function keepSides(
  pool: {
    x: { mint: string; symbol: string };
    y: { mint: string; symbol: string };
  },
  keep: readonly SweepKeepToken[],
) {
  return (["x", "y"] as const)
    .map((side) => ({ side, ...pool[side] }))
    .filter(
      (token, index, all) =>
        !sweepAlwaysProtected(token.mint) &&
        all.findIndex((other) => other.mint === token.mint) === index,
    )
    .map((token) => ({
      side: token.side,
      mint: token.mint,
      symbol: keepSymbol(token.symbol, token.mint),
      kept: keep.some((item) => item.mint === token.mint),
    }));
}
/** The toast of "🔒 Não vender X" / "🔓 Vender X". */
export const keepToast = (symbol: string, kept: boolean) =>
  kept
    ? `🔒 ${symbol}: varredura, Zap Out e TP/SL deixam de vender; no stop loss fica na carteira, exposto ao preço. Uma saída já revisada ou em andamento ainda vende.`
    : `🔓 ${symbol} volta a ser vendido pela varredura, pelo Zap Out e pelo TP/SL. Uma saída já em andamento não muda.`;
/** A tap on "🔒 Não vender" / "🔓 Vender" of a card drawn before another
 * tap: it asks for what is already so, and nothing is written. */
export const keepAlready = (symbol: string, kept: boolean) =>
  kept
    ? `🔒 ${symbol} já está marcado para não vender: nada mudou.`
    : `🔓 ${symbol} já é vendido nas saídas: nada mudou.`;
/** "🔒 Não vender" right after "⚙️ Mais" was opened (or after the previous
 * tap on it) takes a second tap: a double tap on "⚙️ Mais" once landed on
 * it. "🔓 Vender" is never held. */
export const KEEP_CONFIRM_MS = 5_000;
/** The confirming tap comes at least this long after "toque de novo" (a
 * double or triple tap is not a confirmation). */
export const KEEP_CONFIRM_GAP_MS = 1_000;
export const KEEP_CONFIRM =
  "Toque de novo para confirmar: o token não será vendido nas saídas.";
/** The toast of a tap on a list that cannot be read: nothing changed. */
export const KEEP_UNREADABLE_TOAST =
  "⚠️ Não consegui ler a lista de tokens marcados para não vender: nada mudou. Tente de novo; se continuar, veja ⚙️ Ajustes → 🧹 Varredura automática.";
export const KEEP_FULL = `Limite de ${SWEEP_KEEP_MAX} tokens marcados. Tire um em ⚙️ Ajustes → 🧹 Varredura automática.`;
/** "🔓 Vender" (on a card or in Ajustes) of the token of an Auto Grid
 * that still runs: refused, its token is never sold while it does
 * (auto-grid/README.md 3.7). `name`: "Auto Grid". */
export const keepGridHeld = (symbol: string, name: string) =>
  `🔒 ${symbol} é o token de um ${name} em andamento: fica marcado para não vender até você encerrar o ${name}. Nada mudou.`;
/** "🗑 Refazer a lista" done: what the list starts over with. */
export const keepResetToast = (grids: number) =>
  grids
    ? `🗑 Lista refeita: ficou só o token de ${grids === 1 ? "um Auto Grid em andamento" : `${grids} Auto Grids em andamento`}. Marque de novo os outros na posição (🔒 Não vender).`
    : "🗑 Lista refeita, vazia: nenhum token está marcado. Marque de novo na posição (🔒 Não vender).";
/** The card's switch: how the rule is, then what a tap does. */
export const feesAboveSwitchLabel = (on: boolean) =>
  `💸 Taxas ao sair por cima: ${on ? "on · desligar" : "off · ligar"}`;
/** The toast of that switch. */
export const feesAboveToast = (on: boolean) =>
  on
    ? "💸 Ligado: ao sair da faixa por cima, coleta as taxas e vende o token."
    : "💸 Desligado: as taxas ficam na posição até você coletar.";
/** A tap on the switch of a card that no longer shows the rule as it is
 * (the card was drawn before another tap): it asks for what is already so. */
export const feesAboveAlready = (on: boolean) =>
  `💸 Já está ${on ? "ligado" : "desligado"}: nada mudou.`;
/** After the owner switches it off, a tap that would switch it on again is
 * not applied for this long: the card is redrawn with the opposite button in
 * the same place, and a second tap meant for "off" lands on it. Switching
 * off is never held. */
export const FEES_ABOVE_REARM_MS = 5_000;
/** The answer to the first such tap; the next one is applied (the bot
 * remembers the first: after a restart it is the first again). */
export const FEES_ABOVE_JUST_OFF =
  "💸 Acabou de desligar: continua desligado. Toque de novo se quiser ligar.";
/** The same hold for the Auto Grid dual's switches ("🤖 Automações" of its
 * card): after the owner pauses it, or switches a direction or the automatic
 * rebalance off, the first tap that would undo it inside this window is
 * answered with `dualJustOff` and the next one is applied. Switching off is
 * never held. */
export const DUAL_REARM_MS = FEES_ABOVE_REARM_MS;
export const dualJustOff = (part: "up" | "down" | "auto" | "pause") =>
  part === "pause"
    ? "⏸ Acabou de pausar: continua pausado. Toque de novo se quiser retomar."
    : `${part === "up" ? "⬆️" : part === "down" ? "⬇️" : "🔁"} Acabou de desligar: continua desligado. Toque de novo se quiser ligar.`;
export const KEEP_PROTECTED =
  "Esse token já é protegido: a varredura nunca o vende.";
