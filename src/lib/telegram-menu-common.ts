import { saleLadderReach } from "./sale-ladder";
import type { InlineButton } from "./telegram-api";
import { menuData } from "./telegram-menu-codec";

/** The line of a Zap Out's review about a price that falls: the sale goes
 * on with a wider tolerance until the tokens are sold, as far as the
 * ladder goes (the panel says the same, sale-ladder.ts). */
export const ZAP_SELLS_ANYWAY = `📉 Se o preço cair ou faltar liquidez, a venda segue ${saleLadderReach()}; mínimo em SOL não se aplica`;
/** The same line for a dollar-world sale (into USDC). */
export const ZAP_SELLS_ANYWAY_USDC = `📉 Se o preço cair ou faltar liquidez, a venda segue ${saleLadderReach()}; mínimo em USDC não se aplica`;
export const button = (text: string, data: string): InlineButton => ({
  text,
  callback_data: data,
});
export const menuButton = () => button("📊 Início", menuData.home());
export const moreButton = () => button("⬅ Mais", menuData.more());
/** Red: what closes the position (or all of them). Never on anything else. */
export const danger = (item: InlineButton): InlineButton => ({
  ...item,
  style: "danger",
});
/** A small "✖" at the end of the last row of the operations' list: it
 * deletes the message, like the PnL card's "✖ Ocultar". Never on a review or
 * a screen with a decision. */
export const hideButton = () => button("✖", menuData.cardHide());
export const refreshButton = (data: string) =>
  button("🔄 Atualizar", menuData.refresh(data));
export const check = (selected: boolean, text: string) =>
  selected ? `✓ ${text}` : text;
export const clip = (value: string, max = 24) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;
export const pairs = <T>(items: T[]) =>
  items.reduce<T[][]>(
    (rows, item, i) => (
      i % 2 ? rows[rows.length - 1].push(item) : rows.push([item]),
      rows
    ),
    [],
  );

const TRANSPORTS: Record<string, string> = {
  rpc: "RPC",
  jito: "Jito",
  jupiter: "Jupiter",
  sender: "Helius Sender",
};
/** "Jito Ultra", "Jito p75", "RPC"… */
export function transportLabel(transport: string, tip?: string) {
  const name = TRANSPORTS[transport] || transport;
  if (transport !== "jito" || !tip || tip === "fixed") return name;
  return `${name} ${tip === "ultra" ? "Ultra" : tip}`;
}
