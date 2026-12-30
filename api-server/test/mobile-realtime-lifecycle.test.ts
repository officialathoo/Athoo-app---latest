import assert from "node:assert/strict";
import test from "node:test";
import { createRealtimeLifecycle, type RealtimeMessage } from "../../athoo-app/services/realtimeLifecycle.ts";
import { createNavigationThrottle } from "../../athoo-app/services/navigationThrottle.ts";
import { abortableRetryDelay, waitForRequest } from "../../athoo-app/services/requestDeadline.ts";
import { readRepo } from "./helpers/repo.ts";

type Timer = ReturnType<typeof setTimeout>;
class FakeClock {
  next = 0;
  timers = new Map<Timer, {callback: () => void; delay: number}>();
  schedule = (callback: () => void, delay: number) => {
    const id = ++this.next as unknown as Timer;
    this.timers.set(id,{callback,delay});
    return id;
  };
  cancel = (id: Timer) => { this.timers.delete(id); };
  fire() {
    const entry = this.timers.entries().next().value;
    assert.ok(entry,"expected an owned timer");
    const [id, job] = entry;
    this.timers.delete(id);
    job.callback();
    return job.delay;
  }
}
class FakeSocket {
  readyState=0;
  closed=0;
  onopen: WebSocket["onopen"] = null;
  onclose: WebSocket["onclose"] = null;
  onmessage: WebSocket["onmessage"] = null;
  onerror: WebSocket["onerror"] = null;
  sent: any[]=[];
  close(){ this.closed++; this.readyState=3; }
  send(text:string){ this.sent.push(JSON.parse(text)); }
  open(){ this.readyState=1; this.onopen?.call(this as unknown as WebSocket,{} as Event); }
  message(raw:unknown){ this.onmessage?.call(this as unknown as WebSocket,{data:JSON.stringify(raw)} as MessageEvent); }
  closeEvent(code:number){ this.onclose?.call(this as unknown as WebSocket,{code} as CloseEvent); }
}
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
function fixture() {
  const tickets: {signal:AbortSignal,resolve:(value:string|null)=>void,reject:(error:Error)=>void}[]=[];
  const sockets:FakeSocket[]=[];
  const events:RealtimeMessage[]=[];
  const clock=new FakeClock();
  let unauthorized=0;
  const lifecycle=createRealtimeLifecycle({
    getTicket: signal => new Promise<string|null>((resolve,reject)=>tickets.push({signal,resolve,reject})),
    openSocket: () => { const socket=new FakeSocket();sockets.push(socket);return socket as unknown as WebSocket; },
    onMessage: event => events.push(event),
    onUnauthorized: () => unauthorized++,
    setTimer: clock.schedule,clearTimer:clock.cancel,random:()=>0.5,
  });
  return {lifecycle,tickets,sockets,events,clock,unauthorized:()=>unauthorized};
}

test("single-flight start, cancelled ticket, stale close and stale auth:error never affect a later session",async()=>{
  const f=fixture(),{lifecycle:l}=f;
  for(let i=0;i<30;i++)l.start();
  assert.equal(f.tickets.length,1);
  l.stop();
  assert.equal(f.tickets[0].signal.aborted,true);
  l.start();
  f.tickets[0].resolve("obsolete-ticket");await tick();
  assert.equal(f.sockets.length,0);
  f.tickets[1].resolve("current-ticket");await tick();
  const first=f.sockets[0];first.open();
  assert.equal(l.isOpen(),true);assert.equal(f.clock.timers.size,0);
  const lateClose=first.onclose!,lateMessage=first.onmessage!,lateOpen=first.onopen!;
  l.stop();assert.equal(first.closed,1);
  l.start();f.tickets[2].resolve("new-session");await tick();
  const current=f.sockets[1];current.open();
  lateClose.call(first as unknown as WebSocket,{code:4401} as CloseEvent);
  lateOpen.call(first as unknown as WebSocket,{} as Event);
  lateMessage.call(first as unknown as WebSocket,{data:JSON.stringify({event:"auth:error",payload:{reason:"session revoked"}})} as MessageEvent);
  lateMessage.call(first as unknown as WebSocket,{data:JSON.stringify({event:"chat:message",payload:{id:"old"}})} as MessageEvent);
  assert.equal(f.unauthorized(),0);assert.equal(f.events.length,0);assert.equal(l.isOpen(),true);
  current.message({event:"booking:new",payload:{id:"new"}});
  current.message({type:"chat:message",payload:{id:"current"}});
  assert.deepEqual(f.events.map(e=>e.payload.id),["new","current"]);
  const close=current.onclose!;
  current.message({event:"auth:error",payload:{reason:"session revoked"}});
  close.call(current as unknown as WebSocket,{code:4401} as CloseEvent);
  assert.equal(f.unauthorized(),1);assert.equal(l.isOpen(),false);assert.equal(f.clock.timers.size,0);
});

test("handshake timeout, reconnect/backoff, background chat suppression and stale timers",async()=>{
  const f=fixture(),l=f.lifecycle;
  l.start();f.tickets[0].resolve("t1");await tick();
  const first=f.sockets[0];
  assert.equal(f.clock.fire(),15_000);assert.equal(first.closed,1);
  assert.equal(f.clock.timers.size,1);
  assert.equal(f.clock.fire(),2000);
  f.tickets[1].reject(new Error("offline"));await tick();
  assert.equal(f.clock.fire(),4000);
  f.tickets[2].resolve("t2");await tick();
  const socket=f.sockets[1];socket.open();
  l.setViewingChat("chat-1");assert.equal(socket.sent.at(-1).type,"chat:view");
  l.setViewingChat(null);assert.equal(socket.sent.at(-1).type,"chat:view-end");
  socket.closeEvent(1006);
  const stale=[...f.clock.timers.values()][0].callback;
  l.stop();assert.equal(f.clock.timers.size,0);
  l.start();f.tickets.at(-1)!.resolve("new");await tick();
  const latest=f.sockets.at(-1)!;
  stale();assert.equal(f.clock.timers.size,1);
  latest.open();assert.equal(latest.sent.at(-1).type,"chat:view-end");assert.equal(f.clock.timers.size,0);
  latest.closeEvent(4401);assert.equal(f.unauthorized(),1);
  assert.equal(f.clock.timers.size,0);assert.equal(l.isOpen(),false);
});

