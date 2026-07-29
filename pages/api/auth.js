import crypto from 'crypto';
import { redis } from '../../lib/redis';
import { findUserByEmail, appendUser, updateUserPassword, normalizeEmail } from '../../lib/sheets';
import { hashPassword, verifyPassword, isLegacyPlaintext } from '../../lib/password';

const SESSION_TTL = 28800; // 8h
const RESET_TTL = 900;     // 15 phút để đặt mật khẩu mới
const MAX_FAILS = 8;       // số lần sai liên tiếp trước khi khoá tạm
const FAIL_TTL = 300;      // 5 phút
const MIN_PASSWORD = 6;

// Chỉ những trạng thái này mới vào được. Ô trống = chưa duyệt, không phải được duyệt.
const APPROVED = ['approve', 'approved', 'active'];
const PENDING = ['', 'pending', 'chờ duyệt', 'cho duyet'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const { action } = req.body || {};

  try {
    if (action === 'login') return await handleLogin(req, res);
    if (action === 'register') return await handleRegister(req, res);
    if (action === 'resetPassword') return await handleResetPassword(req, res);
    if (action === 'changePassword') return await handleChangePassword(req, res);
    if (action === 'logout') {
      const { token } = req.body;
      if (token) await redis.del(`sess_${token}`);
      return res.json({ ok: true });
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('[auth]', e);
    // Kèm mã lỗi để admin biết sửa ở đâu. Chỉ là mã phân loại, không lộ nội
    // dung workbook hay thông tin tài khoản nào.
    return res.status(500).json({ error: 'Chưa vào được danh sách người dùng. Báo admin.', code: diagnose(e) });
  }
}

/* ══ ĐĂNG NHẬP ══ */
async function handleLogin(req, res) {
  const email = normalizeEmail(req.body.email);
  const password = String(req.body.password || '');

  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Email không hợp lệ.' });
  if (!password) return res.status(400).json({ error: 'Vui lòng nhập mật khẩu.' });

  const failKey = `fail_${email}`;
  const fails = Number(await redis.get(failKey)) || 0;
  if (fails >= MAX_FAILS) {
    return res.status(429).json({ error: 'Sai quá nhiều lần. Vui lòng thử lại sau 5 phút.' });
  }

  const user = await findUserByEmail(email);

  // Email lạ và mật khẩu sai đều trả cùng một câu — người ngoài không dò được
  // ai đang có tài khoản trong hệ thống.
  if (!user || !verifyPassword(password, user.password)) {
    await bumpFail(failKey);
    return res.status(401).json({ error: 'Email hoặc mật khẩu không đúng.' });
  }

  // Tới đây mật khẩu đã đúng, nên nói rõ trạng thái duyệt là an toàn và đỡ mơ hồ.
  const status = String(user.status || '').trim().toLowerCase();
  if (!APPROVED.includes(status)) {
    const msg = PENDING.includes(status)
      ? 'Tài khoản đang chờ admin duyệt. Vui lòng quay lại sau.'
      : 'Tài khoản đã bị khoá. Liên hệ admin để được mở lại.';
    return res.status(403).json({ error: msg });
  }

  await redis.del(failKey);
  const displayName = displayNameOf(user, email);

  // Ô mật khẩu còn bản rõ nghĩa là admin vừa gõ tay một mật khẩu tạm để mở
  // khoá cho người quên. Không cấp session vội: bắt đặt mật khẩu mới trước,
  // nếu không mật khẩu tạm sẽ nằm bản rõ trong sheet mãi.
  if (isLegacyPlaintext(user.password)) {
    const resetToken = crypto.randomUUID();
    await redis.set(`reset_${resetToken}`, { email, name: displayName }, { ex: RESET_TTL });
    return res.json({ ok: true, mustChangePassword: true, resetToken, name: displayName });
  }

  return res.json({ ok: true, ...(await issueSession(email, displayName)) });
}

/* ══ ĐẶT MẬT KHẨU MỚI sau khi admin reset — vào thẳng luôn ══ */
async function handleResetPassword(req, res) {
  const resetToken = String(req.body.resetToken || '');
  const newPassword = String(req.body.newPassword || '');

  const info = resetToken ? await redis.get(`reset_${resetToken}`) : null;
  if (!info) {
    return res.status(401).json({ error: 'Phiên đặt mật khẩu đã hết hạn. Đăng nhập lại bằng mật khẩu tạm.' });
  }
  if (newPassword.length < MIN_PASSWORD) {
    return res.status(400).json({ error: `Mật khẩu phải từ ${MIN_PASSWORD} ký tự trở lên.` });
  }

  await updateUserPassword(info.email, hashPassword(newPassword));
  await redis.del(`reset_${resetToken}`);

  return res.json({ ok: true, ...(await issueSession(info.email, info.name)) });
}

/* ══ ĐỔI MẬT KHẨU khi đang dùng app ══ */
async function handleChangePassword(req, res) {
  const token = String(req.body.token || '');
  const currentPassword = String(req.body.currentPassword || '');
  const newPassword = String(req.body.newPassword || '');

  const session = token ? await redis.get(`sess_${token}`) : null;
  if (!session) return res.status(401).json({ error: 'AUTH_REQUIRED' });

  if (newPassword.length < MIN_PASSWORD) {
    return res.status(400).json({ error: `Mật khẩu phải từ ${MIN_PASSWORD} ký tự trở lên.` });
  }

  const user = await findUserByEmail(session.email);
  if (!user || !verifyPassword(currentPassword, user.password)) {
    return res.status(401).json({ error: 'Mật khẩu hiện tại không đúng.' });
  }

  await updateUserPassword(session.email, hashPassword(newPassword));
  return res.json({ ok: true, message: 'Đã đổi mật khẩu.' });
}

function displayNameOf(user, email) {
  return String(user.nickname || '').trim().slice(0, 24) || email.split('@')[0];
}

async function issueSession(email, displayName) {
  const token = crypto.randomUUID();
  await redis.set(`sess_${token}`, { user: email, name: displayName, email, role: 'agent', ts: Date.now() }, { ex: SESSION_TTL });
  return { token, name: displayName, email, role: 'agent' };
}

/* ══ ĐĂNG KÝ — ghi vào sheet users, chờ admin duyệt ══ */
async function handleRegister(req, res) {
  const email = normalizeEmail(req.body.email);
  const password = String(req.body.password || '');
  const nickname = String(req.body.nickname || '').trim().slice(0, 24);

  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Email không hợp lệ.' });
  if (!nickname) return res.status(400).json({ error: 'Vui lòng nhập tên hiển thị.' });
  if (password.length < MIN_PASSWORD) {
    return res.status(400).json({ error: `Mật khẩu phải từ ${MIN_PASSWORD} ký tự trở lên.` });
  }

  if (await findUserByEmail(email)) {
    return res.status(409).json({ error: 'Email này đã đăng ký. Hãy đăng nhập hoặc liên hệ admin.' });
  }

  await appendUser({ email, password: hashPassword(password), nickname, status: 'pending' });

  return res.json({
    ok: true,
    pending: true,
    message: 'Đã gửi đăng ký. Tài khoản sẽ dùng được ngay khi admin duyệt.',
  });
}

/** Quy lỗi về một mã ngắn — đủ để lần ra nguyên nhân mà không kể chi tiết ra ngoài. */
function diagnose(e) {
  if (e && e.code === 'USERS_SHEET_MISSING') return 'USERS_SHEET_MISSING';
  if (e && e.code === 'USERS_HEADER_MISSING') return 'USERS_HEADER_MISSING';

  const status = (e && e.response && e.response.status) || (e && e.status);
  if (status === 403) return 'SHEETS_FORBIDDEN';       // service account chưa được chia sẻ workbook
  if (status === 404) return 'SPREADSHEET_NOT_FOUND';  // SPREADSHEET_ID sai
  if (status === 400) return 'SHEETS_BAD_REQUEST';

  if (!process.env.SPREADSHEET_ID) return 'MISSING_SPREADSHEET_ID';
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON) return 'MISSING_SERVICE_ACCOUNT';
  if (!process.env.UPSTASH_REDIS_REST_URL) return 'MISSING_REDIS_URL';
  return 'INTERNAL';
}

/** Đếm số lần sai; chỉ đặt hạn 5 phút ở lần đầu để cửa sổ khoá không bị đẩy lùi mãi. */
async function bumpFail(key) {
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, FAIL_TTL);
}
