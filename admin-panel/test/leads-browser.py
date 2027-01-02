from playwright.sync_api import sync_playwright, expect
from urllib.parse import urlparse, parse_qs
import os

base = "http://127.0.0.1:4173"
endpoint = "/api/admin/leads"
fixture = {"id":"fixture-admin","name":"Fixture Master","role":"admin","adminRole":"super_admin","adminPermissions":[]}
def lead(i, name=None):
    return {"id":f"fixture-lead-{i}", "type":"customer", "name":name or f"Synthetic lead {i:03}", "phone":"03000000000",
            "email":"test@example.invalid", "message":"Synthetic inquiry", "service":None,"city":"Islamabad","source":"website",
            "status":"new","contactedAt":None,"notes":None,"isDuplicate":False,"createdAt":"2026-12-01T12:00:00Z"}
rows = [lead(i) for i in range(65)]
old = lead(900,"Older notification target")
reads, writes, exports, details, errors = [], [], [], [], []
mode = {"read":200}
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("CHROME_PATH") or None, headless=True, args=["--no-sandbox"])
    page = browser.new_page(viewport={"width":1440,"height":960}, accept_downloads=True)
    page.add_init_script("""localStorage.setItem('athoo_admin_api',location.origin); sessionStorage.setItem('athoo_admin_token','fixture-token'); sessionStorage.setItem('athoo_admin_refresh_token','fixture-refresh');""")
    def route(r):
        u=urlparse(r.request.url); path=u.path; q=parse_qs(u.query)
        if path=="/api/admin/me": data={"admin":fixture}
        elif path==endpoint:
            assert r.request.method=="GET"
            limit,offset=int(q["limit"][0]),int(q["offset"][0])
            assert limit==30
            reads.append((limit,offset,q))
            if mode["read"]!=200: return r.fulfill(status=mode["read"],json={"error":"Fixture leads API unavailable"})
            filtered = [x for x in rows if q.get("search",[""])[0].lower() in x["name"].lower()]
            data={"leads":filtered[offset:offset+limit],"total":len(filtered),"counts":{"new":65,"contacted":0,"converted":0,"duplicates":1},"limit":limit,"offset":offset}
        elif path==endpoint+"/export":
            assert r.request.headers.get("authorization")=="Bearer fixture-token"
            assert r.request.headers.get("x-athoo-device-id")
            exports.append(q)
            return r.fulfill(status=200,content_type="text/csv",body="Name,Status\nSynthetic lead,new")
        elif path==endpoint+"/"+old["id"]:
            details.append(old["id"]); data={"lead":old}
        elif path.startswith(endpoint+"/") and path.endswith("/notes"):
            assert r.request.method=="PATCH"
            writes.append(r.request.post_data_json); old["notes"]=r.request.post_data_json["notes"]
            data={"lead":old}
        elif path=="/api/admin/sidebar-counts": data={"counts":{}}
        elif path=="/api/admin/notifications": data={"notifications":[],"unreadCount":0}
        elif path=="/api/auth/purpose-token": data={"token":"fixture-purpose"}
        else: data={}
        r.fulfill(json=data)
    page.route("**/api/**",route)
    page.route_web_socket("**/api/ws/events?*",lambda ws: None)
    page.on("pageerror",lambda e:errors.append(str(e)))
    page.goto(base+"/leads")
    expect(page.get_by_role("heading",name="Leads & Waitlist")).to_be_visible(timeout=15000)
    expect(page.get_by_text("Page 1 of 3",exact=True)).to_be_visible()
    expect(page.get_by_text("Synthetic lead 000",exact=True)).to_be_visible()
    expect(page.get_by_text("65 leads",exact=True)).to_be_visible()
    page.get_by_role("button",name="Next page").click()
    expect(page.get_by_text("Page 2 of 3",exact=True)).to_be_visible()
    expect(page.get_by_text("Synthetic lead 030",exact=True)).to_be_visible()
    assert reads[-1][1]==30
    search=page.get_by_placeholder("Search name, phone, email…")
    search.fill("064")
    expect(page.get_by_text("Synthetic lead 064",exact=True)).to_be_visible()
    expect(page.get_by_text("1 leads",exact=True)).to_be_visible()
    assert reads[-1][1]==0 and reads[-1][2]["search"]==["064"]
    page.get_by_label("From date").fill("2026-01-01")
    page.get_by_label("To date").fill("2026-12-31")
    page.wait_for_function("document.body.innerText.includes('Synthetic lead 064')")
    # Export carries the same server filters and the normal authenticated device context.
    with page.expect_download() as dl:
        page.get_by_role("button",name="Export filtered CSV").click()
    assert dl.value.suggested_filename.startswith("athoo-leads-")
    assert exports[-1]["search"]==["064"] and exports[-1]["from"]==["2026-01-01"] and exports[-1]["to"]==["2026-12-31"]
    mode["read"]=503
    page.get_by_role("button",name="Refresh leads").click()
    expect(page.get_by_role("alert")).to_contain_text("Fixture leads API unavailable")
    mode["read"]=200
    page.get_by_role("button",name="Retry",exact=True).click()
    expect(page.get_by_text("Synthetic lead 064",exact=True)).to_be_visible()
    page.goto(base+"/leads?focus="+old["id"])
    expect(page.get_by_role("heading",name="Older notification target")).to_be_visible()
    assert details==[old["id"]]
    page.get_by_placeholder("Add internal notes about this lead…").fill("Fixture saved notes")
    page.get_by_role("button",name="Save Notes").evaluate("(button)=>{button.click();button.click()}")
    expect(page.get_by_text("Notes saved",exact=True)).to_be_visible()
    assert writes==[{"notes":"Fixture saved notes"}],writes
    assert not errors, errors
    print("PASS: server pagination, debounced search, date-filtered authenticated CSV, retry, direct older-lead notification link, duplicate note-click protection; no uncaught errors.")
    browser.close()
