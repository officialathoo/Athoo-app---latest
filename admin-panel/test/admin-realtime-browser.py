from playwright.sync_api import sync_playwright, expect
from datetime import datetime, timedelta, timezone, date
from urllib.parse import urlparse,parse_qs
import json, os

# Isolated built UI, intercepted loopback HTTP and WebSocket fixtures. Never uses a production account.
fixture={"id":"fixture-admin","name":"Fixture Admin","phone":"","role":"admin","adminRole":"super_admin","adminPermissions":[]}
notices=[]
counts={"pendingVerifications":2,"pendingRefunds":3,"unreadNotifications":0}
sockets=[]
requests=[]
errors=[]
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.environ.get("CHROME_PATH") or None,headless=True,args=["--no-sandbox"])
    page=browser.new_page(viewport={"width":1440,"height":960})
    page.add_init_script("""localStorage.setItem('athoo_admin_api', location.origin); sessionStorage.setItem('athoo_admin_token','fixture-opaque-token'); sessionStorage.setItem('athoo_admin_refresh_token','fixture-refresh'); window.__chimes=0; const orig=AudioContext.prototype.createOscillator; AudioContext.prototype.createOscillator=function(){const node=orig.call(this); const start=node.start.bind(node); node.start=(...a)=>{window.__chimes++;return start(...a)};return node};""")
    def route(r):
        u=urlparse(r.request.url); path=u.path; requests.append((r.request.method,path))
        if path=="/api/admin/me": data={"admin":fixture}
        elif path=="/api/auth/purpose-token": data={"token":"fixture-purpose"}
        elif path=="/api/admin/sidebar-counts": data={"counts":counts}
        elif path=="/api/admin/notifications": data={"notifications":notices,"unreadCount":sum(not n["isRead"] for n in notices)}
        elif path=="/api/admin/notifications/read-all":
            for n in notices:n["isRead"]=True
            counts["unreadNotifications"]=0
            data={"success":True}
        elif path=="/api/admin/reports":
            q=parse_qs(u.query); start=q.get("from",["2026-01-01"])[0]; end=q.get("to",["2026-12-28"])[0]
            if (date.fromisoformat(end)-date.fromisoformat(start)).days+1>366:
                return r.fulfill(status=400,json={"error":"Maximum report range is 366 days."})
            data={"bookingsByStatus":[{"status":"completed","count":2}],"bookingsByService":[{"service":"Fixture service","count":2,"jobValue":400,"commission":40}],"revenueByDay":[{"day":start,"completedBookings":2,"jobValue":400,"commission":40,"providerEarnings":360}],"newUsersByDay":[{"day":start,"customers":2,"providers":1}],"topProviders":[],"topServices":[],"cashMovements":[{"entryType":"commission_received","amount":40,"count":1}],"ledgerByDay":[{"day":start,"commissions":40,"withdrawals":0,"refunds":0,"subscriptions":0}],"period":{"from":start,"to":end}}
        else:data={"entries":[],"logs":[],"tickets":[],"reports":[]}
        r.fulfill(json=data)
    page.route("**/api/**",route)
    page.route_web_socket("**/api/ws/events?*",lambda ws:sockets.append(ws))
    page.on("pageerror",lambda e:errors.append(str(e)))
    page.goto("http://127.0.0.1:4173/reports")
    expect(page.get_by_role("button",name="Notifications",exact=True)).to_be_visible(timeout=15000)
    expect(page.get_by_role("link",name="Verification 2")).to_be_visible(timeout=10000)
    page.get_by_role("button",name="Notifications",exact=True).click()
    expect(page.get_by_text("No notifications yet")).to_be_visible()
    page.wait_for_timeout(1000); assert len(sockets)==1,sockets
    notices.append({"id":"fixture-new","title":"New fixture booking","message":"Isolated browser test only","type":"booking","link":"/admin/bookings","isRead":False,"createdAt":datetime.now(timezone.utc).isoformat()})
    counts["unreadNotifications"]=1; counts["pendingVerifications"]=4
    sockets[0].send(json.dumps({"event":"notification:new","payload":{"notificationId":"fixture-new"}}))
    expect(page.get_by_role("button",name="Notifications, 1 unread")).to_be_visible(timeout=15000)
    expect(page.get_by_text("New fixture booking")).to_be_visible()
    expect(page.get_by_role("link",name="Verification 4")).to_be_visible(timeout=10000)
    page.wait_for_timeout(500)
    assert page.evaluate("window.__chimes")==1,page.evaluate("window.__chimes")
    sockets[0].send(json.dumps({"event":"notification:new","payload":{"notificationId":"fixture-new"}}))
    page.wait_for_timeout(1500); assert page.evaluate("window.__chimes")==1
    page.get_by_role("button",name="All read").click()
    expect(page.get_by_role("button",name="Notifications",exact=True)).to_be_visible(timeout=10000)
    page.get_by_role("button",name="Notifications",exact=True).click()
    page.get_by_role("button",name="2 years",exact=True).click()
    page.get_by_text("Multi-year totals and monthly trends are complete.",exact=False).wait_for(timeout=20000)
    page.get_by_role("tab",name="Finance & cash flow").click()
    expect(page.get_by_role("heading",name="Cash Movements",exact=True)).to_be_visible(timeout=15000)
    assert len([r for r in requests if r[1]=="/api/admin/reports"])>=4,requests
    # Explicitly restricted admin: frontend must not render or fetch finance.
    fixture.update({"adminRole":"custom","adminPermissions":["dashboard.read","notifications.read","verification.read"]})
    page.goto("http://127.0.0.1:4173/refunds")
    expect(page.get_by_role("heading",name="Access Restricted")).to_be_visible(timeout=15000)
    expect(page.get_by_role("link",name="Verification 4")).to_be_visible(timeout=10000)
    assert page.get_by_role("link",name="Refunds",exact=False).count()==0
    assert not any(path=="/api/admin/refunds" for method,path in requests)
    # Reports permission grants aggregates, not named users or money.
    fixture.update({"adminRole":"custom","adminPermissions":["dashboard.read","reports.read"]})
    page.goto("http://127.0.0.1:4173/reports")
    expect(page.get_by_role("heading",name="Booking cohort outcomes")).to_be_visible(timeout=15000)
    expect(page.get_by_role("heading",name="Completed Jobs Over Time")).to_be_visible()
    assert page.get_by_role("tab",name="Finance & cash flow").count()==0
    assert page.get_by_role("tab",name="Provider performance").count()==0
    assert page.get_by_role("heading",name="Top Providers by Jobs").count()==0
    assert page.get_by_text("Platform Commission",exact=True).count()==0
    page.get_by_role("tab",name="Bookings & services").click()
    expect(page.get_by_role("heading",name="Completed Jobs by Period")).to_be_visible()
    assert page.get_by_role("columnheader",name="Commission",exact=True).count()==0
    assert not errors,errors
    print("PASS: realtime notice, one chime, duplicate suppression, sidebar refresh, read-all, two-year legacy API fallback, finance view, restricted report columns and categories; no uncaught browser errors.")
    browser.close()
