import { db, transaction } from './db.ts';

export interface PlayerProfile {
  id: string;
  name: string;
  cash: number;
  xp: number;
  level: number;
  selectedVehicle: 'auto' | 'taxi' | 'police' | 'bike';
  unlockedVehicles: string[];
  completedMissions: string[];
  bestRaceTimes: Record<string, number>;
  battleStats?: {
    wins: number;
    matchesPlayed: number;
    kills: number;
    damageDealt: number;
    weaponUsage: Record<string, number>;
  };
  createdAt: string;
  lastActiveAt: string;
}

type VehicleId = PlayerProfile['selectedVehicle'];
const VEHICLES: VehicleId[] = ['auto', 'taxi', 'police', 'bike'];

type PlayerRow = {
  id: string;
  name: string;
  cash: number;
  xp: number;
  level: number;
  selected_vehicle: string;
  unlocked_vehicles: string;
  completed_missions: string;
  best_race_times: string;
  battle_wins: number;
  battle_matches: number;
  battle_kills: number;
  battle_damage: number;
  weapon_usage: string;
  created_at: string;
  last_active_at: string;
};

const selectPlayer = db.prepare('SELECT * FROM players WHERE id = ?');
const insertPlayer = db.prepare(`
  INSERT INTO players (
    id, name, cash, xp, level, selected_vehicle, unlocked_vehicles, completed_missions,
    best_race_times, battle_wins, battle_matches, battle_kills, battle_damage, weapon_usage,
    created_at, last_active_at
  ) VALUES (?, ?, ?, ?, ?, 'auto', ?, '[]', '{}', 0, 0, 0, 0, '{}', ?, ?)
`);
const touchPlayer = db.prepare('UPDATE players SET name = ?, last_active_at = ? WHERE id = ?');
const saveProgress = db.prepare(`
  UPDATE players SET
    cash = ?, xp = ?, level = ?, completed_missions = ?, best_race_times = ?,
    battle_wins = ?, battle_matches = ?, battle_kills = ?, battle_damage = ?, last_active_at = ?
  WHERE id = ?
`);
const saveVehicle = db.prepare('UPDATE players SET cash = ?, unlocked_vehicles = ?, selected_vehicle = ?, last_active_at = ? WHERE id = ?');
const findClaim = db.prepare('SELECT claim_key FROM reward_claims WHERE claim_key = ?');
const insertClaim = db.prepare('INSERT INTO reward_claims (claim_key, claimed_at) VALUES (?, ?)');

function asVehicle(value: string): VehicleId {
  return VEHICLES.includes(value as VehicleId) ? (value as VehicleId) : 'auto';
}

function jsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(item => String(item)) : [];
  } catch {
    return [];
  }
}

function jsonRecord(raw: string): Record<string, number> {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) out[key] = Number(value) || 0;
    return out;
  } catch {
    return {};
  }
}

function toProfile(row: PlayerRow): PlayerProfile {
  return {
    id: row.id,
    name: row.name,
    cash: Number(row.cash),
    xp: Number(row.xp),
    level: Number(row.level),
    selectedVehicle: asVehicle(row.selected_vehicle),
    unlockedVehicles: jsonArray(row.unlocked_vehicles),
    completedMissions: jsonArray(row.completed_missions),
    bestRaceTimes: jsonRecord(row.best_race_times),
    battleStats: {
      wins: Number(row.battle_wins),
      matchesPlayed: Number(row.battle_matches),
      kills: Number(row.battle_kills),
      damageDealt: Number(row.battle_damage),
      weaponUsage: jsonRecord(row.weapon_usage),
    },
    createdAt: row.created_at,
    lastActiveAt: row.last_active_at,
  };
}

function cleanName(name: string | undefined, id: string) {
  const cleaned = name ? String(name).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 24) : '';
  return cleaned || `Driver_${id.slice(0, 4)}`;
}

class StorageEngine {
  public getOrCreateProfile(id: string, name?: string): PlayerProfile {
    const safeId = String(id || '').slice(0, 64);
    const safeName = name ? cleanName(name, safeId) : undefined;
    const existing = selectPlayer.get(safeId) as PlayerRow | undefined;
    const now = new Date().toISOString();
    if (!existing) {
      const createdName = safeName || cleanName(undefined, safeId);
      insertPlayer.run(safeId, createdName, 1500, 0, 1, JSON.stringify(VEHICLES), now, now);
      return toProfile(selectPlayer.get(safeId) as PlayerRow);
    }
    const nextName = safeName && safeName !== existing.name ? safeName : existing.name;
    touchPlayer.run(nextName, now, safeId);
    return toProfile({ ...existing, name: nextName, last_active_at: now });
  }

