import "dotenv/config";
import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import morgan from "morgan";
import rateLimit from "express-rate-limit";
import { createProxyMiddleware } from "http-proxy-middleware";
import swaggerUi from "swagger-ui-express";
import { swaggerSpec } from "./swagger";
import { authenticate, enforceMfa, optionalAuthenticate, requireRole, requireSelfOrRole } from "./middleware/auth";
import { requestMetrics, monitoringRouter } from "./monitoring";
import { resolveClientIp, isInternalAddress } from "./clientIp";
import { sessionCookieBridge } from "./middleware/sessionCookie";

const app = express();
app.set("trust proxy", 1);
const PORT = process.env.PORT || 3000;

// Log what would otherwise kill the process silently; exit on uncaught
// exceptions so PM2 restarts a clean gateway.
process.on("unhandledRejection", (reason) => {
  console.error("[api-gateway] Unhandled promise rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[api-gateway] Uncaught exception — exiting so PM2 can restart:", err);
  process.exit(1);
});

const {
  AUTH_SERVICE_URL,
  USER_SERVICE_URL,
  LMS_SERVICE_URL,
  APPLICATIONS_SERVICE_URL,
  NOTIFICATIONS_SERVICE_URL,
  SHOP_SERVICE_URL = "http://localhost:3006",
} = process.env;

const fetchFn: any = (globalThis as any).fetch;

// Exact-match allowlist. Extra origins (e.g. a test environment) go in
// CORS_ALLOWED_ORIGINS as a comma-separated list — no wildcards or substrings,
// so look-alike domains such as "themydee.com.evil.io" are rejected.
const allowedOrigins = new Set([
  "http://localhost:3000",
  "http://localhost:3006",
  "http://localhost:3007",
  "http://localhost:3008",
  "https://www.oriyoninternational.com",
  "https://oriyoninternational.com",
  "https://shop.oriyoninternational.com",
  "https://www.shop.oriyoninternational.com",
  "https://oriyon.themydee.com",
  "https://themydee.com",
  ...(process.env.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean),
]);

// Configure helmet with CSP disabled to allow Swagger UI's inline scripts/styles to render successfully
app.use(
  helmet({
    contentSecurityPolicy: false,
  }),
);
app.use(
  cors({
    origin: (origin, callback) => {
      // No Origin header = same-origin, server-to-server or curl: not a CORS request
      if (!origin || allowedOrigins.has(origin)) return callback(null, true);
      // Answer without CORS headers (the browser then blocks the response)
      // instead of throwing, which produced a 500 with a stack trace.
      return callback(null, false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "Cache-Control",
      "Pragma",
      "X-CSRF-Token",
      "X-Requested-With",
      "Accept",
      "Accept-Version",
      "Content-Length",
      "Content-MD5",
      "Date",
      "X-Api-Version",
      "x-user-id",
      "x-user-email",
      "x-user-role",
      "x-refresh-token",
      "X-Session-Mode",
      "_rsc",
    ],
  }),
);
// Website sessions arrive as httpOnly cookies: check the origin of requests
// that change data, then hand the access cookie on as an Authorization header
// (middleware/sessionCookie.ts). Must run before every route.
app.use(cookieParser());
app.use(sessionCookieBridge((origin) => allowedOrigins.has(origin)));
// Access log without personal data: emails and token values in URLs are masked
// (e.g. /api/auth/admin/setup-token/:email, ?search=, ?token=).
morgan.token("safe-url", (req: Request) =>
  (req.originalUrl || req.url || "")
    .replace(/[^\s/?&=]+(@|%40)[^\s/?&=]+/gi, "[email]")
    .replace(/([?&](?:token|search|email|q)=)[^&]*/gi, "$1[redacted]")
);
app.use(
  morgan(':remote-addr - [:date[clf]] ":method :safe-url HTTP/:http-version" :status :res[content-length] - :response-time ms ":user-agent"')
);

// Identity & internal secret headers are protected. Drop any the
// client sent so downstream services can never be handed forged roles or internal access.
// Then attach the real internal secret so services can tell the request came through
// the gateway (see each service's middleware/internalAuth.ts).
const INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY;
if (!INTERNAL_SERVICE_KEY) {
  console.warn("[api-gateway] INTERNAL_SERVICE_KEY is not set — downstream services cannot verify requests came from the gateway.");
}
app.use((req, _res, next) => {
  delete req.headers["x-internal-secret"];
  for (const header of Object.keys(req.headers)) {
    if (header.startsWith("x-user-")) delete req.headers[header];
  }
  if (INTERNAL_SERVICE_KEY) req.headers["x-internal-secret"] = INTERNAL_SERVICE_KEY;
  next();
});

// Headers for calls the gateway makes itself (not via the proxy): the caller's
// identity (set by `authenticate`) plus the internal secret.
function internalCallHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (key.startsWith("x-user-") && typeof value === "string") headers[key] = value;
  }
  if (req.headers.authorization) headers.authorization = req.headers.authorization;
  if (INTERNAL_SERVICE_KEY) headers["x-internal-secret"] = INTERNAL_SERVICE_KEY;
  return headers;
}
app.use(requestMetrics);

