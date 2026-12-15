import { gridSolSide } from "./grid-mirror";
import { isFollowActive } from "./rule-state";
import { followDraftNext, followMovesNow } from "./range-follow-trigger";
import { pairName, userErrorText } from "./telegram-format";
import {
  type MenuTap,
  gridOnDoneScreen,
  gridOnReviewScreen,
  gridOnScreen,
} from "./telegram-menu";
import type { AutoGridActivationPreview } from "./auto-grid-activation";
import type { RangeFollowRule } from "./types";
import {
  TELEGRAM_MENU_TTL_MS,
  LOCKED,
  FOLLOW_SAVED,
  FOLLOW_SAVED_MOVES,
  FOLLOW_STILL_ON,
  FOLLOW_TYPE_HINTS,
} from "./telegram-bot-texts";
import { byAddress } from "./telegram-bot-lines";
import { type MenuRun, goneScreen } from "./telegram-bot-menu-run";

type FollowTap = Extract<
  MenuTap,
  {
    type:
      | "followOld"
      | "follow"
      | "followSet"
      | "followType"
      | "followSave"
      | "followStop"
      | "followOff"
      | "rebalanceNow"
      | "gridOn"
      | "gridOnSet"
      | "gridOnReview"
      | "gridOnGo";
  }
>;

/** Acompanhar (the follower) and the activation of an Auto Grid on a
 * position. One tap of runMenu (telegram-bot-menu.ts); resolves to a toast
 * when the tap confirms itself. */
