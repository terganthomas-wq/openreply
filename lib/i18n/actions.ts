"use server";

import { cookies } from "next/headers";
import { isLocale, LOCALE_COOKIE, localeCookieOptions } from "./locale";

export async function setLocale(value: string) {
  if (!isLocale(value)) throw new Error("Unsupported locale");
  const cookieStore = await cookies();
  // The same options as the proxy's /login?lang= and the reviewer sign-in.
  cookieStore.set(LOCALE_COOKIE, value, localeCookieOptions());
}
