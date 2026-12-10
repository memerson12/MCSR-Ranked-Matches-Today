import express from "express";
import fetch from "node-fetch";
import { getRequestContext, recordUpstreamRequest } from "../utils/metrics.js";
import { parseUptime } from "../utils/uptime.js";

const API_BASE = "https://api.mcsrtandem.com";
const MATCH_PAGE_SIZE = 50;
const MAX_MATCH_PAGES = 20;
const DEFAULT_LEADERBOARD_COUNT = 3;

export function createTandemRouter({ fetchImpl = fetch, now = () => new Date() } = {}) {
  const router = express.Router();

  async function fetchData(path, operation, signal, { allowMissing = false } = {}) {
    const response = await recordUpstreamRequest(
      { upstream: "mcsrtandem", operation },
      () => fetchImpl(`${API_BASE}${path}`, { signal }),
    );
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new Error(`Tandem ${operation} returned ${response.status}`);

    const payload = await response.json();
    if (payload?.status !== "success" || payload.data == null) {
      throw new Error(`Invalid Tandem ${operation} response`);
    }
    return payload.data;
  }

  router.get("/", async (req, res) => {
    const username = typeof req.query.username === "string" ? req.query.username.trim() : "";
    const { timeframe } = req.query;
    if (!username) return res.status(400).json({ error: "Username is required" });
    if (timeframe === "[Error: Stream is offline.]") {
      return res.status(400).json({ error: "Stream is offline." });
    }
    const endDate = now();
    const startDate = parseUptime(timeframe, endDate);
    if (!startDate) {
      return res.status(400).json({ error: "Enter a stream uptime such as '1 hour and 5 minutes'." });
    }

    const context = getRequestContext(res);
    const signal = requestSignal(context);
    try {
      context?.setStage("fetch_user");
      const player = await fetchData(`/users/${encodeURIComponent(username)}`, "fetch_user", signal, { allowMissing: true });
      if (!player) return res.status(404).json({ error: `No Tandem player found for ${username}` });
      if (!player.uuid || !player.name) throw new Error("Invalid Tandem player data");

      context?.setStage("fetch_matches");
      const stats = await fetchMatchStats(player.uuid, startDate, endDate, signal, fetchData);
      context?.setStage("response_write");
      res.json({ username: player.name, startTime: startDate.toISOString(), ...stats });
    } catch (error) {
      sendUpstreamError(res, context, error, "Failed to fetch Tandem match data");
    }
  });

  router.get("/leaderboard", async (req, res) => {
    const top = req.query.top ?? String(DEFAULT_LEADERBOARD_COUNT);
    if (typeof top !== "string" || !/^\d+$/.test(top) || Number(top) < 1 || Number(top) > 100) {
      return res.status(400).json({ error: "top must be an integer from 1 to 100" });
    }

    const context = getRequestContext(res);
    try {
      context?.setStage("fetch_leaderboard");
      const query = new URLSearchParams({ count: String(Number(top)) });
      const players = await fetchData(`/leaderboard?${query}`, "fetch_leaderboard", requestSignal(context));
      if (!Array.isArray(players)) throw new Error("Invalid Tandem leaderboard data");

      const standings = players.slice(0, Number(top)).map(({ name, duos }) => {
        if (!name || !Number.isInteger(duos?.place) || !duos.tier) {
          throw new Error("Invalid Tandem leaderboard player");
        }
        return {
          rank: duos.place,
          username: name,
          tier: duos.tier,
          division: duos.division ?? null,
          progress: duos.progress ?? null,
        };
      });
      context?.setStage("response_write");
      res.json(standings);
    } catch (error) {
      sendUpstreamError(res, context, error, "Failed to fetch Tandem leaderboard");
    }
  });

  return router;
}

async function fetchMatchStats(uuid, startDate, endDate, signal, fetchData) {
  const stats = { wonMatchesCount: 0, lossMatchesCount: 0, drawCount: 0, totalPointsChange: 0 };
  const start = startDate.getTime();
  let before = endDate.getTime() + 1;

  for (let page = 0; page < MAX_MATCH_PAGES; page++) {
    const query = new URLSearchParams({ type: "rated", before: String(before), count: String(MATCH_PAGE_SIZE) });
    const matches = await fetchData(`/users/${encodeURIComponent(uuid)}/matches?${query}`, "fetch_matches", signal);
    if (!Array.isArray(matches)) throw new Error("Invalid Tandem match data");

    for (const match of matches) {
      if (!Number.isSafeInteger(match.startsAt) || match.startsAt >= before) {
        throw new Error("Invalid Tandem match timestamp or pagination cursor");
      }
      if (match.startsAt < start || match.mode !== "DUOS" || !match.rated || match.status !== "ENDED") continue;

      const player = match.players?.find(({ user }) => user?.uuid === uuid);
      const opponent = match.players?.find(({ team }) => team !== player?.team);
      if (!Number.isInteger(player?.placement) || !Number.isInteger(opponent?.placement)) {
        throw new Error("Missing Tandem match placement");
      }

      if (player.placement === opponent.placement) stats.drawCount++;
      else if (player.placement < opponent.placement) stats.wonMatchesCount++;
      else stats.lossMatchesCount++;
      stats.totalPointsChange += player.change ?? 0;
    }

    if (matches.length < MATCH_PAGE_SIZE) break;
    before = Math.min(...matches.map(({ startsAt }) => startsAt));
    if (before < start) break;
    if (page === MAX_MATCH_PAGES - 1) throw new Error("Tandem match history exceeded the page limit");
  }

  return {
    ...stats,
    totalMatchesCount: stats.wonMatchesCount + stats.lossMatchesCount + stats.drawCount,
  };
}

function requestSignal(context) {
  const timeout = AbortSignal.timeout(15_000);
  return context?.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
}

function sendUpstreamError(res, context, error, message) {
  if (context?.signal.aborted) return;
  context?.log("error", "tandem_request_failed", { error: error.message });
  res.status(502).json({ error: message });
}

export default createTandemRouter();
