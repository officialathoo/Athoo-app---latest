import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import express from "express";
import { db, pool } from "@workspace/db";
import {
  usersTable, authSessionsTable, broadcastRequestsTable, broadcastResponsesTable, broadcastOfferEventsTable,
  supportTicketsTable, ticketNotesTable, bookingsTable, invoicesTable, chatsTable, messagesTable,
  savedAddressesTable, providerDocumentsTable, notificationsTable,
} from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import authRouter from "../../src/routes/auth";
import meRouter from "../../src/routes/me";
import broadcastRouter from "../../src/routes/broadcast";
import supportRouter from "../../src/routes/support";
import bookingsRouter from "../../src/routes/bookings";
import invoicesRouter from "../../src/routes/invoices";
import chatRouter from "../../src/routes/chat";
import addressesRouter from "../../src/routes/addresses";
import { signAccessToken } from "../../src/middlewares/auth";
import { startRateLimitStore, stopRateLimitStore } from "../../src/lib/rateLimits";
import { saveProviderSchedule, DEFAULT_PROVIDER_SCHEDULE } from "../../src/lib/providerAvailability";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/athoo_queue_ci");
// Production-mode invoice verification needs a dedicated signing secret.
// Use a synthetic fixture-only key and reserved domain, never live settings.
process.env.INVOICE_VERIFICATION_SECRET = "isolated-ci-only-invoice-verification-key-not-production";
process.env.PUBLIC_API_BASE_URL = "https://api.example.invalid";
after(async () => { stopRateLimitStore(); await pool.end(); });

