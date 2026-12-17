# DLNA-02 – flüchtige Wiedergabesitzung

## Übergabe an DLNA-03

Alle Instanzen von soundtouchweb verwenden dieselbe Paketvariable `dlnaSession`.
Der Prozess startet ohne Auswahl und ohne Hintergrundarbeit. DLNA-03 soll
den ausgewählten SoundTouch 10 oder Wireless Link als `boseRenderer{Client: c}`
mit seiner stabilen Geräte-ID übergeben. ID und Client müssen vom selben
Gerät stammen. Die Sitzung führt keine Geräteerkennung durch.

1. Mit begrenztem Kontext `dlna.BrowseFolder` für Server und Ordner aufrufen.
   `Select(ctx, deviceID, renderer, folder, index)` übernimmt eine Kopie
   der spielbaren direkten Titel in Entries-Reihenfolge. Der nullbasierte
   Index zählt nur `IsAudioItem()`. Ungültige Auswahl lässt die Sitzung intakt.
2. Select stoppt bei Bedarf zuerst den alten Renderer, auch beim Ordnerwechsel.
   Scheitert Stop, bleibt der alte Besitzer gesperrt und der neue erhält
   keinen Befehl. Erfolgreiche Auswahl setzt Repeat auf Off und Shuffle aus.
   Erst ein separates `Play(ctx)` startet die Wiedergabe.
3. `Snapshot()` liefert eine unabhängige Kopie. Ohne Auswahl ist Index −1.
   `Playing` bedeutet zunächst, dass Play erfolgreich zurückkam. `Failed`
   beendet die Überwachung und enthält LastError. Der physische Zustand
   kann bei einem Timeout unbekannt sein. Kein automatischer Neuversuch.
   Vor erneutem Play ist ein erfolgreicher expliziter Stop oder eine neue
   Auswahl mit erfolgreicher Freigabe erforderlich.
4. Bei bestätigter Übernahme durch eine andere Quelle
   `SourceChanged(snapshot.Generation)` melden, auch während einer Pause.
   Die Generation muss von vor der Beobachtung stammen. Die Sitzung verwirft
   die Auswahl ohne die fremde Quelle zu stoppen. Bei regulärem Herunterfahren
   Stop mit begrenztem Kontext aufrufen. Es gibt keine neuen Routen,
   Ereignisabonnements, Speicherdateien oder Änderungen am Bose-Client.

## Bedienung

Play während Playing ist wirkungslos. Aus Paused wird erst nach
erneuter Bestätigung von Quelle, URI und Pause ohne SetURI fortgesetzt.
Sonst setzt die Sitzung einmal die URI und ruft einmal Play auf, wie in
DLNA-01. Pause und Stop beenden die Überwachung. Stop behält die Auswahl.
Next und Previous wechseln während der Wiedergabe sofort, im Stillstand
nur die Auswahl. Beim Wechsel aus Pause wird zuerst gestoppt.

| Modus | Natürliches Ende | Manuell am letzten / ersten Titel |
| --- | --- | --- |
| Off | Weiter, am Ende stehen bleiben | Next stoppt, Previous am Anfang bleibt stehen |
| All | Zyklisch weiter | Next und Previous springen über die Grenze |
| One | Aktuellen Titel neu starten | Wie Off, manuelle Navigation hat Vorrang |

`Modes(repeat, shuffle)` gilt ab dem nächsten Schritt. Shuffle verwendet
eine feste PCG-Permutation mit dem aktuellen Titel an erster Stelle.
Die Originalreihenfolge und der Index in Snapshot bleiben erhalten.
Previous geht in derselben Folge zurück. All wiederholt die Folge ohne
direkte Indexwiederholung bei mehreren Titeln. One und Einzeltitellisten
dürfen wiederholen. Verschiedene Einträge können dieselbe URI haben.

## Messung und Grenzen

Schreibbefehle und die Auswertung einer Messung sind unter demselben Mutex
geordnet. Jeder Wechsel verwirft den Messverlauf und annulliert Timer und
laufende Abfrage. Eine frühere Generation kann auch nach verspäteter
Antwort keinen Start auslösen. Ein bereits begonnener Schreibvorgang wird
vor dem nächsten Befehl abgeschlossen. Start, Pause, Stop und Messung haben
jeweils höchstens fünf Sekunden Netzwerkbudget. Ein neuer Timer läuft erst
eine Sekunde nach Abschluss der vorherigen Messung an.

GetTransportInfo, GetPositionInfo und zuletzt die unabhängige Bose-Abfrage
von /now_playing bilden keine atomare Momentaufnahme. Nur UPNP, OK und die
exakte TrackURI des aktuellen Index kommen für die Fortschaltung infrage.
Zwei PLAYING-Messungen müssen bei gleicher positiver Dauer zeitlich
plausiblen Fortschritt zeigen. Eine bekannte Ordnerdauer muss übereinstimmen.
Der letzte Messpunkt darf höchstens zwei Sekunden vor dem Ende liegen.
Erst nach Ablauf der Restzeit zählen zwei STOPPED-Messungen mit Position
gleich Dauer, mindestens eine Sekunde auseinander und beide innerhalb
von vier Sekunden nach dem letzten PLAYING. Alle Zeiten sind lokale
Beobachtungszeiten, Positionswerte ganze Sekunden.

STOPPED allein beendet die Überwachung ohne Fortschaltung. Vor einem
Gerätewechsel bleibt in diesem Fall ein expliziter Stop erforderlich.
PAUSED_PLAYBACK setzt die Sitzung auf Pause. Fremde Quelle oder URI hebt
die Zuordnung auf. SOAP-Fehler, fehlende Quelle oder URI, Fehlerstatus und
unklare Übergangszustände erlauben keine automatische Fortsetzung.
Bei Positionsreset, invalidHost, INVALID_SOURCE, kurzen Titeln oder
fehlenden Uhren kann ein echtes Ende unerkannt bleiben. Ein externer Stop
genau am Ende oder ein Quellenwechsel zwischen letzter Abfrage und Befehl
ist technisch nicht sicher unterscheidbar. Keine Geräte-UAT.

## Prüfumfang

Die Tests liegen direkt in den Go-Paketen `./pkg/dlna` und
`./pkg/service/soundtouchweb`. Die Tests mit Präfix TestSession und
TestDLNASessionAdapter verwenden keine Geräte. Für die unabhängige Prüfung
die tatsächlich erfassten Pakete und Testnamen im geschützten Go-Lauf
nachweisen und die Nebenläufigkeit zusätzlich mit
`go test -race ./pkg/dlna ./pkg/service/soundtouchweb` prüfen.
Die Dateilage allein belegt weder die Ausführung in aftertouch-go-v1
noch das native Frontend-Ergebnis oder den v3-Gesamtbeleg.
