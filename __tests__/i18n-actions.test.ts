import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => store }));

import { setLocale } from "../lib/i18n/actions";
import { getI18n } from "../lib/i18n/server";
import { LOCALE_COOKIE, localeCookieOptions } from "../lib/i18n";

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllEnvs());

describe("language preference", () => {
  it("renders a saved language on the server before hydration", async () => {
    store.get.mockReturnValue({ value: "zh-TW" });
    const { locale, t } = await getI18n();
    expect(store.get).toHaveBeenCalledWith(LOCALE_COOKIE);
    expect(locale).toBe("zh-TW");
    expect(t("Settings")).toBe("設定");
  });

  it("renders Brazilian Portuguese from the saved cookie", async () => {
    store.get.mockReturnValue({ value: "pt-BR" });
    const { locale, t } = await getI18n();
    expect(locale).toBe("pt-BR");
    expect(t("Settings")).toBe("Configurações");
  });

  it("renders Russian from the saved cookie", async () => {
    store.get.mockReturnValue({ value: "ru" });
    const { locale, t } = await getI18n();
    expect(locale).toBe("ru");
    expect(t("Settings")).toBe("Настройки");
  });

  it("renders German from the saved cookie", async () => {
    store.get.mockReturnValue({ value: "de" });
    const { locale, t } = await getI18n();
    expect(locale).toBe("de");
    expect(t("Settings")).toBe("Einstellungen");
  });

  it("falls back to English for an invalid cookie", async () => {
    vi.stubEnv("DEFAULT_LOCALE", undefined);
    store.get.mockReturnValue({ value: "unsupported" });
    expect((await getI18n()).locale).toBe("en");
  });

  it("uses the installation's DEFAULT_LOCALE until a language is saved", async () => {
    vi.stubEnv("DEFAULT_LOCALE", "de");
    store.get.mockReturnValue(undefined);
    const { locale, t } = await getI18n();
    expect(store.get).toHaveBeenCalledWith(LOCALE_COOKIE);
    expect(locale).toBe("de");
    expect(t("Settings")).toBe("Einstellungen");

    store.get.mockReturnValue({ value: "unsupported" });
    expect((await getI18n()).locale).toBe("de");
  });

  it("keeps a saved language over DEFAULT_LOCALE, English included", async () => {
    vi.stubEnv("DEFAULT_LOCALE", "de");
    store.get.mockReturnValue({ value: "en" });
    expect((await getI18n()).locale).toBe("en");
    store.get.mockReturnValue({ value: "zh-TW" });
    expect((await getI18n()).locale).toBe("zh-TW");
  });

  it("ignores an unsupported DEFAULT_LOCALE", async () => {
    store.get.mockReturnValue(undefined);
    for (const value of ["", "de-DE", "DE", "fr"]) {
      vi.stubEnv("DEFAULT_LOCALE", value);
      expect((await getI18n()).locale, value).toBe("en");
    }
  });

  it("persists only the language cookie, across routes and browser restarts", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await setLocale("zh-TW");
    expect(store.set).toHaveBeenCalledExactlyOnceWith(LOCALE_COOKIE, "zh-TW", {
      path: "/",
      maxAge: 31_536_000,
      sameSite: "lax",
      httpOnly: true,
      secure: true,
    });
  });

  it("saves German like any other language", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await setLocale("de");
    expect(store.set).toHaveBeenCalledExactlyOnceWith(LOCALE_COOKIE, "de", {
      path: "/",
      maxAge: 31_536_000,
      sameSite: "lax",
      httpOnly: true,
      secure: true,
    });
  });

  it("allows switching back to English during local development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    await setLocale("en");
    expect(store.set).toHaveBeenCalledWith(
      LOCALE_COOKIE,
      "en",
      expect.objectContaining({ secure: false }),
    );
  });

  // B2: the proxy's /login?lang= and the reviewer sign-in set the cookie
  // with the same helper.
  it("writes the options of the shared helper", async () => {
    for (const env of ["production", "development"]) {
      vi.stubEnv("NODE_ENV", env);
      store.set.mockClear();
      await setLocale("ru");
      expect(store.set).toHaveBeenCalledExactlyOnceWith(LOCALE_COOKIE, "ru", localeCookieOptions());
    }
  });

  it("rejects an unsupported locale without writing cookies", async () => {
    await expect(setLocale("en; path=/")).rejects.toThrow("Unsupported locale");
    expect(store.set).not.toHaveBeenCalled();
  });
});
