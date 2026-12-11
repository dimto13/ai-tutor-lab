# 33 — Lokaler Graphify-Wissensgraph

Dieses Dokument beschreibt die lokale, reproduzierbare Integration von **Graphify** als
Navigationshilfe für Programmier- und Review-Agenten in diesem Repository.

## Grundsätze und Grenzen

- **Navigationshilfe, keine Wahrheitsquelle.** Graphify unterstützt das gezielte Auffinden von
  Definitionen, Aufrufern, Abhängigkeiten, betroffenen Modulen und Tests. Jede fachliche oder
  technische Aussage wird anschließend im echten Quellcode verifiziert.
- **GitHub und ACTIVE CONTROL bleiben SSOT.** Der Wissensgraph ersetzt weder GitHub-Issues noch
  das dynamisch ermittelte `control:active`-Issue und speichert keine Projektsteuerung.
- **Ausschließlich lokaler AST-/Code-only-Betrieb.** Die Extraktion läuft deterministisch mit
  `--code-only` über Tree-sitter ohne LLM-Aufruf, ohne API-Keys und ohne Übertragung von
  Quellcode an externe Dienste.
- **Kein Seiteneffekt in Build, CI oder Deployment.** `npm ci`, `prepare`, `npm run build`,
  `npm run check`, GitHub Actions und Amplify laden Graphify weder herunter noch bauen sie
  einen Graphen.
- **Keine Veränderung bestehender Hooks oder Gates.** `graphify hook install` wird nicht
  verwendet; `.githooks/`, Worker-Git-Pfad, Architekturtests und Security-Gates bleiben
  unverändert.
- **Optionales MCP und Ollama bleiben vorerst aus.** Ein MCP-Server oder semantische
  Extraktion über Ollama dürfen erst nach separater Qualitäts- und Datenschutzprüfung
  eingeführt werden; ein Cloud-Backend ist kein Default.

## Paketidentität und Versionspin

| Eigenschaft      | Verbindlicher Wert                                       |
| ---------------- | -------------------------------------------------------- |
| PyPI-Paket       | `graphifyy` (keine ähnlich benannten Pakete verwenden)   |
| Gepinnte Version | `0.9.129`                                                |
| CLI-Befehl       | `graphify`                                               |
| Offizielle Basis | `https://github.com/Graphify-Labs/graphify` (Apache-2.0) |
| PyPI-Quelle      | `https://pypi.org/project/graphifyy/`                    |
| Python-Bereich   | `>=3.11.5, <3.15`                                        |
| Installation     | isoliert über `uv tool` (Fallback `pipx`), nicht global  |

Nach der erstmaligen lokalen Installation arbeitet der Code-only-Modus vollständig offline.

## Befehle

```sh
npm run graphify:sync              # Idempotentes Setup/Refresh fuer das aktuelle Worktree
npm run graphify:status            # Zustand pruefen: FRESH | STALE | MISSING | CORRUPT
npm run graphify:query -- def AuthService
npm run graphify:query -- callers computeSkillProfiles
npm run graphify:query -- importers apps/web/src/auth/authService.ts
npm run graphify:query -- affected AuthService
npm run graphify:query -- tests AuthService
npm run graphify:query -- outline apps/web/src/auth/authService.ts
npm run graphify:query -- god-nodes --top 10
```

Nützliche Optionen für `graphify:sync`:

- `--force`: erzwingt einen vollständigen Neuaufbau.
- `--offline` / `--no-install` (oder `GRAPHIFY_OFFLINE=1`): verhindert jeden automatischen
  Installationsversuch über Netzwerk; bei fehlender oder abweichender CLI erfolgt eine klare
  Fehlermeldung mit Fallback-Hinweis.
- `--json`: maschinenlesbare Status-/Sync-Ausgabe.

Option für `graphify:query`:

- `--auto-sync`: aktualisiert einen fehlenden oder veralteten Graph vor der Abfrage. Ohne
  diese Option bricht `graphify:query` bei `STALE`, `MISSING` oder `CORRUPT` fail-closed ab.

## Session-Bootstrap-Ablauf

1. Aktives `control:active`-Issue und Live-Repository-Stand wie in
   [`24-control-plane.md`](24-control-plane.md) prüfen.
