import type { RpcNode } from "./rpc-nodes";

/** A secret part of an RPC URL: "***" and its last 4 characters (they tell
 * two keys apart), or "***" alone when it is short. Pure: runs in the
 * browser too. */
const hidden = (value: string) =>
  value.length > 8 ? `***${value.slice(-4)}` : "***";
/** Host kept; credentials, path segments and query values hidden, e.g.
 * https://mainnet.helius-rpc.com/?api-key=***1a2b. */
export function maskRpcUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "***";
  }
  const segments = url.pathname.split("/").filter(Boolean);
  const path = segments.length
    ? `/${segments.map(hidden).join("/")}${url.pathname.endsWith("/") ? "/" : ""}`
    : "/";
  const query = [...url.searchParams]
    .map(([name, value]) => (value ? `${name}=${hidden(value)}` : hidden(name)))
    .join("&");
  return `${url.protocol}//${url.username || url.password ? "***@" : ""}${url.host}${path}${query ? `?${query}` : ""}${url.hash ? "#***" : ""}`;
}
export const maskRpcNode = <T extends RpcNode>(node: T): T => ({
  ...node,
  url: maskRpcUrl(node.url),
});
