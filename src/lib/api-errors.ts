import { NextResponse } from "next/server";
import { z } from "zod";
import { HttpError, describeError, redactSecrets } from "./http-errors";
import { message } from "./validation";

// Programming/runtime faults (and anything that is not an Error) are not
// user-facing: their text can carry internals or provider URLs.
const UNEXPECTED = [
  TypeError,
  ReferenceError,
  RangeError,
  SyntaxError,
  EvalError,
  URIError,
];
/** Map a thrown value to a JSON error response with a meaningful status:
 * 401/403/404/429 from HttpError, 400 for validation and domain messages,
 * 502 for an unreachable provider and 500 (generic text) otherwise. */
export function errorResponse(error: unknown) {
  const respond = (status: number, text: string, code?: string) =>
    NextResponse.json(code ? { error: text, code } : { error: text }, {
      status,
      headers: { "Cache-Control": "no-store" },
    });
  if (error instanceof HttpError) {
    // Machine-readable reason for the panel (e.g. "reauth-required").
    const code = (error as { code?: unknown }).code;
    return respond(
      error.status,
      error.message,
      typeof code === "string" ? code : undefined,
    );
  }
  if (error instanceof z.ZodError) return respond(400, message(error));
  if (error instanceof TypeError && /fetch failed/i.test(error.message)) {
    console.error("[api] Provedor indisponível:", describeError(error));
    return respond(
      502,
      "Não foi possível contatar um provedor externo. Tente novamente.",
    );
  }
  if (
    !(error instanceof Error) ||
    UNEXPECTED.some((type) => error.constructor === type)
  ) {
    console.error("[api] Erro inesperado:", describeError(error));
    return respond(
      500,
      "Erro interno do servidor. Tente novamente; se persistir, verifique os registros do servidor.",
    );
  }
  return respond(400, redactSecrets(message(error)));
}
