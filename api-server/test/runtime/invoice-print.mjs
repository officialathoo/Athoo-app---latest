import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "athoo-invoice-print-"));
const previewDir = resolve(process.argv[2] || temp);
mkdirSync(previewDir, { recursive: true });
const require = createRequire(import.meta.url);
const invoiceSource = join(root, "athoo-app/utils/bookingInvoicePdf.ts");
const sourceDependencies = {
  "@/lib/apiError": "exports.apiErrorToMessage = () => ''",
  "@/services/api": "exports.api = {}",
  "@/config/brand": `exports.brandConfig = { displayName: 'Athoo', descriptor: 'Home Services · Pakistan', colors: { primary: '#1a6ee0' } }`,
  "@/config/runtime": `exports.runtimeConfig = { support: { websiteUrl: 'https://athoo.example', email: 'support@athoo.example' } }`,
};
try {
  const bundle = join(temp, "invoice.cjs");
  await build({
    stdin: {
      contents: `export { buildHtml } from ${JSON.stringify(invoiceSource)}; export { createQrSvgDataUri } from ${JSON.stringify(join(root, "api-server/src/lib/invoiceVerification.ts"))};`,
      resolveDir: root,
      loader: "ts",
    },
    outfile: bundle,
    bundle: true,
    platform: "node",
    format: "cjs",
    define: { "import.meta.url": JSON.stringify(import.meta.url) },
    external: ["qrcode-terminal/*"],
    plugins: [{
      name: "invoice-print-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^(@\/|expo-|react-native$|@react-native-async-storage\/)/ }, ({ path }) => {
          if (path === "@/config/invoice") return { path: join(root, "athoo-app/config/invoice.ts") };
          if (path === "@/config/invoiceLogoData") return { path: join(root, "athoo-app/config/invoiceLogoData.ts") };
          return { path, namespace: "fixture" };
        });
        builder.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({
          contents: sourceDependencies[path] ?? "module.exports = {}",
          loader: "js",
        }));
      },
    }],
  });
  // The server QR helper resolves its vendored encoder relative to the compiled module.
  const { buildHtml, createQrSvgDataUri } = require(bundle);
  const url = "https://athoo.example/api/invoices/verify/ATH-000001?token=synthetic-layout-fixture";
  const inv = {
    id: "fixture-booking", invoiceNumber: "ATH-000001", publicId: "ATH-20261218-00123", status: "paid",
    service: "Air conditioner repair", scheduledDate: "2026-12-18", scheduledTime: "11:00 AM",
    customerName: "Sample Customer", providerName: "Sample Provider",
    address: "Example Building, 12 Service Road, Sector G-8, Islamabad",
    createdAt: "2026-12-18T07:00:00Z", ratePerHour: 1200, durationMinutes: 75,
    subtotal: 1500, visitCharge: 300, discountAmount: 150, totalAmount: 1650,
    commissionAmount: 180, providerAmount: 1620,
    verification: { verificationUrl: url, qrCodeDataUri: createQrSvgDataUri(url) },
  };
  for (const role of ["customer", "provider"]) {
    const html = buildHtml(inv, role, {
      platformName: "Athoo", supportEmail: "support@athoo.example", supportPhone: "+92 300 0000000",
      invoiceBusiness: { address: "12 Example Business Road, Islamabad", website: "https://athoo.example",
        instagram: "https://instagram.com/athoo_fixture", facebook: "https://facebook.com/athoo_fixture" },
    });
    assert.match(html, /<svg [^>]*aria-label="Invoice verification QR"/);
    assert.match(html, /Rs\. 1,650/);
    assert.match(html, /12 Example Business Road/);
    assert.match(html, /instagram\.com\/athoo_fixture/);
    assert.doesNotMatch(html, /Compare Offers|Fast.*Reliable|VERIFICATION PENDING/);
    const source = join(temp, `${role}.html`);
    const pdf = join(previewDir, `ATHOO-A4-${role}-preview.pdf`);
    writeFileSync(source, html);
    execFileSync("google-chrome", [
      "--headless", "--no-sandbox", "--no-pdf-header-footer", `--user-data-dir=${join(temp, role)}`,
      `--print-to-pdf=${pdf}`, pathToFileURL(source).href,
    ], { stdio: "pipe", timeout: 40_000 });
    const document = readFileSync(pdf).toString("latin1");
    assert.equal([...document.matchAll(/\/Type\s*\/Page\b/g)].length, 1, `${role} invoice should be one page`);
    const size = /\/MediaBox\s*\[0\s+0\s+([\d.]+)\s+([\d.]+)\]/.exec(document);
    assert.ok(size && Math.abs(Number(size[1]) - 595.28) < 2 && Math.abs(Number(size[2]) - 841.89) < 2, "PDF must be A4");
    console.log(`${role} invoice: one A4 page with signed QR geometry`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
