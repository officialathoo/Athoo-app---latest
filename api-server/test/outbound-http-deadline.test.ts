import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { fetchConfiguredUpstream } from "../src/lib/outboundHttp.ts";

test("configured HTTP upstreams deny redirected credentials and time out stalled response bodies", async () => {
  let sinkHits = 0;
  const sink = createServer((_req,res) => { sinkHits++; res.end("not permitted"); });
  sink.listen(0,"127.0.0.1"); await once(sink,"listening");
  const sinkAddress = sink.address(); assert.ok(sinkAddress && typeof sinkAddress !== "string");
  const upstream = createServer((req,res) => {
    if(req.url === "/redirect") {
      res.writeHead(307, {location:"http://127.0.0.1:"+sinkAddress.port+"/sink"}); res.end();
    } else if (req.url === "/stall") {
      res.writeHead(200, {"content-type":"application/json"}); res.write('{"incomplete":');
    } else {
      res.writeHead(200, {"content-type":"application/json"}); res.end('{"ok":true}');
    }
  });
  upstream.listen(0,"127.0.0.1"); await once(upstream,"listening");
  const address = upstream.address(); assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:"+address.port;
  try {
    const good = await fetchConfiguredUpstream(url+"/ok",{},1000);
    assert.deepEqual(await good.json(),{ok:true});
    await assert.rejects(fetchConfiguredUpstream(url+"/redirect",{method:"POST",body:"fixture only",headers:{"X-Test-Key":"not-a-live-secret"}},1000));
    assert.equal(sinkHits,0);
    const stalled = await fetchConfiguredUpstream(url+"/stall",{},200);
    await assert.rejects(stalled.text(), /abort|timeout/i);
    const controller = new AbortController();
    const pending = await fetchConfiguredUpstream(url+"/stall",{signal:controller.signal},1000);
    controller.abort();
    await assert.rejects(pending.text(), /abort/i);
    await assert.rejects(fetchConfiguredUpstream("file:///tmp/not-an-upstream"));
    await assert.rejects(fetchConfiguredUpstream("https://test:fixture@example.invalid"));
  } finally {
    upstream.closeAllConnections(); sink.closeAllConnections();
    await Promise.all([new Promise<void>(r=>upstream.close(()=>r())),new Promise<void>(r=>sink.close(()=>r()))]);
  }
});

import { gzipSync } from "node:zlib";
import { expandFixedOriginTemplate, fixedTemplateOrigin, readBoundedUpstreamBody, readBoundedUpstreamJson, upstreamResponseBudget, UpstreamBodyLimitError } from "../src/lib/outboundHttp.ts";

test("origin templates keep encoded coordinates, search and credentials out of authority", () => {
  const query = "https://127.0.0.1:8080/?a=b#@other.test";
  const result = expandFixedOriginTemplate("https://maps.example.test/search?q={query}&token={apiKey}", { query, apiKey: "a /&b" });
  const parsed = new URL(result);
  assert.equal(parsed.origin, "https://maps.example.test");
  assert.equal(parsed.searchParams.get("q"), query);
  assert.equal(parsed.searchParams.get("token"), "a /&b");
  for (const url of [
    "https://{query}/search", "https://map{query}.example.test/search", "https://maps.example.test:{port}/search",
    "https://user@maps.example.test/search", "https://maps.example.test\\@other.test/search",
    "https:///maps.example.test/search", "file:///etc/passwd", "https://maps.example.test\t/search",
  ]) assert.throws(() => fixedTemplateOrigin(url));
  assert.equal(fixedTemplateOrigin("http://127.0.0.1:1234/search?q={query}"), "http://127.0.0.1:1234");
  assert.equal(upstreamResponseBudget("invalid", 1048576), 1048576);
  assert.equal(upstreamResponseBudget("1e30", 1048576), 16777216);
  assert.equal(upstreamResponseBudget("1", 1048576), 65536);
});

test("bounded response body supports exact limits, empty and malformed responses", async () => {
  assert.equal((await readBoundedUpstreamBody(new Response("a".repeat(16)), 16)).byteLength, 16);
  assert.equal((await readBoundedUpstreamBody(new Response(null), 16)).byteLength, 0);
  await assert.rejects(readBoundedUpstreamBody(new Response("a".repeat(17)), 16), UpstreamBodyLimitError);
  await assert.rejects(readBoundedUpstreamJson(new Response("{"), 16), SyntaxError);
});

