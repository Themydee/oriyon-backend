// src/utils/idDocumentPayload.ts
//
// The LMS sends ID documents as base64 (a data URI or a bare base64 string).
// This decodes it, runs the shared checks (idDocumentValidator.ts) and
// returns a clean data URI to store, with the type decided by the server.
// URLs are refused: the file must come from the user's device.

import { cleanIdDocument, IdDocumentError, idDocumentExt, MAX_ID_DOCUMENT_BYTES } from "./idDocumentValidator";

// base64 is 4/3 the size of the bytes; allow a little for the data URI prefix.
const MAX_BASE64_CHARS = Math.ceil((MAX_ID_DOCUMENT_BYTES * 4) / 3) + 256;

export interface PreparedIdDocument {
  dataUri: string;
  mimeType: string;
  filename: string;
}

export async function prepareIdDocumentPayload(payload: unknown): Promise<PreparedIdDocument> {
  if (!payload || typeof payload !== "string") {
    throw new IdDocumentError("Missing or invalid ID document data");
  }
  const trimmed = payload.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    throw new IdDocumentError("Please upload the ID document file from your device.");
  }
  if (trimmed.length > MAX_BASE64_CHARS) {
    throw new IdDocumentError("The file is larger than 10 MB. Please upload a smaller photo or scan.", 413);
  }

  const comma = trimmed.startsWith("data:") ? trimmed.indexOf(",") : -1;
  const base64 = comma >= 0 ? trimmed.slice(comma + 1) : trimmed;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) {
    throw new IdDocumentError("The ID document data is not valid. Please choose the file again.");
  }

  const clean = await cleanIdDocument(Buffer.from(base64, "base64"));
  return {
    dataUri: `data:${clean.mimeType};base64,${clean.data.toString("base64")}`,
    mimeType: clean.mimeType,
    filename: `id-document.${idDocumentExt(clean.mimeType)}`,
  };
}

export { IdDocumentError };
