"use client";
import { uiText } from "@/lib/i18n";
import { HelpLine } from "./help-line";
import { useEffect, useState } from "react";
import { Ladder, X } from "@phosphor-icons/react";
import { api } from "@/lib/terminal-api";
import { cardPrice, solFigure } from "@/lib/card-format";
import {
  NEXT_FLOOR_MAX_BINS,
  NEXT_FLOOR_MIN_BINS,
} from "@/lib/next-floor-limits";
import type {
  NextFloorPreview,
  NextFloorResult,
} from "@/lib/engine-next-floor";
import { BeforeAfterChart } from "./before-after-chart";
import { Modal } from "./modal";

export function NextFloorDialog({
  source,
  sourceWidth,
  name,
  hidden,
  onClose,
  onOpened,
}: {
  /** The position the floor continues, and its bins (the floor's first
   * width). */
  source: string;
  sourceWidth: number;
  name: string;
  hidden: boolean;
  onClose: () => void;
  /** A floor was opened (or may have been): read the positions again. */
  onOpened: () => void;
}) {
  const [width, setWidth] = useState(String(sourceWidth));
  const [preview, setPreview] = useState<NextFloorPreview>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [done, setDone] = useState<{ ok: boolean; text: string }>();
  const [tick, setTick] = useState(0);
  const mask = (text: string) => (hidden ? "•••" : text);
  const typed = Number(width);
  const widthOk =
    width.trim() !== "" &&
    Number.isSafeInteger(typed) &&
    typed >= NEXT_FLOOR_MIN_BINS &&
    typed <= NEXT_FLOOR_MAX_BINS;

  useEffect(() => {
    if (!widthOk) return;
    let live = true;
    const first = typed === sourceWidth && tick === 0;
    const timer = setTimeout(
      () => {
        setLoading(true);
        setFailure(undefined);
        api<NextFloorResult>("next-floor", {
          action: "preview",
          source,
          width: typed,
        })
          .then((answer) => {
            if (!live) return;
            setPreview(answer.preview);
            if (!answer.preview) setFailure(answer.message);
          })
          .catch((error) => {
            if (!live) return;
            setPreview(undefined);
            setFailure(error instanceof Error ? error.message : String(error));
          })
          .finally(() => {
            if (live) setLoading(false);
          });
      },
      first ? 0 : 400,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [source, sourceWidth, typed, tick, widthOk]);

  const current =
    preview && !loading && typed === preview.width ? preview : undefined;

  async function open() {
    if (!current) return;
    setBusy(true);
    setFailure(undefined);
    try {
      const answer = await api<NextFloorResult>("next-floor", {
        action: "open",
        source,
        width: current.width,
        seen: {
          minBin: current.range.minBin,
          maxBin: current.range.maxBin,
          lamports: current.lamports,
        },
      });
      if (answer.ok || answer.pending) {
        setDone({ ok: answer.ok, text: answer.message });
        onOpened();
      } else {
        // The floor changed or SOL is missing: the engine sent the floor of
        // now, shown in place of the old one.
        if (answer.preview) setPreview(answer.preview);
        setFailure(answer.message);
      }
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      className="next-floor-dialog"
      labelledBy="next-floor-title"
      onClose={onClose}
      closable={!busy}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">{name}</span>
          <h2 id="next-floor-title">
            <Ladder size={25} aria-hidden="true" /> {uiText("Próximo andar")}
          </h2>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label={uiText("Fechar")}
          disabled={busy}
          onClick={onClose}
        >
          <X size={22} />
        </button>
      </div>
      {done ? (
        <p
          className={done.ok ? "auto-grid-note" : "error-banner"}
          role="status"
        >
          {uiText(done.text)}
        </p>
      ) : (
        <>
          <HelpLine line="Uma posição nova logo abaixo desta, só em SOL, continuando a forma dela.">
            {uiText(
              "Uma posição nova logo abaixo desta, só em SOL, continuando a forma dela: começa com o SOL por bin do fundo desta e segue a mesma inclinação (no Spot, o mesmo SOL em todos os bins). É uma posição separada, com todos os controles; esta não muda. Menos bins, menos SOL.",
            )}
          </HelpLine>
          <label className="next-floor-width">
            {uiText("Bins do andar")}
            <input
              inputMode="numeric"
              value={width}
              disabled={busy}
              onChange={(e) => setWidth(e.target.value.replace(/\D/g, ""))}
            />
            <small className="muted">
              {uiText("Esta posição tem")} {uiText(sourceWidth)}{" "}
              {uiText("bins.")}
            </small>
          </label>
          {!widthOk && (
            <p className="error-banner" role="alert">
              {uiText("O andar tem de")} {uiText(NEXT_FLOOR_MIN_BINS)}{" "}
              {uiText("a")} {uiText(NEXT_FLOOR_MAX_BINS)} {uiText("bins.")}
            </p>
          )}
          {loading && widthOk && (
            <p className="muted" role="status">
              {uiText(
                "Lendo a posição e calculando o andar. Nada é enviado nesta etapa.",
              )}
            </p>
          )}
          {preview?.drawing && widthOk && (
            <BeforeAfterChart
              drawing={preview.drawing}
              quote="SOL"
              token="SOL"
              before="Esta posição"
              after="Andar novo"
              label="A liquidez de cada bin desta posição e do andar novo logo abaixo, do preço mais baixo ao mais alto."
            />
          )}
          {preview && widthOk && (
            <ul className="next-floor-lines">
              <li>
                {uiText("Faixa:")} {uiText(cardPrice(preview.minPrice))}{" "}
                {uiText("a")} {uiText(cardPrice(preview.maxPrice))}{" "}
                {uiText("SOL por token (")}
                {preview.width} {uiText("bins,")} {uiText(preview.range.minBin)}{" "}
                {uiText("a")} {uiText(preview.range.maxBin)})
                {preview.belowPrice
                  ? uiText(
                      ", logo abaixo do preço (o preço já saiu por baixo desta posição)",
                    )
                  : uiText(", logo abaixo desta posição")}
                .
              </li>
              <li>
                {uiText("SOL do andar:")}{" "}
                <strong>{uiText(mask(`${solFigure(preview.sol)} SOL`))}</strong>{" "}
                (
                {preview.shape === "bidask"
                  ? uiText("Bid-Ask")
                  : uiText("Spot")}
                {uiText(": de")} {uiText(mask(solFigure(preview.firstBinSol)))}{" "}
                {uiText("SOL no bin de cima a")}{" "}
                {uiText(mask(solFigure(preview.lastBinSol)))}{" "}
                {uiText("SOL no de baixo).")}
              </li>
              <li>
                {uiText("Carteira:")}{" "}
                {uiText(mask(`${solFigure(preview.balanceSol)} SOL`))}
                {preview.missingSol
                  ? uiText(
                      `. Faltam ${mask(solFigure(preview.missingSol))} SOL (a carteira mantém uma reserva para taxas). Use menos bins ou ponha SOL na carteira.`,
                    )
                  : "."}
              </li>
            </ul>
          )}
        </>
      )}
      {/* A width being typed (invalid) has its own notice above; an older
          answer's failure would sit beside it. */}
      {failure && widthOk && (
        <p className="error-banner" role="alert">
          {uiText(failure)}
        </p>
      )}
      <div className="rebalance-now-actions">
        <button
          type="button"
          className="button small"
          data-autofocus
          disabled={busy}
          onClick={onClose}
        >
          {done ? uiText("Fechar") : uiText("Cancelar")}
        </button>
        {!done && failure && widthOk && !preview && (
          <button
            type="button"
            className="button small"
            disabled={busy}
            onClick={() => setTick((n) => n + 1)}
          >
            {uiText("Tentar de novo")}
          </button>
        )}
        {!done && (
          <button
            type="button"
            className="button small action-violet"
            disabled={busy || !current || !!current.missingSol}
            onClick={() => void open()}
          >
            {busy
              ? uiText("Abrindo… (pode levar alguns minutos)")
              : current
                ? uiText(
                    `Abrir andar (${mask(`${solFigure(current.sol)} SOL`)})`,
                  )
                : uiText("Abrir andar")}
          </button>
        )}
      </div>
    </Modal>
  );
}
