import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import path from 'path';
import { roomManager } from './server/roomManager.ts';
import { storage } from './server/storage.ts';
import { createAdvertisement, listAdvertisements, removeAdvertisement } from './server/advertisements.ts';
import { clientIp, globalRateLimit, rateLimit } from './server/rateLimit.ts';
import { recordVisit } from './server/visits.ts';

const app = express();
const port = parseInt(process.env.PORT || '3000', 10);

app.set('trust proxy', 1);
app.use(express.json({ limit: '16kb' }));
app.use('/api', globalRateLimit(120, 10_000));
app.use('/api', rateLimit({ key: 'api', limit: 40, windowMs: 60_000 }));
app.use('/api', rateLimit({ key: 'api-burst', limit: 15, windowMs: 10_000 }));
app.use('/assets', express.static(path.resolve(process.cwd(), 'public/assets')));

app.use((req, _res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path === '/index.html')) {
    recordVisit({ ip: clientIp(req), kind: 'access' });
  }
  next();
});

// API: Get Player Profile
app.get('/api/player/:id', rateLimit({ key: 'profile', limit: 12, windowMs: 60_000 }), (req, res) => {
  const profile = storage.getOrCreateProfile(req.params.id);
  res.json({ success: true, profile });
});

// API: Claim Mission Reward (Authoritative and Idempotent)
app.post('/api/missions/claim', (req, res) => {
  const { playerId, missionId, nonce, rewardCash, rewardXp, raceTime } = req.body;
  if (!playerId || !missionId || !nonce) {
    return res.status(400).json({ success: false, message: 'Missing required parameters.' });
  }

  const result = storage.recordMissionReward(
    playerId,
    missionId,
    nonce,
    parseInt(rewardCash || 0, 10),
    parseInt(rewardXp || 0, 10),
    raceTime ? parseFloat(raceTime) : undefined
  );

  if (!result.success) {
    return res.status(409).json(result);
  }

  res.json(result);
});

// API: Claim Battle Rewards (Authoritative and Idempotent)
app.post('/api/battle/claim', (req, res) => {
  const { playerId, matchId, nonce, kills, damage, placement, rewardCash, rewardXp, isWin } = req.body;
  if (!playerId || !matchId || !nonce) {
    return res.status(400).json({ success: false, message: 'Missing required battle reward parameters.' });
  }

  const result = storage.recordBattleRewards(
    playerId,
    matchId,
    nonce,
    parseInt(kills || 0, 10),
    parseInt(damage || 0, 10),
    parseInt(placement || 1, 10),
    parseInt(rewardCash || 0, 10),
    parseInt(rewardXp || 0, 10),
    !!isWin
  );

  if (!result.success) {
    return res.status(409).json(result);
  }

  res.json(result);
});

app.get('/api/advertisements', (_req, res) => {
  res.json({ success: true, advertisements: listAdvertisements() });
});

app.post(
  '/api/advertisements',
  rateLimit({ key: 'ad-post', limit: 4, windowMs: 60_000 }),
  (req, res) => {
    const playerId = String(req.body?.playerId || '').slice(0, 64);
    const sessionToken = String(req.body?.sessionToken || '').slice(0, 80);
    const poster = roomManager.posterForSession(playerId, sessionToken);
    if (!poster) {
      return res.status(401).json({ success: false, message: 'Drive onto the boulevard before posting.' });
    }
    const result = createAdvertisement(req.body, poster);
    if (!result.success) return res.status(400).json(result);
    res.status(201).json(result);
  }
);

app.delete(
  '/api/advertisements/:id',
  rateLimit({ key: 'ad-del', limit: 10, windowMs: 60_000 }),
  (req, res) => {
    const token = String(req.get('x-ad-token') || '');
    const result = removeAdvertisement(req.params.id, token);
    if (!result.success) return res.status(result.status).json({ success: false, message: result.message });
    res.json(result);
  }
);

// API: Unlock Vehicle
app.post('/api/vehicles/unlock', (req, res) => {
  const { playerId, vehicleId, price } = req.body;
  const result = storage.unlockVehicle(playerId, vehicleId, parseInt(price || 0, 10));
  if (!result.success) {
    return res.status(400).json(result);
  }
  res.json(result);
});

// Create HTTP and WebSocket server
const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

roomManager.bindServer(wss);

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    // Mount Vite middleware in development
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    // Serve static files in production
    app.use(express.static(path.resolve(process.cwd(), 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(process.cwd(), 'dist', 'index.html'));
    });
  }

  server.listen(port, '0.0.0.0', () => {
    console.log(`[BtA Kashmir] Game server running at http://localhost:${port}`);
    console.log(`[BtA Kashmir] WebSocket server mounted at ws://localhost:${port}/ws`);
  });
}

startServer();
