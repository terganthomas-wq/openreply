"use client";

/**
 * Sidebar Navigation
 *
 * Text-only nav with active state and workspace section.
 */

import LanguageSwitcher from "@/components/language-switcher";
import LicenceNote from "@/components/licence-note";
import SignOutButton from "@/components/sign-out-button";
import { PRODUCT_NAME } from "@/lib/brand";
import type { StaticMessageKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";
import Link from "next/link";
import { usePathname } from "next/navigation";

// managersOnly: pages that only owners and admins can use; members do not
// see them in the menu (the page itself says so if they open it).
// hiddenInDemo: pages the app review's demo workspace cannot use (B1,
// lib/review-login/demo-access.ts); their pages and APIs refuse it too.
const navItems = [
  { label: "Dashboard", href: "/dashboard" },
  { label: "Overview", href: "/overview" },
  { label: "Inbox", href: "/inbox" },
  // Manual send (M1): every send needs an owner or admin.
  { label: "Comments", href: "/comments", managersOnly: true },
  { label: "Campaigns", href: "/campaigns" },
  { label: "Offers", href: "/offers" },
  { label: "Contacts", href: "/contacts" },
  { label: "DM Logs", href: "/logs" },
  { label: "Settings", href: "/settings" },
  { label: "API & MCP", href: "/integrations", hiddenInDemo: true },
  { label: "Diagnostics", href: "/diagnostics", hiddenInDemo: true },
] as const satisfies readonly {
  label: StaticMessageKey;
  href: string;
  managersOnly?: boolean;
  hiddenInDemo?: boolean;
}[];

/**
 * The menu for this reader: without the owner-and-admin pages for members,
 * and without Diagnostics and API & MCP in the app review's demo workspace.
 */
export function navItemsFor(canManage: boolean, demo = false) {
  return navItems.filter(
    (item) =>
      (canManage || !("managersOnly" in item && item.managersOnly)) &&
      !(demo && "hiddenInDemo" in item && item.hiddenInDemo)
  );
}

interface SidebarProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceName: string;
  /** Owner or admin of the workspace. */
  canManage: boolean;
  /** The app review's demo workspace (B1). */
  demo?: boolean;
}

export default function Sidebar({
  isOpen,
  onClose,
  workspaceName,
  canManage,
  demo = false,
}: SidebarProps) {
  const { t } = useI18n();
  const pathname = usePathname();

  return (
    <>
      {/* Mobile overlay */}
      {isOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 lg:hidden"
          onClick={onClose}
        />
      )}

      <aside
        className={`
          fixed top-0 left-0 z-50 h-dvh w-64 max-w-[85vw] shrink-0 bg-surface border-r border-border flex flex-col
          transition-transform duration-200 ease-out
          lg:h-full lg:translate-x-0 lg:static lg:z-auto
          ${isOpen ? "translate-x-0" : "-translate-x-full"}
        `}
      >
        {/* Same reason as the top bar: the drawer is full height, so the
            wordmark would otherwise land under the status bar. */}
        <div
          className="px-6 py-5 border-b border-border"
          style={{ paddingTop: "calc(1.25rem + env(safe-area-inset-top))" }}
        >
          {/* B9: a neutral text mark with the product's own name. */}
          <Link href="/dashboard" className="text-base font-semibold">
            {PRODUCT_NAME}
          </Link>
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
          {navItemsFor(canManage, demo).map((item) => {
            const isActive =
              pathname === item.href || pathname.startsWith(item.href + "/");
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={onClose}
                aria-current={isActive ? "page" : undefined}
                className={`
                  block px-3 py-2.5 rounded text-sm
                  ${
                    isActive
                      ? "bg-surface-hover text-foreground font-medium"
                      : "text-muted hover:text-foreground hover:bg-surface-hover"
                  }
                `}
              >
                {t(item.label)}
              </Link>
            );
          })}
        </nav>

        <div className="px-5 py-4 border-t border-border">
          <div className="mb-4"><LanguageSwitcher /></div>
          <p className="text-sm text-foreground truncate">{workspaceName}</p>
          {/* S9-A1: for every reader, in the demo workspace too. */}
          <SignOutButton className="mt-1" />
          <LicenceNote className="mt-1 inline-block" />
        </div>
      </aside>
    </>
  );
}
