const SVG_PREFIX = "data:image/svg+xml;base64,";
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const GENERATED_QR = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="(\d{2,4})" height="\1" viewBox="0 0 \1 \1" role="img" aria-label="Athoo invoice verification QR code"><rect width="100%" height="100%" fill="#fff"\/><path d="([0-9M hvz-]+)" fill="#0F172A"\/><\/svg>$/;

function decodeAsciiBase64(encoded: string): string {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) return "";
  let result = "";
  let bits = 0;
  let buffer = 0;
  for (const character of encoded) {
    if (character === "=") break;
    buffer = (buffer << 6) | BASE64.indexOf(character);
    bits += 6;
    if (bits < 8) continue;
    bits -= 8;
    result += String.fromCharCode((buffer >> bits) & 255);
  }
  return result;
}

/** Embed only the server's plain QR geometry, never arbitrary SVG markup. */
export function inlineInvoiceQr(value: string | null | undefined): string {
  if (!value?.startsWith(SVG_PREFIX) || value.length > 160_000) return "";
  try {
    const [, size, modules] = GENERATED_QR.exec(decodeAsciiBase64(value.slice(SVG_PREFIX.length))) ?? [];
    if (!size || !modules) return "";
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" role="img" aria-label="Invoice verification QR" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${modules}" fill="#000"/></svg>`;
  } catch {
    return "";
  }
}
