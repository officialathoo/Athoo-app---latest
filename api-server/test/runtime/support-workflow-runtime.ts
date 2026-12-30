import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import express from "express";
import { db, pool } from "@workspace/db";
import { usersTable, authSessionsTable, supportTicketsTable, ticketNotesTable, reportIssuesTable, adminNotificationsTable, auditLogTable, notificationsTable } from "@workspace/db/schema";
import { and, eq, like } from "drizzle-orm";
import supportRouter from "../../src/routes/support";
import reportsRouter, { reportIssuesAdminRouter } from "../../src/routes/report-issues";
import adminRouter from "../../src/routes/admin";
import { signAccessToken } from "../../src/middlewares/auth";
import { requestTrace } from "../../src/lib/requestTrace";
import { startRateLimitStore, stopRateLimitStore } from "../../src/lib/rateLimits";
import { deliverSupportNotice } from "../../src/lib/supportNoticeQueue";

const target = new URL(process.env.DATABASE_URL || "");
assert.equal(target.hostname, "127.0.0.1");
assert.equal(target.pathname, "/athoo_queue_ci");
assert.equal(process.env.PUSH_PROVIDER,"disabled");
after(async()=>{stopRateLimitStore();await pool.end()});

test("isolated HTTP support/report authorization, concurrency, atomic audit and delivery", { timeout: 90_000 }, async () => {
  await startRateLimitStore();
  const actors = ["customer","customer","admin","admin","admin"].map((role,i)=>({
    id:"support-ci-"+i, publicId:"SUP-CI-"+i, phone:"030000097"+String(i).padStart(2,"0"),
    name:"Synthetic support "+i, email:"support-ci-"+i+"@example.invalid",
    role, accountStatus:"active", isVerified:false, isAvailable:false, isBlocked:i===4,
    adminRole:role==="admin"?"custom":null,
    adminPermissions:i===2||i===4?["complaints.read","complaints.write"]:i===3?["complaints.read"]:[],
  }));
  const [owner,other,writer,reader,blocked]=actors;
  await db.insert(usersTable).values(actors);
  const device="synthetic-support-device";
  for(const a of actors) await db.insert(authSessionsTable).values({id:a.id+"-session",userId:a.id,refreshTokenHash:a.id+"-hash",deviceId:device,expiresAt:new Date(Date.now()+300000),adminMfaVerifiedAt:a.role==="admin"?new Date():null});
  const app=express();app.use(requestTrace,express.json());
  app.use("/api/support",supportRouter);
  app.use("/api/report-issues",reportsRouter);
  app.use("/api/admin/report-issues",reportIssuesAdminRouter);
  app.use("/api/admin",adminRouter);
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");
  const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  const base="http://127.0.0.1:"+addr.port;
  const tokens=new Map(actors.map(a=>[a.id,signAccessToken(a,a.id+"-session")]));
  let requests=0;
  async function req(a:typeof owner,path:string,method="GET",body?:object) {
    requests++;
    const r=await fetch(base+path,{method,headers:{Authorization:"Bearer "+tokens.get(a.id),"Content-Type":"application/json","X-Athoo-Device-Id":device},...(body!==undefined?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});
    return {status:r.status,body:await r.json()};
  }
  const intake={subject:"Synthetic support fixture",message:"Synthetic detailed complaint for transaction testing.",clientRequestId:"support-ci-request-0001"};
  const reportPayload={category:"Other",description:"Synthetic report fixture",clientRequestId:"report-ci-request-0001"};
  const submit=(a=owner,body:object=intake)=>req(a,"/api/support","POST",body);
  const report=(a=owner,body:object=reportPayload)=>req(a,"/api/report-issues","POST",body);
  const countAudit=(id:string,action:string)=>db.$count(auditLogTable,and(eq(auditLogTable.targetId,id),eq(auditLogTable.action,action)));
  const countSupport=()=>db.$count(supportTicketsTable,eq(supportTicketsTable.userId,owner.id));
  try {
    const started=performance.now();
    assert.equal((await submit(owner,{...intake,adminNotes:"overpost"})).status,400);
    assert.equal((await submit(owner,{...intake,mediaUrls:["/objects/unknown-unscanned"]})).status,400);
    await pool.query(`CREATE FUNCTION ci_fail_support_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title = 'New support ticket: Synthetic support fixture' THEN RAISE EXCEPTION 'isolated notice fault'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER ci_fail_support_notice BEFORE INSERT ON admin_notifications FOR EACH ROW EXECUTE FUNCTION ci_fail_support_notice()`);
    try{
      assert.equal((await submit()).status,500);
      assert.equal(await countSupport(),0);
    }finally{await pool.query("DROP TRIGGER ci_fail_support_notice ON admin_notifications; DROP FUNCTION ci_fail_support_notice()")}
    const fanout=20;
    const burst=await Promise.all(Array.from({length:fanout},()=>submit()));
    assert.equal(burst.filter(x=>x.status===201).length,1,JSON.stringify(burst));
    assert.equal(burst.filter(x=>x.status===200).length,fanout-1,JSON.stringify(burst));
    const id=burst[0].body.ticket.id;
    assert.ok(burst.every(x=>x.body.ticket.id===id));
    assert.equal(await countSupport(),1);
    assert.equal(await db.$count(adminNotificationsTable,eq(adminNotificationsTable.title,"New support ticket: Synthetic support fixture")),1);
    assert.equal((await submit(owner,{...intake,message:"A different sufficiently detailed issue."})).status,409);
    assert.equal((await req(other,"/api/support/"+id)).status,403);
    assert.equal((await submit(other)).status,201);
    const statusPath="/api/admin/support/"+id+"/status";
    const notePath="/api/admin/support/"+id+"/notes";
    const assignPath="/api/admin/support/"+id+"/assign";
    const update=(body:object,a=writer)=>req(a,statusPath,"PATCH",body);
    assert.equal((await update({status:"in_progress"},reader)).status,403);
    assert.equal((await update({status:"resolved",resolutionNote:"short"})).status,400);
    assert.equal((await update({adminNotes:"PRIVATE-CI-TICKET"})).status,200);
    await pool.query(`CREATE FUNCTION ci_fail_support_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.admin_id = '${writer.id}' THEN RAISE EXCEPTION 'isolated audit fault'; END IF; RETURN NEW; END $$; CREATE TRIGGER ci_fail_support_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION ci_fail_support_audit()`);
    try{
      assert.equal((await update({status:"in_progress"})).status,500);
      assert.equal((await db.query.supportTicketsTable.findFirst({where:eq(supportTicketsTable.id,id)}))?.status,"open");
      assert.equal(Number((await pool.query("SELECT count(*) AS count FROM background_jobs WHERE payload->>'ticketId'=$1",[id])).rows[0].count),0);
    }finally{await pool.query("DROP TRIGGER ci_fail_support_audit ON audit_log; DROP FUNCTION ci_fail_support_audit()")}
    const statusBurst=await Promise.all(Array.from({length:fanout},()=>update({status:"resolved",resolutionNote:"Synthetic resolution completed."})));
    assert.ok(statusBurst.every(x=>x.status===200),JSON.stringify(statusBurst));
    assert.equal(new Set(statusBurst.map(x=>x.body.ticket.resolvedAt)).size,1);
    assert.equal(await countAudit(id,"support_ticket_updated"),2);
    const note={note:"Synthetic public reply",isInternal:false,clientRequestId:"reply-ci-request-0001"};
    const notes=await Promise.all(Array.from({length:fanout},()=>req(writer,notePath,"POST",note)));
    assert.equal(notes.filter(x=>x.status===201).length,1,JSON.stringify(notes));
    assert.equal(notes.filter(x=>x.status===200).length,fanout-1,JSON.stringify(notes));
    assert.equal((await req(writer,notePath,"POST",{...note,note:"Changed reply"})).status,409);
    assert.equal((await req(writer,notePath,"POST",{note:"PRIVATE-CI-NOTE",isInternal:true})).status,201);
    assert.equal(await db.$count(ticketNotesTable,eq(ticketNotesTable.ticketId,id)),2);
    assert.equal(await countAudit(id,"ticket_note_added"),2);
    const detail=await req(owner,"/api/support/"+id);
    assert.equal(detail.status,200);
    assert.equal(detail.body.replies.length,1);
    assert.ok(!JSON.stringify(detail.body).includes("PRIVATE-CI"));
    assert.ok(!Object.hasOwn(detail.body.replies[0],"adminId"));
    assert.equal((await req(reader,notePath)).body.notes.length,2);
    assert.equal((await req(writer,assignPath,"PATCH",{})).status,400);
    assert.equal((await req(writer,assignPath,"PATCH",{assignedTo:blocked.id})).status,400);
    assert.equal((await req(writer,assignPath,"PATCH",{assignedTo:reader.id})).status,400);
    const assignments=await Promise.all(Array.from({length:10},()=>req(writer,assignPath,"PATCH",{assignedTo:writer.id})));
    assert.ok(assignments.every(x=>x.status===200),JSON.stringify(assignments));
    assert.equal(await countAudit(id,"support_ticket_assigned"),1);
    const jobs=(await pool.query("SELECT payload FROM background_jobs WHERE payload->>'ticketId'=$1",[id])).rows;
    assert.equal(jobs.length,2);
    assert.doesNotMatch(JSON.stringify(jobs),/PRIVATE-CI|Synthetic public reply|Synthetic detailed complaint/);
    for (const job of jobs) {await deliverSupportNotice(job.payload);await deliverSupportNotice(job.payload);}
    assert.equal(await db.$count(notificationsTable,eq(notificationsTable.userId,owner.id)),2);
    assert.equal((await report(owner,{...reportPayload,reportedId:other.id})).status,400);
    const reports=await Promise.all(Array.from({length:fanout},()=>report()));
    assert.equal(reports.filter(x=>x.status===201).length,1,JSON.stringify(reports));
    assert.equal(reports.filter(x=>x.status===200).length,fanout-1);
    const reportId=reports[0].body.report.id;
    assert.equal(reports[0].body.report.reporterName,owner.name);
    assert.equal((await report(owner,{...reportPayload,description:"Different details"})).status,409);
    assert.equal((await req(other,"/api/report-issues/mine")).body.reports.length,0);
    const reviewPath="/api/admin/report-issues/"+reportId;
    assert.equal((await req(reader,reviewPath,"PATCH",{status:"resolved"})).status,403);
    const reviews=await Promise.all(Array.from({length:fanout},()=>req(writer,reviewPath,"PATCH",{status:"resolved",adminNote:"PRIVATE-CI-REPORT"})));
    assert.ok(reviews.every(x=>x.status===200),JSON.stringify(reviews));
    assert.equal(new Set(reviews.map(x=>x.body.report.resolvedAt)).size,1);
    assert.equal(await countAudit(reportId,"reported_issue_reviewed"),1);
    const mine=await req(owner,"/api/report-issues/mine");
    assert.equal(mine.body.reports.length,1);
    assert.ok(!Object.hasOwn(mine.body.reports[0],"adminNote"));
    assert.ok(!Object.hasOwn(mine.body.reports[0],"resolvedBy"));
    assert.equal((await db.query.reportIssuesTable.findFirst({where:eq(reportIssuesTable.id,reportId)}))?.adminNote,"PRIVATE-CI-REPORT");
    console.log(JSON.stringify({requests,burst:fanout,atomicNoticeRollback:true,atomicAuditRollback:true,replaySafe:true,privateNotes:true,duplicateInboxDeliveryPrevented:true,elapsedMs:Math.round(performance.now()-started)}));
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()))}
});
