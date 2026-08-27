import { Request, Response, Router } from 'express';
import { strictLimiter } from '../middleware/rate-limit';
import { DEFAULT_TEQOIN_FAUCET_ADDRESS, getFaucetClaims } from '../../database/queries/faucet';
import logger from '../../utils/logger';

const router = Router();

function parseLimit(value: string | undefined): number {
  const parsed = Number.parseInt(value || '50', 10);
  if (Number.isNaN(parsed) || parsed <= 0) return 50;
  return Math.min(parsed, 500);
}

function parseOffset(value: string | undefined): number {
  const parsed = Number.parseInt(value || '0', 10);
  if (Number.isNaN(parsed) || parsed < 0) return 0;
  return parsed;
}

function parseOrder(value: string | undefined): 'asc' | 'desc' {
  const normalized = (value || 'desc').toLowerCase();
  return normalized === 'asc' || normalized === 'oldest' || normalized === 'oldest_first' ? 'asc' : 'desc';
}

function isAddress(address: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(address);
}

/**
 * GET /api/v1/faucet/claims
 * Latest Teqoin faucet claim events for frontend monitoring.
 */
router.get(['/claims', '/claims/latest'], strictLimiter, async (req: Request, res: Response) => {
  try {
    const faucetAddress = (req.query.faucetAddress as string | undefined) || DEFAULT_TEQOIN_FAUCET_ADDRESS;
    const recipient = req.query.recipient as string | undefined;
    const token = req.query.token as string | undefined;

    if (!isAddress(faucetAddress)) {
      return res.status(400).json({ success: false, error: 'Invalid faucetAddress format' });
    }

    if (recipient && !isAddress(recipient)) {
      return res.status(400).json({ success: false, error: 'Invalid recipient format' });
    }

    if (token && !isAddress(token)) {
      return res.status(400).json({ success: false, error: 'Invalid token format' });
    }

    const limit = parseLimit(req.query.limit as string | undefined);
    const offset = parseOffset(req.query.offset as string | undefined);
    const order = parseOrder(req.query.order as string | undefined);

    const claims = await getFaucetClaims({ faucetAddress, recipient, token, limit, offset, order });

    return res.json({
      success: true,
      data: claims,
      meta: {
        faucetAddress: faucetAddress.toLowerCase(),
        recipient: recipient?.toLowerCase() || null,
        token: token?.toLowerCase() || null,
        limit,
        offset,
        order,
        count: claims.length,
      },
    });
  } catch (error: any) {
    logger.error('Error fetching faucet claims', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to fetch faucet claims' });
  }
});

export default router;
