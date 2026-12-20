# Native Wiedergabe

Nach dem Öffnen eines Ordners sendet „Ordner abspielen“ dessen Token als
`dir`. Ein einzelner Titel wird als `track` ausgewählt. Beide verwenden
`libraryPlayChecked` → `HandlePlayLibrary` → `SelectContentItem` → `/select`.
Die Firmware bestimmt die Reihenfolge. Eine Fortsetzung ab einem beliebigen
Titel ist für ST10 und WLA unbestätigt. AfterTouch sendet keinen Offset.

Vor dem Schreiben prüft AfterTouch das Ziel einschließlich Geräte-ID,
Verbindungsepoche und Gruppenzustand. Die Oberfläche verwirft veraltete
Antworten nach Geräte- und Ordnerwechsel. Ein anderer Lautsprecher kann
bei passender Registrierung nur beim Lesen aushelfen.

Eine erfolgreiche HTTP-Antwort allein bestätigt keine Wiedergabe.
Die Oberfläche fragt den Gerätestatus über `/now_playing` ab und vergleicht
Revision, Identität, Quelle, Konto und Location. Bei Ordnern kann auch
das gemeldete Elternobjekt den Ordner bestätigen. Fehlende Bestätigung
oder `INVALID_SOURCE` beweisen weder einen Fehler noch ein Titelende.

Die bisherige gemeinsame Sitzung, ihre HTTP-Routen, der Monitor und die
WebSocket-Sonderbehandlung entfallen. Ein Quellenwechsel löst keine
AVTransport-Befehle aus. Titel, Interpret, Album und verfügbare
Transportfunktionen folgen dem nativen Gerätestatus.
