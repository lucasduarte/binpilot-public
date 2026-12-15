/** A request body of at most `limit` bytes, read chunk by chunk: a declared
 * Content-Length above it is refused before reading, and a body without one
 * (chunked) stops being read as soon as it passes the limit. Throws an error
 * with `status: 413`. Used by the engine (engine-http.ts) and by the Next proxy
 * (engine-proxy.ts). */
export async function readBody(
  body: AsyncIterable<Uint8Array> | null,
  limit: number,
  contentLength?: string | null,
) {
  const declared = Number(contentLength || 0);
  if (declared > limit)
    throw Object.assign(new Error("too large"), { status: 413 });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.length;
    if (size > limit)
      throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
