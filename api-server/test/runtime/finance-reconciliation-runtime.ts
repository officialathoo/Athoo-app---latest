import assert from "node:assert/strict";
import test, { after } from "node:test";
import { once } from "node:events";
import express from "express";
import { db,pool } from "@workspace/db";
import { usersTable,authSessionsTable,bookingsTable,bookingPromoReimbursementsTable as promos,financeLedgerTable as ledger,auditLogTable,commissionPaymentsTable } from "@workspace/db/schema";
import { and,eq } from "drizzle-orm";
import adminRouter from "../../src/routes/admin";
import { paymentsAdminRouter } from "../../src/routes/payments";
import { signAccessToken } from "../../src/middlewares/auth";

const dbUrl=new URL(process.env.DATABASE_URL||"");
assert.equal(dbUrl.hostname,"127.0.0.1");assert.equal(dbUrl.pathname,"/athoo_queue_ci");
after(()=>pool.end());

test("real manual settlement and promo races, source/ledger reconciliation, exact projection, RBAC", {timeout:90000}, async()=>{
  const prefix="recon-ci-";
  const actors=["provider","customer","admin","admin","admin"].map((role,i)=>({
    id:prefix+i,publicId:"RECON-CI-"+i,phone:"030000095"+String(i).padStart(2,"0"),name:"Synthetic reconciliation "+i,
    role,accountStatus:"active",adminRole:role==="admin"?"custom":null,
    adminPermissions:i===2?["finance.read","finance.write"]:i===3?["finance.read"]:i===4?["reports.read"]:[],
    pendingCommission:i===0?10000:0,totalCommission:i===0?10000:0,
  }));
  const [provider,customer,writer,reader,restricted]=actors;
  await db.insert(usersTable).values(actors);
  const device="reconciliation-ci-device";
  for(const a of actors)await db.insert(authSessionsTable).values({id:a.id+"-session",userId:a.id,refreshTokenHash:a.id+"-hash",deviceId:device,expiresAt:new Date(Date.now()+300000),adminMfaVerifiedAt:a.role==="admin"?new Date():null});
  const oldDate=new Date("2025-10-01T12:00:00Z");
  const history=new Date("2025-11-20T12:00:00Z");
  const bookingIds=Array.from({length:3},(_,i)=>prefix+"booking"+i);
  await db.insert(bookingsTable).values(bookingIds.map(id=>({
    id,customerId:customer.id,customerName:customer.name,customerPhone:customer.phone,providerId:provider.id,providerName:provider.name,providerPhone:provider.phone,
    service:"Fixture service",address:"Fixture only",scheduledDate:"2025-10-01",scheduledTime:"12:00",status:"completed",
    price:5000,visitCharge:0,commissionAmount:500,providerAmount:4500,jobCompletedAt:oldDate,createdAt:oldDate,updatedAt:oldDate,
  })));
  await db.insert(promos).values(bookingIds.map((bookingId,i)=>({bookingId,providerId:provider.id,amount:100+i,status:i===2?"settled":"payable",availableAt:oldDate,createdAt:oldDate,...(i===2?{paymentReference:"SYNTHETIC-MISSING-LEDGER",settledAt:history,settledBy:writer.id}:{})})));
  // Three source-window anomalies and one source outside the ledger-date range.
  const src=Array.from({length:4},(_,i)=>prefix+"commission"+i);
  await db.insert(commissionPaymentsTable).values(src.map((id,i)=>({id,providerId:provider.id,amount:100,reference:"SYNTHETIC-SRC-"+i,status:i===1?"pending":"approved",createdAt:i===3?oldDate:history,reviewedAt:i===1?null:history,reviewedBy:i===1?null:writer.id})));
  await db.insert(ledger).values([
    ...[1,2,3].map(i=>({id:prefix+"bad"+i,entryType:"commission_received",referenceType:"commission_payment",referenceId:src[i],providerId:provider.id,amount:i===1?100:101,paymentReference:"SYNTHETIC-SRC-"+i,occurredAt:history})),
    {id:prefix+"orphan",entryType:"provider_withdrawal",referenceType:"withdrawal_request",referenceId:prefix+"missing",providerId:provider.id,amount:100,paymentReference:"SYNTHETIC-ORPHAN",occurredAt:history},
    {id:prefix+"unknown",entryType:"customer_refund",referenceType:"SYNTHETIC_PRIVATE_REFERENCE",referenceId:prefix+"unknown-source",amount:100,occurredAt:history},
    {id:prefix+"manual-old",entryType:"commission_received",referenceType:"manual_commission_payment",referenceId:prefix+"manual-old-reference",providerId:provider.id,amount:2147483647,occurredAt:history},
    {id:prefix+"manual-old2",entryType:"commission_received",referenceType:"manual_commission_payment",referenceId:prefix+"manual-old-reference2",providerId:provider.id,amount:2147483647,occurredAt:history},
  ]);
  const app=express();app.use(express.json());app.use("/api/admin/payments",paymentsAdminRouter);app.use("/api/admin",adminRouter);
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  const tokens=new Map(actors.map(a=>[a.id,signAccessToken(a,a.id+"-session")]));
  let requests=0;
  async function req(actor:typeof provider,path:string,method="GET",body?:object,headers:Record<string,string>={}){
    requests++;
    const r=await fetch("http://127.0.0.1:"+addr.port+"/api/admin"+path,{method,headers:{Authorization:"Bearer "+tokens.get(actor.id),"X-Athoo-Device-Id":device,"Content-Type":"application/json",...headers},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});
    return {status:r.status,body:await r.json(),cache:r.headers.get("cache-control")};
  }
  const settle=(reference:string,amount:unknown=1000,actor=writer)=>req(actor,"/providers/"+provider.id+"/commission-payment","POST",{amount,paymentReference:reference});
  const record=(i:number,reference:string,actor=writer)=>req(actor,"/promo-reimbursements/"+bookingIds[i]+"/record","POST",{paymentReference:reference});
  const report=(from:string,to=from,actor=reader)=>req(actor,"/payments/reconciliation?from="+from+"&to="+to);
  const balance=async()=>(await db.query.usersTable.findFirst({where:eq(usersTable.id,provider.id)}))?.pendingCommission;
  const ledgerCount=(ref:string)=>db.$count(ledger,eq(ledger.referenceId,ref));
  const ledgerRef=(r:string)=>provider.id+":"+r;
  try{
    const started=performance.now();
    assert.equal((await report("2025-11-20","2025-11-20",restricted)).status,403);
    assert.equal((await report("2025-11-20","2025-11-20",customer)).status,403);
    assert.equal((await report("2025-11-01","2025-12-05")).status,400);
    assert.equal((await report("2025-02-29")).status,400);
    const result=await report("2025-11-20");assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.cache,"no-store");
    assert.deepEqual(result.body.rows.find((r:any)=>r.kind==="commission_payment"),{kind:"commission_payment",examined:3,missing:1,unexpected:1,mismatched:1});
    const ledgerRow=(kind:string)=>result.body.ledgerRows.find((r:any)=>r.kind===kind);
    assert.deepEqual(ledgerRow("commission_payment"),{kind:"commission_payment",examined:3,orphaned:0,unexpected:1,mismatched:2,standalone:0,missingAudit:0});
    assert.equal(ledgerRow("withdrawal_request").orphaned,1);
    assert.equal(ledgerRow("unknown_reference").orphaned,1);
    assert.equal(ledgerRow("manual_commission_payment").missingAudit,2);
    assert.equal(result.body.cashProjection.debitTotal,"4294967796");
    assert.equal(result.body.cashProjection.creditTotal,result.body.cashProjection.debitTotal);
    assert.doesNotMatch(JSON.stringify(result.body),/SYNTHETIC-|SYNTHETIC_PRIVATE_REFERENCE|recon-ci-/);
    assert.equal((await req(reader,"/finance/summary")).status,200,"summary must handle aggregate greater than int32");
    assert.equal((await settle("RECON-FIRST",1000,reader)).status,403);
    assert.equal((await record(0,"RECON-PROMO-0",reader)).status,403);
    for(const value of [true,[],{},0,1.25])assert.equal((await settle("RECON-BAD",value)).status,400);
    assert.equal((await req(writer,"/providers/"+provider.id+"/commission-payment","POST",{amount:1000})).status,400);
    const burst=await Promise.all(Array.from({length:16},()=>settle("RECON-FIRST")));
    assert.ok(burst.every(r=>r.status===200),JSON.stringify(burst));assert.equal(await balance(),9000);
    assert.equal(await ledgerCount(ledgerRef("RECON-FIRST")),1);
    assert.equal(await db.$count(auditLogTable,and(eq(auditLogTable.targetId,provider.id),eq(auditLogTable.action,"provider_commission_payment_recorded"))),1);
    assert.equal((await settle("RECON-FIRST",999)).status,409);
    assert.equal((await settle("RECON-OVER",10000)).status,409);
    const promoBurst=await Promise.all(Array.from({length:16},()=>record(0,"RECON-PROMO-0")));
    assert.ok(promoBurst.every(r=>r.status===200),JSON.stringify(promoBurst));assert.equal(promoBurst.filter(r=>r.body.duplicate===false).length,1);
    assert.equal(await ledgerCount(bookingIds[0]),1);
    assert.equal(await db.$count(auditLogTable,and(eq(auditLogTable.targetId,bookingIds[0]),eq(auditLogTable.action,"promo_reimbursement_recorded"))),1);
    assert.equal((await record(0,"RECON-DIFFERENT")).status,409);
    assert.equal((await record(2,"SYNTHETIC-MISSING-LEDGER")).status,409);
    await pool.query(`CREATE FUNCTION ci_fail_recon_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.admin_id = '${writer.id}' AND NEW.action IN ('provider_commission_payment_recorded','promo_reimbursement_recorded') THEN RAISE EXCEPTION 'isolated recon audit fault'; END IF; RETURN NEW; END $$; CREATE TRIGGER ci_fail_recon_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION ci_fail_recon_audit()`);
    try{
      assert.equal((await settle("RECON-ROLLBACK")).status,500);assert.equal(await balance(),9000);assert.equal(await ledgerCount(ledgerRef("RECON-ROLLBACK")),0);
      assert.equal((await record(1,"RECON-PROMO-1")).status,500);assert.equal(await ledgerCount(bookingIds[1]),0);
      assert.equal((await db.query.bookingPromoReimbursementsTable.findFirst({where:eq(promos.bookingId,bookingIds[1])}))?.status,"payable");
    }finally{await pool.query("DROP TRIGGER ci_fail_recon_audit ON audit_log; DROP FUNCTION ci_fail_recon_audit()")}
    assert.equal((await settle("RECON-ROLLBACK")).status,200);assert.equal(await balance(),8000);
    assert.equal((await record(1,"RECON-PROMO-1")).status,200);
    const historicalSource=await report("2025-10-01");
    assert.equal(historicalSource.body.rows.find((r:any)=>r.kind==="booking_promo_reimbursement").missing,1);
    const today=new Date().toISOString().slice(0,10),todayReport=await report(today);
    assert.equal(todayReport.status,200,JSON.stringify(todayReport.body));
    assert.equal(todayReport.body.ledgerRows.find((r:any)=>r.kind==="booking_promo_reimbursement").mismatched,0);
    assert.equal(todayReport.body.ledgerRows.find((r:any)=>r.kind==="booking_promo_reimbursement").orphaned,0);
    assert.equal(todayReport.body.ledgerRows.find((r:any)=>r.kind==="manual_commission_payment").missingAudit,0);
    const parallel=await Promise.all(Array.from({length:16},()=>report("2025-11-20")));
    assert.ok(parallel.every(r=>r.status===200&&r.body.cashProjection.debitTotal===result.body.cashProjection.debitTotal));
    console.log(JSON.stringify({financeRequests:requests,manualBurst:16,promoBurst:16,readBurst:16,oneManualDeduction:true,onePromoLedger:true,auditRollback:true,legacyMissingDetected:true,orphanChecks:true,exactTotals:true,elapsedMs:Math.round(performance.now()-started)}));
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()))}
});
