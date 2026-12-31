import assert from "node:assert/strict";
import { test } from "node:test";
import { acquireForegroundFix, canSelectCurrentFix, foregroundLocationMessage } from "../../athoo-app/services/fastForegroundFix.ts";
import { withinAddressDeadline } from "../../athoo-app/services/addressDeadline.ts";
import { chooseDetailedAddress, describeNearbyLandmark } from "../../athoo-app/services/addressDetails.ts";
import { readFileSync } from "node:fs";

const sample = (accuracy: number, timestamp = Date.now(), latitude = 33.7) => ({ latitude, longitude: 73.1, accuracy, timestamp });

test("fresh watcher accepts usable GPS without serial acquisition, rejects stale sample and removes late subscription", async () => {
  let removed = 0, current = 0;
  const start = Date.now();
  const result = await acquireForegroundFix({
    watch: async receive => {
      receive(sample(4, Date.now()-60_000, 33.5));
      receive(sample(42));
      await new Promise(resolve=>setTimeout(resolve,10));
      return {remove(){removed++}};
    },
    current: async()=>{ current++; return sample(2); },
    requiredAccuracy:60, maximumAccuracy:120, timeoutMs:1000,
  });
  assert.equal(result?.latitude,33.7);
  assert.equal(result?.accuracy,42);
  assert.ok(Date.now()-start<500);
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(removed,1);assert.equal(current,0);
});

test("coarse GPS remains display-only, failed watch uses bounded current fallback, permission error is separate", async () => {
  assert.equal(canSelectCurrentFix(80),true);assert.equal(canSelectCurrentFix(81),false);
  assert.equal(canSelectCurrentFix(null),false);assert.equal(canSelectCurrentFix(-1),false);
  const approximate=await acquireForegroundFix({
    watch:async receive=>{receive(sample(150));return {remove(){}}},
    current:async()=>null,requiredAccuracy:60,maximumAccuracy:200,timeoutMs:40,
  });
  assert.equal(approximate?.accuracy,150);
  assert.equal(canSelectCurrentFix(approximate?.accuracy??null),false);
  const result=await acquireForegroundFix({watch:async()=>{throw Error("unavailable")},current:async()=>sample(20),requiredAccuracy:60,maximumAccuracy:120,timeoutMs:100});
  assert.equal(result?.accuracy,20);
  assert.match(foregroundLocationMessage("services_disabled",false),/Location services are off/);
  assert.match(foregroundLocationMessage("blocked",false),/permission/);
  assert.match(foregroundLocationMessage("granted",true),/approximate/);
  assert.doesNotMatch(foregroundLocationMessage("granted",false),/open area/);
});

test("200 cancellation cycles settle and dispose native watcher, stale callbacks cannot overwrite the new pin", async () => {
  let cleanup=0, completions=0;
  await Promise.all(Array.from({length:200},async()=>{
    const abort=new AbortController();
    const result=acquireForegroundFix({watch:async receive=>{
      await Promise.resolve();receive(sample(30));
      return {remove(){cleanup++}};
    },current:async()=>null,timeoutMs:200,requiredAccuracy:60,maximumAccuracy:120,signal:abort.signal});
    await Promise.resolve(); // native watcher creation has started but its subscription is not returned yet
    abort.abort();
    assert.equal(await result,null);
    completions++;
  }));
  await new Promise(r=>setImmediate(r));
  assert.equal(completions,200);assert.equal(cleanup,200);
  let started=0;
  const cancelled=new AbortController();
  const noStart=acquireForegroundFix({watch:async()=>{started++;return{remove(){}}},current:async()=>null,timeoutMs:100,requiredAccuracy:60,maximumAccuracy:120,signal:cancelled.signal});
  cancelled.abort();assert.equal(await noStart,null);assert.equal(started,0);
});

