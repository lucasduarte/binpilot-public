"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { Copy, DownloadSimple, Shuffle, X } from "@phosphor-icons/react";
import type { Operation, Pool, Position } from "@/lib/types";
import { useDisplayPool } from "./token-avatar";
import { SOL, isMintPrefixSymbol } from "@/lib/tokens";
import { quoteOfPool } from "@/lib/quote";
import { pnlShareModel, openPnlShareModel } from "@/lib/pnl-share-card";
import type { PnlShareModel } from "@/lib/pnl-share-card";
import { operationStory, storyChartModel } from "@/lib/position-story";
import { renderPnlCard } from "@/lib/render-pnl-card";
import { useCardCurrency } from "./card-currency";
import { lifeCandlesPath, useLifeCandles } from "./closed-story";
import { Modal } from "./modal";
import { frameSeconds } from "./position-price-chart";
import { cardAmount } from "@/lib/card-format";
import {
  loadPnlMeme,
  PNL_MEMES,
  pnlMemeMood,
  shufflePnlMemes,
  type PnlMeme,
} from "@/lib/pnl-card-art";

/** Stable empty history for share models that need none: a fresh `[]` per
 * render would recompute the card model and redraw the canvas. */
export const NO_OPS: Operation[] = [];

/** The meme the card is drawn with. The chart takes its place from the moment
 * it is asked for: what the box says is what is drawn, also while the candles
 * load or fail. */
export const cardMeme = <Meme,>(
  meme: Meme | undefined,
  o: { showMeme: boolean; showChart: boolean; hideValues: boolean },
) => (o.showMeme && !o.showChart && !o.hideValues ? meme : undefined);

/** Draws the card once fonts (and the meme, when there is one) are ready.
 * A meme that fails to load never blocks the card: it is drawn without
 * it. Values hidden: no meme at all (its mood would reveal the PnL sign).
 * Undefined when `stale()` turned true meanwhile. */
