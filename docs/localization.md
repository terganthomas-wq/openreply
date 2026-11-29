# Interface languages

The dashboard defaults to English. Choose **English**, **繁體中文**, **Português (Brasil)**, **Русский** or **Deutsch** in the dashboard
sidebar, under **Settings → Interface language**, or on the sign-in screen.
The choice is stored in a browser cookie for one year and applies to the
dashboard, sign-in screens, workspace invitations, and shared campaign reports.

An installation can set its own default with the `DEFAULT_LOCALE` environment
variable of the web app (`en`, `de`, `zh-TW`, `pt-BR` or `ru`). It applies to
everyone who has not picked a language in the switcher; a saved choice always
wins. Unset or unsupported values mean English. `deploy/make-env.mjs` sets
`DEFAULT_LOCALE=de` for the German installation.

`/login?lang=<language>` (for example `/login?lang=en`) opens the sign-in page
in that language before anyone signs in, for links in instructions: the proxy
stores the choice like the switcher does and removes the parameter. Unsupported
values are ignored. The app review sign-in switches the reviewer's browser to
English.

Changing the interface language does not translate campaign names, keywords,
outgoing messages, button text, imported CSV data, or Instagram content. An
unsaved campaign stays in the editor when switching languages. Default outgoing
message content retains its original values in both languages.

New campaigns open with the workspace's default texts: the opening DM with
its reply word, both follow requests, the link DM and its button and whether
its links also go in as text, the public replies, the question-mark filter
and whether a lead magnet is offered after the link. A workspace without them
gets the built-in set of the interface language once, the first time someone
opens a new campaign. German and English have one (generic texts, German
with "du", no brand copy). The English set is the one the app review's demo
workspace starts with ([review-login.md](review-login.md)): no follow request
and no offers, the question filter on, the reply word "yes" and the links as
text on (Instagram on the web shows no buttons). German has both off, with
the words "ja" and "ja bitte" and a hint ready. Defaults saved before the
reply word existed open new campaigns with the reply word and the links as
text off in every interface language, as they behaved before; only the words
and the hint come from the interface language's built-in set. Campaigns
created through the API get both off as well. An English interface changes
this in two ways. Saving default texts, for campaigns or for offers, or
resetting only those for offers (only possible through the API), keeps both
switches off but stores the English word "yes" and the English hint. From
then on every new campaign opens with them in the editor, in any interface
language. The editor hides them while the switch is off, so a save of the
campaign texts does not show this. A campaign created through the API gets
them only when its body switches the reply word on without words of its own.
Resetting the campaign texts stores the English ones in their place, with
both switches on; from then on new campaigns open with both on in the
editor, in any interface language, and campaigns created through the API get
both on as well. A workspace with German texts therefore saves or resets
its defaults only in the German interface. In a language without a built-in
set the editor opens blank until an owner or admin uses **Save these
texts as defaults for new campaigns**. From then on the texts belong to the workspace and stay as they
are when anyone changes the interface language; **Reset to built-in
defaults** brings back the built-in campaign texts of the current language
(none in a language without a built-in set) and leaves the default texts for
offers as they were saved. They are stored in `Workspace.messageDefaults`
(`lib/campaigns/message-defaults.ts`) and are never translation keys.

The offer editor and both **Save these texts as defaults** buttons check what
they save with the API's own rules first and say what is wrong in the
interface language, naming the field as the form shows it (for example the
640 characters a message with a button keeps). The API itself answers in
English.

Public marketing, template playbooks, legal pages, authentication emails, and
raw API/provider error details remain in English. Those are outside this
interface translation's scope. The Instagram connect is the exception: its
outcome and every failure are plain sentences in the interface language
(`?instagram=…&code=…`, [Instagram connect](instagram-connect.md)), and Meta's
raw text goes only to Diagnostics.

## Adding or changing copy

- `lib/i18n/zh-TW.json` maps English source copy to Traditional Chinese and
  `lib/i18n/pt-BR.json` to Brazilian Portuguese, `lib/i18n/ru.json` to Russian,
  `lib/i18n/de.json` to German (informal "du"). All catalogs must carry exactly
  the same keys; a missing key fails the typecheck. Use complete sentences with
  named placeholders when word order can vary.
- Client components use `useI18n()`; server components use `await getI18n()`.
  `t("Hello, {name}!", { name })` checks both the message key and required
  placeholders at compile time. Never pass user content as a translation key.
- `label(value)` translates known status, role, and weekday display labels.
  Unknown values pass through; stored values and API filters stay unchanged.
- Format dates and numbers with the selected `locale`. Translate input hints,
  not values already entered by the user.
- Remove unused catalog entries when removing UI copy. The catalog tests check
  that translations retain their interpolation fields and contain plain text.

## Rendering and persistence

The locale cookie is validated on the server; missing or unsupported values
fall back to a valid `DEFAULT_LOCALE`, then to English. The variable is read
on the server for each request, not baked into the build. A server action
saves the cookie and re-renders the current route without remounting the
editor. The action sets a same-site, HTTP-only cookie, with the secure flag in
production. There is no translation dependency, new database column, or change
to the sending worker.

Providers live in the localized route layouts, below the root layout. This
keeps the public marketing and template pages statically rendered. Localized
content has a server-rendered `lang` attribute; the provider also updates the
document language while mounted and restores it when leaving these routes.

## Validation

Run the contribution checks in `CONTRIBUTING.md`. The locale unit tests cover
preference validation, persistence, the `DEFAULT_LOCALE` and English fallbacks,
interpolation, and status labels. For browser verification:

1. Start with no locale cookie: sign-in should display English, or the
   `DEFAULT_LOCALE` language when it is set.
2. Switch to Traditional Chinese (and again to Brazilian Portuguese), reload, and navigate to another localized
   route: the selected language, labels, and dates should remain consistent.
3. In the campaign editor, change a message and toggle an option without saving.
   Switch languages: both draft values and the selected post should remain.
4. Switch back to English, including on a narrow viewport using the sidebar.
5. Visit a public marketing page: it should remain English.
