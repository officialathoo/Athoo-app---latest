from playwright.sync_api import sync_playwright, expect
from urllib.parse import urlparse, parse_qs
import os

base="http://127.0.0.1:4173"
endpoint="/api/admin/payments/reconciliation"
fixture={"id":"finance-fixture","name":"Fixture finance reader","role":"admin","adminRole":"custom","adminPermissions":["finance.read"]}
totals={k:0 for k in ("completedJobValue","commissionEarned","providerEarnings","completedBookings","commissionReceived","withdrawalsPaid","refundsPaid","promoReimbursementsPaid","subscriptionRevenue","pendingCommissionDues","blockedProviders")}
queues={k:0 for k in ("pendingCommissionProofs","pendingWithdrawals","approvedWithdrawals","pendingRefunds","approvedRefunds")}
summary={"settings":{"commissionRate":10,"defaultCommissionLimit":5000},"providerDues":[],"totals":totals,"queues":queues,"recentLedger":[]}
result={"window":{"from":"2025-11-20T00:00:00.000Z","until":"2025-11-21T00:00:00.000Z"},"rows":[{"kind":"commission_payment","examined":3,"missing":1,"unexpected":1,"mismatched":1}],
"ledgerRows":[{"kind":"manual_commission_payment","examined":2,"orphaned":0,"unexpected":0,"mismatched":0,"standalone":2,"missingAudit":2}],
"cashProjection":{"kind":"recorded_cash_projection","currency":"PKR","unit":"rupee","entries":2,"excludedEntries":0,"debitTotal":"9007199254740993","creditTotal":"9007199254740993","accounts":[{"account":"recorded_cash","debit":"9007199254740993","credit":"0"},{"account":"commission_clearing","debit":"0","credit":"9007199254740993"}]}}
mode={"value":"ok"}
reads, writes, errors=[],[],[]
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.environ.get("CHROME_PATH") or None,headless=True,args=["--no-sandbox"])
    page=browser.new_page(viewport={"width":1440,"height":960})
    page.add_init_script("localStorage.setItem('athoo_admin_api', location.origin); sessionStorage.setItem('athoo_admin_token','fixture-token'); sessionStorage.setItem('athoo_admin_refresh_token','fixture-refresh');")
    def route(r):
        path=urlparse(r.request.url).path
        if r.request.method!="GET":
            writes.append(path)
        if path=="/api/admin/me": data={"admin":fixture}
        elif path=="/api/admin/finance/summary": data=summary
        elif path=="/api/admin/promo-reimbursements": data={"reimbursements":[],"hasNext":False}
        elif path==endpoint:
            assert r.request.method=="GET"
            assert r.request.headers.get("authorization")=="Bearer fixture-token"
            assert r.request.headers.get("x-athoo-device-id")
            reads.append(parse_qs(urlparse(r.request.url).query))
            if mode["value"]=="error": return r.fulfill(status=503,json={"error":"Fixture reconciliation unavailable"})
            data=result if mode["value"]=="ok" else {k:v for k,v in result.items() if k in ("window","rows")}
        elif path=="/api/admin/sidebar-counts": data={"counts":{}}
        elif path=="/api/admin/notifications": data={"notifications":[],"unreadCount":0}
        else: data={}
        r.fulfill(json=data)
    page.route("**/api/**",route)
    page.route_web_socket("**/api/ws/events?*",lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)))
    page.goto(base+"/finance")
    expect(page.get_by_role("heading",name="Financial reconciliation")).to_be_visible(timeout=15000)
    assert not reads
    page.get_by_label("From date").fill("2025-11-20")
    page.get_by_label("To date").fill("2025-12-31")
    page.get_by_role("button",name="Run reconciliation").click()
    expect(page.get_by_text("Choose a date range of up to 31 days.")).to_be_visible()
    assert not reads
    page.get_by_label("To date").fill("2025-11-20")
    page.get_by_role("button",name="Run reconciliation").click()
    expect(page.get_by_role("heading",name="Ledger-occurrence-date check")).to_be_visible()
    expect(page.get_by_text("Review required:",exact=False)).to_be_visible()
    expect(page.get_by_role("heading",name="Recorded cash-flow projection")).to_be_visible()
    expect(page.get_by_text("Rs. 9,007,199,254,740,993",exact=True)).to_have_count(4)
    assert reads[-1]=={"from":["2025-11-20"],"to":["2025-11-20"]}
    mode["value"]="error"
    page.get_by_role("button",name="Run reconciliation").click()
    expect(page.get_by_role("alert")).to_contain_text("Fixture reconciliation unavailable")
    expect(page.get_by_role("heading",name="Recorded cash-flow projection")).to_have_count(0)
    mode["value"]="ok"
    page.get_by_role("button",name="Retry",exact=True).click()
    expect(page.get_by_role("heading",name="Recorded cash-flow projection")).to_be_visible()
    mode["value"]="legacy"
    page.get_by_role("button",name="Run reconciliation").click()
    expect(page.get_by_text("Ledger-side checks are unavailable on this backend version.")).to_be_visible()
    page.set_viewport_size({"width":390,"height":844})
    expect(page.get_by_role("heading",name="Financial reconciliation")).to_be_visible()
    assert not writes and not errors, (writes,errors)
    print("PASS: lazy permissioned finance reconciliation, date bounds, exact integer display, read-only requests, retry, old API fallback and mobile viewport; no uncaught errors.")
    browser.close()
