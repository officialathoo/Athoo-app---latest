import assert from "node:assert/strict";
import { test } from "node:test";
import { createQrSvgDataUri } from "../src/lib/invoiceVerification.ts";
import { inlineInvoiceQr } from "../../athoo-app/utils/invoiceQr.ts";
import { normalizeStoredMediaPath } from "../../athoo-app/services/storedMediaPath.ts";

test("invoice PDF inlines the same QR geometry issued by the server", () => {
  const uri = createQrSvgDataUri("https://athoo.example/api/invoices/verify/ATH-000001?token=fixture");
  const source = Buffer.from(uri.split(",")[1], "base64").toString("utf8");
  const inline = inlineInvoiceQr(uri);
  assert.match(inline, /^<svg /);
  assert.equal(inline.match(/<path d="([^"]+)"/)?.[1], source.match(/<path d="([^"]+)"/)?.[1]);
  assert.equal(inline.match(/viewBox="([^"]+)"/)?.[1], source.match(/viewBox="([^"]+)"/)?.[1]);
});

test("invoice PDF rejects an SVG outside the server QR format", () => {
  const uri = createQrSvgDataUri("https://athoo.example/invoice");
  const svg = Buffer.from(uri.split(",")[1], "base64").toString("utf8");
  const modified = svg.replace("<path ", '<path onload="unexpected()" ');
  assert.equal(inlineInvoiceQr(`data:image/svg+xml;base64,${Buffer.from(modified).toString("base64")}`), "");
  assert.equal(inlineInvoiceQr("https://athoo.example/image.svg"), "");
  assert.equal(inlineInvoiceQr("data:image/svg+xml;base64,%%%%"), "");
});

test("legacy image keys resolve to the same protected object reference", () => {
  const key = "uploads/shared/example/avatar.png";
  assert.equal(normalizeStoredMediaPath(key), `/objects/${key}`);
  assert.equal(normalizeStoredMediaPath(`objects/${key}`), `/objects/${key}`);
  assert.equal(normalizeStoredMediaPath(` /objects/${key} `), `/objects/${key}`);
  assert.equal(normalizeStoredMediaPath("https://example.test/avatar.png"), "https://example.test/avatar.png");
  assert.equal(normalizeStoredMediaPath(null), "");
});

test("payment account fields reject external destinations and preserve ordinary bank details", async () => {
  const { paymentAccountTextFields } = await import("../src/domain/paymentAccountFields.ts");
  const ordinary = {
    label: "Bank transfer", accountTitle: "Athoo Services", accountNumber: "0000 1234",
    iban: "PK00 BANK 0000 1234", instructions: "Share receipt after transfer.\nInclude your reference.",
  };
  assert.deepEqual(paymentAccountTextFields(ordinary, true), { values: ordinary });
  assert.deepEqual(paymentAccountTextFields({ accountNumber: "https://example.test" }, false), { invalid: "accountNumber" });
  assert.deepEqual(paymentAccountTextFields({ instructions: "Open suspicious.onion" }, false), { invalid: "instructions" });
  assert.deepEqual(paymentAccountTextFields({ ...ordinary, label: ["bank"] }, true), { invalid: "label" });
});
