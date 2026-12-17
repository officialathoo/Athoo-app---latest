import { resolveFileDestination } from "../../admin-panel/src/lib/api.ts";
import { escapeHtml, parsePlainText } from "../src/lib/contentSecurity.ts";
import { boundedWholeAmount } from "../src/domain/bookingAmounts.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canReadStorageKey, isCanonicalStorageKey, validateOwnedUploadObjectPaths, isPublicStorageKey, safeUploadName, uploadScopeForName, userUploadKey, validateUploadPolicy } from "../src/lib/storageSecurity.ts";

test("sensitive uploads are placed in private owner namespaces", () => {
  assert.equal(uploadScopeForName("cnic-front.jpg"), "private");
  assert.equal(uploadScopeForName("chat-photo.jpg"), "shared");
  const key = userUploadKey("user-1", "CNIC Front.jpg", "id-1", new Date("2026-07-10T00:00:00Z"));
  assert.match(key, /^uploads\/private\/user-1\/2026-07-10\/id-1-/);
  assert.equal(canReadStorageKey(key, { userId: "user-1", role: "provider" }), true);
  assert.equal(canReadStorageKey(key, { userId: "user-2", role: "provider" }), false);
  assert.equal(canReadStorageKey(key, { userId: "admin-1", role: "admin" }), true);
});

test("upload policy requires MIME, size, and matching safe extension", () => {
  assert.equal(validateUploadPolicy({ name: "photo.jpg", size: 1024, contentType: "image/jpeg" }), null);
  assert.match(validateUploadPolicy({ name: "photo.exe", size: 1024, contentType: "image/jpeg" }) || "", /extension|executable|active-content/i);
  assert.match(validateUploadPolicy({ name: "photo.jpg", size: 0, contentType: "image/jpeg" }) || "", /positive/i);
  assert.match(validateUploadPolicy({ name: "photo.jpg", size: 1024 }) || "", /contentType/i);
  assert.equal(safeUploadName("../../CNIC front?.jpg"), "CNIC-front-.jpg");
});

test("public storage route cannot expose private object prefixes", () => {
  assert.equal(isPublicStorageKey("public/logo.png"), true);
  assert.equal(isPublicStorageKey("uploads/private/user-1/cnic.jpg"), false);
  const source = readFileSync(new URL("../src/routes/storage.ts", import.meta.url), "utf8");
  assert.match(source, /isPublicStorageKey/);
});

test("storage routes verify active sessions and enforce private ownership", () => {
  const source = readFileSync(new URL("../src/routes/storage.ts", import.meta.url), "utf8");
  assert.match(source, /verifyActiveAccessToken/);
  assert.match(source, /canReadStoredUploadObject/);
  assert.match(source, /Invalid upload destination/);
});

test("production CORS is allowlist-based and upload URL requests are rate limited", () => {
  const source = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
  assert.match(source, /CORS origin denied/);
  assert.match(source, /UPLOAD_URL_RATE_LIMIT_MAX/);
  assert.match(source, /X-Request-Id/);
  assert.match(source, /no-referrer/);
});


test("text and whole amounts reject coercion and preserve legitimate Unicode and punctuation", () => {
  const options = { min: 1, max: 80, multiline: true };
  assert.equal(parsePlainText("  کام کی تفصیل\nA&B < 3 🙂  ", options), "کام کی تفصیل\nA&B < 3 🙂");
  assert.equal(parsePlainText("line one\nline two", { min: 1, max: 80 }), null);
  assert.equal(parsePlainText("contains\0control", options), null);
  assert.equal(parsePlainText(["first", "second"], options), null);
  assert.equal(parsePlainText({}, options), null);
  assert.equal(escapeHtml("A&B < 3"), "A&amp;B &lt; 3");
  const amount = { min: 1, max: 1000 };
  for (const invalid of [true, [500], "1e2", "10.1", 500.5, Infinity, 1001]) {
    assert.equal(boundedWholeAmount(invalid, amount), null);
  }
  assert.equal(boundedWholeAmount("500", amount), 500);
});

test("upload validation requires integral bytes, supported MIME and canonical object references", (t) => {
  assert.notEqual(validateUploadPolicy({ name: "photo.jpg", contentType: "image/jpeg", size: 1.5 }), null);
  assert.notEqual(validateUploadPolicy({ name: "folder/photo.jpg", contentType: "image/jpeg", size: 512 }), null);
  const restoreMime = process.env.ALLOWED_UPLOAD_MIME_TYPES;
  const restorePaths = process.env.PUBLIC_OBJECT_SEARCH_PATHS;
  t.after(() => {
    if (restoreMime === undefined) delete process.env.ALLOWED_UPLOAD_MIME_TYPES;
    else process.env.ALLOWED_UPLOAD_MIME_TYPES = restoreMime;
    if (restorePaths === undefined) delete process.env.PUBLIC_OBJECT_SEARCH_PATHS;
    else process.env.PUBLIC_OBJECT_SEARCH_PATHS = restorePaths;
  });
  process.env.ALLOWED_UPLOAD_MIME_TYPES = "image/jpeg,text/plain";
  assert.notEqual(validateUploadPolicy({ name: "note.txt", contentType: "text/plain", size: 512 }), null);
  process.env.PUBLIC_OBJECT_SEARCH_PATHS = "public,uploads";
  assert.equal(isPublicStorageKey("uploads/shared/user1/photo.jpg"), false);
  assert.equal(isPublicStorageKey("public/logo.png"), true);
  assert.equal(isCanonicalStorageKey("public//logo.png"), false);
  assert.equal(isCanonicalStorageKey("public/./logo.png"), false);
  assert.equal(validateOwnedUploadObjectPaths("photo.jpg", "user1").ok, false);
  assert.equal(validateOwnedUploadObjectPaths([null], "user1").ok, false);
  assert.deepEqual(validateOwnedUploadObjectPaths(["uploads/shared/user1/photo.jpg"], "user1"), {
    ok: true, paths: ["/objects/uploads/shared/user1/photo.jpg"],
  });
});

test("admin file authorization is limited to the configured storage API", () => {
  const base = "https://api.example.test";
  assert.deepEqual(resolveFileDestination("/objects/uploads/private/owner/doc.png", base), {
    url: "https://api.example.test/api/storage/objects/uploads/private/owner/doc.png", authenticated: true,
  });
  assert.deepEqual(resolveFileDestination("https://media.example.test/document.png", base), {
    url: "https://media.example.test/document.png", authenticated: false,
  });
  assert.equal(resolveFileDestination("https://api.example.test/help", base).authenticated, false);
  assert.throws(() => resolveFileDestination("http://media.example.test/document.png", base));
});