2. **Lokale Session mit Shell-Zugriff:** Vor der Codeanalyse `npm run graphify:sync` im
   eigenen Worktree ausführen.
   - Ist der Graph für den aktuellen Stand bereits `FRESH`, endet der Lauf sofort als
     idempotenter No-Op (`UNCHANGED`).
   - Fehlt lokal `uv`/`pipx` oder ist kein Offline-Binary vorhanden, gibt der Befehl eine
     verständliche Meldung aus; der Agent fällt auf reguläre Codeanalyse (`rg`, direktes
     Dateilesen) zurück.
   - Auf fremden Branches oder Worktrees werden keine automatischen Schreiboperationen
     ausgeführt.
3. **API-only Session ohne lokale Shell:** Status explizit als `LOCAL_REQUIRED` vermerken
   und keinen lokalen Graph als vorhanden behaupten.

## Worktree-Isolation, Aktualität und Parallelzugriffe

- **Worktree-Cache:** Jedes Worktree hält seinen eigenen Cache unter
  `<worktree>/.graphify-cache/` (in `.gitignore`, `.prettierignore`, `eslint.config.js` und
  `.graphifyignore` eingetragen). Getrennte Worktrees teilen keinen Cache.
- **Aktualitäts-Fingerprint:** `scripts/graphify-sync.mjs` berechnet einen SHA-256-Fingerprint
  aus Schema-Version, gepinnter Graphify-Version, aktuellem `HEAD`-SHA, den Ignore-Dateien
  (`.graphifyignore`, `.gitignore`) sowie allen relevanten uncommitted Änderungen (staged,
  unstaged, untracked). Ein neuer Commit oder eine relevante lokale Änderung markiert den
  bestehenden Graph sofort als `STALE`.
- **Kein Stale-Beleg:** `graphify:status` meldet veraltete oder beschädigte Caches mit
  Exit-Code `2`; `graphify:query` verweigert Abfragen gegen `STALE`- oder `CORRUPT`-Caches.
- **Parallelzugriffe:** Ein atomares Lock-Verzeichnis (`.graphify-cache/.sync.lock`)
  serialisiert gleichzeitige Sync-Läufe im selben Worktree und bereinigt verwaiste Locks toter
  Prozesse. Der Graph wird in einem Staging-Verzeichnis aufgebaut, validiert und atomar
  eingetauscht.

## Ausschlüsse und Datenschutz

Die Ausschlussregeln stehen in `.graphifyignore` und werden nach jedem Extract zusätzlich
durch einen fail-closed Post-Build-Audit in `scripts/graphify-sync.mjs` geprüft. Ausgeschlossen
sind insbesondere:

