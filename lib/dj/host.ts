import { verifyAdminSession } from "@/lib/auth";

/**
 * Hosting a party spends model tokens and controls a Spotify account, so it is limited to the
 * site owner's admin session. Local development is open so the app can be tried without setup.
 */
export async function isHost(request: Request): Promise<boolean> {
  if (process.env.NODE_ENV !== "production") return true;
  return Boolean(await verifyAdminSession(request.headers.get("cookie")));
}
