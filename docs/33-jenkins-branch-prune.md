# Jenkins-Branch-Bereinigung auf dem RMI-PC

`80_AI_TUTOR_BRANCH_PRUNE` löscht im Checkout `/home/tobi/skripte/ai-tutor-lab` auf dem RMI-PC die
lokalen Branches gemergter und geschlossener PRs. Er ist das lokale Gegenstück zu den Wegen auf
GitHub aus [`29-tracker-hygiene.md`](29-tracker-hygiene.md): Die Einstellung
`delete_branch_on_merge` und der Workflow `PR Branch Cleanup` räumen den Remote auf, die lokalen
Kopien blieben bis dahin liegen. Einen eigenen systemd- oder cron-Scheduler gibt es dafür bewusst
nicht. Zeitgesteuerte Arbeit auf dem RMI-PC läuft über Jenkins.

## Ausführung

Jenkins auf dem NAS (`192.168.178.81:8083`) startet den Job stündlich (`H * * * *`, non-concurrent)
und verbindet sich per vorhandenem SSH-Ziel `rmi` als Benutzer `tobi`. Der Job bricht mit
`RMI_ONLY` ab, wenn der Host nicht `rmi` heißt. Der Rechner muss eingeschaltet und erreichbar sein.
GitHub-Anmeldung und Git-SSH-Schlüssel stammen aus diesem Benutzerkontext. Node kommt aus der
Toolchain `/home/tobi/skripte/ai-tutor-lab-jenkins/toolchain/` aus
[`31-jenkins-local-worker.md`](31-jenkins-local-worker.md).

Der Job löst `PRUNE_SCRIPT_REF` (normal `main`) zu einem exakten Commit auf, lädt genau diese Fassung
von `scripts/prune-local-branches.mjs` über die GitHub-API und führt sie mit `--apply` aus. Lokale
Feature-Änderungen am Skript werden dadurch nicht unbeabsichtigt zum Scheduler-Vertrag.

## Regel

Ein lokaler Branch wird nur gelöscht, wenn alle drei Bedingungen gelten:

1. Er ist nicht `main` oder `deploy` und in keinem Worktree ausgecheckt.
2. Der neueste PR mit diesem Head-Branch aus `dimto13/ai-tutor-lab` ist gemergt oder geschlossen,
   und kein offener PR nutzt den Branch. PRs aus Forks zählen nicht.
3. Sein Stand ist vollständig im letzten PR-Head enthalten. Liegt der Head nicht lokal vor, wird er
   kurz unter `refs/prune-check/pr-<n>` geholt und danach wieder entfernt.

Ein Branch mit Commits, die nie im PR standen, bleibt stehen, auch wenn der PR erledigt ist. Das
betrifft zum Beispiel eine lokale Vorfassung eines später rebasten PRs. Solche Fälle nennt das Log
ausdrücklich. Sie werden von Hand entschieden.

Die Worker-Checkouts unter `/home/tobi/skripte/ai-tutor-lab-jenkins/workspaces/` räumt der Job
nicht auf. Sie sind laut docs/31 Evidence.

## Log und Wiederherstellung

Die Jenkins-Konsole zeigt den geprüften Skript-SHA und eine Zeile je behaltenem oder gelöschtem
Branch mit Grund. Am Ende steht `fertig: <n> gelöscht, <n> behalten, <n> Fehler`. Ein Fehler bei
einem Branch überspringt nur diesen. Der Build wird dann rot.

Jede Löschung steht mit Zeit, Branch, SHA und PR in
`/home/tobi/skripte/ai-tutor-lab-jenkins/state/branch-prune-restore.tsv` (0600). Da der Stand im
PR-Head enthalten ist, lässt er sich jederzeit wiederherstellen:

```sh
git fetch origin pull/<n>/head && git branch <branch> <sha>
```

## Einrichtung

`node scripts/jenkins-branch-prune-config.mjs [main|exact-sha]` erzeugt das kanonische XML auf
stdout; Konfigurations-Backups werden nicht angelegt. Nach der Jenkins-Betriebskonvention wird es
zuerst als `jobs/80_AI_TUTOR_BRANCH_PRUNE/config.xml` in
`svn://192.168.178.81:3691/Programmierung/jenkins_server` committed und dann über die Jenkins-API
veröffentlicht. Nur zur ersten Scheduler-Abnahme darf ein exakter getesteter Feature-SHA angegeben
werden. Nach der Integration wird die Konfiguration mit dem Standard `main` neu erzeugt und auf
demselben Weg aktualisiert.

## Abnahme und Betrieb

Status: <http://192.168.178.81:8083/job/80_AI_TUTOR_BRANCH_PRUNE/>. Der gesunde Nachweis ist ein
**vom Timer gestarteter** erfolgreicher Build mit `Prune host: rmi` und einer `fertig:`-Zeile mit
`0 Fehler`. Ein manuell gestarteter Build genügt dafür nicht. Typische Fehlersignale sind
`RMI_ONLY`, SSH-Timeouts, `gh`-Anmeldefehler und Zeilen mit `FEHLER`.

Bei SSH-Ausfall lässt sich der Lauf auf dem RMI-PC direkt ausführen, zuerst ohne `--apply`:

```sh
export PATH=/home/tobi/skripte/ai-tutor-lab-jenkins/toolchain/node_modules/.bin:$PATH
node scripts/prune-local-branches.mjs --repo /home/tobi/skripte/ai-tutor-lab \
  --state /home/tobi/skripte/ai-tutor-lab-jenkins/state
```

Der direkte Lauf repariert die Jenkins-Verbindung nicht und ersetzt keinen Scheduler-Nachweis.
