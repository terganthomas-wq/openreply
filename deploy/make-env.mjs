#!/usr/bin/env node
// Builds the env files for this deployment (Vercel web app + Oracle worker)
// from one file the operator fills in. Never prints a secret value.
//
//   node deploy/make-env.mjs <folder>
//
//   <folder>/meine-zugangsdaten.env  filled in by you (template on first run)
//   <folder>/.intern.env             app-internal secrets, generated ONCE.
//                                    Never delete: a new ENCRYPTION_KEY makes
//                                    every connected Instagram account unusable.
//   <folder>/vercel.env              paste into Vercel > Settings > Environment Variables
//   <folder>/worker.env              copied to the VM as ~/openreply/.env
//
// The app review sign-in (REVIEW_LOGIN_*, optional) goes into vercel.env
// only, its password only as a scrypt hash that stays the same on a rerun
// while the password does. The plaintext stays in meine-zugangsdaten.env.
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const dir = path.resolve(process.argv[2] ?? "zugangsdaten");
const userFile = path.join(dir, "meine-zugangsdaten.env");
const internFile = path.join(dir, ".intern.env");

const TEMPLATE = `# Deine Zugangsdaten für sustainabim DM (basiert auf OpenReply). Nur du füllst diese Datei aus.
# Nie in einen Chat kopieren und nie committen. Leer lassen, was noch fehlt.

# Adresse der Web-App, ohne Schrägstrich am Ende, z. B. https://dm.deine-domain.de
APP_URL=

# E-Mail-Adresse für den Dashboard-Login (dieselbe wie bei deinem Resend-Konto)
LOGIN_EMAIL=

# Neon: Connection string mit "Connection pooling" AUS (im Host steht kein "-pooler")
DATABASE_URL=

# Redis Cloud: redis://default:PASSWORT@HOST:PORT
REDIS_URL=

# Resend: API-Key, beginnt mit re_
RESEND_API_KEY=

# Meta-App (kommt später): App-ID, ID der Login-Konfiguration, App-Geheimcode
META_APP_ID=
META_LOGIN_CONFIG_ID=
FACEBOOK_APP_SECRET=

# Optional: deine eigenen Rechtstexte. Dann leiten /privacy, /terms und
# /data-deletion der Web-App auf diese Seiten weiter.
LEGAL_PRIVACY_URL=
LEGAL_TERMS_URL=
LEGAL_DATA_DELETION_URL=

# Optional: die Links „Impressum“ und „Hilfe“ unten in der Seitenleiste und auf
# der Anmeldeseite. Impressum: https://…, Hilfe: https://… oder mailto:Adresse.
# Leer = der Link fehlt.
LEGAL_IMPRINT_URL=
HELP_URL=

# Optional, nur für Metas App-Prüfung (Prüfer-Login). Alle drei oder keine.
# Das Passwort steht nur hier; vercel.env bekommt nur seinen Hash. Mindestens 20 Zeichen.
# REVIEW_LOGIN_UNTIL: letzter gültiger Tag (JJJJ-MM-TT, UTC). Leer = Prüfer-Login aus.
REVIEW_LOGIN_EMAIL=
REVIEW_LOGIN_PASSWORD=
REVIEW_LOGIN_UNTIL=
`;

