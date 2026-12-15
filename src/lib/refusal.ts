/** A refusal that asking again would only repeat, told by its type (never by
 * its text): an earlier operation still holds the position ("pending": the
 * way out is resolving it), the market is not where the action needs it
 * ("market"), a sale could not be quoted ("unquoted": nothing was saved), or
 * a limit the owner set refuses the plan ("limit": the way out is changing
 * the plan or the limit). */
export type RefusalKind = "pending" | "market" | "unquoted" | "limit";
export class RefusalError extends Error {
  constructor(
    readonly kind: RefusalKind,
    message: string,
  ) {
    super(message);
    this.name = "RefusalError";
  }
}
/** The kind of a refusal, also when it travels as another error's cause. */
export function refusalKind(error: unknown): RefusalKind | undefined {
  for (let depth = 0; error instanceof Error && depth < 5; depth++) {
    if (error instanceof RefusalError) return error.kind;
    error = error.cause;
  }
  return undefined;
}
/** A sale with a token nobody quoted, or with no minimum to hold it to. */
export const UNQUOTED_SALE =
  "Sem cotação agora para vender o restante. Nada foi alterado; tente de novo.";