// ─────────────────────────────────────────────
// SECURED RATE LIMITERS
// ─────────────────────────────────────────────
// 1. General Baseline Limiter — 1,000 requests per 15 minutes per IP
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests from this IP address. Please try again in 15 minutes." },
});

// 2. Auth limiters. Each group has its own counter, so a burst on one route
//    (e.g. a class logging in together on shared site Wi-Fi) does not lock
//    people out of the others. Per-account brute-force protection lives in
//    auth-service (failed logins are counted per email).
const authLimitMessage = { error: "Too many attempts from this network. Please try again in 15 minutes." };

// Login — 200 per 15 minutes per IP (a whole training site shares one IP)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: authLimitMessage,
});

// Password setup / reset / change and setup-link requests — 100 per 15 minutes per IP
const credentialLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: authLimitMessage,
});

// Session housekeeping (logout, token verify) — 600 per 15 minutes per IP
const sessionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: authLimitMessage,
});

// Public lookups and small public forms (contact, newsletter, cooperative status) — 30 per 15 minutes per IP
const publicFormLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests. Please wait a few minutes and try again." },
});

// Referral link opens (POST /api/applications/referrals/click). Generous,
// because website visitors can reach the gateway from one proxy address; it
// only stops a runaway script. Each browser sends one per session.
const referralClickLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Math.max(10, Number(process.env.REFERRAL_CLICK_RATE_LIMIT_MAX) || 300),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests." },
});

// Contact form — 3 messages per 10 minutes per visitor (CONTACT_RATE_LIMIT_MAX
// overrides the 3). Keyed on the real visitor IP from clientIp.ts, because
// website requests reach the gateway through the Next.js rewrite (and Nginx /
// Cloudflare if present), so the connecting address is a proxy, not the visitor.
let warnedNoClientIp = false;
const contactLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: Math.max(1, Number(process.env.CONTACT_RATE_LIMIT_MAX) || 3),
  standardHeaders: true,
  legacyHeaders: false,
  // We work out the IP ourselves; the library's trust-proxy checks don't apply.
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: (req) => {
    const ip = resolveClientIp(req);
    if (isInternalAddress(ip) && !warnedNoClientIp) {
      warnedNoClientIp = true;
      console.warn(
        `[api-gateway] Contact limiter could not find the visitor IP (got ${ip}). ` +
          "A proxy in front of the gateway is not forwarding X-Forwarded-For, so all visitors share one limit.",
      );
    }
    return `contact:${ip}`;
  },
  message: { error: "You have sent several messages recently. Please wait 10 minutes and try again." },
});

// ID document uploads on /apply — 10 per 15 minutes per visitor IP (same
// visitor-IP logic as the contact limiter above).
const idUploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: (req) => `id-upload:${resolveClientIp(req)}`,
  message: { error: "Too many uploads. Please wait 15 minutes and try again." },
});

// Closing ceremony — keyed on the real visitor IP (requests arrive via the
// Next.js rewrite, so req.ip is a proxy). The name search fires as people type
// (debounced on the page), so it gets a higher allowance than submitting.
const closingSearchLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 150,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: (req) => `cc-search:${resolveClientIp(req)}`,
  message: { error: "Too many searches. Please wait a few minutes and try again." },
});
const closingRegisterLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: (req) => `cc-register:${resolveClientIp(req)}`,
  message: { error: "Too many attempts. Please wait 15 minutes and try again." },
});

// Application email verification codes — 15 requests per 15 minutes per real
// visitor IP (sending and checking codes share it). The service also allows at
// most 5 codes per email address per 10 minutes and 5 tries per code.
const emailCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: (req) => `email-code:${resolveClientIp(req)}`,
  message: { error: "Too many verification requests. Please wait 15 minutes and try again." },
});

// 3. Public Form / Submission Limiter — 30 submissions per 15 minutes per IP
const submissionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Submission rate limit exceeded. Please wait a few minutes before trying again." },
});

// 4. Real-Time Chat & Polling Limiter — 60 requests per 1 minute per IP
const chatLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "You are sending chat messages too rapidly. Please slow down." },
});

// 5. Administrative & Bulk Operations Limiter — 60 requests per 15 minutes per IP
const bulkActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Rate limit exceeded for administrative batch operations. Please try again later." },
});

// Applicant verification reads and recorded calls, per signed-in user (runs after authenticate).
// Enough for a day of calls; slows down anyone copying a state's list in bulk.
const verificationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: (req) => `verify:${(req as Request).user?.userId || resolveClientIp(req)}`,
  message: { error: "Too many requests. Please wait a few minutes and try again." },
});