export async function drawShareCard<Image>(
  options: { meme?: Pick<PnlMeme, "path" | "caption">; hideValues: boolean },
  deps: {
    loadFonts: () => Promise<unknown>;
    loadMeme: (path: string) => Promise<Image>;
    render: (art?: { image: Image; caption: string }) => void;
    toBlob: () => Promise<Blob>;
  },
  stale: () => boolean = () => false,
) {
  const meme = options.hideValues ? undefined : options.meme;
  const [, image] = await Promise.all([
    deps.loadFonts(),
    meme
      ? deps.loadMeme(meme.path).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);
  if (stale()) return undefined;
  deps.render(image && meme ? { image, caption: meme.caption } : undefined);
  const blob = await deps.toBlob();
  return stale() ? undefined : { blob, memeDrawn: !!(image && meme) };
}

type PnlShareDialogProps = {
  operations: Operation[];
  hidden: boolean;
  onClose: () => void;
  loading?: boolean;
  loadError?: string;
} & (
  | {
      operation: Operation;
      position?: never;
      observedAt?: never;
      shareModel?: never;
    }
  | {
      operation?: never;
      position: Position;
      observedAt: string;
      shareModel?: never;
    }
  | {
      operation?: never;
      position?: never;
      observedAt?: never;
      shareModel: PnlShareModel;
    }
);

export function PnlShareDialog({
  operation,
  position,
  observedAt,
  shareModel,
  operations,
  hidden,
  onClose,
  loading = false,
  loadError = "",
}: PnlShareDialogProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [chosenUnit, setUnit] = useCardCurrency();
  const [showValues, setShowValues] = useState(!hidden);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [pngUrl, setPngUrl] = useState<string | null>(null);
  const [selectedMeme, setMeme] = useState<PnlMeme>();
  const [showMeme, setShowMeme] = useState(true);
  const [showChart, setShowChart] = useState(false);
  const memeDeck = useRef<PnlMeme[]>([]);
  const pngBlob = useRef<Blob | null>(null);
  const generation = useRef(0);
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied">(
    "idle",
  );
  const [copyError, setCopyError] = useState("");
  const mintX = String(
    position?.pool.x.mint ?? operation?.details.tokenX ?? "",
  );
  const mintY = String(
    position?.pool.y.mint ?? operation?.details.tokenY ?? "",
  );
  const dollarWorld =
    quoteOfPool({ mintX, mintY, tokenX: mintX, tokenY: mintY }) === "USDC";
  const unit = dollarWorld ? "usd" : chosenUnit;
  const short = (mint: string) => (mint === SOL ? "SOL" : mint.slice(0, 4));
  const display = useDisplayPool({
    x: { mint: mintX, symbol: short(mintX), decimals: 0 },
    y: { mint: mintY, symbol: short(mintY), decimals: 0 },
  } as Pool);
  const resolvedName =
    mintX && mintY && !isMintPrefixSymbol(mintX, display.x.symbol)
      ? `${display.x.symbol}/${display.y.symbol}`
      : undefined;
  const computed = useMemo(() => {
    const base =
      shareModel ||
      (position
        ? openPnlShareModel(position, observedAt || "")
        : {
            ...pnlShareModel(operation!, operations),
            story: operationStory(operation!, operations),
          });
    const prefixed =
      !!mintX &&
      [mintX, mintY].some(
        (mint) =>
          mint !== SOL &&
          base.name.toUpperCase().includes(mint.slice(0, 4).toUpperCase()),
      );
    return resolvedName && prefixed ? { ...base, name: resolvedName } : base;
  }, [
    operation,
    operations,
    position,
    observedAt,
    shareModel,
    resolvedName,
    mintX,
    mintY,
  ]);
  // Keyed by content: a portfolio refresh that rebuilds the operations
  // (same data, new objects) keeps the drawn card, its PNG and the
  // "Copiada!" state.
  const modelKey = JSON.stringify(computed);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const model = useMemo(() => computed, [modelKey]);
  const hideValues = !showValues;
  const mood = pnlMemeMood(unit === "usd" ? model.usd : model.sol);
  const meme = selectedMeme?.mood === mood ? selectedMeme : undefined;
  const candles = useLifeCandles(
    model.story ? lifeCandlesPath(model.story) : "",
    showChart && !!model.story,
  );
  const chart = useMemo(() => {
    const drawn =
      showChart && model.story && candles.read
        ? storyChartModel(model.story, candles.read.candles)
        : undefined;
    return (
      drawn && {
        model: drawn,
        seconds: frameSeconds(candles.read!.frame),
        cause: model.story!.cause,
      }
    );
  }, [showChart, model, candles.read]);
  const withMeme = showMeme && !showChart;
  const drawnMeme = cardMeme(meme, { showMeme, showChart, hideValues });
  const availableMemes = PNL_MEMES.filter((item) => item.mood === mood);
  useEffect(() => {
    const deck = shufflePnlMemes(Math.random, undefined, mood);
    setReady(false);
    setMeme(deck.shift());
    memeDeck.current = deck;
  }, [mood]);
  function rerollMeme() {
    if (!memeDeck.current.length || memeDeck.current[0].mood !== mood)
      memeDeck.current = shufflePnlMemes(Math.random, meme?.id, mood);
    setReady(false);
    setMeme(memeDeck.current.shift());
  }
  async function copyImage() {
    if (!ready || loading || !pngBlob.current || copyState === "copying")
      return;
    setCopyError("");
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      setCopyError(
        "Este navegador não permite copiar imagens. Use Baixar PNG.",
      );
      return;
    }
    const revision = generation.current;
    setCopyState("copying");
    try {
      // Use the already generated PNG while the click still grants clipboard access.
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": pngBlob.current }),
      ]);
      if (revision === generation.current) setCopyState("copied");
    } catch {
      if (revision === generation.current) {
        setCopyState("idle");
        setCopyError(
          "O navegador não autorizou copiar a imagem. Tente novamente ou use Baixar PNG.",
        );
      }
    }
  }
  useEffect(() => {
    let cancelled = false;
    let url: string | undefined;
    setReady(false);
    setPngUrl(null);
    setError("");
    pngBlob.current = null;
    generation.current++;
    setCopyState("idle");
    setCopyError("");
    void (async () => {
      try {
        const drawn = await drawShareCard(
          { meme: drawnMeme, hideValues },
          {
            loadFonts: () =>
              Promise.allSettled([
                document.fonts.load('700 24px "Orbitron"'),
                document.fonts.load('600 24px "IBM Plex Mono"'),
                // Self-hosted fallback used when the display faces are absent.
                document.fonts.load('700 24px "JetBrains Mono Variable"'),
              ]),
            loadMeme: loadPnlMeme,
            render: (art) =>
              renderPnlCard(
                canvas.current!,
                model,
                unit,
                hideValues,
                art,
                chart,
              ),
            toBlob: () =>
              new Promise<Blob>((resolve, reject) =>
                canvas.current!.toBlob(
                  (b) => (b ? resolve(b) : reject(new Error())),
                  "image/png",
                ),
              ),
          },
          () => cancelled || !canvas.current,
        );
        if (!drawn) return;
        url = URL.createObjectURL(drawn.blob);
        pngBlob.current = drawn.blob;
        setPngUrl(url);
        setReady(true);
        // "Sortear outro" draws the next meme of the deck without waiting.
        const next = memeDeck.current[0];
        if (drawnMeme && next?.mood === drawnMeme.mood)
          void loadPnlMeme(next.path).catch(() => {});
      } catch {
        if (!cancelled)
          setError("Não foi possível gerar o card. Tente novamente.");
      }
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
      generation.current++;
    };
  }, [model, unit, hideValues, drawnMeme?.path, drawnMeme?.caption, chart]);
  return (
    <Modal
      className="pnl-share-dialog"
      labelledBy="pnl-share-title"
      onClose={onClose}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">
            {model.consolidated?.period
              ? uiText("Card do período · PnL das fechadas")
              : model.consolidated
                ? uiText("Card geral · PnL consolidado")
                : model.state === "open"
                  ? uiText("Posição aberta · PnL atual")
                  : uiText("Resultado da posição")}
          </span>
          <h2 id="pnl-share-title">{uiText("Card de PnL")}</h2>
        </div>
        <button
          className="icon-button"
          aria-label={uiText("Fechar card de PnL")}
          onClick={onClose}
        >
          <X size={22} />
        </button>
      </div>
      <div className="pnl-share-controls">
        <label>
          {uiText("Moeda em destaque")}
          <select
            value={unit}
            onChange={(e) => setUnit(e.target.value as "usd" | "sol")}
          >
            <option value="usd">{uiText("Dólar (USD)")}</option>
            <option value="sol" disabled={dollarWorld}>
              {uiText("Solana (SOL)")}
            </option>
          </select>
        </label>
        <div className="pnl-meme-picker">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={withMeme}
              disabled={showChart}
              onChange={(e) => setShowMeme(e.target.checked)}
            />
            {uiText("Meme conforme o PnL")}
          </label>
          <div className="pnl-meme-selection">
            <span className="muted" aria-live="polite">
              {!withMeme
                ? uiText("Sem meme")
                : hideValues
                  ? uiText("Sem meme com valores ocultos")
                  : availableMemes.length
                    ? uiText(meme?.name || "Sorteando…")
                    : uiText("Sem meme para PnL neutro ou indisponível")}
              <small>
                {uiText(availableMemes.length)} {uiText("memes ·")}{" "}
                {mood === "bullish"
                  ? uiText("bullish")
                  : mood === "sad"
                    ? uiText("tristes")
                    : uiText("neutros")}
              </small>
            </span>
            <button
              className="button"
              onClick={rerollMeme}
              disabled={
                !showMeme ||
                showChart ||
                hideValues ||
                availableMemes.length < 2
              }
            >
              <Shuffle size={19} /> {uiText("Sortear outro")}
            </button>
          </div>
        </div>
        {model.story && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={showChart}
              onChange={(e) => setShowChart(e.target.checked)}
            />
            {uiText("Gráfico do preço no lugar do meme")}
            {showChart && (hideValues || !chart) && (
              <small className="muted" role="status">
                {uiText(
                  hideValues
                    ? "Sem gráfico com valores ocultos"
                    : candles.failed
                      ? "Não foi possível ler as velas desse período."
                      : candles.read
                        ? "Sem negócios nesta pool no período."
                        : "Carregando velas…",
                )}
              </small>
            )}
          </label>
        )}
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={showValues}
            onChange={(e) => setShowValues(e.target.checked)}
          />
          {uiText("Mostrar valores no card")}
        </label>
      </div>
      <div className="pnl-share-preview" aria-busy={!ready}>
        <canvas
          ref={canvas}
          role="img"
          aria-label={uiText(
            `Card ${model.consolidated ? "geral" : `da posição ${model.state === "open" ? "aberta" : "encerrada"}`} ${model.name}, PnL em ${unit.toUpperCase()}${!showValues ? ", valores ocultos" : `: ${cardAmount(unit === "usd" ? model.usd : model.sol, unit, true)}`}`,
          )}
        />
      </div>
      {(loading || model.consolidated) && (
        <p className="muted">
          {loading
            ? uiText("Atualizando histórico da posição…")
            : uiText(
                `${model.consolidated!.positions} posições · ${model.consolidated!.pools} pools · ${model.consolidated!.open} abertas · ${model.consolidated!.closed} encerradas`,
              )}
        </p>
      )}
      {model.reason && <p className="muted">{uiText(model.reason)}</p>}
      {loadError && (
        <p className="error-banner" role="alert">
          {uiText(loadError)}
        </p>
      )}
      {error && (
        <p className="error-banner" role="alert">
          {uiText(error)}
        </p>
      )}
      {copyError && (
        <p className="error-banner" role="alert">
          {uiText(copyError)}
        </p>
      )}
      {copyState === "copied" && (
        <p className="positive" role="status">
          {uiText("Imagem copiada! Cole com Ctrl+V.")}
        </p>
      )}
      <div className="pnl-share-footer">
        <small>{uiText("PNG · 1920 × 1080")}</small>
        <div className="pnl-share-export-actions">
          <button
            className="button"
            onClick={copyImage}
            disabled={!ready || loading || copyState === "copying"}
          >
            <Copy size={19} />
            {copyState === "copying"
              ? uiText("Copiando…")
              : copyState === "copied"
                ? uiText("Copiada!")
                : uiText("Copiar imagem")}
          </button>
          <a
            className="button primary"
            role="button"
            aria-disabled={!ready || loading}
            href={ready && !loading && pngUrl ? pngUrl : undefined}
            download={`binpilot-pnl-${model.state === "open" ? "aberta-" : ""}${model.name.replace(/[^a-z0-9_-]/gi, "-").slice(0, 55)}-${(position?.address || operation?.id || model.position || "historico").slice(0, 8)}-${unit}.png`}
            onClick={(e) => {
              if (!ready || loading) e.preventDefault();
            }}
          >
            <DownloadSimple size={19} />
            {loading
              ? uiText("Atualizando dados…")
              : ready
                ? uiText("Baixar PNG")
                : uiText("Gerando PNG…")}
          </a>
        </div>
      </div>
    </Modal>
  );
}
