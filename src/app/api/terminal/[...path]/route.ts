import { proxyToEngine } from "@/lib/engine-proxy";

// Thin proxy: the terminal API runs in the engine process (npm run engine),
// the only process that holds vault keys and signs. Host/Origin are checked
// here before forwarding; offline engine → 503 with instructions.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => proxyToEngine(request);
export const POST = (request: Request) => proxyToEngine(request);
