import { logSwallowed } from "./diagnostic-log";
import {
  keepShown,
  OUTSIDE_POLL_MS,
  refreshOutside,
  type OutsideWallet,
} from "./outside-wallet";
import { formatLocalTime, tokenName } from "./telegram-format";
import { menuData, menuOnly, textScreen, type Screen } from "./telegram-menu";
import { outsideScreen, type OutsideHome } from "./telegram-menu-outside";
import { menuButton } from "./telegram-menu-common";
import { sameRef, telegramRef } from "./telegram-store";
import { bounded } from "./telegram-bot-lines";
import type { BotContext } from "./telegram-bot-context";
import type { Position } from "./types";

/** How long a tap waits for the wallets shown from outside: neither the
 * owner's home nor his next tap (one at a time) is held by theirs. */
const OUTSIDE_WAIT_MS = 4_000;

/** The saved wallets shown beside the owner's (outside-wallet.ts) in the
 * bot: read apart, looked up apart (their own refs) and drawn apart. Nothing
 * that numbers, sums, prepares or sends in the bot ever gets a position from
 * here. */
export function createBotOutside(bot: BotContext) {
  const { d } = bot;
  /** What is known of each: a round changes it wallet by wallet, and one
   * that did not answer keeps what it had, with its time. */
  let last: OutsideWallet[] = [];
  let reading: Promise<boolean> | undefined;
  const own = () => [d.wallet()];
  /** A round of reads; the one running answers for every tap. False: not
   * even the saved list was read. */
  function read() {
    const source = d.outside!;
    return (reading ??= refreshOutside({
      list: source.saved,
      read: source.read,
      own: own(),
      previous: last,
      show: (wallets) => (last = wallets),
      stopped: () => false,
    })
      .then(() => true)
      .catch((error) => {
        logSwallowed("telegram-bot:outside", error);
        return false;
      })
      .finally(() => {
        reading = undefined;
      }));
  }
  /** What is known, for the wallets switched on NOW: a round still running
   * began with the list of then. */
  async function known() {
    let shown = last;
    try {
      shown = keepShown(last, await d.outside!.saved(), own());
    } catch (error) {
      logSwallowed("telegram-bot:outsideKnown", error);
    }
    return shown;
  }
  const timeOf = (wallet: OutsideWallet) => {
    const at = wallet.updatedAt ? Date.parse(wallet.updatedAt) : NaN;
    return Number.isFinite(at) ? { time: formatLocalTime(at) } : {};
  };
  const young = (wallet: OutsideWallet) =>
    !wallet.failed &&
    d.now() - Date.parse(wallet.updatedAt ?? "") < OUTSIDE_POLL_MS;
  const subject = (position: Position) =>
    `outside:${position.outside?.wallet}:${position.address}`;
  /** Their blocks on the home. Never fails; a wallet with nothing read yet
   * says so. */
  async function outsideHome(chatId: number): Promise<OutsideHome[]> {
    if (!d.outside) return [];
    let wallets = await known();
    // As often as the Painel reads them, not at each tap on the home.
    if (!wallets.every(young)) {
      await bounded(read(), OUTSIDE_WAIT_MS, false);
      wallets = await known();
    }
    if (!wallets.length) return [];
    await bot.withSymbols(
      wallets.flatMap((w) => (w.positions ?? []).map((p) => p.pool)),
    );
    const secret = await bot.refSecret();
    return wallets.map((wallet) => ({
      label: wallet.label,
      ...(wallet.positions
        ? {
            positions: wallet.positions,
            refs: wallet.positions.map((p) =>
              telegramRef(secret, chatId, subject(p)),
            ),
          }
        : {}),
      ...timeOf(wallet),
      ...(wallet.failed ? { failed: true } : {}),
    }));
  }
  /** One of their cards, by its own ref: a ref of the owner's position finds
   * nothing here, and one of these finds nothing in `locate`. Walking from
   * one to the next draws what was just read; 🔄 (`again`) reads. `toast`:
   * that read did not answer, so the numbers are the ones of before. */
  async function outsideView(
    chatId: number,
    ref: string,
    again: boolean,
  ): Promise<{ screen: Screen; toast?: string }> {
    if (!d.outside) return { screen: textScreen(OUTSIDE_GONE, menuOnly()) };
    const secret = await bot.refSecret();
    const refOf = (position: Position) =>
      telegramRef(secret, chatId, subject(position));
    const look = async () => {
      const wallets = await known();
      const all = wallets.flatMap((wallet) =>
        (wallet.positions ?? []).map((position) => ({ wallet, position })),
      );
      return {
        wallets,
        all,
        at: all.findIndex((x) => sameRef(ref, refOf(x.position))),
      };
    };
    let seen = await look();
    let answered = true;
    const before = seen.all[seen.at]?.wallet;
    if (again || !before || !young(before)) {
      const done = await bounded(read(), OUTSIDE_WAIT_MS, false);
      seen = await look();
      answered = done && !seen.all[seen.at]?.wallet.failed;
    }
    const { wallets, all, at } = seen;
    if (at < 0)
      return {
        // Closed only when every wallet answered.
        screen: wallets.every((w) => w.positions)
          ? textScreen(OUTSIDE_GONE, menuOnly())
          : textScreen("Não consegui ler as posições dela agora.", [
              [
                {
                  text: "🔁 Tentar de novo",
                  callback_data: menuData.outside(ref),
                },
              ],
              [menuButton()],
            ]),
      };
    const { wallet, position } = all[at];
    await bot.withSymbols(all.map((x) => x.position.pool));
    const beside = (step: number) => {
      const other = all[(at + step + all.length) % all.length].position;
      return { ref: refOf(other), name: tokenName(other) };
    };
    const { time } = timeOf(wallet);
    return {
      screen: outsideScreen({
        position,
        label: wallet.label,
        ref,
        marketCapUsd: await bot.capOf(position.pool),
        ...(time ? { time } : {}),
        ...(all.length > 1
          ? { around: { previous: beside(-1), next: beside(1) } }
          : {}),
      }),
      ...(again && !answered
        ? {
            toast: `A leitura não respondeu: os números são das ${time ?? "—"}.`,
          }
        : {}),
    };
  }
  return { outsideHome, outsideView };
}
const OUTSIDE_GONE =
  "Essa posição não está mais aberta, ou a carteira saiu do Telegram.";
