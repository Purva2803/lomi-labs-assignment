import { getDocumentProxy } from "unpdf";
import { ExtractionError } from "./errors.js";

/**
 * PDF → plain text, keeping line breaks (pdf.js `hasEOL`) so the review UI can
 * show the document as written. Stored once per version and never re-parsed.
 */
export async function parsePdf(bytes: Uint8Array): Promise<string> {
  let pdf;
  try {
    // pdf.js may detach the buffer; give it a copy.
    pdf = await getDocumentProxy(new Uint8Array(bytes));
  } catch (err) {
    throw new ExtractionError(`could not parse PDF: ${(err as Error).message}`, false);
  }
  const pages: string[] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    let text = "";
    for (const item of content.items) {
      if ("str" in item) {
        text += item.str;
        if (item.hasEOL) text += "\n";
      }
    }
    pages.push(text.trim());
  }
  const text = pages.join("\n\n").trim();
  if (!text) throw new ExtractionError("PDF contains no extractable text (scanned image?)", false);
  return text + "\n";
}
