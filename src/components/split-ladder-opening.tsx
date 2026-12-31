"use client";
import { uiText } from "@/lib/i18n";
import { Ladder } from "@phosphor-icons/react";
import { HelpLine } from "./help-line";
import { useEffect, useState } from "react";
import { api } from "@/lib/terminal-api";
import { SPLIT_LADDERS_CHANGED } from "./use-split-ladders";
import { cardPrice, solFigure } from "@/lib/card-format";
import {
  SPLIT_LADDER_PARTS_MAX,
  SPLIT_LADDER_PARTS_MIN,
  type SplitLadderShape,
} from "@/lib/split-ladder-model";
import type { SplitLadderPreview } from "@/lib/split-ladder-panel";

/** A preview older than this is drawn again before creating. */
const PREVIEW_MAX_AGE_MS = 60_000;

type Form = {
  totalSol: string;
  widthPercent: string;
  parts: number;
  shape: SplitLadderShape;
};

export function SplitLadderChoice({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="auto-grid-opening auto-grid-dual-choice">
      <label className="range-follow-opt-in">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>
          <strong className="with-icon">
            <Ladder size={16} aria-hidden="true" />
            {uiText("Escada")}
          </strong>
          <small>
            {uiText(
              "Uma faixa abaixo do preço, em SOL, dividida em 2 a 5 posições nesta pool. Só a primeira recebe SOL agora; as outras você abre quando o bot avisar.",
            )}
          </small>
        </span>
      </label>
    </div>
  );
}

