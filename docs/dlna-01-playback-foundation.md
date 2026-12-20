# Medienserver über SoundTouch

Referenz ist Gesellix v0.141.0 (`c06e77d3164a4b7ae46560fdb1c37f6315e7b2cd`).
Die Bibliothek verwendet die auf dem ausgewählten Lautsprecher registrierten
`STORED_MUSIC`-Quellen. Die Registrierung erfolgt nach expliziter Suche mit
`libraryAddServer`. „Aktualisieren“ fordert den Lautsprecher über
`sourcesUpdated` zur Aktualisierung auf. Das Öffnen liest nur die Serverliste.

`HandleLibraryBrowse` ruft für die Wurzel `Navigate` und für einen Ordner
`NavigateContainer` auf. Die nächste Seite beginnt bei der Anzahl geladener
Einträge plus eins. Der Filter ändert diese Position nicht. Maßgeblich sind
das Konto des Servers (UDN mit `/0`) und die unveränderte Location des
eigenen ContentItem aus `/navigate`. Die Eltern-Location und rohe
ContentDirectory-IDs sind als Ersatz ungeeignet.

Die Liste zeigt den gelieferten `artistName`. Ohne eindeutige Verbindung
zwischen Server, Bose-Token und Metadatensatz bleibt der Interpret leer.
Es gibt keine Suche nach Titeltext und keine Abfrage pro Zeile.
`dlna.Browse` für die CLI, `dlna.Metadata` für Cover und die ursprünglichen
UPnP-URL-Funktionen des Clients bleiben erhalten.
