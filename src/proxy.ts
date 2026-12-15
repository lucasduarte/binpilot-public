import { NextResponse, type NextRequest } from "next/server";

// Kept self-contained: Proxy runs before routing and must not depend on
// server modules or shared globals (see Next.js proxy docs).
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

/** DNS-rebinding guard. The terminal is a local app bound to 127.0.0.1; a
 * foreign name resolving to loopback still carries its own Host header and is
 * refused before any page, asset or API route runs. */
export function proxy(request: NextRequest) {
  if (LOOPBACK_HOST.test(request.headers.get("host") || "")) return;
  return NextResponse.json(
    {
      error:
        "Host não autorizado. Acesse por http://127.0.0.1:<porta> ou http://localhost:<porta> neste computador; acesso pela rede (IP da LAN ou outro nome) não é suportado.",
    },
    { status: 421, headers: { "Cache-Control": "no-store" } },
  );
}
