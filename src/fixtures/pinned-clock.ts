// Test fixture, imported for its effect: pins Date to one day after the
// vendored price snapshot was fetched. Prices older than DEFAULT_FRESHNESS read
// as stale, so on the real clock any test that needs fresh prices starts to
// fail a month after the snapshot was last refreshed.
import { mock } from "node:test";
import { loadSnapshot } from "../catalog/snapshot.ts";

mock.timers.enable({ apis: ["Date"], now: Date.parse(loadSnapshot().source.fetchedAt) + 24 * 60 * 60 * 1000 });
