// Port of ReplayExchange.cs: after a match each player uploads their own recording (a small gzip
// JSON "track"); the others download it.
// Room matches (2-8 players), keyed by match:
//   PUT /api/replays?match=M&player=A              body: A's track of match M (first upload wins)
//   GET /api/replays?match=M&player=A              A's track of match M, or 404
// Older clients, keyed by (uploader, opponent, level hash):
//   PUT /api/replays?player=A&opponent=B&level=H   body: A's track
//   GET /api/replays?player=A&opponent=B&level=H   A's latest track vs B on H, or 404
// Stored in R2 under replays/ (the bucket's lifecycle rule deletes them after a day; reads older
// than TTL_MS are treated as missing, like the old in-memory 30 minute expiry).

import type { Env } from "./env";

export const TTL_MS = 30 * 60_000;
export const MaxTrackBytes = 4 * 1024 * 1024;

const IdRe = /^[A-Za-z0-9-]{1,64}$/;
const HashRe = /^[0-9a-f]{64}$/;

export function replayKey(player: string | null, opponent: string | null, level: string | null): string | null {
  const lvl = level?.trim().toLowerCase() ?? null;
  if (player === null || opponent === null || lvl === null) return null;
  if (!IdRe.test(player) || !IdRe.test(opponent) || !HashRe.test(lvl)) return null;
  return `replays/${player}/${opponent}/${lvl}.gz`;
}

/** Key of a player's track in a room match (match ids are the server's 32 hex characters). */
export function matchReplayKey(match: string | null, player: string | null): string | null {
  if (match === null || player === null) return null;
  if (!IdRe.test(match) || !IdRe.test(player)) return null;
  return `replays/match/${match}/${player}.gz`;
}

/** The key a request names: by match when it has a match parameter, else by (player, opponent, level). */
function keyOf(url: URL): { key: string | null; byMatch: boolean } {
  const q = url.searchParams;
  if (q.has("match")) return { key: matchReplayKey(q.get("match"), q.get("player")), byMatch: true };
  return { key: replayKey(q.get("player"), q.get("opponent"), q.get("level")), byMatch: false };
}

const bad = () => new Response("Invalid match, player, opponent or level.", { status: 400 });

export async function putReplay(url: URL, request: Request, env: Env): Promise<Response> {
  const { key, byMatch } = keyOf(url);
  if (!key) return bad();
  const announced = Number(request.headers.get("Content-Length") ?? "0");
  if (announced > MaxTrackBytes) return new Response(null, { status: 413 });
  const data = new Uint8Array(await request.arrayBuffer());
  if (data.length > MaxTrackBytes) return new Response(null, { status: 413 });
  if (data.length < 2 || data[0] !== 0x1f || data[1] !== 0x8b) return new Response("Expected a gzip replay track.", { status: 400 });
  // Match ids and player ids are public (recent matches), so a match track can't be replaced once
  // uploaded: the first upload is the player's own, sent when their song ends.
  if (byMatch && (await env.BUCKET.head(key))) return new Response("Already uploaded.", { status: 409 });
  await env.BUCKET.put(key, data, { httpMetadata: { contentType: "application/gzip" } });
  return new Response(null, { status: 200 });
}

export async function getReplay(url: URL, env: Env): Promise<Response> {
  const { key } = keyOf(url);
  if (!key) return bad();
  const obj = await env.BUCKET.get(key);
  if (!obj || Date.now() - obj.uploaded.getTime() > TTL_MS) return new Response(null, { status: 404 });
  return new Response(obj.body, { headers: { "Content-Type": "application/gzip" } });
}
