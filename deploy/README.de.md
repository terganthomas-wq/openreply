# Betrieb dieser Installation

sustainabim DM (eine Kopie von OpenReply) läuft für **ein** Instagram-Konto mit
eigener Meta-App (Unified Login, siehe `docs/setup.md`) auf kostenlosen
Diensten. Alle Teile stehen in Frankfurt, soweit der Dienst das anbietet.

**Der Name.** Wie das Tool heißt, steht an genau einer Stelle:
`PRODUCT_NAME` in `lib/brand.ts` (vorläufig „sustainabim DM“). Daraus nehmen
die Oberfläche, die Seitentitel, der Name auf dem Home-Bildschirm, der
Absendername aller E-Mails und die Texte der Warn-E-Mails ihren Namen. Eine
Änderung ist diese eine Zeile, dann ausrollen wie jede andere (Vercel und
`update-worker.sh`, siehe *Updates*): Bis der Worker neu ist, schicken seine
E-Mails noch den alten Namen. Der Anzeigename der Meta-App muss gleich
lauten; ihn nach der App-Prüfung zu ändern, kann eine neue Prüfung auslösen.
`EMAIL_FROM` gibt nur noch die Absenderadresse vor, ein Name darin zählt
nicht. Unten in der Seitenleiste und auf der Anmeldeseite führt „Lizenzen“ zu
`/licenses` mit dem ganzen Lizenztext (siehe *Rechtliche Links*). Interne
Namen bleiben, wie sie sind, weil laufende Daten an ihnen hängen: das Cookie
`openreply-locale`, die Redis-Schlüssel `openreply:*`, die Idempotency-Keys
der E-Mails, der pm2-Name, das Repository und der Ordner.

**Abmelden.** Unten in der Seitenleiste steht unter dem Namen des
Arbeitsbereichs „Abmelden“, für alle Rollen und auch im Demo-Arbeitsbereich.
Ein Klick meldet nur diesen Browser ab: Die Sitzung wird in der Datenbank
gelöscht, ihr Cookie auch. Danach steht auf der Anmeldeseite „Deine Sitzung
ist beendet. Bitte melde dich neu an.“ Vorher vergisst der Tab, was er sich
gemerkt hat, etwa die Kopien aus dem Postfach, und ein angefangener Import
von Kampagnen aus einer CSV-Datei wird verworfen. Andere Geräte bleiben
angemeldet. Zum Anmelden kommt wie immer eine Mail mit Link. In der App auf
dem Home-Bildschirm besser nicht abmelden: Der Link aus der Mail öffnet sich
im Browser und nicht in dieser App. Ob die Anmeldung in der App danach
wieder klappt, ist nicht geprüft.

| Teil | Dienst | Hinweise |
| --- | --- | --- |
| Web-App, Webhook, Crons | Vercel | Region `fra1` (vercel.json). Variablen nur für *Production*. |
| PostgreSQL | Neon Free | Rechenleistung fest auf 0,25 CU. 100 CU-Stunden pro Monat. |
| Redis | Redis Cloud Free | Eviction-Policy `noeviction`. Kein TLS im Gratis-Tarif. |
| Worker | Oracle Cloud Always Free (Ubuntu 24.04, Node 24, pm2) | Fragt die Datenbank nur alle 30 Minuten ab, damit Neon schlafen kann. |
| Login-Mails | Resend | Ohne eigene Domain nur an die Adresse des Resend-Kontos. |
| Kartenbilder der Angebote | Vercel Blob | Optional, siehe unten. Setzt `BLOB_READ_WRITE_TOKEN` selbst. |

## Meta-App (Unified Login)

Neue Meta-Apps bieten seit Oktober 2026 nur noch „API setup with Unified login“.
Eingerichtet ist:

- Anwendungsfall „Messaging und Content auf Instagram verwalten“, App gehört
  einem Business-Portfolio.
- Login-Konfiguration (Facebook Login for Business): Systemnutzer-Token, läuft
  nie ab, Asset-Arten „Instagram-Konten“ und „Seiten“, Rechte
  `instagram_basic`, `instagram_manage_comments`, `instagram_manage_messages`,
  `instagram_manage_insights`, `business_management`, `pages_show_list` und
  `pages_read_engagement`. Ohne `business_management` sieht der Token kein
  Instagram-Konto. Ohne die Seite stellt Meta bei einem Instagram-Konto, das
  mit einer Facebook-Seite verknüpft ist, keine Button-Tipps und DMs zu
  (siehe *Verbindung verloren*). Mit `pages_show_list` liest das Tool die
  freigegebenen Seiten und zeigt die Seite des Kontos in den Einstellungen
  (siehe *Instagram verbinden und trennen*). `pages_read_engagement` bleibt
  drin, bis ein Test zeigt, dass Button-Tipps und DMs auch ohne ankommen.
- Weiterleitung `https://<domain>/api/instagram/callback`, Webhook
  `https://<domain>/api/webhook` mit den Feldern comments, messages,
  messaging_postbacks und messaging_seen.
- Bis zur App-Prüfung (Advanced Access) kann nur verbinden, wer eine Rolle in
  der Meta-App hat. Beim Unified Login ist das das Facebook-Konto, mit dem man
  sich im Meta-Fenster anmeldet. Ob das Instagram-Konto zusätzlich die Rolle
  „Instagram-Tester“ braucht, ist nicht geprüft; das verbundene Konto dieser
  Installation hat sie seit dem 20.11.2026 (Einladung in Instagram unter Apps
  und Websites annehmen).
- Variablen: `META_APP_ID`, `META_LOGIN_CONFIG_ID`, `FACEBOOK_APP_SECRET`.

Getestet am 20.11.2026 mit Standardzugriff: Das verbundene Konto hatte die
Rolle „Instagram-Tester“, das Testkonto, das kommentiert und getippt hat,
keine Rolle in der App. Kommentare, Nachrichten und Button-Klicks kommen an.
Follow-Gate und öffentliche Antwort funktionieren. Voraussetzung ist, dass
das verbundene Konto bei Meta für `comments`, `messages` und
`messaging_postbacks` angemeldet ist. Die App erledigt das beim Verbinden.
Verbindungen von vor diesem Stand einmal neu verbinden.

## Instagram verbinden und trennen

### Verbinden

In den *Einstellungen* steht unter „Instagram-Verbindung“ immer der Button
„Instagram verbinden“, auch wenn schon ein Konto verbunden ist: Derselbe Weg
verbindet ein Konto neu (Kampagnen, Kontakte und Statistiken bleiben) oder
ein weiteres Konto. Er öffnet an Ort und Stelle zuerst die Liste „Bevor du
verbindest“:

1. Das Instagram-Konto ist ein professionelles Konto (Unternehmen oder
   Creator).
2. In der Instagram-App ist „Zugriff auf Nachrichten erlauben“
   eingeschaltet: Einstellungen → Nachrichten und Story-Antworten →
   Nachrichtensteuerung → Verbundene Tools (der Weg in der deutschen App).
3. Im Meta-Fenster das Business-Portfolio wählen. Liegt das Konto in
   mehreren Portfolios, jedes einzeln verbinden.
4. Das Instagram-Konto und die damit verknüpfte Facebook-Seite wählen; ohne
   Seite nur das Konto.
5. Alle Berechtigungen erlauben, die Meta abfragt.

Erst „Weiter zu Meta“ öffnet Metas Fenster, „Abbrechen“ schließt die Liste.
Zum Abhaken gibt es nichts. Mitglieder sehen keinen Button, nur „Bitte den
Inhaber oder einen Admin deines Workspaces, Instagram zu verbinden.“

Jedes „Neu verbinden“ (die roten Hinweise oben und beim Konto, die Seite
*Kommentare*), „Instagram verbinden“ oben rechts und die Links auf der
*Übersicht* führen auf `/settings?connect=1`: die Einstellungen mit offener
Liste. Das ist ein Tippen mehr als früher und erinnert an die
Facebook-Seite. Die Anmeldung bei Meta darf bis zu 30 Minuten dauern
(früher 10), damit niemand, der die Berechtigungen in Ruhe liest, mit
„abgelaufen“ zurückkommt.

Nach dem Verbinden landest du wieder in den *Einstellungen* (nicht mehr im
Dashboard), oben „Instagram ist verbunden“: jedes Konto dieser Anmeldung mit
seiner Facebook-Seite, „Neue Kampagne“ bei einem Konto ohne Kampagne, was die
App jetzt macht, wie viele Konten übersprungen wurden (schon in einem anderen
Workspace verbunden), eine Warnung, wenn Meta eine nötige Berechtigung nicht
erteilt hat, und bei einer offenen Störung *Nachrichten kommen nicht an*,
dass sie von selbst verschwindet, sobald wieder etwas ankommt. In der
Adresse stehen dabei nur die Kennungen der Konten-Zeilen, keine Namen.

Unter jedem Konto steht in klaren Worten, wie es steht: „Verbunden seit …“ ·
„Zugang läuft nicht ab“ (oder „Zugang gültig bis …“) · „Empfang von
Instagram aktiv“ (oder „… noch nicht eingerichtet: neu verbinden“), darunter
die Zeile zur Facebook-Seite. Ist die Verbindung unterbrochen oder kommen
keine Button-Tipps an, steht dort wie bisher der rote Hinweis. Kann Meta
beim Neu-Verbinden nicht sagen, wann der Zugang abläuft, bleibt das zuletzt
bekannte Datum stehen, und in der *Diagnose* steht die Warnung „Access
expiry could not be read for @…; Settings keeps the last known date“. Bei
einem ganz neuen Konto steht dann „Zugang läuft nicht ab“, obwohl der
Ablauf nur unbekannt ist. Bei einem Zugang, der wirklich nicht abläuft,
ändert sich nichts.

Klappt das Verbinden nicht, steht oben ein klarer Satz statt Metas Text, mit
„Noch mal versuchen“ (öffnet wieder die Liste):

- Meta-Fenster geschlossen oder Berechtigungen abgelehnt: „Du hast das
  Meta-Fenster geschlossen oder die Berechtigungen nicht erlaubt. …“
- Anmeldung älter als 30 Minuten oder unvollständig zurück: „Die Anmeldung
  bei Meta hat länger als 30 Minuten gedauert …“
- Meta hat kein Konto freigegeben (`no_account`, meist fehlt
  `business_management` in der Login-Konfiguration): „Meta hat kein
  Instagram-Konto freigegeben. …“
- Eine Berechtigung fehlt (`permission`): „Meta hat nicht alle nötigen
  Berechtigungen erteilt. …“
- Code oder Zugang abgelaufen (`expired`): „Die Anmeldung bei Meta ist
  abgelaufen oder wurde unterbrochen. …“
- Meta-Limit (`rate_limited`): „Meta nimmt gerade keine weiteren Anfragen
  an. …“, etwa eine Stunde warten.
- Meta nicht erreichbar (`unavailable`): „Meta war gerade nicht erreichbar.
  …“
- Alles andere (`unknown`): „Das Verbinden hat nicht geklappt. …“
- Wie bisher: „Konto bereits verbunden“ (in einem anderen Workspace) und
  „Nicht erlaubt“ (Mitglied). Ohne Einrichtung auf dem Server: „Die
  Verbindung zu Instagram ist auf diesem Server noch nicht eingerichtet.“

In der Adresse steht nur die Art (`?instagram=failed&code=…`). Die
technische Ursache steht in der *Diagnose*: „Instagram connection failed
(<Art> at <Schritt>): <Metas Text>“. Fehlen Variablen, nennt die *Diagnose*
ihre Namen („Instagram connection is not set up: missing …“), nie einen Wert.

### Die Facebook-Seite des Kontos

Beim Verbinden über Unified Login liest das Tool einmal, welche
Facebook-Seiten die Anmeldung freigegeben hat (`GET /me/accounts`, Recht
`pages_show_list`), und merkt sich pro Instagram-Konto die Seite, mit der
Instagram es verknüpft. Das ist ein Aufruf mehr pro Verbinden (zwei, wenn
Meta das Feld mit der Verknüpfung verweigert, und einer mehr je weitere 100
Seiten). Ein Fehler dabei lässt das Verbinden nie scheitern. Die Tokens der
Seiten fragt das Tool nie ab.

In den *Einstellungen* steht unter dem Konto eine Zeile zur Seite:

- „Facebook-Seite: <Seite>“ (öffnet die Seite auf Facebook): Die
  freigegebene Seite ist die, mit der Instagram das Konto verknüpft. So soll
  es sein.
- „Freigegebene Facebook-Seite: <Seite>“: Meta verrät die Verknüpfung nicht
  (etwa ohne `pages_read_engagement`). Gezeigt wird die erste freigegebene
  Seite nach Namen.
- „Keine Facebook-Seite freigegeben“: Die Anmeldung hat keine Seite
  freigegeben, die zu diesem Konto gehört. Hat das Konto keine Seite, ist das
  richtig. Ist es mit einer verknüpft, neu verbinden und die Seite mit
  auswählen, sonst kommen Button-Tipps und DMs nicht an. Das Tool sieht nur
  freigegebene Seiten; auch eine leere Liste von Meta ist deshalb kein Beweis
  (so am 26.11.2026 vor dem Neu-Verbinden mit der Seite).
- „Die Facebook-Seite „<Seite>“ ist nicht mehr freigegeben.“: Die Seite war
  da und fehlt seit dem letzten täglichen Lesen. Neu verbinden und die Seite
  mit auswählen.
- „Deine Facebook-Seiten lassen sich nicht lesen. …“: Meta verweigert das
  Lesen wegen einer Berechtigung. Neu verbinden und alle Berechtigungen
  erlauben.
- „Facebook-Seite: <Seite> (zuletzt nicht prüfbar)“ oder „Die
  Facebook-Seite ließ sich gerade nicht prüfen. …“: Das Lesen ging schief
  (Meta-Limit, Störung, Netz). Das Tool liest von selbst wieder.

Konten über Instagram Login (ältere Verbindungen) und über Zernio haben
keine solche Zeile, ebenso ein Konto, dessen Seiten noch nie gelesen wurden.
Für eine fehlende Seite gibt es keinen roten Hinweis und keine E-Mail: Kommen
wirklich keine Button-Tipps mehr an, warnt *Nachrichten kommen nicht an*.

### Das tägliche Lesen

Der Worker liest die Seiten jedes über Unified Login verbundenen Kontos
höchstens einmal in 24 Stunden erneut, als letzten Schritt der
Kommentar-Suche (alle 30 Minuten):

- Fällig ist ein Konto, dessen Seiten noch nie oder vor mehr als 24 Stunden
  gelesen wurden. Die Zeit steht in der Datenbank (`facebookPageReadAt`), ein
  Neustart liest also nichts zusätzlich.
- Nie während einer Meta-Pause, solange die Verbindung unterbrochen ist oder
  nachdem eine Verbindungsprüfung einmal fehlgeschlagen ist.
- Höchstens 10 Konten pro Durchlauf, die am längsten verbundenen zuerst, mit
  1 Sekunde Abstand, ein Aufruf pro Konto. Ein Neu-Verbinden zwischendurch
  gewinnt.
- Ein fehlgeschlagenes Lesen behält die gespeicherte Seite und versucht es 24
  Stunden später wieder. Eine Seite, die nicht mehr freigegeben ist, bleibt
  mit ihrem Namen stehen, damit die Einstellungen das sagen können.

Nach dem Update auf diesen Stand liest der Worker die Seite jedes Kontos in
seinem ersten Durchlauf (spätestens nach 30 Minuten). Neu verbinden ist dafür
nicht nötig. Im Worker-Log (`pm2 logs`) steht dann
`[Facebook Page check] @<konto>: found (<Seite>)`.

Die *Diagnose* nennt jedes Verbinden mit der Seite („@<konto> verbunden.
Facebook-Seite: …“) und warnt, wenn ein Neu-Verbinden die Seite weglässt,
die das Konto hatte (der Fehler vom 25.11.2026). Vom täglichen Lesen stehen
dort nur Änderungen: eine Seite taucht auf (zum Beispiel beim ersten Lesen
nach dem Update), oder eine gefundene Seite ist nicht mehr freigegeben oder
nicht mehr lesbar (Warnung). Ein fehlgeschlagenes Lesen steht nur im
Worker-Log. Die Warnung kommt auch, wenn das Lesen davor einmal
fehlgeschlagen ist, beim täglichen Lesen wie beim Neu-Verbinden. Folgt
danach noch einmal ein Fehlschlag und wieder „nicht freigegeben“, kommt
sie ein zweites Mal.

Für die App-Prüfung braucht jedes beantragte Recht einen erfolgreichen Aufruf
in den 30 Tagen vor dem Einreichen. Das tägliche Lesen soll dieser Aufruf für
`pages_show_list` sein; ob Meta `/me/accounts` dafür zählt, zeigt das
Meta-Dashboard nach bis zu 2 Tagen. Welche Rechte der Token beim Verbinden
hatte, steht im Diagnose-Eintrag des Verbindens (`scopes`, nur in der
Datenbank, nicht auf der Seite).

### Trennen

„Trennen“ (nur für Inhaber und Admins) löscht das Konto mit allem, was dazu
gehört: Kampagnen, Kontakte mit Tags und Angebotsverlauf, DM-Protokolle,
Link-Statistik und Follower-Verlauf. Die Frage davor sagt das mit den Zahlen
und rät, zum Reparieren stattdessen „Instagram verbinden“ zu nehmen: Neu
verbinden behält alles. Im Live-Betrieb deshalb nie trennen, sondern neu
verbinden. Bei Meta abgemeldet wird das Konto beim Trennen nicht. Klappt das
Trennen nicht, sagt die Seite das, statt einfach neu zu laden. Abmeldungen
(„Stopp“) bleiben auch nach dem Trennen und Neu-Verbinden bestehen, das sagt
die Frage auch (siehe *Weg zu einem Menschen und Stopp-Wort*).

Die Anfrage braucht das Konto: Ohne gültige Konto-Angabe löscht sie nichts
(400), ein Konto eines anderen Workspaces findet sie nicht (404). Früher
löschte eine Anfrage ohne Angabe alle Konten des Workspaces samt Kampagnen.
Jedes Trennen steht in der *Diagnose* („Instagram account @<konto>
disconnected: <n> campaigns and <m> contacts deleted“). Den Endpunkt nie auf
dem Live-System ausprobieren: Eine ältere Version hinter derselben Adresse
löscht ohne Angabe alles.

Im Demo-Workspace der App-Prüfung bleibt das zuerst verbundene Konto, das
Demo-Konto, während der Prüfung verbunden: Statt „Trennen“ steht dort
„Demo-Konto: bleibt während der Prüfung verbunden“, und die Anfrage
antwortet 403 (`demo_account_locked`) und löscht nichts. Ein Neu-Verbinden
behält die Reihenfolge, das Konto bleibt also das Demo-Konto. Konten, die
Prüfer selbst verbinden, können sie trennen; jedes solche Trennen schickt
zusätzlich eine E-Mail an `OPERATOR_EMAILS` (ohne die Variable keine).

## Testen und Eigenheiten von Instagram

- Pro Kommentar gibt es genau eine automatische DM (private Antwort).
- Bei Nicht-Followern landet die DM unter „Anfragen“.
- Buttons in DMs („Ich folge dir ✅“, „Link öffnen“) zeigt Instagram nur in der
  App, nicht im Browser. Als Ersatz kann eine Kampagne ein Antwortwort nennen
  und den Link zusätzlich als Text schicken (siehe *Ersatz für Buttons im
  Browser*).
- Hat eine Person die erste DM nicht beantwortet (im Test zusätzlich gelöscht),
  lehnt Meta weitere private Antworten an sie ab, auch unter anderen Beiträgen:
  Fehler 100 mit Untercode 2534025, „Der Kommentar ist für private Antworten
  ungültig“. Sobald die Person selbst schreibt oder einen Button tippt, geht es
  wieder. Testkonten deshalb Anfragen annehmen lassen, nicht löschen.
