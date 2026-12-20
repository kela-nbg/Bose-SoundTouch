# Technische Prüfung der Medienbibliothek

Die Frontend-Tests in `pkg/service/soundtouchweb/frontend_test` prüfen
Serverwahl, Registrierung, Paginierung, Ordner- und Titelauswahl,
Gerätewechsel, Offline-Zustände, Quellenwechsel und native Tasten.
`TestLibraryNativeFolderReadback` prüft die HTTP-Kette mit einem lokalen
Testserver. Diese Tests liefern keinen Firmware-Nachweis.

## Ausstehender Gerätevergleich

ST10 und WLA jeweils zuerst lesend mit der Legacy-Oberfläche vergleichen.
Geräte-ID, Quelle, Gruppierung, Wiedergabezustand, Lautstärke und Stummschaltung
festhalten. Bei unklarer Nutzung oder unsicherer Wiederherstellung keine
Wiedergabe starten. Vor jedem Start 0 % Lautstärke sicherstellen und danach
den ursprünglichen Zustand wiederherstellen und prüfen.

- Server, Album, Interpret, weitere Seiten und die tatsächlichen Tokens prüfen.
- Ordner und Titel getrennt auswählen und mit echtem NowPlaying abgleichen.
  Mehrere vollständige Titel im Ordner natürlich auslaufen lassen.
  Ein Sprung oder Seek belegt keinen natürlichen Übergang.
- Play, Pause, Stop, Next und Previous gerätebezogen prüfen. Shuffle und
  Repeat nur bei gemeldeten Einstellungen prüfen und per Readback bestätigen.
- Quellenwechsel und fehlende Metadaten prüfen. Bei unklarem Status keine
  automatischen Wiederholungen auslösen.

Technische Geräteprüfung und produktiver Kurzcheck stehen aus.
Jan übernimmt die fachliche Abnahme separat.
