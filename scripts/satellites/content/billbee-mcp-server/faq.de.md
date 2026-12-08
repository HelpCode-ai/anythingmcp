### Gibt es einen MCP-Server für Billbee?
Ja, diesen hier. Er verbindet Billbee über AnythingMCP mit Claude, ChatGPT und Copilot: 8 Tools für Bestellungen, Artikel, Kunden und Versandanbieter.

### Was brauche ich für die Verbindung?
In der AnythingMCP Cloud zwei Werte: die E-Mail-Adresse deines Billbee-Logins und ein eigenes API-Passwort, das du in Billbee unter **Einstellungen → Billbee API** festlegst. Billbee möchte, dass Integrationen einen einzigen Anwendungsschlüssel für alle Nutzer verwenden; die Cloud stellt ihn bereit, du beantragst also keinen API-Key selbst. Auf einem selbst gehosteten Server ist zusätzlich ein Billbee-API-Key nötig: trage ihn am Connector ein oder setze `BILLBEE_PLATFORM_API_KEY` in der Umgebung des Servers.

### Kann die KI Bestellungen in Billbee ändern?
Nein. Alle 8 Tools lesen nur.

### Kann ich eine Bestellung über die Marktplatz-Bestellnummer finden?
Ja. `billbee_get_order_by_extref` findet eine Billbee-Bestellung über die externe Referenz von Amazon, eBay, Kaufland, OTTO oder deinem Shop.
