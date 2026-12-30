import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import express from "express";
import { db, pool } from "@workspace/db";
import { usersTable, authSessionsTable, leadsTable, adminNotificationsTable } from "@workspace/db/schema";
import { and, eq, like } from "drizzle-orm";
import { leadsPublicRouter, leadsAdminRouter } from "../../src/routes/leads";
import { signAccessToken } from "../../src/middlewares/auth";
import { startRateLimitStore, stopRateLimitStore, RateLimitStoreUnavailable } from "../../src/lib/rateLimits";

const dburl=new URL(process.env.DATABASE_URL||"");
assert.equal(dburl.hostname,"127.0.0.1");assert.equal(dburl.pathname,"/athoo_queue_ci");
after(async()=>{stopRateLimitStore();await pool.end()});

test("real lead routes enforce proxy quota, atomic deduplication, privacy, filters, export, and RBAC", {timeout:90000}, async()=>{
  await startRateLimitStore();
  const prefix="leads-runtime-ci-";
  const device="isolated-leads-device";
  const actor=(n:number,role:string,permissions:string[])=>({id:prefix+n,publicId:"LEAD-CI-"+n,name:"Synthetic leads actor "+n,phone:"030000004"+String(n).padStart(2,"0"),role,adminRole:role==="admin"?"custom":null,adminPermissions:permissions,accountStatus:"active"});
  const [reader, writer, limited, customer]=[actor(1,"admin",["users.read"]),actor(2,"admin",["users.read","users.write"]),actor(3,"admin",["dashboard.read"]),actor(4,"customer",[])];
  const actors=[reader,writer,limited,customer];
  await db.insert(usersTable).values(actors);
  for(const a of actors)await db.insert(authSessionsTable).values({id:a.id+"-session",userId:a.id,refreshTokenHash:a.id+"-hash",deviceId:device,expiresAt:new Date(Date.now()+300000),adminMfaVerifiedAt:a.role==="admin"?new Date():null});
  const tokens=new Map(actors.map(a=>[a.id,signAccessToken(a,a.id+"-session")]));
  const makeApp=()=>{
    const app=express();
    // Only this synthetic loopback socket is the trusted proxy. Varying a
    // spoofed leftmost header does not change its rightmost client identity.
    app.set("trust proxy",1);app.use(express.json());app.use("/leads",leadsPublicRouter);app.use("/admin/leads",leadsAdminRouter);
    app.use((err:unknown,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{res.status(err instanceof RateLimitStoreUnavailable?503:500).json({error:"Fixture request failed"})});
    return app;
  };
  const servers=[makeApp().listen(0,"127.0.0.1"),makeApp().listen(0,"127.0.0.1")];await Promise.all(servers.map(s=>once(s,"listening")));
  let requests=0;
  async function req(path:string, opts:{method?:string;body?:unknown;actor?:typeof reader;ip?:string;server?:number}={}){
    const addr=servers[opts.server??0].address();assert.ok(addr&&typeof addr!=="string");requests++;
    const r=await fetch("http://127.0.0.1:"+addr.port+path,{method:opts.method||"GET",headers:{"Content-Type":"application/json",...(opts.ip?{"X-Forwarded-For":opts.ip}:{}),...(opts.actor?{Authorization:"Bearer "+tokens.get(opts.actor.id),"X-Athoo-Device-Id":device}:{})},...(opts.body!==undefined?{body:JSON.stringify(opts.body)}:{}),signal:AbortSignal.timeout(20000)});
    const csv=r.headers.get("content-type")?.includes("text/csv");
    return {status:r.status,body:csv?await r.text():await r.json(),retry:r.headers.get("retry-after")};
  }
  const input=(n:number,more:object={})=>({type:"customer",name:"Synthetic lead "+n,phone:"0310000"+String(n).padStart(4,"0"),email:"lead-"+n+"@example.invalid",message:"Synthetic inquiry",source:"website",...more});
  const post=(n:number,ip:string,more:object={},server=0)=>req("/leads",{method:"POST",body:input(n,more),ip,server});
  const list=(query:string,who=reader)=>req("/admin/leads?"+query,{actor:who});
  try{
    const start=performance.now();
    // All six originate from the same trusted-proxy client, regardless of
    // attacker-controlled leftmost forwarding text or server instance.
    const quota=await Promise.all(Array.from({length:6},(_,i)=>post(100+i,"203.0.113."+String(i+1)+", 198.51.100.1",{},i%2)));
    assert.equal(quota.filter(r=>r.status===201).length,5,JSON.stringify(quota));
    const denied=quota.find(r=>r.status===429);assert.ok(denied&&Number(denied.retry)>0);
    const race=await Promise.all(Array.from({length:16},(_,i)=>post(200+i,"198.51.100."+String(10+i),{name:"Synthetic atomic lead "+i,phone:i%2?"+92 310 000 0200":"03100000200",email:i%2?"RACE@EXAMPLE.INVALID":"race@example.invalid"},i%2)));
    for(const r of race)assert.deepEqual({status:r.status,body:r.body},{status:201,body:{ok:true}});
    const rows=await db.query.leadsTable.findMany({where:eq(leadsTable.phone,"03100000200")});
    assert.equal(rows.length,16);assert.equal(rows.filter(r=>!r.isDuplicate).length,1);
    assert.equal(await db.$count(adminNotificationsTable,like(adminNotificationsTable.message,"Synthetic atomic lead %")),1);
    // Same normalized mailbox with a different phone is duplicate too.
    assert.equal((await post(250,"198.51.100.31",{email:"RACE@EXAMPLE.INVALID"})).status,201);
    assert.equal((await db.query.leadsTable.findFirst({where:eq(leadsTable.phone,"03100000250")}))?.isDuplicate,true);
    const malformed=[{name:{bad:true}},{phone:"javascript:bad"},{type:["customer"]},{email:"bad email"},{message:"x".repeat(4001)},{source:["website"]}];
    for(let i=0;i<malformed.length;i++)assert.equal((await post(300+i,"198.51.100."+String(40+i),malformed[i])).status,400);
    const injected=await post(350,"198.51.100.60",{status:"converted",isDuplicate:false,assignedTo:writer.id});
    assert.equal(injected.status,201);
    const injectedRow=await db.query.leadsTable.findFirst({where:eq(leadsTable.phone,"03100000350")});
    assert.equal(injectedRow?.status,"new");assert.equal(injectedRow?.assignedTo,null);
    // Keep public create/notice all-or-nothing when persistence fails.
    await pool.query(`CREATE FUNCTION ci_fail_lead_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.message LIKE 'Synthetic fault lead%' THEN RAISE EXCEPTION 'isolated lead notice fault'; END IF; RETURN NEW; END $$;
       CREATE TRIGGER ci_fail_lead_notice BEFORE INSERT ON admin_notifications FOR EACH ROW EXECUTE FUNCTION ci_fail_lead_notice()`);
    try {
      assert.equal((await post(351,"198.51.100.61",{name:"Synthetic fault lead"})).status,500);
      assert.equal(await db.$count(leadsTable,eq(leadsTable.phone,"03100000351")),0);
    }finally{await pool.query("DROP TRIGGER ci_fail_lead_notice ON admin_notifications; DROP FUNCTION ci_fail_lead_notice()")}
    // Seed more than the old 2000-row in-memory cap, including an older
    // matching record and a boundary-date row. No production data or transport.
    const bulk=Array.from({length:2200},(_,i)=>({id:prefix+"bulk-"+i,type:"provider",name:"Synthetic bulk "+i,phone:"040"+String(i).padStart(8,"0"),status:i%2?"contacted":"new",createdAt:new Date("2026-06-01T12:00:00Z")}));
    for(let i=0;i<bulk.length;i+=200)await db.insert(leadsTable).values(bulk.slice(i,i+200));
    const older={id:prefix+"old",type:"contact",name:"Synthetic literal %_ older",phone:"04099999999",status:"converted",message:"=DANGEROUS_FORMULA",createdAt:new Date("2024-02-29T23:59:59Z")};
    await db.insert(leadsTable).values(older);
    const q=(p:Record<string,string>)=>new URLSearchParams(p).toString();
    const found=await list(q({search:"%_",from:"2024-02-29",to:"2024-02-29",type:"contact",status:"converted",limit:"30"}));
    assert.equal(found.status,200);assert.equal(found.body.total,1);assert.equal(found.body.leads[0].id,older.id);
    const paged=await list(q({type:"provider",status:"contacted",limit:"30",offset:"1050"}));
    assert.equal(paged.status,200);assert.equal(paged.body.total,1100);assert.equal(paged.body.leads.length,30);
    const tail=await list(q({type:"provider",status:"contacted",limit:"30",offset:"1080"}));
    assert.equal(tail.body.leads.length,20);assert.equal(tail.body.total,1100);
    assert.equal(tail.body.counts.contacted,1100);
    assert.equal((await list(q({from:"2026-02-30"}))).status,400);
    assert.equal((await list("limit=-1")).status,400);
    assert.equal((await list("search=a&search=b")).status,400);
    assert.equal((await list(q({from:"2025-01-01",to:"2024-01-01"}))).status,400);
    assert.equal((await list("limit=30",limited)).status,403);
    assert.equal((await list("limit=30",customer)).status,403);
    const detail=await req("/admin/leads/"+older.id,{actor:reader});assert.equal(detail.status,200);
    const statusPath="/admin/leads/"+older.id+"/status", notesPath="/admin/leads/"+older.id+"/notes";
    assert.equal((await req(statusPath,{actor:reader,method:"PATCH",body:{status:"new"}})).status,403);
    assert.equal((await req(statusPath,{actor:writer,method:"PATCH",body:{status:["new"]}})).status,400);
    assert.equal((await req(notesPath,{actor:writer,method:"PATCH",body:{notes:{bad:true}}})).status,400);
    assert.equal((await req("/admin/leads/missing/notes",{actor:writer,method:"PATCH",body:{notes:"test"}})).status,404);
    const edits=await Promise.all([req(statusPath,{actor:writer,method:"PATCH",body:{status:"contacted"}}),req(notesPath,{actor:writer,method:"PATCH",body:{notes:"Synthetic notes"}})]);
    assert.ok(edits.every(r=>r.status===200));
    const afterEdit=await db.query.leadsTable.findFirst({where:eq(leadsTable.id,older.id)});assert.equal(afterEdit?.status,"contacted");assert.equal(afterEdit?.notes,"Synthetic notes");
    const exported=await req("/admin/leads/export?"+q({from:"2024-02-29",to:"2024-02-29",search:"%_"}),{actor:reader});
    assert.equal(exported.status,200);assert.match(exported.body,/'=DANGEROUS_FORMULA/);assert.ok(!exported.body.includes("Synthetic bulk"));
    assert.equal((await req("/admin/leads/export",{actor:limited})).status,403);
    console.log(JSON.stringify({leadRequests:requests,quotaBurst:6,duplicateBurst:16,seedRows:2201,oneNewLead:true,oneNotice:true,uniformAcknowledgement:true,privateFilters:true,rollback:true,elapsedMs:Math.round(performance.now()-start)}));
  }finally{await Promise.all(servers.map(s=>new Promise<void>(resolve=>s.close(()=>resolve()))))}
});
