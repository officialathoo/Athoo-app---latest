import assert from "node:assert/strict";
import { test, after } from "node:test";
import express from "express";
import { db, pool } from "@workspace/db";
import { usersTable, authSessionsTable, bookingsTable, financeLedgerTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import adminRouter from "../../src/routes/admin";
import { signAccessToken } from "../../src/middlewares/auth";

const url = new URL(process.env.DATABASE_URL || "");
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/athoo_queue_ci");
after(() => pool.end());

test("real authenticated admin HTTP queries protect finance, personal data and multi-year totals", async () => {
  const fixture = [
    {id:"analytics-master",name:"Isolated Master",phone:"03000000751",publicId:"AD00751",role:"admin",adminRole:"super_admin",adminPermissions:[],accountStatus:"active"},
    {id:"analytics-restricted",name:"Isolated Analyst",phone:"03000000752",publicId:"AD00752",role:"admin",adminRole:"custom",adminPermissions:["reports.read","dashboard.read"],accountStatus:"active"},
    {id:"analytics-provider",name:"Private Fixture Provider",phone:"03000000753",publicId:"PR00753",role:"provider",accountStatus:"active"},
    {id:"analytics-customer",name:"Private Fixture Customer",phone:"03000000754",publicId:"CT00754",role:"customer",accountStatus:"active"},
  ];
  await db.insert(usersTable).values(fixture);
  const device = "admin-analytics-ci-device-0001";
  for (const admin of fixture.slice(0,2)) await db.insert(authSessionsTable).values({
    id:admin.id+"-session",userId:admin.id,refreshTokenHash:admin.id+"-hash",deviceId:device,expiresAt:new Date(Date.now()+120_000),adminMfaVerifiedAt:new Date(),
  });
  for (const [i, when] of ["2024-02-29T12:00:00Z","2025-05-15T12:00:00Z"].entries()) {
    await db.insert(bookingsTable).values({
      id:"analytics-booking-"+i,customerId:fixture[3].id,customerName:fixture[3].name,customerPhone:fixture[3].phone,
      providerId:fixture[2].id,providerName:fixture[2].name,providerPhone:fixture[2].phone,
      service:"Isolated analytics service",address:"Fixture only",scheduledDate:when.slice(0,10),scheduledTime:"12:00",
      status:"completed",price:12345,visitCharge:0,commissionAmount:1234,providerAmount:11111,
      jobCompletedAt:new Date(when),createdAt:new Date(when),updatedAt:new Date(when),
    });
  }
  await db.insert(financeLedgerTable).values({id:"analytics-ledger",entryType:"commission_received",referenceType:"booking",referenceId:"analytics-booking-0",amount:1234,occurredAt:new Date("2024-02-29T12:00:00Z")});
  const app = express();
  app.use(express.json());
  app.use("/api/admin",adminRouter);
  const server = app.listen(0,"127.0.0.1");
  await new Promise<void>((resolve,reject)=>{server.once("listening",resolve);server.once("error",reject);});
  try {
    const addr=server.address();
    assert.ok(addr && typeof addr !== "string");
    const base="http://127.0.0.1:"+addr.port+"/api/admin";
    const request=async (admin: typeof fixture[number], path:string) => {
      const response=await fetch(base+path,{headers:{Authorization:"Bearer "+signAccessToken(admin,admin.id+"-session"),"X-Athoo-Device-Id":device},signal:AbortSignal.timeout(15_000)});
      const data=await response.json();
      assert.equal(response.status,200,JSON.stringify(data));
      return data;
    };
    const path="/reports?from=2024-01-01&to=2025-12-31";
    const master=await request(fixture[0],path);
    assert.equal(master.granularity,"month");
    assert.deepEqual(master.revenueByDay.map((r:any)=>r.day),["2024-02","2025-05"]);
    assert.equal(master.revenueByDay.reduce((n:number,r:any)=>n+r.jobValue,0),24690);
    assert.equal(master.topProviders[0].name,fixture[2].name);
    assert.equal(master.cashMovements[0].amount,1234);
    const restricted=await request(fixture[1],path);
    assert.deepEqual(restricted.capabilities,{finance:false,providers:false});
    assert.deepEqual(restricted.topProviders,[]);
    assert.deepEqual(restricted.cashMovements,[]);
    assert.equal(restricted.revenueByDay.reduce((n:number,r:any)=>n+r.completedBookings,0),2);
    assert.ok(restricted.revenueByDay.every((r:any)=>r.jobValue===0&&r.commission===0&&r.providerEarnings===0));
    assert.doesNotMatch(JSON.stringify(restricted),/Private Fixture Provider|12345|11111|1234/);
    const dash=(await request(fixture[1],"/dashboard")).dashboard;
    assert.equal(dash.totalRevenue,0);
    assert.equal(dash.users,0);
    assert.deepEqual(dash.recentBookings,[]);
    assert.equal(dash.settings,null);
    assert.equal((await request(fixture[0],"/dashboard")).dashboard.totalRevenue>=24690,true);
    // Simulate permission revocation without rotating the token: the current
    // DB account must override stale access JWT claims on every request.
    await db.update(usersTable).set({adminPermissions:[]}).where(eq(usersTable.id,fixture[1].id));
    const denied=await fetch(base+path,{headers:{Authorization:"Bearer "+signAccessToken(fixture[1],fixture[1].id+"-session"),"X-Athoo-Device-Id":device}});
    assert.equal(denied.status,403);
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});
