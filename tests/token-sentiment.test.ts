import assert from "node:assert/strict";
import test from "node:test";
import { readSentiment } from "../src/lib/token-sentiment";

test("sentiment keeps each key on its own host and preserves the search", async () => {
  for (const [reader, host, key] of [
    [{ blipbirdKey: "new" }, "api.blipbird.com", "new"],
    ["old", "api.twitterapi.io", "old"],
  ] as const) {
    const result = await readSentiment("mint", "SOL", reader, async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, host);
      assert.equal(url.pathname, "/twitter/tweet/advanced_search");
      assert.equal(url.searchParams.get("queryType"), "Latest");
      assert.match(url.searchParams.get("query")!, /mint.*SOL.*since_time:/);
      assert.equal(new Headers(init?.headers).get("X-API-Key"), key);
      assert.equal(init?.redirect, "error");
      return Response.json({ tweets: [] });
    });
    assert.equal(result.sample, 0);
  }
});

test("a failed search is not a neutral reading", async () => {
  await assert.rejects(
    readSentiment("mint", "SOL", { blipbirdKey: "new" }, async () =>
      Response.json({ status: "error", tweets: [] })),
    /Falha/,
  );
  await assert.rejects(
    readSentiment("mint", "SOL", "old", async () => new Response(null, { status: 410 })),
    /BLIPBIRD_API_KEY/,
  );
});
