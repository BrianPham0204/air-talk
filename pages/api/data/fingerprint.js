import { redis } from '../../../lib/redis';
import { buildFingerprint, safeSheetModifiedTime } from '../../../lib/sheets';

const CACHE_KEY = 'policy_fingerprint';
const CACHE_TTL = 86400;  // 24h — trần tuyệt đối của cache
const BLIND_TTL = 300;    // 5' — khi không đọc được modifiedTime thì chỉ tin cache trong ngần này

async function requireAuth(token) {
  if (!token) throw new Error('AUTH_REQUIRED');
  const session = await redis.get(`sess_${token}`);
  if (!session) throw new Error('AUTH_REQUIRED');
  return session;
}

/**
 * Cache còn dùng được không?
 *
 * PLAYBOOK hướng dẫn team paste tay vào sheet, mà paste tay không đi qua
 * /api/data/bulk nên cache không bị xoá — trước đây fingerprint có thể cũ tới
 * 24h, khiến skill /air-talk tưởng code vừa thêm là chưa tồn tại và tạo trùng.
 *
 * Nay so mốc modifiedTime của workbook; nếu không đọc được (Drive API chưa bật
 * hoặc service account thiếu scope) thì lùi về giới hạn tuổi cache 5 phút.
 *
 * @returns {'fresh'|'miss'|'stale'|'expired'} — chỉ 'fresh' mới được dùng lại cache
 */
export async function cacheVerdict(fp, now = Date.now(), modifiedTime = undefined) {
  if (!fp) return 'miss';

  const mt = modifiedTime === undefined ? await safeSheetModifiedTime() : modifiedTime;
  if (mt) return mt === fp.sheetModified ? 'fresh' : 'stale';

  // Không có mốc để so → giới hạn theo tuổi. Thiếu/hỏng 'generated' thì coi như hết hạn.
  const born = Date.parse(fp.generated);
  if (!Number.isFinite(born)) return 'expired';
  return now - born > BLIND_TTL * 1000 ? 'expired' : 'fresh';
}

export default async function handler(req, res) {
  const token = req.query.token || req.body?.token;

  try {
    await requireAuth(token);
  } catch {
    return res.status(401).json({ error: 'AUTH_REQUIRED' });
  }

  try {
    // GET — dùng lại cache nếu sheet chưa đổi, ngược lại tự dựng lại
    if (req.method === 'GET') {
      let fp = await redis.get(CACHE_KEY);
      const verdict = await cacheVerdict(fp);

      if (verdict !== 'fresh') {
        fp = await buildFingerprint();
        await redis.set(CACHE_KEY, fp, { ex: CACHE_TTL });
      }

      res.setHeader('X-Fingerprint-Cache', verdict);
      return res.json({ ...fp, cache: verdict });
    }

    // POST — ép dựng lại
    if (req.method === 'POST') {
      const fp = await buildFingerprint();
      await redis.set(CACHE_KEY, fp, { ex: CACHE_TTL });
      return res.json({ ok: true, count: fp.count, generated: fp.generated, sheetModified: fp.sheetModified });
    }

    return res.status(405).end();
  } catch (e) {
    console.error('[fingerprint]', e);
    return res.status(500).json({ error: e.message });
  }
}
