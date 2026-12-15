export type TransferHookAudit = {
  symbol: string;
  /** The hook authority that was audited: another one is a new audit. */
  hookAuthority: string;
  /** Every extension of the mint when audited (ExtensionType names). */
  extensions: readonly string[];
};

export const TRANSFER_HOOK_AUDITS: Readonly<Record<string, TransferHookAudit>> =
  {};

export const TRANSFER_HOOK_ALLOWED_MINTS: readonly string[] =
  Object.keys(TRANSFER_HOOK_AUDITS);

export const isTransferHookAllowedMint = (mint: string | undefined) =>
  !!mint && TRANSFER_HOOK_ALLOWED_MINTS.includes(mint);

/** The symbols of the pair's tokens that are on the allowlist (the panel asks
 * for the acknowledgement before building a deposit of them). */
export const hookRiskSymbolsOf = (
  tokens: readonly { mint: string; symbol?: string }[],
) =>
  tokens
    .filter((token) => isTransferHookAllowedMint(token.mint))
    .map((token) => token.symbol || token.mint.slice(0, 5));

/** The issuer key as the owner can recognise it: the first and last four
 * characters of each distinct hook authority audited above. */
const shortKey = (key: string) => `${key.slice(0, 4)}…${key.slice(-4)}`;
export const HOOK_RISK_KEYS = [
  ...new Set(Object.values(TRANSFER_HOOK_AUDITS).map((a) => a.hookAuthority)),
]
  .map(shortKey)
  .join(" e ");

/** What the acknowledgement says (panel dialog, Telegram card, command). The
 * one issuer key holds every power listed (see the audit above). */
export const HOOK_RISK_TITLE = "Token com risco de bloqueio";
export const HOOK_RISK_TEXT = [
  `O emissor deste token (chave ${HOOK_RISK_KEYS}) pode, quando quiser, ligar um programa que bloqueia transferências.`,
  "Se ele fizer isso, você pode ficar sem conseguir vender o token nem sacar a liquidez.",
  "A mesma chave também pode mover ou queimar o token de qualquer conta, inclusive a da pool e a sua, congelar contas e pausar o token inteiro.",
] as const;
/** The same powers in one short sentence (panel notice, Telegram line). */
export const HOOK_RISK_SUMMARY = `a chave do emissor (${HOOK_RISK_KEYS}) pode ligar um bloqueio de transferências (você pode não conseguir vender nem sacar), mover ou queimar o token de qualquer conta, inclusive a da pool e a sua, congelar contas e pausar o token`;
/** The refusal of a deposit built without the acknowledgement. */
export const hookRiskNotAccepted = (symbols: readonly string[]) =>
  `${symbols.join(", ")}: ${HOOK_RISK_SUMMARY.charAt(0).toUpperCase()}${HOOK_RISK_SUMMARY.slice(1)}. Confirme o aviso ("Entendi o risco", ou --accept-hook-risk no comando) e envie de novo. Nada foi enviado.`;
export const hookRiskLine = (symbols: string) =>
  `⚠️ Risco de bloqueio · ${symbols}: ${HOOK_RISK_SUMMARY}`;

/** The planner's gate (execution.ts createOperation): why this input must not
 * be built, given the symbols of its pool's allowlisted tokens. Only a NEW
 * deposit ("open", "add") needs the acknowledgement; a reshape or reposition
 * moves a position that already carries the token, and a close, remove,
 * claim or exit never asks. */
export function hookRiskGate(
  input: { action: string; acceptHookRisk?: true },
  symbols: readonly string[],
): string | undefined {
  if (
    symbols.length &&
    (input.action === "open" || input.action === "add") &&
    input.acceptHookRisk !== true
  )
    return hookRiskNotAccepted(symbols);
  return undefined;
}
