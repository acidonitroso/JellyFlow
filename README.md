# JellyFlow

Client desktop e web per server **Jellyfin** progettato per sfogliare e riprodurre **foto e video uno dopo l'altro** in un unico flusso continuo, con rilevamento automatico dei codec (AC3, DTS, TrueHD, HEVC 10-bit, MKV) e streaming adattivo **HLS**.

## Generare il file `.exe` per Windows tramite GitHub (consigliato)

1. Esporta/carica questo progetto in un repository su **GitHub** (ramo `main` o `master`).
2. Apri la scheda **Actions** del repository su GitHub: il workflow **Build Windows EXE (Electron)** partirà automaticamente (oppure clicca **Run workflow**).
3. Al termine (~2 minuti), scarica l'artefatto **`JellyFlow-Windows-EXE`** che contiene:
   - `JellyFlow-Portable-1.0.0-x64.exe` (pronto al doppio clic, nessuna installazione)
   - `JellyFlow-Setup-1.0.0-x64.exe` (programma di installazione con icona sul desktop)

L'app desktop avvia un server HTTP locale (`127.0.0.1`) integrato e si collega direttamente al tuo Jellyfin sulla rete locale (es. `http://192.168.1.50:8096`) senza blocchi HTTPS/Mixed Content o CORS.

## Compilazione `.exe` in locale su Windows

```bash
npm install --legacy-peer-deps
npm install --save-dev --legacy-peer-deps electron@35 electron-builder@26
npm run electron:build:win
```

I file `.exe` verranno salvati nella cartella `release/`.
