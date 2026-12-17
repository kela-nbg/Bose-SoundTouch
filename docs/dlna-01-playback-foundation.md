# DLNA-01 | Technische Übergabe an Jan

## Plan und Umfang

Auf Basis von at-ui-base-v0141 zuerst ContentDirectory und AVTransport isoliert prüfen, dann den exakten Runner-Commit durch Review und unabhängige Verifikation absichern. Die fachliche Abnahme durch Jan bleibt separat. Ein Produktionsbuild oder Deployment ist für diese Bibliotheks- und Clientarbeit entbehrlich. Es gibt keinen neuen Einstiegspunkt in API oder Oberfläche und keinen neuen Dienst. Bestehende Aufrufer erhalten strengere Ressourcen- und Antwortprüfungen. Deshalb bleibt die Go-Regression vor dem Merge erforderlich.

## Vorschlag für DLNA-02

- Mit Serveridentität und opaker Objekt-ID arbeiten. Die Wurzel ist `0`. `dlna.BrowseFolder(ctx, server, id)` liefert direkte Kinder in `Entries` mit jeweils `Folder` oder `Track`. Über die Ordner-ID weiter navigieren und mit `Metadata` ein einzelnes Objekt nachschlagen. IDs gelten innerhalb eines Servers. Titel und Pfade sind keine Schlüssel.
- `Browse` liest eine Seite (Standard 50, maximal 1000). `BrowseFolder` fordert je 100 Objekte auf höchstens 100 Seiten an. Für den Seitenversatz zählt `NumberReturned` alle Objekte. Auch ohne gültige Audioressource bleibt ein Titel in `Items` und `Entries` an seiner Position. URL und MIME-Typ bleiben dann leer und `IsAudioItem()` liefert `false`. Wechsel von TotalMatches oder UpdateID, doppelte ausgegebene IDs, widersprüchliche Zähler, Stillstand und Überschreitung des Limits verwerfen das gesamte Ergebnis. Ohne verlässliche UpdateID kann eine gleich große Änderung unbemerkt bleiben. Für das Gesamtbudget einen Kontext mit Frist übergeben.
- Der erste passende HTTP-GET-Eintrag mit konkretem Audio-MIME-Typ und absoluter HTTP-URL liefert gemeinsam URL, Typ und Dauer. Klassen können widersprechen, aber keine Ressource ersetzen. Die Validierung prüft die Angaben des Servers. Erreichbarkeit, tatsächlicher Medieninhalt und Codec-Unterstützung bleiben offen. Fehlende Textwerte bleiben leer. Dauer in ganzen Sekunden mit 0 als mehrdeutigem Wert für unbekannt oder unter einer Sekunde. Albuminterpret und Interpret bleiben getrennt.
- Pro Renderer `SetAVTransportURIContext`, `AVTransportPlayContext`, `AVTransportPause`, `AVTransportStop` und bei Bedarf `AVTransportSeek(ctx, seconds)` verwenden. Seek fragt vorher `GetCurrentTransportActions` ab. Auch bei beworbenem Seek kann REL_TIME scheitern. SOAP-Fehler über `errors.As` als `*client.AVTransportFault` auswerten. Jede Anfrage hat höchstens zehn Sekunden Zeit. Ein Abbruch lässt offen, ob das Gerät den Befehl ausgeführt hat. Vor einem erneuten Schreibzugriff den Zustand lesen.
- `GetTransportInfo`, `GetPositionInfo` und `GetCurrentTransportActions` einzeln mit Zeitstempel erfassen. Diese Abfragen bilden keine atomare Momentaufnahme. Rohwerte wie `NOT_IMPLEMENTED` erhalten. Keine Queue, Sitzung, automatische Fortschaltung, Shuffle/Repeat, Ereignisse oder Persistenz in DLNA-01.

## Gerätebefunde und Grenzen der Ende-Erkennung

### Messungen an ST10 und WLA

Der Vorgänger KEW2-20261216-c99b7a86 blieb ohne fachliche Abnahme. Laut Review dokumentiert der Bericht `aftertouch-upnp-renderer-feasibility-c99b7a86.md` für **beide Geräte** die Wiedergabe einer direkt gesetzten Titel-URI, fortschreitende Positionswerte, erfolgreiches Seek, das natürliche Auslaufen des Titels nach dem Sprung und den Start eines zweiten, gezielt gesetzten Titels. Damit ist der Wechsel per Controller für die getesteten Ressourcen belegt. Das Auslaufen nach Seek erfasst nur die Restlaufzeit. Daraus folgen weder ein vollständiger Durchlauf ohne Eingriff noch native Ordnerwiedergabe, automatische Fortschaltung oder allgemeine Seek-Unterstützung.

