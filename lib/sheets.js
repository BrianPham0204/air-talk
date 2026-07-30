import { google } from 'googleapis';

function getAuth() {
  const creds = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  return new google.auth.GoogleAuth({
    credentials: creds,
    scopes: [
      'https://www.googleapis.com/auth/spreadsheets',
      // chỉ để đọc modifiedTime của workbook — dùng phát hiện sheet bị sửa tay
      'https://www.googleapis.com/auth/drive.metadata.readonly',
    ],
  });
}

/**
 * Mốc sửa đổi gần nhất của workbook (RFC-3339 UTC). Dùng để biết sheet có bị
 * paste tay ngoài app hay không mà không phải đọc lại toàn bộ dữ liệu.
 */
export async function getSheetModifiedTime() {
  const drive = google.drive({ version: 'v3', auth: getAuth() });
  const res = await drive.files.get({
    fileId: process.env.SPREADSHEET_ID,
    fields: 'modifiedTime',
    supportsAllDrives: true,
  });
  return res.data.modifiedTime || null;
}

/**
 * Bản "không ném lỗi" của getSheetModifiedTime.
 * Trả null nếu Drive API chưa bật trong project hoặc service account thiếu
 * scope — lúc đó caller phải lùi về cơ chế hết hạn theo thời gian.
 */
export async function safeSheetModifiedTime() {
  try {
    return await getSheetModifiedTime();
  } catch (e) {
    console.warn('[sheets] không đọc được modifiedTime:', e.message);
    return null;
  }
}

function rowsToObjects(rows, keyCol) {
  if (!rows || rows.length < 2) return [];
  const key = keyCol.toLowerCase();
  let headerRow = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].map(c => String(c).trim().toLowerCase()).includes(key)) {
      headerRow = i;
      break;
    }
  }
  const headers = rows[headerRow].map(h => String(h).trim());
  return rows.slice(headerRow + 1)
    .filter(row => row.some(c => c !== '' && c != null))
    .map(row => {
      const obj = {};
      headers.forEach((h, j) => { if (h) obj[h] = row[j] == null ? '' : String(row[j]); });
      return obj;
    });
}

export async function getSheetData() {
  const sheets = google.sheets({ version: 'v4', auth: getAuth() });
  const id = process.env.SPREADSHEET_ID;

  const [policiesRes, categoriesRes] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId: id, range: 'policies' }),
    sheets.spreadsheets.values.get({ spreadsheetId: id, range: 'categories' }),
  ]);

  const all = rowsToObjects(policiesRes.data.values, 'code');
  return {
    policies:   all.filter(r => !r.node_id || r.node_id === ''),
    processes:  all.filter(r => r.node_id && r.node_id !== ''),
    categories: rowsToObjects(categoriesRes.data.values, 'cat_code'),
  };
}

export async function setSheetFlag(code, flagged) {
  const sheets = google.sheets({ version: 'v4', auth: getAuth() });
  const id = process.env.SPREADSHEET_ID;

  const res = await sheets.spreadsheets.values.get({ spreadsheetId: id, range: 'policies' });
  const rows = res.data.values;
  if (!rows) throw new Error('Sheet trống.');

  let headerRow = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].map(c => String(c).trim().toLowerCase()).includes('code')) {
      headerRow = i;
      break;
    }
  }
  if (headerRow === -1) throw new Error('Không tìm thấy header row.');

  const headers = rows[headerRow].map(h => String(h).trim());
  const codeCol = headers.indexOf('code');
  let flagCol = headers.indexOf('flagged');

  if (flagCol === -1) {
    flagCol = headers.length;
    await sheets.spreadsheets.values.update({
      spreadsheetId: id,
      range: `policies!${colLetter(flagCol + 1)}${headerRow + 1}`,
      valueInputOption: 'RAW',
      requestBody: { values: [['flagged']] },
    });
  }

  for (let r = headerRow + 1; r < rows.length; r++) {
    if (String(rows[r][codeCol] || '').trim() === String(code).trim()) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: id,
        range: `policies!${colLetter(flagCol + 1)}${r + 1}`,
        valueInputOption: 'RAW',
        requestBody: { values: [[flagged ? 'TRUE' : 'FALSE']] },
      });
      return { ok: true, code, flagged };
    }
  }
  throw new Error('Không tìm thấy code: ' + code);
}

