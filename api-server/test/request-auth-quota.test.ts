import assert from "node:assert/strict";
import test from "node:test";
import { createRequestTokenReader, signedAuthQuotaKey } from "../src/lib/requestAuthQuota.ts";
import { createJwtCodec } from "../src/lib/jwtCodec.ts";

const secret = "test-only-credential-for-auth-quota";
const codec = createJwtCodec({ secret, issuer: "test", audience: "test" });
function encoded(id: string, sessionId: string, tokenType = "access") {
  return codec.sign({ userId: id, role: "customer", tokenType, sessionId } as Parameters<typeof codec.sign>[0], "15m");
}
test("refresh and device changes cannot bypass verified account quotas", () => {
  let verifications = 0;
  const read = createRequestTokenReader(token => { verifications++; return codec.verify(token); });
  const req = { headers: { authorization: "Bearer " + encoded("account-a", "session-1") } };
  const first = read(req);
  assert.equal(first?.userId, "account-a");
  assert.equal(read(req), first);
  assert.equal(verifications, 1);
  const key = signedAuthQuotaKey("refund", first, "1.2.3.4", secret);
  req.headers.authorization = "Bearer " + encoded("account-a", "session-2");
  const refresh = read(req);
  assert.equal(verifications, 2);
  assert.equal(signedAuthQuotaKey("refund", refresh, "5.6.7.8", secret), key);
  assert.equal(signedAuthQuotaKey("refund", codec.verify(encoded("account-a", "session-2", "purpose")), "9.10.11.12", secret), key);
  assert.notEqual(signedAuthQuotaKey("upload", first, "1.2.3.4", secret), key);
  assert.notEqual(signedAuthQuotaKey("refund", codec.verify(encoded("account-b", "session-1")), "1.2.3.4", secret), key);
  assert.ok(!key.includes("account-a"));
  assert.equal(read({ headers: { authorization: req.headers.authorization } })?.userId, "account-a");
  assert.equal(verifications, 3);
});
test("forged/invalid bearer tokens cannot charge a victim account or create arbitrary quota keys", () => {
  const read = createRequestTokenReader(codec.verify);
  const forged = createJwtCodec({ secret: "attacker-key", issuer: "test", audience: "test" }).sign({ userId: "victim", role: "admin", tokenType: "access" }, "15m");
  const get = (token: string) => signedAuthQuotaKey("auth-token", read({ headers: { authorization: "Bearer " + token } }), "1.2.3.4", secret);
  assert.equal(get(forged), get("random-1"));
  assert.equal(get("random-1"), get("random-2"));
  assert.notEqual(get(forged), get(encoded("victim", "valid")));
  assert.notEqual(signedAuthQuotaKey("auth-token", null, "5.6.7.8", secret), get(forged));
});
