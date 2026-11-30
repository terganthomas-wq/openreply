import { redirect } from "next/navigation";
import { EMAIL_PROVIDER_ID, signIn } from "@/lib/auth";
import { PRODUCT_NAME } from "@/lib/brand";
import type { StaticMessageKey } from "@/lib/i18n";
import { getI18n } from "@/lib/i18n/server";
import { isReviewEmail, readReviewLoginConfig } from "@/lib/review-login/config";
import { getCampaignTemplate } from "@/lib/templates/campaign-templates";
import { legalLinks } from "@/lib/legal-links";
import LegalLinks from "@/components/legal-links";
import { reviewerSignIn } from "./review-actions";

// B1: what ?review= says after the app review sign-in. Only these values
// show anything; the query string itself is never put on the page.
const REVIEW_NOTICES: Record<string, StaticMessageKey> = {
  invalid: "The e-mail address or password is wrong.",
  limited: "Too many attempts. Please wait 15 minutes and try again.",
  off: "Signing in with a password is switched off.",
  unavailable: "Signing in is not possible right now. Please try again in a few minutes.",
  blocked: "Signing in is not possible right now. Please try again in a few minutes.",
  "use-password": "This address signs in with a password. Please use the app review sign-in below.",
};

function reviewNotice(value: string | undefined): StaticMessageKey | null {
  return value && Object.hasOwn(REVIEW_NOTICES, value) ? REVIEW_NOTICES[value] : null;
}

export async function generateMetadata() {
  const { t } = await getI18n();
  return {
    title: t("Sign in - {product}", { product: PRODUCT_NAME }),
    description: t("Sign in to manage Instagram comment-to-DM campaigns."),
  };
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{
    checkEmail?: string;
    callbackUrl?: string;
    template?: string;
    review?: string;
    ended?: string;
  }>;
}) {
  const { t } = await getI18n();
  const params = await searchParams;
  const checkEmail = params.checkEmail === "1";
  // B1: the app review sign-in, while it is on (lib/review-login/config.ts).
  const reviewLoginOn = readReviewLoginConfig() !== null;
  const notice = reviewNotice(params.review);
  const ended = params.ended === "1";
  const selectedTemplate = getCampaignTemplate(params.template);
  const templateCallbackUrl = selectedTemplate
    ? `/campaigns/new?template=${selectedTemplate.slug}`
    : null;
  const callbackUrl = params.callbackUrl ?? templateCallbackUrl ?? "/dashboard";

  async function sendMagicLink(formData: FormData) {
    "use server";
    const email = String(formData.get("email") ?? "");
    // The app review sign-in's address gets no magic link (lib/auth.ts
    // refuses it): say where it signs in instead of Auth.js's error page.
    if (isReviewEmail(email)) {
      redirect(
        readReviewLoginConfig() ? "/login?review=use-password" : "/login?review=off"
      );
    }
    await signIn(EMAIL_PROVIDER_ID, {
      email,
      redirectTo: callbackUrl,
    });
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-6">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <h1 className="text-2xl font-semibold text-foreground">
            {PRODUCT_NAME}
          </h1>
          <p className="text-muted text-sm leading-relaxed mt-2">
            {selectedTemplate
              ? t("Sign in to use the {name} template.", { name: selectedTemplate.title })
              : t("Sign in by email, then connect your Instagram professional account.")}
          </p>
        </div>

        {ended || notice ? (
          <div
            role="status"
            className="mb-5 rounded border border-warning/30 bg-warning/10 p-4 text-sm text-foreground"
          >
            {notice ? t(notice) : t("Your session has ended. Please sign in again.")}
          </div>
        ) : null}

        <div className="panel rounded p-8 shadow-black/40">
          {selectedTemplate && !checkEmail && (
            <div className="mb-5 border border-accent/20 bg-accent/10 p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-accent">
                {t("Template selected")}
              </p>
              <p className="mt-2 text-sm font-semibold text-foreground">
                {selectedTemplate.title}
              </p>
            </div>
          )}

          {checkEmail ? (
            <div className="text-center py-4">
              <h2 className="text-lg font-semibold mb-2">{t("Check your email")}</h2>
              <p className="text-sm text-muted">
                {t("We sent you a secure sign-in link. Open it on this device to continue.")}
              </p>
            </div>
          ) : (
            <form action={sendMagicLink} className="space-y-5">
              <div className="space-y-2">
                <label
                  htmlFor="email"
                  className="block text-sm font-medium text-foreground"
                >
                  {t("Work email")}
                </label>
                <input
                  id="email"
                  name="email"
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="you@company.com"
                  className="w-full px-4 py-3 rounded bg-surface border border-border text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none transition-colors"
                />
              </div>

              <button
                type="submit"
                className="w-full inline-flex items-center justify-center gap-2 rounded bg-accent px-6 py-3.5 text-sm font-semibold text-white shadow-indigo-500/25 transition-all hover:shadow-indigo-500/30"
              >
                {t("Email me a magic link")}
              </button>
            </form>
          )}
        </div>

        {reviewLoginOn && !checkEmail ? (
          // B1: for Meta's reviewers, who cannot receive a magic link. It
          // stays visible while the sign-in is on, so they find it without
          // a special link.
          <div className="panel mt-6 rounded p-8 shadow-black/40">
            <h2 className="text-base font-semibold text-foreground">
              {t("App review sign-in")}
            </h2>
            <p className="mt-2 text-sm text-muted">
              {t("For Meta's app review: sign in with the e-mail address and password from the review instructions.")}
            </p>
            <form action={reviewerSignIn} className="mt-5 space-y-5">
              <div className="space-y-2">
                <label
                  htmlFor="review-email"
                  className="block text-sm font-medium text-foreground"
                >
                  {t("Email address")}
                </label>
                <input
                  id="review-email"
                  name="email"
                  type="email"
                  required
                  autoComplete="username"
                  className="w-full px-4 py-3 rounded bg-surface border border-border text-sm text-foreground focus:border-accent/40 focus:outline-none transition-colors"
                />
              </div>
              <div className="space-y-2">
                <label
                  htmlFor="review-password"
                  className="block text-sm font-medium text-foreground"
                >
                  {t("Password")}
                </label>
                <input
                  id="review-password"
                  name="password"
                  type="password"
                  required
                  autoComplete="current-password"
                  className="w-full px-4 py-3 rounded bg-surface border border-border text-sm text-foreground focus:border-accent/40 focus:outline-none transition-colors"
                />
              </div>
              <button
                type="submit"
                className="w-full inline-flex items-center justify-center gap-2 rounded border border-border bg-surface px-6 py-3.5 text-sm font-semibold text-foreground transition-colors hover:border-border-hover"
              >
                {t("Sign in with password")}
              </button>
            </form>
          </div>
        ) : null}

        {/* S9-A2/A3: privacy, terms, legal notice, help and licences, in
            this tab; the variables are read per request. */}
        <LegalLinks links={legalLinks(process.env)} className="mt-6 text-center" />
      </div>
    </div>
  );
}
