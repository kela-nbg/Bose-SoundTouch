# DLNA-03 – AfterTouch

## Ablauf

Die neue Bibliothek nutzt die vorhandene Serverliste des Lautsprechers.
`POST /api/control/devices/{id}/dlna` prüft Geräte-ID und Verbindungsepoche.
Für `browse` und `select` löst der Dienst die registrierte, bereite UDN über
den Lautsprecher auf und liest alle Seiten mit `BrowseFolder`. Die Auswahl
enthält Ordner- und Objekt-ID. Der Dienst liest den Ordner erneut, prüft die
Elternzuordnung und zählt nur spielbare Einträge. Browserfilter haben keinen
Einfluss auf die Reihenfolge. Die Antworten enthalten keine Stream-URL.

`GET /api/control/dlna` zeigt den aktuellen Titel, Gerät, Generation,
Wiedergabestatus und Modi. Die Oberfläche fragt den Zustand nach jeder
Antwort mit 1,5 Sekunden Abstand ab. Navigation und Schließen der Seite
lösen keinen Wiedergabebefehl aus. Ein Neustart des Dienstes verwirft
die Sitzung.

Alle Schreibbefehle müssen zur aktuellen Generation passen. Nur eine
explizite Titelauswahl darf das Gerät wechseln. Bei unbestätigtem Stopp
bleibt die Übergabe gesperrt. Die Sitzung beobachtet die Quelle auch
während einer Pause und bei gestoppter Auswahl. Eine bestätigte fremde
Quelle verwirft die Auswahl. Fehler erzeugen keinen automatischen
Wiedergabeversuch. Die Bose-Abfragen und ein folgender Schreibzugriff
sind getrennte Netzwerkoperationen. Ein externer Wechsel genau dazwischen
lässt sich am Gerät nicht atomar ausschließen.

## Lokale Prüfung

Lokaler Ausgangsstand `477e7274c0694fc6bfc7c880e3272db7f0428ea3`.
Kein Remote-Abgleich im isolierten Auftrag.

- `node --test pkg/service/soundtouchweb/frontend_test/*.test.mjs pkg/service/handlers/frontend_test/*.test.mjs`
  bestand mit Node 24.24.0 für alle 33 Testdateien in 6,529 Sekunden.
  Die Ausgabe nennt `pkg/service/soundtouchweb/frontend_test/prototypeDLNA.test.mjs`.
  Der Einzelaufruf bestand mit vier Tests zu Ordner und Filter, mehreren
  Browsern, Statuswechseln, Befehlen und bisherigen Bose-Endpunkten.
- `pkg/dlna/session_test.go` prüft zusätzlich konkurrierende Übergabe,
  veraltete Befehle, Quellenwechsel in Pause und Zufallsquelle beim
  Zykluswechsel. `pkg/service/soundtouchweb/handler_dlna_session_test.go`
  prüft Serverauflösung, drei SOAP-Seiten, Auswahl, Zielbindung und
  abgewiesene Eingaben. `pkg/service/soundtouchweb/dlna_session_test.go`
  prüft zusätzlich die Identität der Statusantwort.
- `GOPROXY=off GOTOOLCHAIN=local go test -race ./pkg/dlna ./pkg/service/soundtouchweb`
  konnte nicht starten. Bash meldete `go: command not found` (127).
  Go-Kompilierung, Tests und Race-Prüfung sind offen. Auch `gofmt` fehlt.
- Für den installierten Mixed-Verifier, die geschützte Go-Suite und das
  v3-Aggregat liegt kein Beleg vor. Die unabhängige Prüfung muss die
  genannten Tests am exakten Kandidaten nachweisen. Keine Änderungen an
  Prüfgates, kein Merge, Build, Deployment oder Live-Test. Geräte- und
  Hörtests sowie Gesamtintegration gehören zu DLNA-04.
