# RiftStats 

En lightweight statistikapp för League of Legends, i stil med Mobalytics och Blitz. Sök på ett Riot ID och se rank, matchhistorik och champion-statistik.

Appen är ett **skrivbordsprogram byggt med Tauri** (Rust + React/TypeScript). Den använder operativsystemets inbyggda webview istället för att packa med Chromium som Electron gör, så installationsfilen blir några MB istället för hundratals. Backend är ett Fastify-API som körs på en egen VPS med k3s, CI/CD, tester, backups och monitoring.

Projektet är byggt som examination i en fullstack-kurs.

---

## Adresser

| Tjänst | URL |
|---|---|
| Nedladdningssida | https://riftstats.se |
| API | https://api.riftstats.se |
| CDN (installationsfil och bilder) | https://cdn.riftstats.se |
| Dashboard (Grafana) | https://grafana.riftstats.se |

Inloggning till Grafana delas separat med examinator.

---

## Innehåll

1. [Funktioner](#funktioner)
2. [Arkitektur](#arkitektur)
3. [Tekniska val](#tekniska-val)
4. [Repostruktur](#repostruktur)
5. [API](#api)
6. [Datamodell](#datamodell)
7. [Riot API-integration](#riot-api-integration)
8. [Tester](#tester)
9. [CI/CD](#cicd)
10. [Infrastruktur](#infrastruktur)
11. [Backups](#backups)
12. [Metrics och logging](#metrics-och-logging)
13. [VG: skalning och deploy utan downtime](#vg-skalning-och-deploy-utan-downtime)
14. [Runbook: när något går fel](#runbook-när-något-går-fel)
15. [Lokal utveckling](#lokal-utveckling)
16. [Miljövariabler och secrets](#miljövariabler-och-secrets)

---

## Funktioner

**Finns i appen**
- Sök spelare med Riot ID (`Namn#TAG`) och region (EUW, EUNE, NA, KR).
- Profil: ikon, level, rank, LP och winrate för Solo/Duo och Flex.
- LP-graf för Solo/Duo, byggd på rank-historiken som sparas när rank eller LP ändras.
- Matchhistorik: de senaste 20 matcherna med champion, KDA, CS, items, resultat och speltid.
- Topp-champions: winrate, KDA och antal matcher per champion, beräknat på de hämtade matcherna.
- "Update"-knapp som hämtar nya matcher (max en gång per spelare och 2 minuter).
- Nedladdningssida på `riftstats.se` med Windows-installationsfilen.

**Finns i API:t men visas inte i appen än**
- Matchdetalj med alla tio spelare (`GET /v1/matches/:matchId`).
- Champion-statistik från databasen (`GET /v1/players/:puuid/champions`). Appen räknar i stället fram topp-champions från matchlistan.

**Om tid finns**
- Champion mastery (topp 5).
- Live game via spectator-v5.
- Automatiska uppdateringar av appen via Tauris updater-plugin.
- Mac-version (`.dmg`) i pipelinen.

---

## Arkitektur

```mermaid
flowchart LR
    D[Tauri-app<br/>på användarens dator] -->|HTTPS| T[Traefik ingress<br/>k3s load balancer]
    B[Webbläsare] -->|HTTPS| T
    T -->|riftstats.se / cdn.| N[nginx<br/>nedladdningssida, installationsfil]
    T -->|api.| A1[Fastify API #1]
    T -->|api.| A2[Fastify API #2..n]
    A1 --> P[(Postgres)]
    A2 --> P
    F[Fastify fetcher<br/>1 replika] -->|plockar jobb| P
    F -->|rate-limitade anrop| R[Riot API]
    P -.->|pg_dump nattligen| S3[(Cloudflare R2)]
    K[kube-state-metrics<br/>node-exporter] -.->|metrics| PR[Prometheus]
    A1 & A2 & F -.->|stdout| L[Alloy → Loki]
    PR --> G[Grafana]
    L --> G
```

### Vägen från request till databas

1. Användaren laddar ner installationsfilen från `cdn.riftstats.se` och installerar appen. Gränssnittet (React, kompilerat från TypeScript till JS) ligger inbakat i appen.
2. Användaren söker på ett Riot ID. Appen anropar `https://api.riftstats.se/v1/...`. Champion-, item- och profilbilder hämtas direkt från Riots Data Dragon (`ddragon.leagueoflegends.com`). Rank-emblemen ligger inbakade i appen.
3. DNS (Cloudflare, DNS only) pekar på VPS:en. Traefik terminerar TLS med ett certifikat från Let's Encrypt via cert-manager och routar på host-header till `api`-servicen.
4. Kubernetes-servicen lastbalanserar till en av API-podarna.
5. Fastify validerar requesten med JSON Schema, läser från Postgres och svarar.
6. Finns spelaren inte i databasen skapar API:t ett jobb i tabellen `fetch_jobs` och svarar `202 Accepted` med ett jobb-ID. Appen pollar `/v1/jobs/:id`.
7. Fetchern plockar jobbet (`SELECT ... FOR UPDATE SKIP LOCKED`), hämtar data från Riot inom rate limiten, skriver till Postgres och markerar jobbet som klart.

Riot-nyckeln finns bara i backend. Appen anropar aldrig Riot direkt, eftersom nyckeln då skulle gå att plocka ut ur installationsfilen.

### Vägen från merge till deploy

1. En pull request mergas till `main`.
2. GitHub Actions kör typecheck, unit- och integrationstester (mot riktig Postgres) och e2e-tester med Playwright. Bygge och deploy startar bara om alla är gröna.
3. Docker-imagen för API:t byggs, taggas med commit-SHA och pushas till GitHub Container Registry (`ghcr.io/riftstats-1/riftstats-api`). Parallellt byggs webb-imagen (nginx med nedladdningssidan och CDN:en).
4. Pipelinen ansluter till servern med SSH (`infra/scripts/deploy.sh`), sätter in den nya image-taggen i manifesten och kör `kubectl apply`.
5. Kubernetes gör en rolling update. Nya podar måste klara readiness-proben innan gamla tas bort.
6. Pipelinen väntar på `kubectl rollout status` för `api` och `fetcher` och kontrollerar `https://api.riftstats.se/ready`. Misslyckas något rullas båda tillbaka till föregående revision. Webben får motsvarande smoke test och `rollout undo`.
7. Ett separat workflow (`desktop.yml`) bygger Tauri-appen på en Windows-runner när `apps/desktop` ändras, lägger installationsfilen i GitHub-releasen `desktop-latest` och startar om CI/CD så att webb-imagen med CDN:en får den nya filen.

---

## Tekniska val

| Val | Varför |
|---|---|
| **Tauri** för klienten | Litet och snabbt jämfört med Electron (några MB istället för 100+), säkert som standard eftersom gränssnittet bara kommer åt de Rust-kommandon som uttryckligen tillåts. Samma React-kod som en webbapp. |
| **React + TypeScript + Vite** | Typat gränssnitt, snabbt bygge. Polling av jobb sköts av en liten egen funktion i `src/api.ts`, så inga extra beroenden behövs. |
| **Fastify (TypeScript)** för backend | Snabbt, inbyggd schema-validering och samma språk som klienten. |
| **Samma image för API och fetcher** | En kodbas och en image. API:t körs i 2–6 replikor, fetchern i exakt en, styrt med en miljövariabel. Ett backend-språk sparar tid jämfört med en separat Rust-worker. |
| **En fetcher-replika** | Riots rate limit gäller per nyckel. Flera fetchers skulle bara konkurrera om samma kvot. |
| **Postgres** | Relationsdata (spelare, matcher, deltagare) plus `jsonb` för rå matchdata. Används även som jobbkö. |
| **Kö i Postgres** | `FOR UPDATE SKIP LOCKED` räcker för vår volym och är en komponent mindre att drifta och backa upp än Redis. |
| **k3s** | Lättviktig Kubernetes för en enda VPS. Ger ingress, load balancing, rolling updates och autoscaling (HPA). |
| **Prometheus + Loki + Grafana** | Standardstack: metrics och loggar i samma dashboard. |
| **Cloudflare R2** för backups | S3-kompatibelt och hos en annan leverantör än servern, så backuperna överlever om VPS:en går förlorad. |

---

## Repostruktur

```
.
├── apps/
│   ├── api/              # Fastify (TypeScript): API och fetcher, migrations/, test/
│   └── desktop/          # Tauri-app (Rust + React + TypeScript)
├── web/                  # nginx-image: nedladdningssida (site/) och CDN (cdn/)
├── infra/
│   ├── k8s/              # Kubernetes-manifest (api + fetcher, postgres, backup, web)
│   ├── monitoring/       # Helm-värden för Prometheus, Grafana, Loki, Alloy, dashboard + guide
│   ├── scripts/          # deploy.sh, restore.sh
│   └── tests/            # Python-tester av deploy- och restore-skripten
├── tests/
│   ├── e2e/              # Playwright: mock-Riot-server, config och specs/
│   └── load/             # k6-skript
├── .github/workflows/    # ci-cd.yml (test, e2e, build, deploy), desktop.yml (installationsfil)
└── README.md
```

---

## API

Bas-URL: `https://api.riftstats.se`. Alla svar är JSON.

| Metod | Path | Beskrivning |
|---|---|---|
| GET | `/health` | Liveness. Svarar 200 om processen lever. |
| GET | `/ready` | Readiness. Svarar 200 om databasen nås. |
| GET | `/v1/players/:region/:gameName/:tagLine` | Profil och rank. `200` om cachad, annars `202` med `jobId`. |
| POST | `/v1/players/:puuid/refresh` | Lägger ett uppdateringsjobb och svarar `202` med `jobId`. Max ett per spelare och 2 minuter, annars `429` med `Retry-After`. |
| GET | `/v1/players/:puuid/matches?limit=20` | Matchhistorik, nyaste först. `limit` 1–100, standard 20. |
| GET | `/v1/players/:puuid/champions?limit=5` | Aggregerad statistik per champion. `limit` 1–100, standard 5. |
| GET | `/v1/matches/:matchId` | Alla deltagare i en match. |
| GET | `/v1/jobs/:jobId` | Status: `pending`, `running`, `done`, `failed`. |

**Felformat**

```json
{ "error": { "code": "PLAYER_NOT_FOUND", "message": "Spelaren hittades inte" } }
```

Ett Riot ID som inte finns hos Riot ger ett jobb med status `failed` och felet `Riot ID hittades inte`. Fullständiga svarsformat finns i [`apps/api/API.md`](apps/api/API.md).

---

## Datamodell

Förenklad bild. Källan är SQL-filerna i [`apps/api/migrations/`](apps/api/migrations/), som körs automatiskt när API:t startar.

```sql
players (
  puuid          text primary key,
  game_name      text not null,
  tag_line       text not null,
  region         text not null,          -- t.ex. euw1
  profile_icon   int,
  summoner_level int,
  last_fetched   timestamptz,
  refresh_requested_at timestamptz       -- spärr: max en refresh per 2 minuter
);
create unique index on players (lower(game_name), lower(tag_line), region);

rank_entries (
  puuid       text references players,
  queue_type  text,                      -- RANKED_SOLO_5x5 / RANKED_FLEX_SR
  tier        text, rank text, lp int, wins int, losses int,
  primary key (puuid, queue_type)
);

rank_history (                           -- ny rad när rank eller LP ändras, används till LP-grafen
  id bigserial primary key,
  puuid text references players,
  queue_type text, tier text, rank text, lp int, wins int, losses int,
  recorded_at timestamptz default now()
);

matches (
  match_id     text primary key,         -- t.ex. EUW1_1234567890
  queue_id     int,
  game_start   timestamptz,
  duration_s   int,
  patch        text,
  raw          jsonb                     -- hela svaret från match-v5
);

match_participants (
  match_id     text references matches,
  puuid        text,
  champion_id  int,
  champion_name text,
  team_id      int,
  win          boolean,
  kills int, deaths int, assists int,
  cs int, gold int, damage int,
  items        int[],
  primary key (match_id, puuid)
);
create index on match_participants (puuid);

fetch_jobs (
  id          bigserial primary key,
  kind        text,                      -- lookup / refresh
  -- unika index stoppar dubbla aktiva jobb för samma Riot ID eller spelare
  payload     jsonb,
  status      text default 'pending',
  attempts    int default 0,
  error       text,
  created_at  timestamptz default now(),
  updated_at  timestamptz default now()
);
create index on fetch_jobs (status, created_at);
```

Matcher ändras aldrig efter att de spelats. De hämtas en gång och läses sedan alltid från databasen.

---

## Riot API-integration

All kommunikation med Riot sker i fetchern. API-podarna anropar aldrig Riot direkt.

**Endpoints som används**

| API | Endpoint | Routing |
|---|---|---|
| account-v1 | `/riot/account/v1/accounts/by-riot-id/{gameName}/{tagLine}` | regional (`europe`) |
| account-v1 | `/riot/account/v1/accounts/by-puuid/{puuid}` (vid refresh, fångar namnbyten) | regional |
| summoner-v4 | `/lol/summoner/v4/summoners/by-puuid/{puuid}` | platform (`euw1`) |
| league-v4 | `/lol/league/v4/entries/by-puuid/{puuid}` | platform |
| match-v5 | `/lol/match/v5/matches/by-puuid/{puuid}/ids` | regional |
| match-v5 | `/lol/match/v5/matches/{matchId}` | regional |

Routing-mappning: `euw1`/`eun1` → `europe`, `na1` → `americas`, `kr` → `asia`.

**Rate limiting**

Personal API key: 20 anrop per sekund och 100 anrop per 2 minuter, per region.

- Fetchern håller båda fönstren med lite marginal (18 / 90).
- Vid `429` läses headern `Retry-After` och fetchern väntar innan nästa anrop.
- Vid `5xx`, timeout eller nätverksfel görs omförsök med exponentiell backoff, max 3 gånger. Därefter markeras jobbet som `failed`.
- Bara match-ID:n som saknas i `matches` hämtas.
- En ny spelare med 20 matcher kostar ungefär 24 anrop.

**Statiska assets**

Champion-, item- och profilbilder hämtas av appen direkt från Riots Data Dragon. Det kräver ingen nyckel och belastar inte rate limiten. `cdn.riftstats.se` serverar installationsfilen och nedladdningssidans stilmall och logga.

---

## Tester

| Nivå | Verktyg | Vad testas |
|---|---|---|
| Unit (API) | Vitest | Endpoints via `app.inject()`, validering, felhantering, stats-beräkningar, routing-mappning. |
| Unit (desktop) | Vitest | Formatering och beräkningar i `src/format.ts`: KDA, CS/min, tid, winrate, Riot ID-parsning. |
| Unit (Riot-klient) | Vitest + mockad `fetch` | URL:er och routing, 429 med `Retry-After`, backoff vid 5xx, parsning av Riot-svar. |
| Integration (API) | `node:test` + riktig Postgres | Endpoints och migrationer mot en testdatabas (Postgres som service-container i CI). Fetcherns jobbflöde med en mockad Riot-klient: lagring, felhantering, refresh-spärr och rank-historik. |
| Deploy-skript | Python `unittest` | `infra/tests/`: att `deploy.sh` kontrollerar secrets och rullar tillbaka api och fetcher vid fel, och att `restore.sh` stoppar båda innan databasen skrivs över. |
| E2E | Playwright | Hela kedjan i en riktig webbläsare (Chromium): byggt React-gränssnitt → API → Postgres ← fetcher → mockad Riot. Se nedan. |
| Last | k6 | Används för VG-demon av autoscaling. Körs inte i pipelinen. |

Riot API anropas **aldrig** i testerna.

```bash
cd apps/api
npm test                  # unit
npm run build
TEST_DATABASE_URL=postgresql://riftstats:test@127.0.0.1:5432/riftstats_test npm run test:integration

cd apps/desktop && npm test
python3 -m unittest discover -s infra/tests -v
```

### E2E-tester

Ligger i `tests/e2e/`. Playwright startar fyra processer innan testerna körs:

| Process | Port | Vad |
|---|---|---|
| `mock-riot.mjs` | 4010 | Liten HTTP-server som svarar som Riots API, med data från `apps/api/test/fixtures/riot.json`. Riot ID:n som börjar på `Missing` ger 404. |
| API (`MODE=api`) | 3000 | Den byggda backenden (`dist/server.js`) mot Postgres. |
| Fetcher (`MODE=fetcher`) | 3001 | Samma image-kod, pekad mot mock-servern med `RIOT_API_BASE_URL`. |
| Frontend | 1420 | Produktionsbygget av desktop-appens React-gränssnitt (`vite build` + `vite preview`) med `VITE_USE_MOCK=false`. |

Bara Riot är mockat. API, fetcher, jobbkö och databas är de riktiga.

| Test | Kontrollerar |
|---|---|
| Ny spelare | Sök → API:t svarar 202 → appen visar "Fetching matches" och pollar jobbet → fetchern hämtar från (mock-)Riot och sparar → profil, rank (Gold II, 50 LP) och matchhistorik visas. |
| Cachad spelare | En andra sökning läses från databasen och gör inga nya anrop mot Riot. |
| Okänt Riot ID | Jobbet misslyckas och appen visar ett läsbart felmeddelande. |
| Ogiltigt Riot ID | Valideringen i sökfältet stoppar sökningen innan något anrop görs. |

Varje körning använder nya Riot ID:n, så testerna går att köra flera gånger mot samma databas.

```bash
# Postgres lokalt (valfri port)
docker run -d --rm --name riftstats-e2e-pg -e POSTGRES_USER=riftstats -e POSTGRES_PASSWORD=test   -e POSTGRES_DB=riftstats_e2e -p 127.0.0.1:55432:5432 postgres:17-alpine

(cd apps/api && npm ci && npm run build)
(cd apps/desktop && npm ci)
cd tests/e2e
npm ci
npx playwright install chromium
PGPORT=55432 npx playwright test
```

---

## CI/CD

GitHub Actions, `.github/workflows/ci-cd.yml`.

| Jobb | Körs | Gör |
|---|---|---|
| Test API | varje pull request och push | `npm ci`, typecheck, unit-tester, tester av deploy-/restore-skripten, integrationstester mot Postgres (service-container) |
| E2E (Playwright) | varje pull request och push | bygger API och frontend, startar Postgres (service-container), mock-Riot, API och fetcher och kör Playwright-testerna i Chromium. Kör även desktop-appens unit-tester. Vid fel laddas rapport och traces upp som artefakt. |
| Build and push image | push till `main`, när Test API **och** E2E är gröna | bygger Docker-imagen och pushar till GHCR med taggarna `<sha>` och `latest` |
| Deploy to k3s | push till `main` | `deploy.sh`: SSH till servern, `kubectl apply` av `api.yaml` (api, fetcher, HPA, PDB, ingress), `postgres.yaml` och `backup.yaml`, väntar på rollout för api och fetcher, kontrollerar `/ready`, rollback till föregående revision vid fel |
| Build and push web image / Deploy web and CDN | push till `main`, när Test API och E2E är gröna | bygger nginx-imagen med nedladdningssidan och senaste installationsfilen, rullar ut den, smoke test och rollback vid fel |
| Desktop release (`desktop.yml`) | push till `main` som ändrar `apps/desktop` | bygger Tauri-installationsfilen på Windows och publicerar den i releasen `desktop-latest` |

**Secrets i GitHub:** `SSH_HOST`, `SSH_PRIVATE_KEY` (en separat deploy-nyckel utan lösenord), `SSH_KNOWN_HOSTS`. Image-pushen använder den inbyggda `GITHUB_TOKEN`.

Branch protection på `main`: pull request krävs och testerna måste vara gröna.

---

## Infrastruktur

**VPS:** Contabo, 6 vCPU, 12 GB RAM, Ubuntu 24.04, en nod.

**DNS:** Cloudflare (DNS only). A-poster för `riftstats.se`, `api`, `cdn` och `grafana` pekar på VPS:ens IP. Domänen är registrerad hos Loopia.

**Säkerhet:** Inloggning endast med SSH-nyckel, root-inloggning avstängd, en egen användare per gruppmedlem. Brandvägg (ufw): bara 22, 80 och 443 öppna.

**Kluster (k3s)**

| Resurs | Namespace | Detalj |
|---|---|---|
| Ingress | kube-system | Traefik (ingår i k3s) |
| TLS | cert-manager | cert-manager + Let's Encrypt, ClusterIssuer `letsencrypt-prod` |
| `api` | riftstats | Deployment, 2–6 replikor via HPA |
| `fetcher` | riftstats | Deployment, 1 replika, strategy `Recreate` |
| `web` | riftstats | nginx med nedladdningssida och installationsfil på `riftstats.se` och `cdn.riftstats.se` |
| `postgres` | riftstats | StatefulSet, Postgres 17, 10 GB disk (local-path) |
| `pg-backup` | riftstats | CronJob, nattlig dump till R2 |
| Monitoring | monitoring | kube-prometheus-stack, Loki och Alloy via Helm |

**En nod, en avvägning:** Flera podar skyddar mot att en process kraschar och gör deploy utan downtime möjlig, men inte mot att servern går ner. Skyddet mot det är backuperna i R2, hos en annan leverantör, och att klustret kan sättas upp igen från manifesten i repot.

---

## Backups

- **När:** varje natt kl. 03:00 svensk tid, CronJob `pg-backup`.
- **Hur:** `pg_dump -Fc` (komprimerat) i en initContainer, sedan laddar aws-cli upp filen till Cloudflare R2 som `postgres/YYYY/MM/DD-HHMM.dump` (UTC).
- **Retention:** 14 dagar via en lifecycle-regel i bucketen `riftstats-backups`.
- **Övervakning:** Grafana visar när senaste backupen lyckades (`kube_cronjob_status_last_successful_time`).

**Kör en backup direkt**

```bash
kubectl create job --from=cronjob/pg-backup pg-backup-manual -n riftstats
kubectl logs -n riftstats -l job-name=pg-backup-manual -c upload -f
```

**Restore**

```bash
./infra/scripts/restore.sh                                  # listar backuperna i R2
./infra/scripts/restore.sh postgres/2026/11/03-0200.dump    # återställer en backup
```

Scriptet skalar ner API:t och fetchern, hämtar dumpen från R2, kör `pg_restore --clean` i en transaktion och skalar upp dem igen.

---

## Metrics och logging

**Grafana:** https://grafana.riftstats.se. Installation och felsökning beskrivs i [`infra/monitoring/README.md`](infra/monitoring/README.md).

**Metrics (Prometheus)**
- Kluster och server: CPU och minne per pod och nod, antal podar per deployment, HPA-status, omstarter (node-exporter och kube-state-metrics).
- Backup: tid sedan senaste lyckade körning.
- API: requests per sekund, svarstid (p95) och statuskoder räknas fram i Grafana från API:ts loggar i Loki (Fastifys `request completed`-rader). API:t har ingen egen `/metrics`-endpoint.

**Loggar (Loki)**
- Alloy läser stdout från alla podar och skickar till Loki, med etiketterna `namespace`, `pod`, `container` och `app`.
- API:t loggar JSON via Fastifys inbyggda logger (pino).

**Dashboard "Riftstats Overview"** (`infra/monitoring/dashboards/overview.json`)
1. Hälsa: API-podar redo, Postgres uppe, omstarter, senaste backup
2. Skalning och last: antal podar nu vs önskat (HPA), CPU och minne per pod, requests per sekund, svarstid p95, statuskoder per minut
3. Loggar: API-loggar
4. Fetcher: fetcher-podar redo och fetcher-loggar

---

## VG: skalning och deploy utan downtime

**Minst två instanser bakom load balancer**
`api` har minst 2 replikor. Traefik och Kubernetes-servicen fördelar trafiken mellan dem.

**Deploy utan downtime**
- `strategy: RollingUpdate`, `maxUnavailable: 0`, `maxSurge: 1`.
- Readiness probe på `/ready`. En pod får trafik först när den är redo.
- Fastify stänger ner graciöst vid SIGTERM: slutar ta emot nya anslutningar och avslutar pågående requests.
- `preStop: sleep 5` så att podden hinner tas bort från load balancern innan den stängs.
- PodDisruptionBudget med `minAvailable: 1`.

**Autoscaling**
- HPA: min 2, max 6 replikor, mål 50 % CPU.
- Låg CPU-request (`100m`) så att skalningen syns vid rimlig last.

**Demo**

```bash
# Terminal 1: kontinuerlig last
k6 run tests/load/spike.js

# Terminal 2: se skalningen
kubectl get hpa api -n riftstats -w

# Under lasten: merga en ändring och visa att k6 inte rapporterar några misslyckade requests
```

I Grafana syns antalet podar öka under last och minska efter några minuter. Felfrekvensen ligger kvar på 0 under deployen.

---

## Runbook: när något går fel

| Symptom | Första steg |
|---|---|
| API svarar inte | `kubectl get pods -n riftstats`, `kubectl logs -n riftstats deploy/api`, kolla Grafana. Ingress: `kubectl get ingress -n riftstats`. |
| Ny version är trasig | Pipelinen rullar tillbaka automatiskt. Manuellt: `kubectl -n riftstats rollout undo deployment/api`. Revertera committen och merga. |
| Podar i `ImagePullBackOff` | Kontrollera att paketet `riftstats-api` i GHCR är publikt och att taggen finns. |
| Deploy fastnar med "exceeded its progress deadline" | `kubectl -n riftstats rollout restart deployment/api` när orsaken är åtgärdad. |
| Många 429 från Riot | Fetchern backar av automatiskt. Kolla kölängden. Sänk takten via miljövariabler vid behov. |
| Riot-nyckeln fungerar inte | Byt secret: `kubectl create secret generic riot-api-key -n riftstats --from-literal=key=... --dry-run=client -o yaml \| kubectl apply -f -`, starta om fetchern. |
| Databasen är nere | `kubectl describe pod postgres-0 -n riftstats`, kolla disk med `df -h`. API:ts readiness faller och podarna tas ur rotation. |
| Data förstörd | Återställ från backup med `restore.sh`. |
| Backupen har inte körts | `kubectl get cronjob,jobs -n riftstats`, `kubectl logs -n riftstats job/<namn> -c upload`. Kontrollera secreten `r2-credentials`. |
| Certifikat har gått ut | `kubectl get certificate -A`, `kubectl describe certificate <namn> -n <namespace>`, kolla cert-manager-loggar. |
| Disken full | `df -h`, rensa gamla images med `sudo k3s crictl rmi --prune`, kolla retention i Prometheus och Loki. |
| Servern borta | Ny VPS, installera k3s och cert-manager, skapa secrets, kör pipelinen, återställ databasen från R2 med `restore.sh`. |

---

## Lokal utveckling

Krav: Node 22, Git och en Postgres-databas. För desktop-appen även Rust (rustup) och Microsoft C++ Build Tools.

**API och fetcher**

```bash
cd apps/api
npm install
cp .env.example .env     # fyll i PG* och, för fetchern, RIOT_API_KEY
npm test
npm run dev              # http://localhost:3000 (MODE=api)
MODE=fetcher PORT=3001 npm run dev   # i en andra terminal
```

Mer detaljer i [`apps/api/README.md`](apps/api/README.md). E2E-testerna beskrivs under [Tester](#tester).

**Desktop-app**

```bash
cd apps/desktop
npm install
npm run tauri dev        # öppnar appen med hot reload
npm run tauri build      # bygger installationsfilen
```

---

## Miljövariabler och secrets

**Miljövariabler**

| Variabel | Tjänst | Beskrivning |
|---|---|---|
| `PORT` | api, fetcher | Standard 3000 |
| `LOG_LEVEL` | api, fetcher | `info` i produktion |
| `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, `PGPASSWORD` | api, fetcher | Postgres-anslutning. Lösenordet kommer från secreten `postgres-credentials`. |
| `MODE` | api, fetcher | `api` eller `fetcher`, styr vilken roll processen har |
| `RIOT_API_KEY` | fetcher | Från secreten `riot-api-key` |
| `RIOT_RATE_PER_SEC` / `RIOT_RATE_PER_2MIN` | fetcher | Rate limit, standard 18 / 90 |
| `RIOT_API_BASE_URL` | fetcher | Endast e2e-tester: skickar Riot-anrop till mock-servern. Sätts aldrig i produktion. |
| `VITE_API_URL` | desktop (build) | `https://api.riftstats.se` |
| `VITE_USE_MOCK` | desktop (build) | `false` för riktig data, annars visas exempeldata |
| `VITE_ASSET_URL` | desktop (build) | Bildkälla, standard `https://ddragon.leagueoflegends.com` |

**Kubernetes-secrets** (skapas manuellt på servern, checkas aldrig in)

| Secret | Namespace | Innehåll |
|---|---|---|
| `postgres-credentials` | riftstats | `password` |
| `r2-credentials` | riftstats | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `S3_ENDPOINT`, `S3_BUCKET` |
| `riot-api-key` | riftstats | `key` |
| `grafana-admin` | monitoring | `admin-user`, `admin-password` |

---

## Grupp

| Namn | Huvudansvar |
|---|---|
| Firat (`arok201001`) | k3s-uppsättningen (API-deployment, ingress med TLS, HPA, PodDisruptionBudget), CI/CD-pipeline, Postgres och backups, API-grund, desktop-app, e2e-tester |
| Mehdi | Riot-integration och fetcher (inklusive fetcherns deployment i k3s), match- och champion-endpoints, monitoring-dashboard, deploy- och restore-skript |
| Alexander (`vyasso`) | Nedladdningssida och CDN (nginx och `web`-deployment i k3s), release-workflow för desktop-appen, lasttester med k6 |

Alla i gruppen ska kunna förklara hela lösningen.

---

*RiftStats är inte kopplat till eller godkänt av Riot Games.*
