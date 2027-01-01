import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import express from "express";
import { db, pool } from "@workspace/db";
import { usersTable, authSessionsTable } from "@workspace/db/schema";
import geoRouter from "../../src/routes/geo";
import { signAccessToken } from "../../src/middlewares/auth";
import { requestTrace } from "../../src/lib/requestTrace";
import { startRateLimitStore, stopRateLimitStore } from "../../src/lib/rateLimits";

const target = new URL(process.env.DATABASE_URL || "");
assert.equal(target.hostname,"127.0.0.1");assert.equal(target.pathname,"/athoo_queue_ci");
after(async()=>{stopRateLimitStore();await pool.end()});

test("authenticated reverse geocode returns detailed fields, bounds duplicate upstream calls and gracefully handles outage", {timeout:60_000}, async()=>{
  await startRateLimitStore();
  const actor={id:"geo-location-ci",publicId:"GEO-LOC-CI",phone:"03000009983",name:"Synthetic location tester",email:"geo-location-ci@example.invalid",role:"customer",accountStatus:"active",isVerified:false,isAvailable:false};
  await db.insert(usersTable).values(actor);
  const device="synthetic-geocode-device";
  await db.insert(authSessionsTable).values({id:actor.id+"-session",userId:actor.id,refreshTokenHash:actor.id+"-hash",deviceId:device,expiresAt:new Date(Date.now()+300000)});
  const token=signAccessToken(actor,actor.id+"-session");
  const originalFetch=globalThis.fetch;
  process.env.MAP_PROVIDER="tomtom"; process.env.MAP_REVERSE_PROVIDER="tomtom";process.env.MAP_PROVIDER_FALLBACK_ENABLED="false";
  process.env.TOMTOM_API_KEY="synthetic-geocode-key";process.env.TOMTOM_BASE_URL="https://geo-fixture.example.invalid";
  let reverseCalls=0, landmarkCalls=0, searchCalls=0, fail=false;
  globalThis.fetch=async(input,options)=>{
    const url=new URL(String(input));
    if(url.hostname!=="geo-fixture.example.invalid")return originalFetch(input,options);
    assert.equal(options?.redirect,"error");
    if(url.pathname.includes("reverseGeocode")){
      reverseCalls++;
      await new Promise(r=>setTimeout(r,40));
      if(fail)return new Response("provider unavailable",{status:503});
      return Response.json({addresses:[{address:{streetNumber:"22-A",streetName:"Fixture Lane",municipalitySubdivision:"Fixture District",municipality:"Fixture City",countrySubdivision:"Fixture Province",countryCode:"PK",postalCode:"12345",freeformAddress:"Fixture District, Fixture City"}}]});
    }
    if(url.pathname.includes("nearbySearch")){
      landmarkCalls++;
      return Response.json({results:[{poi:{name:"Fixture Hospital"},position:{lat:33.7,lon:73.1}}]});
    }
    if(url.pathname.includes("/search/2/search/")){
      searchCalls++;
      if(fail)return new Response("provider unavailable",{status:503});
      const query=decodeURIComponent(url.pathname.split("/").at(-1)!.replace(/\.json$/,""));
      assert.equal(url.searchParams.get("countrySet"),"PK");
      assert.equal(url.searchParams.get("typeahead"),"true");
      const result = query.startsWith("22-A") ? {type:"Point Address"} : {type:"POI",poi:{name:"Fixture Local Workshop"}};
      return Response.json({results:[{...result,id:"fixture-search-id",position:{lat:33.7,lon:73.1},address:{streetNumber:"22-A",streetName:"Fixture Lane",municipalitySubdivision:"Fixture District",municipality:"Fixture City",countryCode:"PK",freeformAddress:"Fixture District, Fixture City"}}]});
    }
    throw Error("Unexpected synthetic provider request");
  };
  const app=express();app.use(requestTrace,express.json());app.use("/api/geo",geoRouter);
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  const base="http://127.0.0.1:"+addr.port;
  async function req(query:string,authorized=true){
    const r=await originalFetch(base+"/api/geo/reverse?"+query,{headers:authorized?{Authorization:"Bearer "+token,"X-Athoo-Device-Id":device}:{},signal:AbortSignal.timeout(15000)});
    return {status:r.status,body:await r.json()};
  }
  try{
    assert.equal((await req("lat=33.7&lng=73.1",false)).status,401);
    for(const input of ["lat=&lng=73.1","lat=33.7&lng=","lat=33.7&lat=33.8&lng=73.1","lat=0x10&lng=73.1","lat=91&lng=73.1","lat=33.7&lng=181"])assert.equal((await req(input)).status,400,input);
    const query="lat=33.7&lng=73.1&landmark=1";
    const burst=await Promise.all(Array.from({length:24},()=>req(query)));
    for(const r of burst){
      assert.equal(r.status,200,JSON.stringify(r));
      assert.match(r.body.address,/22-A Fixture Lane/);
      assert.equal(r.body.details.streetNumber,"22-A");assert.equal(r.body.details.city,"Fixture City");assert.equal(r.body.details.area,"Fixture District");assert.equal(r.body.details.countryCode,"PK");
      assert.equal(r.body.nearbyLandmark.name,"Fixture Hospital");assert.equal(r.body.details.precision,"building");
      assert.equal(r.body.cacheable,true);
    }
    assert.equal(reverseCalls,1);assert.equal(landmarkCalls,1);
    const cached=await req(query);assert.equal(cached.status,200);assert.match(cached.body.source,/-cache$/);assert.equal(reverseCalls,1);
    fail=true;
    const outage=await req("lat=33.71&lng=73.11");
    assert.equal(outage.status,200);assert.equal(outage.body.address,"33.71000, 73.11000");assert.equal(outage.body.cacheable,false);
    fail=false;
    const recovery=await req("lat=33.71&lng=73.11");
    assert.equal(recovery.status,200);assert.match(recovery.body.address,/22-A Fixture Lane/);
    assert.equal(reverseCalls,3);
    const search = async (q:string) => {
      const r=await originalFetch(base+"/api/geo/search?"+new URLSearchParams({q,lat:"33.7",lng:"73.1",limit:"5"}),{headers:{Authorization:"Bearer "+token,"X-Athoo-Device-Id":device},signal:AbortSignal.timeout(15000)});
      assert.equal(r.status,200);return await r.json();
    };
    const house=await search("22-A Fixture Lane, Fixture City");
    assert.match(house.results[0].primary,/22-A Fixture Lane/);
    const place=await search("Fixture Local Workshop");
    assert.equal(place.results[0].primary,"Fixture Local Workshop");
    assert.equal((await search("Fixture Local Workshop")).results[0].label,place.results[0].label);
    assert.equal(searchCalls,2);
    fail=true;assert.equal((await search("Fixture Small Shop")).results.length,0);
    fail=false;assert.equal((await search("Fixture Small Shop")).results.length,1);assert.equal(searchCalls,4);
    console.log(JSON.stringify({manualHouseSearch:true,manualSmallPoiSearch:true,searchOutageRecovery:true,concurrentRequests:24,upstreamCallsForBurst:1,landmarkCallsForBurst:1,cacheHit:true,authRejected:true,invalidCoordinatesRejected:6,outageRecovered:true}));
  }finally{
    globalThis.fetch=originalFetch;
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});
