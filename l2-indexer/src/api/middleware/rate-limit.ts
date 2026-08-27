import rateLimit from 'express-rate-limit';
import { Request } from 'express';

const RATE_LIMIT_BYPASS_IPS = new Set([
  '127.0.0.1',
  '::1',
  '23.88.84.142',
  '206.81.26.50',
  // testnet-blockscan.teqoin.io
  '188.114.96.3',
  '188.114.97.3',
  '2a06:98c1:3120::3',
  '2a06:98c1:3121::3',
]);

function normalizeIp(ip: string | undefined): string {
  return (ip || '')
    .replace(/^::ffff:/, '')
    .replace(/^::1$/, '127.0.0.1')
    .trim();
}

function shouldSkipRateLimit(req: Request): boolean {
  return RATE_LIMIT_BYPASS_IPS.has(normalizeIp(req.ip));
}

// General API rate limit
export const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 5000, // temporary higher limit while frontend API calling pattern is reviewed
  skip: shouldSkipRateLimit,
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});

// Strict rate limit for expensive queries
export const strictLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 1000, // temporary higher limit while frontend API calling pattern is reviewed
  skip: shouldSkipRateLimit,
  message: 'Too many requests for this endpoint, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});

// Expensive read paths do DB joins and/or RPC metadata lookups.
export const heavyReadLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 3000,
  skip: shouldSkipRateLimit,
  message: 'Too many expensive read requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});

// Replay can intentionally return larger pages for recovery, so keep a tighter cap.
export const replayLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 1000,
  skip: shouldSkipRateLimit,
  message: 'Too many replay requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});
