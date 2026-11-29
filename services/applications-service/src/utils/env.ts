// Required secrets have no fallback values: a missing one stops the service at
// startup instead of silently running with a guessable default.
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`[applications-service] ${name} is not set — refusing to start.`);
  }
  return value;
}

// Mock (no-Paystack) payment flows auto-approve payments, so they are only
// allowed when NODE_ENV is explicitly "development". PM2 does not set NODE_ENV,
// so "unset" must never count as a safe environment.
export const MOCK_PAYMENTS_ALLOWED = process.env.NODE_ENV === "development";
