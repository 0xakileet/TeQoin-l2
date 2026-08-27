import rateLimit from 'express-rate-limit';

// General API rate limit
export const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 100, // 100 requests per minute
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});

// Strict rate limit for expensive queries
export const strictLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 20, // 20 requests per minute
  message: 'Too many requests for this endpoint, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});

// Expensive read paths do DB joins and/or RPC metadata lookups.
export const heavyReadLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 30,
  message: 'Too many expensive read requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});

// Replay can intentionally return larger pages for recovery, so keep a tighter cap.
export const replayLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 15,
  message: 'Too many replay requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});
