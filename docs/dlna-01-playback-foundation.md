# DLNA-01 | Technische Übergabe an Jan

## Plan und Umfang

Auf Basis von at-ui-base-v0141 zuerst ContentDirectory und AVTransport isoliert prüfen, dann den exakten Runner-Commit durch Review und unabhängige Verifikation absichern. Die fachliche Abnahme durch Jan bleibt separat. Ein Produktionsbuild oder Deployment ist für diese Bibliotheks- und Clientarbeit entbehrlich. Es gibt keinen neuen Einstiegspunkt in API oder Oberfläche und keinen neuen Dienst. Bestehende Aufrufer erhalten strengere Ressourcen- und Antwortprüfungen. Deshalb bleibt die Go-Regression vor dem Merge erforderlich.

## Vorschlag für DLNA-02

- Mit Serveridentität und opaker Objekt-ID arbeiten. Die Wurzel ist `0`. `dlna.BrowseFolder(ctx, server, id)` liefert direkte Kinder in `Entries` mit jeweils `Folder` oder `Track`. Über die Ordner-ID weiter navigieren und mit `Metadata` ein einzelnes Objekt nachschlagen. IDs gelten innerhalb eines Servers. Titel und Pfade sind keine Schlüssel.
- `Browse` liest eine Seite (Standard 50, maximal 1000). `BrowseFolder` fordert je 100 Objekte auf höchstens 100 Seiten an. Bei kurzen Seiten zählt `NumberReturned` einschließlich verworfener Objekte. Wechsel von TotalMatches oder UpdateID, doppelte ausgegebene IDs, widersprüchliche Zähler, Stillstand und Überschreitung des Limits verwerfen das gesamte Ergebnis. Ohne verlässliche UpdateID kann eine gleich große Änderung unbemerkt bleiben. Für das Gesamtbudget einen Kontext mit Frist übergeben.
- Der erste passende HTTP-GET-Eintrag mit konkretem Audio-MIME-Typ und absoluter HTTP-URL liefert gemeinsam URL, Typ und Dauer. Klassen können widersprechen, aber keine Ressource ersetzen. Die Validierung prüft die Angaben des Servers. Erreichbarkeit, tatsächlicher Medieninhalt und Codec-Unterstützung bleiben offen. Fehlende Textwerte bleiben leer. Dauer in ganzen Sekunden mit 0 als mehrdeutigem Wert für unbekannt oder unter einer Sekunde. Albuminterpret und Interpret bleiben getrennt.
- Pro Renderer `SetAVTransportURIContext`, `AVTransportPlayContext`, `AVTransportPause`, `AVTransportStop` und bei Bedarf `AVTransportSeek(ctx, seconds)` verwenden. Seek fragt vorher `GetCurrentTransportActions` ab. Auch bei beworbenem Seek kann REL_TIME scheitern. SOAP-Fehler über `errors.As` als `*client.AVTransportFault` auswerten. Jede Anfrage hat höchstens zehn Sekunden Zeit. Ein Abbruch lässt offen, ob das Gerät den Befehl ausgeführt hat. Vor einem erneuten Schreibzugriff den Zustand lesen.
- `GetTransportInfo`, `GetPositionInfo` und `GetCurrentTransportActions` einzeln mit Zeitstempel erfassen. Diese Abfragen bilden keine atomare Momentaufnahme. Rohwerte wie `NOT_IMPLEMENTED` erhalten. Keine Queue, Sitzung, automatische Fortschaltung, Shuffle/Repeat, Ereignisse oder Persistenz in DLNA-01.

## Gerätebefunde und Grenzen der Ende-Erkennung

Der Vorgänger KEW2-20261216-c99b7a86 wurde ohne fachliche Abnahme beendet. Der referenzierte Bericht `aftertouch-upnp-renderer-feasibility-c99b7a86.md` und die Messprotokolle der nativen Folder-Tests fehlen in diesem Arbeitsbaum. Der vorhandene Client dokumentiert eine Umschaltung auf UPNP, möglichen Sofortstart bei SetURI und Ablehnung von HTTPS. Diese Hinweise belegen keine modellspezifische Messung. Native Ordnerwiedergabe und direkte Einzel-URI-Wiedergabe getrennt beurteilen.

Für ST10 und WLA fehlen hier vergleichbare Nachweise zu Startverzögerung, Seek, URI-Erhalt und Zurücksetzen der Position nach Ende oder Stop. Keinen ST10-Befund auf WLA übertragen. Beim WLA zusätzlich den nachgeschalteten Verstärker berücksichtigen. Ein Transportstatus bestätigt keine hörbare Ausgabe. Zuerst den Bericht abgleichen. Nur verbleibende notwendige Fragen später an inaktiven Geräten mit kurzer leiser Testdatei prüfen, Ausgangsquelle und Lautstärke sichern und anschließend wiederherstellen. Keine Live-Prüfung in diesem Lauf.

**STOPPED allein reicht nicht aus.** Für DLNA-02 gelten folgende vorgeschlagene Kriterien.

1. Erst nach bestätigtem PLAYING mit OK, passender TrackURI, aktiver UPNP-Quelle und wachsender RelTime den Verlauf bewerten. Nach SetURI, Play oder Seek verzögert erneut lesen. Alte, verspätete oder über eine Befehlsgrenze hinweg erfasste Antworten verwerfen.
2. Ein natürliches Ende ist plausibel, wenn die letzte gültige Position bei bekannter positiver Dauer höchstens ein Messintervall plus Rundung vor dem Ende lag, die verstrichene Zeit dazu passt und eine verzögerte Kontrollmessung STOPPED bestätigt. URI und Quelle müssen weiter zuordenbar sein. Eine zurückgesetzte Position allein ist kein Endbeleg.
3. Eigener Stop, Pause oder Seek unterbricht diese Schlussfolgerung. PAUSED_PLAYBACK ist Pause, TRANSITIONING bleibt offen. Fehlerstatus, SOAP-Fault, Timeout, fehlende Dauer, verlorene URI oder widersprüchliche Messungen ergeben keinen Endbeleg. Bei fremder URI oder Quellenwechsel die Zuordnung aufheben. Die Quelle muss separat bestätigt werden, AVTransport allein liefert sie nicht.
4. Ein externer Stop unmittelbar vor Ende kann identische Messwerte erzeugen. Auch wiederholte Reads beweisen dann keine Ursache. Bei Unsicherheit keine Fortschaltung auslösen.

## Prüfstand vor Merge

`git diff --check` war lokal unauffällig. Go und gofmt waren im Runner nicht auf PATH. Das Modul und Dockerfile nennen 1.27.4. Eine tatsächlich ausgeführte Go-Version und Laufzeit liegen nicht vor. In der vorhandenen BuildKit-Testumgebung mit Cache am exakten Commit `go version` und `time go test -count=1 ./pkg/dlna/... ./pkg/client/...` samt Ergebnis und Dauer protokollieren. Review, unabhängige Verifikation, Abgleich der Gerätebefunde, Merge und fachliche Abnahme sind offen.