const RULES = {
  APP_URL: [/^https:\/\/[^/\s]+$/, "https://… ohne Pfad und ohne / am Ende"],
  LOGIN_EMAIL: [/^[^@\s,]+@[^@\s,]+\.[^@\s,]+(,[^@\s,]+@[^@\s,]+\.[^@\s,]+)*$/, "E-Mail-Adresse"],
  DATABASE_URL: [/^postgres(ql)?:\/\/[^\s]+$/, "postgresql://…"],
  REDIS_URL: [/^rediss?:\/\/[^\s:@]*:[^\s@]+@[^\s:]+:\d+\/?$/, "redis://default:PASSWORT@HOST:PORT"],
  RESEND_API_KEY: [/^re_[A-Za-z0-9_]+$/, "beginnt mit re_"],
  META_APP_ID: [/^\d{6,20}$/, "nur Ziffern"],
  META_LOGIN_CONFIG_ID: [/^\d{6,20}$/, "nur Ziffern"],
  FACEBOOK_APP_SECRET: [/^[a-f0-9]{32}$/, "32 Zeichen 0-9/a-f"],
  LEGAL_PRIVACY_URL: [/^https:\/\/\S+$/, "https://…"],
  LEGAL_TERMS_URL: [/^https:\/\/\S+$/, "https://…"],
  LEGAL_DATA_DELETION_URL: [/^https:\/\/\S+$/, "https://…"],
  // S9-A2: the legal notice and help (lib/legal-links.ts checks them again).
  LEGAL_IMPRINT_URL: [/^https:\/\/\S+$/, "https://…"],
  HELP_URL: [
    /^(https:\/\/\S+|mailto:[^@\s?#/,;<>()"']+@[^@\s?#/,;<>()"']+\.[^@\s?#/,;<>()"']+)$/,
    "https://… oder mailto:Adresse",
  ],
};
const REQUIRED = ["APP_URL", "LOGIN_EMAIL", "DATABASE_URL", "REDIS_URL", "RESEND_API_KEY"];
const META = ["META_APP_ID", "META_LOGIN_CONFIG_ID", "FACEBOOK_APP_SECRET"];

// B1, the app review sign-in: the address, the password and the last valid
// day, all three or none. Only vercel.env gets them, and of the password
// only its scrypt hash (the format of lib/review-login/password.ts).
const REVIEW = ["REVIEW_LOGIN_EMAIL", "REVIEW_LOGIN_PASSWORD", "REVIEW_LOGIN_UNTIL"];
const REVIEW_EMAIL = /^[^@\s,;<>()"']+@[^@\s,;<>()"']+\.[^@\s,;<>()"']+$/;
const SCRYPT = { N: 32768, r: 8, p: 1 };
const DAY_MS = 24 * 60 * 60 * 1000;

function hashReviewPassword(password) {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, 32, { ...SCRYPT, maxmem: 256 * SCRYPT.N * SCRYPT.r });
  return `scrypt:${SCRYPT.N}:${SCRYPT.r}:${SCRYPT.p}:${salt.toString("base64url")}:${key.toString("base64url")}`;
}

// Whether an earlier hash still belongs to the password: then it stays, and
// vercel.env does not change on a rerun.
function reviewHashMatches(password, hash) {
  const match = /^scrypt:(\d+):8:1:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(hash ?? "");
  if (!match || ![16384, 32768, 65536].includes(Number(match[1]))) return false;
  const N = Number(match[1]);
  const salt = Buffer.from(match[2], "base64url");
  const key = Buffer.from(match[3], "base64url");
  if (salt.length !== 16 || key.length !== 32) return false;
  const derived = scryptSync(password, salt, 32, { N, r: 8, p: 1, maxmem: 256 * N * 8 });
  return timingSafeEqual(derived, key);
}

// The app review sign-in as entered: off, set, or why it cannot be used.
function reviewLogin(values) {
  const set = REVIEW.filter((key) => values[key]);
  if (set.length === 0) return { state: "off" };
  if (set.length < REVIEW.length) return { state: "partial" };
  const email = values.REVIEW_LOGIN_EMAIL.toLowerCase();
  const loginAddresses = (values.LOGIN_EMAIL ?? "").toLowerCase().split(",").map((a) => a.trim());
  if (!REVIEW_EMAIL.test(email)) return { state: "invalid", hint: "REVIEW_LOGIN_EMAIL ist keine E-Mail-Adresse" };
  if (loginAddresses.includes(email)) {
    return { state: "invalid", hint: "REVIEW_LOGIN_EMAIL darf nicht deine Login-Adresse (LOGIN_EMAIL) sein" };
  }
  const password = values.REVIEW_LOGIN_PASSWORD;
  if (password.length < 20) return { state: "invalid", hint: "REVIEW_LOGIN_PASSWORD ist zu kurz (mindestens 20 Zeichen)" };
  if (password.length > 256) return { state: "invalid", hint: "REVIEW_LOGIN_PASSWORD ist zu lang (höchstens 256 Zeichen)" };
  const until = values.REVIEW_LOGIN_UNTIL;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(until);
  const start = day ? Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : NaN;
  const real = day && new Date(start).toISOString().slice(0, 10) === until;
  if (!real) return { state: "invalid", hint: "REVIEW_LOGIN_UNTIL ist kein Datum (JJJJ-MM-TT)" };
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (start - today > 366 * DAY_MS) {
    return { state: "invalid", hint: "REVIEW_LOGIN_UNTIL liegt mehr als 366 Tage in der Zukunft" };
  }
  return { state: start < today ? "expired" : "on", email, password, until };
}

function parse(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    let value = line.slice(eq + 1).trim();
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    if (value) out[line.slice(0, eq).trim()] = value;
  }
  return out;
}

