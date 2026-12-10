import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { createTandemRouter } from "../routes/tandem.js";

test("Tandem today follows the millisecond cursor and scores completed rated Duos by team placement", async (t) => {
  const now = new Date("2026-12-10T22:00:00Z");
  const start = now.getTime() - 3_600_000;
  const player = { uuid: "player-id", name: "Runner" };
  const match = (startsAt, placements, change, overrides = {}) => ({
    startsAt,
    rated: true,
    mode: "DUOS",
    status: "ENDED",
    players: [
      { user: player, team: 1, placement: placements[0], change },
      { user: { uuid: "partner-id" }, team: 1, placement: placements[0] },
      { user: { uuid: "opponent-id" }, team: 2, placement: placements[1] },
    ],
    ...overrides,
  });
  const firstPage = [
    match(start + 100, [1, 2], 25),
    match(start + 99, [2, 1], -9),
    ...Array.from({ length: 48 }, (_, index) => match(start + 98 - index, [2, 1], -9, { status: "CANCELLED" })),
  ];
  const secondPage = [
    match(start + 3, [1, 2], 15, { rated: false }),
    match(start + 2, [1, 2], 15, { mode: "TRIOS" }),
    match(start, [1, 1]),
    match(start - 1, [1, 2], 25),
  ];

  const urls = [];
  const app = express();
  app.use("/api/tandem", createTandemRouter({
    now: () => now,
    fetchImpl: async (url) => {
      urls.push(new URL(url));
      const data = [player, firstPage, secondPage][urls.length - 1];
      return new Response(JSON.stringify({ status: "success", data }));
    },
  }));
  const server = app.listen(0);
  t.after(() => server.close());

  const response = await fetch(`http://localhost:${server.address().port}/api/tandem?username=runner&timeframe=1+hour`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    username: "Runner",
    startTime: new Date(start).toISOString(),
    wonMatchesCount: 1,
    lossMatchesCount: 1,
    drawCount: 1,
    totalPointsChange: 16,
    totalMatchesCount: 3,
  });
  assert.equal(urls[0].pathname, "/users/runner");
  assert.equal(urls[1].pathname, "/users/player-id/matches");
  assert.equal(urls[1].searchParams.get("type"), "rated");
  assert.equal(urls[2].searchParams.get("before"), String(firstPage.at(-1).startsAt));
  assert.equal(urls.length, 3);
});
