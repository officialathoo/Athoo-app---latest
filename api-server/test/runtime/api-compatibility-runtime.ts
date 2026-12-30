import assert from "node:assert/strict";
import test, { after } from "node:test";
import { once } from "node:events";

const dbUrl = new URL(process.env.DATABASE_URL || "");
assert.equal(dbUrl.hostname,"127.0.0.1"); assert.equal(dbUrl.pathname,"/athoo_queue_ci");
const redisUrl = new URL(process.env.RATE_LIMIT_REDIS_URL || "");
assert.equal(redisUrl.hostname,"127.0.0.1");
process.env.TRUST_PROXY = "1"; // one local proxy hop, all forwarded IPs are synthetic
process.env.RATE_LIMIT_REDIS_NAMESPACE = "athoo-compat-ci";
process.env.GLOBAL_RATE_LIMIT_MAX = "40";
process.env.GLOBAL_RATE_LIMIT_WINDOW_MS = "600000";
process.env.APP_ANDROID_MIN_SUPPORTED_VERSION = "2.2.0";
process.env.APP_ANDROID_RECOMMENDED_VERSION = "2.10.0";
process.env.APP_IOS_MIN_SUPPORTED_VERSION = "";
process.env.APP_IOS_RECOMMENDED_VERSION = "";
process.env.CORS_ORIGINS = "https://admin.example.invalid";

test("installed legacy reads and v1 reads use identical responses and quota; unsupported versions cannot access writes", {timeout:90000}, async()=>{
  const { default: app } = await import("../../src/app");
  const { startRateLimitStore, stopRateLimitStore } = await import("../../src/lib/rateLimits");
  const { pool } = await import("@workspace/db");
  after(async()=>{ stopRateLimitStore(); await pool.end(); });
  await startRateLimitStore();
  const server = app.listen(0,"127.0.0.1"); await once(server,"listening");
  const addr=server.address(); assert.ok(addr&&typeof addr!=="string");
  const base="http://127.0.0.1:"+addr.port;
  let requests=0;
  const req=async(path:string,ip="198.51.100.1",method="GET",headers:Record<string,string>={})=>{
    requests++;
    const start=performance.now();
    const r=await fetch(base+path,{method,headers:{"x-forwarded-proto":"https","x-forwarded-for":ip,...headers},signal:AbortSignal.timeout(15000)});
    const raw=await r.text(); let body: any; try{body=JSON.parse(raw)}catch{body=raw}
    return {status:r.status,body,headers:r.headers,ms:performance.now()-start};
  };
  try{
    for(const path of ["categories","settings/public","compatibility?platform=android&version=2.2.0"]) {
      const old=await req("/api/"+path), next=await req("/api/v1/"+path);
      assert.equal(old.status,200,JSON.stringify(old.body));
      assert.equal(next.status,200,JSON.stringify(next.body));
      assert.deepEqual(next.body,old.body);
      assert.equal(next.headers.get("x-athoo-api-version"),"1");
      assert.equal(old.headers.get("x-athoo-api-version"),null);
      assert.equal(next.headers.get("cache-control"),old.headers.get("cache-control"));
      assert.ok(next.headers.get("x-request-id") && next.headers.get("strict-transport-security") && next.headers.get("content-security-policy"));
    }
    const check=await req("/api/v1/compatibility?platform=android&version=2.1.0");
    assert.equal(check.body.client.status,"below_minimum");assert.equal(check.body.enforcement,"advisory");
    assert.equal(check.headers.get("cache-control"),"no-store");
    assert.equal((await req("/api/v1/compatibility?platform=android&version=2.2.0&version=2.1.0")).status,400);
    const head=await req("/api/v1/compatibility",undefined,"HEAD");assert.equal(head.status,200);assert.equal(head.body,"");
    const old=await req("/api/me");assert.equal(old.status,401);
    for (const [path,method] of [["/api/v1/auth/login","POST"],["/api/v1/admin/payments","GET"],["/api/v1/me","GET"],["/api/v1/categories","POST"],["/api/v1/settings/public","PATCH"],["/api/v2/categories","GET"],["/api/V1/categories","GET"],["/api/v1/categories%2f","GET"],["/api/v1/compatibility/private","GET"]]) {
      const denied=await req(path,undefined,method);
      assert.equal(denied.status,404,path+":"+JSON.stringify(denied.body));
      assert.equal(denied.body.code,"API_VERSION_ROUTE_UNAVAILABLE");
    }
    assert.equal((await req("/api/v1/compatibility",undefined,"GET",{"x-forwarded-proto":"http"})).status,426);
    assert.equal((await req("/api/v1/compatibility",undefined,"GET",{origin:"https://untrusted.example.invalid"})).status,403);
    const cors=await req("/api/v1/compatibility",undefined,"OPTIONS",{origin:"https://admin.example.invalid","access-control-request-method":"GET"});
    assert.equal(cors.status,204);
    assert.equal(cors.headers.get("access-control-allow-origin"),"https://admin.example.invalid");
    const healthy:number[]=[];
    for(let wave=0;wave<8;wave++){
      const group=await Promise.all(Array.from({length:12},(_,i)=>req(i%2?"/api/v1/compatibility":"/api/compatibility","198.51.100."+ (10+i%4))));
      assert.ok(group.every(r=>r.status===200));
      healthy.push(...group.map(r=>r.ms));
    }
    // One IP, alternating the legacy and versioned paths must NOT double quota.
    const results=[];
    for(let wave=0;wave<5;wave++)results.push(...await Promise.all(Array.from({length:12},(_,i)=>req(i%2?"/api/v1/compatibility":"/api/compatibility","198.51.100.99"))));
    assert.equal(results.filter(r=>r.status===200).length,40);
    assert.equal(results.filter(r=>r.status===429).length,20);
    assert.ok(results.filter(r=>r.status===429).every(r=>r.headers.get("retry-after")));
    healthy.sort((a,b)=>a-b);
    console.log(JSON.stringify({compatibilityRequests:requests,healthyRequests:healthy.length,concurrency:12,healthyP95Ms:Math.round(healthy[Math.ceil(healthy.length*.95)-1]!),sharedQuotaAllowed:40,sharedQuotaRejected:20,legacyContract:true,protectedAliasesDenied:true}));
  } finally { await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve())); }
});
