import { db } from './db.ts';

const ACCESS_REPEAT_MS = 60_000;
const PLAY_REPEAT_MS = 30_000;

const selectVisitor = db.prepare(
  'SELECT first_seen FROM visitors WHERE ip = ?'
);
const upsertVisitor = db.prepare(`
  INSERT INTO visitors (
    ip, first_seen, last_seen, access_count, play_count, last_name, last_player_id, last_event
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(ip) DO UPDATE SET
    last_seen = excluded.last_seen,
    access_count = visitors.access_count + excluded.access_count,
    play_count = visitors.play_count + excluded.play_count,
    last_name = CASE WHEN excluded.last_name != '' THEN excluded.last_name ELSE visitors.last_name END,
    last_player_id = CASE WHEN excluded.last_player_id != '' THEN excluded.last_player_id ELSE visitors.last_player_id END,
    last_event = excluded.last_event
`);
const lastEvent = db.prepare(
  'SELECT at, player_id FROM visit_events WHERE ip = ? AND kind = ? ORDER BY id DESC LIMIT 1'
);
const insertEvent = db.prepare(
  'INSERT INTO visit_events (ip, kind, name, player_id, at) VALUES (?, ?, ?, ?, ?)'
);

function normalizeIp(ip: string) {
  let value = String(ip || '').trim().slice(0, 64);
  if (value.startsWith('::ffff:')) value = value.slice(7);
  return value;
}

function cleanLabel(value: unknown) {
  return String(value || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 24);
}

export function recordVisit(input: {
  ip: string;
  kind: 'access' | 'play';
  name?: string;
  playerId?: string;
}) {
  const ip = normalizeIp(input.ip);
  if (!ip || ip === 'unknown') return;

  const now = new Date();
  const at = now.toISOString();
  const name = cleanLabel(input.name);
  const playerId = String(input.playerId || '').slice(0, 64);
  const gap = input.kind === 'play' ? PLAY_REPEAT_MS : ACCESS_REPEAT_MS;

  try {
    const previous = lastEvent.get(ip, input.kind) as { at?: string; player_id?: string } | undefined;
    const previousAt = previous?.at ? Date.parse(previous.at) : 0;
    const samePlayer = input.kind !== 'play' || !playerId || previous?.player_id === playerId;
    const repeat = Number.isFinite(previousAt) && now.getTime() - previousAt < gap && samePlayer;
    const count = repeat ? 0 : 1;
    const existing = selectVisitor.get(ip) as { first_seen?: string } | undefined;

    db.exec('BEGIN IMMEDIATE');
    try {
      upsertVisitor.run(
        ip,
        existing?.first_seen || at,
        at,
        input.kind === 'access' ? count : 0,
        input.kind === 'play' ? count : 0,
        name,
        playerId,
        input.kind
      );
      if (!repeat) insertEvent.run(ip, input.kind, name, playerId, at);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } catch (err) {
    console.error('[BtA Kashmir] Could not record visit:', err);
  }
}
