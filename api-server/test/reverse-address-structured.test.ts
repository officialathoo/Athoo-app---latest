import assert from "node:assert/strict";
import { test } from "node:test";
import { tomtomProvider, toReverseAddress, toResult } from "../src/maps/providers/tomtom.ts";
import { createReverseFlight, normalizeReverseAddress, readReverseAddress } from "../src/maps/reverseAddress.ts";

test("TomTom reverse request preserves returned building and street metadata instead of locality-only freeform", async () => {
  const oldKey=process.env.TOMTOM_API_KEY, oldFetch=globalThis.fetch;
  process.env.TOMTOM_API_KEY="synthetic-fixture-only";
  const fixture={streetNumber:"21-B",streetName:"Garden Lane",municipalitySubdivision:"Example District",municipality:"Example City",countrySubdivision:"Example Province",countryCode:"PK",postalCode:"12345",freeformAddress:"Example District, Example City"};
  let calls=0;
  globalThis.fetch=async (input,options)=>{
    calls++;
    const url=new URL(String(input));assert.match(url.pathname,/reverseGeocode/);assert.equal(options?.redirect,"error");
    return new Response(JSON.stringify({addresses:[{address:fixture}]}),{status:200,headers:{"content-type":"application/json"}});
  };
  try {
    const result=await readReverseAddress(tomtomProvider,{lat:33.7,lng:73.1,timeoutMs:3500});
    assert.ok(result);assert.match(result.address,/21-B Garden Lane/);
    assert.equal(result.area,"Example District");assert.equal(result.city,"Example City");
    assert.equal(result.countryCode,"PK");assert.equal(result.precision,"building");
    assert.equal(calls,1);
    const noHouse=toReverseAddress({streetName:"Garden Lane",municipality:"Example City"});
    assert.equal(noHouse?.streetNumber,undefined);assert.equal(noHouse?.precision,"street");
    const poi=toResult({poi:{name:"Example Hospital"},address:fixture,position:{lat:33.7,lon:73.1}});
    assert.match(poi!.label,/Example Hospital.*21-B Garden Lane/);
  }finally{globalThis.fetch=oldFetch;if(oldKey===undefined)delete process.env.TOMTOM_API_KEY;else process.env.TOMTOM_API_KEY=oldKey;}
});
test("reverse metadata validation rejects arbitrary shapes and preserves legacy custom adapters",async()=>{
  assert.equal(normalizeReverseAddress({address:"33.7, 73.1"}),null);
  assert.equal(normalizeReverseAddress({address:{foo:"bar"}}),null);
  const result=normalizeReverseAddress({address:"Example City",city:"Example City",countryCode:"invalid",streetNumber:{fake:1},precision:"bogus"});
  assert.equal(result?.countryCode,undefined);assert.equal(result?.streetNumber,undefined);assert.equal(result?.precision,undefined);
  const legacy=await readReverseAddress({id:"custom",reverse:async()=>"Legacy Street, Example City"},{lat:33.7,lng:73.1});
  assert.equal(legacy?.address,"Legacy Street, Example City");
  assert.equal(await readReverseAddress({id:"offline",reverse:async()=>{throw Error("timeout")}},{lat:33.7,lng:73.1}),null);
});
test("100 concurrent identical geocodes share one bounded upstream; distinct-key overflow returns no promise",async()=>{
  const flight=createReverseFlight<string>(4);let calls=0;let finish!:()=>void;
  const wait=new Promise<void>(r=>{finish=r});
  const work=async()=>{calls++;await wait;return "Detailed Street";};
  const burst=Array.from({length:100},()=>flight.run("same",work));
  const others=[1,2,3].map(key=>flight.run(String(key),work));
  assert.equal(flight.run("overflow",work),null);
  finish();assert.ok((await Promise.all(burst)).every(x=>x==="Detailed Street"));
  await Promise.all(others);assert.equal(calls,4);
  assert.equal(await flight.run("same",async()=>"new"),"new");
});
