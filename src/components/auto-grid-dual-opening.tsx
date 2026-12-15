"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, TerminalApiError } from "@/lib/terminal-api";
import {
  DUAL_OPEN_PREVIEW_MAX_AGE_MS,
  dualSolReserveSol,
} from "@/lib/auto-grid-dual-policy";
import {
  DUAL_FORM_FACTORY,
  DUAL_NO_SWAP_TEXT,
  DUAL_ONE_SIDE_TEXT,
  dualBandView,
  dualEffectiveForm,
  dualFollowBlock,
  dualFormFrom,
  dualFormSettings,
  dualHiddenReview,
  dualHideAmounts,
  dualMaxAmounts,
  dualOpenBody,
  dualOneSideNote,
  dualOneSideAutoWarning,
  dualEmptySide,
  dualOpeningProblem,
  dualPriceNow,
  type DualBalances,
  type DualForm,
} from "@/lib/auto-grid-dual-view";
import type { DualOpeningResult } from "@/lib/auto-grid-dual-result-view";
import type { AutoGridDualSettings } from "@/lib/auto-grid-dual-policy";
import {
  dualLinkSettings,
  type DualLinkPreset,
} from "@/lib/auto-grid-dual-link";
import type { Pool } from "@/lib/types";
import {
  DualAutoFields,
  DualBudgetField,
  DualDirectionFields,
  DualShapeFields,
  DualSideFields,
} from "./auto-grid-dual-fields";

/** The opt-in of the wizard: while checked, the dual's own form replaces the
 * ordinary deposit step. */
export function AutoGridDualChoice({
  checked,
  onChange,
  disabled,
  pool,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  pool: Pick<Pool, "x" | "y">;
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
          <strong>{uiText("Auto Grid dual")}</strong>
          <small>
            {uiText("Abre os dois lados de uma vez, sem swap:")} {pool.x.symbol}{" "}
            {uiText("em cima do preço e")} {pool.y.symbol}{" "}
            {uiText(
              "embaixo, na quantidade que você escolher de cada um (um lado pode ficar em 0, para abrir só com um token). A faixa acompanha o preço nas direções que você ligar.",
            )}
          </small>
        </span>
      </label>
    </div>
  );
}

/** `ready`: the engine's preview, with the active bin it was built at and
 * when (the opening carries both back and is sent only for it). */
type Preview =
  | { phase: "idle" }
  | { phase: "waiting" }
  | { phase: "loading"; key: string }
  | {
      phase: "ready";
      key: string;
      review: string[];
      activeBin: number;
      builtAt: string;
    }
  | { phase: "error"; key: string; message: string };

/** `finished`: the engine answered and the wizard took the result to its
 * Execução step (this form is gone; nothing is sent from here again). */
type Outcome = { phase: "idle" } | { phase: "sending" } | { phase: "finished" };

type OpenAnswer = {
  ok: boolean;
  dryRun?: boolean;
  pending?: boolean;
  activeBin?: number;
  builtAt?: string;
  review?: string[];
  message?: string;
  position?: string;
  operation?: string;
  signature?: string;
  autoRebalanceWarning?: string;
  autoRebalanceMaxTriggerPercent?: number;
  settings?: AutoGridDualSettings;
  balancesBefore?: DualBalances;
  balancesAfter?: DualBalances;
};

const PREVIEW_DELAY_MS = 900;
/** The preview expires here a little before the engine's own limit, so an
 * opening sent from it is never refused for its age on the way. */
