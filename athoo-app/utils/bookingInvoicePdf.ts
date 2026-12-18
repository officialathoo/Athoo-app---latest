import * as Print from "expo-print";
import * as Sharing from "expo-sharing";
import * as FileSystem from "expo-file-system/legacy";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Alert, Platform } from "react-native";
import { apiErrorToMessage } from "@/lib/apiError";
import { invoiceConfig } from "@/config/invoice";
import { invoiceLogoDataUri } from "@/config/invoiceLogoData";
import { api } from "@/services/api";
import { inlineInvoiceQr } from "./invoiceQr";

export type InvoiceBookingLike = {
  id: string;
  publicId?: string | null;
  invoiceNumber?: string | null;
  service?: string | null;
  serviceLabel?: string | null;
  serviceIcon?: string | null;
  providerName?: string | null;
  customerName?: string | null;
  address?: string | null;
  scheduledDate?: string | null;
  scheduledTime?: string | null;
  createdAt?: string | number | Date | null;
  price?: number | null;
  subtotal?: number | null;
  totalAmount?: number | null;
  visitCharge?: number | null;
  discountAmount?: number | null;
  commissionAmount?: number | null;
  commissionDiscountAmount?: number | null;
  athooPromoSubsidy?: number | null;
  providerAmount?: number | null;
  ratePerHour?: number | null;
  durationMinutes?: number | null;
  jobStartedAt?: string | number | Date | null;
  jobCompletedAt?: string | number | Date | null;
  status?: string | null;
  verification?: {
    verificationUrl?: string | null;
    qrCodeDataUri?: string | null;
  } | null;
};

function fmtDate(d?: string | number | Date | null): string {
  if (!d) return "";
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-PK", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function fallbackInvoiceNo(b: InvoiceBookingLike): string {
  if (b.invoiceNumber) return b.invoiceNumber;
  if (b.publicId) return b.publicId;
  return `INV-${b.id.slice(-8).toUpperCase()}`;
}

function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function money(value: unknown): string {
  const amount = Number(value || 0);
  return `Rs. ${Number.isFinite(amount) ? amount.toLocaleString("en-PK") : "0"}`;
}

async function resolveInvoiceRecord(
  booking: InvoiceBookingLike,
): Promise<InvoiceBookingLike> {
  if (booking.invoiceNumber && booking.verification?.verificationUrl && inlineInvoiceQr(booking.verification.qrCodeDataUri)) return booking;
  try {
    const response = await api.getInvoiceForBooking(booking.id);
    const invoice = response.invoice;
    return {
      ...booking,
      publicId: booking.publicId,
      invoiceNumber: invoice.invoiceNumber,
      customerName: invoice.customerName || booking.customerName,
      providerName: invoice.providerName || booking.providerName,
      service: invoice.service || booking.service,
      address: invoice.address || booking.address,
      scheduledDate: invoice.scheduledDate || booking.scheduledDate,
      scheduledTime: invoice.scheduledTime || booking.scheduledTime,
      createdAt: invoice.createdAt || booking.createdAt,
      subtotal: invoice.subtotal,
      price: invoice.subtotal,
      visitCharge: invoice.visitCharge,
      totalAmount: invoice.totalAmount,
      discountAmount: invoice.discountAmount,
      commissionAmount: invoice.commissionAmount,
      commissionDiscountAmount: invoice.commissionDiscountAmount,
      athooPromoSubsidy: invoice.athooPromoSubsidy,
      providerAmount: invoice.providerAmount,
      ratePerHour: booking.ratePerHour,
      durationMinutes: booking.durationMinutes,
      jobStartedAt: booking.jobStartedAt,
      jobCompletedAt: booking.jobCompletedAt,
      status: invoice.status,
      verification: invoice.verification,
    };
  } catch (error) {
    const missing = (error as { status?: number } | null)?.status === 404;
    if (!missing) throw error;
    return booking;
  }
}

type InvoicePrintSettings = {
  platformName?: string;
  supportEmail?: string;
  supportPhone?: string;
  invoiceBusiness?: Partial<Record<"name" | "address" | "website" | "instagram" | "facebook" | "x" | "whatsapp", string>>;
};

