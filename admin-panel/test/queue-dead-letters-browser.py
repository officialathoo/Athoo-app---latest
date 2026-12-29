from playwright.sync_api import sync_playwright, expect
from urllib.parse import urlparse, parse_qs
from datetime import datetime, timezone
import os

# Loopback-only browser fixture. No real queue, credentials or provider effects.
base = "http://127.0.0.1:4173"
endpoint = "/api/admin/settings/integrations/queue/dead-letters"
fixture = {"id":"fixture-admin","name":"Fixture Master","role":"admin","adminRole":"super_admin","adminPermissions":[]}
jobs = [{"id":f"00000000-0000-4000-8000-{i:012d}","name":"expo_push_receipts" if i in (0,1,2) else "send_notification",
         "attempts":3,"maxAttempts":3,"failedAt":datetime.now(timezone.utc).isoformat(),"canReplay":i in (0,1,2),
         "payload":"private-fixture-secret","lastError":"private-fixture-error"} for i in range(26)]
reads, posts, errors, settings_writes = [], [], [], []
mode = {"read":200,"replay":200}
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("CHROME_PATH") or None, headless=True, args=["--no-sandbox"])
    page = browser.new_page(viewport={"width":1440,"height":960})
    page.add_init_script("""localStorage.setItem('athoo_admin_api',location.origin); sessionStorage.setItem('athoo_admin_token','fixture-token'); sessionStorage.setItem('athoo_admin_refresh_token','fixture-refresh');""")
    def route(r):
        u = urlparse(r.request.url)
        path = u.path
        if path == "/api/admin/me": data = {"admin":fixture}
        elif path == "/api/admin/settings":
            if r.request.method != "GET": settings_writes.append(r.request.method)
            data = {"settings":{"platformName":"Athoo","commissionRate":10,"defaultCommissionLimit":1000}}
        elif path in ("/api/admin/settings/maps/status","/api/admin/settings/integrations/status"):
            return r.fulfill(status=404,json={"error":"Unavailable in fixture"})
        elif path == endpoint:
            q = parse_qs(u.query)
            limit, offset = int(q["limit"][0]), int(q["offset"][0])
            reads.append((limit,offset))
            assert limit == 25
            if mode["read"] != 200: return r.fulfill(status=mode["read"],json={"error":"private-fixture-error"})
            data = {"jobs":jobs[offset:offset+limit],"limit":limit,"offset":offset}
        elif path.startswith(endpoint+"/") and path.endswith("/replay"):
            assert r.request.method == "POST"
            job_id = path.split("/")[-2]
            posts.append((job_id,r.request.post_data_json))
            if mode["replay"] != 200: return r.fulfill(status=mode["replay"],json={"error":"private-fixture-error"})
            jobs[:] = [j for j in jobs if j["id"] != job_id]
            data = {"ok":True,"status":"pending"}
        elif path == "/api/admin/sidebar-counts": data = {"counts":{}}
        elif path == "/api/admin/notifications": data = {"notifications":[],"unreadCount":0}
        elif path == "/api/auth/purpose-token": data = {"token":"fixture-purpose"}
        else: data = {}
        r.fulfill(json=data)
    page.route("**/api/**", route)
    page.route_web_socket("**/api/ws/events?*", lambda ws: None)
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(base+"/settings")
    region = page.get_by_role("region",name="Failed background jobs")
    inspect = region.get_by_role("button",name="Inspect failed jobs")
    expect(inspect).to_be_visible(timeout=15000)
    assert not reads and not posts
    inspect.click()
    expect(region.get_by_text("Page 1",exact=True)).to_be_visible()
    assert reads == [(25,0)]
    assert region.get_by_text("private-fixture-secret").count()==0
    assert region.get_by_text("private-fixture-error").count()==0
    expect(region.get_by_text("Manual reconciliation").first).to_be_visible()
    region.get_by_role("button",name="Next",exact=True).click()
    expect(region.get_by_text("Page 2",exact=True)).to_be_visible()
    expect(region.get_by_role("button",name="Next",exact=True)).to_be_disabled()
    region.get_by_role("button",name="Previous",exact=True).click()
    expect(region.get_by_text("Page 1",exact=True)).to_be_visible()
    region.get_by_role("button",name="Review replay").first.click()
    confirm = region.get_by_role("button",name="Confirm receipt replay")
    expect(confirm).to_be_disabled()
    region.get_by_role("combobox",name="Replay reason").select_option("receipt_check_retry")
    region.get_by_role("button",name="Cancel",exact=True).click()
    assert not posts
    region.get_by_role("button",name="Review replay").first.click()
    region.get_by_role("combobox",name="Replay reason").select_option("provider_recovered")
    # Two synchronous clicks, before React has repainted the disabled state.
    confirm.evaluate("(button) => { button.click(); button.click(); }")
    expect(region.get_by_text("Receipt check queued. No notification was resent.")).to_be_visible()
    expect(region.get_by_text(jobs[0]["id"],exact=True)).to_be_visible()
    assert len(posts)==1 and posts[0][1]=={"confirm":True,"reason":"provider_recovered"},posts
    mode["replay"]=409
    region.get_by_role("button",name="Review replay").first.click()
    region.get_by_role("combobox",name="Replay reason").select_option("receipt_check_retry")
    confirm.click()
    expect(region.get_by_role("alert")).to_contain_text("no longer eligible")
    assert len(posts)==2
    region.get_by_role("button",name="Refresh failed jobs").click()
    expect(region.get_by_text("Page 1",exact=True)).to_be_visible()
    mode["replay"]=503
    region.get_by_role("button",name="Review replay").first.click()
    region.get_by_role("combobox",name="Replay reason").select_option("receipt_check_retry")
    confirm.click()
    expect(region.get_by_role("alert")).to_contain_text("could not be confirmed")
    assert len(posts)==3
    mode["read"]=403
    region.get_by_role("button",name="Refresh failed jobs").click()
    expect(region.get_by_role("alert")).to_contain_text("no longer have permission")
    mode["read"]=503
    region.get_by_role("button",name="Refresh failed jobs").click()
    expect(region.get_by_role("alert")).to_contain_text("could not be loaded")
    mode["read"]=404
    region.get_by_role("button",name="Refresh failed jobs").click()
    expect(region.get_by_role("alert")).to_contain_text("when the API is updated")
    mode["read"]=200
    fixture.update({"adminRole":"technical","adminPermissions":[]})
    page.reload()
    expect(inspect).to_be_visible(timeout=15000)
    inspect.click()
    expect(region.get_by_text("Master access required").first).to_be_visible()
    assert region.get_by_role("button",name="Review replay").count()==0
    fixture.update({"adminRole":"custom","adminPermissions":["settings.read"]})
    page.reload()
    expect(inspect).to_be_visible(timeout=15000)
    inspect.click()
    expect(region.get_by_text("Master access required").first).to_be_visible()
    assert region.get_by_role("button",name="Review replay").count()==0
    jobs.clear()
    region.get_by_role("button",name="Refresh failed jobs").click()
    expect(region.get_by_text("No failed jobs found.")).to_be_visible()
    fixture.update({"adminRole":"custom","adminPermissions":["dashboard.read"]})
    page.reload()
    expect(page.get_by_role("heading",name="Access Restricted")).to_be_visible(timeout=15000)
    assert region.count()==0
    assert len(posts)==3 and not settings_writes and not errors, (posts,settings_writes,errors)
    print("PASS: lazy inspection, pagination, redacted rendering, cancel, duplicate click protection, replay confirmation, 409/503/403/404 handling, role restrictions, empty state; no settings mutations or uncaught browser errors.")
    browser.close()