function colLetter(n) {
  let s = '';
  while (n > 0) { s = String.fromCharCode(64 + (n % 26 || 26)) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/* ══ USERS — danh sách tài khoản được duyệt ══
 * Tab `users` trong cùng workbook. Cột: email | password | nickname | Status.
 * Người dùng tự đăng ký -> ghi dòng mới với Status = pending.
 * Admin sửa tay Status thành approve -> tài khoản mới đăng nhập được.
 */
export function normalizeEmail(email) {
  return String(email == null ? '' : email).trim().toLowerCase();
}

/**
 * Tên tab users, dò một lần rồi nhớ lại.
 * Không gọi thẳng range 'users': chỉ cần tab đặt là "Users" hay có khoảng
 * trắng thừa là Sheets ném lỗi parse range, và cả trang đăng nhập chết theo.
 */
let usersTitle = null;
async function resolveUsersTitle(sheets, id) {
  if (usersTitle) return usersTitle;

  const meta = await sheets.spreadsheets.get({
    spreadsheetId: id,
    fields: 'sheets.properties(title)',
  });
  const titles = (meta.data.sheets || []).map(s => s.properties.title);
  const norm = t => String(t).trim().toLowerCase();

  const found = titles.find(t => norm(t) === 'users') || titles.find(t => norm(t).startsWith('user'));
  if (!found) {
    const err = new Error(`Không thấy tab users trong workbook. Các tab hiện có: ${titles.join(' | ')}`);
    err.code = 'USERS_SHEET_MISSING';
    throw err;
  }

  usersTitle = found;
  return found;
}

async function readUsersRaw(sheets, id) {
  const title = await resolveUsersTitle(sheets, id);
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: id, range: `'${title}'` });
  const rows = res.data.values || [];

  let headerIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].map(c => String(c).trim().toLowerCase()).includes('email')) {
      headerIdx = i; break;
    }
  }
  if (headerIdx === -1) {
    const err = new Error(`Không tìm thấy cột "email" trong tab "${title}".`);
    err.code = 'USERS_HEADER_MISSING';
    throw err;
  }

  const headers = rows[headerIdx].map(h => String(h).trim());
  return { rows, headers, headerIdx, title };
}

/** Vị trí cột theo tên, không phân biệt hoa/thường ("Status" và "status" như nhau). */
function colIndex(headers, name) {
  return headers.findIndex(h => h.toLowerCase() === name.toLowerCase());
}

/**
 * Tìm tài khoản theo email. Trả null nếu chưa đăng ký.
 * Nếu sheet lỡ có nhiều dòng cùng email thì lấy dòng ĐẦU — admin duyệt dòng nào
 * thì thấy dòng đó, khỏi cảnh dòng dưới lặng lẽ đè quyền dòng trên.
 */
export async function findUserByEmail(email) {
  const sheets = google.sheets({ version: 'v4', auth: getAuth() });
  const id = process.env.SPREADSHEET_ID;
  const { rows, headers, headerIdx } = await readUsersRaw(sheets, id);

  const emailCol = colIndex(headers, 'email');
  const wanted = normalizeEmail(email);

  for (let r = headerIdx + 1; r < rows.length; r++) {
    if (normalizeEmail(rows[r][emailCol]) !== wanted) continue;
    const obj = { _row: r + 1 };
    headers.forEach((h, j) => { if (h) obj[h.toLowerCase()] = rows[r][j] == null ? '' : String(rows[r][j]); });
    return obj;
  }
  return null;
}

