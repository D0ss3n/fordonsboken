# Feedback: implementation and release status

Feedbackformuläret, inkorgen och serverfunktionerna finns i koden, men de är inte driftsatta eller publicerade. Hemlighetsrotationen är genomförd.

## Implementerat i koden

- Formuläret fungerar utan inloggning och har kategorierna Problem, Förslag och Fråga. E-post är frivillig tills användaren ber om svar.
- Inskick valideras i callable Cloud Function `submitFeedback`, rate limitas och sparas i `feedbackInbox`.
- Alla `feedbackInbox`- och `feedbackRateLimits`-dokument nekas direktåtkomst genom Firestore-reglerna. Inkorgen nås endast genom serverfunktioner som kräver ägarens UID `zvbWFuhMlAfUEds2r8GoDeUC9F62`.
- Inkorgen stöder Ny, Pågår, Besvarad och Arkiverad, manuell radering samt gallring 12 månader efter arkivering. Schemalagda `purgeArchivedFeedback` städar även rate-limitposter.
- E-postnotisen innehåller endast en fast text och länken till inkorgen; funktionen tar inte feedbackmeddelandet som indata till mejlbyggaren. Om Gmail-utskicket misslyckas sparas ärendet och status/felkod visas i inkorgen.
- Integritetspolicyn beskriver feedbackuppgifterna, frivillig e-post, ändamålet, e-postnotisen och gallringstiden.

## App Check

- Firebase App Check visar webappen som registrerad med Fraud Defense (reCAPTCHA Enterprise).
- Webbklienten initierar App Check före Auth, Firestore, Storage och Functions och har automatisk tokenförnyelse.
- Feedbackens callable-funktioner använder `enforceAppCheck: true`. Funktionen `submitFeedback` kräver därmed en giltig App Check-token servervägen.
- Firestore- och Storage-enforcement är fortsatt avstängt. Feedbackdata går via callable-funktioner och direktåtkomst till dess Firestore-kollektioner nekas ändå av reglerna.
- Site key är publik klientkonfiguration och ska inte behandlas som en hemlighet.

## Gmail OAuth och Secret Manager

- Separat OAuth-projekt `personal-mode-app` (`banded-nuance-517822-a1`) används i Personal mode. Gmail API är aktiverat och bara `gmail.send` är auktoriserat. Firebase Google-inloggning är inte ändrad.
- Den nya Web OAuth-klienten finns kvar. Den gamla Web-klienten vars hemlighet visades i en verktygsutskrift är borttagen (Google erbjuder återställning i 30 dagar). Den äldre Desktop-klienten har lämnats orörd.
- Version 3 är aktiv för `FEEDBACK_GMAIL_CLIENT_ID_V2`, `FEEDBACK_GMAIL_CLIENT_SECRET_V2` och `FEEDBACK_GMAIL_REFRESH_TOKEN`. Version 1 och 2 är avstängda för alla tre secrets.
- Körkontot `fordonsmappen-functions@fordonsmappen-af27a.iam.gserviceaccount.com` har Secret Accessor direkt på dessa tre secrets. Funktionen deklarerar dem med `defineSecret` och binder dem till `submitFeedback`.
- Secret-värden får aldrig kopieras till kod, chatt, Git eller loggar.

## Verifiering hittills

- De 19 befintliga unit- och emulatorbaserade Firestore-/Storage-testerna passerade.
- Emulatorns testscriptrunner rapporterade därefter ett oväntat fel vid avslutning, trots att testscripten slutade med exit code 0. `firebase emulators:exec` avslutades därför med felstatus. Körningen bör upprepas eller emulatoravslutet felsökas innan detta räknas som helt grönt.
- De tre feedback-utils-testerna passerar separat med Node. De kontrollerar validering, ägar-UID och att mejlnotisen bara innehåller inkorgslänken, inte feedbackmeddelandet.
- En verklig notisleverans, App Check-token i den publicerade webbappen och ägar-/vanlig-användarflöden är inte verifierade mot produktion eftersom inget har driftsatts.

## Kvar före användning

1. Granska ändringarna och publicera webbklienten så den nya konfigurationsadressen hämtar App Check site key.
2. Driftsätt Cloud Functions, Firestore-regler och index från projektet `fordonsmappen-af27a`.
3. Kontrollera App Check-mätvärden och att callable-anropen når funktionen med en giltig token.
4. Skicka ett avsiktligt testärende och verifiera att det sparas samt att notisstatus blir Skickad. Kontrollera att mejlet bara har inkorgslänken.
5. Testa att ägaren kan läsa och hantera inkorgen och att ett vanligt konto nekas av serverfunktionerna.

Inget i det här arbetet har committats, pushats, driftsatts eller publicerats.
