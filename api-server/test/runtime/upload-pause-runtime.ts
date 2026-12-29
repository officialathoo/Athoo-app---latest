import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Readable } from "node:stream";
import { once } from "node:events";
import express from "express";
import { db, pool } from "@workspace/db";
import { usersTable, authSessionsTable, serviceAreasTable, uploadSecurityRecordsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import healthRouter from "../../src/routes/health";
import storageRouter from "../../src/routes/storage";
import { signAccessToken } from "../../src/middlewares/auth";
import { startRateLimitStore, stopRateLimitStore } from "../../src/lib/rateLimits";
import { scanStoredUpload, UploadScanUnavailableError } from "../../src/lib/uploadScanner";
import { isUploadReadyForServing } from "../../src/lib/verifiedUploads";
import { userUploadKey, userQuarantineKey, userScanQuarantineKey } from "../../src/lib/storageSecurity";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1"); assert.equal(url.pathname, "/athoo_queue_ci");
after(async () => { stopRateLimitStore(); await pool.end(); });

test("paused upload containment preserves operational traffic and refuses issuance, promotion and quarantine reads", { timeout: 45_000 }, async () => {
  Object.assign(process.env, { NODE_ENV:"production", UPLOADS_TEMPORARILY_PAUSED:"true", UPLOAD_SCAN_MODE:"required", UPLOAD_SCANNER_TEMPORARY_BYPASS:"false", UPLOAD_SCANNER_URL:"", UPLOAD_SCANNER_TOKEN:"" });
  await startRateLimitStore();
  const user = { id:"paused-upload-ci-user", name:"Synthetic upload test", publicId:"CUPAUSE01", phone:"03000000781", role:"customer", accountStatus:"active" };
  await db.insert(usersTable).values(user);
  const device="isolated-upload-pause";
  const sid="paused-upload-ci-session";
  await db.insert(authSessionsTable).values({id:sid,userId:user.id,refreshTokenHash:"synthetic-pause-session",deviceId:device,expiresAt:new Date(Date.now()+300_000)});
  await db.insert(serviceAreasTable).values({id:"paused-upload-ci-area",name:"CI isolated area",isActive:true});
  const date=new Date("2026-12-29T00:00:00Z");
  const final=(id:string)=>"/objects/"+userUploadKey(user.id,"fixture.png",id,date,"private");
  const quarantine=(id:string)=>"/objects/"+userQuarantineKey(user.id,"fixture.png",id,date);
  const locked=(id:string)=>"/objects/"+userScanQuarantineKey(user.id,"fixture.png",id,date);
  const finalPath=final("old-clean");
  const pendingPath=final("pending");
  const quarantineClean=quarantine("old-clean");
  const quarantinePending=quarantine("pending");
  const common={ownerId:user.id,scope:"private",declaredContentType:"image/png",declaredSize:68,originalName:"fixture.png",expiresAt:new Date(Date.now()+120_000)};
  await db.insert(uploadSecurityRecordsTable).values([
    {...common,objectPath:finalPath,quarantinePath:quarantineClean,scanPath:locked("old-clean"),scanStatus:"clean",sha256:"a".repeat(64),detectedContentType:"image/png",actualSize:68,scanner:"external-v1"},
    {...common,objectPath:pendingPath,quarantinePath:quarantinePending,scanPath:locked("pending"),scanStatus:"pending"}
  ]);
  const app=express();app.use(express.json());app.use("/api",healthRouter);app.use("/api",storageRouter);
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");
  try {
    const addr=server.address(); assert.ok(addr&&typeof addr!=="string");
    const base="http://127.0.0.1:"+addr.port+"/api";
    const token=signAccessToken(user,sid);
    const get=async(path:string)=>{const r=await fetch(base+path,{signal:AbortSignal.timeout(10_000)});return {status:r.status,body:await r.json()};};
    const post=async(path:string,body:object,auth=true)=>{const r=await fetch(base+path,{method:"POST",headers:{"content-type":"application/json",...(auth?{authorization:"Bearer "+token,"x-athoo-device-id":device}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(10_000)});return {status:r.status,body:await r.json(),retry:r.headers.get("retry-after")};};
    const ready=await get("/healthz/ready");assert.equal(ready.status,200);assert.equal(ready.body.status,"ready_with_uploads_paused");assert.equal(ready.body.securityCertificationReady,false);assert.equal(ready.body.checks.uploadScanner.uploadsPaused,true);assert.equal(ready.body.checks.uploadScanner.productionSafe,false);
    const deep=await get("/healthz/deep");assert.equal(deep.status,503);assert.equal(deep.body.checks.uploadScanner.productionSafe,false);
    assert.equal((await get("/healthz")).status,200);
    process.env.UPLOAD_SCANNER_TEMPORARY_BYPASS="true";
    assert.equal((await get("/healthz/ready")).status,503);
    process.env.UPLOAD_SCANNER_TEMPORARY_BYPASS="false";
    process.env.UPLOADS_TEMPORARILY_PAUSED="false";
    assert.equal((await get("/healthz/ready")).status,503);
    process.env.UPLOADS_TEMPORARILY_PAUSED="true";
    const upload={name:"fixture.png",size:68,contentType:"image/png",scope:"private"};
    assert.equal((await post("/storage/uploads/request-url",upload,false)).status,401);
    const begin=performance.now();
    const results=await Promise.all(Array.from({length:24},()=>post("/storage/uploads/request-url",upload)));
    const elapsedMs=Math.round(performance.now()-begin);
    for(const result of results){assert.equal(result.status,503);assert.equal(result.body.uploadsPaused,true);assert.equal(result.retry,"300");assert.equal(Object.hasOwn(result.body,"uploadURL"),false);}
    const completions=await Promise.all(Array.from({length:12},()=>post("/storage/uploads/complete",{objectPath:quarantinePending,size:68,contentType:"image/png"})));
    for(const result of completions){assert.equal(result.status,503);assert.equal(result.body.uploadsPaused,true);}
    const existing=await post("/storage/uploads/complete",{objectPath:quarantineClean,size:68,contentType:"image/png"});
    assert.equal(existing.status,200);assert.equal(existing.body.duplicate,true);assert.equal(existing.body.objectPath,finalPath);
    assert.equal(await isUploadReadyForServing(finalPath.slice("/objects/".length)),true);
    assert.equal(await isUploadReadyForServing(pendingPath.slice("/objects/".length)),false);
    assert.equal(await isUploadReadyForServing(quarantinePending.slice("/objects/".length)),false);
    const records=await db.query.uploadSecurityRecordsTable.findMany({where:eq(uploadSecurityRecordsTable.ownerId,user.id)});
    assert.equal(records.length,2);assert.equal(records.find(r=>r.objectPath===pendingPath)?.scanStatus,"pending");
    await assert.rejects(scanStoredUpload({object:{body:Readable.from(Buffer.from("synthetic")),contentType:"image/png",contentLength:9},declaredContentType:"image/png",expectedSize:9,maxBytes:9}), (e:unknown)=>e instanceof UploadScanUnavailableError&&e.reasonCode==="scanner_paused");
    console.log(JSON.stringify({uploadPauseRequests:36,parallelIssuanceDenied:24,parallelPromotionDenied:12,elapsedMs,existingCleanRetry:true,existingCleanReadable:true,quarantineReadable:false,deepCertification503:true,ready200:true,invalidConfig503:true,newRows:0}));
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve())); }
});
