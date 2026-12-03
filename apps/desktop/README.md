# RiftStats desktop

Tauri 2-app med React, TypeScript och Vite. Gränssnittet anropar RiftStats API (`VITE_API_URL`) och visar profil, rank, LP-graf, topp-champions och matchhistorik.

```bash
npm install
npm test              # Vitest: formatering och beräkningar i src/format.ts
npm run dev           # bara gränssnittet i webbläsaren, http://localhost:1420
npm run tauri dev     # hela appen med hot reload
npm run tauri build   # Windows-installationsfil
```

`.env.development` och `.env.production` pekar på `https://api.riftstats.se` med `VITE_USE_MOCK=false`. Sätt `VITE_USE_MOCK=true` för att köra med exempeldata från `src/mock.ts` utan backend.

Installationsfilen byggs i CI av `.github/workflows/desktop.yml`. E2E-testerna i `tests/e2e/` kör gränssnittet mot API:t i en webbläsare.
