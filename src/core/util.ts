import crypto from "node:crypto";

export const now = () => Date.now();
export const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export const randomId = (prefix: string, bytes = 9) => `${prefix}_${crypto.randomBytes(bytes).toString("base64url")}`;
export const orderId = () => "ORD-" + crypto.randomBytes(4).toString("hex").toUpperCase();

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * Travel time model (documented in ARCHITECTURE.md):
 *   4 min rider hand-off + road distance (1.3 x straight line) at 22 km/h average city speed.
 */
export function travelMinutes(km: number): number {
  return Math.round(4 + ((km * 1.3) / 22) * 60);
}

export const safeJson = <T>(s: string, fallback: T): T => {
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

export const inr = (n: number) => `₹${n.toLocaleString("en-IN")}`;
