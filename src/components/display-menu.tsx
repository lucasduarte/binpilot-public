"use client";
import { uiText } from "@/lib/i18n";
import { useCallback, useRef, useState } from "react";
import { Eye, EyeSlash, SlidersHorizontal } from "@phosphor-icons/react";
import { CardCurrencySwitch } from "./card-currency";
import { LayoutWidthButton } from "./layout-width";
import { useDismiss } from "./use-dismiss";

const POPOVER_ID = "display-popover";

/** "Exibição" in the header: how the panel shows things, never what it
 * does. Hide the balances, SOL or US$ and the column width, one menu
 * instead of three buttons. With the balances hidden its icon is the
 * crossed eye, so the reason for "••••" stays in view. */
export function DisplayMenu({
  hidden,
  setHidden,
}: {
  hidden: boolean;
  setHidden: (next: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const close = useCallback((keyboard: boolean) => {
    setOpen(false);
    if (keyboard) root.current?.querySelector("button")?.focus();
  }, []);
  useDismiss(root, open, close);
  return (
    <div className="display-menu" ref={root}>
      <button
        type="button"
        className="icon-button"
        aria-label={
          hidden ? uiText("Exibição · saldos ocultos") : uiText("Exibição")
        }
        aria-expanded={open}
        aria-controls={open ? POPOVER_ID : undefined}
        title={uiText("Exibição: saldos, moeda e largura")}
        onClick={() => setOpen(!open)}
      >
        {hidden ? <EyeSlash size={18} /> : <SlidersHorizontal size={18} />}
      </button>
      {open && (
        <div
          className="display-popover"
          id={POPOVER_ID}
          role="group"
          aria-label={uiText("Exibição")}
        >
          <div className="display-row">
            <span>{uiText("Saldos")}</span>
            <button
              type="button"
              className="button small"
              aria-pressed={hidden}
              onClick={() => setHidden(!hidden)}
            >
              {hidden ? (
                <>
                  <Eye size={14} aria-hidden="true" />{" "}
                  {uiText("Mostrar saldos")}
                </>
              ) : (
                <>
                  <EyeSlash size={14} aria-hidden="true" />{" "}
                  {uiText("Ocultar saldos")}
                </>
              )}
            </button>
          </div>
          <div className="display-row">
            <span
              title={uiText(
                "Fechadas, Desempenho e carteiras observadas. Nas suas posições abertas, escolha SOL ou USD no próprio card.",
              )}
            >
              {uiText("Fechadas em")}
            </span>
            <CardCurrencySwitch />
          </div>
          <div className="display-row display-width">
            <span>{uiText("Largura")}</span>
            <LayoutWidthButton labeled />
          </div>
        </div>
      )}
    </div>
  );
}
