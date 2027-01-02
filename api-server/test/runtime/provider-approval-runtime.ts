import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import express from "express";
import { db, pool } from "@workspace/db";
import { usersTable, authSessionsTable, serviceCategoriesTable, serviceAddRequestsTable, hourlyRateRequestsTable, adminNotificationsTable, auditLogTable } from "@workspace/db/schema";
import { and, eq, like } from "drizzle-orm";
import accountRouter, { accountAdminRouter } from "../../src/routes/account";
import { rateRequestsAdminRouter, rateRequestsProviderRouter } from "../../src/routes/rate-requests";
import { signAccessToken } from "../../src/middlewares/auth";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/athoo_queue_ci");
after(() => pool.end());

test("real provider approval races preserve all services, one pending rate, privacy and rollback", { timeout: 90_000 }, async () => {
  process.env.EMAIL_PROVIDER = "disabled";
  const prefix = "provider-approval-ci-";
  const identity = (n: number, role: string, perms: string[] = []) => ({
    id: prefix+n, publicId: "APPR-CI-"+n, phone: "030000005"+String(n).padStart(2,"0"), name: "Synthetic approval "+n,
    role, accountStatus: "active", isVerified: role === "provider", verificationStatus: role === "provider" ? "approved" : "pending",
    services: role === "provider" ? ["approval-existing"] : [], ratePerHour: 600,
    adminRole: role === "admin" ? "custom" : null, adminPermissions: perms,
    password: "SYNTHETIC_PASSWORD_CANARY", email: "synthetic-approval-"+n+"@example.invalid",
    expoPushToken: "SYNTHETIC_PUSH_CANARY_"+n, adminNotes: "SYNTHETIC_STAFF_NOTE", adminTotpLastStep: 9,
  });
  const [provider, other, customer, reader, admin] = [identity(1,"provider"),identity(2,"provider"),identity(3,"customer"),
    identity(4,"admin",["providers.read"]),identity(5,"admin",["providers.read","providers.write"])];
  const people = [provider,other,customer,reader,admin];
  await db.insert(usersTable).values(people);
  const device = "isolated-provider-approval";
  for (const actor of people) await db.insert(authSessionsTable).values({
    id: actor.id+"-session",userId:actor.id,refreshTokenHash:actor.id+"-hash",deviceId:device,
    expiresAt:new Date(Date.now()+300000),adminMfaVerifiedAt:actor.role==="admin"?new Date():null,
  });
  const categories = Array.from({length:5},(_,i)=>({id:prefix+"cat-"+i, name:"Approval category "+i, slug:prefix+"slug-"+i,isActive:true}));
  await db.insert(serviceCategoriesTable).values(categories);
  const app=express();app.use(express.json());app.use("/account",accountRouter);app.use("/rate",rateRequestsProviderRouter);app.use("/admin/account",accountAdminRouter);app.use("/admin/rate",rateRequestsAdminRouter);
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  const tokens=new Map(people.map(a=>[a.id,signAccessToken(a,a.id+"-session")]));
  let requests=0;
  async function req(actor:typeof provider,path:string,method="GET",body?:unknown){
    requests++;
    const response=await fetch("http://127.0.0.1:"+addr.port+path,{method,headers:{Authorization:"Bearer "+tokens.get(actor.id),"Content-Type":"application/json","X-Athoo-Device-Id":device},...(body!==undefined?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});
    return {status:response.status,body:await response.json()};
  }
  const add=(category:number,actor=provider,more:object={})=>req(actor,"/account/services/request","POST",{serviceCategoryId:categories[category].id,serviceName:"ignored client name",note:"Synthetic request",...more});
  const rate=(value:number,actor=provider,more:object={})=>req(actor,"/rate","POST",{service:"general",requestedRate:value,...more});
  const review=(id:string,actor=admin,body:object={status:"approved"})=>req(actor,"/admin/rate/"+id,"PATCH",body);
  const approve=(id:string,actor=admin)=>req(actor,"/admin/account/service-requests/"+id+"/approve","POST",{});
  const readProvider=()=>db.query.usersTable.findFirst({where:eq(usersTable.id,provider.id)});
  const notifications=()=>db.$count(adminNotificationsTable,like(adminNotificationsTable.message,"Synthetic approval 1%"));
  try{
    const started=performance.now();
    const services=await Promise.all(Array.from({length:16},()=>add(0)));
    assert.equal(services.filter(r=>r.status===201).length,1,JSON.stringify(services));
    assert.equal(services.filter(r=>r.status===409).length,15);
    const id1=services.find(r=>r.status===201)!.body.requestId;
    assert.equal(await db.$count(serviceAddRequestsTable,eq(serviceAddRequestsTable.providerId,provider.id)),1);
    const rqs=await Promise.all(Array.from({length:16},()=>rate(1200)));
    assert.equal(rqs.filter(r=>r.status===201).length,1,JSON.stringify(rqs));
    assert.equal(rqs.filter(r=>r.status===409).length,15);
    const rateId=rqs.find(r=>r.status===201)!.body.rateRequest.id;
    assert.equal(await notifications(),2);
    assert.equal((await add(1,customer)).status,403);
    assert.equal((await rate(1300,customer)).status,403);
    assert.equal((await add(1,provider,{serviceCategoryId:{bad:true}})).status,400);
    assert.equal((await add(1,provider,{documents:[null]})).status,400);
    assert.equal((await add(1,provider,{documents:{bad:true}})).status,400);
    assert.equal((await rate(1300,provider,{service:["general"]})).status,400);
    assert.equal((await rate(1300,provider,{reason:{bad:true}})).status,400);
    assert.equal((await review(rateId,reader)).status,403);
    assert.equal((await approve(id1,reader)).status,403);
    assert.equal((await review(rateId,admin,{status:["approved"]})).status,400);
    assert.equal((await review(rateId,admin,{status:"approved",reviewNote:{bad:true}})).status,400);
    assert.equal((await req(other,"/account/services/requests")).body.requests.length,0);
    assert.equal((await req(other,"/rate")).body.requests.length,0);
    // Competing approvals of three DIFFERENT services on the same provider.
    const two=await Promise.all([add(1),add(2)]);assert.ok(two.every(r=>r.status===201),JSON.stringify(two));
    const ids=[id1,...two.map(r=>r.body.requestId)];
    const reviews=await Promise.all(ids.flatMap(id=>Array.from({length:5},()=>approve(id))));
    assert.equal(reviews.filter(r=>r.status===200).length,3,JSON.stringify(reviews));
    assert.equal(reviews.filter(r=>r.status===409).length,12);
    assert.deepEqual(new Set((await readProvider())?.services),new Set(["approval-existing",...categories.slice(0,3).map(c=>c.slug)]));
    assert.equal((await add(0)).status,409);
    const rates=await Promise.all(Array.from({length:12},()=>review(rateId)));
    assert.equal(rates.filter(r=>r.status===200).length,1,JSON.stringify(rates));
    assert.equal(rates.filter(r=>r.status===409).length,11);
    const reviewed=rates.find(r=>r.status===200)!.body;
    assert.equal(reviewed.provider.ratePerHour,1200);
    assert.deepEqual(Object.keys(reviewed.provider).sort(),["id","name","ratePerHour","role","updatedAt"]);
    assert.doesNotMatch(JSON.stringify(reviewed),/SYNTHETIC_PASSWORD_CANARY|SYNTHETIC_PUSH_CANARY|SYNTHETIC_STAFF_NOTE/);
    assert.equal((await readProvider())?.ratePerHour,1200);
    for(const id of [...ids,rateId])assert.equal(await db.$count(auditLogTable,eq(auditLogTable.targetId,id)),1);
    // Failure to persist the admin notice rolls back the new approval request.
    await pool.query(`CREATE FUNCTION ci_fail_approval_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.message LIKE 'Synthetic approval 1%' THEN RAISE EXCEPTION 'isolated notice fault'; END IF; RETURN NEW; END $$;
       CREATE TRIGGER ci_fail_approval_notice BEFORE INSERT ON admin_notifications FOR EACH ROW EXECUTE FUNCTION ci_fail_approval_notice()`);
    try{
      assert.equal((await add(3)).status,500);
      assert.equal((await rate(1300)).status,500);
      assert.equal(await db.$count(serviceAddRequestsTable,and(eq(serviceAddRequestsTable.providerId,provider.id),eq(serviceAddRequestsTable.serviceCategoryId,categories[3].id))),0);
      assert.equal(await db.$count(hourlyRateRequestsTable,and(eq(hourlyRateRequestsTable.providerId,provider.id),eq(hourlyRateRequestsTable.status,"pending"))),0);
    }finally{await pool.query("DROP TRIGGER ci_fail_approval_notice ON admin_notifications; DROP FUNCTION ci_fail_approval_notice()")}
    const recovered=await add(3); assert.equal(recovered.status,201);
    const rerate=await rate(1300);assert.equal(rerate.status,201);
    // Audit write failure must undo both state transition and profile change.
    await pool.query(`CREATE FUNCTION ci_fail_approval_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.admin_id = '${admin.id}' THEN RAISE EXCEPTION 'isolated audit fault'; END IF; RETURN NEW; END $$;
       CREATE TRIGGER ci_fail_approval_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION ci_fail_approval_audit()`);
    try {
      assert.equal((await approve(recovered.body.requestId)).status,500);
      assert.equal((await review(rerate.body.rateRequest.id)).status,500);
      assert.equal((await db.query.serviceAddRequestsTable.findFirst({where:eq(serviceAddRequestsTable.id,recovered.body.requestId)}))?.status,"pending");
      assert.equal((await db.query.hourlyRateRequestsTable.findFirst({where:eq(hourlyRateRequestsTable.id,rerate.body.rateRequest.id)}))?.status,"pending");
      assert.equal((await readProvider())?.services?.includes(categories[3].slug),false);
      assert.equal((await readProvider())?.ratePerHour,1200);
    }finally{await pool.query("DROP TRIGGER ci_fail_approval_audit ON audit_log; DROP FUNCTION ci_fail_approval_audit()")}
    assert.equal((await approve(recovered.body.requestId)).status,200);
    assert.equal((await review(rerate.body.rateRequest.id)).status,200);
    // Reject and retry remains available.
    const reject=await add(4);assert.equal(reject.status,201);
    assert.equal((await req(admin,"/admin/account/service-requests/"+reject.body.requestId+"/reject","POST",{reason:{bad:true}})).status,400);
    assert.equal((await req(admin,"/admin/account/service-requests/"+reject.body.requestId+"/reject","POST",{reason:"Synthetic rejection"})).status,200);
    assert.equal((await add(4)).status,201);
    console.log(JSON.stringify({providerApprovalRequests:requests,duplicateServiceBurst:16,duplicateRateBurst:16,concurrentServiceReviews:15,concurrentRateReviews:12,noLostServices:true,privateProjection:true,noticeRollback:true,auditRollback:true,elapsedMs:Math.round(performance.now()-started)}));
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()))}
});
