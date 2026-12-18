import { demoPdf } from "../pdf.js";
import type { Row } from "../state.js";
import { authored, DEMO_ACCOUNT, jobAndContact, jobOf, type BuildContext } from "./shared.js";

/**
 * Files on the demo jobs: PDFs of every open type (their bytes are built
 * here, so a download returns a real PDF of the declared size), financial
 * documents, photos, one private file, one JPEG document and one PDF over
 * the 2 MB download limit. Photos and the JPEG are refused on their
 * metadata, so they carry no bytes.
 */

/** File type ids of the demo account (record_type of a file). */
const FILE_TYPES: Record<string, number> = {
  Document: 1, Permit: 2, "HOA Approval": 3, "Measurement Report": 4, "Inspection Report": 5, Photo: 6, Estimate: 7, Invoice: 8,
  "Work Order": 9, "Material Order": 10, "Claim Paperwork": 11, "Financing Paperwork": 12, "Credit Memo": 13,
};

const HEADER = "DEMO - fictional document - Summit Roofing Co.";
const COMPANY = "Summit Roofing Co., 100 Summit Way, Maple Hollow, OH 00100, (555) 555-0100";

interface Site { street: string; place: string; owner: string; city: string; date: string }

interface FileSpec {
  key: string;
  job: string;
  filename: string;
  type: string;
  day: number;
  /** Office time it was filed; by default 17:00, after the visits and signatures of the day. */
  time?: string;
  author: string;
  /** The text of a PDF; absent for photos and the JPEG. */
  body?: (site: Site) => string[];
  jpegBytes?: number;
  isPrivate?: true;
  minBytes?: number;
}

const permit = (number: string, squares: number) => (site: Site) => [
  "BUILDING PERMIT - RESIDENTIAL REROOF",
  `Permit number: ${number}`,
  `Issued by: ${site.city} Building Department (fictional)`,
  `Issued: ${site.date}`,
  `Site: ${site.place}`,
  `Owner: ${site.owner}`,
  `Contractor: ${COMPANY}`,
  "Work: tear off and replace the asphalt shingle roof, same pitch and layout",
  `Roof area: ${squares} squares`,
  "Inspections required: final roofing inspection",
  "Keep this permit posted at the site until the final inspection.",
];

const measurements = (squares: number, pitch: string) => (site: Site) => [
  "ROOF MEASUREMENT REPORT",
  `Property: ${site.place}`,
  `Measured: ${site.date}`,
  `Total roof area: ${squares} squares`,
  `Predominant pitch: ${pitch}`,
  "Ridges and hips: see the diagram in the job photos",
  "Waste factor used for ordering: 10 percent",
];

const inspection = (findings: string[]) => (site: Site) => [
  "ROOF INSPECTION REPORT",
  `Property: ${site.place}`,
  `Inspected: ${site.date}`,
  ...findings.map((line) => `Finding: ${line}`),
  "Inspector: Summit Roofing Co. field staff",
];