test("native error preserves auth close and missing close is bounded",async()=>{
  const f=fixture(),l=f.lifecycle;
  l.start();f.tickets[0].resolve("ticket");await tick();
  const first=f.sockets[0];first.open();
  first.onerror!.call(first as unknown as WebSocket,{} as Event);
  assert.equal(f.clock.timers.size,1);
  first.closeEvent(4401);
  assert.equal(f.unauthorized(),1);assert.equal(f.clock.timers.size,0);
  l.start();f.tickets[1].resolve("ticket2");await tick();
  const other=f.sockets[1];other.open();
  other.onerror!.call(other as unknown as WebSocket,{} as Event);
  assert.equal(f.clock.fire(),2000);assert.equal(l.isOpen(),false);
  assert.equal(f.clock.fire(),2000);assert.equal(f.tickets.length,3);
  l.stop();f.tickets[2].resolve("late");await tick();assert.equal(f.clock.timers.size,0);
});

test("500 simulated account/resume races leave no orphan socket, pending attempt or timer",async()=>{
  const f=fixture(),l=f.lifecycle;
  for(let i=0;i<500;i++){
    l.start();l.start();const t=f.tickets.at(-1)!;
    if(i%2===0){ l.stop();assert.ok(t.signal.aborted);t.resolve("late");await tick(); }
    else { t.resolve("live");await tick();f.sockets.at(-1)!.open();l.stop(); }
    assert.equal(f.clock.timers.size,0);assert.equal(l.isOpen(),false);
  }
  assert.equal(f.tickets.length,500);assert.equal(f.sockets.length,250);
  assert.ok(f.sockets.every(s=>s.closed===1&&s.onmessage===null&&s.onclose===null&&s.onopen===null&&s.onerror===null));
  console.log(JSON.stringify({sessionCycles:500,ticketRequests:500,staleTicketsRejected:250,socketsClosed:250,remainingTimers:f.clock.timers.size}));
});

test("navigation debounce does not retain unbounded route keys or per-screen timers",()=>{
  let now=1000;
  const throttle=createNavigationThrottle(300,256,()=>now);
  assert.equal(throttle.allow("booking/1"),true);assert.equal(throttle.allow("booking/1"),false);
  for(let i=0;i<10_000;i++)throttle.allow("booking/"+i);
  assert.equal(throttle.size(),256);assert.equal(throttle.allow("booking/1"),false);
  now+=300;assert.equal(throttle.allow("booking/1"),true);assert.equal(throttle.size(),1);
  now-=500;assert.equal(throttle.allow("booking/1"),true);
});

test("abort cancels waiting and scheduled retry quickly without aborting shared work",async()=>{
  let resolveShared:(v:string)=>void=()=>{};
  const shared=new Promise<string>(resolve=>{resolveShared=resolve;});
  const controller=new AbortController();
  const caller=waitForRequest(shared,controller.signal);
  const stillWaiting=waitForRequest(shared);
  const backoff=abortableRetryDelay(30_000,controller.signal);
  controller.abort();
  await assert.rejects(caller,/Request cancelled/);
  await assert.rejects(backoff,/Request cancelled/);
  resolveShared("renewed");assert.equal(await stillWaiting,"renewed");
  await assert.rejects(waitForRequest(Promise.reject(new Error("discarded")),controller.signal),/Request cancelled/);
  await assert.rejects(abortableRetryDelay(30_000,controller.signal),/Request cancelled/);
  await abortableRetryDelay(1);
});

test("session and chat lifecycle wiring cancels pending realtime and removes background viewing signal",()=>{
  const auth=readRepo("athoo-app/context/AuthContext.tsx"), chat=readRepo("athoo-app/context/ChatContext.tsx"), api=readRepo("athoo-app/services/api.ts");
  assert.match(auth,/return \(\) => \{ mounted = false; realtime\.stop\(\); \}/);
  assert.match(chat,/realtime\.setViewingChat\(nextState === "active" && user \? activeChatId : null\)/);
  assert.match(chat,/const viewing = appStateRef\.current === "active" && activeChatId === chatId/);
  assert.match(chat,/incoming\.senderId !== user\.id && viewing\) api\.markChatRead/);
  assert.match(chat,/unreadCount: incoming\.senderId !== user\.id && !viewing/);
  const room=readRepo("athoo-app/components/chat/ConversationRoomScreen.tsx");
  assert.match(room,/useFocusEffect\(useCallback\(/);
  assert.match(room,/subscription\.remove\(\);[\s\S]*?setActiveChatId\(null\)/);
  assert.match(room,/!roomVisible \|\| AppState\.currentState !== "active"/);
  assert.match(api,/createPurposeToken\("realtime", signal\)/);
  assert.match(api,/waitForRequest\(refreshAccessTokenOnce\(scope, requestToken\), rest\.signal\)/);
  assert.match(api,/abortableRetryDelay\(readRetryDelayMs\(\), rest\.signal\)/);
});