- Die öffentliche Antwort („Schau in deine DMs“) kommt nach der DM und nur,
  wenn die DM rausging. Fehlt dem Konto dabei der Zugang (kein Token, oder
  er lässt sich nicht entschlüsseln), bleibt eine schon gesendete DM im
  DM-Protokoll auf „Gesendet“ und geht nicht noch einmal raus; die
  öffentliche Antwort holt der Sweep nach, sobald der Zugang wieder da ist
  (bei Kommentaren der letzten 72 Stunden).
- Für Tests eine Kampagne mit einem Stichwort nutzen, das niemand zufällig
  schreibt (z. B. FOLGETEST). Bei „jeder Beitrag“ durchsucht der Worker alle
  30 Minuten die neuesten Beiträge und darin die Kommentare der letzten 72
  Stunden. Wie viele Beiträge, steht in `COMMENT_POLL_MEDIA_LIMIT`
  (1 bis 50, ohne Angabe 10; `deploy/make-env.mjs` schreibt 30 in
  worker.env). Bei etwa zehn Beiträgen am Tag reichen 10 Beiträge nur einen
  Tag zurück: Ein 35 Stunden alter Kommentar unter dem elftneuesten Reel
  wurde so nie gefunden. Das Alter eines Beitrags zählt dabei nicht, auch ein
  altes Reel bekommt neue Kommentare. Jeder Beitrag kostet pro Durchlauf eine
  Leseanfrage bei Meta, egal wie viele Kampagnen es gibt. Pro Durchlauf
  nimmt sich jede Kampagne höchstens 30 neue Kommentare vor
  (`COMMENT_POLL_MAX_PER_SWEEP`), über alle ihre Beiträge zusammen und die
  ältesten zuerst; der Rest kommt im nächsten Durchlauf dran. Auf einem schon
  laufenden Server kommt der Wert erst an, wenn du `worker.env` neu
  erzeugst (`node deploy/make-env.mjs <ordner>`) und hochlädst
  (`bash deploy/oracle/upload-env.sh <server-ip> <ordner>/worker.env`).
- Die Warte-Nachricht beim Follow-Gate steht in `FOLLOW_RECHECK_ACK_MESSAGE`
  (worker.env, über `deploy/make-env.mjs`).
- Eine Kampagne mit Follow-Gate lässt sich nur mit Text und Button-Text für
  die Bitte ums Folgen speichern, und die Link-Nachricht braucht neben dem
  Link noch etwas Text (Editor, API und Import prüfen dasselbe). Ein- und
  Ausschalten geht immer, auch bei einer älteren Kampagne ohne diese Texte.
  Fehlt einer gespeicherten Kampagne trotzdem einer, schickt das Tool einen
  neutralen englischen Ersatz: als Bitte ums Folgen „Please follow me first,
  then tap the button below and I'll send it over.“ mit dem Button „i'm
  following“, über dem Link-Button „👇“. Jedes Mal steht dann in der
  *Diagnose* die Warnung „Built-in text sent: campaign "<Name>" has no
  follow request“ oder „… no link text“, mit dem Namen der Kampagne: die
  genannte Kampagne öffnen, Text ergänzen, speichern.
- Liest jemand die erste DM nur, ohne auf den Button zu tippen, schickt das
  Tool 5 Minuten später den Link nur, wenn Instagrams 24-Stunden-Fenster
  offen ist: Die Person hat in den 24 Stunden davor selbst geschrieben oder
  einen Button getippt (mit 5 Minuten Sicherheitsabstand). Jeder Button
  zählt, auch der einer Kampagne, die inzwischen pausiert oder gelöscht ist.
  Als Schreiben zählt jede DM, auch eine ohne Text: ein Foto, eine
  Sprachnachricht, ein Sticker oder das Herz. Eine DM ohne Text zählt aber
  erst ab dem Worker-Update, das sie kennt: Eine, die vorher kam oder in den
  Minuten zwischen dem Vercel-Deploy und „Worker now at …“, zählt nie (der
  ältere Worker übergeht ihren Auftrag). Eine bloße Reaktion auf eine
  Nachricht zählt nicht als Schreiben: Für das Tool öffnet sie das Fenster
  nicht. Bei einer Kampagne mit Follow-Gate prüft es dann wie bisher, ob die
  Person folgt.
  Sonst fragt das Tool Instagram gar nicht erst, auch nicht nach Name oder
  Folgen: Lesen öffnet das Fenster nicht, und Meta lehnt solche Nachrichten
  ab. Im Worker-Log (`pm2 logs`) steht dann „Read fallback skipped: no open
  messaging window“, im DM-Protokoll nichts. Lesebestätigungen werden weiter
  gespeichert und zählen weiter für „Nachrichten kommen nicht an“.
- Die Folgenachricht einer Kampagne prüft dasselbe Fenster direkt vor dem
  Senden. Ist es zu, geht nichts raus, und in der *Diagnose* steht
  „Follow-up not sent: messaging window closed“. Die Wartezeit darf weiter
  bis 1440 Minuten betragen. Ab mehr als 23 Stunden (1380 Minuten) warnt der
  Editor: Das Fenster zählt ab dem letzten Tippen oder der letzten DM der
  Person, und das war meist der Tipp oder die DM direkt vor dem Link.

### Meta-Limits: Wenn Instagram „zu viele Anfragen“ meldet

