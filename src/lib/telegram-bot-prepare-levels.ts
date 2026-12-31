import { timeExitDue } from "./telegram-time-exits";
import { isExitActive } from "./rule-state";
import type { WriteCommand } from "./telegram-commands";
import { exitExtras, exitRuleBase, userErrorText } from "./telegram-format";
import { appliedScreen } from "./telegram-menu";
import { tpslExitFee } from "./telegram-prefs";
import { worldOf } from "./portfolio-world";
import { exitTriggerConfigSchema } from "./position-exit-policy";
import {
  levelBin,
  parseLevelValue,
  resolveLevels,
  type LevelContext,
} from "./exit-levels";
import {
  tpLadderInputSchema,
  tpLadderSummary,
  type TpLadderInput,
} from "./tp-ladder";
import {
  EDGE_FLIP_DEFAULTS,
  edgeFlipDefaultBins,
  edgeFlipSummary,
} from "./edge-flip";
import {
  marketCapToken,
  tokenValueScale,
  tokenValueUsd,
} from "./market-cap-scale";
import { pricedInDollars, tokenIsInverted } from "./token-side";
import type { EdgeFlip, ExitTriggerConfig } from "./types";
import { UserError } from "./telegram-bot-types";
import { stableJson, undoBlocked } from "./telegram-bot-lines";
import { TELEGRAM_DEFAULTS } from "./telegram-bot-texts";
import type { Prepared, PreparePosition } from "./telegram-bot-prepare-run";

/** The token's value now at the active bin of the position, in the scale
 * its card reads (market cap, or US$ on a dollar pool): what a typed level
 * is turned into a bin with. Undefined while it is unknown. */
async function levelContextOf(
  run: Pick<PreparePosition, "bot" | "position">,
): Promise<LevelContext | undefined> {
  const { bot, position } = run;
  const pool = position.pool;
  const value = await bot.capOf(pool);
  const valueNow =
    tokenValueUsd(value) ??
    (!marketCapToken(pool) && pricedInDollars(pool) ? pool.price : undefined);
  return valueNow !== undefined && valueNow > 0
    ? {
        activeId: position.activeId,
        binStep: pool.binStep,
        inverted: tokenIsInverted(pool),
        valueNow,
        scale: value !== undefined ? tokenValueScale(value) : "usd",
      }
    : undefined;
}

/** `/tpsl <n> escada 2M:50 3M:25`: the TP em escada of a position
 * (tp-ladder.ts), each level turned into the pool's bin with the token's
 * value now; "escada off" clears it. The engine checks the rest (the pool,
 * the other automations, the steps above the price). */
export async function prepareTpLadder(
  run: PreparePosition,
  command: Extract<WriteCommand, { name: "tpsl" }>,
): Promise<Prepared> {
  const { bot, chatId, wallet, position, pair } = run;
  const set = bot.d.tpLadder?.set;
  if (!set) throw new UserError("TP em escada indisponível neste bot.");
  const ref = await bot.positionRef(chatId, position.address);
  const screen = (lines: string[], notes: string[] = []) => ({
    applied: appliedScreen({
      title: `TP em escada ${pair}`,
      emoji: "📈",
      lines,
      notes,
      ref,
    }),
  });
  let input: TpLadderInput | null = null;
  if (command.ladder !== "off") {
    const ctx = await levelContextOf(run);
    if (!ctx)
      throw new UserError(
        "Aguarde o market cap do token para calcular os degraus.",
      );
    const steps = [];
    for (const step of command.ladder!.steps) {
      const value = parseLevelValue(step.value, ctx.valueNow);
      const bin =
        value === undefined ? undefined : levelBin(ctx, value, "take-profit");
      if (value === undefined || bin === undefined)
        throw new UserError(
          `Degrau inválido: ${step.value}. Escreva como ${ctx.scale === "usd" ? "0.0025" : "850K ou 2M"}.`,
        );
      steps.push({ bin, value, sellPercent: step.percent });
    }
    const parsed = tpLadderInputSchema.safeParse({ steps, scale: ctx.scale });
    if (!parsed.success)
      throw new UserError(
        parsed.error.issues[0]?.message ?? "Revise os degraus da escada.",
      );
    input = parsed.data;
  }
  try {
    await set(wallet, position, input);
  } catch (error) {
    throw new UserError(
      error instanceof Error ? error.message : "Escada inválida.",
    );
  }
  void bot.audit(
    `Telegram: TP em escada ${pair}`,
    { position: position.address },
    "info",
    wallet,
  );
  return input
    ? screen(
        [`✅ Salvo: ${tpLadderSummary(input)}.`],
        [
          "Cada degrau vende quando o preço fica 30 s no nível: retira a % da posição e vende o token para SOL. O resto fica com o TP/SL.",
          "Para tirar: /tpsl <n> escada off",
        ],
      )
    : screen(["✅ TP em escada desligado."]);
}