/** Ghi đè ô password của một tài khoản (dùng khi đặt lại / đổi mật khẩu). */
export async function updateUserPassword(email, password) {
  const sheets = google.sheets({ version: 'v4', auth: getAuth() });
  const id = process.env.SPREADSHEET_ID;
  const { rows, headers, headerIdx, title } = await readUsersRaw(sheets, id);

  const emailCol = colIndex(headers, 'email');
  const passCol = colIndex(headers, 'password');
  if (passCol === -1) {
    const err = new Error(`Không tìm thấy cột "password" trong tab "${title}".`);
    err.code = 'USERS_HEADER_MISSING';
    throw err;
  }

  const wanted = normalizeEmail(email);
  for (let r = headerIdx + 1; r < rows.length; r++) {
    if (normalizeEmail(rows[r][emailCol]) !== wanted) continue;
    await sheets.spreadsheets.values.update({
      spreadsheetId: id,
      range: `'${title}'!${colLetter(passCol + 1)}${r + 1}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[password]] },
    });
    return { ok: true };
  }
  throw new Error(`Không tìm thấy tài khoản: ${wanted}`);
}

/**
 * Ghi tài khoản mới với Status = pending.
 * Ghi theo đúng thứ tự cột đang có trong sheet, để ai đó chèn cột giữa chừng
 * cũng không làm dữ liệu lệch sang ô khác.
 */
export async function appendUser({ email, password, nickname, status = 'pending' }) {
  const sheets = google.sheets({ version: 'v4', auth: getAuth() });
  const id = process.env.SPREADSHEET_ID;
  const { headers, title } = await readUsersRaw(sheets, id);

  const record = {
    email: normalizeEmail(email),
    password: String(password || ''),
    nickname: String(nickname || ''),
    status: String(status || ''),
  };
  const row = headers.map(h => {
    const v = record[String(h).trim().toLowerCase()];
    return v == null ? '' : v;
  });

  await sheets.spreadsheets.values.append({
    spreadsheetId: id,
    range: `'${title}'`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] },
  });

  return { ok: true, email: record.email, status: record.status };
}

// Shared: read raw sheet rows + locate header
async function readPoliciesRaw(sheets, id) {
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: id, range: 'policies' });
  const rows = res.data.values || [];
  let headerIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].map(c => String(c).trim().toLowerCase()).includes('code')) {
      headerIdx = i; break;
    }
  }
  if (headerIdx === -1) throw new Error('Không tìm thấy header row trong sheet policies.');
  const headers = rows[headerIdx].map(h => String(h).trim());
  return { rows, headers, headerIdx };
}

export async function buildFingerprint() {
  const sheets = google.sheets({ version: 'v4', auth: getAuth() });
  const id = process.env.SPREADSHEET_ID;
  // Lấy modifiedTime TRƯỚC khi đọc dữ liệu: nếu sheet bị sửa giữa chừng thì mốc
  // lưu lại là mốc cũ, lần kiểm tra sau sẽ thấy lệch và rebuild — thà rebuild
  // thừa một lần còn hơn đóng dấu "mới" lên dữ liệu đã cũ.
  const sheetModified = await safeSheetModifiedTime();
  const { rows, headers, headerIdx } = await readPoliciesRaw(sheets, id);

  const codeCol = headers.indexOf('code');
  const pick = ['category', 'keyword', 'status', 'last_updated', 'hot'];
  const pickIdx = pick.map(p => headers.indexOf(p));

  const codes = {};
  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r];
    const code = String(row[codeCol] || '').trim();
    if (!code) continue;
    const entry = { _row: r + 1 }; // 1-based sheet row
    pick.forEach((p, i) => { entry[p] = String(row[pickIdx[i]] || ''); });
    // last writer wins for duplicates — caller will see _row of latest
    codes[code] = entry;
  }

  return {
    generated: new Date().toISOString(),
    sheetModified,
    count: Object.keys(codes).length,
    headers,
    codes,
  };
}

export async function getRowsByCodes(codeList) {
  const sheets = google.sheets({ version: 'v4', auth: getAuth() });
  const id = process.env.SPREADSHEET_ID;
  const { rows, headers, headerIdx } = await readPoliciesRaw(sheets, id);

  const codeCol = headers.indexOf('code');
  const wanted = new Set(codeList.map(c => String(c).trim()));
  const result = {};

  for (let r = headerIdx + 1; r < rows.length; r++) {
    const code = String(rows[r][codeCol] || '').trim();
    if (!wanted.has(code)) continue;
    const obj = { _row: r + 1 };
    headers.forEach((h, j) => { if (h) obj[h] = rows[r][j] == null ? '' : String(rows[r][j]); });
    if (!result[code]) result[code] = [];
    result[code].push(obj); // keep all duplicates so caller can see conflict
  }

  return result;
}

/**
 * sheetId (gid) thật của một tab. deleteDimension nhận sheetId chứ không nhận
 * tên tab — và gid của `policies` KHÔNG phải 0.
 */
async function getSheetId(sheets, id, title) {
  const meta = await sheets.spreadsheets.get({
    spreadsheetId: id,
    fields: 'sheets.properties(sheetId,title)',
  });
  const found = (meta.data.sheets || []).find(s => s.properties.title === title);
  if (!found) throw new Error(`Không tìm thấy sheet "${title}".`);
  return found.properties.sheetId;
}

export async function bulkWrite(records) {
  const sheets = google.sheets({ version: 'v4', auth: getAuth() });
  const id = process.env.SPREADSHEET_ID;

  // Ảnh chụp sheet. Mỗi lần append/xoá dòng là chỉ số dòng đổi, nên phải bỏ ảnh
  // cũ đi — đọc lại một lần khi thật sự cần, thay vì dùng lại ảnh đã lỗi thời.
  let snapshot = null;
  const fresh = async () => (snapshot ||= await readPoliciesRaw(sheets, id));
  const invalidate = () => { snapshot = null; };

  // Chỉ hỏi gid khi thật sự phải xoá dòng — đỡ một lần gọi API ở đường chạy thường.
  let gid = null;
  const policiesGid = async () => (gid ??= await getSheetId(sheets, id, 'policies'));

  // Ghi theo ĐÚNG thứ tự cột đang có trong sheet. Dùng thứ tự cứng thì chỉ cần
  // ai đó chèn/đổi chỗ một cột là dữ liệu lệch sang cột khác mà không báo lỗi.
  const recordToRow = (rec, headers) =>
    headers.map(h => (h && rec[h] != null ? String(rec[h]) : ''));

  const added = [], replaced = [], errors = [];

  for (const { action, record } of records) {
    const code = String(record.code || '').trim();
    if (!code) { errors.push('Missing code'); continue; }

    if (action === 'add') {
      const { headers } = await fresh();
      await sheets.spreadsheets.values.append({
        spreadsheetId: id,
        range: 'policies',
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        requestBody: { values: [recordToRow(record, headers)] },
      });
      invalidate();          // vừa thêm dòng
      added.push(code);

    } else if (action === 'replace') {
      const { rows, headers, headerIdx } = await fresh();
      const codeCol = headers.indexOf('code');

      const matchRows = [];
      for (let r = headerIdx + 1; r < rows.length; r++) {
        if (String(rows[r][codeCol] || '').trim() === code) matchRows.push(r + 1);
      }
      if (!matchRows.length) { errors.push(`code not found: ${code}`); continue; }

      // Ghi đè bản dưới cùng
      const targetRow = matchRows[matchRows.length - 1];
      await sheets.spreadsheets.values.update({
        spreadsheetId: id,
        range: `policies!A${targetRow}:${colLetter(headers.length)}${targetRow}`,
        valueInputOption: 'RAW',
        requestBody: { values: [recordToRow(record, headers)] },
      });

      // Xoá các bản trùng cũ hơn — gộp 1 request, sắp giảm dần để xoá dòng dưới
      // trước, nhờ vậy chỉ số các dòng chưa xoá không bị dịch.
      const dupes = matchRows.slice(0, -1).sort((a, b) => b - a);
      if (dupes.length) {
        const sheetId = await policiesGid();
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: id,
          requestBody: {
            requests: dupes.map(row => ({
              deleteDimension: {
                range: { sheetId, dimension: 'ROWS', startIndex: row - 1, endIndex: row },
              },
            })),
          },
        });
        invalidate();        // vừa xoá dòng
      }
      replaced.push(code);

    } else {
      errors.push(`Unknown action: ${action}`);
    }
  }

  return { added, replaced, errors };
}
