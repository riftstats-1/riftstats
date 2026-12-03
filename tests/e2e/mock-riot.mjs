// Mock Riot API for the e2e tests. The fetcher is pointed here with RIOT_API_BASE_URL,
// so the real Riot API is never called. Requests arrive as /<routing host>/<Riot path>,
// e.g. /europe/riot/account/v1/accounts/by-riot-id/Name/TAG.
//
// Every Riot ID gets its own PUUID and match ID, so the tests can use a fresh player per run
// and still pass against a database that already holds data from earlier runs.
// Riot IDs whose name starts with "Missing" answer 404, like an account that does not exist.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const fixture = JSON.parse(
  readFileSync(new URL("../../apps/api/test/fixtures/riot.json", import.meta.url), "utf8"),
);
const port = Number(process.env.MOCK_RIOT_PORT ?? 4010);
const runId = Date.now();

/** puuid -> { account, matchId } */
const players = new Map();
/** puuid -> number of Riot requests made for that player */
const calls = new Map();

function playerFor(gameName, tagLine) {
  const puuid = `e2e-${gameName}-${tagLine}`.toLowerCase();
  if (!players.has(puuid)) {
    players.set(puuid, {
      account: { puuid, gameName, tagLine },
      matchId: `EUW1_${runId}${players.size}`,
    });
  }
  return players.get(puuid);
}

function count(puuid) {
  calls.set(puuid, (calls.get(puuid) ?? 0) + 1);
}

function matchFor(player) {
  const match = structuredClone(fixture.match);
  match.metadata = { matchId: player.matchId, participants: [player.account.puuid] };
  match.info.gameStartTimestamp = Date.now() - 60 * 60 * 1000;
  match.info.participants[0].puuid = player.account.puuid;
  return match;
}

const routes = [
  [/^\/(europe|americas|asia)\/riot\/account\/v1\/accounts\/by-riot-id\/([^/]+)\/([^/]+)$/, (m) => {
    const gameName = decodeURIComponent(m[2]);
    const tagLine = decodeURIComponent(m[3]);
    if (gameName.startsWith("Missing")) return undefined;
    const player = playerFor(gameName, tagLine);
    count(player.account.puuid);
    return player.account;
  }],
  [/^\/(europe|americas|asia)\/riot\/account\/v1\/accounts\/by-puuid\/([^/]+)$/, (m, p) => p?.account],
  [/^\/(euw1|eun1|na1|kr)\/lol\/summoner\/v4\/summoners\/by-puuid\/([^/]+)$/, (m, p) =>
    p && { ...fixture.summoner, puuid: p.account.puuid }],
  [/^\/(euw1|eun1|na1|kr)\/lol\/league\/v4\/entries\/by-puuid\/([^/]+)$/, (m, p) =>
    p && fixture.leagueEntries],
  [/^\/(europe|americas|asia)\/lol\/match\/v5\/matches\/by-puuid\/([^/]+)\/ids$/, (m, p) =>
    p && [p.matchId]],
  [/^\/(europe|americas|asia)\/lol\/match\/v5\/matches\/([^/]+)$/, (m) => {
    const player = [...players.values()].find((p) => p.matchId === decodeURIComponent(m[2]));
    return player && matchFor(player);
  }],
];

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

  if (url.pathname === "/health") return send(res, 200, { status: "ok" });
  // Test helper: how many times the fetcher has called "Riot" for a player.
  if (url.pathname === "/__calls") {
    return send(res, 200, { calls: calls.get(url.searchParams.get("puuid") ?? "") ?? 0 });
  }

  if (!req.headers["x-riot-token"]) {
    return send(res, 401, { status: { status_code: 401, message: "Unauthorized" } });
  }

  for (const [pattern, handler] of routes) {
    const m = url.pathname.match(pattern);
    if (!m) continue;
    const player = players.get(decodeURIComponent(m[2]));
    if (player && !pattern.source.includes("by-riot-id")) count(player.account.puuid);
    const body = handler(m, player);
    return body === undefined
      ? send(res, 404, { status: { status_code: 404, message: "Data not found" } })
      : send(res, 200, body);
  }
  return send(res, 404, { status: { status_code: 404, message: "Unknown endpoint" } });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Mock Riot API listening on http://127.0.0.1:${port}`);
});
