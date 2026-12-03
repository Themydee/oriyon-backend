// src/routes/idDocuments.ts
//
// POST /applications/id-document      public: upload one ID file, get back an id
// GET  /applications/:id/id-document  admin/sub_admin: view an application's ID
//
// Mounted before the main applications router (see index.ts).
// The gateway rate-limits the upload and checks the admin role on the GET;
// the role is checked here again in case the service is reached another way.

import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import {
  cleanIdDocument,
  IdDocumentError,
  idDocumentExt,
  MAX_ID_DOCUMENT_BYTES,
} from "../utils/idDocumentValidator";
import {
  storeIdDocument,
  loadIdDocumentForApplication,
  logIdDocumentAccess,
  isUuid,
} from "../services/idDocuments";

const router = Router();

// Memory storage with a hard byte cap: multer stops reading as soon as the
// file passes the limit, so an oversized upload never sits in memory whole.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ID_DOCUMENT_BYTES, files: 1, fields: 5, parts: 6, fieldSize: 1024 },
});

function singleFile(req: Request, res: Response, next: NextFunction) {
  // Refuse obviously oversized bodies before reading anything.
  const declared = Number(req.headers["content-length"] || 0);
  if (declared > MAX_ID_DOCUMENT_BYTES + 64 * 1024) {
    return res.status(413).json({ error: "The file is larger than 10 MB. Please upload a smaller photo or scan." });
  }
  upload.single("file")(req, res, (err: any) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ error: "The file is larger than 10 MB. Please upload a smaller photo or scan." });
      }
      return res.status(400).json({ error: "Please upload a single file." });
    }
    console.error("[id-document] Upload parse error:", err?.message || err);
    return res.status(400).json({ error: "The upload could not be read. Please try again." });
  });
}

router.post("/id-document", singleFile, async (req: Request, res: Response) => {
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file || !file.buffer) {
    return res.status(400).json({ error: "No file received. Please choose your ID document and try again." });
  }

  try {
    const clean = await cleanIdDocument(file.buffer);
    const stored = await storeIdDocument(clean);
    return res.status(201).json({
      idDocumentId: stored.id,
      mimeType: clean.mimeType,
      sizeBytes: stored.sizeBytes,
    });
  } catch (err: any) {
    if (err instanceof IdDocumentError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error("[id-document] Store error:", err?.message || err);
    return res.status(500).json({ error: "The document could not be saved. Please try again." });
  }
});

const VIEWER_ROLES = new Set(["admin", "sub_admin"]);

router.get("/:id/id-document", async (req: Request, res: Response) => {
  const role = String(req.headers["x-user-role"] || "").toLowerCase();
  const userId = (req.headers["x-user-id"] as string | undefined) || null;
  if (!VIEWER_ROLES.has(role)) {
    return res.status(403).json({ error: "Access denied." });
  }

  const applicationId = req.params.id;
  if (!isUuid(applicationId)) {
    return res.status(404).json({ error: "No ID document found for this application." });
  }

  try {
    const doc = await loadIdDocumentForApplication(applicationId);
    if (!doc) {
      return res.status(404).json({ error: "No ID document found for this application." });
    }

    try {
      await logIdDocumentAccess({ documentId: doc.id, applicationId, userId, role });
    } catch (logErr: any) {
      // Never serve the document unlogged.
      console.error("[id-document] Access log error:", logErr?.message || logErr);
      return res.status(500).json({ error: "The document could not be opened. Please try again." });
    }

    res.setHeader("Content-Type", doc.mimeType);
    res.setHeader("Content-Length", String(doc.data.length));
    res.setHeader("Content-Disposition", `inline; filename="id-document.${idDocumentExt(doc.mimeType)}"`);
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    return res.end(doc.data);
  } catch (err: any) {
    console.error("[id-document] Load error:", err?.message || err);
    return res.status(500).json({ error: "The document could not be opened. Please try again." });
  }
});

export default router;