- Secrets, Credentials und lokale Umgebungen: `.env`, `.env.*`, `.dev.vars`, `.npmrc`,
  `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `secrets/`, `**/.auth/`
- Laufzeit- und Deployment-Konfiguration: `apps/web/.runtime-env.json`, `amplify_outputs*`,
  `amplifyconfiguration*`, `platform-monitoring.json`
- Private Evidence, Testartefakte und Logs: `apps/web/e2e/live/`,
  `apps/web/e2e/test-results/`, `apps/web/e2e/playwright-report/`, `coverage/`, `logs/`,
  `*.log`, `*.local`
- Dependencies, Lockfiles, Builds und Caches: `.git/`, `node_modules/`, `package-lock.json`,
  `dist/`, `.amplify/`, `.output/`, `.graphify-cache/`, `graphify-out/`,
  `amplify/data/*.generated.js`, `apps/web/src/routeTree.gen.ts`

Taucht nach einem Extract dennoch ein verbotener Pfad in `graph.json` oder `manifest.json`
auf, verwirft `scripts/graphify-sync.mjs` den Staging-Build ohne den Cache zu überschreiben.

## Baseline, A/B-Evaluation und Entscheidung (11.12.2026)

### Lokale Baseline (Code-only, ohne LLM)

- **Checkout-Basis:** `main@e3f91b1c76b4a53737c9148f80a77e7a2cfd438f` (Branch `owner/638-graphify-knowledge-graph`)
- **Paket / Version:** `graphifyy==0.9.129` (isoliert über `uv tool`, Python 3.12.3, keine LLM-API-Keys)
- **Erstlauf (ohne `.graphifyignore`):** 5,80 s Wall-Clock, 119 MiB Max-RSS, 0 gesendete/empfangene
  Netzwerk-Sockets, 6.266 Knoten / 13.223 Kanten / 317 Communities — deckte dabei eine ungetrackte
  Live-Auth-Datei (`apps/web/e2e/live/.auth/live-user.json`) sowie `package-lock.json` als
  Ausschlusslücke auf.
- **Bereinigter Lauf (mit `.graphifyignore` + Post-Build-Audit):** 4,69 s Wall-Clock, 6.300 Knoten,
  13.298 Kanten, 309 Communities, 781 Dateien, `graph.json` 5,94 MiB, 0 verbotene Pfade;
  wiederholter Sync idempotent (`UNCHANGED`).

### 20-Fragen-A/B-Vergleich (exakt gleicher Checkout und gleiches Modell)

Zwanzig repräsentative Fragen über sieben Kategorien (Architektur, Training Engine, UI, Adapter,
Tests, Abhängigkeiten, Impact) wurden in zwei isolierten Durchläufen auf demselben Checkout und
demselben LLM verglichen; die Baseline ohne Graphify wurde vollständig abgeschlossen und gesichert,
bevor der Graphify-Lauf startete. Alle Token-, Tool- und Zeitwerte stammen direkt aus den
Laufzeit-Transkripten (keine Schätzungen).

| Metrik                         |                      Baseline (ohne Graphify) | Treatment (mit Graphify) |            Delta | Zielvorschlag | Ergebnis           |
| ------------------------------ | --------------------------------------------: | -----------------------: | ---------------: | ------------- | ------------------ |
| Korrekte Antworten (von 20)    | 19 / 20 (Q17 verpasste 2 `scripts/`-Importer) |                  20 / 20 |               +1 | ≥ Baseline    | erfüllt            |
| Kritische falsche Beziehungen  |                                             0 |                        0 |                0 | 0             | erfüllt            |
| Stale Graph-Belege             |                                           n/a |      0 (`FRESH` geprüft) |                0 | 0             | erfüllt            |
| Uncached Input-Tokens          |                                        81.940 |                  104.727 |          +27,8 % | ≤ −30 %       | **nicht erreicht** |
| Gesamt-Input inkl. Cache-Reads |                                       586.284 |                  869.189 |          +48,3 % | ≤ −30 %       | **nicht erreicht** |
| Output-Tokens                  |                                        21.770 |                   27.234 |          +25,1 % | —             | beobachtet         |
| Tool-Calls / Repo-`read_file`  |                                        17 / 2 |                  32 / 14 | +88,2 % / +600 % | ≤ −30 %       | **nicht erreicht** |
| Wall-Clock-Laufzeit            |                            167,0 s (12 Turns) |       259,0 s (13 Turns) |          +55,1 % | ≤ −20 %       | **nicht erreicht** |

### Einordnung und Entscheidung

1. **Effizienzziele in der aktuellen CLI-Form nicht erreicht:** Bei einem Repository dieser Größe
   (~781 Code-Dateien, `graph.json` 5,94 MiB) ist gebündeltes `rg` deutlich schneller und
   token-sparsamer als viele sequenzielle `graphify:query`-CLI-Starts (77 Prozessstarts mit
   jeweiligem 6-MiB-JSON-Reload plus anschließender Code-Verifikation).
2. **Klarer qualitativer Mehrwert bei Abhängigkeits- und Impact-Fragen:** Graphify fand
   Monorepo-übergreifende Importer (`scripts/` in Q17) und 2-Hop-Auswirkungen (`affected` in Q18:
   25 statt 13 betroffene Dateien) zuverlässiger als verzeichnisbegrenzte `rg`-Suchen — ohne
   falsche Beziehungen und ohne stale Belege.
3. **Entscheidung (automatischer Bootstrap, gezielter Query-Einsatz):** Der automatische
   `npm run graphify:sync` beim lokalen Session-Bootstrap bleibt gemäß Owner-Auftrag erhalten
   (nach dem einmaligen Erstaufbau idempotenter No-Op im Millisekundenbereich; Offline-/Fallback-
   Betrieb über `--offline` oder fehlende CLI abgesichert). Für Abfragen dient der Graph als
   **gezielte Navigationshilfe** bei Impact-, Importer-, Caller- und Hotspot-Analysen (`affected`,
   `importers`, `callers`, `tests`, `god-nodes`, `cycles`). Für direkte Text-/Zeilen-Suchen und
   Dokumentationsabfragen bleibt `rg` + direktes Dateilesen das bevorzugte Mittel. Ein persistenter
   lokaler MCP-Prozess (der `graph.json` einmal im Speicher hält) oder Ollama-Semantik wird erst
   nach separater Qualitäts- und Datenschutzprüfung bewertet.
