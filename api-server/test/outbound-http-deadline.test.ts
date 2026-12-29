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