function write(file, entries) {
  const body = entries.filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k}=${v}`).join("\n");
  fs.writeFileSync(file, body + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
if (!fs.existsSync(userFile)) {
  fs.writeFileSync(userFile, TEMPLATE, { mode: 0o600 });
  console.log(`Vorlage angelegt: ${userFile}`);
}

const intern = parse(internFile);
const generated = {
  NEXTAUTH_SECRET: () => randomBytes(32).toString("base64"),
  CRON_SECRET: () => randomBytes(32).toString("hex"),
  ENCRYPTION_KEY: () => randomBytes(32).toString("hex"),
  WEBHOOK_VERIFY_TOKEN: () => randomBytes(24).toString("hex"),
};
let created = 0;
for (const [key, make] of Object.entries(generated)) {
  if (!intern[key]) { intern[key] = make(); created++; }
}
if (created) write(internFile, Object.entries(intern));
if (!/^[0-9a-f]{64}$/.test(intern.ENCRYPTION_KEY)) throw new Error(".intern.env: ENCRYPTION_KEY ist beschädigt");

const u = parse(userFile);
// Consoles often copy a whole command ("redis-cli -u redis://…", "psql '…'").
// Keep only the connection URL itself.
for (const [key, re] of [
  ["DATABASE_URL", /postgres(?:ql)?:\/\/[^\s'"]+/],
  ["REDIS_URL", /rediss?:\/\/[^\s'"]+/],
]) {
  const match = u[key]?.match(re);
  if (match) u[key] = match[0];
}
const status = {};
for (const [key, [re, hint]] of Object.entries(RULES)) {
  if (!u[key]) status[key] = REQUIRED.includes(key) ? "fehlt" : "leer";
  else if (!re.test(u[key])) status[key] = `Format prüfen (${hint})`;
  else status[key] = "ok";
}
// Copy buttons sometimes copy the masked text ("****") instead of the secret.
for (const key of ["DATABASE_URL", "REDIS_URL"]) {
  if (status[key] !== "ok") continue;
  const password = decodeURIComponent(new URL(u[key]).password);
  if (/^[*•●·]+$/.test(password)) {
    status[key] = "Passwort ist nur ****: in der Konsole erst aufdecken (Auge), dann kopieren";
  }
}
if (status.DATABASE_URL === "ok") {
  const host = new URL(u.DATABASE_URL).hostname;
  if (host.includes("-pooler")) status.DATABASE_URL = "Pooling ist an: in Neon \"Connection pooling\" ausschalten und neu kopieren";
  else if (!/sslmode=require/.test(u.DATABASE_URL)) status.DATABASE_URL = "ok (Hinweis: ?sslmode=require fehlt)";
}
const metaSet = META.filter((k) => status[k] === "ok").length;
const usable = (k) => status[k]?.startsWith("ok");

console.log("\nStatus (Werte werden nie angezeigt):");
for (const [key, s] of Object.entries(status)) console.log(`  ${s.startsWith("ok") ? "✓" : s === "leer" ? "·" : "✗"} ${key.padEnd(24)} ${s}`);
console.log(`  ✓ ${"interne Schlüssel".padEnd(24)} ${created ? `${created} neu erzeugt` : "vorhanden"}`);
// Never the password or its hash: only whether the sign-in is on.
const review = reviewLogin(u);
const reviewLine = {
  off: "· Prüfer-Login aus",
  partial: "✗ Prüfer-Login nur teilweise eingetragen",
  invalid: `✗ Prüfer-Login: ${review.hint}`,
  expired: "· Prüfer-Login abgelaufen: Prüfer-Login ist aus",
  on: `✓ Prüfer-Login an bis ${review.until}`,
}[review.state];
console.log(`  ${reviewLine}`);

const missing = REQUIRED.filter((k) => !usable(k));
if (missing.length) {
  console.log(`\nNoch nicht vollständig: ${missing.join(", ")}. Keine Ausgabedateien geschrieben.`);
  process.exit(2);
}
if (metaSet > 0 && metaSet < META.length) {
  console.log("\nMeta-Werte nur teilweise eingetragen: Bitte alle drei oder keinen.");
  process.exit(2);
}
if (review.state === "partial") {
  console.log("\nPrüfer-Login nur teilweise eingetragen: Bitte alle drei oder keinen. Keine Ausgabedateien geschrieben.");
  process.exit(2);
}
if (review.state === "invalid") {
  console.log(`\nPrüfer-Login: ${review.hint}. Keine Ausgabedateien geschrieben.`);
  process.exit(2);
}
// The hash of the earlier run stays while the password is the same.
const previousVercel = parse(path.join(dir, "vercel.env"));
const reviewHash =
  review.password === undefined
    ? undefined
    : reviewHashMatches(review.password, previousVercel.REVIEW_LOGIN_PASSWORD_HASH)
      ? previousVercel.REVIEW_LOGIN_PASSWORD_HASH
      : hashReviewPassword(review.password);
const pick = (k) => (usable(k) ? u[k] : undefined);
// Resend's shared test sender: without a domain of your own it delivers only
// to the address of the Resend account itself, which is LOGIN_EMAIL. Only the
// address: the web app and the worker put the product's name in front of it
// (productSender, lib/brand.ts).
const EMAIL_ADDRESS = "onboarding@resend.dev";

write(path.join(dir, "vercel.env"), [
  ["NEXTAUTH_URL", u.APP_URL],
  ["NEXTAUTH_SECRET", intern.NEXTAUTH_SECRET],
  ["CRON_SECRET", intern.CRON_SECRET],
  ["ENCRYPTION_KEY", intern.ENCRYPTION_KEY],
  ["WEBHOOK_VERIFY_TOKEN", intern.WEBHOOK_VERIFY_TOKEN],
  ["DATABASE_URL", u.DATABASE_URL],
  ["REDIS_URL", u.REDIS_URL],
  ["RESEND_API_KEY", u.RESEND_API_KEY],
  ["EMAIL_FROM", EMAIL_ADDRESS],
  ["ALLOWED_EMAILS", u.LOGIN_EMAIL],
  // The operators: they get the e-mails about the app review's demo
  // workspace (B2) and see it in Diagnostics.
  ["OPERATOR_EMAILS", u.LOGIN_EMAIL],
  // B1: the app review sign-in; of the password only its hash.
  ["REVIEW_LOGIN_EMAIL", review.email],
  ["REVIEW_LOGIN_PASSWORD_HASH", reviewHash],
  ["REVIEW_LOGIN_UNTIL", review.until],
  ["META_GRAPH_API_VERSION", "v25.0"],
  ["META_APP_ID", pick("META_APP_ID")],
  ["META_LOGIN_CONFIG_ID", pick("META_LOGIN_CONFIG_ID")],
  ["FACEBOOK_APP_SECRET", pick("FACEBOOK_APP_SECRET")],
  ["LEGAL_PRIVACY_URL", pick("LEGAL_PRIVACY_URL")],
  ["LEGAL_TERMS_URL", pick("LEGAL_TERMS_URL")],
  ["LEGAL_DATA_DELETION_URL", pick("LEGAL_DATA_DELETION_URL")],
  // S9-A2: "Impressum" and "Hilfe" in the legal links; web app only.
  ["LEGAL_IMPRINT_URL", pick("LEGAL_IMPRINT_URL")],
  ["HELP_URL", pick("HELP_URL")],
  ["DB_POOL_MAX", "2"],
  ["HEALTH_STUCK_QUEUE_WAITING", "3"],
  // Dashboard and sign-in in German until someone picks another language.
  ["DEFAULT_LOCALE", "de"],
  ["NEXT_TELEMETRY_DISABLED", "1"],
  ["CHECKPOINT_DISABLE", "1"],
]);

write(path.join(dir, "worker.env"), [
  ["NODE_ENV", "production"],
  ["TZ", "UTC"],
  // Also the link in the e-mail about a lost Instagram connection
  // ({NEXTAUTH_URL}/settings).
  ["NEXTAUTH_URL", u.APP_URL],
  ["NEXTAUTH_SECRET", intern.NEXTAUTH_SECRET],
  ["ENCRYPTION_KEY", intern.ENCRYPTION_KEY],
  ["DATABASE_URL", u.DATABASE_URL],
  ["REDIS_URL", u.REDIS_URL],
  // The worker e-mails the owners when the Instagram connection is lost
  // (A1), through Resend like the login e-mails, and in German.
  ["RESEND_API_KEY", u.RESEND_API_KEY],
  ["EMAIL_FROM", EMAIL_ADDRESS],
  ["DEFAULT_LOCALE", "de"],
  // B2: the e-mails about the app review's demo workspace go to the
  // operators, never to the reviewer address that owns it.
  ["OPERATOR_EMAILS", u.LOGIN_EMAIL],
  ["META_GRAPH_API_VERSION", "v25.0"],
  // Neon Free sleeps after 5 idle minutes and allows 100 CU-hours a month.
  // The default 5-minute sweep would keep it awake around the clock.
  ["COMMENT_POLL_INTERVAL_MS", "1800000"],
  // The account posts about ten times a day: the default 10 newest posts
  // reach back one day, the comment lookback three. 30 posts cost 30 comment
  // reads per sweep, shared by all campaigns.
  ["COMMENT_POLL_MEDIA_LIMIT", "30"],
  ["DB_POOL_MAX", "3"],
  ["CHECKPOINT_DISABLE", "1"],
  // Follow gate: Instagram reports a new follow with a delay, so the worker
  // re-checks after 20 s and 40 s. This message bridges the wait.
  ["FOLLOW_RECHECK_ACK_MESSAGE", "Danke! Ich prüfe kurz, ob dein Folgen schon angekommen ist. Einen Moment ⏳"],
]);

console.log(`\nGeschrieben: vercel.env und worker.env in ${dir}`);
console.log(metaSet ? "Meta-Werte sind enthalten." : "Meta-Werte fehlen noch: Instagram lässt sich erst danach verbinden.");
