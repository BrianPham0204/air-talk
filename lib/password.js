import crypto from 'crypto';

/**
 * Băm mật khẩu để KHÔNG lưu bản rõ trong sheet users.
 * Sheet có thể bị chia sẻ nhầm, nên bản rõ trong đó coi như đã lộ.
 *
 * Định dạng lưu: s1$<salt hex>$<hash hex>
 */
const PREFIX = 's1';
const KEYLEN = 32;
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };

export function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(plain), salt, KEYLEN, SCRYPT_OPTS);
  return `${PREFIX}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/**
 * So sánh mật khẩu người dùng nhập với giá trị đang lưu trong sheet.
 *
 * Ô nào chưa có tiền tố "s1$" thì đó là mật khẩu bản rõ do admin gõ tay —
 * vẫn cho đăng nhập để không khoá cửa những tài khoản đã tạo trước đây.
 */
export function verifyPassword(plain, stored) {
  const raw = String(stored == null ? '' : stored);
  if (!raw) return false;

  if (!raw.startsWith(`${PREFIX}$`)) return timingSafeEqualStr(String(plain), raw);

  const [, saltHex, hashHex] = raw.split('$');
  if (!saltHex || !hashHex) return false;

  const expected = Buffer.from(hashHex, 'hex');
  if (expected.length !== KEYLEN) return false;

  const actual = crypto.scryptSync(String(plain), Buffer.from(saltHex, 'hex'), KEYLEN, SCRYPT_OPTS);
  return crypto.timingSafeEqual(actual, expected);
}

/** True nếu ô mật khẩu trong sheet vẫn là bản rõ — dùng để nhắc admin đổi. */
export function isLegacyPlaintext(stored) {
  const raw = String(stored == null ? '' : stored);
  return Boolean(raw) && !raw.startsWith(`${PREFIX}$`);
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
