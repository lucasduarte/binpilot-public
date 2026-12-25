"use client";
import { uiText } from "@/lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ClipboardText,
  MagnifyingGlass,
  Wallet,
  SquaresFour,
} from "@phosphor-icons/react";
import { api } from "@/lib/terminal-api";
import type { AddressKind } from "@/lib/address-kind";
import {
  isSolanaAddress,
  searchHits,
  slashOpensSearch,
  type SearchHit,
} from "@/lib/panel-search";
import { useDismiss } from "../use-dismiss";

type SearchPosition = Parameters<typeof searchHits>[1][number];

const LIST_ID = "panel-search-list";

/** "Buscar" in the header: one field for a
 * token, a pool, a position or a wallet. "/" opens it from anywhere but a
 * field; "Colar" reads the clipboard. The owner's positions open on the
 * Painel; a token or a pool on the Scanner; a wallet in Carteiras. */
export function PanelSearch({
  positions,
  onPick,
}: {
  positions: readonly SearchPosition[];
  onPick: (hit: SearchHit) => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [active, setActive] = useState(0);
  const [kind, setKind] = useState<{ address: string; kind?: AddressKind }>();
  const [pasteError, setPasteError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const close = useCallback((keyboard: boolean) => {
    setOpen(false);
    if (keyboard) root.current?.querySelector("button")?.focus();
  }, []);
  useDismiss(root, open, close);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      const dialog = !!document.querySelector('[aria-modal="true"]');
      if (!slashOpensSearch(event, dialog)) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  useEffect(() => {
    if (open) field.current?.select();
  }, [open]);
  const trimmed = text.trim();
  const ownAddress = positions.some((p) => p.address === trimmed);
  const lookup = open && isSolanaAddress(trimmed) && !ownAddress;
  // What the chain says the address is: one public read per address.
  useEffect(() => {
    if (!lookup) return;
    const controller = new AbortController();
    setKind({ address: trimmed });
    api<AddressKind>(
      `address-kind?address=${encodeURIComponent(trimmed)}`,
      undefined,
      controller.signal,
    )
      .then((answer) => setKind({ address: trimmed, kind: answer }))
      .catch(() => {
        if (!controller.signal.aborted)
          setKind({ address: trimmed, kind: { kind: "unknown" } });
      });
    return () => controller.abort();
  }, [lookup, trimmed]);
  const read = lookup && kind?.address === trimmed ? kind.kind : undefined;
  const hits = searchHits(trimmed, positions, read);
  const reading = lookup && !read;
  const current = Math.min(active, Math.max(hits.length - 1, 0));
  function pick(hit: SearchHit | undefined) {
    if (!hit) return;
    onPick(hit);
    setOpen(false);
    setText("");
  }
  async function paste() {
    setPasteError("");
    try {
      const value = (await navigator.clipboard.readText()).trim();
      setText(value);
      setActive(0);
      field.current?.focus();
    } catch {
      setPasteError(
        "O navegador não deixou ler a área de transferência: cole com Ctrl+V.",
      );
      field.current?.focus();
    }
  }
  return (
    <div className="panel-search" ref={root}>
      <button
        type="button"
        className="button panel-search-button"
        aria-expanded={open}
        aria-controls={open ? "panel-search-popover" : undefined}
        title={uiText("Buscar token, pool, posição ou carteira ( / )")}
        onClick={() => setOpen(!open)}
      >
        <MagnifyingGlass size={16} aria-hidden="true" />
        <span className="panel-search-label">{uiText("Buscar")}</span>
        <kbd aria-hidden="true">/</kbd>
      </button>
      {open && (
        <div
          className="panel-search-popover"
          id="panel-search-popover"
          role="group"
          aria-label={uiText("Buscar")}
        >
          <div className="panel-search-row">
            <input
              ref={field}
              value={text}
              role="combobox"
              aria-label={uiText("Token, pool, posição ou carteira")}
              aria-expanded={hits.length > 0}
              aria-controls={LIST_ID}
              aria-activedescendant={
                hits.length ? `panel-search-hit-${current}` : undefined
              }
              placeholder={uiText("Token, CA, pool, posição ou carteira")}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                setText(event.target.value);
                setActive(0);
                setPasteError("");
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setActive((current + 1) % Math.max(hits.length, 1));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setActive(
                    (current - 1 + hits.length) % Math.max(hits.length, 1),
                  );
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  pick(hits[current]);
                }
              }}
            />
            <button
              type="button"
              className="button small"
              onClick={() => void paste()}
            >
              <ClipboardText size={14} aria-hidden="true" /> {uiText("Colar")}
            </button>
          </div>
          {pasteError && (
            <p className="panel-search-note" role="alert">
              {uiText(pasteError)}
            </p>
          )}
          {reading && (
            <p className="panel-search-note" role="status">
              {uiText("Lendo o endereço na rede…")}
            </p>
          )}
          {!trimmed && (
            <p className="panel-search-note">
              {uiText(
                "Um nome ou símbolo busca no Scanner; um endereço abre o que ele for: sua posição no Painel, a pool ou o token no Scanner, a carteira em Carteiras.",
              )}
            </p>
          )}
          {hits.length > 0 && (
            <ul className="panel-search-list" id={LIST_ID} role="listbox">
              {hits.map((hit, index) => {
                const Icon =
                  hit.kind === "position"
                    ? SquaresFour
                    : hit.kind === "wallet"
                      ? Wallet
                      : MagnifyingGlass;
                return (
                  <li
                    key={`${hit.kind}:${hit.kind === "scanner" ? hit.query : hit.address}`}
                    id={`panel-search-hit-${index}`}
                    role="option"
                    aria-selected={index === current}
                    className={index === current ? "is-active" : undefined}
                    onPointerEnter={() => setActive(index)}
                    onClick={() => pick(hit)}
                  >
                    <Icon size={16} aria-hidden="true" />
                    <span>
                      <strong>
                        {hit.kind === "scanner" ? uiText(hit.label) : hit.label}
                      </strong>
                      <small>{uiText(hit.detail)}</small>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
