import type { MenuAction } from "./telegram-menu";
import { textScreen } from "./telegram-menu";
import { menuData } from "./telegram-menu-codec";
import { button } from "./telegram-menu-common";
import { floorProblemScreen, floorScreen } from "./telegram-menu-floor";
import { type MenuRun, goneScreen } from "./telegram-bot-menu-run";

/** "🪜 Próximo andar" taps (telegram-menu-floor.ts): its screen with the
 * floor read now (and its width chips), and "✅ Abrir andar", which signs
 * with the vault: it runs in the background (it may take a few minutes) and
 * the result comes as a message. */

type FloorTap = Extract<MenuAction, { type: "floor" | "floorOpen" }>;

export const FLOOR_UNAVAILABLE =
  "O próximo andar não está disponível neste bot.";

export async function runFloorTap(
  run: MenuRun,
  tap: FloorTap,
): Promise<string | void> {
  const { bot, chatId, render, ref, located } = run;
  if (!located) return void (await render(goneScreen()));
  const floors = bot.d.floors;
  if (!floors) return FLOOR_UNAVAILABLE;
  const source = located.position.address;
  if (tap.type === "floor") {
    const result = await floors
      .preview({
        source,
        ...(tap.width !== undefined ? { width: tap.width } : {}),
      })
      .catch((error) => ({ ok: false, message: bot.failure(error) }) as const);
    // "✅ Abrir andar" waits for this screen (INSTANT_TAPS): its clock.
    bot.noteFreshScreen(
      chatId,
      await render(
        "preview" in result && result.preview
          ? floorScreen({ ref, preview: result.preview })
          : floorProblemScreen(ref, result.message),
      ),
    );
    return;
  }
  void bot.audit(
    "Telegram: abrir próximo andar",
    { source, width: tap.width, minBin: tap.minBin, lamports: tap.lamports },
    "info",
    located.wallet,
  );
  await render(
    textScreen(
      "🪜 Abrindo o próximo andar… Pode levar alguns minutos; o resultado chega numa mensagem.",
      [[button("⬅ Posição", menuData.position(ref))]],
    ),
  );
  // In the background: an opening waits for its landing.
  void (async () => {
    let message: string;
    try {
      const result = await floors.open({
        source,
        width: tap.width,
        seen: {
          minBin: tap.minBin,
          maxBin: tap.minBin + tap.width - 1,
          lamports: tap.lamports,
        },
      });
      message = `${result.ok ? "✅" : result.pending ? "⏳" : "❌"} ${result.message}`;
    } catch (error) {
      message = `❌ ${bot.failure(error)}`;
    }
    await bot.send(chatId, message.slice(0, 900)).catch(() => undefined);
  })();
  return "Abrindo o andar…";
}
