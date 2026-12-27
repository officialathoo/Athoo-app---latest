import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import jwt from "jsonwebtoken";
import { createJwtCodec } from "../src/lib/jwtCodec.ts";

const common = { secret: "test-only-secret-which-is-long-enough", issuer: "test-api", audience: "test-clients" };
const access = { userId: "test-user", role: "customer", tokenType: "access" };
const purpose = { ...access, tokenType: "purpose", purpose: "marketing_unsubscribe" };
function key(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { kid, privatePem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(), jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" } };
}

test("access tokens can use ES256 while existing purpose tokens keep HS256", () => {
  const a = key("first");
  const original = createJwtCodec(common);
  const upgraded = createJwtCodec({ ...common, accessAlgorithm: "ES256", signingKid: a.kid, signingPrivateKey: a.privatePem });
  const token = upgraded.sign(access, "15m");
  assert.equal(jwt.decode(token, { complete: true })?.header.alg, "ES256");
  assert.equal(upgraded.verify(token)?.userId, access.userId);
  assert.equal(upgraded.verify(original.sign(access, "15m"))?.tokenType, "access");
  assert.equal(upgraded.verify(original.sign(purpose, "365d"))?.tokenType, "purpose");
  assert.equal(jwt.decode(upgraded.sign(purpose, "365d"), { complete: true })?.header.alg, "HS256");
  assert.equal(upgraded.jwks().keys.length, 1);
  assert.equal("d" in upgraded.jwks().keys[0]!, false);
});

test("rotation preloads overlapping public keys and retires legacy access only", () => {
  const a = key("first"), b = key("second");
  const issuerA = createJwtCodec({ ...common, accessAlgorithm: "ES256", signingKid: a.kid, signingPrivateKey: a.privatePem });
  const issuerB = createJwtCodec({ ...common, accessAlgorithm: "ES256", signingKid: b.kid, signingPrivateKey: b.privatePem, verificationJwks: JSON.stringify({ keys: [a.jwk] }), acceptLegacyAccess: false });
  assert.equal(issuerB.verify(issuerA.sign(access, "15m"))?.userId, access.userId);
  assert.equal(issuerB.verify(issuerB.sign(access, "15m"))?.userId, access.userId);
  assert.equal(issuerB.verify(createJwtCodec(common).sign(access, "15m")), null);
  assert.equal(issuerB.verify(createJwtCodec(common).sign(purpose, "365d"))?.tokenType, "purpose");
  assert.equal(issuerA.verify(issuerB.sign(access, "15m")), null);
  const verifier = createJwtCodec({ ...common, verificationJwks: JSON.stringify({ keys: [a.jwk, b.jwk] }) });
  assert.equal(verifier.verify(issuerB.sign(access, "15m"))?.userId, access.userId);
});

test("rejects expired, wrong-audience, unknown-kid and algorithm-confused access tokens", () => {
  const a = key("first"), b = key("unknown");
  const codec = createJwtCodec({ ...common, accessAlgorithm: "ES256", signingKid: a.kid, signingPrivateKey: a.privatePem, acceptLegacyAccess: false });
  assert.equal(codec.verify(codec.sign(access, "-1s")), null);
  assert.equal(codec.verify(jwt.sign(access, a.privatePem, { algorithm: "ES256", keyid: a.kid, issuer: common.issuer, audience: "wrong", expiresIn: "15m" })), null);
  assert.equal(codec.verify(jwt.sign(access, b.privatePem, { algorithm: "ES256", keyid: b.kid, issuer: common.issuer, audience: common.audience, expiresIn: "15m" })), null);
  assert.equal(codec.verify(jwt.sign(purpose, a.privatePem, { algorithm: "ES256", keyid: a.kid, issuer: common.issuer, audience: common.audience, expiresIn: "15m" })), null);
  assert.equal(codec.verify(jwt.sign(access, common.secret, { algorithm: "HS256", issuer: common.issuer, audience: common.audience, expiresIn: "15m" })), null);
  assert.equal(codec.verify("x".repeat(8193)), null);
  assert.throws(() => createJwtCodec({ ...common, accessAlgorithm: "ES256", signingKid: a.kid, signingPrivateKey: b.privatePem, verificationJwks: JSON.stringify({ keys: [a.jwk] }) }));
  assert.throws(() => createJwtCodec({ ...common, verificationJwks: JSON.stringify({ keys: [{ ...a.jwk, d: "private-material" }] }) }));
});
