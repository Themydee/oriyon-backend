// src/utils/idDocumentValidator.ts
//
// Checks and cleans an uploaded Government ID before it is stored.
// The same file lives in applications-service (src/utils/idDocumentValidator.ts):
// keep the two in step.
//
// - The type comes from the file's first bytes, never from the browser.
// - Only JPEG, PNG, WebP and PDF are accepted.
// - Images are decoded and re-encoded: this drops EXIF/GPS and anything else
//   hidden in the file, applies the phone's rotation, and scales very large
//   photos down. PDFs are stored as they are and never processed here.

import sharp from "sharp";

export const MAX_ID_DOCUMENT_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_INPUT_PIXELS = 50_000_000; // ~ 8000 x 6000, a 50 MP phone photo
const MAX_EDGE_PX = 3000; // plenty to read an ID card

// Keep libvips light on a small server.
sharp.cache(false);
sharp.concurrency(1);

export type IdDocumentMime = "image/jpeg" | "image/png" | "image/webp" | "application/pdf";

export interface CleanIdDocument {
  data: Buffer;
  mimeType: IdDocumentMime;
  ext: "jpg" | "png" | "webp" | "pdf";
}

export class IdDocumentError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

// File type from its first bytes.
export function detectIdDocumentType(buf: Buffer): IdDocumentMime | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (buf.length >= 5 && buf.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
  return null;
}

const SHARP_FORMAT: Record<Exclude<IdDocumentMime, "application/pdf">, string> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
};

export async function cleanIdDocument(input: Buffer): Promise<CleanIdDocument> {
  if (!input || input.length === 0) throw new IdDocumentError("The file is empty.");
  if (input.length > MAX_ID_DOCUMENT_BYTES) {
    throw new IdDocumentError("The file is larger than 10 MB. Please upload a smaller photo or scan.", 413);
  }

  const mimeType = detectIdDocumentType(input);
  if (!mimeType) {
    throw new IdDocumentError("Only JPEG, PNG, WebP or PDF files are accepted.", 415);
  }

  if (mimeType === "application/pdf") {
    // A real PDF ends with %%EOF (allowing for trailing whitespace).
    const tail = input.subarray(Math.max(0, input.length - 1024)).toString("latin1");
    if (!tail.includes("%%EOF")) {
      throw new IdDocumentError("The PDF appears to be damaged. Please save it again and re-upload.");
    }
    return { data: input, mimeType, ext: "pdf" };
  }

  try {
    const image = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" });
    const meta = await image.metadata();
    if (!meta.width || !meta.height || meta.format !== SHARP_FORMAT[mimeType]) {
      throw new IdDocumentError("The image could not be read. Please upload a clear photo or scan.");
    }

    // rotate() with no angle applies the EXIF orientation; output carries no metadata.
    const pipeline = image
      .rotate()
      .resize({ width: MAX_EDGE_PX, height: MAX_EDGE_PX, fit: "inside", withoutEnlargement: true });

    if (mimeType === "image/png") {
      return { data: await pipeline.png({ compressionLevel: 9 }).toBuffer(), mimeType, ext: "png" };
    }
    if (mimeType === "image/webp") {
      return { data: await pipeline.webp({ quality: 90 }).toBuffer(), mimeType, ext: "webp" };
    }
    return { data: await pipeline.jpeg({ quality: 90, mozjpeg: true }).toBuffer(), mimeType, ext: "jpg" };
  } catch (err) {
    if (err instanceof IdDocumentError) throw err;
    // Too many pixels, corrupt data, or a file that only looks like an image.
    throw new IdDocumentError("The image could not be read. Please upload a clear photo or scan (max 50 megapixels).");
  }
}

export function idDocumentExt(mimeType: string): string {
  switch (mimeType) {
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "application/pdf":
      return "pdf";
    default:
      return "jpg";
  }
}
