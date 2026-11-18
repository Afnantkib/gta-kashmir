import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

const DATA_DIR = path.resolve(process.cwd(), 'server_data');
const DB_PATH = path.resolve(DATA_DIR, 'kashmir.sqlite');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 3000;
  CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    cash INTEGER NOT NULL,
    xp INTEGER NOT NULL,
    level INTEGER NOT NULL,
    selected_vehicle TEXT NOT NULL,
    unlocked_vehicles TEXT NOT NULL,
    completed_missions TEXT NOT NULL,
    best_race_times TEXT NOT NULL,
    battle_wins INTEGER NOT NULL DEFAULT 0,
    battle_matches INTEGER NOT NULL DEFAULT 0,
    battle_kills INTEGER NOT NULL DEFAULT 0,
    battle_damage INTEGER NOT NULL DEFAULT 0,
    weapon_usage TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    last_active_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS reward_claims (
    claim_key TEXT PRIMARY KEY,
    claimed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS advertisements (
    id TEXT PRIMARY KEY,
    brand TEXT NOT NULL,
    headline TEXT NOT NULL,
    details TEXT NOT NULL,
    offer TEXT NOT NULL,
    category TEXT NOT NULL,
    posted_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    manage_token TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS advertisements_owner ON advertisements(owner_id);
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS visitors (
    ip TEXT PRIMARY KEY,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    access_count INTEGER NOT NULL DEFAULT 0,
    play_count INTEGER NOT NULL DEFAULT 0,
    last_name TEXT NOT NULL DEFAULT '',
    last_player_id TEXT NOT NULL DEFAULT '',
    last_event TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS visit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    player_id TEXT NOT NULL DEFAULT '',
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS visit_events_ip ON visit_events(ip, kind, id);
`);

function metaGet(key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return typeof row?.value === 'string' ? row.value : undefined;
}

function metaSet(key: string, value: string) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

function readJson(file: string): unknown {
  const full = path.resolve(DATA_DIR, file);
  if (!fs.existsSync(full)) return undefined;
  return JSON.parse(fs.readFileSync(full, 'utf-8'));
}

function migrateJsonOnce() {
  if (metaGet('json_import')) return;

  const insertPlayer = db.prepare(`
    INSERT OR IGNORE INTO players (
      id, name, cash, xp, level, selected_vehicle, unlocked_vehicles, completed_missions,
      best_race_times, battle_wins, battle_matches, battle_kills, battle_damage, weapon_usage,
      created_at, last_active_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertClaim = db.prepare('INSERT OR IGNORE INTO reward_claims (claim_key, claimed_at) VALUES (?, ?)');
  const insertAd = db.prepare(`
    INSERT OR IGNORE INTO advertisements (
      id, brand, headline, details, offer, category, posted_by, created_at, owner_id, manage_token
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const now = new Date().toISOString();
  let players = 0;
  let claims = 0;
  let ads = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    const profiles = readJson('players.json');
    if (profiles && typeof profiles === 'object' && !Array.isArray(profiles)) {
      for (const [key, value] of Object.entries(profiles as Record<string, unknown>)) {
        const id = String(key || '').slice(0, 64);
        if (!id || !value || typeof value !== 'object') continue;
        const profile = value as Record<string, unknown>;
        const stats = (profile.battleStats && typeof profile.battleStats === 'object'
          ? profile.battleStats
          : {}) as Record<string, unknown>;
        const vehicles = ['auto', 'taxi', 'police', 'bike'];
        insertPlayer.run(
          id,
          String(profile.name || `Driver_${id.slice(0, 4)}`).slice(0, 24),
          Number(profile.cash) || 0,
          Number(profile.xp) || 0,
          Number(profile.level) || 1,
          ['auto', 'taxi', 'police', 'bike'].includes(String(profile.selectedVehicle)) ? String(profile.selectedVehicle) : 'auto',
          JSON.stringify(Array.isArray(profile.unlockedVehicles) ? profile.unlockedVehicles : vehicles),
          JSON.stringify(Array.isArray(profile.completedMissions) ? profile.completedMissions : []),
          JSON.stringify(profile.bestRaceTimes && typeof profile.bestRaceTimes === 'object' ? profile.bestRaceTimes : {}),
          Number(stats.wins) || 0,
          Number(stats.matchesPlayed) || 0,
          Number(stats.kills) || 0,
          Number(stats.damageDealt) || 0,
          JSON.stringify(stats.weaponUsage && typeof stats.weaponUsage === 'object' ? stats.weaponUsage : {}),
          typeof profile.createdAt === 'string' ? profile.createdAt : now,
          typeof profile.lastActiveAt === 'string' ? profile.lastActiveAt : now
        );
        players += 1;
      }
    }

    const nonces = readJson('audit_ledger.json');
    if (Array.isArray(nonces)) {
      for (const nonce of nonces) {
        const key = String(nonce || '').slice(0, 200);
        if (!key) continue;
        insertClaim.run(key, now);
        claims += 1;
      }
    }

    const rawAds = readJson('advertisements.json');
    const rows = Array.isArray(rawAds) ? rawAds : (rawAds && typeof rawAds === 'object' ? (rawAds as { ads?: unknown }).ads : []);
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const ad = row as Record<string, unknown>;
        const id = String(ad.id || '');
        if (!id || id.startsWith('seed_') || ad.featured) continue;
        if (!ad.brand || !ad.headline || !ad.category) continue;
        insertAd.run(
          id,
          String(ad.brand),
          String(ad.headline),
          String(ad.details || ''),
          String(ad.offer || ''),
          String(ad.category),
          String(ad.postedBy || 'Driver'),
          typeof ad.createdAt === 'string' ? ad.createdAt : now,
          String(ad.ownerId || '').slice(0, 64),
          String(ad.manageToken || '')
        );
        ads += 1;
      }
    }

    metaSet('json_import', now);
    db.exec('COMMIT');
    console.log(`[BtA Kashmir] SQLite ready. Imported ${players} drivers, ${claims} reward claims, ${ads} advertisements.`);
  } catch (err) {
    db.exec('ROLLBACK');
    console.error('[BtA Kashmir] SQLite import failed:', err);
    throw err;
  }
}

migrateJsonOnce();

export function transaction(run: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try {
    run();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