const FILES: FileSpec[] = [
  { key: "hartley-permit", job: "hartley-birch", filename: "Building Permit BP-26-0418.pdf", type: "Permit", day: -9, time: "10:55", author: "morgan", body: permit("BP-26-0418", 30) },
  { key: "hartley-contract", job: "hartley-birch", filename: "Signed Contract - Hartley.pdf", type: "Document", day: -27, author: "riley",
    body: (s) => ["ROOFING CONTRACT", `Customer: ${s.owner}`, `Property: ${s.place}`, "Scope: full reroof of the house and the detached garage", "Signed by the customer and Summit Roofing Co."] },
  { key: "hartley-measurements", job: "hartley-birch", filename: "Roof Measurements - 418 Birch Ln.pdf", type: "Measurement Report", day: -38, author: "riley", body: measurements(30, "6/12") },
  { key: "hartley-hoa", job: "hartley-birch", filename: "Stonegate HOA Approval.pdf", type: "HOA Approval", day: -20, time: "09:10", author: "morgan",
    body: (s) => ["STONEGATE HOMEOWNERS ASSOCIATION (fictional)", "Architectural review: APPROVED", `Property: ${s.place}`, "Approved: reroof in the Charcoal color shown on the sample"] },
  { key: "hartley-estimate", job: "hartley-birch", filename: "Estimate - 418 Birch Ln.pdf", type: "Estimate", day: -35, author: "riley",
    body: (s) => ["ESTIMATE", `Customer: ${s.owner}`, `Property: ${s.place}`, "See the estimate in JobNimbus for the line items and total."] },
  { key: "hartley-financing", job: "hartley-birch", filename: "Financing Agreement - Hartley.pdf", type: "Financing Paperwork", day: -27, author: "riley",
    body: (s) => ["FINANCING AGREEMENT (fictional lender)", `Borrower: ${s.owner}`, "Term: 60 months"] },
  { key: "hartley-photo-1", job: "hartley-birch", filename: "IMG_2041.jpg", type: "Photo", day: -38, author: "riley", jpegBytes: 2_114_302 },
  { key: "hartley-photo-2", job: "hartley-birch", filename: "IMG_2042.jpg", type: "Photo", day: -38, author: "riley", jpegBytes: 1_987_611 },
  { key: "price-permit", job: "price-poplar", filename: "Building Permit BP-26-0140.pdf", type: "Permit", day: -10, author: "morgan", body: permit("BP-26-0140", 32) },
  { key: "price-contract", job: "price-poplar", filename: "Signed Contract - Price.pdf", type: "Document", day: -33, author: "jblake",
    body: (s) => ["ROOFING CONTRACT", `Customer: ${s.owner}`, `Property: ${s.place}`, "Scope: full reroof, steep back slope"] },
  { key: "price-photo", job: "price-poplar", filename: "IMG_1874.jpg", type: "Photo", day: -47, author: "jblake", jpegBytes: 2_402_118 },
  { key: "feldman-inspection", job: "feldman-alder", filename: "Inspection Report - 9 Alder Ct.pdf", type: "Inspection Report", day: -72, author: "riley",
    body: inspection(["skylight flashing lifted on the upslope side", "shingles at the end of their life on the south slope"]) },
  { key: "feldman-invoice", job: "feldman-alder", filename: "Invoice - 9 Alder Ct.pdf", type: "Invoice", day: -2, time: "10:25", author: "morgan",
    body: (s) => ["INVOICE", `Customer: ${s.owner}`, `Property: ${s.place}`, "Balance due within 30 days."] },
  { key: "feldman-photo", job: "feldman-alder", filename: "IMG_2210.jpg", type: "Photo", day: -3, author: "taylor", jpegBytes: 1_756_940 },
  { key: "albright-inspection", job: "albright-larkspur", filename: "Leak Inspection - 92 Larkspur Ln.pdf", type: "Inspection Report", day: -12, author: "sam",
    body: inspection(["leak at the dormer valley, membrane torn", "ceiling below is dry now; no mold seen"]) },
  { key: "albright-photo", job: "albright-larkspur", filename: "IMG_2301.jpg", type: "Photo", day: -12, author: "sam", jpegBytes: 1_643_207 },
  { key: "ortiz-claim", job: "ortiz-buckeye", filename: "Claim Settlement Letter.pdf", type: "Claim Paperwork", day: -30, author: "jblake", isPrivate: true,
    body: (s) => ["CLAIM SETTLEMENT (fictional carrier)", `Insured: ${s.owner}`, "Full replacement approved; see the letter for the deductible."] },
  { key: "brennan-permit-packet", job: "brennan-fox-run", filename: "Permit Packet with Drainage Plan.pdf", type: "Permit", day: -15, author: "morgan", minBytes: 2_400_000,
    body: permit("BP-26-0005", 36) },
  { key: "lindgren-warranty", job: "lindgren-beech", filename: "Workmanship Warranty - Lindgren.pdf", type: "Document", day: -45, time: "10:15", author: "morgan",
    body: (s) => ["WORKMANSHIP WARRANTY", `Customer: ${s.owner}`, `Property: ${s.place}`, "Summit Roofing Co. warrants its workmanship for 10 years."] },
  { key: "lindgren-contract-scan", job: "lindgren-beech", filename: "Signed Contract Scan.jpg", type: "Document", day: -100, author: "jordan", jpegBytes: 912_447 },
  { key: "ferris-hoa-form", job: "ferris-orchard-212", filename: "HOA Approval Form - 212 Orchard St.pdf", type: "HOA Approval", day: -1, author: "alex",
    body: (s) => ["HOA APPROVAL REQUEST (fictional association)", `Property: ${s.place}`, `Owner: ${s.owner}`, "Status: waiting for the association to sign"] },
  { key: "webb-measurements", job: "webb-aspen", filename: "Roof Measurements - 12 Aspen Ct.pdf", type: "Measurement Report", day: -17, author: "jordan", body: measurements(24, "5/12") },
  { key: "natarajan-measurements", job: "natarajan-hickory", filename: "Roof Measurements - 305 Hickory St.pdf", type: "Measurement Report", day: -14, author: "jblake", body: measurements(28, "8/12") },
  { key: "lakeview-agreement", job: "lakeview-commerce", filename: "Service Plan Agreement - Lakeview Dental.pdf", type: "Document", day: -200, author: "alex",
    body: (s) => ["SERVICE PLAN AGREEMENT", `Customer: ${s.owner}`, `Property: ${s.place}`, "Four visits a year: gutter cleaning and a roof check."] },
  { key: "lakeview-photo", job: "lakeview-commerce", filename: "IMG_1702.jpg", type: "Photo", day: -60, author: "sam", jpegBytes: 1_501_336 },
  { key: "gallagher-photo", job: "gallagher-dogwood", filename: "IMG_2388.jpg", type: "Photo", day: -15, time: "11:20", author: "riley", jpegBytes: 2_230_519 },
];

export function buildFiles(context: BuildContext): { files: Row[]; bytes: Record<string, Uint8Array> } {
  const bytes: Record<string, Uint8Array> = {};
  const files = FILES.map((spec) => {
    const job = jobOf(context, spec.job);
    const related = jobAndContact(context, spec.job);
    const jnid = `file-${spec.key}`;
    const time = context.clock.at(spec.day, spec.time ?? "17:00");
    let size = spec.jpegBytes ?? 0;
    if (spec.body) {
      const site: Site = {
        street: job.address_line1 as string,
        place: `${job.address_line1}, ${job.city}, OH ${job.zip}`,
        owner: related[1]!.name as string,
        city: job.city as string,
        date: context.clock.usDate(spec.day),
      };
      const pdf = demoPdf([HEADER, ...spec.body(site)], { minBytes: spec.minBytes });
      bytes[jnid] = pdf;
      size = pdf.length;
    }
    return {
      jnid,
      type: "file",
      customer: DEMO_ACCOUNT,
      filename: spec.filename,
      description: "",
      content_type: spec.body ? "application/pdf" : "image/jpeg",
      size,
      record_type: FILE_TYPES[spec.type],
      record_type_name: spec.type,
      is_private: spec.isPrivate === true,
      is_active: true,
      primary: related[0],
      related,
      ...authored(context, spec.author, time),
    };
  });
  return { files, bytes };
}
