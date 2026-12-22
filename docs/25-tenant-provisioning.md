# Tenant-Provisionierung

Die Cloud-Autorität erwartet für Eigendaten- und Transparenzpfade genau eine Cognito-Gruppe im Namespace `tenant:<tenantId>`. Der Client setzt oder übermittelt keine Tenant-ID als Autoritätsargument.

## Offene Registrierung

Die E-Mail-Self-Service-Registrierung steht jeder Person offen; es gibt keine Einladungspflicht und keine E-Mail-Allowlist mehr (#640, ersetzt den Zulassungsteil von #452). Die frühere Closed-Beta-Variable `BETA_ALLOWED_EMAILS` und der `preSignUp`-Trigger `betaPreSignUp` sind entfernt. Cognito verlangt weiterhin die Bestätigung der E-Mail-Adresse per Code, bevor ein Account nutzbar ist.

### Owner-Prozess: einzelne Accounts sperren

Ein Account wird über den administrativen Cognito-Pfad deaktiviert oder gelöscht. Weitergehender Missbrauchsschutz (Captcha, Rate-Limits, Kostenbegrenzung) ist nicht Teil dieses Vertrags und wird bei Bedarf als eigenes Issue umgesetzt.

### Owner-Prozess: einzelne Accounts manuell anlegen

Der Regelweg ist die Selbstregistrierung. Ein administrativ angelegter Account (Cognito-Status `FORCE_CHANGE_PASSWORD`) meldet sich mit dem Startpasswort an und legt danach in der App ein eigenes Passwort fest (#648). Das Startpasswort gilt höchstens sieben Tage.

Dieser Weg löst `PostConfirmation_ConfirmSignUp` nicht aus. Der Owner muss den Account deshalb zusätzlich in die Gruppe `tenant:default` aufnehmen, sonst bleiben die mandantengebundenen Datenpfade gesperrt:

```sh
aws cognito-idp admin-add-user-to-group \
  --user-pool-id <user-pool-id> --username <e-mail> --group-name tenant:default
```

## Self-Service-Registrierung

Für per E-Mail registrierte und bestätigte Nutzer existiert der Bootstrap-Tenant `tenant:default`. `amplify/auth/resource.ts` deklariert diese Gruppe als Backend-Ressource und verdrahtet `tenantPostConfirmation` über den nativen Amplify-Gen2-Vertrag `defineAuth.triggers.postConfirmation`. Die Trigger-Funktion ist mit `defineFunction` in `amplify/auth/post-confirmation/resource.ts` definiert. Ihre Resource-Berechtigung ist auf `addUserToGroup` begrenzt; der Handler fügt den bestätigten Nutzer serverseitig zu `tenant:default` hinzu.

Der Handler provisioniert ausschließlich bei `PostConfirmation_ConfirmSignUp`. Cognito ruft denselben Trigger auch nach einem bestätigten Passwort-Reset (`PostConfirmation_ConfirmForgotPassword`) auf; dort ist die Mitgliedschaft bereits entschieden, deshalb erfolgt dort kein Gruppenaufruf. Bestehende bestätigte Accounts werden so nicht nachträglich neu bewertet.

Schlägt die Gruppenzuweisung fehl, bricht der Trigger die Bestätigung nicht ab: der Nutzer ist in Cognito zu diesem Zeitpunkt bereits bestätigt, ein geworfener Trigger erzeugt lediglich einen undurchsichtigen Client-Fehler. Der Fehlerfall bleibt fail-closed, weil ohne `tenant:*`-Gruppe jeder dafür geschützte Eigendatenpfad serverseitig gesperrt bleibt. Für die Nachverfolgung protokolliert der Handler nur User-Pool, pseudonymes Subject, Zielgruppe und Fehlergrund — keine Mailadresse.

Damit ist die Provisionierung Bestandteil des reproduzierbaren Amplify-Deployments; ein manueller Einzelgriff in der AWS-Konsole ist für die normale Provisionierung nicht erforderlich. Die native Trigger-Verdrahtung vermeidet außerdem eine manuell erzeugte CloudFormation-Abhängigkeit vom User Pool zurück auf die Trigger-Lambda.

## Autoritätsgrenzen

- Die Tenant-Zuordnung wird ausschließlich im Cognito-Post-Confirmation-Trigger entschieden; Browserparameter, LocalStorage oder frei gesetzte Requests können sie nicht beeinflussen.
- Das authentifizierte `sub` bleibt die einzige Subject-Quelle für Eigendatenzugriffe.
- Der Browser kann weder Tenant-Mitgliedschaft setzen noch eine Tenant-ID als Exportargument vorgeben.
- Keine, mehrere oder widersprüchliche `tenant:*`-Mitgliedschaften bleiben in den dafür definierten serverseitigen Pfaden fail-closed.
- `tenant:default` ist ein Bootstrap für bestätigte Self-Service-E-Mail-Registrierungen, keine Mandantenverwaltungs-UI.
- Föderierte OIDC-Anmeldungen lösen Cognitos Post-Confirmation-Trigger nicht aus. Deren Tenant-Zuordnung muss deshalb durch den jeweiligen serverseitigen Enterprise-Provisionierungspfad erfolgen; sie darf nicht clientseitig nachgebildet werden.

## Fehlerdarstellung

Die Passwortregeln stehen in `apps/web/src/auth/passwordPolicy.ts` und werden vor dem Absenden angezeigt und geprüft. Verlangt werden mindestens 8 Zeichen, Groß- und Kleinbuchstaben und eine Ziffer; Sonderzeichen sind erlaubt, aber nicht Pflicht, damit Passwortgeneratoren funktionieren. Maßgeblich bleibt die Cognito-Passwortrichtlinie in `amplify/backend.ts`; wer sie ändert, passt beide Stellen an.

Registrierungs-, Bestätigungs- und Anmeldefehler werden an der Cognito-Adaptergrenze in neutrale deutsche Meldungen übersetzt; Provider-/Lambda-Rohtexte werden nicht in der UI angezeigt.

Erwartbare Tenant-Membership-Fehler aus AppSync/Lambda werden im Amplify-Adapter ebenfalls in einen fachlichen deutschen Zustand übersetzt. Andere unerwartete Providerfehler bleiben Fehler und werden nicht als gültige Policy-Werte interpretiert.