/** `/tpsl <n> mc <tp|-> <sl|->`: the take profit and stop loss by level of a
 * position, saved from Telegram (telegram-bot-prepare-tpsl.ts hands it here).
 * Everything else of the rule stays as it is; a rule that did not exist is
 * born with only the levels. No capital moves: applied with an undo. */
export async function prepareTpslLevels(
  run: PreparePosition,
  command: Extract<WriteCommand, { name: "tpsl" }>,
): Promise<Prepared> {
  const { bot, chatId, wallet, grant, prefs, position, pair, registerUndo } =
    run;
  const { d } = bot;
  const ref = await bot.positionRef(chatId, position.address);
  if (!d.exitAvailable())
    throw new UserError(
      "Configure a chave Jupiter na mainnet para usar a saída automática em SOL.",
    );
  const rule = (await d.exits.list(wallet)).find(
    (r) => r.position === position.address,
  );
  const base = exitRuleBase(rule)?.config;
  const restore = isExitActive(rule) ? structuredClone(rule!.config) : null;
  const screen = (lines: string[], notes: string[] = [], undo?: string) => ({
    applied: appliedScreen({
      title: `TP/SL ${pair}`,
      emoji: "🎯",
      lines,
      notes,
      undo,
      ref,
    }),
  });
  let config: ExitTriggerConfig | undefined;
  let resolved: ExitTriggerConfig["levels"];
  if (command.levels !== "off") {
    const levels = command.levels!;
    const ctx = await levelContextOf(run);
    try {
      // "-" keeps the side as saved; "off" removes it.
      resolved = resolveLevels({
        takeProfit: levels.takeProfit,
        stopLoss: levels.stopLoss,
        keep: {
          takeProfit:
            levels.takeProfit === undefined && !levels.drop?.takeProfit,
          stopLoss: levels.stopLoss === undefined && !levels.drop?.stopLoss,
        },
        saved: base?.levels,
        ctx,
      });
    } catch (error) {
      throw new UserError(
        error instanceof Error ? error.message : "Nível inválido.",
      );
    }
  }
  if (!resolved) {
    if (!base?.levels || !isExitActive(rule))
      return { info: `${pair} não tem TP/SL por nível.` };
    const { levels: _dropped, ...rest } = base;
    const parsed = exitTriggerConfigSchema.safeParse(rest);
    // Nothing else on the rule: switching the levels off is switching it off.
    config = parsed.success ? parsed.data : undefined;
  } else {
    const parsed = exitTriggerConfigSchema.safeParse({
      ...(base ?? {
        unit: worldOf(position) === "USDC" ? "usd" : "sol",
        slippageBps: TELEGRAM_DEFAULTS.exitSlippageBps,
        priorityFeeLamports: tpslExitFee(prefs),
        maxPriceImpactBps: TELEGRAM_DEFAULTS.exitMaxPriceImpactBps,
      }),
      levels: resolved,
    });
    if (!parsed.success)
      throw new UserError(
        parsed.error.issues[0]?.message ?? "Revise os níveis do TP/SL.",
      );
    config = parsed.data;
  }
  // An exit by time the rule keeps that is already due would close the
  // position on the next reading (a paused rule is armed again by this
  // save): a save is never a close (telegram-bot-prepare-tpsl.ts).
  const due = config
    ? timeExitDue({ config, rule, position, now: d.now() })
    : undefined;
  if (due) throw new UserError(due);
  if (config)
    await d.exits.configure(
      wallet,
      grant,
      position.pool.address,
      position.address,
      config,
    );
  else await d.exits.disable(wallet, position.address);
  void bot.audit(
    `Telegram: TP/SL por nível ${pair}`,
    { position: position.address },
    "info",
    wallet,
  );
  // Undo only the rule this left (same config, nothing fired).
  const expected = config
    ? { config, state: "watching" as const }
    : { config: undefined, state: "disabled" as const };
  const undo = registerUndo(chatId, async (grant, messageId) => {
    const now = (await d.exits.list(wallet)).find(
      (r) => r.position === position.address,
    );
    const intact =
      !!now &&
      now.state === expected.state &&
      !now.pendingOperation &&
      !now.trigger &&
      (!expected.config || stableJson(now.config) === stableJson(config));
    let line = intact
      ? restore
        ? "↩ TP/SL restaurado."
        : "↩ TP/SL desligado de novo."
      : undoBlocked(now);
    if (intact)
      try {
        if (restore)
          await d.exits.configure(
            wallet,
            grant,
            position.pool.address,
            position.address,
            restore,
          );
        else
          await d.exits.disable(wallet, position.address, { onlyIdle: true });
      } catch (error) {
        line = `❌ ${userErrorText(error, [bot.currentToken])}`;
      }
    await bot.show(chatId, messageId, screen([line]).applied);
    return intact && !line.startsWith("❌") ? undefined : line.slice(0, 190);
  });
  if (!config)
    return screen(
      ["✅ TP/SL por nível desligado (era a única saída da regra)."],
      [],
      undo,
    );
  const extras = exitExtras(config);
  const levelTexts = extras.filter((t) => /^(TP|SL) em /.test(t));
  // A side that was saved and is gone now is said, never left implied.
  const removed = [
    base?.levels?.takeProfitBin !== undefined &&
    config.levels?.takeProfitBin === undefined
      ? "TP por nível removido."
      : "",
    base?.levels?.stopLossBin !== undefined &&
    config.levels?.stopLossBin === undefined
      ? "SL por nível removido."
      : "",
  ].filter(Boolean);
  return screen(
    [
      ...(levelTexts.length
        ? [`✅ Salvo: ${levelTexts.join(" · ")}.`, ...removed]
        : ["✅ TP/SL por nível desligado."]),
    ],
    [
      ...(levelTexts.length
        ? [
            "Vende quando o preço fica 30 s no nível (um pico de um instante não vende).",
          ]
        : []),
      ...(extras.some((t) => !/^(TP|SL) em /.test(t))
        ? [
            `Mantém: ${extras.filter((t) => !/^(TP|SL) em /.test(t)).join(" · ")}`,
          ]
        : []),
    ],
    undo,
  );
}

