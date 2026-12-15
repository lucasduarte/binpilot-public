import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { NextRequest } from "next/server";
import {
  CHALLENGE_HEADER,
  CHALLENGE_NONCE,
  CHALLENGE_PATH,
  CONTROL_HEADER,
  controlTokenMatches,
  engineChallengeProof,
} from "./engine-control";
import { describeError, isLoopbackHost } from "./http-errors";
import { runWithRequestContext } from "./request-context";
import { readBody } from "./body-limit";

/** node:http → Web Request/Response adapter for the terminal API handlers.
 *
 * The engine reuses the exact GET/POST handlers that Next.js used to run
 * in-process: the request is rebuilt as a NextRequest (same URL authority as
 * the browser saw, forwarded by Next in the Host header), handled inside a
 * request context (cookies/headers without Next's request store), and the
 * Response — status, headers, Set-Cookie and a possibly streamed body — is
 * written back. */
export type RouteHandler = (
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) => Promise<Response>;
export type EngineHandlers = { GET: RouteHandler; POST: RouteHandler };
export const ENGINE_MAX_BODY = 1024 * 1024;
const PREFIX = "/api/terminal/";

export const TOKEN_REJECTED_HEADER = "x-binpilot-engine-auth";
function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extra: Record<string, string> = {},
) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(text),
    ...extra,
  });
  res.end(text);
}
/** Split `/api/terminal/a/b%2Fc` into decoded segments; null if malformed. */
export function terminalPath(pathname: string): string[] | null {
  if (!pathname.startsWith(PREFIX)) return null;
  const segments = pathname.slice(PREFIX.length).split("/");
  if (!segments.length || segments.some((s) => !s)) return null;
  try {
    return segments.map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
}
/** Copy a Web Response onto a node ServerResponse, streaming the body. */
export async function writeWebResponse(
  res: ServerResponse,
  response: Response,
  extraSetCookies: string[] = [],
) {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    if (key === "set-cookie") return;
    headers[key] = value;
  });
  const cookies = [...response.headers.getSetCookie(), ...extraSetCookies];
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const body = Readable.fromWeb(
    response.body as unknown as import("node:stream/web").ReadableStream,
  );
  await new Promise<void>((resolve) => {
    body.on("error", () => {
      res.destroy();
      resolve();
    });
    res.on("close", () => {
      body.destroy();
      resolve();
    });
    body.pipe(res);
  });
}

/** Said to a request the engine refused because it is stopping. */
export const ENGINE_RESTARTING =
  "O engine está reiniciando. Nada foi feito com esta solicitação: tente de novo em alguns segundos.";
/** The control commands that start signing work (an opening, a purchase, a
 * sale, an exit): refused while the engine stops. Every other one still
 * answers (status, stop, restart, the launcher's notice, the rebuild minutes,
 * and the dual's control, whose pause and end must stay possible during a
 * shutdown; its "Rebalancear agora" checks the stop itself). */
const CONTROL_STARTS_WORK = new Set([
  "/engine/control/open-dual",
  "/engine/control/open-position",
  "/engine/control/buy-token",
  "/engine/control/sell-token",
  "/engine/control/exit-position",
]);

export function createEngineRequestListener(options: {
  token: () => string;
  /** Answers the proxy's token-free challenge (engine-control.ts). */
  instanceId?: string;
  handlers: () => Promise<EngineHandlers> | EngineHandlers;
  /** Extra token-protected routes outside /api/terminal (CLI control). */
  control?: (
    method: string,
    pathname: string,
    body: Buffer,
  ) => Promise<{ status: number; body: Record<string, unknown> } | undefined>;
  log?: (message: string) => void;
  /** False once the engine started stopping: a POST of the panel (an
   * operation, a plan) or a control command that starts signing work (an
   * opening, a purchase, a sale, an exit) that arrives then, on a keep-alive
   * connection the stop did not cut, is refused instead of being started by
   * a process about to exit. The other control routes still answer. */
  accepting?: () => boolean;
}) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const host = req.headers.host || "";
      // DNS rebinding guard first, identical to Next's proxy.ts.
      if (!isLoopbackHost(host))
        return sendJson(res, 421, { error: "Host não autorizado." });
      // Before the token check: the proof shows this process holds the token
      // of the instance named in engine.json without sending it anywhere.
      if (
        options.instanceId &&
        (req.url || "/").split("?")[0] === CHALLENGE_PATH
      ) {
        const nonce = req.headers[CHALLENGE_HEADER];
        if (
          req.method !== "GET" ||
          typeof nonce !== "string" ||
          !CHALLENGE_NONCE.test(nonce)
        )
          return sendJson(res, 400, { error: "Desafio inválido." });
        return sendJson(res, 200, {
          instanceId: options.instanceId,
          proof: engineChallengeProof(
            options.token(),
            nonce,
            options.instanceId,
          ),
        });
      }
      const presented = req.headers[CONTROL_HEADER];
      if (
        !controlTokenMatches(
          typeof presented === "string" ? presented : undefined,
          options.token(),
        )
      )
        return sendJson(
          res,
          401,
          {
            error:
              "Acesso direto ao engine não autorizado. Use o painel (Next) em http://127.0.0.1.",
            code: "engine-token",
          },
          // Lets the Next proxy distinguish a stale token from an API 401.
          { [TOKEN_REJECTED_HEADER]: "rejected" },
        );
      const method = req.method || "GET";
      const url = new URL(req.url || "/", `http://${host}`);
      if (!["GET", "POST", "HEAD"].includes(method))
        return sendJson(res, 405, { error: "Método não suportado." });
      const body =
        method === "POST"
          ? await readBody(req, ENGINE_MAX_BODY, req.headers["content-length"])
          : undefined;
      if (url.pathname.startsWith("/engine/control/") && options.control) {
        if (
          method === "POST" &&
          options.accepting &&
          !options.accepting() &&
          CONTROL_STARTS_WORK.has(url.pathname)
        )
          return sendJson(
            res,
            503,
            { error: ENGINE_RESTARTING, code: "engine-stopping" },
            { Connection: "close", "Retry-After": "5" },
          );
        const result = await options.control(
          method,
          url.pathname,
          body || Buffer.alloc(0),
        );
        if (result) return sendJson(res, result.status, result.body);
      }
      const path = terminalPath(url.pathname);
      if (!path) return sendJson(res, 404, { error: "Rota não encontrada." });
      if (method === "POST" && options.accepting && !options.accepting())
        return sendJson(
          res,
          503,
          { error: ENGINE_RESTARTING, code: "engine-stopping" },
          { Connection: "close", "Retry-After": "5" },
        );
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        // The control token authenticates Next only; handlers never see it.
        if (key === CONTROL_HEADER || value === undefined) continue;
        if (Array.isArray(value)) for (const v of value) headers.append(key, v);
        else headers.set(key, value);
      }
      const request = new NextRequest(url, {
        method: method === "HEAD" ? "GET" : method,
        headers,
        body: body && body.length ? body : undefined,
      });
      const handlers = await options.handlers();
      const handler = method === "POST" ? handlers.POST : handlers.GET;
      await runWithRequestContext(headers, async (context) => {
        const response = await handler(request, {
          params: Promise.resolve({ path }),
        });
        await writeWebResponse(
          res,
          method === "HEAD" ? new Response(null, response) : response,
          context.setCookies(),
        );
      });
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 413)
        return sendJson(res, 413, { error: "Solicitação muito grande." });
      options.log?.(`[engine-http] ${describeError(error)}`);
      sendJson(res, 500, {
        error:
          "Erro interno do engine. Verifique data/logs/engine.log e tente novamente.",
      });
    }
  };
}
