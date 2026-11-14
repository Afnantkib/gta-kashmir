import type { IncomingMessage } from 'http';
import type { NextFunction, Request, Response } from 'express';

const hits = new Map<string, number[]>();
let globalHits: number[] = [];
const socketsByIp = new Map<string, number>();
let socketsOpen = 0;

const MAX_SOCKETS = 80;
const MAX_SOCKETS_PER_IP = 6;

function prune(times: number[], now: number, windowMs: number) {
  let i = 0;
  while (i < times.length && now - times[i] >= windowMs) i++;
  return i === 0 ? times : times.slice(i);
}

export function clientIpFromHeaders(forwarded: string | string[] | undefined, fallback: string | undefined) {
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const hop = raw?.split(',')[0]?.trim();
  return (hop || fallback || 'unknown').slice(0, 64);
}

export function clientIp(req: Request) {
  return clientIpFromHeaders(req.headers['x-forwarded-for'], req.ip || req.socket.remoteAddress);
}

export function socketIp(req: IncomingMessage) {
  return clientIpFromHeaders(req.headers['x-forwarded-for'], req.socket.remoteAddress);
}

/** Per-IP sliding window. Keeps a burst of normal play and drops floods. */
export function rateLimit(opts: { key: string; limit: number; windowMs: number }) {
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const id = `${opts.key}:${clientIp(req)}`;
    const recent = prune(hits.get(id) || [], now, opts.windowMs);
    if (recent.length >= opts.limit) {
      const retry = Math.max(1, Math.ceil((opts.windowMs - (now - recent[0])) / 1000));
      res.setHeader('Retry-After', String(retry));
      return res.status(429).json({ success: false, message: 'Too many requests. Give the boulevard a moment.' });
    }
    recent.push(now);
    hits.set(id, recent);
    if (hits.size > 4000) {
      for (const [key, times] of hits) {
        if (prune(times, now, opts.windowMs).length === 0) hits.delete(key);
      }
    }
    next();
  };
}

/** Shared cap so many addresses together cannot bury the single game server. */
export function globalRateLimit(limit: number, windowMs: number) {
  return (_req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    globalHits = prune(globalHits, now, windowMs);
    if (globalHits.length >= limit) {
      res.setHeader('Retry-After', '2');
      return res.status(429).json({ success: false, message: 'The boulevard is busy. Try again in a moment.' });
    }
    globalHits.push(now);
    next();
  };
}

export function claimSocket(ip: string) {
  const mine = socketsByIp.get(ip) || 0;
  if (mine >= MAX_SOCKETS_PER_IP || socketsOpen >= MAX_SOCKETS) return false;
  socketsByIp.set(ip, mine + 1);
  socketsOpen += 1;
  return true;
}

export function releaseSocket(ip: string) {
  const mine = socketsByIp.get(ip) || 0;
  if (mine <= 1) socketsByIp.delete(ip);
  else socketsByIp.set(ip, mine - 1);
  socketsOpen = Math.max(0, socketsOpen - 1);
}
