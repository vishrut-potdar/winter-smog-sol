/**
 * Persistence adapter for Saans.
 * Uses Node.js built-in `node:sqlite` when available and writable,
 * and falls back gracefully to an in-memory (with optional JSON file) store
 * on serverless runtimes without `node:sqlite`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

const require = createRequire(import.meta.url);

function createSqliteStore(database) {
  const { DatabaseSync } = require('node:sqlite');
  if (database !== ':memory:') {
    mkdirSync(dirname(database), { recursive: true });
  }
  const db = new DatabaseSync(database);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      settings TEXT NOT NULL,
      checklist TEXT NOT NULL DEFAULT '{}',
      pledges TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS trips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      created TEXT NOT NULL,
      details TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trips_session ON trips (session, id DESC);
  `);

  const stmt = {
    getProfile: db.prepare('SELECT settings, checklist, pledges FROM profiles WHERE id = ?'),
    insertProfile: db.prepare(
      'INSERT INTO profiles (id, settings, checklist, pledges) VALUES (?, ?, ?, ?)'
    ),
    updateSettings: db.prepare('UPDATE profiles SET settings = ? WHERE id = ?'),
    updateChecklist: db.prepare('UPDATE profiles SET checklist = ? WHERE id = ?'),
    updatePledges: db.prepare('UPDATE profiles SET pledges = ? WHERE id = ?'),
    addTrip: db.prepare('INSERT INTO trips (session, created, details) VALUES (?, ?, ?)'),
    listTrips: db.prepare(
      'SELECT id, created, details FROM trips WHERE session = ? ORDER BY id DESC LIMIT 25'
    ),
    tripStatsAgg: db.prepare(`
      SELECT
        COUNT(*) AS count,
        COALESCE(SUM(CAST(json_extract(details, '$.delta') AS REAL)), 0) AS totalAvoidedKg,
        COALESCE(SUM(CAST(json_extract(details, '$.km') AS REAL)), 0) AS totalKm
      FROM trips
      WHERE session = ?
    `),
    deleteTripById: db.prepare('DELETE FROM trips WHERE id = ? AND session = ?'),
    clearTrips: db.prepare('DELETE FROM trips WHERE session = ?')
  };

  return {
    kind: 'sqlite',
    getProfile: id => stmt.getProfile.get(id),
    insertProfile: (id, settings, checklist, pledges) =>
      stmt.insertProfile.run(id, settings, checklist, pledges),
    updateSettings: (settings, id) => stmt.updateSettings.run(settings, id),
    updateChecklist: (checklist, id) => stmt.updateChecklist.run(checklist, id),
    updatePledges: (pledges, id) => stmt.updatePledges.run(pledges, id),
    addTrip: (session, created, details) => stmt.addTrip.run(session, created, details),
    listTrips: session => stmt.listTrips.all(session),
    tripStatsAgg: session => stmt.tripStatsAgg.get(session),
    deleteTripById: (id, session) => stmt.deleteTripById.run(id, session),
    clearTrips: session => stmt.clearTrips.run(session),
    close: () => db.close()
  };
}

function createMemoryStore(jsonFile = null) {
  let state = { profiles: {}, trips: [], nextTripId: 1 };

  if (jsonFile) {
    try {
      if (existsSync(jsonFile)) {
        const parsed = JSON.parse(readFileSync(jsonFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.profiles && Array.isArray(parsed.trips)) {
          state = parsed;
        }
      }
    } catch {
      // Ignore corrupt or inaccessible cache file
    }
  }

  const persist = () => {
    if (!jsonFile) return;
    try {
      mkdirSync(dirname(jsonFile), { recursive: true });
      writeFileSync(jsonFile, JSON.stringify(state));
    } catch {
      // Serverless /tmp best-effort persistence
    }
  };

  return {
    kind: 'memory',
    getProfile: id => state.profiles[id] || undefined,
    insertProfile: (id, settings, checklist, pledges) => {
      state.profiles[id] = { settings, checklist, pledges };
      persist();
    },
    updateSettings: (settings, id) => {
      if (state.profiles[id]) state.profiles[id].settings = settings;
      persist();
    },
    updateChecklist: (checklist, id) => {
      if (state.profiles[id]) state.profiles[id].checklist = checklist;
      persist();
    },
    updatePledges: (pledges, id) => {
      if (state.profiles[id]) state.profiles[id].pledges = pledges;
      persist();
    },
    addTrip: (session, created, details) => {
      const id = state.nextTripId++;
      state.trips.push({ id, session, created, details });
      persist();
      return { lastInsertRowid: id };
    },
    listTrips: session =>
      state.trips
        .filter(t => t.session === session)
        .slice(-25)
        .reverse()
        .map(({ id, created, details }) => ({ id, created, details })),
    tripStatsAgg: session => {
      const matching = state.trips.filter(t => t.session === session);
      let totalAvoidedKg = 0;
      let totalKm = 0;
      for (const row of matching) {
        const d = JSON.parse(row.details);
        totalAvoidedKg += Number(d.delta) || 0;
        totalKm += Number(d.km) || 0;
      }
      return { count: matching.length, totalAvoidedKg, totalKm };
    },
    deleteTripById: (id, session) => {
      const idx = state.trips.findIndex(t => t.id === id && t.session === session);
      if (idx === -1) return { changes: 0 };
      state.trips.splice(idx, 1);
      persist();
      return { changes: 1 };
    },
    clearTrips: session => {
      state.trips = state.trips.filter(t => t.session !== session);
      persist();
    },
    close: () => {}
  };
}

export function createStore(database = ':memory:', { forceMemory = false } = {}) {
  if (!forceMemory) {
    try {
      return createSqliteStore(database);
    } catch {
      // Fall back when node:sqlite is unavailable or filesystem is read-only
    }
  }
  const fallbackFile = database && database !== ':memory:' ? database + '.json' : null;
  return createMemoryStore(fallbackFile);
}
