import { createHmac, timingSafeEqual } from "node:crypto";

// A launcher can grant one tab permission to stop this instance. The CLI's
// owner token stays in its private runtime file, outside the browser.
export function dashboardLaunchUrl(url: string, token: string) {
  const ticket = Date.now() + "." + crypto.randomUUID();
  const signature = createHmac("sha256", token).update(ticket).digest("hex");
  return url + "/#launch=" + ticket + "." + signature;
}

export function acceptLaunch(ticket: string, token: string, used: Map<string, number>) {
  const [time, nonce, signature] = ticket.split(".");
  const now = Date.now();
  for (const [key, expires] of used) if (expires < now) used.delete(key);
  if (!time || !nonce || !signature || used.has(nonce)) return false;
  const age = now - Number(time);
  if (!Number.isFinite(age) || age < 0 || age > 120_000) return false;
  const expected = createHmac("sha256", token).update(time + "." + nonce).digest();
  const supplied = Buffer.from(signature, "hex");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return false;
  used.set(nonce, Number(time) + 120_000);
  return true;
}