const PREVIEW_EXPIRY_MS = DUAL_OPEN_PREVIEW_MAX_AGE_MS - 10_000;
const PREVIEW_LOCK = /Já há uma abertura em andamento/;
const PREVIEW_RETRIES = 5;
const PREVIEW_RETRY_MS = 2000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function AutoGridDualOpening({
  pool,
  hidden,
  hookNotice,
  hookPending,
  acceptHookRisk,
  onBusy,
  onResult,
  restore,
  link,
}: {
  pool: Pool;
  hidden: boolean;
  link?: Pick<
    DualLinkPreset,
    "abovePercent" | "belowPercent" | "autoTriggerPercent"
  >;
  /** The transfer-hook warning of the wizard, when a token has one. */
  hookNotice?: ReactNode;
  /** The warning was not acknowledged yet: nothing is previewed or sent. */
  hookPending?: boolean;
  acceptHookRisk?: boolean;
  /** The opening is being sent (the wizard cannot be closed under it). */
  onBusy?: (busy: boolean) => void;
  /** The engine answered the real opening (opened, may still land, or
   * refused): the wizard shows it in its Execução step. */
  onResult: (result: DualOpeningResult) => void;
  /** The form of a refused opening, to go back to and fix. */
  restore?: DualForm;
}) {
  const [form, setForm] = useState<DualForm>();
  const [fromLast, setFromLast] = useState(false);
  const [linkNote, setLinkNote] = useState("");
  const linkNow = useRef(link);
  linkNow.current = link;
  const [balances, setBalances] = useState<DualBalances | null | undefined>();
  const [loadError, setLoadError] = useState("");
  const [preview, setPreview] = useState<Preview>({ phase: "idle" });
  const [outcome, setOutcome] = useState<Outcome>({ phase: "idle" });
  const sending = useRef(false);
  // The engine opens ONE thing at a time (a dry run included): previews go one
  // after the other, a newer one waits for the one on its way, and the real
  // opening waits for it too.
  const inFlight = useRef<Promise<unknown>>(Promise.resolve());
  // Which amounts came from the last opening and were not typed by the owner.
  const prefilled = useRef({ x: false, y: false });
  // The owner clicked "Rebalancear automático" himself; and what it was before
  // a side was left empty (a dual of a single token opens with it OFF).
  const autoTouched = useRef(false);
  const autoBeforeOneSide = useRef<boolean | undefined>(undefined);
  const hiddenNow = useRef(hidden);
  hiddenNow.current = hidden;
  const restoreForm = useRef(restore);
  const [retry, setRetry] = useState(0);
  const symbols = { x: pool.x.symbol, y: pool.y.symbol };
  // The hidden mode: no balance or amount in any text.
  const shield = (text: string) =>
    hidden ? dualHideAmounts(text, [symbols.x, symbols.y]) : text;

  // The last used values (or the factory's) and the wallet's balances of this
  // pool's two tokens.
  useEffect(() => {
    let live = true;
    setForm(undefined);
    setBalances(undefined);
    setLoadError("");
    setLinkNote("");
    setPreview({ phase: "idle" });
    setOutcome({ phase: "idle" });
    // A link's widths over the settings loaded, fitted to the pool.
    const fromLink = (settings: AutoGridDualSettings) => {
      if (!linkNow.current) return settings;
      const fitted = dualLinkSettings(settings, pool.binStep, linkNow.current);
      setLinkNote(fitted.note ?? "");
      return fitted.settings;
    };
    api<{
      settings: AutoGridDualSettings;
      amountX?: string;
      amountY?: string;
      dailyBudgetSol?: string;
      fromLast: boolean;
    }>("auto-grid-dual", { action: "defaults", pool: pool.address })
      .then((d) => {
        if (!live) return;
        // Back from a refusal: the form as it was sent, not the last used.
        if (restoreForm.current) {
          prefilled.current = { x: false, y: false };
          setForm(restoreForm.current);
          setFromLast(false);
          return;
        }
        // Hidden mode: the size of the last position is never put in the
        // fields (they would show it); the owner types the amounts.
        const keep = !hiddenNow.current && !!(d.amountX || d.amountY);
        prefilled.current = {
          x: keep && !!d.amountX,
          y: keep && !!d.amountY,
        };
        setForm(
          dualFormFrom(
            fromLink(d.settings),
            keep ? { x: d.amountX, y: d.amountY } : {},
            undefined,
            d.dailyBudgetSol,
          ),
        );
        setFromLast(d.fromLast);
      })
      .catch((e) => {
        if (!live) return;
        // The form of a refused opening first, then the link's widths over
        // the factory's.
        if (restoreForm.current) {
          prefilled.current = { x: false, y: false };
          setForm(restoreForm.current);
          return;
        }
        setForm(dualFormFrom(fromLink(DUAL_FORM_FACTORY)));
        setFromLast(false);
        setLoadError(
          e instanceof Error
            ? `Não consegui ler os últimos valores usados (${e.message}). Valores padrão.`
            : "Valores padrão.",
        );
      });
    api<{ enabled: boolean; balances?: DualBalances | null }>(
      `auto-grid-dual-world?pool=${encodeURIComponent(pool.address)}`,
    )
      .then((d) => live && setBalances(d.balances ?? null))
      .catch(() => live && setBalances(null));
    return () => {
      live = false;
    };
  }, [pool.address]);

  // Turning the hidden mode ON clears amounts that were only filled in from
  // the last opening (what the owner typed is his own and stays).
  useEffect(() => {
    const { x, y } = prefilled.current;
    if (hidden && (x || y)) {
      prefilled.current = { x: false, y: false };
      setForm(
        (current) =>
          current && {
            ...current,
            ...(x ? { amountX: "" } : {}),
            ...(y ? { amountY: "" } : {}),
          },
      );
    }
  }, [hidden]);

  // A band too wide to follow opens with both directions OFF, and the form
  // says so (the checkboxes are disabled): it is never accepted on and ignored.
  const followBlock = form ? dualFollowBlock(form, pool.binStep) : undefined;
  const effective = form ? dualEffectiveForm(form, pool.binStep) : undefined;
  const problem = effective
    ? dualOpeningProblem(effective, pool, balances ?? undefined)
    : undefined;
  const shownProblem = problem && shield(problem);
  const body =
    effective && !problem
      ? dualOpenBody(effective, pool.address, { dryRun: true, acceptHookRisk })
      : undefined;
  const key = body ? JSON.stringify(body) : undefined;

  // The preview follows the form, a moment after the last keystroke.
  useEffect(() => {
    // Sending or sent: no new preview (the opening is the form it was made
    // for; a refused one goes to the Execução step and comes back here).
    if (outcome.phase !== "idle") return;
    if (!key || hookPending) {
      setPreview({ phase: "idle" });
      return;
    }
    let live = true;
    setPreview({ phase: "waiting" });
    const timer = setTimeout(async () => {
      await inFlight.current.catch(() => undefined);
      // A newer form took over while the last one was on its way: skip.
      if (!live) return;
      setPreview({ phase: "loading", key });
      const ask = async (): Promise<Preview> => {
        for (let attempt = 0; ; attempt++) {
          let message: string;
          try {
            const answer = await api<OpenAnswer>("open-dual", JSON.parse(key));
            if (
              answer.ok &&
              answer.dryRun &&
              Number.isSafeInteger(answer.activeBin) &&
              answer.builtAt
            )
              return {
                phase: "ready",
                key,
                review: answer.review ?? [],
                activeBin: answer.activeBin!,
                builtAt: answer.builtAt,
              };
            message =
              answer.ok && answer.dryRun
                ? "A simulação não disse o preço em que foi montada. Tente de novo."
                : (answer.message ?? "A simulação da abertura não saiu.");
          } catch (e) {
            message =
              e instanceof Error
                ? e.message
                : "A simulação da abertura não saiu.";
          }
          // The engine's global lock (another opening or preview on its way):
          // wait and ask again, a few times.
          if (PREVIEW_LOCK.test(message) && attempt < PREVIEW_RETRIES && live) {
            await wait(PREVIEW_RETRY_MS);
            if (!live) return { phase: "idle" };
            continue;
          }
          return { phase: "error", key, message };
        }
      };
      const running = ask();
      inFlight.current = running;
      const result = await running;
      if (live) setPreview(result);
    }, PREVIEW_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key, hookPending, outcome.phase, retry]);

  const band = effective ? dualBandView(effective, pool) : undefined;
  const oneSide = effective ? dualOneSideNote(effective, pool) : undefined;
  const emptySide = effective ? dualEmptySide(effective) : undefined;
  const now = dualPriceNow(pool);
  // A preview is good to open from for a short time (the engine refuses an
  // older one): past it, a little before the engine's limit, the button
  // offers to refresh it instead of sending.
  const shownAt = preview.phase === "ready" ? preview.builtAt : undefined;
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    setExpired(false);
    if (!shownAt) return;
    const timer = setTimeout(() => setExpired(true), PREVIEW_EXPIRY_MS);
    return () => clearTimeout(timer);
  }, [shownAt]);
  const current = preview.phase === "ready" && preview.key === key;
  const ready = current && !expired;
  const stale = current && expired;

  async function open() {
    if (
      !form ||
      !effective ||
      !key ||
      !ready ||
      preview.phase !== "ready" ||
      sending.current
    )
      return;
    sending.current = true;
    onBusy?.(true);
    setOutcome({ phase: "sending" });
    // What the Execução step shows of the opening, whatever the answer.
    const sent = JSON.parse(key) as ReturnType<typeof dualOpenBody>;
    const base = {
      review: [] as string[],
      settings: dualFormSettings(effective)!,
      amounts: { x: sent.amountX, y: sent.amountY },
      form,
    };
    const finish = (result: DualOpeningResult) => {
      setOutcome({ phase: "finished" });
      onResult(result);
    };
    try {
      await inFlight.current.catch(() => undefined);
      // The opening is the preview the owner read: the engine refuses it if
      // the price moved past the limit since, or the preview is too old.
      const real = {
        ...sent,
        dryRun: false,
        previewActive: preview.activeBin,
        previewAt: preview.builtAt,
      };
      const answer = await api<OpenAnswer>("open-dual", real);
      const known = {
        ...base,
        ...(answer.review?.length ? { review: answer.review } : {}),
        ...(answer.settings ? { settings: answer.settings } : {}),
        ...(answer.position ? { position: answer.position } : {}),
        ...(answer.operation ? { operation: answer.operation } : {}),
        ...(answer.signature ? { signature: answer.signature } : {}),
        ...(answer.autoRebalanceWarning
          ? {
              autoRebalanceWarning: answer.autoRebalanceWarning,
              ...(answer.autoRebalanceMaxTriggerPercent !== undefined
                ? {
                    autoRebalanceMaxTriggerPercent:
                      answer.autoRebalanceMaxTriggerPercent,
                  }
                : {}),
            }
          : {}),
        ...(answer.balancesBefore
          ? { balancesBefore: answer.balancesBefore }
          : {}),
        ...(answer.balancesAfter
          ? { balancesAfter: answer.balancesAfter }
          : {}),
      };
      if (answer.ok)
        finish({
          ...known,
          phase: "done",
          message: answer.message ?? "Auto Grid dual aberto.",
        });
      else if (answer.pending)
        finish({
          ...known,
          phase: "pending",
          message:
            answer.message ??
            "A abertura ainda está em andamento. Não reenvie: confira em Operações.",
        });
      else
        finish({
          ...base,
          phase: "refused",
          message:
            answer.message ?? "A abertura foi recusada. Nada foi aberto.",
        });
    } catch (e) {
      // The engine's refusal (an HTTP 4xx) means nothing was opened. A
      // dropped connection or a server error (5xx) does not: the opening may
      // be running on the engine, so it is never offered again from here.
      const message =
        e instanceof Error
          ? e.message
          : "Não foi possível abrir. Confira em Operações antes de repetir.";
      finish(
        e instanceof TerminalApiError && e.status < 500
          ? { ...base, phase: "refused", message }
          : {
              ...base,
              phase: "pending",
              message: `${message} Não reenvie: confira em Operações antes de repetir.`,
            },
      );
    } finally {
      sending.current = false;
      onBusy?.(false);
    }
  }

  // A dual of a single token opens with the automatic rebalance OFF: ON, it
  // would spread the token into the side opened empty (a sell ladder above
  // the price getting the token below the opening price). The owner's own
  // click on the box wins, and going back to two sides gives back what it was.
  useEffect(() => {
    if (!form || autoTouched.current) return;
    if (emptySide && autoBeforeOneSide.current === undefined) {
      autoBeforeOneSide.current = form.autoRebalance;
      if (form.autoRebalance)
        setForm((current) => current && { ...current, autoRebalance: false });
    } else if (!emptySide && autoBeforeOneSide.current !== undefined) {
      const back = autoBeforeOneSide.current;
      autoBeforeOneSide.current = undefined;
      if (back)
        setForm((current) => current && { ...current, autoRebalance: true });
    }
    // Only the side left empty drives it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emptySide, !!form]);

  // The result is the Execução step's (the wizard took it): no form here.
  if (outcome.phase === "finished") return null;

  const busy = outcome.phase === "sending";
  const patch = (change: Partial<DualForm>) =>
    setForm((current) => {
      if ("autoRebalance" in change) autoTouched.current = true;
      if ("amountX" in change) prefilled.current.x = false;
      if ("amountY" in change) prefilled.current.y = false;
      return current && { ...current, ...change };
    });
  return (
    <div className="dual-opening">
      <h3>
        {uiText("Auto Grid dual ·")} {pool.name}
      </h3>
      <p className="muted">
        {symbols.x} {uiText("fica em cima do preço e")} {symbols.y}{" "}
        {uiText("embaixo.")} {uiText(DUAL_NO_SWAP_TEXT)}{" "}
        {uiText(DUAL_ONE_SIDE_TEXT)}
      </p>
      {loadError && (
        <small className="muted" role="note">
          {uiText(shield(loadError))}
        </small>
      )}
      {linkNote && (
        <div className="notice" role="status">
          {uiText(linkNote)}
        </div>
      )}
      {!form ? (
        <p className="muted" role="status">
          {uiText("Lendo os últimos valores usados…")}
        </p>
      ) : (
        <>
          {fromLast && (
            <small className="muted" role="note">
              {uiText("Valores iniciais: os da sua última abertura.")}
            </small>
          )}
          <DualSideFields
            form={effective!}
            onChange={patch}
            pool={pool}
            disabled={busy}
            hidden={hidden}
            amounts={{
              balances,
              max: balances
                ? dualMaxAmounts(
                    balances,
                    pool,
                    band ? band.aboveBins + band.belowBins : undefined,
                  )
                : undefined,
            }}
          />
          {oneSide && (
            <small className="muted dual-one-side" role="note">
              {uiText(shield(oneSide))}
            </small>
          )}
          <div className="dual-band" aria-label={uiText("Faixa resultante")}>
            <span>
              {uiText("Faixa")}
              <strong>{band ? uiText(band.text) : "—"}</strong>
            </span>
            <span>
              {uiText("Bins")}
              <strong>
                {band
                  ? uiText(
                      `${band.aboveBins} ${symbols.x} + ${band.belowBins} ${symbols.y}`,
                    )
                  : "—"}
              </strong>
            </span>
            <span>
              {uiText("Preço agora")}
              <strong>{uiText(now ?? "—")}</strong>
            </span>
          </div>
          <DualShapeFields form={form} onChange={patch} disabled={busy} />
          <DualDirectionFields
            form={form}
            onChange={patch}
            symbols={symbols}
            disabled={busy}
            followBlock={followBlock?.text}
          />
          <DualAutoFields
            form={effective!}
            onChange={patch}
            pool={pool}
            disabled={busy}
            oneSideWarning={
              emptySide ? dualOneSideAutoWarning(emptySide, pool) : undefined
            }
          />
          <DualBudgetField form={form} onChange={patch} disabled={busy} />
          {uiText(hookNotice)}
          {shownProblem && (
            <p className="auto-grid-problem" role="alert">
              {uiText(shownProblem)}
            </p>
          )}
          <div className="dual-preview" aria-live="polite">
            <h4>{uiText("Prévia")}</h4>
            <small className="muted">
              {uiText(
                "O motor confere de novo a reserva de SOL (aluguel das contas, taxas e",
              )}{" "}
              {uiText(dualSolReserveSol())}{" "}
              {uiText("SOL que a carteira mantém) depois de montar o plano.")}
            </small>
            {problem ? (
              <small className="muted">
                {uiText("Corrija o campo acima para ver a prévia.")}
              </small>
            ) : hookPending ? (
              <small className="muted">
                {uiText(
                  'Leia o aviso do token e toque em "Entendi o risco" para ver a prévia.',
                )}
              </small>
            ) : preview.phase === "error" ? (
              <>
                <p className="error-banner" role="alert">
                  {uiText(shield(preview.message))}
                </p>
                <button
                  type="button"
                  className="button small"
                  onClick={() => setRetry((n) => n + 1)}
                >
                  {uiText("Tentar de novo")}
                </button>
              </>
            ) : preview.phase === "ready" ? (
              <>
                <ul className="dual-review">
                  {hidden && (
                    <li>
                      {uiText(
                        "Valores e taxas ocultos (modo oculto): as linhas com dinheiro não aparecem.",
                      )}
                    </li>
                  )}
                  {(hidden
                    ? dualHiddenReview(preview.review, [symbols.x, symbols.y])
                    : preview.review
                  ).map((line) => (
                    <li key={line}>{uiText(line)}</li>
                  ))}
                </ul>
                {stale && (
                  <small className="muted" role="status">
                    {uiText("Esta prévia já tem quase")}{" "}
                    {uiText(DUAL_OPEN_PREVIEW_MAX_AGE_MS / 60_000)}{" "}
                    {uiText(
                      "min: atualize antes de abrir (o preço pode ter andado).",
                    )}
                  </small>
                )}
              </>
            ) : (
              <small className="muted" role="status">
                {preview.phase === "loading"
                  ? uiText(
                      "Montando e simulando a abertura (nada é assinado nem enviado)…",
                    )
                  : uiText(
                      "A prévia aparece depois que você parar de digitar.",
                    )}
              </small>
            )}
          </div>
          <div className="dual-actions">
            <button
              type="button"
              className="button primary"
              disabled={
                busy || (!ready && !stale) || !!problem || !!hookPending
              }
              title={
                ready
                  ? uiText(
                      "Abre o que a prévia mostra: se o preço andou mais que o limite desde a prévia, nada é enviado e você vê a prévia de novo",
                    )
                  : stale
                    ? uiText(
                        "A prévia ficou velha: monta e simula de novo no preço de agora (nada é enviado)",
                      )
                    : uiText("Espere a prévia ficar pronta")
              }
              onClick={() => (stale ? setRetry((n) => n + 1) : void open())}
            >
              {busy
                ? uiText("Abrindo… não feche esta janela")
                : stale
                  ? uiText("Atualizar prévia")
                  : uiText("Abrir Auto Grid dual")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