test("real authenticated object routes preserve owner/participant flows, enforce admin RBAC, resist concurrent IDOR and over-posting", { timeout: 60_000 }, async t => {
  await startRateLimitStore();
  const prefix = "object-auth-ci-";
  const identity = (n: number, role: string, permissions: string[] = [], adminRole = "custom") => ({
    id: prefix + n, publicId: "OBJ-CI-" + n, phone: "030000009" + String(n).padStart(2,"0"),
    name: "Fixture account " + n, role, adminRole: role === "admin" ? adminRole : null,
    adminPermissions: permissions, accountStatus: "active", isVerified: role === "provider",
    verificationStatus: role === "provider" ? "approved" : "pending",
    services: role === "provider" ? ["fixture-plumbing"] : [], latitude: "33.7", longitude: "73.1",
    isAvailable: true, pendingCommission: 0,
    adminNotes: "private-staff-user-note-" + n,
    expoPushToken: "fixture-token-" + n, adminFailedLoginCount: 2, adminTotpLastStep: 7,
  });
  const [owner, outsider, p1, p2, limited, reader, writer, master] = [
    identity(1,"customer"),identity(2,"customer"),identity(3,"provider"),identity(4,"provider"),
    identity(5,"admin",["dashboard.read"]),identity(6,"admin",["complaints.read","broadcasts.read"]),
    identity(7,"admin",["broadcasts.write"]),identity(8,"admin",[],"super_admin"),
  ];
  const users = [owner, outsider,p1,p2,limited,reader,writer,master];
  await db.insert(usersTable).values(users);
  // Fixture only: no push jobs or remote transport invoked by these paths.
  const device = "isolated-object-authorization-device";
  for (const user of users) await db.insert(authSessionsTable).values({
    id:user.id+"-session",userId:user.id,refreshTokenHash:user.id+"-hash",deviceId:device,
    expiresAt:new Date(Date.now()+300_000),adminMfaVerifiedAt:user.role==="admin"?new Date():null,
  });
  const allDays = Object.fromEntries(Object.keys(DEFAULT_PROVIDER_SCHEDULE).map(day=>[day,{enabled:true,startTime:"00:00",endTime:"23:30"}])) as typeof DEFAULT_PROVIDER_SCHEDULE;
  await saveProviderSchedule(p1.id,allDays);
  const tomorrow = new Date(Date.now()+86400_000).toISOString().slice(0,10);
  const baseBroadcast = { customerId:owner.id,customerName:owner.name,service:"fixture-plumbing",serviceLabel:"Fixture plumbing",
    address:"Isolated address",latitude:33.7,longitude:73.1,scheduledDate:tomorrow,scheduledTime:"12:00",
    customerOffer:1000, status:"open",expiresAt:new Date(Date.now()+3600_000) };
  const broadcastId=prefix+"broadcast", cancelId=prefix+"cancel", masterCancelId=prefix+"master-cancel";
  await db.insert(broadcastRequestsTable).values([{...baseBroadcast,id:broadcastId},{...baseBroadcast,id:cancelId},{...baseBroadcast,id:masterCancelId}]);
  await db.insert(broadcastResponsesTable).values([
    {id:prefix+"offer-1",requestId:broadcastId,providerId:p1.id,providerName:p1.name,providerOffer:1100,message:"own-fixture-offer"},
    {id:prefix+"offer-2",requestId:broadcastId,providerId:p2.id,providerName:p2.name,providerOffer:98765,message:"competitor-confidential-fixture"},
  ]);
  const ticketId=prefix+"ticket";
  await db.insert(supportTicketsTable).values({id:ticketId,userId:owner.id,userName:owner.name,userPhone:owner.phone,userRole:owner.role,
    subject:"Fixture ticket",message:"Isolated support request",adminNotes:"internal-ticket-note",resolutionNote:"public-resolution"});
  await db.insert(ticketNotesTable).values([
    {id:prefix+"note-public",ticketId,adminId:reader.id,adminName:reader.name,note:"public-reply",isInternal:false},
    {id:prefix+"note-private",ticketId,adminId:reader.id,adminName:reader.name,note:"private-reply",isInternal:true},
  ]);
  const bookingId=prefix+"booking", invoiceId=prefix+"invoice",chatId=prefix+"chat",addressId=prefix+"address",docId=prefix+"doc",notifId=prefix+"notif";
  await db.insert(bookingsTable).values({id:bookingId,customerId:owner.id,customerName:owner.name,customerPhone:owner.phone,
    providerId:p1.id,providerName:p1.name,providerPhone:p1.phone,service:"Fixture plumbing",address:"Isolated address",
    scheduledDate:"2024-01-01",scheduledTime:"12:00",status:"completed",price:1000,visitCharge:0,commissionAmount:100,providerAmount:900});
  await db.insert(invoicesTable).values({id:invoiceId,invoiceNumber:"ATH-990000001",bookingId,customerId:owner.id,providerId:p1.id,
    customerName:owner.name,providerName:p1.name,service:"Fixture plumbing",address:"Isolated address",scheduledDate:"2024-01-01",scheduledTime:"12:00",
    subtotal:1000,totalAmount:1000,providerAmount:900});
  await db.insert(chatsTable).values({id:chatId,participant1Id:owner.id,participant1Name:owner.name,participant2Id:p1.id,
    participant2Name:p1.name,bookingId,pairKey:prefix+"pair"});
  await db.insert(messagesTable).values({id:prefix+"message",chatId,senderId:p1.id,senderName:p1.name,text:"private-chat-message",isRead:false});
  await db.insert(savedAddressesTable).values({id:addressId,userId:owner.id,label:"Fixture",address:"Isolated",isDefault:true});
  await db.insert(providerDocumentsTable).values({id:docId,providerId:p1.id,type:"cnic_front",url:"/objects/fixture-only",status:"pending"});
  await db.insert(notificationsTable).values({id:notifId,userId:owner.id,title:"Fixture",body:"Private notification",isRead:false});

  const app=express();app.use(express.json());
  for (const [path,router] of [["auth",authRouter],["me",meRouter],["broadcast",broadcastRouter],["support",supportRouter],
    ["bookings",bookingsRouter],["invoices",invoicesRouter],["chat",chatRouter],["addresses",addressesRouter]] as const) app.use("/api/"+path,router);
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");
  const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  const tokens=new Map(users.map(u=>[u.id,signAccessToken(u,u.id+"-session")]));
  async function request(user:typeof owner,path:string,method="GET",body?:object) {
    const r=await fetch("http://127.0.0.1:"+addr.port+"/api/"+path,{method,headers:{Authorization:"Bearer "+tokens.get(user.id),"X-Athoo-Device-Id":device,"Content-Type":"application/json"},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(15000)});
    return {status:r.status,body:await r.json()};
  }
  async function expect(user:typeof owner,path:string,status:number,method="GET",body?:object) {
    const r=await request(user,path,method,body);assert.equal(r.status,status,method+" "+path+" "+JSON.stringify(r.body));return r.body;
  }
  try {
    const detail="broadcast/"+broadcastId;
    const own=await expect(owner,detail,200);assert.equal(own.request.responses.length,2);
    const competing=await expect(p1,detail,200);assert.equal(competing.request.responseCount,2);
    assert.deepEqual(competing.request.responses.map((r:any)=>r.providerId),[p1.id]);
    assert.doesNotMatch(JSON.stringify(competing),/competitor-confidential-fixture|98765/);
    const list=await expect(p1,"broadcast",200);const listed=list.requests.find((r:any)=>r.id===broadcastId);
    assert.ok(listed,"eligible provider still sees broadcast");assert.equal(listed.responseCount,2);
    assert.equal(listed.myResponse.providerId,p1.id);assert.doesNotMatch(JSON.stringify(listed),/competitor-confidential-fixture|98765/);
    assert.equal((await expect(reader,detail,200)).request.responses.length,2);
    assert.equal((await expect(master,detail,200)).request.responses.length,2);
    assert.equal((await expect(reader,"broadcast",200)).requests.some((r:any)=>r.id===broadcastId),true);
    const ticket=await expect(owner,"support/"+ticketId,200);
    assert.equal(ticket.ticket.resolutionNote,"public-resolution");assert.equal(ticket.replies.length,1);
    assert.doesNotMatch(JSON.stringify(ticket),/internal-ticket-note|private-reply/);
    for (const path of ["support","support/my"]) {
      const ownList=await expect(owner,path,200);assert.equal(ownList.tickets.some((r:any)=>r.id===ticketId),true);
      assert.doesNotMatch(JSON.stringify(ownList),/internal-ticket-note/);
    }
    assert.equal((await expect(reader,"support/"+ticketId,200)).ticket.adminNotes,"internal-ticket-note");
    assert.equal((await expect(master,"support/"+ticketId,200)).ticket.adminNotes,"internal-ticket-note");
    for (const path of ["auth/me","me"]) {
      const profile=(await expect(owner,path,200)).user;
      assert.equal(profile.phone,owner.phone);assert.equal(profile.id,owner.id);
      for (const k of ["adminNotes","expoPushToken","adminTotpLastStep","adminFailedLoginCount","password","adminPermissions"]) assert.equal(Object.hasOwn(profile,k),false,k);
      await expect(owner,path,403,"PATCH",{name:"Forbidden mutation",role:"admin",isVerified:true,pendingCommission:-100,adminPermissions:["*"]});
      await expect(owner,path,400,"PATCH",{name:{bad:true}});
      const changed=await expect(owner,path,200,"PATCH",{name:"Fixture updated",ignoredFutureField:"never persisted"});
      assert.equal(changed.user.name,"Fixture updated");assert.equal(changed.user.role,"customer");
    }
    const masterProfile=(await expect(master,"auth/me",200)).user;assert.equal(masterProfile.adminRole,"super_admin");
    for (const path of ["bookings/"+bookingId,"invoices/"+invoiceId,"invoices/booking/"+bookingId,"chat/"+chatId+"/messages"]) {
      await expect(owner,path,200);await expect(p1,path,200);await expect(outsider,path,403);
    }
    const ownInvoice=(await expect(owner,"invoices/"+invoiceId,200)).invoice;
    const verification=new URL(ownInvoice.verification.verificationUrl);
    assert.equal(verification.hostname,"api.example.invalid");
    const checked=await expect(outsider,verification.pathname.replace(/^\/api\//,"")+verification.search,200);
    assert.equal(checked.valid,true);
    assert.equal(checked.invoice.invoiceNumber,"ATH-990000001");
    assert.equal(Object.hasOwn(checked.invoice,"customerName"),false);
    assert.equal(Object.hasOwn(checked.invoice,"address"),false);
    // The no-op contract for notifications remains safe and avoids disclosing IDs.
    await expect(outsider,"me/notifications/"+notifId+"/read",200,"PATCH");
    await expect(outsider,"addresses/"+addressId,404,"DELETE");
    await expect(p2,"me/documents/"+docId,404,"DELETE");
    const cases: Array<()=>Promise<unknown>>=[
      ()=>expect(limited,"broadcast",403),()=>expect(limited,detail,403),
      ()=>expect(limited,"broadcast/"+broadcastId+"/cancel",403,"POST"),()=>expect(reader,"broadcast/"+broadcastId+"/cancel",403,"POST"),
      ()=>expect(outsider,detail,403),()=>expect(outsider,"broadcast/"+broadcastId+"/cancel",403,"POST"),
      ()=>expect(limited,"support/"+ticketId,403),()=>expect(outsider,"support/"+ticketId,403),
      ()=>expect(outsider,"bookings/"+bookingId,403),()=>expect(outsider,"invoices/"+invoiceId,403),
      ()=>expect(outsider,"chat/"+chatId+"/read",403,"POST"),()=>expect(outsider,"chat/"+chatId,403,"DELETE"),
      ()=>expect(outsider,"addresses/"+addressId+"/default",404,"PATCH"),()=>expect(p2,"me/documents/"+docId,404,"DELETE"),
      ()=>expect(owner,detail,200),()=>expect(p1,detail,200),
    ];
    const latencies:number[]=[];
    for(let batch=0;batch<12;batch++) await Promise.all(cases.map(async go=>{const start=performance.now();await go();latencies.push(performance.now()-start);}));
    latencies.sort((a,b)=>a-b);
    assert.equal((await db.query.broadcastRequestsTable.findFirst({where:eq(broadcastRequestsTable.id,broadcastId)}))?.status,"open");
    assert.equal((await db.query.messagesTable.findFirst({where:eq(messagesTable.id,prefix+"message")}))?.isRead,false);
    assert.equal((await db.query.chatsTable.findFirst({where:eq(chatsTable.id,chatId)}))?.participant1HiddenAt,null);
    assert.equal((await db.query.notificationsTable.findFirst({where:eq(notificationsTable.id,notifId)}))?.isRead,false);
    assert.equal((await db.query.savedAddressesTable.findFirst({where:eq(savedAddressesTable.id,addressId)}))?.isDefault,true);
    assert.ok(await db.query.providerDocumentsTable.findFirst({where:eq(providerDocumentsTable.id,docId)}));
    const row=await db.query.usersTable.findFirst({where:eq(usersTable.id,owner.id)});
    assert.equal(row?.role,"customer");assert.equal(row?.isVerified,false);assert.equal(row?.pendingCommission,0);assert.equal(row?.adminNotes,owner.adminNotes);
    await expect(writer,"broadcast/"+cancelId+"/cancel",200,"POST");
    await expect(master,"broadcast/"+masterCancelId+"/cancel",200,"POST");
    assert.equal((await db.query.broadcastRequestsTable.findFirst({where:eq(broadcastRequestsTable.id,cancelId)}))?.status,"cancelled");
    assert.equal((await db.query.broadcastOfferEventsTable.findFirst({where:eq(broadcastOfferEventsTable.requestId,cancelId)}))?.actorId,writer.id);
    // Previously-issued authorization claims must not outlive DB permission revocation.
    await db.update(usersTable).set({adminPermissions:[]}).where(eq(usersTable.id,reader.id));
    await expect(reader,detail,403);await expect(reader,"support/"+ticketId,403);
    t.diagnostic("object_access_requests=192 concurrency=16 expected_denials=168 allowed_reads=24 no_cross_user_mutations=true p95_ms="+latencies[Math.ceil(latencies.length*.95)-1].toFixed(1));
  } finally {server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});