test("whole address deadline cancels retry/auth waits, successful result is retained", async () => {
  let signal:AbortSignal|undefined;
  const slow=await withinAddressDeadline(15,undefined,async s=>{signal=s;return await new Promise<string>(()=>{})});
  assert.equal(slow,undefined); assert.ok(signal?.aborted);
  const controller=new AbortController();
  const pending=withinAddressDeadline(1000,controller.signal,async()=>new Promise<string>(()=>{}));
  controller.abort();assert.equal(await pending,undefined);
  assert.equal(await withinAddressDeadline(100,undefined,async()=>"Street 12"),"Street 12");
});

test("structured server street and locality survive missing native details; do not invent house numbers",()=>{
  const server={address:"Example district, Example City",streetNumber:"24-A",street:"Garden Lane",city:"Example City",area:"Example District",province:"Example Province",countryCode:"PK",precision:"building" as const};
  const result=chooseDetailedAddress(server.address,{name:"Example District",city:"Example City"},33.7,73.1,server);
  assert.match(result.label,/24-A Garden Lane/);assert.equal(result.city,"Example City");assert.equal(result.area,"Example District");assert.equal(result.countryCode,"PK");assert.ok(result.hasStreetDetail);
  const area=chooseDetailedAddress("Example District",null,33.7,73.1,{address:"Example District",area:"Example District",city:"Example City",countryCode:"PK",precision:"area"});
  assert.equal(area.hasStreetDetail,false);assert.doesNotMatch(area.label,/House|Street \d/);
  const landmark=describeNearbyLandmark(result,{name:"Example Hospital",distanceMeters:40});
  assert.match(landmark.label,/Near Example Hospital/);assert.match(landmark.label,/24-A Garden Lane/);
  // The provider's genuine unnumbered street outranks a device locality name.
  const street=chooseDetailedAddress("Garden Lane", {name:"Example District"},33.7,73.1,{address:"Garden Lane",street:"Garden Lane",precision:"street"});
  assert.match(street.label,/Garden Lane/);
});

test("screens retain separate acquisition and address operations, and preserve the booking validation gate", () => {
  const read=(file:string)=>readFileSync(new URL("../../athoo-app/"+file,import.meta.url),"utf8");
  const search=read("app/(customer)/(tabs)/search.tsx");
  assert.match(search,/gpsOperation\.begin\(\)/);
  assert.match(search,/addressOperation\.begin\(\)/);
  assert.match(search,/!canSelectCurrentFix\(result\.location\.accuracy\)/);
  assert.match(search,/Your previous selected address is unchanged/);
  assert.doesNotMatch(search,/move near an open area/);
  const booking=read("app/(customer)/book-service.tsx");
  assert.match(booking,/if \(!verifiedLocationMeta\)/);
  assert.match(booking,/requireFresh: true/);
  const maps=read("services/maps.ts");
  assert.match(maps,/withinAddressDeadline\(5_500/);
  assert.match(maps,/server\.details/);
});

test("conflicting city and country metadata never mix two different addresses",()=>{
  const device={name:"Example Hospital",street:"Garden Lane",streetNumber:"24-A",city:"Example City",district:"Example District",isoCountryCode:"PK"};
  const server={address:"Other City",city:"Other City",area:"Other District",countryCode:"US",precision:"area" as const};
  const result=chooseDetailedAddress(server.address,device,33.7,73.1,server);
  assert.equal(result.city,"Example City");assert.equal(result.countryCode,"PK");assert.equal(result.area,"Example District");
  const detailed={...server,address:"55 Other Road, Other City",streetNumber:"55",street:"Other Road",precision:"building" as const};
  const preferred=chooseDetailedAddress(detailed.address,{name:"Example Hospital",city:"Example City",isoCountryCode:"PK"},33.7,73.1,detailed);
  assert.equal(preferred.city,"Other City");assert.equal(preferred.countryCode,"US");assert.doesNotMatch(preferred.label,/Example Hospital/);
});
