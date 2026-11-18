import { randomBytes, timingSafeEqual } from 'crypto';
import { db, transaction } from './db.ts';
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

type AdRow = {
  id: string;
  brand: string;
  headline: string;
  details: string;
  offer: string;
  category: string;
  posted_by: string;
  created_at: string;
  owner_id: string;
  manage_token: string;
};

const recentPosts = new Map<string, number>();
const POST_GAP_MS = 12_000;

const listAds = db.prepare('SELECT * FROM advertisements ORDER BY created_at DESC');
const insertAd = db.prepare(`
  INSERT INTO advertisements (
    id, brand, headline, details, offer, category, posted_by, created_at, owner_id, manage_token
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const deleteAd = db.prepare('DELETE FROM advertisements WHERE id = ?');
const trimAds = db.prepare(`
  DELETE FROM advertisements
  WHERE id NOT IN (SELECT id FROM advertisements ORDER BY created_at DESC LIMIT ?)
`);

function toStored(row: AdRow): StoredAd {
  return {
    id: row.id,
    brand: row.brand,
    headline: row.headline,
    details: row.details,
    offer: row.offer,
    category: row.category as Advertisement['category'],
    postedBy: row.posted_by,
    createdAt: row.created_at,
    featured: false,
    ownerId: row.owner_id,
    manageToken: row.manage_token,
  };
}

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
  return (listAds.all() as AdRow[]).map(toStored);
}

function publicList(ads: StoredAd[]): Advertisement[] {
  return [...ads.map(toPublic), ...SEED_ADVERTISEMENTS];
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

  transaction(() => {
    insertAd.run(
      stored.id,
      stored.brand,
      stored.headline,
      stored.details,
      stored.offer,
      stored.category,
      stored.postedBy,
      stored.createdAt,
      stored.ownerId,
      stored.manageToken
    );
    trimAds.run(AD_LIMITS.maxPlayerAds);
  });
  recentPosts.set(ownerId, now);
  return { success: true, advertisement: toPublic(stored), manageToken, advertisements: publicList(loadPlayerAds()) };
}

export function removeAdvertisement(
  id: string,
  manageToken: string
): { success: true; advertisements: Advertisement[] } | { success: false; message: string; status: number } {
  if (!id || id.startsWith('seed_')) {
    return { success: false, status: 404, message: 'Boulevard listings stay on the hoardings.' };
  }
  const token = String(manageToken || '').slice(0, 80);
  const target = loadPlayerAds().find(ad => ad.id === id);
  if (!target) {
    return { success: false, status: 404, message: 'That advertisement is already gone.' };
  }
  if (!target.manageToken || !token || !tokensMatch(target.manageToken, token)) {
    return { success: false, status: 403, message: 'Only the driver who posted this can take it down.' };
  }
  deleteAd.run(id);
  return { success: true, advertisements: publicList(loadPlayerAds()) };
}
