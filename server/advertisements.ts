import { randomBytes, timingSafeEqual } from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  AD_LIMITS,
  Advertisement,
  SEED_ADVERTISEMENTS,
  parseAdDraft,
} from '../src/shared/advertisements.ts';

interface StoredAd extends Advertisement {
  ownerId: string;
  manageToken: string;
}

const DATA_DIR = path.resolve(process.cwd(), 'server_data');
const ADS_FILE = path.resolve(DATA_DIR, 'advertisements.json');

const recentPosts = new Map<string, number>();
const POST_GAP_MS = 12_000;

function toPublic(ad: StoredAd): Advertisement {
  return {
    id: ad.id,
    brand: ad.brand,
    headline: ad.headline,
    details: ad.details,
    offer: ad.offer,
    category: ad.category,
    postedBy: ad.postedBy,
    createdAt: ad.createdAt,
    featured: false,
  };
}

function tokensMatch(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function loadPlayerAds(): StoredAd[] {
  try {
    if (!fs.existsSync(ADS_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(ADS_FILE, 'utf-8'));
    const rows = Array.isArray(raw) ? raw : raw?.ads;
    if (!Array.isArray(rows)) return [];
    return rows.filter(isStoredAd);
  } catch (err) {
    console.error('[Advertisements] Failed to read listings:', err);
    return [];
  }
}

function isStoredAd(row: unknown): row is StoredAd {
  if (!row || typeof row !== 'object') return false;
  const ad = row as Advertisement;
  return Boolean(ad.id && ad.brand && ad.headline && ad.category && !ad.featured && !String(ad.id).startsWith('seed_'));
}

function savePlayerAds(ads: StoredAd[]) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${ADS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ads, null, 2), 'utf-8');
  fs.renameSync(tmp, ADS_FILE);
}

function publicList(ads: StoredAd[]): Advertisement[] {
  return [
    ...ads
      .slice()
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .map(toPublic),
    ...SEED_ADVERTISEMENTS,
  ];
}

export function listAdvertisements(): Advertisement[] {
  return publicList(loadPlayerAds());
}

export function createAdvertisement(
  input: unknown,
  poster: { ownerId: string; name: string }
): { success: true; advertisement: Advertisement; manageToken: string; advertisements: Advertisement[] } | { success: false; message: string } {
  const ownerId = String(poster.ownerId || '').slice(0, 64);
  if (!ownerId) return { success: false, message: 'Drive onto the boulevard before posting.' };

  const parsed = parseAdDraft(input, poster.name);
  if (!parsed.ok) return { success: false, message: parsed.message };

  const now = Date.now();
  const last = recentPosts.get(ownerId) || 0;
  if (now - last < POST_GAP_MS) {
    return { success: false, message: 'Wait a moment before posting another advertisement.' };
  }

  const playerAds = loadPlayerAds();
  const mine = playerAds.filter(ad => ad.ownerId === ownerId);
  if (mine.length >= AD_LIMITS.maxPerPlayer) {
    return { success: false, message: `You already have ${AD_LIMITS.maxPerPlayer} listings. Take one down first.` };
  }
  const duplicate = mine.some(
    ad =>
      ad.brand.toLowerCase() === parsed.draft.brand.toLowerCase() &&
      ad.headline.toLowerCase() === parsed.draft.headline.toLowerCase()
  );
  if (duplicate) {
    return { success: false, message: 'That advertisement is already on the board.' };
  }

  const manageToken = randomBytes(18).toString('base64url');
  const stored: StoredAd = {
    id: `ad_${now.toString(36)}_${randomBytes(4).toString('hex')}`,
    ...parsed.draft,
    createdAt: new Date(now).toISOString(),
    featured: false,
    ownerId,
    manageToken,
  };

  const next = [stored, ...playerAds]
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, AD_LIMITS.maxPlayerAds);
  savePlayerAds(next);
  recentPosts.set(ownerId, now);
  return { success: true, advertisement: toPublic(stored), manageToken, advertisements: publicList(next) };
}

export function removeAdvertisement(
  id: string,
  manageToken: string
): { success: true; advertisements: Advertisement[] } | { success: false; message: string; status: number } {
  if (!id || id.startsWith('seed_')) {
    return { success: false, status: 404, message: 'Boulevard listings stay on the hoardings.' };
  }
  const token = String(manageToken || '').slice(0, 80);
  const playerAds = loadPlayerAds();
  const target = playerAds.find(ad => ad.id === id);
  if (!target) {
    return { success: false, status: 404, message: 'That advertisement is already gone.' };
  }
  if (!target.manageToken || !token || !tokensMatch(target.manageToken, token)) {
    return { success: false, status: 403, message: 'Only the driver who posted this can take it down.' };
  }
  const next = playerAds.filter(ad => ad.id !== id);
  savePlayerAds(next);
  return { success: true, advertisements: publicList(next) };
}
