"use client";

/**
 * S9-A1 (Meta submission plan, part B, Sammel-Stufe): "Sign out" in the
 * sidebar's footer, for owners, admins and members, in the demo workspace
 * too. No confirm dialog.
 *
 * Before the request goes, the tab forgets the signed-in account: its whole
 * sessionStorage (the Inbox's copies with DM texts, handles and IGSIDs, the
 * account the Inbox remembers, the media lists) and the two localStorage
 * keys of an unfinished CSV import, which the campaign builder would
 * otherwise continue in whatever workspace signs in next on this browser.
 * The demo notice's key stays. Then the server signs out
 * (app/(dashboard)/sign-out-action.ts).
 */
import { useFormStatus } from "react-dom";
import { signOutAction } from "@/app/(dashboard)/sign-out-action";
import { IMPORT_ACCOUNT_KEY, IMPORT_QUEUE_KEY } from "@/lib/import-queue";
import { useI18n } from "@/lib/i18n/provider";

/** Empties what this tab keeps of the signed-in account; best effort. */
export function clearTabStorage(): void {
  try {
    window.sessionStorage.clear();
  } catch {
    // Storage can throw (a private mode, blocked site data): signing out goes on.
  }
  for (const key of [IMPORT_QUEUE_KEY, IMPORT_ACCOUNT_KEY]) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // As above.
    }
  }
}

/** The form's action: the tab's storage first, then the sign-out itself. */
export async function signOutFromTab(): Promise<void> {
  clearTabStorage();
  await signOutAction();
}

function SignOutSubmit() {
  const { t } = useI18n();
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      aria-busy={pending}
      className="inline-flex min-h-9 items-center rounded text-sm text-muted transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60"
    >
      {t("Sign out")}
    </button>
  );
}

export default function SignOutButton({ className = "" }: { className?: string }) {
  return (
    <form action={signOutFromTab} className={className || undefined}>
      <SignOutSubmit />
    </form>
  );
}
