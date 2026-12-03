// src/services/idDocuments.ts
//
// Private storage for Government ID documents uploaded on /apply.
// Files live in the application_id_documents table (bytea) and are only ever
// served through the admin-only GET /applications/:id/id-document route.
// Nothing here returns a URL.

import crypto from "crypto";
import { sql } from "drizzle-orm";
import { db } from "../index";
import type { CleanIdDocument } from "../utils/idDocumentValidator";

// An uploaded file must be attached to an application within this window,
// otherwise the hourly clean-up deletes it.
export const UNATTACHED_TTL_HOURS = 24;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function rowsOf(result: any): any[] {
  return Array.isArray(result) ? result : result?.rows || [];
}

export async function storeIdDocument(doc: CleanIdDocument): Promise<{ id: string; sizeBytes: number }> {
  const sha256 = crypto.createHash("sha256").update(doc.data).digest("hex");
  const result = await db.execute(sql`
    INSERT INTO application_id_documents (data, mime_type, size_bytes, sha256)
    VALUES (${doc.data}, ${doc.mimeType}, ${doc.data.length}, ${sha256})
    RETURNING id
  `);
  return { id: rowsOf(result)[0].id, sizeBytes: doc.data.length };
}

// Is this an upload that can still be attached? (exists, unattached, not expired)
export async function findAttachableIdDocument(documentId: string): Promise<{ id: string; mimeType: string } | null> {
  if (!isUuid(documentId)) return null;
  const result = await db.execute(sql`
    SELECT id, mime_type FROM application_id_documents
    WHERE id = ${documentId}
      AND application_id IS NULL
      AND created_at > now() - make_interval(hours => ${UNATTACHED_TTL_HOURS})
    LIMIT 1
  `);
  const row = rowsOf(result)[0];
  return row ? { id: row.id, mimeType: row.mime_type } : null;
}

// Claims the upload for an application. Atomic: a file can only be claimed once.
export async function claimIdDocument(documentId: string, applicationId: string): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE application_id_documents
    SET application_id = ${applicationId}, attached_at = now()
    WHERE id = ${documentId}
      AND application_id IS NULL
      AND created_at > now() - make_interval(hours => ${UNATTACHED_TTL_HOURS})
    RETURNING id
  `);
  return rowsOf(result).length === 1;
}

// Undo a claim when the application insert fails afterwards.
export async function releaseIdDocument(documentId: string, applicationId: string): Promise<void> {
  await db.execute(sql`
    UPDATE application_id_documents
    SET application_id = NULL, attached_at = NULL
    WHERE id = ${documentId} AND application_id = ${applicationId}
  `);
}

export async function loadIdDocumentForApplication(
  applicationId: string
): Promise<{ id: string; data: Buffer; mimeType: string } | null> {
  if (!isUuid(applicationId)) return null;
  const result = await db.execute(sql`
    SELECT d.id, d.data, d.mime_type
    FROM applications a
    JOIN application_id_documents d ON d.id = a.id_document_id
    WHERE a.id = ${applicationId}
    LIMIT 1
  `);
  const row = rowsOf(result)[0];
  if (!row) return null;
  const data = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
  return { id: row.id, data, mimeType: row.mime_type };
}

export async function logIdDocumentAccess(entry: {
  documentId: string;
  applicationId: string;
  userId: string | null;
  role: string | null;
}): Promise<void> {
  await db.execute(sql`
    INSERT INTO id_document_access_log (document_id, application_id, accessed_by, accessed_role)
    VALUES (${entry.documentId}, ${entry.applicationId}, ${entry.userId}, ${entry.role})
  `);
}

export async function deleteUnattachedIdDocuments(): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM application_id_documents
    WHERE application_id IS NULL
      AND created_at < now() - make_interval(hours => ${UNATTACHED_TTL_HOURS})
    RETURNING id
  `);
  return rowsOf(result).length;
}