export async function runFollowTap(
  run: MenuRun,
  tap: FollowTap,
): Promise<string | void> {
  const { bot, chatId, messageId, render, ref, atPosition, located } = run;
  const { d } = bot;
  switch (tap.type) {
    case "followOld": {
      // The on/off toggle of a card drawn before this screen existed.
      // It no longer switches anything: with the rule on, that is said,
      // so the tap never passes for a pause.
      if (!located) return void (await render(goneScreen()));
      await render(await bot.followView(located, ref));
      const still = (await bot.rulesFor(located.wallet))?.followers.find(
        (r) => r.position === located.position.address,
      );
      return isFollowActive(still) ? FOLLOW_STILL_ON : undefined;
    }
    case "follow":
    case "followSet":
      // The follower's screen: what it does and its chips. Nothing is
      // written here (a chip only redraws it with its own choice).
      if (!located) return void (await render(goneScreen()));
      await render(
        await bot.followView(
          located,
          ref,
          tap.type === "followSet" ? tap.draft : undefined,
        ),
      );
      return;
    case "followType": {
      if (!located) return void (await render(goneScreen()));
      const [question, placeholder] = FOLLOW_TYPE_HINTS[tap.field];
      await bot.askFor(
        chatId,
        {
          kind: "follow",
          address: located.position.address,
          ref,
          field: tap.field,
          draft: tap.draft,
          expiresAt: d.now() + TELEGRAM_MENU_TTL_MS,
          card: messageId,
        },
        question,
        placeholder,
      );
      return;
    }
    case "followSave": {
      const address = located!.position.address;
      const rule = (await bot.rulesFor(located!.wallet)).followers.find(
        (r) => r.position === address,
      );
      // Off: turning it on moves capital later, so it is a review, with
      // exactly what this card showed.
      if (!isFollowActive(rule)) {
        await bot.writeCommand(
          chatId,
          {
            name: "seguir",
            position: byAddress(address),
            enable: true,
            trigger: tap.draft,
          },
          atPosition,
        );
        return;
      }
      if (!d.followers.update) return "Indisponível neste engine.";
      let saved: unknown;
      try {
        saved = await d.followers.update(located!.wallet, address, tap.draft);
      } catch (error) {
        return userErrorText(error, [bot.currentToken]);
      }
      void bot.audit(
        `Telegram: Acompanhar ajustado ${pairName(located!.position.pool)}`,
        { position: address, trigger: tap.draft },
        "info",
        located!.wallet,
      );
      await render(await bot.followView(located!, ref));
      // What saving did with the price where it is: a choice the price
      // already satisfies moves at the next observation, and that is
      // what the toast says (never "segue ligada" alone).
      const now = (saved ?? rule) as RangeFollowRule;
      const moves =
        now.state === "watching" &&
        !now.inRangeSince &&
        Number.isSafeInteger(now.maxBin) &&
        Number.isSafeInteger(now.anchor) &&
        followMovesNow(
          followDraftNext(
            now,
            tap.draft,
            located!.position.activeId,
            located!.position.pool.binStep,
          ),
        );
      return moves ? FOLLOW_SAVED_MOVES : FOLLOW_SAVED;
    }
    case "followStop":
      await bot.writeCommand(
        chatId,
        {
          name: "seguir",
          position: byAddress(located!.position.address),
          enable: false,
        },
        atPosition,
      );
      return;
    case "followOff":
      await bot.writeCommand(
        chatId,
        {
          name: "seguir",
          position: byAddress(located!.position.address),
          enable: false,
          confirmed: true,
        },
        atPosition,
      );
      return;
    case "rebalanceNow":
      await bot.writeCommand(
        chatId,
        {
          name: "rebalancear",
          position: byAddress(located!.position.address),
        },
        atPosition,
      );
      return;
    case "gridOn":
    case "gridOnSet":
      // The choice of "🔁 Ativar Auto Grid": its chips only redraw it.
      // Nothing is read from the chain or written here.
      if (!located) return void (await render(goneScreen()));
      await render(
        gridOnScreen({
          position: located.position,
          rules: await bot.rulesFor(located.wallet),
          ref,
          ...(tap.type === "gridOnSet" ? { draft: tap.draft } : {}),
        }),
      );
      return;
    case "gridOnReview": {
      // The engine reads the position and judges the choice; nothing is
      // stored or kept until ✅ Ativar.
      const activation = d.followers.gridActivation;
      if (!activation) return "Indisponível neste engine.";
      if (!located) return void (await render(goneScreen()));
      let preview: AutoGridActivationPreview;
      try {
        preview = await activation.preview(
          located.wallet,
          located.position.address,
          {
            choice: tap.draft,
            grant: d.vault()?.grant,
            priorityFeeLamports: (await bot.prefsOf()).priorityFeeLamports,
          },
        );
      } catch (error) {
        return userErrorText(error, [bot.currentToken]);
      }
      // ✅ Ativar waits for this screen to settle (INSTANT_TAPS).
      bot.noteFreshScreen(
        chatId,
        await render(
          gridOnReviewScreen({
            position: located.position,
            ref,
            draft: tap.draft,
            preview,
          }),
        ),
      );
      return;
    }
    case "gridOnGo": {
      const activation = d.followers.gridActivation;
      const vault = d.vault();
      if (!activation) return "Indisponível neste engine.";
      if (!vault) return LOCKED;
      const { position, wallet: owner } = located!;
      try {
        await activation.enable(
          owner,
          vault.grant,
          position.address,
          tap.draft,
          (await bot.prefsOf()).priorityFeeLamports,
          tap.expected,
          // The grid's token: Y in a SOL-TOKEN pool (grid-mirror.ts).
          {
            symbol: gridSolSide({
              mintX: position.pool.x.mint,
              mintY: position.pool.y.mint,
            })
              ? position.pool.y.symbol
              : position.pool.x.symbol,
          },
        );
      } catch (error) {
        await render(
          gridOnDoneScreen({
            position,
            ref,
            draft: tap.draft,
            refusal: userErrorText(error, [bot.currentToken]),
          }),
        );
        return "Nada foi ativado.";
      }
      void bot.audit(
        `Telegram: Auto Grid ativado em ${pairName(position.pool)}`,
        { position: position.address, choice: tap.draft },
        "info",
        owner,
      );
      await render(gridOnDoneScreen({ position, ref, draft: tap.draft }));
      return "🔁 Auto Grid ativado. Nada foi enviado.";
    }
  }
}