Die ergänzende Live-Prüfung laut Review ergab folgende Befunde. In diesem Dokumentationslauf gab es keine weiteren Gerätezugriffe.

- Auf ST10 und WLA ließen sich die Titel kurz pausieren und anschließend fortsetzen.
- Nach explizitem Stop meldete AVTransport `PAUSED_PLAYBACK` mit einer `invalidHost`-URI. Bose meldete gleichzeitig `INVALID_SOURCE`. Der Transportstatus allein identifiziert also auch keine fortsetzbare Pause.
- Nach dem Wechsel auf AUX meldete Bose bereits `AUX`, während AVTransport noch Werte der vorherigen Wiedergabe lieferte.
- Für den ST10 liegt zusätzlich eine zeitversetzte Stichprobe nach natürlichem Titelende vor. Sie belegt keinen festen Zeitpunkt für den Zustandswechsel. Eine entsprechende verzögerte Kontrollmessung am WLA ist durch diese Nachprüfung nicht belegt. Beim WLA hängt die hörbare Ausgabe zusätzlich vom nachgeschalteten Verstärker ab.

Die Wiederherstellung wurde für beide Geräte bestätigt. Beide waren wieder in `STANDBY`, der ST10 mit Lautstärke 15 und der WLA mit Lautstärke 10.

### Auswertung für DLNA-02

**STOPPED allein reicht nicht aus.** Auch die Kombination aus `PAUSED_PLAYBACK`, `invalidHost` und `INVALID_SOURCE` unterscheidet einen expliziten Stop nicht zuverlässig vom natürlichen Ende.

1. Pro Renderer die eigenen Befehle mit Zeitpunkt und Ziel-URI festhalten, auch bei unklarem Ausgang nach Timeout. Die Bose-Quelle unabhängig abfragen und mit der erwarteten URI und der gemeldeten TrackURI abgleichen. Nach SetURI, Play, Pause, Stop oder Seek verzögert nachlesen. Antworten verwerfen, die über eine Befehlsgrenze hinweg erfasst wurden.
2. Erst nach `PLAYING` mit Status `OK`, passender URI, Bose-Quelle `UPNP` und wachsender RelTime den Verlauf bewerten. Nach Seek diesen Nachweis neu aufbauen. Ein Sprung nahe ans Ende zählt selbst nicht als Wiedergabefortschritt.
3. Ein natürliches Ende ist plausibel, wenn die letzte gültige Position höchstens ein Messintervall plus Rundung vor der bekannten positiven Dauer lag, die verstrichene Zeit passt und eine verzögerte Kontrollmessung das Ende der Wiedergabe bestätigt. Die Messreihe muss dem Titel zuordenbar bleiben. Ein Positionsreset oder der Verlust der URI liefert für sich keinen Endbeleg.
4. Ein eigener Stop oder eine Pause schließt die Ende-Annahme für diesen Verlauf aus. Bei Quellenwechsel wie `AUX` oder fremder Titel-URI die Zuordnung sofort aufheben. Bei `TRANSITIONING`, Fehlerstatus, SOAP-Fault, Timeout, fehlender Dauer oder widersprüchlichen Daten bleibt die Ursache offen. Auch wiederholte Abfragen können einen externen Stop unmittelbar vor Titelende nicht sicher ausschließen. Bei Unsicherheit keine Fortschaltung auslösen.

## Prüfstand vor Merge

**Die Regression mit Release-Go 1.27.4 bleibt ein zwingender Merge-Blocker.** Für diesen Stand liegt kein Lauf mit bestätigter Version, Ergebnis und Dauer vor. Am exakten Runner-Commit in der vorhandenen BuildKit-Testumgebung mit Cache `go version` und `time go test -count=1 ./pkg/dlna/... ./pkg/client/...` ausführen und die tatsächliche Version, das Ergebnis und die Laufzeit protokollieren. Review und unabhängige Verifikation müssen denselben Commit freigeben. Merge und Jans fachliche Abnahme stehen aus.