/** `/reshape <n> borda [bins] [meio] [borda]`: the troca de forma na borda
 * of a position (edge-flip.ts), each part left out taking the rule's value
 * or the default; "borda off" switches it off. Nothing moves now: the rule
 * redistributes later, when the price crosses the edge zone. The engine
 * checks the rest (the other automations, the width, the dollar world). */
export async function prepareEdgeFlip(
  run: PreparePosition,
  command: Extract<WriteCommand, { name: "reshape" }>,
): Promise<Prepared> {
  const { bot, chatId, wallet, position, pair } = run;
  const set = bot.d.edgeFlip?.set;
  if (!set) throw new UserError("Troca de forma indisponível neste bot.");
  const ref = await bot.positionRef(chatId, position.address);
  const screen = (lines: string[], notes: string[] = []) => ({
    applied: appliedScreen({
      title: `Troca de forma ${pair}`,
      emoji: "🔀",
      lines,
      notes,
      ref,
    }),
  });
  const asked = command.edgeFlip!;
  let flip: Pick<EdgeFlip, "center" | "edge" | "edgeBins"> | null = null;
  if (asked !== "off") {
    const rules = await bot.d.feesAbove?.list(wallet).catch(() => []);
    const before = rules?.find(
      (rule) => rule.position === position.address && !rule.endedAt,
    )?.edgeFlip;
    const width = position.maxBin - position.minBin + 1;
    const edgeBins =
      asked.edgeBins ?? before?.edgeBins ?? edgeFlipDefaultBins(width);
    if (edgeBins === undefined)
      throw new UserError(
        `Faixa estreita demais (${width} bins) para separar meio e borda.`,
      );
    flip = {
      center: asked.center ?? before?.center ?? EDGE_FLIP_DEFAULTS.center,
      edge: asked.edge ?? before?.edge ?? EDGE_FLIP_DEFAULTS.edge,
      edgeBins,
    };
  }
  try {
    await set(wallet, position, flip);
  } catch (error) {
    throw new UserError(
      error instanceof Error ? error.message : "Troca de forma inválida.",
    );
  }
  void bot.audit(
    `Telegram: troca de forma ${pair}`,
    { position: position.address },
    "info",
    wallet,
  );
  return flip
    ? screen(
        [`✅ Ligada: ${edgeFlipSummary(flip)}.`],
        [
          "Quando o preço chega perto da borda, a liquidez é redistribuída na forma da borda; quando volta ao meio, na forma do meio. Mesma faixa, sem swap, uma transação por troca (até 24 por dia).",
          "Para tirar: /reshape <n> borda off",
        ],
      )
    : screen(["✅ Troca de forma desligada."]);
}