test("240 mixed upstream requests: healthy JSON survives concurrent declared, chunked and gzip oversize bodies", async (t) => {
  const budget = 32 * 1024;
  const oversized = Buffer.alloc(budget * 4, 65);
  const gzip = gzipSync(oversized);
  let declaredClosed = 0;
  const upstream = createServer((req, res) => {
    if (req.url === "/declared") {
      res.writeHead(200, {"content-length": oversized.length});
      res.flushHeaders();
      res.on("close", () => declaredClosed++);
    } else if (req.url === "/chunked") {
      res.writeHead(200, {"content-type": "application/json"});
      res.write(oversized.subarray(0, budget));
      res.end(oversized.subarray(budget));
    } else if (req.url === "/gzip") {
      res.writeHead(200, {"content-encoding": "gzip", "content-length": gzip.length});
      res.end(gzip);
    } else {
      res.writeHead(200, {"content-type": "application/json"});
      res.end('{"ok":true}');
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const paths = ["/ok", "/declared", "/chunked", "/gzip"];
  const durations: number[] = [];
  let good = 0, blocked = 0;
  try {
    for (let batch = 0; batch < 10; batch++) {
      await Promise.all(Array.from({length: 24}, async (_,i) => {
        const path = paths[i % paths.length];
        const start = performance.now();
        const response = await fetchConfiguredUpstream(origin + path, {}, 5000);
        if (path === "/ok") {
          assert.deepEqual(await readBoundedUpstreamJson(response, budget), {ok:true});
          good++;
          durations.push(performance.now() - start);
        } else {
          await assert.rejects(readBoundedUpstreamBody(response,budget), UpstreamBodyLimitError);
          blocked++;
        }
      }));
    }
    assert.equal(good, 60);
    assert.equal(blocked, 180);
    // The declared oversized fixture never finishes. Rejecting it must close
    // the stream instead of leaving the connection until a long timeout.
    for (let i = 0; i < 50 && declaredClosed < 60; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(declaredClosed, 60);
    durations.sort((a,b)=>a-b);
    t.diagnostic("requests=240 concurrency=24 healthy=60 rejected=180 declaredClosed=60 healthy_p95_ms=" + durations[Math.ceil(durations.length * .95)-1].toFixed(1));
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>(r => upstream.close(()=>r()));
  }
});

import { customProvider } from "../src/maps/providers/custom.ts";

test("custom map adapter sends encoded user input only to its configured origin", async () => {
  const query = "House #5, Street 3 / @127.0.0.1";
  let hits = 0;
  let observedQuery: string | null = null;
  const fixture = createServer((req, res) => {
    hits++;
    observedQuery = new URL(req.url || "/", "http://fixture.test").searchParams.get("q");
    res.writeHead(200, {"content-type":"application/json"});
    res.end(JSON.stringify({results:[{id:"fixture",name:"House 5",address:"Street 3",position:{lat:33.7,lon:73.1}}]}));
  });
  fixture.listen(0,"127.0.0.1"); await once(fixture,"listening");
  const address = fixture.address(); assert.ok(address && typeof address !== "string");
  const before = process.env.MAP_CUSTOM_SEARCH_URL_TEMPLATE;
  try {
    process.env.MAP_CUSTOM_SEARCH_URL_TEMPLATE = "http://127.0.0.1:" + address.port + "/search?q={query}";
    const results = await customProvider.search!({query,limit:3});
    assert.equal(results[0]?.label,"House 5, Street 3");
    assert.equal(observedQuery,query);
    process.env.MAP_CUSTOM_SEARCH_URL_TEMPLATE = "http://{query}/search";
    await assert.rejects(customProvider.search!({query:"127.0.0.1:" + address.port, limit:3}), /fixed HTTP/);
    assert.equal(hits,1);
  } finally {
    if (before === undefined) delete process.env.MAP_CUSTOM_SEARCH_URL_TEMPLATE; else process.env.MAP_CUSTOM_SEARCH_URL_TEMPLATE = before;
    fixture.closeAllConnections(); await new Promise<void>(r=>fixture.close(()=>r()));
  }
});
