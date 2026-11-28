import ContactsView from "@/components/contacts-view";
import { automationFilterOf } from "@/lib/contacts/query";

// A repeated parameter counts with its first value.
function firstValue(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

/**
 * Contacts. Links can open the list filtered: the Offers page's funnel tiles
 * pass ?tag=, ?q= starts a search, and the hand-off e-mail (B5) opens the
 * paused people with ?automation=paused.
 */
export default async function ContactsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const tag = firstValue(params.tag);
  const query = firstValue(params.q);
  const automation = automationFilterOf(firstValue(params.automation));
  // Keyed by them, so following another such link while the list is open
  // starts it afresh instead of keeping the filters typed before.
  return (
    <ContactsView
      key={JSON.stringify([tag, query, automation])}
      initialTag={tag}
      initialQuery={query}
      initialAutomation={automation}
    />
  );
}
