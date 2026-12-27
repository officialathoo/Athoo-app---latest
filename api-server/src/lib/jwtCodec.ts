import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import jwt, { type SignOptions, type JwtPayload as RegisteredClaims } from "jsonwebtoken";

type PublicJwk = { kty: "EC"; crv: "P-256"; x: string; y: string; kid: string; alg: "ES256"; use: "sig" };
type TokenClaims = { tokenType?: string; userId: string; role: string };
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const COORDINATE = /^[A-Za-z0-9_-]{43}$/;

/** A local key ring: no per-request key retrieval or trust in a token's key URL. */
export function createJwtCodec(config: {
  secret: string;
  issuer: string;
  audience: string;
  accessAlgorithm?: string;
  acceptLegacyAccess?: boolean;
  signingKid?: string;
  signingPrivateKey?: string;
  verificationJwks?: string;
}) {
  const algorithm = config.accessAlgorithm || "HS256";
  if (algorithm !== "HS256" && algorithm !== "ES256") throw new Error("JWT_ACCESS_SIGNING_ALG must be HS256 or ES256.");
  if (!config.secret) throw new Error("JWT_SECRET is required.");
  const publicKeys = new Map<string, { key: KeyObject; jwk: PublicJwk }>();
  const addKey = (input: unknown) => {
    if (!input || typeof input !== "object") throw new Error("Invalid JWT verification key.");
    const { kty, crv, x, y, kid, alg, use, d } = input as Record<string, unknown>;
    if (kty !== "EC" || crv !== "P-256" || typeof x !== "string" || typeof y !== "string" || !COORDINATE.test(x) || !COORDINATE.test(y)
        || typeof kid !== "string" || !KEY_ID.test(kid) || (alg != null && alg !== "ES256") || (use != null && use !== "sig") || d !== undefined) {
      throw new Error("JWT verification keys must be public P-256 keys with a valid kid.");
    }
    if (publicKeys.has(kid)) throw new Error("Duplicate JWT verification kid.");
    const jwk: PublicJwk = { kty, crv, x, y, kid, alg: "ES256", use: "sig" };
    const key = createPublicKey({ key: jwk, format: "jwk" });
    publicKeys.set(kid, { key, jwk });
  };
  if (config.verificationJwks) {
    if (config.verificationJwks.length > 16_384) throw new Error("JWT_ACCESS_VERIFY_JWKS is too large.");
    const parsed = JSON.parse(config.verificationJwks) as { keys?: unknown[] };
    if (!Array.isArray(parsed.keys) || parsed.keys.length > 8) throw new Error("JWT_ACCESS_VERIFY_JWKS must contain up to eight public keys.");
    for (const key of parsed.keys) addKey(key);
  }

  let signer: KeyObject | undefined;
  const signingKid = config.signingKid;
  if (algorithm === "ES256") {
    if (!signingKid || !KEY_ID.test(signingKid) || !config.signingPrivateKey) throw new Error("ES256 requires a signing kid and private key.");
    signer = createPrivateKey(config.signingPrivateKey);
    if (signer.asymmetricKeyType !== "ec" || signer.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("ES256 signing requires a P-256 private key.");
    const key = createPublicKey(signer);
    const derived = { ...key.export({ format: "jwk" }), kid: signingKid, alg: "ES256", use: "sig" };
    const configured = publicKeys.get(signingKid);
    if (configured && !configured.key.equals(key)) throw new Error("JWT signing key does not match the configured public key.");
    if (!configured) addKey(derived);
  }
  const acceptLegacyAccess = config.acceptLegacyAccess ?? true;
  if (algorithm === "HS256" && !acceptLegacyAccess) throw new Error("HS256 issuance requires legacy access verification.");
  const claims = { issuer: config.issuer, audience: config.audience };

  return {
    sign(payload: TokenClaims, expiresIn: SignOptions["expiresIn"]) {
      if (payload.tokenType === "access" && signer) {
        return jwt.sign(payload, signer, { ...claims, algorithm: "ES256", keyid: signingKid, expiresIn });
      }
      // Existing purpose tokens (including unsubscribe links) keep their old
      // lifetime and algorithm. They cannot be accepted as access tokens.
      return jwt.sign(payload, config.secret, { ...claims, algorithm: "HS256", expiresIn });
    },
    verify(token: string): (RegisteredClaims & TokenClaims) | null {
      if (!token || token.length > 8192) return null;
      try {
        const header = jwt.decode(token, { complete: true })?.header;
        if (!header) return null;
        let result: string | RegisteredClaims;
        if (header.alg === "ES256") {
          if (typeof header.kid !== "string") return null;
          const verifier = publicKeys.get(header.kid);
          if (!verifier) return null;
          result = jwt.verify(token, verifier.key, { ...claims, algorithms: ["ES256"] });
        } else if (header.alg === "HS256") {
          result = jwt.verify(token, config.secret, { ...claims, algorithms: ["HS256"] });
        } else return null;
        if (typeof result === "string" || typeof result.userId !== "string" || !result.userId || typeof result.role !== "string" || !result.role || typeof result.exp !== "number") return null;
        if (header.alg === "ES256" && result.tokenType !== "access") return null;
        if (header.alg === "HS256" && result.tokenType === "access" && !acceptLegacyAccess) return null;
        return result as RegisteredClaims & TokenClaims;
      } catch { return null; }
    },
    jwks() {
      // Constructed only from public coordinates, never from private material.
      return { keys: [...publicKeys.values()].map(({ jwk }) => ({ ...jwk })) };
    },
  };
}
