### Gibt es einen MCP-Server für Billbee?
Ja, diesen hier. Er verbindet Billbee über AnythingMCP mit Claude, ChatGPT und Copilot: 17 Tools. 9 lesen Bestellungen, Artikel, Kunden, Versandanbieter und Lager; 8 schreiben.

### Was brauche ich für die Verbindung?
In der AnythingMCP Cloud zwei Werte: die E-Mail-Adresse deines Billbee-Logins und ein eigenes API-Passwort, das du in Billbee unter **Einstellungen → Billbee API** festlegst. Billbee möchte, dass Integrationen einen einzigen Anwendungsschlüssel für alle Nutzer verwenden; die Cloud stellt ihn bereit, du beantragst also keinen API-Key selbst. Auf einem selbst gehosteten Server ist zusätzlich ein Billbee-API-Key nötig: trage ihn am Connector ein oder setze `BILLBEE_PLATFORM_API_KEY` in der Umgebung des Servers.

### Kann die KI Bestellungen in Billbee ändern?
Ja. 8 der 17 Tools schreiben: Bestellstatus setzen, eine Trackingnummer anhängen, ein Versandlabel über einen in Billbee verbundenen Versanddienstleister erstellen, Felder einer Bestellung ändern, Tags an eine Bestellung hängen, die Rechnung erstellen, Felder eines Artikels ändern und den Bestand eines Artikels setzen. Billbee kann Bestellstatus und Bestand an die verbundenen Shops und Marktplätze weitergeben, und der Status „versendet“ kann eine Mail an den Käufer auslösen. Für einen reinen Lesezugriff schaltest du die 8 schreibenden Tools am Connector über ihre Schalter ab oder lässt sie aus der Rolle des MCP-Servers heraus; die 9 lesenden Tools funktionieren weiter.

### Kann ich eine Bestellung über die Marktplatz-Bestellnummer finden?
Ja. `billbee_get_order_by_extref` findet eine Billbee-Bestellung über die externe Referenz von Amazon, eBay, Kaufland, OTTO oder deinem Shop.
