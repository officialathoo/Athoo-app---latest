import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import express from "express";
import { db, pool } from "@workspace/db";
import { usersTable, bookingsTable, authSessionsTable, invoicesTable, serviceAreasTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import bookingsRouter from "../../src/routes/bookings";
import { signAccessToken } from "../../src/middlewares/auth";
import { requestTrace } from "../../src/lib/requestTrace";
import { startRateLimitStore, stopRateLimitStore } from "../../src/lib/rateLimits";

const target = new URL(process.env.DATABASE_URL || "");
assert.equal(target.hostname,"127.0.0.1"); assert.equal(target.pathname,"/athoo_queue_ci");
// Deliberately set legacy values to verify the enforced small safety cap.
process.env.BOOKING_ARRIVAL_RADIUS_KM="1";
process.env.BOOKING_ARRIVAL_MAX_ACCURACY_METERS="250";
after(async()=>{ stopRateLimitStore(); await pool.end(); });

test("only the provider GPS at the saved site enables arrival, remote PIN lifecycle and atomic pin locking", {timeout:90_000}, async()=>{
  await startRateLimitStore();
  const user = (n:number,role:string)=>({id:"job-site-ci-"+n,publicId:"JSC-"+n,phone:"0300000650"+n,name:"Synthetic job site account "+n,role,accountStatus:"active",isVerified:true,verificationStatus:"approved",isAvailable:true,pendingCommission:0,commissionLimit:100000,latitude:role==="customer"?"31.5":"33.7",longitude:role==="customer"?"74.3":"73.05"});
  const customer=user(1,"customer"), provider=user(2,"provider"), outsider=user(3,"provider");
  await db.insert(usersTable).values([customer,provider,outsider]);
  const device="isolated-job-site-device";
  for(const u of [customer,provider,outsider]) await db.insert(authSessionsTable).values({id:u.id+"-session",userId:u.id,refreshTokenHash:u.id+"-hash",deviceId:device,expiresAt:new Date(Date.now()+300000)});
  const tokens=new Map([customer,provider,outsider].map(u=>[u.id,signAccessToken(u,u.id+"-session")]));
  const site={latitude:33.7,longitude:73.05,accuracy:15};
  const elsewhere={latitude:31.5,longitude:74.3,accuracy:15};
  const freshBooking=async(id:string,overrides:Partial<typeof bookingsTable.$inferInsert>={})=>db.insert(bookingsTable).values({
    id,publicId:"JSC-"+id,customerId:customer.id,customerName:customer.name,customerPhone:customer.phone,providerId:provider.id,providerName:provider.name,providerPhone:provider.phone,
    service:"Synthetic service",address:"Fixture booked service address",scheduledDate:"2027-01-02",scheduledTime:"11:00 AM",status:"accepted",
    pickedLat:site.latitude,pickedLng:site.longitude,customerLat:elsewhere.latitude,customerLng:elsewhere.longitude,
    startPin:"1234",startPinExpiresAt:new Date(Date.now()+180000),price:1000,ratePerHour:1000,visitCharge:0,...overrides,
  });
  const booking="job-site-ci-primary", missing="job-site-ci-missing", legacy="job-site-ci-legacy", race="job-site-ci-race";
  await freshBooking(booking);
  await freshBooking(missing,{pickedLat:null,pickedLng:null,customerLat:null,customerLng:null});
  await freshBooking(legacy,{pickedLat:null,pickedLng:null,customerLat:site.latitude,customerLng:site.longitude});
  await freshBooking(race);
  await db.insert(serviceAreasTable).values({id:"job-site-ci-area",name:"Fixture Job Site Area",isActive:true});
  const app=express();app.use(requestTrace,express.json());app.use("/api/bookings",bookingsRouter);
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  let requests=0;
  const request=async(u:typeof customer,id:string,action:string,body?:object,method="POST")=>{
    requests++;
    const r=await fetch("http://127.0.0.1:"+addr.port+"/api/bookings/"+id+action,{method,headers:{Authorization:"Bearer "+tokens.get(u.id),"X-Athoo-Device-Id":device,"Content-Type":"application/json"},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});
    return {status:r.status,body:await r.json()};
  };
  const expect=async(u:typeof customer,id:string,action:string,status:number,body?:object,method="POST")=>{
    const r=await request(u,id,action,body,method);assert.equal(r.status,status,JSON.stringify(r));return r.body;
  };
  const get=async(id:string)=>{const r=await db.query.bookingsTable.findFirst({where:eq(bookingsTable.id,id)});assert.ok(r);return r;};
  try{
    // The customer device/profile/legacy coordinates are hundreds of km away.
    assert.equal((await expect(provider,booking,"/verify-start-pin",409,{pin:"1234"})).code,"ARRIVAL_REQUIRED");
    await expect(customer,booking,"/arrived",403,site);
    await expect(outsider,booking,"/arrived",403,site);
    assert.equal((await expect(provider,booking,"/arrived",409,elsewhere)).code,"OUTSIDE_ARRIVAL_RADIUS");
    assert.equal((await expect(provider,booking,"/arrived",409,{latitude:33.71,longitude:73.05,accuracy:15})).code,"OUTSIDE_ARRIVAL_RADIUS");
    for(const data of [{latitude:91,longitude:73},{latitude:33,longitude:181},{latitude:null,longitude:73},{latitude:"",longitude:73},{latitude:[],longitude:73}])await expect(provider,booking,"/arrived",400,data);
    for(const accuracy of [null,-1,51,999,"bad"])await expect(provider,booking,"/arrived",409,{...site,accuracy});
    const outside=await expect(provider,booking,"/arrived",409,{latitude:33.701,longitude:73.05,accuracy:15});
    assert.equal(outside.code,"OUTSIDE_ARRIVAL_RADIUS"); assert.equal(outside.allowedRadiusMeters,100); assert.ok(outside.distanceMeters>100);
    assert.equal((await get(booking)).providerArrivedAt,null);
    const burst=await Promise.all(Array.from({length:20},()=>request(provider,booking,"/arrived",{latitude:33.7005,longitude:73.05,accuracy:15})));
    assert.ok(burst.every(r=>r.status===200),JSON.stringify(burst.map(r=>r.status)));
    assert.equal(burst.filter(r=>r.body.duplicate===false).length,1);
    const arrival=(await get(booking)).providerArrivedAt?.toISOString();assert.ok(arrival);
    assert.equal((await expect(provider,booking,"/arrived",200,elsewhere)).duplicate,true);
    assert.equal((await get(booking)).providerArrivedAt?.toISOString(),arrival);
    assert.equal((await expect(customer,booking,"/customer-location",409,{lat:31.5,lng:74.3},"PATCH")).code,"JOB_LOCATION_LOCKED");
    await expect(provider,booking,"/verify-start-pin",400,{pin:"4321"});
    const started=await expect(provider,booking,"/verify-start-pin",200,{pin:"1234"});
    assert.equal(started.booking.status,"in_progress");assert.equal(started.booking.startPin,undefined);
    await expect(provider,booking,"/generate-complete-pin",200,{});
    const customerView=await expect(customer,booking,"",200,undefined,"GET");
    assert.match(customerView.booking.completePin,/^\d{4}$/);
    const completed=await expect(provider,booking,"/verify-complete-pin",200,{pin:customerView.booking.completePin});
    assert.equal(completed.booking.status,"completed");
    assert.equal((await db.select().from(invoicesTable).where(eq(invoicesTable.bookingId,booking))).length,1);
    // Legacy complete-pair fallback; missing and partial coordinates do not
    // silently coerce to (0,0) or require any new customer-device GPS.
    assert.equal((await expect(provider,missing,"/arrived",409,site)).code,"JOB_LOCATION_REQUIRED");
    await expect(customer,missing,"/customer-location",400,{lat:91,lng:73},"PATCH");
    await expect(outsider,missing,"/customer-location",403,{lat:33.7,lng:73.05},"PATCH");
    const corrected=await expect(customer,missing,"/customer-location",200,{lat:33.7,lng:73.05,address:"22-A Fixture Lane, Fixture Job Site Area",location:{city:"Fixture City",area:"Fixture Job Site Area",countryCode:"PK",source:"map",confirmedAt:new Date().toISOString()}},"PATCH");
    assert.equal(corrected.booking.locationArea,"Fixture Job Site Area");
    assert.ok(Math.abs(corrected.booking.pickedLat-site.latitude)<.00001);
    assert.equal(corrected.booking.pickedLat,corrected.booking.customerLat);
    await expect(provider,missing,"/arrived",200,site);
    await expect(provider,legacy,"/arrived",200,site);
    // Concurrent correction and arrival at the old pin cannot both commit.
    const raced=await Promise.all([
      request(customer,race,"/customer-location",{lat:31.5,lng:74.3,address:"Synthetic corrected address"},"PATCH"),
      ...Array.from({length:12},()=>request(provider,race,"/arrived",site)),
    ]);
    const final=await get(race);
    if(raced[0].status===200){
      assert.equal(final.providerArrivedAt,null);
      assert.ok(raced.slice(1).every(r=>r.status===409));
      assert.ok(Math.abs(final.pickedLat!-31.5)<.00001);
    }else{
      assert.equal(raced[0].status,409);
      assert.ok(final.providerArrivedAt);
      assert.ok(Math.abs(final.pickedLat!-site.latitude)<.00001);
      assert.equal(raced.slice(1).filter(r=>r.body.duplicate===false).length,1);
    }
    console.log(JSON.stringify({requests,arrivalBurst:20,arrivalWinners:1,raceRequests:13,pinArrivalRaceSafe:true,customerGPSNotRequired:true,wrongSiteRejected:true,smallRadius100m:true,remoteStartAndCompletion:true,singleInvoice:true,legacyFallback:true,missingPinCorrection:true}));
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