async function loadPrintSettings(): Promise<InvoicePrintSettings | undefined> {
  return api.getPublicSettings().then(response => response.settings).catch(() => undefined);
}

export function buildHtml(
  b: InvoiceBookingLike,
  role: "customer" | "provider",
  settings?: InvoicePrintSettings,
): string {
  const no = fallbackInvoiceNo(b);
  const service = b.service || b.serviceLabel || "Service";
  const visitCharge = Math.max(0, Number(b.visitCharge || 0));
  const subtotalFromInvoice = Number(b.subtotal || 0);
  const serviceAmount = Math.max(0, subtotalFromInvoice || Number(b.price || 0));
  const discount = Math.max(0, Number(b.discountAmount || 0));
  const calculatedTotal = Math.max(0, serviceAmount + visitCharge - discount);
  const total = Math.max(0, Number(b.totalAmount ?? calculatedTotal));
  const commission = Math.max(0, Number(b.commissionAmount || 0));
  const promoSubsidy = Math.max(0, Number(b.athooPromoSubsidy || 0));
  const commissionDiscount = Math.max(0, Number(b.commissionDiscountAmount || 0));
  const netToProvider = Math.max(0, Number(b.providerAmount ?? total - commission));
  const ratePerHour = Math.max(0, Number(b.ratePerHour || 0));
  const startedAtMs = b.jobStartedAt ? new Date(b.jobStartedAt).getTime() : Number.NaN;
  const completedAtMs = b.jobCompletedAt ? new Date(b.jobCompletedAt).getTime() : Number.NaN;
  const derivedDurationMinutes =
    Number.isFinite(startedAtMs) &&
    Number.isFinite(completedAtMs) &&
    completedAtMs >= startedAtMs
      ? Math.round((completedAtMs - startedAtMs) / 60_000)
      : 0;
  const durationMinutes = Math.max(
    0,
    Number(b.durationMinutes || derivedDurationMinutes || 0),
  );
  const normalizedStatus = String(b.status || "issued").toLowerCase();
  const isPaid = normalizedStatus === "paid";
  const badge = isPaid ? "Paid" : normalizedStatus.charAt(0).toUpperCase() + normalizedStatus.slice(1);
  const verificationUrl = b.verification?.verificationUrl || "";
  const invoiceQr = inlineInvoiceQr(b.verification?.qrCodeDataUri);
  const isVerifiedInvoice = Boolean(b.invoiceNumber && verificationUrl && invoiceQr);
  const documentTitle = isVerifiedInvoice ? "INVOICE" : "BOOKING SUMMARY";
  const bookingReference = b.publicId || b.id;
  const colors = invoiceConfig.colors;

  const providerStatement = role === "provider"
    ? `<div class="provider-statement"><div><span>${commissionDiscount > 0 ? "Athoo commission after discount" : "Athoo commission"}</span><strong class="danger">&minus;${money(commission)}</strong></div>${commissionDiscount > 0 ? `<div><span>Commission savings</span><strong>${money(commissionDiscount)}</strong></div>` : ""}${promoSubsidy > 0 ? `<div><span>Athoo-funded customer discount</span><strong>${money(promoSubsidy)}</strong></div>` : ""}<div class="provider-net"><span>NET TO PROVIDER</span><strong>${money(netToProvider)}</strong></div></div>`
    : "";

  const parties = [
    { label: "Customer", name: b.customerName || "Customer" },
    { label: "Provider", name: b.providerName || "Service provider" },
  ].map(({ label, name }) => `<div><span class="label">${label}</span><strong>${esc(name)}</strong></div>`).join("");
  const work = [
    ratePerHour > 0 ? `${money(ratePerHour)} / hour` : "",
    durationMinutes > 0 ? `${durationMinutes} min` : "",
  ].filter(Boolean).join(" · ");
  const business = settings?.invoiceBusiness;
  const brandName = business?.name || settings?.platformName || invoiceConfig.brandName;
  const contacts = [
    business ? business.website?.replace(/^https:\/\//i, "") : invoiceConfig.contacts.websiteDisplay,
    settings?.supportEmail ?? invoiceConfig.contacts.email,
    settings?.supportPhone ?? invoiceConfig.contacts.phoneDisplay,
  ].filter(Boolean).map(esc).join(" &middot; ");
  const social = (business ? [
    ["Instagram", business.instagram], ["Facebook", business.facebook], ["X", business.x], ["WhatsApp", business.whatsapp],
  ] : invoiceConfig.socialLinks.map(link => [link.label, link.url]))
    .filter(([, url]) => Boolean(url))
    .map(([label, url]) => `${esc(label)}: ${esc(url?.replace(/^https:\/\//i, ""))}`).join(" &middot; ");
  const qrBlock = isVerifiedInvoice
    ? `<div class="verification">${invoiceQr}<span>Scan to verify</span></div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${documentTitle} ${esc(no)}</title>
<style>
@page{size:A4;margin:14mm}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#fff;color:${colors.text};font-family:Arial,Helvetica,sans-serif;font-size:10pt;line-height:1.45}
.page{width:100%;min-height:265mm;display:flex;flex-direction:column}
.header{display:flex;align-items:flex-start;justify-content:space-between;gap:6mm;padding-bottom:6mm;border-bottom:2px solid ${colors.primary};break-inside:avoid}
.brand{display:flex;align-items:center;gap:3mm;min-width:0}.brand img{width:11mm;height:11mm;object-fit:contain}.brand strong{display:block;font-size:19pt;line-height:1.12;color:${colors.navy}}.brand small{color:${colors.textSecondary}}.business-address{white-space:pre-line;overflow-wrap:anywhere;max-width:80mm;margin-top:1.5mm}
.invoice-meta{display:flex;gap:5mm;align-items:flex-start;text-align:right}.invoice-meta h1{margin:0 0 1mm;font-size:16pt;color:${colors.navy};line-height:1.2}
.invoice-meta p{margin:1mm 0}.invoice-meta .number{font-weight:700;overflow-wrap:anywhere}.status{font-size:9pt;color:${colors.textSecondary}}
.verification{flex:none;text-align:center;font-size:8pt;color:${colors.textSecondary}}.verification svg{display:block;width:27mm;height:27mm}
.references,.parties{display:grid;grid-template-columns:1fr 1fr;gap:5mm 7mm;margin:6mm 0;break-inside:avoid}
.label{display:block;color:${colors.textSecondary};font-size:9pt;margin-bottom:1mm}.references strong,.parties strong{overflow-wrap:anywhere}.address{grid-column:1/-1}
table{width:100%;border-collapse:collapse;margin-top:2mm;break-inside:avoid}th,td{padding:3.5mm 2.5mm;border-bottom:1px solid ${colors.border};text-align:left;vertical-align:top}th{background:${colors.surface};font-size:9pt;color:${colors.navy};-webkit-print-color-adjust:exact;print-color-adjust:exact}
.amount{text-align:right;white-space:nowrap}.muted{font-size:9pt;color:${colors.textSecondary};margin-top:1mm}
.totals{align-self:flex-end;width:84mm;max-width:100%;margin-top:5mm;break-inside:avoid}.total-line,.provider-statement>div{display:flex;justify-content:space-between;gap:4mm;padding:2mm 0}.grand-total{border-top:2px solid ${colors.navy};font-size:12pt;color:${colors.navy}}
.provider-statement{margin-top:7mm;padding-top:4mm;border-top:1px solid ${colors.border};break-inside:avoid}.provider-net{font-weight:700;color:${colors.navy}}
.footer{margin-top:auto;padding-top:5mm;border-top:1px solid ${colors.border};color:${colors.textSecondary};font-size:9pt;break-inside:avoid}.footer p{margin:0 0 2mm;overflow-wrap:anywhere}
@media screen{.page{max-width:182mm;margin:0 auto;padding:6mm}.invoice-meta{flex-wrap:wrap;justify-content:flex-end}}
@media screen and (max-width:560px){.header,.invoice-meta{flex-wrap:wrap}.invoice-meta{text-align:left;justify-content:flex-start}.page{min-height:0}}
</style>
</head><body><main class="page">
  <header class="header">
    <div class="brand"><img src="${invoiceLogoDataUri}" alt=""><div><strong>${esc(brandName)}</strong><small>${esc(invoiceConfig.descriptor)}</small>${business?.address ? `<div class="muted business-address">${esc(business.address)}</div>` : ""}</div></div>
    <div class="invoice-meta">
      <div><h1>${documentTitle}</h1><p class="number">${esc(no)}</p><p>${isVerifiedInvoice ? "Issued" : "Date"}: ${esc(fmtDate(b.createdAt))}</p><p class="status">${esc(badge)}</p></div>
      ${qrBlock}
    </div>
  </header>
  <section class="references">
    <div><span class="label">Booking reference</span><strong>${esc(bookingReference)}</strong></div>
    <div><span class="label">Service date</span><strong>${esc([b.scheduledDate, b.scheduledTime].filter(Boolean).join(" · ") || "—")}</strong></div>
  </section>
  <section class="parties">${parties}${b.address ? `<div class="address"><span class="label">Service address</span>${esc(b.address)}</div>` : ""}</section>
  <table>
    <thead><tr><th>Description</th><th class="amount">Amount (PKR)</th></tr></thead>
    <tbody>
      <tr><td><strong>${esc(service)}</strong>${work ? `<div class="muted">${esc(work)}</div>` : ""}</td><td class="amount">${money(serviceAmount)}</td></tr>
      ${visitCharge > 0 ? `<tr><td>Visit / travel charge</td><td class="amount">${money(visitCharge)}</td></tr>` : ""}
    </tbody>
  </table>
  <section class="totals">
    ${discount > 0 ? `<div class="total-line"><span>Subtotal</span><strong>${money(serviceAmount + visitCharge)}</strong></div><div class="total-line"><span>Discount</span><strong>&minus;${money(discount)}</strong></div>` : ""}
    <div class="total-line grand-total"><span>Total</span><strong>${money(total)}</strong></div>
  </section>
  ${providerStatement}
  <footer class="footer">
    ${isVerifiedInvoice ? "<p>Electronically issued.</p>" : "<p>Booking summary. The signed invoice is awaiting issuance.</p>"}
    ${contacts ? `<p>${contacts}</p>` : ""}
    ${social ? `<p>${social}</p>` : ""}
  </footer>
</main></body></html>`;
}

type InvoicePdfActionOptions = {
  role?: "customer" | "provider";
  onState?: (busy: boolean) => void;
};

const DOWNLOAD_DIRECTORY_KEY = "athoo.invoice.downloadDirectoryUri.v1";
let invoiceFileActionInFlight = false;

function safeInvoiceFileBase(invoiceNumber: string): string {
  const safe = String(invoiceNumber || "invoice")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

  return `Athoo-Invoice-${safe || "invoice"}`;
}

async function createInvoicePdf(
  booking: InvoiceBookingLike,
  role: "customer" | "provider",
): Promise<{ uri: string; invoiceNumber: string }> {
  const [resolved, settings] = await Promise.all([resolveInvoiceRecord(booking), loadPrintSettings()]);
  const invoiceNumber = fallbackInvoiceNo(resolved);
  const html = buildHtml(resolved, role, settings);


  let uri: string;
  try {
    const result = await Print.printToFileAsync({
      html,
      base64: false,
      width: 595.28,
      height: 841.89,
    });
    uri = result.uri;
  } catch {
    throw new Error("Unable to create invoice");
  }

  return { uri, invoiceNumber };
}

async function requestAndroidDownloadDirectory(): Promise<string | null> {
  const initialUri =
    FileSystem.StorageAccessFramework.getUriForDirectoryInRoot("Download");

  const permission =
    await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync(
      initialUri,
    );

  if (!permission.granted) return null;

  await AsyncStorage.setItem(
    DOWNLOAD_DIRECTORY_KEY,
    permission.directoryUri,
  );

  return permission.directoryUri;
}

async function saveAndroidPdfToDownloads(
  sourceUri: string,
  invoiceNumber: string,
): Promise<string | null> {
  const fileBase = safeInvoiceFileBase(invoiceNumber);
  const filename = `${fileBase}.pdf`;
  const base64 = await FileSystem.readAsStringAsync(sourceUri, {
    encoding: FileSystem.EncodingType.Base64,
  });

  const writeToDirectory = async (
    directoryUri: string,
  ): Promise<string> => {
    const destinationUri =
      await FileSystem.StorageAccessFramework.createFileAsync(
        directoryUri,
        fileBase,
        "application/pdf",
      );

    await FileSystem.writeAsStringAsync(destinationUri, base64, {
      encoding: FileSystem.EncodingType.Base64,
    });

    return destinationUri;
  };

  const savedDirectoryUri =
    await AsyncStorage.getItem(DOWNLOAD_DIRECTORY_KEY);

  if (savedDirectoryUri) {
    try {
      return await writeToDirectory(savedDirectoryUri);
    } catch {
      await AsyncStorage.removeItem(DOWNLOAD_DIRECTORY_KEY);
    }
  }

  const selectedDirectoryUri =
    await requestAndroidDownloadDirectory();

  if (!selectedDirectoryUri) return null;

  return writeToDirectory(selectedDirectoryUri);
}

async function runInvoiceFileAction(
  action: "share" | "download",
  booking: InvoiceBookingLike,
  opts?: InvoicePdfActionOptions,
): Promise<void> {
  if (invoiceFileActionInFlight) return;

  invoiceFileActionInFlight = true;
  const role = opts?.role ?? "customer";

  try {
    opts?.onState?.(true);

    if (Platform.OS === "web") {
      // Open during the tap so browser popup handling does not block the PDF.
      const printWindow = window.open("", "_blank");

      if (!printWindow) {
        throw new Error("Unable to open the browser print window.");
      }

      printWindow.opener = null;
      try {
        const [resolved, settings] = await Promise.all([resolveInvoiceRecord(booking), loadPrintSettings()]);
        printWindow.document.write(buildHtml(resolved, role, settings));
        printWindow.document.close();
        printWindow.focus();
        printWindow.print();
        return;
      } catch (error) {
        printWindow.close();
        throw error;
      }
    }

    const { uri, invoiceNumber } =
      await createInvoicePdf(booking, role);

    if (action === "share") {
      const canShare = await Sharing.isAvailableAsync();

      if (!canShare) {
        Alert.alert(
          "Sharing unavailable",
          "Sharing is not available on this device. Use Download PDF instead.",
        );
        return;
      }

      await Sharing.shareAsync(uri, {
        mimeType: "application/pdf",
        dialogTitle: `Invoice ${invoiceNumber}`,
        UTI: "com.adobe.pdf",
      });

      return;
    }

    if (Platform.OS === "android") {
      const savedUri =
        await saveAndroidPdfToDownloads(uri, invoiceNumber);

      if (!savedUri) {
        Alert.alert(
          "Download cancelled",
          "Select your Downloads folder when you want Athoo to save invoice PDFs there.",
        );
        return;
      }

      Alert.alert(
        "Invoice downloaded",
        `${safeInvoiceFileBase(invoiceNumber)}.pdf was saved to your selected Downloads folder.`,
      );

      return;
    }

    const filename = `${safeInvoiceFileBase(invoiceNumber)}.pdf`;
    const destination =
      `${FileSystem.documentDirectory || FileSystem.cacheDirectory}${filename}`;

    await FileSystem.deleteAsync(destination, {
      idempotent: true,
    }).catch(() => undefined);

    await FileSystem.copyAsync({
      from: uri,
      to: destination,
    });

    Alert.alert(
      "Invoice downloaded",
      `${filename} was saved in Athoo's document storage.`,
    );
  } catch (error) {
    const message = apiErrorToMessage(
      error,
      action === "share"
        ? "We couldn't open the invoice share sheet. Please try again."
        : "We couldn't save the invoice PDF. Please try again.",
    );

    if (
      action === "share" &&
      /another share request is being processed/i.test(message)
    ) {
      return;
    }

    Alert.alert(
      action === "share"
        ? "Unable to share invoice"
        : "Unable to download invoice",
      message,
    );
  } finally {
    invoiceFileActionInFlight = false;
    opts?.onState?.(false);
  }
}

export async function shareBookingInvoice(
  booking: InvoiceBookingLike,
  opts?: InvoicePdfActionOptions,
): Promise<void> {
  return runInvoiceFileAction(
    "share",
    booking,
    opts,
  );
}

export async function downloadBookingInvoice(
  booking: InvoiceBookingLike,
  opts?: InvoicePdfActionOptions,
): Promise<void> {
  return runInvoiceFileAction(
    "download",
    booking,
    opts,
  );
}