export function SplitLadderOpening({
  pool,
  hidden,
  onCreated,
}: {
  pool: { address: string; name: string };
  hidden: boolean;
  onCreated: () => void;
}) {
  const [form, setForm] = useState<Form>({
    totalSol: "",
    widthPercent: "30",
    parts: 3,
    shape: "bidask",
  });
  const [preview, setPreview] = useState<
    { key: string; data: SplitLadderPreview } | undefined
  >();
  const [busy, setBusy] = useState<"preview" | "create" | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const settings = {
    shape: form.shape,
    parts: form.parts,
    widthPercent: Number(form.widthPercent),
    totalSol: form.totalSol.trim(),
  };
  const key = JSON.stringify({ pool: pool.address, settings });
  const shown = preview?.key === key ? preview.data : undefined;
  // Past its minute a preview is not sent: the button offers a new one.
  const [expired, setExpired] = useState(false);
  const builtAt = shown?.builtAt;
  useEffect(() => {
    setExpired(false);
    if (!builtAt) return;
    const timer = setTimeout(
      () => setExpired(true),
      Math.max(0, PREVIEW_MAX_AGE_MS - (Date.now() - Date.parse(builtAt))),
    );
    return () => clearTimeout(timer);
  }, [builtAt]);
  const set = (patch: Partial<Form>) => {
    setForm((f) => ({ ...f, ...patch }));
    setMessage(null);
  };
  const mask = (text: string) => (hidden ? "•••" : text);

  async function loadPreview() {
    setBusy("preview");
    setMessage(null);
    try {
      const data = await api<SplitLadderPreview>("split-ladder", {
        action: "preview",
        pool: pool.address,
        settings,
      });
      setPreview({ key, data });
    } catch (error) {
      setPreview(undefined);
      setMessage({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(null);
    }
  }

  async function create() {
    if (!shown) return;
    if (Date.now() - Date.parse(shown.builtAt) > PREVIEW_MAX_AGE_MS)
      return setExpired(true);
    setBusy("create");
    setMessage(null);
    try {
      const answer = await api<{ ok?: boolean; message?: string }>(
        "split-ladder",
        {
          action: "create",
          pool: shown.pool,
          settings,
          previewActive: shown.activeBin,
        },
      );
      setMessage({
        ok: answer.ok !== false,
        text: answer.message ?? "Escada criada.",
      });
      setPreview(undefined);
      // The board's ladder cards read again (use-split-ladders.ts).
      window.dispatchEvent(new Event(SPLIT_LADDERS_CHANGED));
      onCreated();
    } catch (error) {
      setMessage({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(null);
    }
  }

  const first = shown?.parts[0];
  return (
    <section
      className="split-ladder-opening"
      aria-label={uiText("Nova escada")}
    >
      <HelpLine line="Uma faixa abaixo do preço, em SOL, dividida em partes que você abre quando o bot avisar.">
        {uiText(
          "Uma faixa abaixo do preço, em SOL, dividida em partes (posições separadas na mesma pool). O formato vale para a faixa inteira. Só a primeira parte recebe SOL agora; o resto fica na carteira e você abre cada parte quando o bot avisar (faltando 20% da parte de cima). Se o preço sair por cima, o bot fecha e remonta a escada sozinho.",
        )}
      </HelpLine>
      <div className="split-ladder-fields">
        <label>
          {uiText("SOL total")}
          <input
            inputMode="decimal"
            value={form.totalSol}
            placeholder="300"
            onChange={(e) =>
              set({ totalSol: e.target.value.replace(",", ".") })
            }
          />
        </label>
        <label>
          {uiText("Faixa abaixo do preço (%)")}
          <input
            inputMode="decimal"
            value={form.widthPercent}
            onChange={(e) =>
              set({ widthPercent: e.target.value.replace(",", ".") })
            }
          />
        </label>
        <label>
          {uiText("Partes")}
          <select
            value={form.parts}
            onChange={(e) => set({ parts: Number(e.target.value) })}
          >
            {Array.from(
              { length: SPLIT_LADDER_PARTS_MAX - SPLIT_LADDER_PARTS_MIN + 1 },
              (_, i) => SPLIT_LADDER_PARTS_MIN + i,
            ).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <label>
          {uiText("Formato")}
          <select
            value={form.shape}
            onChange={(e) => set({ shape: e.target.value as SplitLadderShape })}
          >
            <option value="bidask">{uiText("Bid-Ask")}</option>
            <option value="spot">{uiText("Spot")}</option>
          </select>
        </label>
      </div>
      <div className="split-ladder-actions">
        <button
          className="button small"
          disabled={!!busy || !form.totalSol.trim()}
          onClick={() => void loadPreview()}
        >
          {busy === "preview" ? uiText("Calculando…") : uiText("Ver prévia")}
        </button>
      </div>
      {shown && (
        <div
          className="split-ladder-general"
          data-aged={expired ? "" : undefined}
        >
          <table className="split-ladder-parts fades">
            <thead>
              <tr>
                <th>{uiText("Parte")}</th>
                <th>{uiText("Faixa (preço em SOL)")}</th>
                <th>{uiText("Bins")}</th>
                <th>{uiText("SOL")}</th>
              </tr>
            </thead>
            <tbody>
              {shown.parts.map((p) => (
                <tr key={p.index}>
                  <td>
                    {uiText("P")}
                    {uiText(p.index + 1)}
                  </td>
                  <td>
                    {uiText(cardPrice(p.minPrice))} –{" "}
                    {uiText(cardPrice(p.maxPrice))}
                  </td>
                  <td className="numeric">{uiText(p.bins)}</td>
                  <td className="numeric">{uiText(mask(solFigure(p.sol)))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted">
            {shown.name} {uiText("· agora entra só a P1:")}{" "}
            {uiText(mask(`${solFigure(first!.sol)} SOL`))}
            {uiText(". Carteira:")}{" "}
            {uiText(mask(`${solFigure(shown.balanceSol)} SOL`))}.
          </p>
          <div className="split-ladder-actions">
            <button
              className="button primary"
              disabled={!!busy}
              title={
                expired
                  ? uiText(
                      "A prévia ficou velha: calcula de novo no preço de agora (nada é enviado)",
                    )
                  : undefined
              }
              onClick={() => void (expired ? loadPreview() : create())}
            >
              {busy === "create"
                ? uiText("Criando…")
                : busy === "preview"
                  ? uiText("Calculando…")
                  : expired
                    ? uiText("Atualizar prévia")
                    : uiText("Criar escada (abre a P1)")}
            </button>
          </div>
        </div>
      )}
      {message && (
        <p className={message.ok ? "auto-grid-note" : "error-banner"}>
          {uiText(message.text)}
        </p>
      )}
    </section>
  );
}
