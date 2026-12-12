# reddit2lemmy

Lokale Weboberfläche (Zero-Dependency, Node.js ≥ 22, Docker Compose), um Beiträge aus RSS-/Atom-Feeds oder Reddit-Subreddits einzeln, gesammelt oder automatisch im 5-Minuten-Mitlauf nach Lemmy zu übernehmen.

## Starten mit Docker Compose

1. `.env.example` nach `.env` kopieren und konfigurieren (falls noch nicht vorhanden):

   ```bash
   cp .env.example .env
   chmod 600 .env
   ```

   > Hinweis: Werte mit `$` (z. B. Passwörter) in `.env` in einfache Anführungszeichen (`'...'`) setzen, damit Docker Compose sie nicht interpoliert.

2. Container bauen und starten:

   ```bash
   docker compose up -d --build
   ```

Standardmäßig ist der Dienst auf `http://127.0.0.1:4173` gebunden (`BIND_HOST` / `HOST_PORT` in `.env`). Für den Zugriff über einen Remote-Hostnamen oder Reverse-Proxy den Hostnamen zusätzlich in `ALLOWED_HOSTS` eintragen.

## Remote-Deployment (`deploy.sh`)

```bash
./deploy.sh user@host <directory>
```

- `<directory>` ist das Zielverzeichnis auf dem Remote-Host (absolut, z. B. `/opt/reddit2lemmy`, oder relativ zum Home-Verzeichnis des Remote-Users).
- Übertragen werden ausschließlich die für den Betrieb notwendigen Dateien (`Dockerfile`, `compose.yaml`, `.dockerignore`, `.env.example`, `package.json`, `public/`, `server/*.js` ohne Tests).
- Eine bereits vorhandene Remote-`.env` sowie das Verzeichnis `data/` werden beim Deploy **niemals überschrieben oder gelöscht**. Ist noch keine Remote-`.env` vorhanden, wird die lokale `.env` einmalig mit `0600` kopiert.
- Anschließend wird auf dem Zielserver `docker compose up -d --build --remove-orphans` ausgeführt.

## Lokal ohne Docker starten

```bash
npm start
```

Oder mit geladener `.env`:

```bash
node --env-file=.env server/index.js
```

### Wichtige Umgebungsvariablen

- `HOST` / `PORT` (Standard: `127.0.0.1` / `4173`; im Container `0.0.0.0`)
- `BIND_HOST` / `HOST_PORT` (Host-Port-Mapping in `compose.yaml`, Standard: `127.0.0.1:4173`)
- `ALLOWED_HOSTS`: Kommagetrennte erlaubte Hostnamen/IPs (oder `*`; Loopback ist immer erlaubt)
- `ALLOW_FRAME=1` oder `--allow-frame`: Deaktiviert `frame-ancestors` in der CSP (z. B. für eingebettete IDE-Previews)
- `AUTO_WATCH=true`: Startet den 5-Minuten-Mitlauf automatisch beim Serverstart
- `DATA_DIR`: Pfad für `config.json` und `ledger.sqlite` (Standard: `./data`)

## Tests

```bash
npm test
```

## Datenspeicherung & Sicherheit

- Einstellungen und das lokale Übernahmeverzeichnis liegen im Ordner `data/` (`data/config.json` mit Dateirechten `0600` sowie `data/ledger.sqlite` im WAL-Modus).
- Beim Erststart ohne `data/config.json` werden alle Zugangsdaten und Einstellungen automatisch aus `.env` geladen.
- Jeder übernommene Beitrag enthält eine stabile Kennung (`r2l:<id>`), die lokal in SQLite und per Suche auf der Lemmy-Instanz gegen Duplikate geprüft wird.
