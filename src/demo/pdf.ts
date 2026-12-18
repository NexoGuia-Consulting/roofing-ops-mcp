/**
 * A minimal one-page PDF for the demo's file downloads: the same text always
 * gives the same bytes, the cross-reference table points at the exact offset
 * of every object, and there is no document information (no author,
 * producer, creator or dates) to leak anything about where it was made.
 * Text must be printable ASCII.
 */

const HEADER = "%PDF-1.4\n";
const PRINTABLE = /^[\x20-\x7e]*$/;

const offset = (value: number) => String(value).padStart(10, "0");
const escapeText = (line: string) => line.replace(/[\\()]/g, "\\$&");

export interface DemoPdfOptions {
  /** Pads the file (with a comment) to at least this many bytes, for a file that must be large. */
  minBytes?: number;
}

export function demoPdf(lines: readonly string[], options: DemoPdfOptions = {}): Uint8Array {
  for (const line of lines) {
    if (!PRINTABLE.test(line)) throw new Error(`Demo PDF text must be printable ASCII: ${JSON.stringify(line)}`);
  }
  const content = [
    "BT", "/Body 12 Tf", "16 TL", "72 720 Td",
    ...lines.map((line, index) => `${index === 0 ? "" : "T* "}(${escapeText(line)}) Tj`),
    "ET",
  ].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /Body 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];

  let body = HEADER;
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const tail = (xrefAt: number) =>
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${offset(at)} 00000 n \n`).join("")}` +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;

  let padding = "";
  const wanted = options.minBytes ?? 0;
  if (body.length + tail(body.length).length < wanted) {
    // A comment line ("%" + spaces + newline); its length changes the digits of startxref, so settle it in a loop.
    let size = 2;
    for (let round = 0; round < 4; round += 1) {
      const xrefAt = body.length + size;
      size = Math.max(2, wanted - body.length - tail(xrefAt).length);
    }
    padding = `%${" ".repeat(size - 2)}\n`;
  }
  const xrefAt = body.length + padding.length;
  return new TextEncoder().encode(body + padding + tail(xrefAt));
}