  public recordBattleRewards(
    playerId: string,
    matchId: string,
    nonce: string,
    kills: number,
    damage: number,
    placement: number,
    rewardCash: number,
    rewardXp: number,
    isWin: boolean
  ): { success: boolean; newCash?: number; newXp?: number; message?: string } {
    const key = `battle:${playerId}:${matchId}:${nonce}`.slice(0, 200);
    if (findClaim.get(key)) {
      return { success: false, message: 'Battle reward already claimed.' };
    }

    const profile = this.getOrCreateProfile(playerId);
    const stats = profile.battleStats!;
    stats.matchesPlayed += 1;
    stats.kills += Math.max(0, kills);
    stats.damageDealt += Math.max(0, damage);
    if (isWin || placement === 1) stats.wins += 1;
    profile.cash += Math.max(0, rewardCash);
    profile.xp += Math.max(0, rewardXp);
    profile.level = 1 + Math.floor(profile.xp / 500);
    const now = new Date().toISOString();

    try {
      transaction(() => {
        if (findClaim.get(key)) throw new Error('CLAIMED');
        saveProgress.run(
          profile.cash,
          profile.xp,
          profile.level,
          JSON.stringify(profile.completedMissions),
          JSON.stringify(profile.bestRaceTimes),
          stats.wins,
          stats.matchesPlayed,
          stats.kills,
          stats.damageDealt,
          now,
          profile.id
        );
        insertClaim.run(key, now);
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'CLAIMED') {
        return { success: false, message: 'Battle reward already claimed.' };
      }
      throw err;
    }

    return { success: true, newCash: profile.cash, newXp: profile.xp };
  }

  public recordMissionReward(
    playerId: string,
    missionId: string,
    nonce: string,
    rewardCash: number,
    rewardXp: number,
    raceTime?: number
  ): { success: boolean; newCash?: number; newXp?: number; message?: string } {
    const key = `${playerId}:${nonce}`.slice(0, 200);
    if (findClaim.get(key)) {
      return { success: false, message: 'Reward already claimed (idempotency triggered).' };
    }

    const profile = this.getOrCreateProfile(playerId);
    profile.cash += Math.max(0, rewardCash);
    profile.xp += Math.max(0, rewardXp);
    profile.level = 1 + Math.floor(profile.xp / 500);
    if (!profile.completedMissions.includes(missionId)) profile.completedMissions.push(missionId);
    if (raceTime && (!profile.bestRaceTimes[missionId] || raceTime < profile.bestRaceTimes[missionId])) {
      profile.bestRaceTimes[missionId] = raceTime;
    }
    const stats = profile.battleStats!;
    const now = new Date().toISOString();

    try {
      transaction(() => {
        if (findClaim.get(key)) throw new Error('CLAIMED');
        saveProgress.run(
          profile.cash,
          profile.xp,
          profile.level,
          JSON.stringify(profile.completedMissions),
          JSON.stringify(profile.bestRaceTimes),
          stats.wins,
          stats.matchesPlayed,
          stats.kills,
          stats.damageDealt,
          now,
          profile.id
        );
        insertClaim.run(key, now);
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'CLAIMED') {
        return { success: false, message: 'Reward already claimed (idempotency triggered).' };
      }
      throw err;
    }

    return { success: true, newCash: profile.cash, newXp: profile.xp };
  }

  public unlockVehicle(playerId: string, vehicleId: VehicleId, price: number): { success: boolean; message?: string } {
    const profile = this.getOrCreateProfile(playerId);
    if (profile.unlockedVehicles.includes(vehicleId)) {
      profile.selectedVehicle = vehicleId;
      saveVehicle.run(profile.cash, JSON.stringify(profile.unlockedVehicles), vehicleId, new Date().toISOString(), profile.id);
      return { success: true, message: 'Vehicle already owned; selected.' };
    }
    if (profile.cash < price) {
      return { success: false, message: `Insufficient funds. Needed: ₹${price}, Available: ₹${profile.cash}` };
    }
    profile.cash -= price;
    profile.unlockedVehicles.push(vehicleId);
    profile.selectedVehicle = vehicleId;
    saveVehicle.run(profile.cash, JSON.stringify(profile.unlockedVehicles), vehicleId, new Date().toISOString(), profile.id);
    return { success: true };
  }

  public selectVehicle(playerId: string, vehicleId: VehicleId): boolean {
    const profile = this.getOrCreateProfile(playerId);
    if (!profile.unlockedVehicles.includes(vehicleId)) profile.unlockedVehicles.push(vehicleId);
    profile.selectedVehicle = vehicleId;
    saveVehicle.run(profile.cash, JSON.stringify(profile.unlockedVehicles), vehicleId, new Date().toISOString(), profile.id);
    return true;
  }
}

export const storage = new StorageEngine();