Meta begrenzt, wie viele Anfragen eine App in einem gleitenden Zeitfenster
stellen darf. Am 21.11.2026 kam nach etwa 25 privaten Antworten in 9 Minuten
(dazu rund 50 aufwendige Abrufe von Unterhaltungen und die Testläufe vom
Morgen) auf jede Anfrage der App nur noch „(#4) Application request limit
reached“, auch auf `GET /me`. Lesen von Beiträgen, Kommentaren und
Unterhaltungen ging weiter. Die Sperre hielt ungefähr eine Stunde: Neue
Versuche nach 5 und 15 Minuten scheiterten, 20 Minuten später gingen zwei
Nachrichten durch und die nächsten drei wieder nicht, etwa 50 Minuten nach
dem letzten aufwendigen Abruf ging alles wieder.

Was das Tool daraus macht:

- Als Limit zählen Metas Fehler 4, 17, 32, 613, 80002 und 80006 (zu viele
  Anfragen) und 368 (vorübergehend gesperrt). Bei einem Limit wurde nichts
  verschickt, die Nachricht kann also später raus. Vorher galten 32, 613,
  80002 und 80006 als „vielleicht zugestellt“ und wurden nie wiederholt.
- Lehnt Meta eine Nachricht (etwa die DM zu einem Kommentar: private
  Antwort, Eröffnungs-DM, Folgen-Bitte, Link) oder die Prüfung, ob die
  Person folgt, mit einem Limit ab, pausiert das Tool das Senden für dieses
  Instagram-Konto: 20 Minuten, bei 368 eine Stunde (einstellbar mit
  `META_THROTTLE_PAUSE_MINUTES` und `META_BLOCK_PAUSE_MINUTES`, 1 bis 240
  Minuten, in worker.env). Eine laufende Pause wird höchstens verlängert,
  nie verkürzt.
- Während der Pause fragt das Tool für die DMs zu Kommentaren nicht bei Meta
  an. Der Kommentar wartet im DM-Protokoll als „Ausstehend“ und kommt nach
  der Pause von selbst wieder dran, verteilt über die Minute danach, damit
  nicht alles auf einmal rausgeht. Der abgelehnte Versuch zählt nicht zu den
  drei Versuchen, die ein Kommentar hat. Erst nach 12 Pausen hintereinander
  (bei 20 Minuten etwa 4 Stunden) gibt das Tool auf, dann steht der
  Kommentar wie bisher auf „Fehlgeschlagen“, mit dem Grund. Doppelt geht
  dabei nichts raus: Vor dem Senden belegt jeder Versuch den Kommentar in
  der Datenbank, und nur einer kommt durch.
- Die öffentliche Antwort unter dem Kommentar kommt wie bisher erst nach der
  DM, also auch erst nach der Pause.
- Die regelmäßige Suche nach verpassten Kommentaren lässt ein pausiertes
  Konto aus, bis die Pause vorbei ist. Meldet Meta beim Lesen selbst ein
  Limit, bricht der Durchlauf an dieser Stelle ab (ein Eintrag in
  *Diagnose*), der nächste läuft wie geplant.
- *Diagnose* zeigt oben „Senden pausiert: Instagram-Limit erreicht“ mit dem
  Konto, der Uhrzeit, bis wann, und wie viele Nachrichten warten
  („Wartend“). In der Zeitleiste steht einmal pro Pause „Instagram-Limit für
  @konto erreicht: Senden pausiert bis …“, mit der Uhrzeit in deiner
  Zeitzone. Als Grund speichert der Worker beim wartenden Kommentar
  „Instagram request limit; next try at … UTC“ (der Worker rechnet in UTC).
- Schon vorher warnt die *Diagnose*: Meta meldet bei jeder Antwort, wie viel
  des Limits verbraucht ist. Ab 80 % schreibt der Worker höchstens alle 10
  Minuten pro Konto einen Eintrag mit den Prozentwerten.
- Das eigene Stundenlimit für private Antworten (750 pro Stunde und Konto)
  gilt weiter wie bisher.
- Genauso warten alle Nachrichten im Chat: nach einem Button-Klick (die
  Prüfung, ob die Person folgt, die Folgen-Bitte, der Link), die Antworten
  auf DMs, die Folgenachricht und alle Nachrichten der Angebote, auch Karte,
  Erinnerung und die Bestätigung nach der Eintragung. Instagram erlaubt
  Nachrichten nur bis 24 Stunden nach dem letzten Tippen oder der letzten DM
  der Person. Eine Nachricht wartet deshalb nur, wenn dieses Fenster nach der
  Pause noch offen ist. Sonst steht der Link oder die DM-Antwort im
  DM-Protokoll auf „Fehlgeschlagen“, und ein Angebot endet mit
  „Nachrichtenfenster geschlossen“.
- Auch im Chat geht dabei nichts doppelt raus: Die wartende Nachricht belegt
  vor dem Senden denselben Eintrag in der Datenbank wie der erste Versuch,
  und nur einer kommt durch. Hat die Person den Link nach der Pause schon auf
  anderem Weg bekommen, schickt ihr wartender Button-Klick ihn nicht noch
  einmal.
- Erst nach 12 Pausen hintereinander gibt das Tool auf: Link oder
  DM-Antwort stehen dann auf „Fehlgeschlagen“, ein Angebot endet mit
  „Rate-Limit“. Das gilt auch für einen Link, der hinter der Prüfung wartet,
  ob die Person folgt. Die Warte-Nachricht beim Follow-Gate fällt während
  einer Pause einfach weg.
- Geht ein wartender Link oder eine wartende DM-Antwort nach der Pause nicht
  mehr raus, steht der Eintrag im DM-Protokoll ebenfalls auf
  „Fehlgeschlagen“, mit dem Grund: wenn du die Kampagne in der Zwischenzeit
  pausiert oder geändert hast (etwa ihre Stichwörter oder die Antwort auf
  DMs), oder wenn die Prüfung nach der Pause kein Folgen mehr findet (dann
  bekommt die Person wieder die Folgen-Bitte). „Ausstehend“ bleibt dabei
  nichts hängen: Solange ein Link wartet, schickt das Tool ihn dieser Person
  nicht auf anderem Weg, etwa wenn sie die Eröffnungs-DM nur liest und nicht
  tippt.
- Über Zernio verbundene Konten bleiben, wie sie sind: Zernios eigenes Limit
  (HTTP 429) löst keine Pause aus.

Damit es gar nicht so weit kommt: Bei Tests nicht Dutzende Kommentare in
wenigen Minuten schreiben, und große Abrufe (etwa viele Unterhaltungen auf
einmal) nicht direkt vor einem Test.

#### Postfach: höchstens 40 Abrufe pro Stunde

Das *Postfach* (der Posteingang für DMs) liest die Unterhaltungen bei
Instagram, und diese Abrufe zählen zum selben Limit wie die DMs. Früher fragte
eine offene Seite alle 12 Sekunden nach Liste und Unterhaltung, bis zu
600-mal in der Stunde. Jetzt gilt:

- Die Liste der Unterhaltungen wird alle 2 Minuten gelesen, aber nur, solange
  der Tab sichtbar ist und du ihn benutzt (Maus, Tastatur, Scrollen). Im
  Hintergrund fragt die Seite nichts ab. Kommst du zurück und ist die Liste
  älter als eine Minute, liest sie sie einmal neu.
- Nach 10 Minuten ohne Eingabe hält die Seite an und zeigt „Nach 10 Minuten
  ohne Aktivität angehalten.“ *Aktualisieren* (oben rechts, immer da) liest
  sofort und startet die 2 Minuten neu; zum Tab zurückkehren auch.
- Eine offene Unterhaltung wird gelesen, wenn du sie öffnest, nachdem du
  gesendet hast, wenn die Liste darin eine neue Nachricht zeigt, und bei
  *Aktualisieren*. Einen eigenen Zeitgeber hat sie nicht mehr.
- Eine im Browser gespeicherte Kopie zeigt die Seite nur, solange sie jünger
  als eine Minute ist. Eine ältere zeigt sie gar nicht, du siehst kurz
  „Wird geladen …“. Eine Unterhaltung liest die Seite beim Öffnen ohnehin
  sofort neu. Eine Kopie der Liste zeigt sie beim Öffnen, bis die Kopie eine
  Minute alt ist. Dann liest sie die Liste wie beim Öffnen ohne Kopie: die
  ganze Liste, auch wenn Instagram eine Unterhaltung nicht vollständig
  liefert, und bei einem Fehler steht die Fehlermeldung an ihrer Stelle. Ist
  der Tab in dem Moment im Hintergrund, liest sie, sobald du zurückkommst.
  Pausiert das Postfach gerade (siehe unten), bleibt die Kopie stehen wie
  alles, was die Seite zeigt, und der erste Durchgang oder deine Rückkehr
  zum Tab nach der Pause liest die ganze Liste. Hat schon vorher ein Abruf
  die Kopie ersetzt (Rückkehr zum Tab, *Aktualisieren*, nach dem Senden),
  liest sie nicht noch einmal. Eine zurückgezogene Nachricht zeigt eine Kopie
  der Liste also nur, bis dieser Abruf da ist.
- Kopien, die älter als eine Minute sind, löscht die Seite aus dem Speicher
  des Browsers: beim Öffnen, nach jedem erfolgreichen Abruf und wenn du das
  Postfach verlässt. Ebenso jede andere Seite des Dashboards, wenn du sie
  öffnest.
  Eine Kopie, die beim Verlassen des Postfachs jünger als eine Minute ist,
  bleibt, bis du nach dieser Minute eine Seite des Dashboards öffnest oder
  den Tab schließt. Welches Konto du im Postfach zuletzt gewählt hast, bleibt
  gespeichert.
- Der Server erlaubt dem Postfach höchstens 40 Abrufe pro Stunde und
  Instagram-Konto, Liste und Unterhaltungen zusammen; die Stunde läuft ab dem
  ersten Abruf. Jede einzelne Anfrage an Instagram zählt: Braucht die Liste
  mehrere Seiten, oder kreist die Seite eine Unterhaltung ein, die Instagram
  nicht vollständig liefert („Details nicht verfügbar“), zählt jede dieser
  Anfragen. Die ganze Liste liest die Seite beim Öffnen ohne Kopie, anstelle
  einer Kopie (siehe oben) und bei *Aktualisieren*. Jeder andere Durchgang
  alle 2 Minuten fragt genau einmal, nach den neuesten Unterhaltungen; lehnt
  Instagram diese eine Anfrage ab, bleibt die Liste, wie sie ist, bis die
  Seite wieder die ganze Liste liest. Sind die 40 verbraucht, zeigt die
  Seite „Das Postfach pausiert bis HH:MM, damit Instagrams Anfrage-Limit
  nicht erreicht wird.“, behält, was sie zeigt, und liest erst ab dieser
  Uhrzeit wieder (frühestens nach 30 Sekunden, gezählt mit der Uhr deines
  Geräts). Gehen die 40 mitten im Lesen der ganzen Liste zu Ende, setzt die
  Seite das schon Gelesene oben auf das, was sie zeigt (die Liste wird
  dadurch nicht kürzer), und pausiert genauso. Die 40 stehen fest im Code
  (`lib/inbox/read-budget.ts`), es gibt keine Einstellung dafür.
- Solange der Worker das Senden für das Konto wegen eines Meta-Limits
  pausiert (siehe oben), liest das Postfach gar nicht bei Instagram und
  zeigt dieselbe Meldung mit dem Ende der Pause. Lehnt Instagram einen
  Abruf des Postfachs selbst wegen eines Limits ab, pausiert es ebenso, so
  lange, wie der Worker nach so einer Ablehnung pausiert (20 Minuten, bei
  einer Sperre eine Stunde), statt alle 2 Minuten wieder zu fragen.
- Ist die Verbindung zu Instagram unterbrochen (siehe *Verbindung
  verloren*), liest das Postfach nichts bei Instagram und zählt nichts mit.
  Beim Öffnen steht „Die Verbindung zu Instagram ist unterbrochen. Verbinde
  zuerst neu.“ an Stelle der Liste, später oben über der Liste, die stehen
  bleibt. Nach dem Neu-Verbinden liest es wieder.
- Scheitert *Aktualisieren*, bleibt die Liste stehen, und oben steht
  „Unterhaltungen konnten nicht geladen werden“, bis ein Abruf wieder
  klappt. Ein Durchgang alle 2 Minuten, der scheitert, bleibt still.
- Jede Anfrage der Liste wartet bis zu 20 Sekunden auf Instagram
  (früher 10), denn beim ersten Öffnen braucht Instagram manchmal länger. Ein
  Abruf der Liste oder einer Unterhaltung darf auf dem Server höchstens 60
  Sekunden dauern. Braucht die Liste mehrere Anfragen nacheinander, etwa
  weil die Seite eine Unterhaltung einkreist, die Instagram nicht vollständig
  liefert, und antwortet Instagram dabei langsam, kann das trotzdem zu lang
  werden. Dann steht wie bisher „Unterhaltungen konnten nicht geladen
  werden“.
- Senden von Hand ist nie gesperrt und zählt nicht mit.
- Ein offenes, benutztes Postfach liest etwa 30-mal in der Stunde die Liste,
  dazu einmal je neue Nachricht in der offenen Unterhaltung. Wer viele
  Unterhaltungen nacheinander öffnet, kommt schneller an die 40.
- Fällt Redis aus oder antwortet nicht innerhalb von 3 Sekunden, ist der
  Abruf erlaubt (mit einer Warnung im Log): Die Grenze ist ein
  Sicherheitsnetz, keine Zugangssperre.

#### Übersicht: Statistiken für höchstens 12 Beiträge

Die *Übersicht* zeigt pro Beitrag Aufrufe, Reichweite, Speicherungen und
Teilen. Dafür fragt sie Instagram für jeden Beitrag einzeln (Recht
`instagram_manage_insights`). Früher waren das bei „Gesamter Zeitraum“ bis zu
500 Abfragen bei jedem Öffnen. Jetzt gilt:

- Die Seite öffnet mit „Letzte 12“. Statistiken holt sie nur für die 12
  neuesten Beiträge, 3 gleichzeitig.
- Bei 25, 50 oder 100 Beiträgen und bei „Gesamter Zeitraum“ (weiter höchstens
  500 Beiträge) zeigt sie Likes und Kommentare für alle Beiträge, die
  Statistiken aber nur für die 12 neuesten. Darüber steht dann „Aufrufe,
  Reichweite, Speicherungen und Teilen gelten für die 12 neuesten Beiträge.“
  Die Summen dieser vier Werte zählen nur diese Beiträge.
- Die Statistik eines Beitrags bleibt 6 Stunden gespeichert (Redis), die ganze
  Seite 10 Minuten. Öffnest du die Übersicht innerhalb von 10 Minuten wieder,
  siehst du den gespeicherten Stand („Stand: HH:MM“), und es geht keine
  Anfrage an Instagram. Die Statistik-Zahlen können also bis zu 6 Stunden alt
  sein; Likes und Kommentare höchstens 10 Minuten.
- Die Follower-Zahl kommt aus dem täglichen Eintrag (Cron um 07:00 UTC),
  sobald es ihn gibt. Sonst fragt die Seite einmal das Profil ab, wie bisher
  (beim ersten Öffnen eines neuen Kontos mit dem Verlauf der letzten 30 Tage).
- Meldet Instagram ein Limit, fragt die Seite in diesem Durchgang keinen
  weiteren Beitrag ab. Eine gescheiterte Abfrage wird nicht gespeichert und
  beim nächsten Öffnen nach den 10 Minuten wiederholt.
- Für die App-Prüfung bei Meta: Das Recht `instagram_manage_insights` braucht
  Aufrufe in den 30 Tagen vor dem Einreichen. Öffne die Übersicht in dieser
  Zeit mindestens einmal (bei einem Stand älter als 6 Stunden fragt sie
  Instagram).
- Über Zernio verbundene Konten bleiben, wie sie sind.

## Manuell senden

Die Seite *Kommentare* im Menü (nur für Inhaber und Admins) zeigt die
Kommentare unter deinen 15 neuesten Beiträgen aus den letzten 7 Tagen, die
neuesten zuerst. „Mehr laden“ nimmt jeweils 15 Beiträge dazu, bis 60. Deine
eigenen Kommentare stehen nicht drin, Antworten unter einem Kommentar sind
keine eigene Zeile. Zuerst siehst du nur die Kommentare „Ohne DM“, mit „Alle“
auch die, zu denen schon eine DM rausging.

Pro Kommentar steht da:

- „DM gesendet · Kampagne“ (mit „von Hand“, wenn du sie hier geschickt hast,
  oder „nicht bestätigt“, wenn Meta unklar geantwortet hat), sonst „Keine DM“
  und darunter, wie der letzte Versuch ausging.
- „Du hast geantwortet“, wenn dein Konto unter dem Kommentar öffentlich
  geantwortet hat.
- „Frage“, wenn der Kommentar ein Fragezeichen hat: Kampagnen mit
  Fragen-Filter lassen ihn von selbst aus.
- „Passt zu: Kampagne“, wenn eine Kampagne ihn von selbst beantworten würde.
  Die Seite rechnet das wie der Worker: Keyword als ganzes Wort (sofern die
  Kampagne nichts anderes sagt), Fragen-Filter, und eine Kampagne für genau
  diesen Beitrag geht vor einer für alle Beiträge.

Darunter wählst du die Kampagne (vorausgewählt ist die passende, sonst
keine) und tippst „DM senden“. Gedacht ist das für Kommentare ohne das genaue
Keyword („kallt“, „Guide bitte“, das Keyword mitten in einem längeren Wort),
für Kommentare, die du erst von Hand beantwortet hast, und für jemanden, der
unter deiner Antwort nach dem Guide fragt (dann schickst du die DM zu seinem
ursprünglichen Kommentar).

- Die DM geht raus wie bei einem Kommentar mit Keyword, mit allem, was die
  Kampagne danach macht: Follow-Gate, Link, Tag, Folgenachricht, Angebote.
  Auch eine pausierte Kampagne lässt sich so senden; die Seite sagt dazu,
  dass sie pausiert ist. Tippt die Person danach auf den Button der DM
  (etwa „Ich folge“), bekommt sie den Link wie bei einer aktiven Kampagne.
  Für alle anderen bleibt die Kampagne pausiert.
- „Öffentlich antworten“ postet die öffentliche Antwort der Kampagne unter
  den Kommentar. Es ist an, außer wenn du dort schon geantwortet hast. Lässt
  du es aus, postet auch später kein automatischer Durchlauf die Antwort zu
  diesem Kommentar, auch nicht, während die DM noch unterwegs ist oder wenn
  Instagram sie ablehnt. Erst wenn du die DM noch einmal mit Haken schickst,
  kommt die Antwort.
- Nach dem Tippen steht in der Zeile „Wird gesendet …“, nach ein paar
  Sekunden das Ergebnis aus dem DM-Protokoll. Dort steht bei solchen DMs
  „(manuell)“ als Keyword. Schickst du mehrere DMs kurz hintereinander,
  gehen sie im Abstand von 20 Sekunden raus, damit Instagram keinen Schwall
  bekommt; die Zeile sagt dann, gegen wann.

Was nicht geht, und warum:

- Instagram erlaubt pro Kommentar genau eine DM (private Antwort). Ging schon
  eine raus, auch mit einer anderen Kampagne, oder vielleicht (unklare
  Antwort von Meta), ist „DM senden“ gesperrt. Schickt der Worker in dem
  Moment selbst eine DM zu demselben Kommentar, wartet einer von beiden auf
  den anderen: Doppelt geht nichts raus. Lehnt Instagram die andere DM ab,
  geht die wartende kurz danach raus.
- Instagram erlaubt die DM nur bis 7 Tage nach dem Kommentar. Ältere
  Kommentare zeigt die Seite nicht.
- Hat Instagram die DM einer Kampagne zu einem Kommentar dreimal abgelehnt,
  ist mit dieser Kampagne Schluss (wie bei den automatischen Versuchen).
- Während einer Meta-Pause (siehe *Meta-Limits* oben) liest die Seite nichts
  und zeigt, bis wann die Pause dauert. Danach lädt sie die Kommentare von
  selbst neu.
- Höchstens 15 DMs von Hand pro Stunde und Konto, egal, wer klickt, und 30
  pro Minute und Person. Am 21.11.2026 haben etwa 25 private Antworten und
  50 Abrufe in einer Stunde das Meta-Limit gerissen, danach ging eine Stunde
  lang gar nichts mehr raus.
- Nur für Konten, die über die eigene Meta-App verbunden sind, nicht über
  Zernio.

Was das bei Meta kostet: Ein Aufruf der Seite liest einmal die Beiträge und
je Beitrag einmal die neuesten 50 Kommentare, bei 15 Beiträgen also
höchstens 16 Leseanfragen; Beiträge ohne einen einzigen Kommentar liest sie
gar nicht. Die App hebt die Antworten 60 Sekunden lang auf: Wer die Seite
in dieser Zeit neu lädt oder mehr lädt, fragt Meta nur nach dem, was noch
fehlt. Im Hintergrund liest die Seite nichts; nach dem Senden fragt sie nur
das DM-Protokoll ab. „DM senden“ liest den einen Kommentar noch einmal bei
Instagram nach (unter welchem Beitrag, wie alt, von wem) und legt die DM dann
in die Warteschlange des Workers, der sie verschickt.

Beim Ausrollen muss auch der Worker aktualisiert werden (siehe *Updates*).
Solange noch der alte Worker läuft, lehnt die Seite „DM senden“ ab („Der
Versand-Dienst ist noch nicht auf dem neuesten Stand“): Der alte Worker
würde den Kommentar sonst wie einen normalen behandeln und mit der Kampagne
beantworten, die von selbst passt, oder gar nicht.

## Verbindung verloren

Am 25.11.2026 hat Meta der App nach dem Verknüpfen von Instagram mit Facebook
still und leise den Zugriff auf das Konto entzogen: Jede Anfrage scheiterte
mit „Object … does not exist, cannot be loaded due to missing permissions“
(Fehler 100/33), es kamen keine Webhooks mehr, und trotzdem stand überall
„Verbunden“. Vier Stunden lang ging keine DM raus, ohne dass es jemand
merkte. Seitdem prüft der Worker die Verbindung selbst.

So erkennt das Tool es:

- Bei jedem Durchlauf der Kommentar-Suche (alle 30 Minuten,
  `COMMENT_POLL_INTERVAL_MS`) fragt der Worker jedes über die eigene
  Meta-App verbundene Konto einmal kurz bei Meta ab
  (`/{ig-id}?fields=id,username`), auch ein Konto ohne aktive Kampagne. Das
  ist eine sehr kleine Anfrage, zwei pro Stunde und Konto.
- Als „verloren“ zählen nur eindeutige Antworten: ein ungültiger oder
  widerrufener Zugang (Fehler 190, 102, 463, 467), fehlende Berechtigungen
  (10, 200 bis 299) und „Konto nicht gefunden“ (100/33). Ein Meta-Limit,
  ein Netzwerkfehler, eine Störung bei Meta (5xx) oder andere Fehler zählen
  nicht.
- Erst zwei solche Antworten hintereinander, mindestens einen Durchlauf
  auseinander, gelten als Unterbrechung: Ein kurzer Aussetzer löst keinen
  Alarm aus. Bei 30 Minuten weißt du es also 30 bis 60 Minuten nach dem
  Verlust. „Unterbrochen seit“ nennt die Zeit der ersten fehlgeschlagenen
  Prüfung.
- Während einer Meta-Pause (siehe *Meta-Limits* oben) fragt der Worker
  nicht nach und meldet auch keine Unterbrechung.
- Über Zernio verbundene Konten prüft das Tool nicht.

Was dann passiert:

- Alle Inhaber und Admins des Workspaces bekommen eine E-Mail an die
  Adresse, mit der sie sich anmelden: „Instagram-Verbindung unterbrochen:
  sustainabim DM sendet gerade keine DMs“, mit der Uhrzeit (deutsche Zeit), was
  das bedeutet, den üblichen Ursachen und den drei Schritten zum
  Neu-Verbinden mit einem Link auf die Einstellungen. Mitglieder bekommen
  sie nicht. Ist die Verbindung 24 Stunden später noch weg, kommt genau eine
  Erinnerung. Höchstens eine Warn-E-Mail in 24 Stunden pro Konto, auch wenn
  die Verbindung mehrmals abreißt; die Entwarnung „wieder da“ (siehe unten)
  kommt zusätzlich. Reißt die Verbindung nach einer Entwarnung wieder ab,
  kommt die Warnung sofort, damit deine letzte E-Mail nicht „wieder da“
  sagt, während nichts rausgeht; das aber höchstens einmal in 24 Stunden.
  Die E-Mail enthält weder Tracking noch Zugangsdaten (in Resend das
  Öffnungs- und Klick-Tracking der Domain ausgeschaltet lassen).
- Oben auf jeder Seite des Dashboards steht ein roter Hinweis
  „Instagram-Verbindung unterbrochen“ mit dem Grund und „Neu verbinden“.
  In den *Einstellungen* steht beim Konto „Verbindung unterbrochen seit …“
  statt „Verbunden“, mit dem Grund. Die *Diagnose* listet die Unterbrechung oben auf, mit Grund,
  Meta-Code und ob die E-Mail raus ist. Auf der Seite *Kommentare* ist
  „DM senden“ gesperrt, bis du neu verbunden hast. Das *Postfach* liest
  dann nichts bei Instagram und sagt, dass die Verbindung unterbrochen ist.
- `GET /api/health` meldet sie unter `checks.instagram` mit
  `"status": "degraded"` und der Liste der Konten. Der HTTP-Status und der
  oberste `status` bleiben, wie sie sind: Ein externer Monitor schlägt
  deshalb nicht an. Wer darauf reagieren will, liest `checks.instagram`.

So verbindest du neu (Inhaber oder Admin, etwa zwei Minuten):

1. *Einstellungen* öffnen (der Link in der E-Mail führt direkt hin).
2. „Neu verbinden“ tippen (oder „Instagram verbinden“), dann „Weiter zu
   Meta“, und bei Meta anmelden.
3. Das Instagram-Konto wählen und, falls es mit einer Facebook-Seite
   verknüpft ist, auch diese Seite. Alle Berechtigungen erlauben.

Ist Instagram mit einer Facebook-Seite verknüpft (etwa für Musik über
Metricool), stellt Meta Button-Tipps, DMs und Lesebestätigungen nur zu,
wenn die App auch die Seite hat. Fehlt sie, kommen Kommentare weiter an,
aber nach der ersten DM passiert nichts mehr, ohne Fehlermeldung (so am
25./26.11.2026). Die Anmelde-Konfiguration der Meta-App braucht dafür die
Asset-Art „Seiten“ und die Rechte `pages_show_list` und
`pages_read_engagement`; nach einer Änderung dort einmal neu verbinden. Ob
die App die Seite hat, steht in den *Einstellungen* beim Konto
(„Facebook-Seite: …“, siehe *Instagram verbinden und trennen*).

Danach ist die Unterbrechung sofort vorbei, Hinweis und Sperre
verschwinden. Ohne Neu-Verbinden endet sie mit der ersten Prüfung, die
wieder durchkommt. In beiden Fällen holt der Worker gleich danach die
Kommentare aus der Zwischenzeit nach, genau einmal pro Unterbrechung:

- Er liest deine Beiträge (die neuesten 300) und bei jedem Beitrag, zu dem
  eine aktive Kampagne passt und der Kommentare hat, die Kommentare ab dem
  Beginn der Unterbrechung minus 45 Minuten (höchstens 500 Seiten mit je 50
  Kommentaren). Was dabei liegen bleibt (ältere Beiträge, Beiträge über der
  Grenze, Beiträge, die Meta nicht hergibt), steht in der *Diagnose* und in
  der E-Mail danach.
- Jeder Kommentar, der zu einer aktiven Kampagne passt (Keywords als ganzes
  Wort, Fragen-Filter, Kampagne des Beitrags vor „jeder Beitrag“, wie bei
  der normalen Suche), höchstens 7 Tage alt ist, nicht von dir selbst ist
  und noch keine DM bekommen hat, bekommt seine DM: eine alle 2,5 Minuten,
  also höchstens 24 pro Stunde, damit auch nach einer langen Unterbrechung
  kein Schwall an Meta geht. Jeder Kommentar bekommt dabei höchstens eine
  DM, wie immer.
- Meldet Meta schon 60 % eines Limits, warten die nachgeholten DMs, bis
  wieder Luft ist: Neue Kommentare und Leute, die gerade auf einen Button
  tippen, gehen vor. Trifft eine Meta-Pause das Nachholen, reihen sich die
  wartenden DMs danach im selben Abstand wieder ein, statt alle auf einmal
  rauszugehen.
- Reißt die Verbindung wieder ab, während nachgeholte DMs noch warten, geht
  keine davon raus, und keine verbraucht einen ihrer drei Versuche. Das
  Nachholen nach dieser Unterbrechung oder die normale Suche schickt sie
  später, und auf der Seite *Kommentare* kannst du sie von Hand senden.
- Kommentare, auf die du in der Zwischenzeit schon selbst geantwortet hast,
  bekommen keine automatische DM (vielleicht hast du den Guide schon von
  Hand geschickt). Diese Kommentare stehen in der E-Mail und in der
  *Diagnose* mit Name, Text, Uhrzeit und Link zum Beitrag. Soll jemand davon die DM doch noch
  bekommen, schick sie auf der Seite *Kommentare* mit „DM senden“.
- Während einer Meta-Pause liest der Worker nichts und macht nach der Pause
  dort weiter, wo er aufgehört hat. Dasselbe, wenn Meta ein Limit meldet,
  der Worker neu startet oder Meta schon 60 % eines Limits meldet. Nach 24
  Stunden hört er mit dem auf, was er hat.
- Solange das Nachholen läuft und bis die letzte nachgeholte DM raus ist,
  lässt die normale Suche nach verpassten Kommentaren dieses Konto aus,
  damit nichts doppelt angestoßen wird.

Ist alles nachgeholt, bekommen alle Inhaber und Admins die E-Mail
„Instagram-Verbindung wieder da: sustainabim DM sendet wieder DMs“: wie lange die
Verbindung weg war, wie viele Kommentare ihre DM jetzt bekommen, die Liste
der Kommentare, auf die du selbst geantwortet hast, und der Link zur Seite
*Kommentare*. Auch die *Diagnose* zeigt das sieben Tage lang. Die E-Mail
kommt einmal; ist die Verbindung bis dahin schon wieder weg oder ging sie 24
Stunden lang nicht raus, kommt sie nicht mehr.

Neu verbinden musst du immer, wenn sich bei der Verknüpfung etwas ändert:
Instagram mit Facebook verknüpft oder davon getrennt, Änderungen im
Unternehmensportfolio (Meta Business Suite), die App in Instagram unter
„Apps und Websites“ entfernt, Passwort- oder Sicherheitsänderungen.

Damit die E-Mail rausgeht, braucht der Worker die E-Mail-Einstellungen:
`deploy/make-env.mjs` schreibt `RESEND_API_KEY`, `EMAIL_FROM` und
`DEFAULT_LOCALE=de` jetzt auch in `worker.env`; die Adresse für den Link in
der E-Mail steht dort schon als `NEXTAUTH_URL`. Auf einem schon laufenden
Server erst `worker.env` neu erzeugen (`node deploy/make-env.mjs <ordner>`)
und hochladen (`bash deploy/oracle/upload-env.sh <server-ip>
<ordner>/worker.env`). Fehlen die Einstellungen, schreibt der Worker einmal
pro Start eine Warnung in die *Diagnose* („Hinweis-E-Mails zu
Instagram-Störungen können nicht rausgehen“, das gilt für die unterbrochene
Verbindung und für fehlende Button-Tipps) und schickt keine E-Mail; der
Hinweis im Dashboard kommt trotzdem. Ohne eigene Domain in Resend
(Absender `onboarding@resend.dev`) kommt die E-Mail, wie die Login-Mails,
nur an der Adresse deines Resend-Kontos an. Läuft die Anmeldung über einen
eigenen SMTP-Server (`EMAIL_SERVER`), schickt der Worker auch die E-Mail
darüber.

### Nachrichten kommen nicht an

Am 25./26.11.2026 kamen nach dem Verknüpfen von Instagram mit einer
Facebook-Seite 21 Stunden lang zwar alle Kommentare an, aber keine
Button-Tipps, keine DMs und keine Lesebestätigungen. Jede erste DM ging raus,
doch wer auf „Ja, schick ihn mir“ getippt hat, bekam nichts. Die Prüfung oben
blieb grün, weil das Konto und seine Kommentare lesbar waren, und niemand
merkte etwas. Seitdem achtet der Worker auch darauf.

So erkennt das Tool es, ganz ohne Anfrage an Meta, nur aus der eigenen
Datenbank:

- Bei jedem Durchlauf der Kommentar-Suche (alle 30 Minuten) schaut der
  Worker bei jedem über die eigene Meta-App verbundenen Konto nach, wer eine
  erste DM (die mit dem Button) bekommen hat und ob danach irgendetwas aus
  den DMs angekommen ist: ein Button-Tipp, eine DM (nicht die Kopie deiner
  eigenen), eine Lesebestätigung oder eine Reaktion, auch als „Standby“,
  wenn gerade eine andere App die Unterhaltungen bekommt. Kommentare zählen
  nicht.
- „Still“ ist eine Prüfung, wenn seit der ersten von genug ersten DMs, die
  alle mindestens 12 Stunden alt sind, nichts mehr angekommen ist. Genug
  heißt: mindestens 3 verschiedene Leute, die ihre erste DM vor 12 bis 18
  Stunden bekommen haben, also kurz nacheinander. Oder mindestens 5
  verschiedene Leute seit dem, was zuletzt ankam, egal wie weit auseinander:
  An ruhigen Tagen gehen nur ein paar erste DMs am Tag raus, und ohne diese
  zweite Regel würde eine Störung dann erst nach Tagen oder nie auffallen.
- Erst zwei stille Prüfungen hintereinander, mindestens einen Durchlauf
  auseinander, gelten als Störung. Die zweite schaut auf dieselben ersten
  DMs wie die erste und darauf, ob seitdem etwas angekommen ist. Vergessen
  wird die erste nur, wenn wirklich etwas ankam (oder die Verbindung
  zwischendurch unterbrochen war), nicht weil ihre DMs inzwischen zu alt
  sind. Nach 24 Stunden ohne zweite Prüfung fängt sie von vorn an. „Seit“
  nennt die Zeit, zu der zuletzt etwas aus den DMs ankam.
- Es zählen nur erste DMs: nicht der Link nach einem Tipp, keine Antworten
  auf DM-Keywords, keine DMs, bei denen unklar ist, ob sie ankamen, und nur
  DMs nach dem Ende der letzten Unterbrechung der Verbindung.
- Keine Prüfung, solange die Verbindung unterbrochen ist oder die
  Verbindungsprüfung oben gerade einmal fehlgeschlagen ist (dann kommt
  ohnehin nichts an), solange eine Meta-Pause läuft und solange das Konto
  keine aktive Kampagne mit erster DM hat.

Die Grenzen sind an den echten Daten vom 20. bis 26.11.2026 eingestellt.
Die Störung hätte das Tool am 26.11. zwischen 10:22 und 10:51 Uhr gemeldet,
je nachdem, auf welche Minute die Durchläufe fallen (um 10:30 Uhr bei
Durchläufen zur vollen und zur halben Stunde), also gut 12 Stunden nach den
ersten DMs ohne Antwort und rund eine Stunde, bevor sie behoben war. Davor
hätte es nie angeschlagen, auch nicht in ruhigen Nächten. Am knappsten war
die Nacht vom 24. auf den 25.11.: Fünf Leute bekamen zwischen 13:06 und
23:17 Uhr ihre erste DM, und 24 Stunden lang kam nichts zurück, bis um 08:16
Uhr eine Lesebestätigung eintraf. Eine stille Prüfung hätte es frühestens 93
Minuten danach gegeben, nach der Regel mit den 5 Leuten erst drei Stunden
danach. Zusätzliche Fehlalarme gab es mit ihr keine, auch nicht, wenn alles
von einer oder zwei Personen gefehlt hätte oder alles bis zu zwei Stunden
später gekommen wäre. Eine Störung an den ruhigeren Tagen davor (ab dem
22.11. um 01:00 Uhr) hätte das Tool am 24.11. zwischen 04:31 und 05:00 Uhr
gemeldet statt erst am 25.11. zwischen 10:20 und 10:49 Uhr. Je weniger erste
DMs rausgehen, desto länger dauert es: Wer nichts zurückschickt, kann auch
einfach noch nicht reingeschaut haben. Ein falscher Alarm ist schlimmer als
ein paar Stunden Verzögerung; deshalb sind die Grenzen eher vorsichtig.

Ändern lassen sie sich in `worker.env`, nötig ist das nicht:
`MESSAGING_SILENCE_MIN_PEOPLE` (wie viele Leute, Standard 3, erlaubt 2 bis
10), `MESSAGING_SILENCE_MIN_AGE_HOURS` (wie alt ihre erste DM mindestens
ist, Standard 12, erlaubt 4 bis 36), `MESSAGING_SILENCE_WINDOW_HOURS`
(wie alt höchstens, Standard 6 mehr als das Mindestalter, also 18; erlaubt
1 bis 48 mehr) und `MESSAGING_SILENCE_SPREAD_MIN_PEOPLE` (wie viele Leute,
wenn ihre DMs weit auseinander liegen, Standard 2 mehr als die Leute, also
5; erlaubt 1 bis 20 mehr). Werte außerhalb setzt der Worker auf die nächste
Grenze, Unsinniges auf den Standard, und schreibt das einmal pro Start in
die *Diagnose*. Weniger Leute oder kürzere Zeiten melden früher, aber auch
öfter falsch.

Was dann passiert, genau wie bei der unterbrochenen Verbindung:

- Alle Inhaber und Admins bekommen die E-Mail „Instagram gibt keine
  Button-Tipps weiter: Nach der ersten DM passiert nichts“: seit wann, was
  das heißt, die üblichen Ursachen und wie du es behebst, mit dem Link auf die
  Einstellungen. Ist nach 24 Stunden immer noch nichts angekommen, kommt
  genau eine Erinnerung. Höchstens eine solche Warnung in 24 Stunden pro
  Konto; kommt nach einer Entwarnung wieder eine Störung, warnt das Tool
  sofort, aber höchstens einmal in 24 Stunden. Die E-Mails zur unterbrochenen
  Verbindung zählen dabei nicht mit. Gleiche Einstellungen, gleicher Versand.
- Oben auf jeder Seite steht ein roter Hinweis „Instagram gibt keine
  Button-Tipps weiter“ mit den Ursachen und „Neu verbinden“. In den
  *Einstellungen* steht beim Konto „Seit … keine Button-Tipps, DMs und
  Lesebestätigungen“, oben „Nachrichten kommen nicht an“ statt „Verbunden“.
  Die *Diagnose* listet die Störung mit der E-Mail. Ist gleichzeitig die
  Verbindung unterbrochen, zeigt das Dashboard nur das.
- `GET /api/health` meldet sie unter `checks.instagram` mit
  `"status": "degraded"` und der Liste `silences` (Grund
  `messaging-silence`). HTTP-Status und oberster `status` bleiben, wie sie
  sind.
- DMs gehen weiter raus, „DM senden“ auf der Seite *Kommentare* geht auch.

Die üblichen Ursachen und was du tust:

1. Instagram wurde mit einer Facebook-Seite verknüpft oder davon getrennt:
   neu verbinden und dabei die Seite mit auswählen (siehe oben).
2. In Instagram ist „Zugriff auf Nachrichten erlauben“ ausgeschaltet:
   einschalten.
3. In der Meta Business Suite ist unter „Weiterleiten von Unterhaltungen“
   eine andere App als Standard für Instagram eingetragen: deine eigene
   Meta-App dort als Standard eintragen. Diesen Fall meldet das Tool nicht:
   Meta stellt Button-Tipps und DMs dann als „Standby“ zu, und die zählen
   als angekommen (siehe oben), obwohl das Tool sie nicht beantwortet.
   Erkennen lässt er sich nur in der Datenbank: an `WebhookEvent`-Einträgen,
   deren DM-Ereignisse nur unter `standby` stehen.

Vorbei ist die Störung mit dem ersten Button-Tipp, der ersten DM, Reaktion
oder Lesebestätigung, die wieder ankommt: sofort, wenn sie ankommt, sonst
mit dem nächsten Durchlauf. Neu verbinden allein beendet sie nicht, erst
etwas, das wirklich ankommt.

Gleich danach sucht der Worker die Button-Tipps, die in der Störung verloren
gegangen sind, genau einmal pro Störung:

- Er schaut sich alle an, die in der Störung eine erste DM bekommen haben
  und seitdem weder noch einmal getippt noch den Link bekommen haben. Wer
  nach der Störung selbst noch einmal getippt hat, hat seine Antwort schon.
  Ebenso alle, die ihre erste DM in den 24 Stunden vor der Störung bekommen
  haben: Wer erst in der Störung getippt hat, hat genauso nichts bekommen.
  Die zählen aber nur mit, wenn er bei ihnen so einen Tipp findet.
  Höchstens 50 Leute, die mit der neuesten ersten DM zuerst; alle weiteren
  zählen als „nicht nachgesehen“. Kampagnen, die du inzwischen pausiert
  hast, lässt er aus, außer du hast der Person die DM von Hand geschickt.
- Ihre Unterhaltungen findet er in der Liste deiner Unterhaltungen bei Meta,
  die neuesten zuerst. Eine Unterhaltung, in der nach der ersten DM nichts
  mehr kam, liest er gar nicht, jede andere einmal. Zwischen zwei Anfragen
  an Meta liegen mindestens 5 Sekunden, damit es nicht wie am 21.11. zu
  viele auf einmal werden.
- Ein verlorener Tipp ist eine Nachricht der Person, deren Text genau die
  Beschriftung eines Buttons der Kampagne ist (der ersten DM oder der Bitte,
  dir zu folgen) und die nach ihrer ersten DM und in der Störung kam. So
  zeigt Instagram einen Tipp in der Unterhaltung an.
- Viele Kampagnen haben denselben Button-Text („Ja, schick ihn mir“). Hat
  jemand die erste DM von zwei solchen Kampagnen bekommen, gehört jeder Tipp
  zu einer davon, der neueste zur zuletzt geschickten DM. Gibt es weniger
  Tipps als solche Kampagnen, macht das Tool bei der anderen nicht weiter,
  sondern nennt sie dir: Ob der Tipp ihr galt, lässt sich nicht erkennen.
- Hat nach dem Tipp jemand von deinem Konto in die Unterhaltung geschrieben,
  zum Beispiel du von Hand mit dem Link, macht das Tool nicht weiter,
  sondern nennt dir die Person. Was das Tool selbst geschickt hat, zählt
  nicht als so eine Nachricht, soweit es das in der Datenbank festhält: erste
  DMs anderer Kampagnen, Links, Antworten auf DM-Keywords und die Nachrichten
  eines Angebots. Eine Bitte, dir zu folgen, oder ein Dankeschön nach dem
  Link hält es nicht fest; die zählen deshalb wie eine Nachricht von dir.
- Für jeden anderen Tipp macht das Tool weiter, als wäre er gleich
  angekommen: Folge-Check, Link und was danach kommt wie gewohnt, mit dem
  Tipp als Beginn von Instagrams 24 Stunden. Die ältesten Tipps zuerst, dann
  etwa einer alle 2,5 Minuten, auch wenn zwischendurch eine Meta-Pause
  kommt. Den Link bekommt dabei niemand doppelt: Hat die Person inzwischen
  noch einmal getippt, eine Antwort auf ein DM-Keyword oder den Link schon
  bekommen, schickt das Tool nichts.
- Instagram erlaubt eine Antwort nur bis 24 Stunden nach dem Tipp. Bleibt
  davon keine Stunde mehr, schickt das Tool nichts, sondern nennt dir die
  Person. Ebenso, wenn du die Kampagne inzwischen pausiert hast.
- Während einer Meta-Pause liest der Worker nichts. Meldet Meta schon 60 %
  eines Limits, wartet er 15 Minuten. Nach einem Neustart macht er dort
  weiter, wo er war. Nach 24 Stunden hört er mit dem auf, was er hat.

Ist die Suche fertig, bekommen alle Inhaber und Admins die Entwarnung
„Instagram gibt wieder Button-Tipps an sustainabim DM weiter“: wie lange die
Störung dauerte, bei wie vielen verlorenen Tipps es jetzt weitergeht, bei
wem das Tool nicht mehr weitermachen konnte (Name, Kampagne, Uhrzeit des
Tipps und warum; schau dir diese Unterhaltungen am besten selbst an und
schick den Leuten, worum sie gebeten haben, falls sie es noch nicht haben),
wie viele die erste DM bekommen, aber nicht getippt haben, und bei wem
das Tool nicht nachsehen konnte. Die *Diagnose* zeigt dasselbe sieben Tage
lang; solange die Suche läuft, steht dort „Suche nach Button-Tipps, die in
dieser Zeit verloren gegangen sind …“.

Folgen zwei Störungen kurz aufeinander, nennt die Entwarnung beide mit
ihren eigenen Zeiten („Schon davor kam einmal nichts an: …“). Endet die
zweite, bevor die Suche nach der ersten lief, sucht das Tool für beide auf
einmal. War die Suche nach der ersten fertig, als die zweite schon lief,
kommt ihre Entwarnung nicht (sie würde sagen, dass wieder alles ankommt):
Was sie gefunden hat, vor allem die Leute, denen du selbst schreiben
solltest, steht dann in der Entwarnung nach der zweiten.

## Zurückgezogene Nachrichten

Zieht jemand eine DM zurück („Senden rückgängig machen“ in Instagram),
meldet Meta das per Webhook. Meta verlangt dann, dass die App löscht, was sie
von dieser Nachricht gespeichert hat, und die App-Prüfung testet das. Das
Tool erledigt es noch in derselben Anfrage, ohne Anfrage an Instagram
(`lib/conversation/unsent.ts`):

- Im *DM-Protokoll* verliert der Eintrag der Antwort auf diese DM (die
  Antwort auf ein DM-Keyword) ihren Text. Dort, im Verlauf des Kontakts,
  unter „Letzte Aktivitäten“ im *Dashboard* und in der *Diagnose* steht dann
  „Nachricht zurückgezogen“. Wartet die Antwort noch (etwa auf das Ende
  einer Meta-Pause), geht sie nicht mehr raus: Der Eintrag steht auf
  „Fehlgeschlagen“ mit „Not sent: the person unsent the message“.
- Geplante Antworten stoppt es: Den Auftrag für diese DM und seine Kopien
  für eine Meta-Pause nimmt es aus der Warteschlange. Arbeitet der Worker
  den Auftrag gerade ab, löscht es den Text aus dessen Daten, und der Worker
  schickt nichts mehr, wenn er die Rücknahme vor dem Senden bemerkt; am Ende
  löscht er den Text auch aus seinen eigenen Daten und aus dem DM-Protokoll.
- Die gespeicherten Meldungen von Meta (`WebhookEvent`) der letzten 30 Tage
  mit dieser Nachricht verlieren deren Inhalt: Text, Anhänge und worauf sie
  antwortete. Es bleiben die Kennung der Nachricht und Metas Merkmale, damit
  *Nachrichten kommen nicht an* sie weiter mitzählt; Button-Tipps und
  Lesebestätigungen in derselben Meldung bleiben, wie sie sind. Ältere
  Meldungen löscht das Tool nach 30 Tagen ganz (siehe *Löschfristen*).
- 7 Tage lang merkt sich das Tool die Rücknahme in Redis
  (`own:unsent:<Prüfwert>`, nur ein Prüfwert der Kennung, kein Text). Kommt
  die ursprüngliche Nachricht erst danach an, etwa weil Meta sie nach einem
  Fehler noch einmal schickt, speichert das Tool sie ohne Inhalt, beantwortet
  sie nicht und trägt sie nicht als DM des Kontakts ein. Ebenso, wenn
  Nachricht und Rücknahme in derselben Meldung kommen. Kommen beide im
  selben Moment an, sieht das Tool direkt nach dem Speichern der Nachricht
  noch einmal nach der Rücknahme. Ist sie da, entfernt es den Inhalt sofort
  und beantwortet die Nachricht nicht.
- In der *Diagnose* steht einmal „Unsent message: its stored text was
  removed“, ohne Text und ohne Instagram-ID. Die Zahlen dazu (Einträge im
  DM-Protokoll, gespeicherte Meldungen, Aufträge) stehen nur im
  gespeicherten Eintrag in der Datenbank. Die *Diagnose* zeigt sie nicht.
  Wer sie braucht, liest sie dort nur lesend nach. Schickt Meta die
  Meldung noch einmal, ändert sich nichts, und es kommt kein zweiter
  Eintrag.
- Sind Datenbank oder Redis gerade nicht erreichbar, oder lehnt Redis
  vorübergehend ab (etwa weil sein Speicher voll ist), antwortet das Tool
  Meta mit einem Fehler, und Meta schickt die Meldung später noch einmal.
  Scheitert nur Redis, entfernt das Tool die Texte im DM-Protokoll und in
  den gespeicherten Meldungen trotzdem gleich. Die Markierung, die Aufträge
  und der Eintrag in der *Diagnose* folgen mit der Wiederholung. Bei jedem
  anderen Fehler steht in der *Diagnose* „Unsent message clean-up failed: …“
  mit Fehlerart und Code. Die Meldung gilt dann als erledigt, weil so ein
  Fehler bei jedem neuen Versuch wiederkäme. Was bis dahin gelöscht war,
  bleibt gelöscht.
- Der Kontakt bleibt, ebenso die Zeit seiner letzten DM: Beides enthält
  keinen Nachrichtentext. Eine zurückgezogene DM ohne Text (ein Foto, das
  Herz) hat keinen Auftrag mit Inhalt; ein Button-Tipp enthält ohnehin
  keinen Text.
- Ziehst du selbst eine Nachricht zurück, verliert sie in den gespeicherten
  Meldungen ebenso ihren Inhalt.
- Das *Postfach* liest Instagram direkt: Nach dem nächsten Abruf fehlt die
  Nachricht dort. Eine im Browser gespeicherte Kopie der Liste zeigt sie
  höchstens bis zu diesem Abruf (siehe *Postfach*). Nach dem Zurückziehen
  deshalb im Postfach *Aktualisieren* drücken.
- Beim Ausrollen: Bis „Worker now at …“ kennt der laufende Worker die
  Rücknahme nicht. Eine Antwort, die er genau in diesen Sekunden schickt,
  kann dann noch rausgehen. Ihr Eintrag im *DM-Protokoll* behält dann den
  Text, und nichts entfernt ihn später.
- Bereinigt wird nur, was nach dem Ausrollen dieser Funktion am 29.11.2026
  zurückgezogen wurde. Rücknahmen davor (gespeichert seit dem 26.11.2026)
  und während des Ausrollens hat das Tool nicht nachträglich bereinigt. Am
  29.11.2026 gab es keine in den 30 Tagen davor. Gespeicherte Meldungen von
  damals löscht das Tool ohnehin nach 30 Tagen (siehe *Löschfristen*).
- Testen: Vom Testkonto eine DM ohne Stichwort schicken, eine Minute warten
  und sie zurückziehen. In der *Diagnose* erscheint das Ereignis.

## Weg zu einem Menschen und Stopp-Wort

Schreibt jemand als ganze Nachricht ein Wort für einen Menschen („Mensch“,
„human“), übernimmt ein Mensch: Automatische Nachrichten an diese Person
pausieren, der Kontakt bekommt einen Tag, Inhaber und Admins bekommen eine
E-Mail, und eine Bestätigung geht raus, wenn du einen Text gespeichert hast.
Schreibt jemand als ganze Nachricht ein Stopp-Wort („Stopp“, „stop“),
bekommt die Person gar keine automatischen Nachrichten mehr, bis sie ein
Start-Wort schreibt oder du die Abmeldung aufhebst. Meta verlangt, dass
Abmeldungen sofort gelten (Developer Policies 5.2.b), und die App-Prüfung
fragt, wie eine Nachricht bei einem Menschen landet. Details auf Englisch:
`docs/human-handoff.md`.

**Was zählt.** Nur die ganze Nachricht. Groß- und Kleinschreibung,
Satzzeichen, Symbole und Emojis zählen nicht: „MENSCH!“, „mensch 🙏“ und
„„Mensch““ zählen, „Mensch, ist das gut!“, „Menschen“ und „menschlich“
nicht. „Stop, das ist ja krass“ und „Aquastop“ zählen nicht. Nachrichten
über 60 Zeichen, Anhänge, Reaktionen und Kommentare zählen nie (Kommentare
sind öffentlich). Passt eine Nachricht in zwei Listen, gewinnt Stopp vor
Mensch vor Start; beim Speichern darf ohnehin kein Wort in zwei Listen
stehen. Ein Start-Wort wirkt nur, solange die Person abgemeldet ist, sonst
ist es eine ganz normale DM.

Eingebaut sind deutsche und englische Wörter zusammen, egal welche Sprache:

- Mensch: mensch, mensch bitte, bitte mensch, mit einem menschen sprechen,
  echter mensch, human, human please, talk to a human, real person
- Stopp: stopp, stop, stopp bitte, bitte stopp, abmelden, abbestellen,
  unsubscribe, stop please, please stop, stop messaging me, no more
  messages, opt out, bitte keine werbung, keine nachrichten mehr, bitte
  nicht mehr schreiben
- Start: start, starten

**Was passiert.** Keine Kampagne beantwortet so ein Wort, und im
DM-Protokoll steht nichts dazu.

- Mensch: Pause für 72 Stunden (einstellbar, auch „bis du sie fortsetzt“),
  Tag „Mensch gewünscht“, E-Mail, in der *Diagnose* „Asked for a person: …“.
- Stopp: abgemeldet ab dem Zeitpunkt der Nachricht (eine frühere Abmeldung
  bleibt), Tag „Abgemeldet“. Laufende Angebote stoppen („Person hat sich
  abgemeldet“), ihre Erinnerung, geplante Folgenachrichten und Lese-Fallbacks
  werden gelöscht. In der *Diagnose* „Opted out: …“.
- Start: Die Abmeldung und ihr Tag gehen weg, in der *Diagnose* „Opted in
  again: …“.
- Die Bestätigung geht nur raus, wenn du für dieses Wort einen Text
  gespeichert hast: höchstens eine pro Person und Wort in 10 Minuten, sie
  zählt zu den DMs im Monat, und eine Meta-Pause wartet sie ab, solange das
  24-Stunden-Fenster der DM reicht. Kommt der Worker erst dran, wenn dieses
  Fenster schon zu ist (etwa nach einem Ausfall), geht keine raus, und Meta
  wird nicht gefragt. Lehnt Meta sie ab, steht das in der *Diagnose*, und
  sie kommt nicht noch einmal.
- Kommt die DM im „Standby“ an, weil gerade eine andere App das Gespräch
  bekommt (Unterhaltungs-Weiterleitung in der Business Suite), gilt das Wort
  trotzdem: Zustand, Tag, Aufräumen und E-Mail ja, aber keine Bestätigung
  und keine Antwort einer Kampagne.
- Hakt die Datenbank, während der Worker so ein Wort bearbeitet (auch beim
  Nachschlagen des Kontos), bricht der Auftrag ab, bevor etwas verschickt
  ist, und läuft nach 5 und nach 15 Minuten noch einmal. Bei einem kurzen
  Aussetzer geht das Wort so nicht verloren; im pm2-Log steht der
  fehlgeschlagene Versuch. Ein START, das erst bei so einer Wiederholung
  ankommt, gilt nicht: Sonst könnte ein älteres Wort ein neueres überholen.
  Die Person bleibt abgemeldet und schreibt START noch einmal. Sie bekommt
  keine Bestätigung, und in der *Diagnose* steht „Start word not applied:
  …“. Stopp und Mensch gelten auch bei der Wiederholung.

**Pausiert heißt verschoben, abgemeldet heißt Schluss, bis die Person START
schreibt.** Jede automatische Nachricht prüft den Zustand direkt vor dem
Senden:

| Nachricht | abgemeldet | pausiert, weil du von Hand geantwortet hast | pausiert nach „Mensch“ oder von dir |
| --- | --- | --- | --- |
| Antwort auf etwas, das die Person selbst tut: DM auf einen Kommentar (auch im Sweep, beim Nachholen und von Hand), Link nach dem Button oder dem Antwortwort, Follow-Check, DM-Keyword, fortgesetzter Tipp nach einer Stille, „Ja, gerne!“ mit Bestätigungen und Karte, Bestätigung der Eintragung | nein | ja | wartet, solange das Fenster reicht, sonst nein |
| Was das Tool von sich aus schickt: Angebot (auch der Start 22 Stunden später), Angebotsnachrichten, Erinnerung, Folgenachricht, Lese-Fallback | nein | wartet | wartet |

- **Wartet:** Das 24-Stunden-Fenster zählt ab dem letzten Tippen oder der
  letzten DM der Person (5 Minuten Sicherheitsabstand). Endet die Pause
  vorher, läuft eine Kopie des Auftrags kurz nach dem Ende der Pause und
  entscheidet neu (`<Auftrag>_held_<n>`, höchstens 3). Sonst endet der
  Auftrag wie bei geschlossenem Fenster: Ein Angebot startet dann gar nicht
  und bleibt für den nächsten Kommentar oder Tipp der Person frei („Offer
  skipped: messaging window closed“), eine laufende Angebotsnachricht stoppt
  mit „Messaging window closed“.
- **Kommentare** einer abgemeldeten oder nach „Mensch“ pausierten Person
  bekommen nichts, auch keine öffentliche Antwort, und verbrauchen keinen
  Versuch; im DM-Protokoll steht nichts. Der Sweep alle 30 Minuten
  überspringt diese Personen. Ist die Pause vorbei, beantwortet der nächste
  Sweep einen Kommentar, solange er jünger als 72 Stunden ist.
- Das gilt auch nach einer Abmeldung: Schreibt die Person START, überspringt
  der Sweep sie nicht mehr. Ein Kommentar aus der Zeit der Abmeldung kann
  dann doch noch beantwortet werden (DM und öffentliche Antwort), solange
  er jünger als 72 Stunden ist. Das bleibt so: Die Person hat sich wieder
  angemeldet, und die DM antwortet auf ihren eigenen Kommentar.
- Bei Kampagnen für alle Beiträge liest der Sweep nur die neuesten Beiträge
  (`COMMENT_POLL_MEDIA_LIMIT`, ohne Eintrag 10). Kam ein Kommentar während
  einer Pause unter einem älteren Beitrag, bekommt er deshalb auch nach der
  Pause keine DM. Das ist bekannt und für später vorgemerkt.
- Auf der Seite *Kommentare* steht bei so einer Person der Grund mit „Kontakt
  öffnen“, und „DM senden“ ist aus. Wurde ein Kommentar kurz vorher von Hand
  geschickt, steht er auf „Fehlgeschlagen“ mit dem Grund.
- Im *Postfach* kannst du immer selbst antworten.

**Abmeldungen überstehen das Trennen.** Kontakte hängen am Konto und gehen
beim Trennen mit. Deshalb speichert das Tool jede Abmeldung zusätzlich in
einer eigenen Tabelle (`ConversationOptOut`): Workspace, Instagram-Kennung
des Geschäftskontos und ein Prüfwert der Person (mit einem geheimen
Schlüssel gebildet, nicht umkehrbar), nie ihre Instagram-ID. Nach dem
Neu-Verbinden oder nach dem Löschen eines Kontakts bleibt die Person so
abgemeldet. Das *Postfach* zeigt das sofort; ihr Kontakt zeigt „Abgemeldet“
wieder, sobald das Tool ihr wieder etwas schicken würde, etwa nach einem
Kommentar mit Keyword oder einem Tippen auf einen Button. Gelöscht wird der
Eintrag mit dem Workspace, durch ein Start-Wort und durch „Abmeldung
aufheben“. Der Prüfwert hängt an `NEXTAUTH_SECRET`: Das darf sich nie
ändern, sonst greift keine Abmeldung mehr.

**Die E-Mail.** Bei „Mensch“ höchstens eine pro Person am Tag, an Inhaber
und Admins (im Demo-Workspace nur an `OPERATOR_EMAILS`). Betreff „Jemand
möchte mit dir persönlich schreiben (@konto)“ mit deinem Konto, nie der
Person. Darin: wer und wann, was das Tool gemacht hat, Links ins *Postfach*
und zu den pausierten Kontakten. Nicht darin: der Text der Nachricht. Ohne
E-Mail-Einstellungen klappt alles andere trotzdem.

**Was du siehst und tust.**

- *Kontakte:* bei jeder Person der Zustand („Mensch gewünscht · pausiert bis
  …“, „Pausiert bis …“, „Abgemeldet seit …“), Filter „Pausiert“ und
  „Abgemeldet“. Auf der Seite des Kontakts (nur Inhaber und Admins):
  „Automatik fortsetzen“, „Pausieren“ für 24 Stunden, 72 Stunden, 7 Tage
  oder bis du fortsetzt, „Abmeldung aufheben“ (nur, wenn die Person wieder
  Nachrichten möchte) und „Als abgemeldet markieren“ (wenn jemand in eigenen
  Worten keine Nachrichten mehr möchte, etwa „Hör bitte auf“). Nichts fragt
  vorher nach; alles lässt sich rückgängig machen.
- „Automatik fortsetzen“ beendet nur die Pause. Der Tag „Mensch gewünscht“
  bleibt stehen: Er zeigt, dass und wann die Person nach einem Menschen
  gefragt hat. Der Filter „Pausiert“ richtet sich nach der Pause, nicht nach
  dem Tag.
- *Postfach:* ein Abzeichen in der Liste, über dem offenen Gespräch der
  Zustand mit „Automatik fortsetzen“ und „Als abgemeldet markieren“.
- *Diagnose:* jede Änderung und jeder übergangene Kommentar als Eintrag, mit
  Instagram-ID und Kontakt, nie mit Text oder E-Mail-Adresse.
- Eine neue Pause verkürzt nie eine laufende, und eine Pause nach „Mensch“
  bleibt eine Pause nach „Mensch“.

**Einstellungen.** Die Karte „Weg zu einem Menschen und Abmeldung“ zeigt die
Wörter, die Bestätigungen, die Tags, wie lange „Mensch“ pausiert und was
eine Antwort von dir bewirkt (unten).
Solange nichts gespeichert ist, gelten die eingebauten Wörter, es geht
keine Bestätigung raus, die Tags folgen `DEFAULT_LOCALE` und „Mensch“
pausiert 72 Stunden. Die Karte schlägt Bestätigungen in deiner
Oberflächensprache vor; erst Speichern übernimmt sie. Die deutschen
Vorschläge: „Alles klar, ich melde mich so bald wie möglich persönlich bei
dir 🙂“, „Alles klar, ich schicke dir ab jetzt keine Links und Angebote
mehr. Wenn du sie doch wieder möchtest, schreib mir einfach START.“ und
„Super, dann bekommst du wieder Links und Angebote von mir 🙂“. Kein
Vorschlag nennt eine Automatik. Pro Liste 1 bis 20 Wörter mit je höchstens
40 Zeichen, kein Wort in zwei Listen, ein Wort darf kein ganzes Keyword
einer Kampagne mit DM-Trigger und kein Antwortwort einer Kampagne sein (die
Fehlermeldung nennt die Kampagne).
Solange der laufende Worker die Funktion noch nicht kennt, sagt die Karte
das.

**Wenn du selbst antwortest.** Antwortest du einer Person von Hand (in der
Instagram-App, in der Business Suite oder im *Postfach*), soll die Automatik
dir nicht dazwischenfunken. Die Karte hat dafür drei Stufen: „automatische
Nachrichten an diese Person pausieren für … Stunden“, „Nur protokollieren,
noch nicht pausieren“ und „Aus“. Solange nichts gespeichert ist, gilt „Nur
protokollieren“ mit 6 Stunden; pausieren musst du ausdrücklich wählen. 6
statt 24 Stunden, weil eine 24-Stunden-Pause das Angebot 22 Stunden nach dem
Link bei fast allen Personen ausfallen ließe, mit denen du schreibst. Der
Plan: erst 2 Tage nur protokollieren, die *Diagnose* auf falsche Treffer
prüfen, dann auf Pausieren stellen.

- So erkennt das Tool eine Antwort von Hand: Jede Nachricht, die das Konto
  schickt, kommt von Instagram als „Echo“ zurück, auch die des Tools. Das
  Tool merkt sich deshalb 6 Stunden lang die Kennung jeder Nachricht, die es
  selbst geschickt hat (Redis `own:mid:<Prüfwert>`, kein Text), und bei einem
  Senden mit unklarem Ausgang 10 Minuten lang die Zeit, zu der das Senden
  begann (`own:unsure:<konto>:<person>`). Die Startzeit zählt, weil Meta die
  Nachricht schon zugestellt haben kann, wenn der Fehler erst viel später
  kommt. Ein Echo, das das Tool kennt, zählt nicht. Jedes andere prüft der
  Worker 90 Sekunden später noch einmal. Kommt es zwischen 5 Sekunden vor
  und 10 Sekunden nach einer Nachricht der Person, gilt es als automatische
  Antwort von Instagram selbst (Sofortantwort, FAQ) oder eines anderen
  Tools, nicht als deine. Die 5 Sekunden davor gibt es, weil das Tool die
  Nachricht der Person erst mit der Zeit notiert, zu der sie bei ihm
  ankommt. Das Echo einer schnellen Sofortantwort trägt dagegen Metas Zeit
  und kann deshalb früher sein. Für Personen ohne Kontakt passiert nichts.
- Pausieren heißt hier: Was das Tool von sich aus schickt (Angebot und seine
  Nachrichten, Erinnerung, Folgenachricht, Lese-Fallback), wartet bis zum
  Ende der Pause oder entfällt, wenn das 24-Stunden-Fenster vorher zugeht
  (siehe Tabelle oben). Antworten auf einen Kommentar, einen Button oder ein
  DM-Keyword der Person gehen weiter raus. Eine Pause nach „Mensch“ bleibt,
  wie sie ist, und wird höchstens verlängert.
- In der *Diagnose* steht jede Entscheidung: „You replied by hand:
  automated messages to this person would pause until …“ (nur
  protokolliert), „… paused until …“ oder „taken for an automatic answer“.
- Antwortest du im *Postfach*, gilt das sofort, ohne auf das Echo zu warten,
  und die Zeile über dem Gespräch zeigt die Pause gleich.
- Nicht erkannt werden: eine Antwort von dir in den 3 Minuten nach dem
  Start einer Nachricht des Tools mit unklarem Ausgang, eine Antwort von
  dir, auf die die Person innerhalb von etwa 5 Sekunden selbst schreibt, und
  alles bei Konten über Zernio.
- Kommt der Fehler einer Nachricht des Tools erst nach mehr als etwa 90
  Sekunden, hat der Worker ihr Echo schon geprüft. Dann kann es als deine
  Antwort zählen („würde pausieren“ in der *Diagnose*). Das ist selten.
- Beim Ausrollen: Bis „Worker now at …“ übergeht der alte Worker die
  Echo-Aufträge, und was er selbst schickt, merkt er sich nicht. Echos seiner
  letzten Nachrichten können deshalb kurz nach dem Update als „würde
  pausieren“ in der *Diagnose* stehen; im Modus „Nur protokollieren“ ändert
  das nichts.

**Frühere Stopp-Wörter nachtragen.** Vor dem Ausrollen hat das Tool
Stopp-Wörter nicht beachtet, und in den Minuten bis „Worker now at …“ auch
nicht. Das Skript `scripts/backfill-stop-words.ts` holt das einmal nach: Es
liest die gespeicherten Meta-Benachrichtigungen der letzten 30 Tage (DMs in
`messaging` und `standby`, nur ganze Stopp- und Start-Wörter nach den Listen
des Workspace, pro Person in zeitlicher Reihenfolge; ein späteres „START“
hebt ein früheres „Stopp“ auf). Ältere Benachrichtigungen gibt es nicht
mehr: Das Tool löscht sie nach 30 Tagen (siehe *Löschfristen*). Bei wem das
letzte solche Wort ein Stopp ist, der wird abgemeldet wie bei einem
Stopp-Wort: Zeitpunkt der Nachricht,
Tag „Abgemeldet“, Abmelde-Eintrag; ohne Kontakt nur der Eintrag. Sonst
nichts: keine Bestätigung, keine E-Mail, kein Eintrag in der *Diagnose*,
keine Anfrage bei Meta. Es hebt nie eine Abmeldung auf, und wen du nach
seinem Stopp-Wort mit „Abmeldung aufheben“ wieder freigegeben hast, meldet
es nicht wieder ab. Ein zweiter Lauf ändert nichts.

- Erst der Probelauf (Standard, schreibt nichts, liest in einer reinen
  Lese-Transaktion) auf dem Server, im Ordner der App:
  `ssh ubuntu@<server-ip> 'cd ~/openreply && node --env-file=.env --import tsx scripts/backfill-stop-words.ts --dry-run'`
- Er zeigt nur Zahlen: gelesene Benachrichtigungen, DMs mit Text, Stopp- und
  Start-Wörter, wie viele Personen abgemeldet würden, davon mit Kontakt und
  nur mit Eintrag, schon abgemeldet, von dir freigegeben. Nie einen Text,
  eine Instagram-ID, einen Namen oder die Adresse der Datenbank.
- Erst mit deinem Go denselben Befehl mit `--apply` statt `--dry-run`.
- Bricht ein Lauf ab (etwa „Stopped: … (P1001)“, die Datenbank ist nicht
  erreichbar), bleibt, was schon geschrieben ist; der nächste Lauf macht den
  Rest.

**Ausrollen und Zurückrollen.** Bis „Worker now at …“ kennt der laufende
Worker die Wörter nicht und übergeht die Standby-Aufträge: In diesen Minuten
wirkt kein Wort (der Nachtrag oben holt Stopp-Wörter daraus nach). Vor einem Zurückrollen die abgemeldeten Kontakte nur lesend
auflisten: Nach dem Zurückrollen beachtet das Tool weder Abmeldungen noch
Pausen, also schnell wieder vorwärts reparieren. Die Zustände und die
Abmelde-Einträge bleiben in der Datenbank und gelten nach dem nächsten
Ausrollen wieder (Migration und Schema bleiben stehen, siehe
*Zurückrollen*).

**Testen** mit einem eigenen Testkonto, nie mit Followern: „Mensch“
schicken (Tag, E-Mail, Abzeichen), dann einen Test-Kommentar (bekommt
nichts, *Kommentare* zeigt den Grund), „Automatik fortsetzen“, „Stopp“,
„START“. Dann antwortest du dem Testkonto in der Instagram-App von Hand:
Nach etwa 2 Minuten steht „would pause“ in der *Diagnose*. Höchstens etwa 7
DMs pro Durchgang, über mindestens 90 Minuten verteilt.

## Ersatz für Buttons im Browser

Instagram zeigt Buttons in DMs nur in der App, nicht im Browser
(instagram.com). Wer die erste DM dort liest, kann nicht auf den Button
tippen, und die App-Prüfer testen vielleicht genau dort. Pro Kampagne gibt
es deshalb zwei Schalter. Beide sind aus, bis du sie einschaltest; bei
allen bestehenden Kampagnen sind sie aus. Details auf Englisch:
`docs/integrations.md` (Felder der API) und `lib/conversation/reply-word.ts`.

**Antwortwort als Ersatz für den Button** (bei der Eröffnungs-DM, nur mit
Eröffnungs-DM). Du legst 1 bis 5 Wörter fest, etwa „ja“ und „ja bitte“, und
einen Hinweis, der unter dem Text der Eröffnungs-DM steht. Sobald das erste
Wort da ist, schlägt der Editor „Kein Button zu sehen? Antworte einfach mit
„JA“.“ vor. Schreibt jemand als ganze Nachricht eines der Wörter, zählt das
genau wie ein Tippen auf den Button seiner letzten Eröffnungs-DM:
Follow-Gate, Meta-Pause, Link, Tag, Folgenachricht und Angebot laufen wie
nach einem Tipp, und keine Kampagne beantwortet die DM über ihre Keywords.

- Es zählt nur die ganze Nachricht, wie bei „Mensch“ und „Stopp“: Groß- und
  Kleinschreibung, Satzzeichen und Emojis zählen nicht („JA!“, „ja 🙂“),
  „Jacke“ und „Ja, aber erst morgen“ zählen nicht, Nachrichten über 40
  Zeichen nie. Kommentare zählen nie; das Feld „Keywords“ bleibt, wie es ist.
- Es zählt nur für die letzte Eröffnungs-DM der Person auf diesem Konto, von
  welcher Kampagne auch immer, höchstens 7 Tage alt, und nur, wenn deren
  Kampagne das Antwortwort eingeschaltet und seitdem keinen Link geschickt
  hat (auch keinen, der gerade auf eine Meta-Pause wartet). Sonst ist es eine
  ganz normale DM, die eine Kampagne mit DM-Trigger beantworten kann.
- Zwei Antwortwörter derselben Person innerhalb einer Minute bringen einen
  Link (Redis `replyword:<kampagne>:<person>`, 60 Sekunden). Kam der Link
  bis dahin auf anderem Weg (Tipp, Lese-Fallback, DM-Keyword), geht keiner
  mehr raus.
- Im DM-Protokoll steht beim Link „(Antwortwort)“ statt „(Button-Tipp)“.
  Die Zeile gibt es pro Person und Kampagne nur einmal, auch wenn die
  Person den Link öfter bekommt; sie nennt immer, was den letzten Link
  gebracht hat.
- Für abgemeldete und pausierte Personen gilt dasselbe wie für einen Tipp
  (Tabelle unter *Weg zu einem Menschen und Stopp-Wort*). Zieht die Person
  das Wort zurück, geht nichts raus, auch nicht nach einer Pause. Läuft der
  Auftrag schon, schaut er nach den Fragen an Instagram (Name, Follow-Check)
  und direkt vor dem Senden noch einmal nach. Kommt der
  Auftrag erst nach Instagrams 24-Stunden-Fenster dran (etwa nach einem
  Ausfall), fragt das Tool Instagram nichts mehr.
- Ein Antwortwort darf kein Wort für einen Menschen, kein Stopp- und kein
  Start-Wort sein; die Fehlermeldung nennt das Wort. Eröffnungs-DM und
  Hinweis zusammen höchstens 640 Zeichen (`{username}` zählt als 30), und
  der Hinweis oder die Eröffnungs-DM muss eines der Wörter nennen.
- Nicht abgedeckt: der Button der Bitte ums Folgen (eine Kampagne mit
  Follow-Gate bleibt im Browser nach der Bitte stehen), die Buttons der
  Angebote und die Suche nach verlorenen Tipps nach einer Stille.
- Im Browser lässt sich eine Nachrichtenanfrage nicht annehmen: Wer dem
  Konto nicht folgt, sieht die erste DM dort nur als Anfrage und kann nicht
  antworten. Im Browser also mit einem Konto testen, das dem Konto folgt.

**Link zusätzlich als Text in die Nachricht** (bei der Link-DM). Die
Link-DM enthält ihre Links zusätzlich als Text, jeden mit dem Kenncode der
Person (`?r=…`, damit zählen ihre Klicks einmal), an der Stelle von
`{link}` oder auf einer eigenen Zeile; die Buttons bleiben. Mit ihren Links
darf die Link-DM höchstens 640 Zeichen lang werden (jeder Link zählt als
80), sonst würde Instagram einen Link abschneiden.

**Standardtexte.** Deutsch: beides aus, mit „ja“, „ja bitte“ und dem
Hinweis oben für später. Englisch (der Demo-Workspace der App-Prüfung
startet damit): Antwortwort „yes“ mit „No button? Just reply "YES".“ und
Link als Text an. Standardtexte, die vor dieser Funktion gespeichert
wurden, öffnen neue Kampagnen in jeder Oberflächensprache mit beiden
Schaltern aus; nur die Wörter und der Hinweis kommen aus der
Oberflächensprache. Über die API erstellte Kampagnen bekommen ebenfalls
beides aus. Mit englischer Oberfläche ändert sich das in zwei Fällen:

- Speichert jemand Standardtexte (für neue Kampagnen oder für neue
  Angebote) oder setzt nur die für neue Angebote zurück (das geht nur über
  die Schnittstelle), bleiben beide Schalter aus. Ab dann öffnet aber jede
  neue Kampagne im Editor mit dem englischen Wort „yes“ und dem englischen
  Hinweis, auch mit deutscher Oberfläche. Beim Speichern der Kampagnentexte
  sieht man das nicht: Solange der Schalter aus ist, zeigt der Editor Wort
  und Hinweis nicht. Wer später das Antwortwort einschaltet, sieht also
  „yes“ statt „ja“ und „ja bitte“.
- Setzt jemand die Standardtexte für neue Kampagnen zurück, speichert das
  Tool an ihrer Stelle die englischen Texte, mit beiden Schaltern an. Ab
  dann öffnen neue Kampagnen im Editor mit diesen Texten und beiden
  Schaltern an, auch mit deutscher Oberfläche. Über die API erstellte
  Kampagnen bekommen beides ebenfalls an.

Deshalb in deinem Workspace Standardtexte nur mit deutscher Oberfläche
speichern oder zurücksetzen. Prüf vorher unter Einstellungen die „Sprache
der Oberfläche“: Nach einer Prüfer-Anmeldung oder `/login?lang=en` steht
der Browser auf Englisch.

**Behoben.** Lehnt Meta die Button-Nachricht ab, geht der Text allein raus.
Der enthält jetzt immer jeden Link. Vorher fehlte bei einer Link-DM ohne
`{link}` (so speichern der Import und die Anlage ohne Editor) der Hauptlink.

**Ausrollen und Zurückrollen.** Bis „Worker now at …“ kennt der laufende
Worker die Schalter nicht: kein Hinweis, kein Antwortwort (es ist dann eine
normale DM), kein Link als Text. Nach einem Zurückrollen bleiben die
Spalten stehen und werden nicht gelesen.

**Testen** mit einer Testkampagne (Antwortwort und Link als Text an,
Follow-Gate aus) und einem eigenen Testkonto, das dem Konto folgt: einen
Kommentar schreiben, die erste DM im Browser auf instagram.com öffnen. Steht
der Hinweis da? „ja“ antworten: Kommt der Link, und ist er als Text
klickbar? Dasselbe in der App. Zwei bis drei DMs. Zeigt Instagram im
Browser den Text der Button-Nachricht gar nicht, gibt es als Variante eine
Eröffnungs-DM als reine Text-DM ohne Button (eine eigene Entscheidung).

## Rechtliche Links

Unten in der Seitenleiste und unten auf der Anmeldeseite steht die Zeile
„Datenschutz · AGB · Impressum · Hilfe · Lizenzen“. In der Seitenleiste
öffnen Datenschutz, AGB, Impressum und Hilfe einen neuen Tab, auf der
Anmeldeseite bleiben sie im selben Tab. „Lizenzen“ öffnet `/licenses` immer im
selben Tab. Ist die Hilfe eine Mail-Adresse, öffnet sich das Mailprogramm.

Die Ziele kommen aus fünf Variablen, nur in Vercel (*Production*). Keine davon
ist geheim.

| Variable | Wofür | Ohne sie |
| --- | --- | --- |
| `LEGAL_PRIVACY_URL` | `/privacy` leitet dorthin weiter, also auch „Datenschutz“ | der mitgelieferte Text des Originalprojekts |
| `LEGAL_TERMS_URL` | `/terms` leitet dorthin weiter, also auch „AGB“ | der mitgelieferte Text des Originalprojekts |
| `LEGAL_DATA_DELETION_URL` | `/data-deletion` leitet dorthin weiter (ohne eigenen Link) | die mitgelieferte Seite |
| `LEGAL_IMPRINT_URL` | „Impressum“, nur `https://…` | kein Link „Impressum“ |
| `HELP_URL` | „Hilfe“, `https://…` oder `mailto:` mit einer Adresse | kein Link „Hilfe“ |

Eine Änderung wirkt erst nach einem neuen Build: die Variable in Vercel
ändern, dann neu deployen. Ein ungültiger Wert (etwa `http://` oder ein
Leerzeichen) lässt den Link weg, und in den Logs bei Vercel steht eine
Warnung. Die mitgelieferten Texte nennen das Originalprojekt als Kontakt.
Deshalb gehören `LEGAL_PRIVACY_URL` und `LEGAL_TERMS_URL` immer dazu. Trag
alle Werte auch in `meine-zugangsdaten.env` ein, dann behält ein späterer Lauf
von `make-env.mjs` sie in `vercel.env`.

**Keine Besucherstatistik.** Keine Seite der App lädt eine Besucherstatistik,
auch Anmeldung und Dashboard nicht. Das Originalprojekt bringt Vercel Web
Analytics mit. Hier sind der Baustein in `app/layout.tsx` und das Paket
`@vercel/analytics` entfernt, aus Gründen des Datenschutzes. Bringt ein Update
des Originalprojekts Web Analytics zurück oder Speed Insights von Vercel dazu,
schlägt der Test `__tests__/no-visitor-statistics.test.ts` fehl. Dann beides
wieder herausnehmen. Soll es doch eine Statistik geben, muss vorher die
Datenschutzerklärung dazu passen.

## Löschfristen

Das Tool löscht von selbst, was es nicht mehr braucht
(`lib/ops/retention.ts`, Englisch in `docs/retention.md`):

| Was | Wo | Gelöscht nach |
| --- | --- | --- |
| Gespeicherte Meldungen von Meta, mit Kommentaren, DMs und Namen | Datenbank (`WebhookEvent`) | 30 Tagen, egal ob erledigt, offen oder fehlgeschlagen |
| Erledigte Aufträge der Warteschlange, mit Kommentar- und DM-Texten und Namen | Redis | 7 Tagen |
| Fehlgeschlagene Aufträge | Redis | einem Tag |
| Ereignisprotokoll der Warteschlange (`bull:dm-processing:events`), mit Kennungen der Aufträge | Redis | es behält etwa die letzten 1000 Einträge |

- Der Worker löscht höchstens einmal pro Stunde, als letzten Schritt seiner
  Runde. Die Runde weckt die Datenbank sowieso, das Löschen kostet also
  kein zusätzliches Aufwecken. Eine Meldung lebt damit höchstens 30 Tage und
  etwa 90 Minuten.
- Ein Lauf löscht höchstens 10 000 Meldungen (20 Pakete zu 500) in
  höchstens 20 Sekunden und höchstens je 1000 Aufträge. Den Rest erledigt
  der nächste Lauf.
- Hat ein Lauf etwas gelöscht, steht im Log des Workers (`pm2 logs`) eine
  Zeile wie „[DM Worker] Retention: 12 stored notifications older than 30
  days, 300 finished jobs deleted (complete)“. Bei „(more next run)“ kommt
  der Rest mit dem nächsten Lauf.
- Scheitert ein Lauf, steht höchstens einmal am Tag „Retention failed: …“ in
  der *Diagnose*, nur mit Fehlerart und Code. Der nächste Lauf versucht es
  wieder.
- Wartende, geplante und laufende Aufträge bleiben. Ein Angebot, das 22
  Stunden später rausgeht, bleibt also stehen.
- Eine Meldung mit falscher Signatur steht in der *Diagnose* als „Webhook
  signature verification failed“, mit ihrer Länge und ob eine Signatur dabei
  war. Einen Textauszug der Meldung speichert das Tool nicht mehr. Ältere
  Einträge behalten ihren Auszug.

**Was sich dadurch ändert.**
- Doppelte DMs bleiben ausgeschlossen. Nach Metas Angaben schickt Meta eine
  Meldung nach einem Fehler höchstens etwa 36 Stunden lang noch einmal, und
  7 Tage liegen weit darüber. Die DM zu einem Kommentar und die Antworten
  auf einen Button-Tipp oder eine DM haben außerdem einen eigenen Eintrag in
  der Datenbank, der ein zweites Senden verhindert.
- Die *Diagnose* zeigt fehlgeschlagene Meldungen nur aus den letzten 30
  Tagen.
- Kampagnen, die an einen einzelnen Beitrag gebunden sind: Die
  Kommentar-Suche findet Kommentare unter einer bezahlten Anzeige dieses
  Beitrags nur, wenn in den letzten 30 Tagen (vorher 90) einer davon per
  Webhook angekommen ist.
- Lese-Fallback und Folgenachricht plant das Tool pro Person und Kampagne
  nur einmal, solange ihr erledigter Auftrag noch da ist: jetzt 7 Tage lang,
  vorher bis zu 1000 Aufträge lang (bei einem vollen Reel oft nur Stunden).
  Danach kann eine neue Lesebestätigung den Lese-Fallback noch einmal planen
  und ein neuer Tipp die Folgenachricht. Der Lese-Fallback geht dann nur
  raus, wenn der Link noch nicht kam und das 24-Stunden-Fenster offen ist,
  die Folgenachricht nur im offenen Fenster.

**Was bleibt.** Das DM-Protokoll, die Kontakte, die Abmelde-Einträge, die
Einträge der *Diagnose*, die Einträge gegen doppeltes Senden, die
Warnliste des Workers in Redis (25 Einträge), kurze Merker in Redis (eigene
Nachrichten 6 Stunden, unklare 10 Minuten, zurückgezogene 7 Tage) und das
Log des Workers auf dem Server (7 Dateien zu 10 MB). Nach „Kontakt löschen“
bleiben erledigte Aufträge mit dieser Person noch bis zu 7 Tage in Redis,
fehlgeschlagene bis zu einem Tag.

**Ausrollen und Zurückrollen.** Bis „Worker now at …“ löscht nichts. Die
erste Runde beginnt etwa 10 Sekunden nach dem Update, das Löschen ist ihr
letzter Schritt. Dieser erste Lauf löscht gleich die erledigten Aufträge,
die älter als 7 Tage sind, und die Meldungen, die älter als 30 Tage sind.
Gelöscht ist gelöscht: Ein Zurückrollen stoppt nur das weitere Löschen.

## Zugangsdaten

Nie in dieses Repository. Alle Werte stehen in einem Ordner außerhalb des Repos:

```bash
node deploy/make-env.mjs <ordner>
```

- `<ordner>/meine-zugangsdaten.env` füllst du aus (Vorlage beim ersten Lauf).
- `<ordner>/.intern.env` enthält die app-internen Schlüssel. **Nie löschen oder
  neu erzeugen:** Ein neuer `ENCRYPTION_KEY` macht alle verbundenen
  Instagram-Konten unbrauchbar. Zusätzlich im Passwort-Manager sichern.
- `vercel.env` kommt in Vercel unter Settings → Environment Variables,
  `worker.env` per `deploy/oracle/upload-env.sh` auf den Server.
- `vercel.env` enthält `DEFAULT_LOCALE=de`: Dashboard und Anmeldung sind auf
  Deutsch, bis jemand im Sprachmenü eine andere Sprache wählt. Fehlt die
  Variable in Vercel (Projekt von vor dieser Änderung), bleibt die Oberfläche
  englisch: ergänzen und neu deployen.
- Beide Dateien enthalten `OPERATOR_EMAILS` (deine Login-Adresse): wer die
  E-Mails zum Demo-Arbeitsbereich der App-Prüfung bekommt, und den Alarm,
  wenn der DM-Server nicht antwortet. Optional, nur für die App-Prüfung:
  `REVIEW_LOGIN_*` (siehe *Prüfer-Login*). Das Passwort
  bleibt in `meine-zugangsdaten.env`, `vercel.env` bekommt nur seinen Hash,
  `worker.env` nichts davon.

## Kartenbilder hochladen (Vercel Blob)

Das Bild auf der Karte eines Angebots lädst du im Angebots-Editor hoch. Es
liegt in Vercel Blob und ist öffentlich lesbar, weil Instagram es selbst
abruft.

- Einmalig in Vercel im Projekt unter *Storage* einen Blob-Store anlegen
  (Region möglichst Frankfurt) und mit dem Projekt verbinden, mindestens für
  *Production*. Vercel setzt dabei `BLOB_READ_WRITE_TOKEN` selbst. Die
  Variable gehört weder in `vercel.env` noch auf den Worker-Server: Der Worker
  schickt Instagram nur die öffentliche Adresse des Bilds. Danach neu
  deployen, damit die App die Variable sieht.
- Ohne die Variable zeigt der Editor wie bisher ein Feld für einen Link auf
  das Bild, und das Hochladen antwortet mit `503`.
- Erlaubt sind JPG, PNG und WebP bis 5 MB, am besten quadratisch mit
  1080 × 1080 Pixeln. Vercel nimmt pro Anfrage höchstens 4,5 MB an und lehnt
  größere Dateien ab, auch wenn sie unter 5 MB liegen.
- Die Dateien liegen unter `offers/<Workspace-ID>/`. Ersetzt oder entfernst
  du ein Bild und speicherst das Angebot, löscht die App die alte Datei,
  ebenso beim Löschen eines Angebots, das noch niemand bekommen hat.
  Archivierte Angebote behalten ihr Bild, weil verschickte Karten es weiter
  zeigen. Hochgeladene, aber nie gespeicherte Bilder bleiben liegen; die
  kannst du bei Bedarf in Vercel unter *Storage* löschen.

## Angebote: direkt nach dem Link oder 22 Stunden später

Im Kampagnen-Editor unter *Nach dem Link* legst du bei „Wann soll das Angebot
starten?“ pro Kampagne fest, wann das Lead-Magnet-Angebot kommt:

- **Direkt nach dem Link** (Standard, wie bisher): Die Angebotsnachrichten
  folgen Sekunden nach dem Link. Wer nicht tippt, bekommt die Erinnerung.
- **22 Stunden später** (wie in der Anleitung „Automation 2“): Das Angebot
  startet 22 Stunden nach dem Tippen oder der DM, die zum Link geführt hat,
  abgerundet auf die volle oder halbe Stunde, damit die Datenbank seltener
  aufwacht. Instagrams 24-Stunden-Fenster ist dann noch offen. Es gibt keine
  Erinnerung: Wer nicht tippt, bekommt danach nichts mehr.
- Schon geplante späte Starts behalten ihre Zeit, auch wenn du die Kampagne
  zurück auf „Direkt nach dem Link“ stellst. Schaltest du bei der Kampagne
  die Angebote aus oder löschst du die Kampagne, startet keins der geplanten
  Angebote mehr. Eine pausierte Kampagne startet sie trotzdem, denn die Links
  sind schon raus. Ein inzwischen gelöschter Kontakt bekommt nichts, und der
  späte Start legt ihn nicht neu an. Schreibt oder tippt die Person danach
  wieder, entsteht ein neuer Kontakt; der bekommt das Angebot aus der alten
  Unterhaltung nicht. Ist das Fenster zum Start doch zu (etwa weil der
  Worker stundenlang aus war), steht in *Diagnostics*
  „Offer skipped: messaging window closed“.
- Eine Folgenachricht der Kampagne kommt bei „22 Stunden später“ vor dem
  Angebot, solange sie höchstens 1260 Minuten (21 Stunden) nach dem Link
  geplant ist. Erst darüber kann sie zwischen die Angebotsnachrichten fallen,
  und nur dann warnt der Editor davor.
- Die späten Starts warten als verzögerte Jobs in Redis (einige hundert Bytes
  pro Person). Erst wenn auch der Worker aktualisiert ist (siehe *Updates*),
  starten Angebote 22 Stunden später, vorher weiter direkt.
- Über die API und MCP heißt das Feld `offerDelayHours`, mit `0` oder `22`
  (siehe `docs/integrations.md`).

## Eintragungen von der Landingpage zurückmelden

Trägt sich jemand nach einem Klick auf die Karte eines Angebots auf deiner
Landingpage ein (etwa für den Newsletter mit Double-Opt-in), kann die
Landingpage das an dieses Tool zurückmelden. Die Person bekommt dann den Tag
„<Angebot> eingetragen“ und, solange Instagram es erlaubt, deine Bestätigung im
Chat, zum Beispiel „Danke fürs Eintragen! Ich habe dir gerade alles per E-Mail
geschickt 📩“. Im Funnel auf der Seite *Angebote* zählt die Stufe
„Eingetragen“ mit, im Verlauf des Kontakts steht die Eintragung.

So richtest du es ein:

1. Im Angebots-Editor unter *Eintragung zurückmelden* den Schalter
   einschalten. Ab dann hängt das Tool beim Klick auf den Link der Karte oder
   der Erinnerung einen persönlichen Code an die Adresse deiner Landingpage:
   `https://deine-seite.de/guide?utm_source=instagram&ig=AbCd…` (24 Zeichen,
   nur Buchstaben, Ziffern, `-` und `_`). Die übrige Adresse bleibt, wie sie
   ist; ein `ig`, das schon drinsteht, wird ersetzt. Der Code entsteht beim
   ersten Klick der Person und bleibt danach gleich. Ohne den Schalter geht
   der Link genau so raus wie eingetragen.
2. Unter *API & MCP* einen Schlüssel mit dem Zugriff „Eintragungen melden“
   anlegen. Er kann nur Eintragungen melden, keine Kampagnen lesen oder
   anlegen, und gilt bis zu 365 Tage (so ist er voreingestellt; zur Wahl
   stehen 90, 180 und 365 Tage). Schlüssel für Kampagnen gelten weiter
   höchstens 90 Tage. Mit einem abgelaufenen Schlüssel kommt `401`, die
   Seite selbst merkt davon nichts. Deshalb zeigen *API & MCP* und *Diagnose*
   ab 14 Tagen vor dem Ablauf einen Hinweis mit Name und Datum des
   Schlüssels, und nach dem Ablauf weiter, solange er in den letzten 30
   Tagen noch benutzt wurde. Der Hinweis erscheint nur, wenn du eine der
   beiden Seiten öffnest; eine E-Mail gibt es nicht. Dann einen neuen
   Schlüssel anlegen, auf der Landingpage austauschen und den alten
   widerrufen; ein widerrufener Schlüssel warnt nicht mehr. Mitglieder ohne
   Admin-Rechte sehen den Hinweis in der *Diagnose* auch. Weil sie keine
   Schlüssel anlegen können, bittet er sie, den Inhaber oder einen Admin zu
   fragen, und zeigt keinen Link zu *API & MCP*.
3. Die Landingpage übernimmt `ig` aus ihrer Adresse in ein verstecktes
   Formularfeld, speichert den Wert zusammen mit der noch unbestätigten
   Eintragung und meldet ihn erst, wenn die Eintragung bestätigt ist (beim
   Double-Opt-in nach dem Klick in der Bestätigungsmail). Gemeldet wird vom
   Server aus, nie per JavaScript im Browser: Dort wäre der Schlüssel
   öffentlich, und Anfragen aus einer fremden Seite lehnt das Tool ab.

Die Meldung ist genau diese Anfrage:

```bash
curl -X POST https://<domain>/api/offers/signup \
  --max-time 3 \
  -H "Authorization: Bearer <schlüssel>" \
  -H "Content-Type: application/json" \
  -d '{"token": "<wert von ig>"}'
```

Antworten:

- `200 {"data":{"alreadyRecorded":false}}`: Eintragung gespeichert, Tag
  gesetzt, die Bestätigung im Chat ist unterwegs (wenn das Angebot eine hat).
- `200 {"data":{"alreadyRecorded":true}}`: Dieser Code wurde schon gemeldet,
  es passiert nichts mehr. Mehrfach melden schadet also nicht.
- `404 {"error":"Unknown token"}`: Code unbekannt, etwa aus einem anderen
  Workspace, bei einem Angebot mit ausgeschalteter Rückmeldung oder von einem
  gelöschten Kontakt.
- `400`: Body nicht genau `{"token": "…"}` mit einem gültigen Code. `401`:
  Schlüssel fehlt, ist falsch, widerrufen oder abgelaufen. `403`: Schlüssel
  ohne „Eintragungen melden“ oder Anfrage aus einem Browser auf einer anderen
  Seite. `415`: ohne `Content-Type: application/json`. `429`: mehr als 120
  Meldungen pro Minute mit einem Schlüssel. `503`: Ratenbegrenzung (Redis)
  nicht erreichbar.

Die Antwort kommt sofort; die Nachricht im Chat schickt der Worker kurz
danach. Sie geht nur raus, solange Instagrams 24-Stunden-Fenster offen ist,
gerechnet ab dem letzten Tippen oder der letzten DM der Person. Wer sich
später einträgt (etwa weil die Bestätigungsmail erst am nächsten Tag
angeklickt wird), bekommt nur den Tag. Die Nachricht geht höchstens einmal
raus und zählt zu den DMs des Monats. Warum eine nicht rausging, steht unter
*Diagnose* („Sign-up confirmation not sent: …“). Lässt du das Textfeld im
Editor leer, gibt es nur den Tag.

PHP, Schritt für Schritt. Der Schlüssel steht in einer Datei außerhalb des
Web-Roots, nie im Code der Seite und nie im Git:

```php
<?php
// /home/kunde/openreply-config.php (außerhalb des Web-Roots)
return [
    'url' => 'https://<domain>/api/offers/signup',
    'key' => 'orp_…', // Schlüssel mit „Eintragungen melden“
];
```

```php
<?php
// Formular der Landingpage: den Code aus der Adresse übernehmen.
$ig = (isset($_GET['ig']) && preg_match('/^[A-Za-z0-9_-]{1,64}$/', $_GET['ig'])) ? $_GET['ig'] : '';
?>
<form method="post" action="/eintragen.php">
  <input type="email" name="email" required>
  <input type="hidden" name="ig" value="<?= htmlspecialchars($ig, ENT_QUOTES) ?>">
  <button type="submit">Eintragen</button>
</form>
```

In `eintragen.php` speicherst du `$_POST['ig']` (geprüft wie oben) zusammen
mit der E-Mail-Adresse und dem Bestätigungs-Code der noch offenen Eintragung.
Nach dem Klick in der Bestätigungsmail rufst du diese Funktion mit dem
gespeicherten Wert auf und kannst ihn danach löschen:

```php
<?php
const OPENREPLY_CONFIG = '/home/kunde/openreply-config.php';

// Meldet eine bestätigte Eintragung. Wartet höchstens 3 Sekunden und
// ignoriert jeden Fehler: Die Seite darf daran nie scheitern.
function openreply_eintragung_melden(string $ig): void
{
    try {
        if (!preg_match('/^[A-Za-z0-9_-]{1,64}$/', $ig) || !function_exists('curl_init')
            || !is_readable(OPENREPLY_CONFIG)) {
            return;
        }
        $config = require OPENREPLY_CONFIG;
        if (!is_array($config) || empty($config['url']) || empty($config['key'])) {
            return;
        }
        $ch = curl_init($config['url']);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_HTTPHEADER => [
                'Authorization: Bearer ' . $config['key'],
                'Content-Type: application/json',
            ],
            CURLOPT_POSTFIELDS => json_encode(['token' => $ig]),
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 3,
            CURLOPT_TIMEOUT => 3,
        ]);
        curl_exec($ch); // Antwort bewusst nicht ausgewertet
    } catch (\Throwable $e) {
        // ignorieren
    }
}
```

Datenschutz: In die Datenschutzerklärung der Landingpage gehört, dass die
Eintragung mit dem Instagram-Kontakt verknüpft wird. Der Link aus der
Instagram-Nachricht trägt einen persönlichen Code, und die Seite meldet nach
der Bestätigung an dieses Tool, dass sich die Person eingetragen hat (nur den
Code, keine E-Mail-Adresse). Löschst du einen Kontakt (*Kontakte* → *Kontakt
löschen*), verschwindet sein Code mit ihm; eine spätere Meldung bekommt
`404`. Die Adresse mit `ig=` landet auch in den Logs und der Webanalyse der
Landingpage; wer das nicht will, entfernt den Parameter dort nach dem
Übernehmen.

Bestehende Angebote haben die Rückmeldung aus. Ihr Tag für die Eintragung
heißt nach dem Update „<Name> eingetragen“ (bei einem Angebot, dessen Tag
„angeboten“ auf Englisch „<Name> offered“ heißt: „<Name> signed up“) und
lässt sich im Editor unter *Tags* ändern. Bestätigungen im Chat schickt erst
der aktualisierte Worker (siehe *Updates*); ein älterer verwirft sie, Tag und
Funnel zählen trotzdem. Deshalb die Rückmeldung erst einschalten, wenn auch
der Worker aktualisiert ist.

## Prüfer-Login (Meta-App-Prüfung)

Metas Prüfer können keinen Login-Link per E-Mail empfangen. Für die
App-Prüfung gibt es deshalb eine Anmeldung mit Passwort für **genau eine**
Prüfer-Adresse. Sie ist aus, solange nichts eingetragen ist, und nur
während der Prüfung an. Ihr Code steht in `lib/review-login/`.

**Was die Prüfer sehen.** Die erste Anmeldung legt einen eigenen
Arbeitsbereich an, „Demo workspace“ (`Workspace.reviewDemo = true`). Er
gehört der Prüfer-Adresse, ist ihr einziger und startet mit den englischen
Standardtexten (ohne Folgen-Bitte und ohne Angebote, mit Fragen-Filter,
Antwortwort „YES“ und Link als Text, siehe *Ersatz für Buttons im Browser*).
Die ganze Oberfläche ist für die Prüfer auf Englisch (sie können die Sprache
selbst umstellen). Posteingang, Kommentare, Kampagnen, Angebote, Kontakte,
DM-Protokolle, Überblick und Einstellungen funktionieren wie bei dir, aber
nur mit den Daten des Demo-Arbeitsbereichs. **Diagnose** und **API & MCP**
fehlen im Menü, ihre Seiten zeigen „Not available in the demo workspace“,
und ihre Schnittstellen antworten mit `403`, ebenso Team-Verwaltung und
Zernio. Die Diagnose zeigt Daten der ganzen Installation, deshalb sieht der
Demo-Arbeitsbereich sie nie.

**Einschalten** (erst kurz vor dem Video, Teil C, jeder Schritt mit
deinem Go):

1. Erzeuge im Passwort-Manager ein Passwort mit mindestens 20 zufälligen
   Zeichen und trag drei Zeilen selbst in `meine-zugangsdaten.env` ein:
   `REVIEW_LOGIN_EMAIL` (eine Adresse, die nicht `LOGIN_EMAIL` ist; sie
   braucht kein Postfach, die App schreibt ihr nie), `REVIEW_LOGIN_PASSWORD`
   und `REVIEW_LOGIN_UNTIL` (letzter gültiger Tag, `JJJJ-MM-TT`; geplantes
   Einreichen plus 10 Wochen). Das Passwort steht nur dort und in Metas
   Formular, nie in einem Chat.
2. `vercel.env` und `worker.env` sichern (`cp … .vor-<thema>-<datum>`), dann
   im Ordner `openreply/`: `node deploy/make-env.mjs ../zugangsdaten`. Die
   Ausgabe zeigt „✓ Prüfer-Login an bis JJJJ-MM-TT“, nie Passwort oder Hash.
   `vercel.env` bekommt `REVIEW_LOGIN_EMAIL`, `REVIEW_LOGIN_PASSWORD_HASH`
   (scrypt, bleibt bei jedem weiteren Lauf gleich, solange das Passwort
   gleich bleibt) und `REVIEW_LOGIN_UNTIL`; `worker.env` bekommt davon
   nichts. Beide bekommen `OPERATOR_EMAILS` (deine Login-Adresse). Nur einen
   oder zwei der drei Werte einzutragen, bricht mit Exit-Code 2 ab, ohne
   Dateien zu schreiben.
3. Die neuen Zeilen von `vercel.env` als *Production* und *Secret* in Vercel
   einfügen, neu deployen. `worker.env` mit
   `bash deploy/oracle/upload-env.sh <server-ip> ../zugangsdaten/worker.env`
   hochladen (startet den Worker neu).
4. `/login` zeigt jetzt unter dem Login-Link das Feld „App review sign-in“.
   `/login?lang=en` öffnet die Anmeldeseite auf Englisch, für die
   Prüfanleitung.
5. Melde dich einmal selbst als Prüfer an, **in einem privaten
   Fenster**: Eine Prüfer-Anmeldung in einem Browser, in dem du angemeldet
   bist, ersetzt deine Sitzung, und der Browser bleibt danach auf Englisch.
   Diese erste Anmeldung legt den Demo-Arbeitsbereich an.

**Danach (Teil C).** Du verbindest in diesem Fenster das Demo-Konto. Im
Meta-Fenster dabei nur das Demo-Portfolio, das Demo-Konto und die
Demo-Seite wählen, nie deine eigene Seite oder dein Live-Konto. Wählst du
dein Live-Konto doch, überspringt die App es: Es gehört zu deinem
Arbeitsbereich und wird vom Demo-Arbeitsbereich aus nie geändert. Weil du
das Demo-Konto als Erstes verbindest, können die Prüfer es nicht trennen
(siehe *Instagram verbinden und trennen*). Danach entstehen in diesem Fenster
die Demo-Kampagne und ihre Texte.

**Sitzungen.** Eine Prüfer-Sitzung hält höchstens 24 Stunden und nie über
`REVIEW_LOGIN_UNTIL` hinaus (bis 23:59:59 UTC, in Berlin 00:59 oder 01:59
Uhr). Die App prüft sie bei jeder Anfrage: Ein neues Passwort, eine andere
Adresse oder ein anderes Datum beenden alle Prüfer-Sitzungen. Deine eigene
Sitzung (Login-Link) bekommt dabei keine zusätzliche Datenbankabfrage und
wird nie wegen eines Fehlers abgemeldet. Eine beendete Prüfer-Sitzung
landet auf `/session-ended`, das ihr Cookie löscht und „Your session has
ended“ zeigt. Kann die Datenbank gerade nicht antworten, löscht die Seite
nichts und bittet, es in ein paar Minuten noch einmal zu versuchen. Die
Prüfer melden sich mit demselben „Abmelden“ unten in der Seitenleiste ab wie
du (auf Englisch „Sign out“). Ihre Zeile in `Session` wird dabei gelöscht.

**Schutz gegen Durchprobieren.**
- Pro Adresse des Aufrufers höchstens 5 Versuche in 15 Minuten. Gezählt
  wird vor der Prüfung des Passworts, eine richtige Anmeldung setzt den
  Zähler zurück. Die Adresse kommt nur aus `x-real-ip`, das Vercel selbst
  setzt; IPv6 zählt nach seinem /64-Netz. In Redis steht nur ein HMAC der
  Adresse.
- Fehlt `x-real-ip`, zählt die Anfrage nur zum Zähler aller Versuche, und
  höchstens einmal pro Stunde steht „App review sign-in without a client IP
  address“ in der Diagnose. Einmal nach dem Einschalten prüfen, dass das
  nicht erscheint.
- Höchstens 2 Passwortprüfungen gleichzeitig pro Instanz; weitere hören
  „Signing in is not possible right now“.
- Ab 50 Fehlversuchen in einer Stunde (alle Adressen zusammen) eine Warnung
  in der Diagnose. Gesperrt wird nie, damit niemand die Prüfer aussperren
  kann. Die eigentliche Sicherheit ist das lange Zufallspasswort.
- Eine falsche Adresse und ein falsches Passwort bekommen dieselbe Antwort.
- Ist Redis nicht erreichbar, gibt es keine Prüfer-Anmeldung (sicherer
  Ausfall).

**In der Diagnose** (deine, nie im Demo-Arbeitsbereich): jede
Prüfer-Anmeldung („Prüfer-Login: Jemand hat sich angemeldet.“, nur die
Zeit, keine Adresse, keine IP), die Warnung bei vielen Fehlversuchen und
„Prüfer-Login abgelehnt“, falls die Prüfer-Adresse je in einem anderen
Arbeitsbereich steckt.

**Nur für dich als Betreiber** (die Adressen in `OPERATOR_EMAILS`, außerhalb
des Demo-Arbeitsbereichs; andere Leser der Diagnose sehen nichts davon, und
ohne die Variable kostet es keine Abfrage):
- Oben „Der Prüfer-Login ist an bis …“, ab 14 Tagen vor dem Ende statt dessen
  die Warnung, rechtzeitig ein späteres Datum einzutragen.
- Unten der Abschnitt „Demo-Workspace (App-Prüfung)“: die Konten des
  Demo-Arbeitsbereichs (Verbindung unterbrochen, keine Button-Tipps, Pause
  wegen eines Meta-Limits), seine 20 neuesten Ereignisse (Meta-Warnungen,
  Pausen und Job-Fehler des Demo-Kontos stehen dort), 10 fehlgeschlagene
  oder übersprungene DMs und 10 Webhook-Fehler.

**E-Mails vor dem Ende.** Der tägliche Cron (`/api/cron/refresh-tokens`,
05:00 UTC) schickt, solange der Prüfer-Login an ist, 14 und 3 Tage vor
`REVIEW_LOGIN_UNTIL` je eine E-Mail an `OPERATOR_EMAILS`, ohne die Variable an
`ALLOWED_EMAILS`: das Datum, was danach passiert (die Prüfer kommen nicht
mehr hinein, eine laufende Prüfung lehnt Meta ab) und wie du ein späteres
Datum einträgst. Jede geht pro Enddatum einmal raus (Redis-Schlüssel
`review-login:expiry-mail:<datum>:<14|3>`, 40 Tage); ein neues Datum bekommt
wieder beide. Wird der Login erst spät eingeschaltet, kommt nur die
3-Tage-E-Mail. Antwortet Resend nicht, versucht es der nächste Lauf noch
einmal. Die Diagnose zeigt jeden Versand, ohne Adresse.

**Höchstens 10 automatische DMs pro Stunde im Demo.** Ein Konto des
Demo-Arbeitsbereichs schickt höchstens 10 Antworten auf Kommentare pro
Stunde; dein eigenes Konto behält Metas 750. Weitere Kommentare warten 30
Minuten, bis zu dreimal, also bis zu 90 Minuten; danach stehen sie als
„Rate limited“ in den DM-Protokollen. „DM senden“ auf der Seite *Kommentare*
zählt im Demo mit. Grund: Metas Anfrage-Limit gilt für die ganze App, ein
Prüfer, der dutzendfach kommentiert, könnte sonst die DMs deines Live-Kontos
pausieren.

**Meta-Last durch die Prüfer.** Dazu kommen der Posteingang (höchstens 40
Abrufe pro Stunde und Konto), der Überblick (höchstens 12 Statistik-Abfragen
alle 6 Stunden), die Seite *Kommentare* (Kommentare 60 Sekunden
zwischengespeichert) und pro Sweep, also alle 30 Minuten, die Lesezugriffe
des Demo-Kontos (Verbindungs-Check, Beitragsliste, Kommentare je Beitrag mit
aktiver Kampagne; geschätzt 2 bis 4). Während Aufnahme und Prüfung deine
Diagnose im Blick behalten, auch den Demo-Bereich; die Prüfanleitung bittet
um einzelne Test-Kommentare.

**Die Prüfer-Adresse bleibt draußen.** Einladungen an sie werden
zurückgezogen, nie angenommen; das Team-Menü lehnt sie ab („This address is
reserved for the app review sign-in.“), ebenso jeden, der Mitglied eines
Demo-Arbeitsbereichs ist; ein Login-Link für sie wird nicht verschickt
(die Anmeldeseite verweist auf das Passwortfeld). Steht die Adresse auch in
`ALLOWED_EMAILS`, bleibt der Prüfer-Login aus, damit sich niemand selbst
aussperrt.

**E-Mails zum Demo-Arbeitsbereich** (Verbindung verloren, Taps kommen nicht
an, Entwarnungen) gehen an `OPERATOR_EMAILS`, nie an die Prüfer-Adresse.
Ohne die Variable gehen sie an niemanden, und einmal pro Prozess steht eine
Warnung in der Diagnose.

**Ausschalten.** Das Datum ablaufen lassen, oder die drei Variablen in
Vercel löschen und neu deployen. Jede Prüfer-Sitzung endet bei ihrer
nächsten Anfrage, und mit ihr alle Prüfer-Zeilen in `Session`. Sofort und
ohne Anfrage nur nach deinem OK mit
`DELETE FROM "Session" WHERE "sessionToken" LIKE 'rv1.%'`. Der
Demo-Arbeitsbereich und das Demo-Konto bleiben für die jährliche
Datenprüfung (D4); zum erneuten Einschalten reicht ein neues Datum.

**Zurückrollen.** Ohne die Prüfung bei jeder Anfrage würde Auth.js eine
offene Prüfer-Sitzung wie jede andere auf 30 Tage verlängern. Deshalb gehören
drei Schritte dazu, in dieser Reihenfolge. Jeder ist Pflicht.

1. Ausschalten wie oben.
2. Die Prüfer-Sitzungen beenden. Eine Prüfer-Zeile, die seit dem Ausschalten
   keine Anfrage hatte, steht nämlich noch in `Session`. Entweder nach deinem
   OK `DELETE FROM "Session" WHERE "sessionToken" LIKE 'rv1.%'`, oder nur
   lesend nachsehen, dass
   `SELECT count(*) FROM "Session" WHERE "sessionToken" LIKE 'rv1.%'` 0
   ergibt. Ein Datum, das du von Hand in die Vergangenheit setzt, zählt dabei
   wie gelöschte Variablen: Eine Zeile vom alten Datum gilt noch bis zu 24
   Stunden. Nur ein Datum, das von selbst abläuft, lässt keine gültige Zeile
   übrig.
3. Erst dann zurückrollen wie unter *Zurückrollen*, also auf einem eigenen
   Zweig vom Live-Stand. Die Migration `20261127180000_review_demo_workspace`
   bleibt dabei (Ordner und Spalte bleiben).

## Worker-Server einrichten

```bash
# auf dem Server, einmalig
bash setup-worker.sh https://github.com/<konto>/openreply.git main
# auf dem Mac: Einstellungen hochladen und Worker starten
bash deploy/oracle/upload-env.sh <server-ip> <ordner>/worker.env
```

## Updates

Gearbeitet wird auf dem Zweig `self-hosted`. Der lokale Zweig `main` folgt
dem Originalprojekt und wird nie gepusht; ein bloßes `git push` scheitert
deshalb absichtlich.

1. Die Änderung auf `self-hosted` committen. Typecheck, Tests und Lint sind
   grün.
2. Genau diesen Commit ausrollen: `SHA=$(git rev-parse HEAD)`, dann
   `git push -q origin "${SHA}:main"` (in zsh mit den geschweiften Klammern).
   Vercel baut neu und führt dabei die Datenbank-Migrationen aus
   (`prisma migrate deploy` in `vercel-build`).
3. Warten, bis Vercel fertig ist:
   `gh api repos/<konto>/openreply/commits/<SHA>/status --jq .state` muss
   `success` liefern. Etwa einmal pro Minute nachsehen, nicht in einer
   schnellen Schleife. Bei `failure` das Build-Log in Vercel lesen; der
   Worker ist dann unberührt.
4. Erst danach auf dem Server, abgekoppelt und mit Protokoll:
   `ssh ubuntu@<server-ip> 'nohup bash ~/openreply/deploy/oracle/update-worker.sh > ~/update-worker.log 2>&1; tail -n 30 ~/update-worker.log'`.
   So läuft das Skript zu Ende, auch wenn die ssh-Verbindung abbricht
   (Rechner im Ruhezustand, WLAN weg, Befehl abgebrochen). Ohne `nohup` und
   Protokoll bräche es dann mitten im Update ab, etwa nach dem Fast-Forward
   und vor `npm ci` oder vor dem Neustart. Es dauert einige Minuten; wer den
   Befehl von einem Werkzeug starten lässt, gibt ihm 10 Minuten Zeit. Am Ende
   steht „Worker now at <sha> …“. Fehlt die Zeile, auf dem Server
   `tail -n 30 ~/update-worker.log` lesen. Dann als eigenen ssh-Befehl
   `pgrep -fa '[u]pdate-worker|[n]pm ci'` aufrufen: Findet es noch etwas,
   läuft das Update noch, dann warten. Die eckigen Klammern sorgen dafür, dass
   `pgrep` nicht die eigene Befehlszeile findet. Sonst die Meldung unten
   nachschlagen, oder das Skript noch einmal starten.

Was `update-worker.sh` macht: Es läuft nur einmal zur selben Zeit. Es holt
den neuen Stand (`git fetch`) und legt zuerst nur dessen Ordner
`prisma/migrations` neben den Code, mit dem der Worker läuft. Dann prüft
`npx prisma migrate status`, ob die Datenbank jede Migration des neuen Stands
hat, und der Ordner geht wieder auf den alten Stand; sonst ändert das Skript
dabei nichts an der Kopie. Startet pm2 den Worker in diesen Sekunden neu,
läuft er also mit dem alten Code und den Paketen, die dazu passen. Nur wenn
alles da ist, folgen der Fast-Forward auf den neuen Stand, `npm ci`,
`prisma generate` und der Neustart über pm2.

- **„Stopped: the database lacks migrations of this commit. Wait until
  Vercel shows success, then run this again. The worker keeps running at
  <sha>.“** Der Datenbank fehlt noch eine Migration des neuen Stands, meist
  weil Vercel noch baut. Ein neuer Worker würde dann jeden Kommentar, jeden
  Tipp, jede DM, jede Folgenachricht und jedes Angebot mit „column does not
  exist“ scheitern lassen (wiederholt nach 5 und 15 Minuten, dann verworfen;
  für Tipps holt kein Durchlauf etwas nach). Die Kopie auf dem Server bleibt
  deshalb beim alten Stand (`origin/main` bleibt, wie es ist; `npm ci` lief
  nicht, die Pakete passen also dazu), und nichts startet neu. Der laufende
  Worker arbeitet mit dem alten Stand weiter, auch wenn pm2 ihn nach einem
  Absturz neu startet. Warte, bis Vercel `success` zeigt, und starte das
  Skript noch einmal. Ausgegeben werden nur die Namen der Migrationen und
  Prismas Urteil, nie die Adresse der Datenbank.
- **`node_modules` unvollständig.** Ein früheres `npm ci` ist nicht fertig
  geworden (etwa Netz, Speicher, eine abgebrochene Verbindung, oder es
  scheitert am Stand selbst), und `node_modules` ist leer oder unvollständig.
  Der laufende Worker arbeitet aus dem Speicher weiter, ein Neustart durch
  pm2 (Absturz, Speichergrenze, `upload-env.sh`) würde aber scheitern. Ohne
  `node_modules` kann die Prüfung nicht laufen. Das Skript unterscheidet:
  - Bringt der neue Stand keinen neuen Migrationsordner mit, installiert es
    ihn ohne die Prüfung und sagt das („node_modules is incomplete … The new
    commit adds no migration, so it is installed without the database
    check.“): Der jetzige Stand hat die Prüfung schon bestanden, bevor er
    übernommen wurde, und Migrationen kommen immer nur hinzu. So kommt auch
    ein Revert oder eine Korrektur auf den Server, wenn `npm ci` am jetzigen
    Stand immer wieder scheitert. Ist nichts Neues da, wiederholt es einfach
    `npm ci`, `prisma generate` und den Neustart.
  - Bringt er eine neue Migration mit: **„Stopped: node_modules is
    incomplete (an earlier npm ci did not finish), and the new commit adds a
    migration, which cannot be checked without them. Nothing was changed or
    restarted. …“** Das Skript ändert nichts. Sobald Vercel `success` zeigt,
    `cd ~/openreply && npm ci --no-fund --no-audit && npx prisma generate`,
    dann das Skript noch einmal starten. Scheitert dieses `npm ci` wieder,
    liegt es am jetzigen Stand: Sobald Vercel für den neuen Stand `success`
    zeigt (dann hat die Datenbank seine Migration),
    `cd ~/openreply && git fetch -q && git merge --ff-only '@{upstream}' && npm ci --no-fund --no-audit && npx prisma generate`,
    dann das Skript noch einmal starten.
- **„Stopped: prisma migrate status could not check the database …“** Prisma
  konnte die Datenbank gar nicht fragen, etwa ohne Verbindung. Auch dann
  bleibt alles beim alten Stand. Die Einzelheiten zeigt das Skript nicht, weil
  sie die Adresse der Datenbank enthalten können. Von Hand nachsehen, nur
  lesend:
  `cd ~/openreply && npx --yes=false prisma migrate status >/dev/null 2>&1; echo $?`.
  0 heißt nur: Prisma erreicht die Datenbank jetzt. Verglichen wird dabei
  mit den Migrationen des alten Stands, denn das Skript hat den Ordner schon
  zurückgesetzt; ob die neue Migration da ist, prüft erst das Skript. Also
  das Skript noch einmal starten. Bei einer anderen Zahl zeigt
  `cd ~/openreply && npx --yes=false prisma migrate status 2>&1 | grep -oE 'P[0-9]{4}' | sort -u`
  nur Prismas Fehlercode, ohne Adresse: P1001 oder P1002 heißt, die
  Datenbank ist nicht erreichbar; in einer Minute noch einmal versuchen.
  Zeigt es keinen Code, prüfen, ob `DATABASE_URL` in `~/openreply/.env`
  steht: `grep -c '^DATABASE_URL=' ~/openreply/.env` zeigt nur die Anzahl,
  nie den Wert.
- **„Stopped: prisma/migrations could not be set back to <sha> (git says why
  above). …“** git konnte den Ordner nach der Prüfung nicht auf den alten
  Stand zurücksetzen, meist weil gerade ein anderer git-Befehl in
  `~/openreply` lief (die Zeile von git darüber nennt den Grund). Der Worker
  ist davon nicht betroffen: Code, `node_modules` und Prisma-Client sind
  unverändert, ein Neustart durch pm2 schadet nicht. Das Skript noch einmal
  starten. Klappt es immer wieder nicht:
  `cd ~/openreply && git restore --source=HEAD --staged --worktree -- prisma/migrations`.
- **„Stopped: another update-worker.sh is still running. Nothing was changed.
  …“** Ein anderer Lauf des Skripts ist noch nicht fertig, etwa einer, dessen
  Verbindung abbrach, oder dessen `npm ci` noch läuft. Das Skript ändert
  nichts. Warten, bis `pgrep -fa '[u]pdate-worker|[n]pm ci'` als eigener
  ssh-Befehl nichts mehr findet, in `tail -n 30 ~/update-worker.log`
  nachsehen, wie er endete, dann das Skript noch einmal starten.

Neuerungen des Originalprojekts holen: auf `self-hosted`
`git fetch upstream && git merge upstream/main`, dann testen
(`npm run typecheck && npm test`) und wie oben ausrollen.

## Zurückrollen

Eine Down-Migration gibt es nicht: Das Datenbankschema bleibt immer.

**Solange `self-hosted` weiter ist als der Live-Stand, nie auf `self-hosted`
zurückrollen und nie `self-hosted:main` pushen.** Ob das so ist, zeigt
`git fetch -q && git rev-list --count origin/main..self-hosted`. Jede Zahl
über 0 heißt: Dort liegen Commits, die noch nicht live sind. Ein Revert auf
`self-hosted` hätte sie als Vorgänger. Sein Push brächte sie also mit live,
samt ihren Migrationen, ohne Prüfung und ohne dein Ja. Deshalb geht es über
einen eigenen Zweig vom Live-Stand:

1. `git fetch -q`, dann `git switch -c rollback-<stufe> origin/main`. Prüfen,
   dass `origin/main` der Live-Stand ist: Es ist der Commit, den die letzte
   Zeile „Worker now at …“ nennt.
2. `git revert --no-edit <sha…>`, bei mehreren Commits den neuesten zuerst.
   Ein Commit mit Migration wird ohne seine Migration zurückgerollt (siehe
   unten).
3. Typecheck, Tests und Lint. Dann zwei Prüfungen:
   `git log --oneline origin/main..HEAD` zeigt nur die Reverts, und
   `git diff --name-only origin/main HEAD -- prisma/migrations` zeigt nichts.
4. Genau diesen Stand ausrollen: `git push -q origin "$(git rev-parse HEAD):main"`,
   auf `success` warten, dann `update-worker.sh` wie unter *Updates*. Auf dem
   Server ist das ein normaler Fast-Forward auf den Revert. Das gilt auch,
   wenn `npm ci` am zurückgerollten Stand gescheitert ist und `node_modules`
   unvollständig ist: Ein Revert bringt keinen neuen Migrationsordner mit, das
   Skript installiert ihn dann ohne die Prüfung (siehe *Updates*).
5. Vor dem nächsten Ausrollen:
   `git switch self-hosted && git merge -s ours rollback-<stufe>`. So ist der
   nächste Push von `self-hosted` wieder ein Fast-Forward. Der Code auf
   `self-hosted` bleibt dabei, wie er war. Die zurückgerollte Stufe ist dort
   also noch drin. Sie geht mit dem nächsten Ausrollen wieder live, deshalb
   wird sie vorher repariert. Prüfung und Liste dieses Ausrollens nennen sie.

Ist die Zahl 0, liegt auf `self-hosted` nichts, was nicht schon live ist.
Dann geht der Revert direkt auf `self-hosted`, mit denselben Prüfungen, und
ausgerollt wird genau dieser Commit wie unter *Updates*. Schritt 5 entfällt.

**Ein Commit mit Migration wird ohne seine Migration zurückgerollt.** Ein
ausgerollter Migrationsordner wird nie geändert oder gelöscht. Ein bloßes
`git revert` würde aber den Ordner löschen, den die Datenbank schon
angewendet hat. Wie `prisma migrate status` (der Wächter in
`update-worker.sh`) und `prisma migrate deploy` auf eine Migration reagieren,
die nur noch die Datenbank kennt, ist nicht geprüft. Deshalb bleiben der
Ordner und die Felder in `prisma/schema.prisma`:

```bash
git revert --no-commit <sha>
git checkout HEAD -- prisma/schema.prisma prisma/migrations/<ordner>
npx prisma generate && npm run typecheck && npx vitest run
git commit -m "revert(<thema>): <titel> (schema and migration kept)"
```

Der zurückgerollte Code beachtet die neuen Spalten nicht; der erzeugte
Prisma-Client kennt sie weiter, passend zur Datenbank. Kommt die Funktion
später wieder, braucht sie keine zweite Migration für dieselben Spalten.

- Ein älterer Worker läuft gegen das neuere Schema, solange dessen Spalten da
  sind. Ein neuerer Worker vor seiner Migration scheitert mit „column does
  not exist“; davor schützt `update-worker.sh`.
- Nie `git reset` oder Force-Push auf `main`: `update-worker.sh` bricht dann
  beim Fast-Forward (`git merge --ff-only`) ab.

## Alarm, wenn der DM-Server nicht antwortet

Die Mails zu Instagram (*Verbindung verloren*, *Nachrichten kommen nicht an*)
schickt der Worker selbst. Fällt der Worker ganz aus, kommen sie also nicht.
Dafür gibt es diesen Alarm. Er läuft in der Web-App bei Vercel
(`lib/ops/service-alarm.ts`, Englisch in `docs/service-alarm.md`). Die Mail
geht an `OPERATOR_EMAILS`, ohne die Variable an die Login-Adressen aus
`ALLOWED_EMAILS`. Vercel braucht dafür `RESEND_API_KEY` und `EMAIL_FROM`, die
es für die Anmeldung ohnehin hat.

**Wann eine Mail kommt.** Wenn mindestens eins davon gilt:
- Der DM-Server (der Worker) meldet sich seit mehr als 10 Minuten nicht.
- Seine Warteschlange steht: Aufträge warten, aber keiner läuft. Das muss bei
  zwei Prüfungen gelten, die mindestens 10 Minuten auseinanderliegen.
- Die Datenbank antwortet nicht. Entweder erreicht der Worker sie in zwei
  Runden nacheinander nicht, also 30 bis 60 Minuten lang. Oder die tägliche
  Prüfung am Morgen erreicht sie zweimal im Abstand von 10 Sekunden nicht.
  Dieser Befund gilt dann, bis eine neuere Prüfung die Datenbank erreicht.
- Redis, die Warteschlange selbst, antwortet zweimal im Abstand von 3
  Sekunden nicht.

**Wann geprüft wird.**
- Nach einer Meldung von Instagram, höchstens alle 5 Minuten. Die Prüfung
  läuft erst, wenn Meta seine Antwort hat. Die Antwort an Meta hängt nie
  davon ab.
- Jeden Morgen mit dem täglichen Cron (05:00 UTC; Vercel startet ihn
  irgendwann in dieser Stunde).
- In einer ruhigen Nacht kommt die Mail deshalb erst mit der nächsten Meldung
  oder am Morgen.
- Die Prüfung nach einer Meldung liest nur Redis. Die Datenbank weckt sie
  nicht. Nur wenn eine Mail rausgeht, schreibt sie einen Eintrag in die
  *Diagnose*. Ob die Datenbank antwortet, prüfen der Worker am Anfang jeder
  Runde und der Cron. Beide wecken sie ohnehin.
- `/api/health` löst keinen Alarm aus.

**Welche Mails.**
- Die erste Mail, sobald etwas davon gilt. Solange es dauert, alle 12
  Stunden eine Erinnerung. Ist alles wieder in Ordnung, eine Entwarnung.
- Eine Mail nennt alles, was gerade gilt, mit der Zeit, seit wann.
- Kommt innerhalb einer Stunde nach der Entwarnung wieder etwas, wartet die
  nächste Mail, bis die Stunde um ist.
- In der Mail stehen keine Namen, keine Kommentare, keine Adresse eines
  Servers und kein Fehlertext. Nur was nicht stimmt, seit wann, was das
  heißt, was zu tun ist und ein Link zur *Diagnose*.
- Zu jeder Mail steht in der *Diagnose* „Service alarm: … e-mail sent …“.
- Antwortet Redis nicht, weiß das Tool nichts über frühere Mails. Dann kommt
  höchstens alle 12 Stunden eine Mail, und danach keine Entwarnung. Lädt die
  *Diagnose* wieder, ist Redis zurück. Mit SMTP statt Resend kommt diese Mail
  nur vom Cron am Morgen.
- Ist Redis ganz weg, wartet auch die Annahme der Meldungen auf Redis, und
  nach einer Meldung wird nicht geprüft. Die Mail kommt dann vom Cron am
  Morgen. Ist Redis voll (die 30 MB von Redis Free), kommt sie mit der
  nächsten Meldung.

**Wenn die Mail kommt.**
1. *Diagnose* öffnen (der Link steht in der Mail).
2. Auf dem Server `pm2 status` und `pm2 logs openreply-worker --lines 50`.
   Läuft der Worker nicht: `pm2 restart openreply-worker`.
3. Ist der Server selbst nicht erreichbar, in der Konsole von Oracle Cloud
   nachsehen, ob die VM läuft, und sie dort starten.
4. Antwortet die Datenbank nicht, bei Neon nachsehen, ob das Kontingent
   aufgebraucht ist.
5. Danach kommt von selbst die Entwarnung. Kommentare beantwortet der Worker
   innerhalb ihrer 7 Tage noch, Button-Tipps innerhalb von 24 Stunden. Die
   Kommentar-Suche findet Kommentare der letzten 72 Stunden.

**Geplante Pausen.** Hältst du den Worker absichtlich länger als 10 Minuten
an, kommt auch eine Mail, und danach die Entwarnung. Ein Update mit
`update-worker.sh` startet den Worker nur kurz neu. Das löst in der Regel
keinen Alarm aus.

**Ausrollen und Zurückrollen.** Bis „Worker now at …“ schreibt der alte
Worker den Zeitpunkt seines letzten Lebenszeichens und seine Prüfung der
Datenbank noch nicht. In dieser Zeit gilt der Worker erst als stumm, wenn
sein Lebenszeichen bei zwei Prüfungen im Abstand von 10 Minuten fehlt. Nach
einem Zurückrollen kommen keine Alarm-Mails mehr. Die Schlüssel in Redis
(`ops:alarm:*`, `health:worker:dm:last`, `health:worker:dm:db`) laufen von
selbst ab, spätestens nach 30 Tagen.

## Prüfen, ob alles läuft

- Server: `pm2 status` und `pm2 logs openreply-worker` (erwartet: `[DM Worker] Started`)
- Gesamtzustand: `GET /api/health` mit `Authorization: Bearer <CRON_SECRET>`.
  Ohne Schlüssel kommt absichtlich `401`. Eine unterbrochene
  Instagram-Verbindung steht unter `checks.instagram` (siehe *Verbindung
  verloren*).
- Dashboard: Seite *Diagnostics* und *DM Logs*.
