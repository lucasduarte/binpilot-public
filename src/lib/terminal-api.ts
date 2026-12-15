import { terminalFetch } from "./browser-key";
export class TerminalConnectionError extends Error {}
/** HTTP error from the terminal API with its machine-readable code. */
export class TerminalApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "TerminalApiError";
  }
}
/** Sensitive actions answer 403 {code:"reauth-required"}: the panel registers
 * a handler that asks for the vault password (POST vault/reauth) and resolves
 * true when confirmed, so the original request is retried once. */
type ReauthHandler = (message: string) => Promise<boolean>;
let reauthHandler: ReauthHandler | undefined;
export function setReauthHandler(handler: ReauthHandler | undefined) {
  reauthHandler = handler;
}

export async function api<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await request<T>(path, body, signal);
  } catch (error) {
    if (
      error instanceof TerminalApiError &&
      error.code === "reauth-required" &&
      reauthHandler &&
      path !== "vault/reauth" &&
      (await reauthHandler(error.message))
    )
      return request<T>(path, body, signal);
    throw error;
  }
}
async function request<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  let response: Response;
  try {
    response = await terminalFetch(`/api/terminal/${path}`, {
      signal,
      method: body === undefined ? "GET" : "POST",
      headers:
        body === undefined
          ? undefined
          : {
              "Content-Type": "application/json",
              ...(path === "plans"
                ? { "Idempotency-Key": crypto.randomUUID() }
                : {}),
            },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new TerminalConnectionError(
      body === undefined
        ? "Conexão com o servidor interrompida. Aguardando uma nova consulta."
        : "A resposta do servidor foi interrompida. Aguarde a conferência das operações antes de tentar novamente.",
    );
  }
  // Errors are JSON {error} with 4xx/5xx statuses; a proxy, crash page or
  // empty body must still surface a readable message instead of a parse error.
  const data = (await response.json().catch(() => null)) as {
    error?: unknown;
    code?: unknown;
  } | null;
  if (!response.ok || !data || data.error)
    throw new TerminalApiError(
      typeof data?.error === "string" && data.error
        ? data.error
        : response.ok
          ? "Resposta inválida do servidor."
          : `Não foi possível consultar o terminal (HTTP ${response.status}).`,
      response.status,
      typeof data?.code === "string" ? data.code : undefined,
    );
  return data as T;
}