// Live phone test on verification calls (public /check page). Keyed on the
// real visitor IP; generous because many applicants may share a proxy address.
// Codes are 6 digits and live for 10 minutes, so guessing one is impractical.
const phoneTestPublicLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: Math.max(10, Number(process.env.PHONE_TEST_RATE_LIMIT_MAX) || 120),
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: (req) => `phone-test:${resolveClientIp(req)}`,
  message: { error: "Too many tries. Please wait a few minutes and try again." },
});

// The call form polls the phone test every few seconds while it is live.
const phoneTestPollLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  keyGenerator: (req) => `phone-test-poll:${(req as Request).user?.userId || resolveClientIp(req)}`,
  message: { error: "Too many requests. Please wait a few minutes and try again." },
});

// Backward-compatibility aliases
const limiter = generalLimiter;

app.use(generalLimiter);
// Before every route: staff roles need a 2FA session (middleware/auth.ts).
app.use(enforceMfa);

function keepPath(req: Request, _res: Response, next: NextFunction) {
  req.url = req.originalUrl;
  next();
}

// Applied to every proxy below. Without a timeout, a hung service would hold
// gateway connections open indefinitely. 60s leaves room for file uploads.
const PROXY_TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS) || 60_000;
const PROXY_DEFAULTS = {
  proxyTimeout: PROXY_TIMEOUT_MS,
  timeout: PROXY_TIMEOUT_MS,
  on: {
    error: (err: Error, req: any, res: any) => {
      console.error(`[api-gateway] Proxy error for ${req?.method} ${req?.originalUrl || req?.url}:`, err.message);
      // res is a socket for websocket upgrades; only answer real HTTP responses
      if (res && typeof res.writeHead === "function" && !res.headersSent) {
        const timedOut = /timeout|ETIMEDOUT|ESOCKETTIMEDOUT/i.test(err.message);
        res.writeHead(timedOut ? 504 : 502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "The service is temporarily unavailable. Please try again." }));
      }
    },
  },
};

// ─────────────────────────────────────────────
// HEALTH
// ─────────────────────────────────────────────
const healthHandler = (_req: Request, res: Response) => {
  res.json({
    status: "ok",
    service: "api-gateway",
    timestamp: new Date().toISOString(),
  });
};
app.get("/health", healthHandler);
app.get("/api/health", healthHandler); // alias: uptime checkers often use the /api prefix

// ─────────────────────────────────────────────
// MONITORING — browser error intake + daily report
// ─────────────────────────────────────────────
app.use("/api/monitoring", monitoringRouter);

// ─────────────────────────────────────────────
// SWAGGER API DOCUMENTATION (QA testing endpoints)
// ─────────────────────────────────────────────
// The docs list every endpoint (admin ones included). They are off unless
// API_DOCS_ENABLED=true, and even then require an admin login except when
// NODE_ENV=development (local work).
if (process.env.API_DOCS_ENABLED === "true") {
  const docsGuard = process.env.NODE_ENV === "development" ? [] : [authenticate, requireRole("admin")];
  app.use("/api-docs", ...docsGuard, swaggerUi.serve, swaggerUi.setup(swaggerSpec));
  app.get("/api-docs.json", ...docsGuard, (_req, res) => {
    res.json(swaggerSpec);
  });
}

