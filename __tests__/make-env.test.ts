/**
 * deploy/make-env.mjs (A1): worker.env carries what the worker needs to
 * e-mail the owners about a lost Instagram connection — RESEND_API_KEY,
 * EMAIL_FROM, the app's address for the link (NEXTAUTH_URL) and German
 * (DEFAULT_LOCALE) — next to everything it had before. EMAIL_FROM is the
 * bare address in both files (B9): the sender name is the product's own,
 * from lib/brand.ts. The app review sign-in (B1) goes to vercel.env only,
 * its password as a hash, and OPERATOR_EMAILS (B2) to both files.
 *
 * Runs the script on a throwaway folder in the OS temp directory with
 * made-up values; nothing is sent anywhere.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyReviewPassword } from "../lib/review-login/password";

const SCRIPT = path.join(__dirname, "..", "deploy", "make-env.mjs");
const KEY = "re_madeUpForThisTest123";
let dir: string;
let output: string;

function readEnv(name: string): Record<string, string> {
  return Object.fromEntries(
    readFileSync(path.join(dir, name), "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
  );
}

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "openreply-make-env-"));
  writeFileSync(
    path.join(dir, "meine-zugangsdaten.env"),
    [
      "APP_URL=https://dm.example.test",
      "LOGIN_EMAIL=owner@example.test",
      "DATABASE_URL=postgresql://user:made-up@db.example.test/app?sslmode=require",
      "REDIS_URL=redis://default:made-up@redis.example.test:6379",
      `RESEND_API_KEY=${KEY}`,
      "",
    ].join("\n")
  );
  output = execFileSync(process.execPath, [SCRIPT, dir], { encoding: "utf8" });
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("worker.env", () => {
  it("has the e-mail settings and the app's address for the alert", () => {
    const worker = readEnv("worker.env");
    expect(worker).toMatchObject({
      NEXTAUTH_URL: "https://dm.example.test",
      RESEND_API_KEY: KEY,
      EMAIL_FROM: "onboarding@resend.dev",
      DEFAULT_LOCALE: "de",
    });
  });

  it("keeps everything the worker had before", () => {
    const worker = readEnv("worker.env");
    expect(worker).toMatchObject({
      NODE_ENV: "production",
      TZ: "UTC",
      COMMENT_POLL_INTERVAL_MS: "1800000",
      COMMENT_POLL_MEDIA_LIMIT: "30",
      DATABASE_URL: "postgresql://user:made-up@db.example.test/app?sslmode=require",
      REDIS_URL: "redis://default:made-up@redis.example.test:6379",
    });
    expect(worker.ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/);
    // The worker needs no cron secret.
    expect(worker).not.toHaveProperty("CRON_SECRET");
  });

  it("gives the web app the bare sender address too, and prints no secret", () => {
    const vercel = readEnv("vercel.env");
    expect(vercel.EMAIL_FROM).toBe("onboarding@resend.dev");
    expect(vercel.RESEND_API_KEY).toBe(KEY);
    expect(output).not.toContain(KEY);
    expect(output).not.toContain("made-up");
  });
});

// B1 and B2 (Meta submission plan, part B): the app review sign-in and the
// operators. REVIEW_LOGIN_* reach vercel.env only, of the password only its
// hash, and the hash stays the same on a rerun while the password does.
// OPERATOR_EMAILS (the login address) reaches both files.
describe("the app review sign-in", () => {
  const BASE = [
    "APP_URL=https://dm.example.test",
    "LOGIN_EMAIL=owner@example.test",
    "DATABASE_URL=postgresql://user:made-up@db.example.test/app?sslmode=require",
    "REDIS_URL=redis://default:made-up@redis.example.test:6379",
    `RESEND_API_KEY=${KEY}`,
  ];
  const PASSWORD = "madeUp-Review-Password-0123";
  const day = (offsetDays: number) =>
    new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
  const UNTIL = day(70);
  const folders: string[] = [];

  function folder(lines: string[]): string {
    const created = mkdtempSync(path.join(tmpdir(), "openreply-make-env-review-"));
    folders.push(created);
    writeFileSync(path.join(created, "meine-zugangsdaten.env"), [...BASE, ...lines, ""].join("\n"));
    return created;
  }

  // The script's output and exit code; it never throws for exit 2.
  function run(target: string): { status: number; stdout: string } {
    try {
      return { status: 0, stdout: execFileSync(process.execPath, [SCRIPT, target], { encoding: "utf8" }) };
    } catch (error) {
      const failed = error as { status: number; stdout: string };
      return { status: failed.status, stdout: String(failed.stdout) };
    }
  }

  function envOf(target: string, name: string): Record<string, string> {
    return Object.fromEntries(
      readFileSync(path.join(target, name), "utf8")
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
    );
  }

  const review = (overrides: Record<string, string> = {}) =>
    Object.entries({
      REVIEW_LOGIN_EMAIL: "reviewer@example.test",
      REVIEW_LOGIN_PASSWORD: PASSWORD,
      REVIEW_LOGIN_UNTIL: UNTIL,
      ...overrides,
    }).map(([key, value]) => `${key}=${value}`);

  afterAll(() => {
    for (const created of folders) rmSync(created, { recursive: true, force: true });
  });

  it("writes the three values to vercel.env only, the password as a hash that verifies", async () => {
    const target = folder(review());
    const { status, stdout } = run(target);
    expect(status).toBe(0);
    const vercel = envOf(target, "vercel.env");
    const worker = envOf(target, "worker.env");
    expect(vercel.REVIEW_LOGIN_EMAIL).toBe("reviewer@example.test");
    expect(vercel.REVIEW_LOGIN_UNTIL).toBe(UNTIL);
    expect(vercel.REVIEW_LOGIN_PASSWORD_HASH).toMatch(/^scrypt:32768:8:1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
    expect(await verifyReviewPassword(PASSWORD, vercel.REVIEW_LOGIN_PASSWORD_HASH)).toBe(true);
    for (const key of ["REVIEW_LOGIN_EMAIL", "REVIEW_LOGIN_PASSWORD_HASH", "REVIEW_LOGIN_UNTIL", "REVIEW_LOGIN_PASSWORD"]) {
      expect(worker, key).not.toHaveProperty(key);
    }
    expect(vercel).not.toHaveProperty("REVIEW_LOGIN_PASSWORD");
    // The plaintext is in no file the script writes, nor on the screen.
    for (const name of ["vercel.env", "worker.env", ".intern.env"]) {
      expect(readFileSync(path.join(target, name), "utf8"), name).not.toContain(PASSWORD);
    }
    expect(stdout).not.toContain(PASSWORD);
    expect(stdout).not.toContain(vercel.REVIEW_LOGIN_PASSWORD_HASH);
    expect(stdout).toContain(`✓ Prüfer-Login an bis ${UNTIL}`);
  });

  it("keeps the hash on a rerun and makes a new one for a new password", () => {
    const target = folder(review());
    run(target);
    const first = envOf(target, "vercel.env").REVIEW_LOGIN_PASSWORD_HASH;
    run(target);
    expect(envOf(target, "vercel.env").REVIEW_LOGIN_PASSWORD_HASH).toBe(first);

    writeFileSync(
      path.join(target, "meine-zugangsdaten.env"),
      [...BASE, ...review({ REVIEW_LOGIN_PASSWORD: `${PASSWORD}-new` }), ""].join("\n")
    );
    run(target);
    expect(envOf(target, "vercel.env").REVIEW_LOGIN_PASSWORD_HASH).not.toBe(first);
  });

  it.each([
    ["only the address", ["REVIEW_LOGIN_EMAIL=reviewer@example.test"]],
    ["address and password", review().slice(0, 2)],
    ["password and date", review().slice(1)],
  ])("refuses a partial entry (%s): exit 2, no files", (_case, lines) => {
    const target = folder(lines);
    const { status, stdout } = run(target);
    expect(status).toBe(2);
    expect(stdout).toContain("Prüfer-Login nur teilweise eingetragen: Bitte alle drei oder keinen.");
    expect(existsSync(path.join(target, "vercel.env"))).toBe(false);
    expect(existsSync(path.join(target, "worker.env"))).toBe(false);
  });

  it.each([
    ["a password under 20 characters", { REVIEW_LOGIN_PASSWORD: "short-password-19ch" }],
    ["the login address", { REVIEW_LOGIN_EMAIL: "Owner@Example.test" }],
    ["no address", { REVIEW_LOGIN_EMAIL: "reviewer" }],
    ["an impossible date", { REVIEW_LOGIN_UNTIL: "2027-02-30" }],
    ["a date over a year ahead", { REVIEW_LOGIN_UNTIL: day(400) }],
  ])("refuses %s: exit 2, no files, no secret shown", (_case, overrides) => {
    const target = folder(review(overrides));
    const { status, stdout } = run(target);
    expect(status).toBe(2);
    expect(stdout).toContain("✗ Prüfer-Login:");
    expect(stdout).not.toContain(PASSWORD);
    expect(existsSync(path.join(target, "vercel.env"))).toBe(false);
  });

  it("writes a past date but says the sign-in is off", () => {
    const target = folder(review({ REVIEW_LOGIN_UNTIL: day(-2) }));
    const { status, stdout } = run(target);
    expect(status).toBe(0);
    expect(stdout).toContain("abgelaufen: Prüfer-Login ist aus");
    expect(envOf(target, "vercel.env").REVIEW_LOGIN_UNTIL).toBe(day(-2));
  });

  it("writes no REVIEW_LOGIN_* line when nothing is set, and otherwise only adds OPERATOR_EMAILS", () => {
    const target = folder([]);
    const { status, stdout } = run(target);
    expect(status).toBe(0);
    expect(stdout).toContain("· Prüfer-Login aus");
    const vercel = envOf(target, "vercel.env");
    const worker = envOf(target, "worker.env");
    expect(Object.keys(vercel).filter((key) => key.startsWith("REVIEW_LOGIN"))).toEqual([]);
    expect(Object.keys(vercel)).toEqual([
      "NEXTAUTH_URL",
      "NEXTAUTH_SECRET",
      "CRON_SECRET",
      "ENCRYPTION_KEY",
      "WEBHOOK_VERIFY_TOKEN",
      "DATABASE_URL",
      "REDIS_URL",
      "RESEND_API_KEY",
      "EMAIL_FROM",
      "ALLOWED_EMAILS",
      "OPERATOR_EMAILS",
      "META_GRAPH_API_VERSION",
      "DB_POOL_MAX",
      "HEALTH_STUCK_QUEUE_WAITING",
      "DEFAULT_LOCALE",
      "NEXT_TELEMETRY_DISABLED",
      "CHECKPOINT_DISABLE",
    ]);
    expect(Object.keys(worker)).toEqual([
      "NODE_ENV",
      "TZ",
      "NEXTAUTH_URL",
      "NEXTAUTH_SECRET",
      "ENCRYPTION_KEY",
      "DATABASE_URL",
      "REDIS_URL",
      "RESEND_API_KEY",
      "EMAIL_FROM",
      "DEFAULT_LOCALE",
      "OPERATOR_EMAILS",
      "META_GRAPH_API_VERSION",
      "COMMENT_POLL_INTERVAL_MS",
      "COMMENT_POLL_MEDIA_LIMIT",
      "DB_POOL_MAX",
      "CHECKPOINT_DISABLE",
      "FOLLOW_RECHECK_ACK_MESSAGE",
    ]);
  });

  it("gives both files the login address as OPERATOR_EMAILS", () => {
    const target = folder(review());
    run(target);
    expect(envOf(target, "vercel.env").OPERATOR_EMAILS).toBe("owner@example.test");
    expect(envOf(target, "worker.env").OPERATOR_EMAILS).toBe("owner@example.test");
  });
});

// S9-A2 (Meta submission plan, part B, Sammel-Stufe): "Impressum" and
// "Hilfe" in the legal links. LEGAL_IMPRINT_URL and HELP_URL reach vercel.env
// only, and only with a value of the right form; the worker shows no links.
describe("the legal links", () => {
  const BASE = [
    "APP_URL=https://dm.example.test",
    "LOGIN_EMAIL=owner@example.test",
    "DATABASE_URL=postgresql://user:made-up@db.example.test/app?sslmode=require",
    "REDIS_URL=redis://default:made-up@redis.example.test:6379",
    `RESEND_API_KEY=${KEY}`,
  ];
  const folders: string[] = [];

  /** Runs the script on a folder with these extra lines: its output and both files. */
  function runWith(lines: string[]) {
    const target = mkdtempSync(path.join(tmpdir(), "openreply-make-env-legal-"));
    folders.push(target);
    writeFileSync(path.join(target, "meine-zugangsdaten.env"), [...BASE, ...lines, ""].join("\n"));
    const stdout = execFileSync(process.execPath, [SCRIPT, target], { encoding: "utf8" });
    const env = (name: string): Record<string, string> =>
      Object.fromEntries(
        readFileSync(path.join(target, name), "utf8")
          .split("\n")
          .filter((line) => line.includes("="))
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
      );
    return { stdout, vercel: env("vercel.env"), worker: env("worker.env") };
  }

  afterAll(() => {
    for (const created of folders) rmSync(created, { recursive: true, force: true });
  });

  it("writes both to vercel.env only, after the other legal pages", () => {
    const { stdout, vercel, worker } = runWith([
      "LEGAL_PRIVACY_URL=https://example.test/privacy",
      "LEGAL_IMPRINT_URL=https://example.test/legal-notice",
      "HELP_URL=mailto:help@example.test",
    ]);
    expect(vercel.LEGAL_IMPRINT_URL).toBe("https://example.test/legal-notice");
    expect(vercel.HELP_URL).toBe("mailto:help@example.test");
    const keys = Object.keys(vercel);
    expect(keys.slice(keys.indexOf("LEGAL_PRIVACY_URL"), keys.indexOf("LEGAL_PRIVACY_URL") + 3)).toEqual([
      "LEGAL_PRIVACY_URL",
      "LEGAL_IMPRINT_URL",
      "HELP_URL",
    ]);
    expect(worker).not.toHaveProperty("LEGAL_IMPRINT_URL");
    expect(worker).not.toHaveProperty("HELP_URL");
    expect(stdout).toMatch(/✓ LEGAL_IMPRINT_URL\s+ok/);
    expect(stdout).toMatch(/✓ HELP_URL\s+ok/);
  });

  it("takes an https:// page as help too", () => {
    expect(runWith(["HELP_URL=https://example.test/help"]).vercel.HELP_URL).toBe(
      "https://example.test/help"
    );
  });

  it("writes neither line while both are empty", () => {
    const { stdout, vercel } = runWith(["LEGAL_IMPRINT_URL=", "HELP_URL="]);
    expect(vercel).not.toHaveProperty("LEGAL_IMPRINT_URL");
    expect(vercel).not.toHaveProperty("HELP_URL");
    expect(stdout).toMatch(/· LEGAL_IMPRINT_URL\s+leer/);
    expect(stdout).toMatch(/· HELP_URL\s+leer/);
  });

  it.each([
    ["http", "http://example.test/legal-notice", "http://example.test/help"],
    ["no address", "https://", "mailto:help"],
    ["mail for the legal notice, two addresses for help", "mailto:help@example.test", "mailto:a@example.test,b@example.test"],
  ])("leaves out a value with %s and says so, the rest is written", (_case, imprint, help) => {
    const { stdout, vercel } = runWith([`LEGAL_IMPRINT_URL=${imprint}`, `HELP_URL=${help}`]);
    expect(vercel).not.toHaveProperty("LEGAL_IMPRINT_URL");
    expect(vercel).not.toHaveProperty("HELP_URL");
    expect(vercel.NEXTAUTH_URL).toBe("https://dm.example.test");
    expect(stdout).toContain("✗ LEGAL_IMPRINT_URL        Format prüfen (https://…)");
    expect(stdout).toContain("✗ HELP_URL                 Format prüfen (https://… oder mailto:Adresse)");
  });
});
