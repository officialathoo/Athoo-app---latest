import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import { Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import express from "express";
import { db, pool } from "@workspace/db";
import { usersTable, authSessionsTable, providerDocumentsTable, providerDocumentUpdateRequestsTable as renewals, uploadSecurityRecordsTable, adminNotificationsTable, auditLogTable } from "@workspace/db/schema";
import { and, eq, like } from "drizzle-orm";
import providerRouter, { documentRenewalsAdminRouter } from "../../src/routes/document-renewals";
import { signAccessToken } from "../../src/middlewares/auth";
import { requestTrace, withJobTrace } from "../../src/lib/requestTrace";
import { createApplicationLogger } from "../../src/lib/logger";
import { loadProviderCompliance, persistProviderCompliance } from "../../src/lib/documentCompliance";
import { userUploadKey, userQuarantineKey, userScanQuarantineKey } from "../../src/lib/storageSecurity";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/athoo_queue_ci");
after(() => pool.end());

test("renewal permissions, bounded filters, transactional review and safe log context", { timeout: 90_000 }, async () => {
  const prefix = "renewal-ci-";
  const actors = ["provider","provider","customer","admin","admin"].map((role,i)=>({
    id: prefix+i, publicId: "REN-CI-"+i, phone: "030000094"+String(i).padStart(2,"0"),
    name: "Synthetic renewal "+i, email: "renewal-ci-"+i+"@example.invalid",
    role, accountStatus:"active", isVerified:false, isAvailable:false, verificationStatus:role==="provider"?"in_process":"pending",
    ...(i===0?{documentComplianceStatus:"suspended",documentSuspendedAt:new Date(),documentComplianceReason:"Expired documents"}:{}),
    adminRole:role==="admin"?"custom":null, adminPermissions: i===3?["verification.read"]:i===4?["verification.read","verification.write"]:[],
  }));
  const [provider,other,customer,reader,admin] = actors;
  await db.insert(usersTable).values(actors);
  const device = "synthetic-renewal-device";
  for (const actor of actors) await db.insert(authSessionsTable).values({
    id:actor.id+"-session",userId:actor.id,refreshTokenHash:actor.id+"-hash",deviceId:device,expiresAt:new Date(Date.now()+300000),
    adminMfaVerifiedAt:actor.role==="admin"?new Date():null,
  });
  const types=["cnic_front","cnic_back","police"] as const;
  const future=new Date(Date.now()+180*86400000).toISOString().slice(0,10);
  const past=new Date(Date.now()-30*86400000);
  const issued=new Date(Date.now()-86400000).toISOString().slice(0,10);
  await db.insert(providerDocumentsTable).values(types.map(type=>({id:prefix+type,providerId:provider.id,type,status:"approved",url:"/objects/fixture-old-"+type,issuedAt:past,expiresAt:past})));
  const fixtureDate=new Date("2026-01-01T00:00:00Z");
  const path=(owner:string,key:string)=>"/objects/"+userUploadKey(owner,"synthetic.png",key,fixtureDate,"private");
  const paths=types.map(t=>path(provider.id,t));
  const pending=path(provider.id,"pending"), notRecorded=path(provider.id,"missing"), otherPath=path(other.id,"other");
  await db.insert(uploadSecurityRecordsTable).values([...paths,pending,otherPath].map((p,i)=>({
    objectPath:p,quarantinePath:"/objects/"+userQuarantineKey(p===otherPath?other.id:provider.id,"synthetic.png",prefix+i,fixtureDate),
    scanPath:"/objects/"+userScanQuarantineKey(p===otherPath?other.id:provider.id,"synthetic.png",prefix+i,fixtureDate),
    ownerId:p===otherPath?other.id:provider.id,scope:"private",originalName:"synthetic.png",declaredContentType:"image/png",declaredSize:68,
    scanStatus:p===pending?"pending":"clean",sha256:p===pending?null:"a".repeat(64),detectedContentType:p===pending?null:"image/png",
    actualSize:p===pending?null:68,scanner:p===pending?null:"external-v1",scannedAt:p===pending?null:new Date(),
    expiresAt:new Date(Date.now()+300000),
  })));
  const logLines:string[]=[];
  const sink=new Writable({write(chunk,_,done){logLines.push(chunk.toString());done();}});
  const log=createApplicationLogger(sink);
  const app=express();app.use(requestTrace,express.json());
  app.use("/renewals",providerRouter);app.use("/admin/renewals",documentRenewalsAdminRouter);
  app.post("/trace/:id",async(req,res)=>{
    const contextId=req.id;
    await new Promise(r=>setTimeout(r,Number(req.body.delay)));
    log.info({ requestId:req.params.id, userId:req.body.canary, err:Object.assign(new Error(req.body.canary),{code:"23505",detail:req.body.canary}), email:req.body.email, payload:req.body }, "trace canary event");
    res.json({ id:contextId });
  });
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  const base="http://127.0.0.1:"+addr.port;
  const tokens=new Map(actors.map(a=>[a.id,signAccessToken(a,a.id+"-session")]));
  let requests=0;
  async function req(actor:typeof provider,route:string,method="GET",body?:object){
    requests++;
    const r=await fetch(base+route,{method,headers:{Authorization:"Bearer "+tokens.get(actor.id),"Content-Type":"application/json","X-Athoo-Device-Id":device},...(body!==undefined?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});
    return {status:r.status,body:await r.json()};
  }
  const submit=(i:number,actor=provider,more:object={})=>req(actor,"/renewals","POST",{documentType:types[i],url:paths[i],label:"Synthetic renewal",issuedAt:issued,expiresAt:future,...more});
  const review=(id:string,actor=admin,body:object={status:"approved"})=>req(actor,"/admin/renewals/"+id,"PATCH",body);
  const countNotices=()=>db.$count(adminNotificationsTable,like(adminNotificationsTable.message,"Synthetic renewal 0 submitted%"));
  const current=()=>db.query.usersTable.findFirst({where:eq(usersTable.id,provider.id)});
  const countPending=()=>db.$count(renewals,eq(renewals.status,"pending"));
  try {
    const start=performance.now();
    const before=await countPending();
    assert.equal((await req(reader,"/admin/renewals/counts")).body.pending,before);
    assert.equal((await req(customer,"/admin/renewals/counts")).status,403);
    assert.equal((await req(customer,"/renewals")).status,403);
    for(const more of [{documentType:["cnic_front"]},{url:{bad:true}},{label:"x".repeat(121)},{issuedAt:{}},{expiryNotApplicable:["true"]},{url:pending},{url:notRecorded},{url:otherPath}]){
      assert.equal((await submit(0,provider,more)).status,400,JSON.stringify(more));
    }
    assert.equal((await submit(0,customer)).status,403);
    const burst=await Promise.all(Array.from({length:16},()=>submit(0)));
    assert.equal(burst.filter(r=>r.status===201).length,1,JSON.stringify(burst));
    assert.equal(burst.filter(r=>r.status===409).length,15);
    const first=burst.find(r=>r.status===201)!.body.request.id;
    assert.equal(await countNotices(),1);
    assert.equal(await countPending(),before+1);
    assert.equal((await req(reader,"/admin/renewals/counts")).body.pending,before+1);
    assert.equal((await req(other,"/renewals")).body.requests.length,0);
    assert.equal((await req(other,"/renewals/"+first,"DELETE")).status,404);
    assert.equal((await review(first,reader)).status,403);
    for(const query of ["page=-1","page=1.5","page=99999999","limit=0","limit=NaN","status=evil","status=pending&status=all"]) assert.equal((await req(reader,"/admin/renewals?"+query)).status,400,query);
    assert.equal((await req(reader,"/admin/renewals?status=pending&provider="+provider.id+"&page=1&limit=1")).body.total,1);
    assert.equal((await req(reader,"/admin/renewals/"+first)).body.request.id,first);
    for(const body of [{status:["approved"]},{status:"rejected",rejectionNote:{}},{status:"rejected",rejectionNote:"x".repeat(4001)}])assert.equal((await review(first,admin,body)).status,400);
    // New request persistence must be atomic with admin notice.
    await pool.query(`CREATE FUNCTION ci_fail_renewal_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.message LIKE 'Synthetic renewal 0 submitted%' THEN RAISE EXCEPTION 'isolated notice fault'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER ci_fail_renewal_notice BEFORE INSERT ON admin_notifications FOR EACH ROW EXECUTE FUNCTION ci_fail_renewal_notice()`);
    try {
      assert.equal((await submit(1)).status,500);
      assert.equal(await db.$count(renewals,and(eq(renewals.providerId,provider.id),eq(renewals.documentType,"cnic_back"))),0);
      assert.equal(await countNotices(),1);
    }finally{await pool.query("DROP TRIGGER ci_fail_renewal_notice ON admin_notifications; DROP FUNCTION ci_fail_renewal_notice()")}
    const rest=await Promise.all([submit(1),submit(2)]);
    assert.ok(rest.every(r=>r.status===201),JSON.stringify(rest));
    const ids=[first,...rest.map(r=>r.body.request.id)];
    const stale=await loadProviderCompliance(provider.id);
    assert.ok(stale);assert.equal(stale.summary.status,"suspended");
    // Audit fault rolls back replacement, status and compliance together.
    await pool.query(`CREATE FUNCTION ci_fail_renewal_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.admin_id = '${admin.id}' THEN RAISE EXCEPTION 'isolated audit fault'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER ci_fail_renewal_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION ci_fail_renewal_audit()`);
    try{
      assert.equal((await review(first)).status,500);
      assert.equal((await db.query.providerDocumentUpdateRequestsTable.findFirst({where:eq(renewals.id,first)}))?.status,"pending");
      assert.equal((await db.query.providerDocumentsTable.findFirst({where:eq(providerDocumentsTable.id,prefix+"cnic_front")}))?.url,"/objects/fixture-old-cnic_front");
      assert.equal((await current())?.documentComplianceStatus,"suspended");
    }finally{await pool.query("DROP TRIGGER ci_fail_renewal_audit ON audit_log; DROP FUNCTION ci_fail_renewal_audit()")}
    const reviews=await Promise.all(ids.flatMap(id=>Array.from({length:5},()=>review(id))));
    assert.equal(reviews.filter(r=>r.status===200).length,3,JSON.stringify(reviews));
    assert.equal(reviews.filter(r=>r.status===409).length,12);
    for(const id of ids)assert.equal(await db.$count(auditLogTable,eq(auditLogTable.targetId,id)),1);
    assert.equal((await current())?.documentComplianceStatus,"active");
    assert.equal((await current())?.isVerified,true);assert.equal((await current())?.isAvailable,false);
    assert.deepEqual(new Set((await db.select().from(providerDocumentsTable).where(eq(providerDocumentsTable.providerId,provider.id))).map(d=>d.url)),new Set(paths));
    // Stale sweep cannot overwrite newly approved documents or resuspend the provider.
    await persistProviderCompliance({...stale.provider,documentComplianceStatus:"active"},stale.summary);
    assert.equal((await current())?.documentComplianceStatus,"active");
    // Old unverified pending requests remain readable/rejectable, never approvable.
    const legacyId=prefix+"legacy";
    await db.insert(renewals).values({id:legacyId,providerId:other.id,documentType:"cnic_front",url:path(other.id,"unverified"),expiresAt:new Date(future+"T12:00:00Z"),status:"pending"});
    assert.equal((await review(legacyId)).status,409);
    assert.equal((await review(legacyId,admin,{status:"rejected",rejectionNote:"Please resubmit a verified document"})).status,200);
    // Cancellation competes with approval; exactly one can win, no repeat audit.
    const next=await submit(0);assert.equal(next.status,201);
    const nextId=next.body.request.id;
    const race=await Promise.all([req(provider,"/renewals/"+nextId,"DELETE"),review(nextId)]);
    assert.equal(race.filter(r=>r.status===200).length,1,JSON.stringify(race));
    assert.ok(race.some(r=>r.status===404||r.status===409));
    assert.equal(await countPending(),before);
    // Real logger factory + actual async request context under parallel requests.
    const canary="SYNTHETIC-PRIVATE-CREDENTIAL-LEAK";
    const bogus=randomUUID();
    const traceRequests=40;
    const responses=await Promise.all(Array.from({length:traceRequests},async(_,i)=>{
      const r=await fetch(base+"/trace/"+bogus,{method:"POST",headers:{"content-type":"application/json","x-request-id":bogus},body:JSON.stringify({delay:i%5,canary,email:"private-canary@example.invalid",otp:"123456",cnic:"12345-6789012-3"}),signal:AbortSignal.timeout(10000)});
      assert.equal(r.status,200);
      const id=r.headers.get("x-request-id");
      assert.equal((await r.json()).id,id);
      return id;
    }));
    assert.equal(new Set(responses).size,traceRequests);
    assert.equal(logLines.length,traceRequests);
    const lines=logLines.map(l=>JSON.parse(l));
    assert.deepEqual(new Set(lines.map(l=>l.requestId)),new Set(responses));
    assert.ok(lines.every(l=>l.err?.code==="23505"));
    assert.doesNotMatch(logLines.join(""),/SYNTHETIC-PRIVATE-CREDENTIAL|private-canary|12345-6789012-3|123456|stack/);
    assert.ok(!logLines.join("").includes(bogus));
    const job=randomUUID();
    withJobTrace(job,"synthetic_test",()=>log.info({jobId:bogus},"job trace event"));
    assert.equal(JSON.parse(logLines.at(-1)!).jobId,job);
    console.log(JSON.stringify({renewalRequests:requests,duplicateBurst:16,reviewBurst:15,threeApproved:true,noticeRollback:true,auditRollback:true,staleSweepSafe:true,legacyApprovalDenied:true,privateAccess:true,traceRequests,logPrivacy:true,elapsedMs:Math.round(performance.now()-start)}));
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()))}
});