// ─────────────────────────────────────────────
// AUTH — public
// ─────────────────────────────────────────────
app.post(
  "/api/auth/login",
  loginLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/auth/refresh",
  limiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/auth/logout",
  sessionLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/auth/set-password",
  credentialLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/auth/resend-setup",
  credentialLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/auth/forgot-password",
  credentialLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/auth/reset-password",
  credentialLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/auth/verify",
  sessionLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
// Two-step verification during sign-in (no session yet: the mfaToken from
// /api/auth/login or /api/auth/set-password is checked by auth-service).
app.post(
  ["/api/auth/mfa/setup/start", "/api/auth/mfa/setup/confirm", "/api/auth/mfa/verify"],
  loginLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
// Reset a user's 2FA (lost phone). Admin only; never their own (checked by auth-service).
app.post(
  "/api/auth/admin/mfa/reset",
  credentialLimiter,
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/auth/admin/resend-setup/bulk",
  bulkActionLimiter,
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/auth/admin/resend-setup",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/auth/admin/setup-token/:email",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
// Staff sign-in activity (admin only, read-only).
app.get(
  ["/api/auth/admin/staff-logins", "/api/auth/admin/staff-logins/:userId"],
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);

// AUTH — protected
app.patch(
  "/api/auth/change-password",
  credentialLimiter,
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: AUTH_SERVICE_URL, changeOrigin: true }),
);
// Current user's role, scope and portal permissions (auth-service GET /auth/me).
// The frontend reads these instead of decoding the token or keeping role lists.
app.get(
  "/api/me",
  sessionLimiter,
  authenticate,
  keepPath,
  createProxyMiddleware({
    ...PROXY_DEFAULTS,
    target: AUTH_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/api/me": "/auth/me" },
  }),
);

// ─────────────────────────────────────────────
// CLOSING CEREMONY (user-service)
// ─────────────────────────────────────────────
app.get(
  "/api/closing-ceremony/members",
  closingSearchLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/closing-ceremony/registrations",
  closingRegisterLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/closing-ceremony/admin/registrations",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// APPLICATIONS
// ─────────────────────────────────────────────
app.post(
  "/api/applications",
  submissionLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Public: the apply page reports a referral link being opened. Stores the
// code and a one-way visitor hash only.
app.post(
  "/api/applications/referrals/click",
  referralClickLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Public: the /check page during a verification call. The code read out on
// the call is the only key; nothing about the applicant is returned.
app.post(
  ["/api/applications/phone-test/open", "/api/applications/phone-test/submit"],
  phoneTestPublicLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Government ID upload for /apply (public). The service checks and stores the
// file privately and returns only an id. The multipart body is streamed through.
// Public: email verification for the application form (layer 4)
app.get(
  "/api/applications/email-challenges/config",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  ["/api/applications/email-challenges", "/api/applications/email-challenges/verify"],
  emailCodeLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/applications/id-document",
  idUploadLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// View an application's ID (admin only). Every view is logged by the service.
app.get(
  "/api/applications/:id/id-document",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// ── EEWYLA REFEREE VERIFICATION ROUTES ──
// Referee micro-form (public)
app.get(
  "/api/applications/referee-form/:token",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/applications/referee-form/:token",
  submissionLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Messaging provider webhooks (public callback)
app.post(
  "/api/applications/webhooks/messaging",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Referee background worker trigger (admin only)
app.post(
  "/api/applications/referee-jobs/run",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Replace referee within permitted window
app.put(
  "/api/applications/:id/referees/:refereeId",
  submissionLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Messages sent to an applicant: SMS and email log (admin only)
app.get(
  "/api/applications/:id/messages",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Get application referee verification details (admin only)
app.get(
  "/api/applications/:id/referee-verification",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Applicant Verification Team: shortlisted applicants in the verifier's own state
// (admins: any). Scope, columns and access logging are enforced by the service.
app.get(
  [
    "/api/verification/rubric",
    "/api/verification/applications",
    "/api/verification/applications/:id",
    "/api/verification/applications/:id/attempts",
  ],
  authenticate,
  requireRole("applicant_verifier", "admin"),
  verificationLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Record a verification call (insert-only; the service validates it against the rubric).
app.post(
  "/api/verification/applications/:id/attempts",
  authenticate,
  requireRole("applicant_verifier", "admin"),
  verificationLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Call bookings: book, move or cancel (verifier who booked, or admin; the
// service checks who may change what).
app.post(
  ["/api/verification/applications/:id/booking", "/api/verification/applications/:id/booking/cancel"],
  authenticate,
  requireRole("applicant_verifier", "admin"),
  verificationLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Preferred training site agreed on the call (the service checks scope,
// status, booking lock and the allowed sites, and logs each change).
app.put(
  "/api/verification/applications/:id/training-site",
  authenticate,
  requireRole("applicant_verifier", "admin"),
  verificationLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Release an applicant from the verifier who has them (admin only).
app.post(
  "/api/verification/applications/:id/booking/release",
  authenticate,
  requireRole("admin"),
  verificationLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Bookings per verifier (admin only). Counts by email, no applicant data.
app.get(
  "/api/verification/bookings/summary",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Live phone test: start one (verifier) and poll its result.
app.get(
  "/api/verification/applications/:id/phone-test",
  authenticate,
  requireRole("applicant_verifier", "admin"),
  phoneTestPollLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/verification/applications/:id/phone-test",
  authenticate,
  requireRole("applicant_verifier", "admin"),
  verificationLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Referral counts per code (admin only). Codes and counts, no personal data.
app.get(
  "/api/applications/referrals/summary",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// A verifier's own referral numbers (their code is looked up by identity).
app.get(
  "/api/applications/referrals/mine",
  authenticate,
  requireRole("applicant_verifier", "admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Applicant CSV export (admin only). Must come before GET /api/applications/:id
// so "export" is not read as an application id. Every export is logged by the service.
app.get(
  "/api/applications/export",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/applications",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/applications/status/:status",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/applications/:id",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// ADMIN — applications analytics
app.get(
  "/api/applications/admin/analytics",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: APPLICATIONS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/applications/:id/rescue",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/applications/bulk-email",
  bulkActionLimiter,
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  ["/api/applications/:id/email", "/api/applications/:id/send-email", "/api/admin/applications/:id/send-email", "/api/admin/applications/:id/email"],
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.patch(
  "/api/applications/:id",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.delete(
  "/api/applications/:id",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// ─────────────────────────────────────────────
// COOPERATIVE
// ─────────────────────────────────────────────
app.get(
  "/api/cooperative",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/cooperative",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.delete(
  "/api/cooperative/:id([0-9a-fA-F-]{36})",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/cooperative/:id([0-9a-fA-F-]{36})",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/cooperative/:id/announcements",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/cooperative/:id/announcements",
  authenticate,
  requireRole("admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.delete(
  "/api/cooperative/:id/announcements/:announcementId",
  authenticate,
  requireRole("admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/cooperative/announcements/broadcast",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/cooperative/announcements/broadcast",
  optionalAuthenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.patch(
  "/api/cooperative/announcements/:announcementId",
  authenticate,
  requireRole("admin", "sub_admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.delete(
  "/api/cooperative/announcements/:announcementId",
  authenticate,
  requireRole("admin", "sub_admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.patch(
  "/api/cooperative/:id([0-9a-fA-F-]{36})",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/cooperative/check-status",
  publicFormLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/cooperative/join",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/cooperative/members",
  authenticate,
  requireRole("admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/cooperative/members/status/:status",
  authenticate,
  requireRole("admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/cooperative/members/me",
  authenticate,
  requireRole("admin", "coordinator", "trainer", "lead_trainer", "trainee"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/cooperative/members/me/payments",
  authenticate,
  requireRole("admin", "coordinator", "trainer", "lead_trainer", "trainee"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/cooperative/members/:id",
  authenticate,
  requireRole("admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/cooperative/by-application/:applicationId",
  authenticate,
  requireRole("admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.patch(
  "/api/cooperative/members/:id",
  authenticate,
  requireRole("admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Decline / remove a pending member (coordinator page). The service limits
// coordinators to members in their own LGA.
app.delete(
  "/api/cooperative/members/:id",
  authenticate,
  requireRole("admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/cooperative/stats",
  authenticate,
  requireRole("admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

app.post(
  "/api/cooperative/payment/initialize",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/cooperative/payment/verify",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

app.post(
  "/api/cooperative/withdraw",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/cooperative/payout",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// ─────────────────────────────────────────────
// WORKSHOP & PAYSTACK INTEGRATION (applications-service)
// ─────────────────────────────────────────────
app.get(
  "/api/workshops/:slug/admin/registrations",
  authenticate,
  requireRole("admin", "sub_admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

app.post(
  "/api/workshops/:slug/payments/reconcile",
  authenticate,
  requireRole("admin", "sub_admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

app.use(
  "/api/workshops",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// ─────────────────────────────────────────────
// EEWYLA PUBLIC EVENTS & REGISTRATIONS (applications-service)
// ─────────────────────────────────────────────
app.get(
  "/api/events/:eventSlug/admin/registrations",
  authenticate,
  requireRole("admin", "sub_admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

app.use(
  "/api/events",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Central Payments & Webhooks
app.use(
  "/api/payments",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// Funding Desk — Opportunities & Materials
// Public reads work without a login; a valid token (if sent) is verified here so
// the service can trust x-user-role for admin actions (see fundingDesk.ts).
app.use(
  "/api/funding-desk",
  optionalAuthenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);


// ─────────────────────────────────────────────
// SHOP SERVICE
// ─────────────────────────────────────────────
app.get(
  "/api/shop/products",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: SHOP_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/api/shop": "" },
  }),
);
app.post(
  ["/api/shop/checkout", "/api/shop/checkout/*"],
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: SHOP_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/api/shop": "" },
  }),
);
app.get(
  "/api/shop/orders/:ref",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: SHOP_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/api/shop": "" },
  }),
);

// Admin endpoints (Role guarded)
app.get(
  "/api/shop/admin/orders",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: SHOP_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/api/shop": "" },
  }),
);
app.patch(
  "/api/shop/admin/orders/:id/status",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: SHOP_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/api/shop": "" },
  }),
);
app.post(
  "/api/shop/admin/products",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: SHOP_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/api/shop": "" },
  }),
);
app.patch(
  "/api/shop/admin/products/:id",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: SHOP_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/api/shop": "" },
  }),
);
app.get(
  "/api/shop/admin/stats",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: SHOP_SERVICE_URL,
    changeOrigin: true,
    pathRewrite: { "^/api/shop": "" },
  }),
);


// ─────────────────────────────────────────────
// COMPLAINTS
// ─────────────────────────────────────────────
app.post(
  "/api/complaints",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/complaints/:trackingCode",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: APPLICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// ─────────────────────────────────────────────
// CONTACT & NEWSLETTER
// ─────────────────────────────────────────────
app.post(
  "/api/contact",
  publicFormLimiter,
  contactLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: NOTIFICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/newsletter/subscribe",
  publicFormLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: NOTIFICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.delete(
  "/api/newsletter/unsubscribe",
  publicFormLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: NOTIFICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// ─────────────────────────────────────────────
// BLOG POSTS (Public GET, Protected POST/PATCH/DELETE)
// ─────────────────────────────────────────────
app.get(
  "/api/blog*",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: NOTIFICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/blog*",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: NOTIFICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.patch(
  "/api/blog*",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: NOTIFICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.delete(
  "/api/blog*",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: NOTIFICATIONS_SERVICE_URL,
    changeOrigin: true,
  }),
);

// ─────────────────────────────────────────────
// USERS
// IMPORTANT: sub-path routes (/id-document/meta,
// /id-document) must come BEFORE /:id so Express
// does not swallow "id-document" as a user ID.
// ─────────────────────────────────────────────
// Cohort review (admin only): members of a closed cohort with their LMS
// activity, and releasing those who took no part for an interview for the
// open cohort. user-service checks the role and the rules again.
app.get(
  "/api/cohort-review",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/cohort-review/releases",
  authenticate,
  requireRole("admin"),
  bulkActionLimiter,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/users",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer", "corper", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/users",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/users/bulk-email",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/users/trainers/email",
  authenticate,
  requireRole("admin", "sub_admin", "lead_trainer", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/users/bulk-status",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
// Referral links (personal /apply?ref=CODE codes). user-service checks again.
// /me/referral-code has two path segments, so the generic GET /api/users/:id
// below never catches it.
app.get(
  "/api/users/me/referral-code",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/users/referral-owners",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/users/:id/referral-code",
  authenticate,
  requireRole("admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);

// ADMIN — aggregated results for quizzes and exams
app.get(
  "/api/admin/results",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  async (req: Request, res: Response) => {
    try {
      const headers = internalCallHeaders(req);
      const timeout = () => AbortSignal.timeout(15000);

      const [quizResp, examResp] = await Promise.all([
        fetchFn(`${LMS_SERVICE_URL}/api/lms/quizzes/admin/attempts`, { headers, signal: timeout() }),
        fetchFn(`${LMS_SERVICE_URL}/api/lms/exams/admin/sessions`, { headers, signal: timeout() }),
      ]);

      const quizAttempts = quizResp && quizResp.ok ? await quizResp.json() : [];
      const examSessions = examResp && examResp.ok ? await examResp.json() : [];

      // Look up only the users that appear in the results (previously the first
      // 1,000 users were fetched, so anyone beyond that showed with no name).
      const userIds = [
        ...new Set(
          [...(quizAttempts || []), ...(examSessions || [])]
            .map((r: any) => r?.userId)
            .filter((id: unknown): id is string => typeof id === "string" && id.length > 0)
        ),
      ];
      const userMap = new Map<string, any>();
      for (let i = 0; i < userIds.length; i += 1000) {
        const lookupResp = await fetchFn(`${USER_SERVICE_URL}/users/lookup-by-ids`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ ids: userIds.slice(i, i + 1000) }),
          signal: timeout(),
        });
        if (!lookupResp?.ok) {
          console.error(`[api-gateway] admin results: user lookup failed (${lookupResp?.status})`);
          continue;
        }
        const lookupData = await lookupResp.json();
        for (const u of lookupData?.data ?? []) userMap.set(u.id, u);
      }

      const combined: any[] = [];

      for (const a of quizAttempts || []) {
        const u: any = userMap.get(a.userId) || {};
        combined.push({
          kind: "quiz",
          title: a.quizTitle,
          userId: a.userId,
          fullName: u.firstName ? `${u.firstName} ${u.lastName}` : null,
          email: u.email ?? null,
          score: a.score,
          passed: a.passed,
          date: a.attemptedAt,
        });
      }

      for (const s of examSessions || []) {
        const u: any = userMap.get(s.userId) || {};
        combined.push({
          kind: "exam",
          title: s.examTitle,
          userId: s.userId,
          fullName: u.firstName ? `${u.firstName} ${u.lastName}` : null,
          email: u.email ?? null,
          score: s.score ?? null,
          mcqScore: s.mcqScore ?? null,
          status: s.status,
          date: s.submittedAt ?? s.startedAt,
          isFullyMarked: s.isFullyMarked,
        });
      }

      return res.json({ results: combined });
    } catch (err) {
      console.error("[api-gateway] admin results error:", err);
      return res.status(500).json({ error: "Failed to fetch admin results" });
    }
  },
);


app.post(
  "/api/users/:id/kyc-submit",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/users/:id/kyc-status",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/users/:id/kyc-details",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/users/kyc/files/download",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/users/kyc/webhook/:provider",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);

app.patch(
  "/api/users/:id/id-document",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/users/:id/id-document/meta",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/users/:id/id-document",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/users/:id/kyc-verify",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);

// Generic user CRUD — after sub-paths
app.get(
  "/api/users/:id",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/users/:id",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.delete(
  "/api/users/:id",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// COHORTS
// ─────────────────────────────────────────────
app.get(
  "/api/cohorts/active/analytics",
  authenticate,
  requireRole("admin", "sub_admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/cohorts/:id/analytics",
  authenticate,
  requireRole("admin", "sub_admin", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/cohorts",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/cohorts",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/cohorts/:id",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/cohorts/:id",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/cohorts/:id/enrol",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/cohorts/:id/notify-group-assignment",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/cohorts/:id/groups",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/cohorts/:id/groups",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/groups/:id",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/cohorts/:cohortId/groups/:groupId/members",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Groups A–Z allocation (preview with dryRun, or apply)
app.post(
  "/api/cohorts/:id/groups/auto-allocate",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
// Move a member between a trainee place and a proxy place
app.patch(
  "/api/cohorts/:cohortId/groups/:groupId/members/:userId",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.patch(
  "/api/cohorts/:cohortId/groups/:groupId",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.delete(
  "/api/cohorts/:cohortId/groups/:groupId",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.delete(
  "/api/cohorts/:cohortId/groups/:groupId/members/:userId",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  "/api/groups/:id/members",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.post(
  "/api/cohorts/:cohortId/groups/:groupId/trainers",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.delete(
  "/api/cohorts/:cohortId/groups/:groupId/trainers/:trainerId",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
app.get(
  ["/api/trainers/my-schedules", "/api/users/trainers/my-schedules"],
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS,
    target: USER_SERVICE_URL,
    changeOrigin: true,
  }),
);
// ─────────────────────────────────────────────
// LMS — weeks
// ─────────────────────────────────────────────
// Who may create/edit LMS content (weeks, lessons, quizzes, exams, sessions)
const LMS_STAFF_ROLES = ["admin", "sub_admin", "trainer", "lead_trainer"] as const;
// Who may read another user's LMS progress / results
const LMS_VIEWER_ROLES = ["admin", "sub_admin", "trainer", "lead_trainer", "corper", "coordinator"] as const;

app.get(
  "/api/lms/weeks",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/weeks",
  authenticate,
  requireRole(...LMS_STAFF_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/weeks/:id",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/lms/weeks/:id",
  authenticate,
  requireRole(...LMS_STAFF_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// LMS — Master Curriculum & Cohort Schedules
// ─────────────────────────────────────────────
app.use(
  "/api/lms/curriculum",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// LMS — lessons
// ─────────────────────────────────────────────
app.get(
  "/api/lms/lessons/:id",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/lessons",
  authenticate,
  requireRole(...LMS_STAFF_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/lms/lessons/:id",
  authenticate,
  requireRole(...LMS_STAFF_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// LMS — progress
// NOTE: /cohort/:cohortId must come BEFORE /:userId
// ─────────────────────────────────────────────
app.post(
  "/api/lms/progress",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/progress/cohort/:cohortId",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/progress/user/:userId/summary",
  authenticate,
  requireSelfOrRole("userId", ...LMS_VIEWER_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/progress/:userId",
  authenticate,
  requireSelfOrRole("userId", ...LMS_VIEWER_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// LMS — sessions
// ─────────────────────────────────────────────
app.get(
  "/api/lms/sessions",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/sessions",
  authenticate,
  requireRole(...LMS_STAFF_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/lms/sessions/:id",
  authenticate,
  requireRole(...LMS_STAFF_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/sessions/:id/assign",
  authenticate,
  requireRole(...LMS_STAFF_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// LMS — stats
// ─────────────────────────────────────────────
app.get(
  "/api/lms/stats/summary",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// LMS — quizzes
// ─────────────────────────────────────────────
app.get(
  "/api/lms/quizzes/admin/attempts",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
// DELETE /api/lms/quizzes/admin/attempts (clear ALL attempts) was removed — EXM-02.
app.delete(
  "/api/lms/quizzes/admin/attempts/:id",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/quizzes/week/:weekId",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/quizzes/user/:userId/passed",
  authenticate,
  requireSelfOrRole("userId", ...LMS_VIEWER_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/quizzes/:id",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/quizzes",
  authenticate,
  requireRole(...LMS_STAFF_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/lms/quizzes/:id",
  authenticate,
  requireRole(...LMS_STAFF_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/quizzes/:id/attempt",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/quizzes/:id/attempts/:userId",
  authenticate,
  requireSelfOrRole("userId", ...LMS_VIEWER_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// LMS — exams
// IMPORTANT: specific sub-paths (sessions, questions,
// answers) must come BEFORE /:id routes
// ─────────────────────────────────────────────
app.get(
  "/api/lms/exams",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/exams",
  authenticate,
  requireRole(...LMS_STAFF_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/exams/sessions/:sessionId/result",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/exams/sessions/:sessionId/answers",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/lms/exams/sessions/:sessionId/autosave",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/exams/sessions/:sessionId/submit",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/exams/sessions/:sessionId/violations",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/lms/exams/questions/:questionId",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.delete(
  "/api/lms/exams/questions/:questionId",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/lms/exams/answers/:answerId/mark",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/exams/eligibility",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/exams/admin/eligibility-overrides",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/exams/admin/eligibility-override",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.delete(
  "/api/lms/exams/admin/eligibility-override/:overrideId",
  authenticate,
  requireRole("admin", "sub_admin"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/exams/admin/sessions",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.delete(
  "/api/lms/exams/admin/sessions/:sessionId",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.delete(
  "/api/lms/exams/admin/user/:userId/exam/:examId",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/exams/admin/user/:userId/sessions",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/exams/:id",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/lms/exams/:id",
  authenticate,
  requireRole(...LMS_STAFF_ROLES),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/exams/:id/quiz-requirements",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/exams/:id/questions",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/exams/:id/questions",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/exams/:id/sessions/start",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/exams/:id/sessions",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// LMS — week 12 attendance
// ─────────────────────────────────────────────
app.post(
  "/api/lms/week12/codes",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/week12/codes/:cohortId",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/week12/checkin",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/week12/admin/checkin",
  authenticate,
  // Same roles the Corper Hub / Week 12 pages are shown to (admin/layout.tsx).
  requireRole("admin", "sub_admin", "trainer", "lead_trainer", "corper", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.delete(
  "/api/lms/week12/admin/checkin",
  authenticate,
  // Same roles the Corper Hub / Week 12 pages are shown to (admin/layout.tsx).
  requireRole("admin", "sub_admin", "trainer", "lead_trainer", "corper", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/week12/checkins/:cohortId",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/week12/checkins/:cohortId/:userId",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// WEEKLY PRACTICAL ATTENDANCE CHECK-INS
// ─────────────────────────────────────────────
app.get(
  "/api/lms/practical/checkins/:cohortId",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/practical/checkins",
  authenticate,
  // corper could already DELETE practical check-ins; let them record them too.
  requireRole("admin", "sub_admin", "trainer", "lead_trainer", "corper", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/practical/checkins/user/:userId",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.delete(
  "/api/lms/practical/checkins/:cohortId",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer", "corper", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.delete(
  "/api/lms/practical/checkins/user/:userId",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer", "corper", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/practical/code",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/practical/code/user/:userId",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/practical/verify-code",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer", "corper", "coordinator"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// LMS — appeals
// ─────────────────────────────────────────────
app.get(
  "/api/lms/appeals",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/appeals/user/:userId",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/appeals",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/lms/appeals/:id",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// PLATFORM VIDEO TUTORIALS
// ─────────────────────────────────────────────
app.get(
  "/api/lms/tutorials",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/tutorials",
  authenticate,
  requireRole("admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/lms/tutorials/:id",
  authenticate,
  requireRole("admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.delete(
  "/api/lms/tutorials/:id",
  authenticate,
  requireRole("admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// RECOMMENDED READINGS
// ─────────────────────────────────────────────
app.get(
  "/api/lms/readings*",
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/readings",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.patch(
  "/api/lms/readings/:id",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.delete(
  "/api/lms/readings/:id",
  authenticate,
  requireRole("admin", "sub_admin", "trainer", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// LMS — TRAINER LESSON REPORTS & DELIVERY GATE
// ─────────────────────────────────────────────
app.post(
  "/api/lms/trainer-reports",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/trainer-reports/my-reports",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/trainer-reports/progression-status",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.get(
  "/api/lms/trainer-reports/admin/all",
  authenticate,
  requireRole("admin", "sub_admin", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/trainer-reports/:id/epa-confirm",
  authenticate,
  requireRole("admin", "sub_admin", "lead_trainer"),
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/trainer-reports/:id/mark-delivered",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.use(
  "/api/lms/trainer-reports",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);


// ─────────────────────────────────────────────
// TRAINER SUPPORT TICKETS (user-service) — signed-in users only;
// the service decides who is staff from the role the gateway sets
// ─────────────────────────────────────────────
app.post(
  "/api/tickets",
  submissionLimiter,
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
// Staff queue — declared explicitly; the bare path is not proxied by app.use below
app.get(
  "/api/tickets",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);
app.use(
  "/api/tickets",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// SUPPORT LIVE CHAT (user-service)
// ─────────────────────────────────────────────
// Visitors use it without logging in; staff send their token so user-service can
// allow listing threads, agent replies, status changes and takeover (see chat.ts).
app.use(
  "/api/support-chat",
  optionalAuthenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: USER_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// LMS COMMUNITY Q&A & REAL-TIME CHAT
// ─────────────────────────────────────────────
app.post(
  "/api/lms/community/chat/:channelId",
  chatLimiter,
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.post(
  "/api/lms/community/questions",
  submissionLimiter,
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);
app.use(
  "/api/lms/community",
  authenticate,
  keepPath,
  createProxyMiddleware({ ...PROXY_DEFAULTS, target: LMS_SERVICE_URL, changeOrigin: true }),
);

// ─────────────────────────────────────────────
// 404
// ─────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: "Route not found" });
});

app.listen(PORT, () => {
  console.log(`[api-gateway] Running on port ${PORT}`);
});
