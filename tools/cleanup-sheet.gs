/**
 * Dọn dữ liệu workbook AirTalk — chạy MỘT LẦN.
 *
 * Cách dùng:
 *   1. Mở workbook → Extensions → Apps Script → dán file này vào.
 *   2. Chạy `cleanupSheet()` với DRY_RUN = true, đọc log (View → Logs).
 *   3. Ưng ý thì đổi DRY_RUN = false và chạy lại.
 *
 * Script idempotent: chạy lại lần nữa sẽ không đổi gì thêm.
 * Khuyến nghị: File → Make a copy để có bản backup trước khi chạy thật.
 *
 * Xử lý 4 việc:
 *   1. Thống nhất category viết hoa/thường trong tab `policies`
 *   2. Điền `cat_name` còn trống + thêm category `account` đang thiếu
 *   3. Xoá dòng category trùng nghĩa ('Port' đè lên 'port') trong tab `categories`
 *   4. Xoá dòng `policies` trùng `code`, giữ bản `last_updated` mới nhất
 */

var DRY_RUN = true;   // <<< đổi thành false khi đã xem log và đồng ý

// Giá trị category trong `policies` cần đổi (trái → phải)
var CATEGORY_RENAMES = {
  'Refund':  'refund',
  'Payment': 'payment',
  'Port':    'port'
};

// cat_name còn trống trong tab `categories` — sửa chữ tiếng Việt tuỳ ý ở đây
var CATEGORY_NAMES = {
  'Service':    'Service / Dịch vụ',
  'Voicemail':  'Voicemail / Hộp thư thoại',
  'MDN':        'MDN / Số điện thoại',
  'SIM':        'SIM',
  'Compliance': 'Compliance / Tuân thủ',
  'Empathy':    'Empathy / Đồng cảm'
};

// Category có trong `policies` nhưng thiếu định nghĩa
var CATEGORIES_TO_ADD = [
  { cat_code: 'account', cat_name: 'Account / Tài khoản', order: 17, color: '#34495E' }
];

// Dòng `categories` phải xoá vì trùng nghĩa với dòng khác (so khớp phân biệt hoa/thường)
var CATEGORY_ROWS_TO_DELETE = ['Port'];


function cleanupSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var log = [];
  function say(s) { log.push(s); Logger.log(s); }

  say(DRY_RUN ? '=== DRY RUN — không ghi gì ===' : '=== GHI THẬT ===');

  normalizePolicyCategories_(ss, say);
  fixCategoriesTab_(ss, say);
  dedupePolicyCodes_(ss, say);

  say(DRY_RUN
    ? '\nXem lại phía trên. Ưng thì đổi DRY_RUN = false rồi chạy lại.'
    : '\nXong. Nhớ gọi POST /api/data/fingerprint để dựng lại index.');
  return log.join('\n');
}


/* ── helper ───────────────────────────────────────────── */

function headerIndex_(values, keyCol) {
  for (var i = 0; i < values.length; i++) {
    var low = values[i].map(function (c) { return String(c).trim().toLowerCase(); });
    if (low.indexOf(keyCol) >= 0) return i;
  }
  return -1;
}


/* ── 1. Thống nhất category trong `policies` ───────────── */

function normalizePolicyCategories_(ss, say) {
  say('\n[1] Thống nhất category trong `policies`');
  var sheet = ss.getSheetByName('policies');
  if (!sheet) { say('  ! không tìm thấy tab `policies`'); return; }

  var values = sheet.getDataRange().getValues();
  var hr = headerIndex_(values, 'code');
  if (hr === -1) { say('  ! không tìm thấy header row'); return; }

  var headers = values[hr].map(function (h) { return String(h).trim(); });
  var col = headers.indexOf('category');
  if (col === -1) { say('  ! không có cột category'); return; }

  var counts = {}, edits = [];
  for (var r = hr + 1; r < values.length; r++) {
    var cur = String(values[r][col]).trim();
    if (!CATEGORY_RENAMES.hasOwnProperty(cur)) continue;
    var next = CATEGORY_RENAMES[cur];
    edits.push({ row: r + 1, next: next });
    counts[cur + ' → ' + next] = (counts[cur + ' → ' + next] || 0) + 1;
  }

  if (!edits.length) { say('  không có gì phải đổi'); return; }
  Object.keys(counts).forEach(function (k) { say('  ' + k + ': ' + counts[k] + ' dòng'); });

  if (DRY_RUN) return;
  edits.forEach(function (e) { sheet.getRange(e.row, col + 1).setValue(e.next); });
  say('  → đã ghi ' + edits.length + ' ô');
}


/* ── 2+3. Dọn tab `categories` ─────────────────────────── */

function fixCategoriesTab_(ss, say) {
  say('\n[2] Dọn tab `categories`');
  var sheet = ss.getSheetByName('categories');
  if (!sheet) { say('  ! không tìm thấy tab `categories`'); return; }

  var values = sheet.getDataRange().getValues();
  var hr = headerIndex_(values, 'cat_code');
  if (hr === -1) { say('  ! không tìm thấy header row'); return; }

  var headers = values[hr].map(function (h) { return String(h).trim(); });
  var cCode = headers.indexOf('cat_code');
  var cName = headers.indexOf('cat_name');
  var cOrder = headers.indexOf('order');
  var cColor = headers.indexOf('color');

  // 2a. điền cat_name còn trống
  var nameEdits = [];
  for (var r = hr + 1; r < values.length; r++) {
    var code = String(values[r][cCode]).trim();
    var name = String(values[r][cName]).trim();
    if (name || !CATEGORY_NAMES.hasOwnProperty(code)) continue;
    nameEdits.push({ row: r + 1, code: code, name: CATEGORY_NAMES[code] });
  }
  nameEdits.forEach(function (e) { say('  điền cat_name: ' + e.code + ' → "' + e.name + '"'); });
  if (!DRY_RUN) {
    nameEdits.forEach(function (e) { sheet.getRange(e.row, cName + 1).setValue(e.name); });
  }

  // 2b. thêm category còn thiếu
  var existing = {};
  for (var r2 = hr + 1; r2 < values.length; r2++) {
    existing[String(values[r2][cCode]).trim()] = true;
  }
  var toAdd = CATEGORIES_TO_ADD.filter(function (c) { return !existing[c.cat_code]; });
  toAdd.forEach(function (c) { say('  thêm category: ' + c.cat_code + ' ("' + c.cat_name + '")'); });
  if (!DRY_RUN) {
    toAdd.forEach(function (c) {
      var row = [];
      row[cCode] = c.cat_code; row[cName] = c.cat_name;
      row[cOrder] = c.order;   row[cColor] = c.color;
      for (var i = 0; i < headers.length; i++) if (row[i] == null) row[i] = '';
      sheet.appendRow(row);
    });
  }

  // 2c. xoá dòng trùng nghĩa — xoá từ dưới lên để chỉ số dòng phía trên không đổi
  var delRows = [];
  for (var r3 = hr + 1; r3 < values.length; r3++) {
    if (CATEGORY_ROWS_TO_DELETE.indexOf(String(values[r3][cCode]).trim()) >= 0) delRows.push(r3 + 1);
  }
  delRows.forEach(function (row) {
    say('  xoá dòng categories #' + row + ' (cat_code trùng nghĩa với bản chữ thường)');
  });
  if (!DRY_RUN) {
    delRows.sort(function (a, b) { return b - a; }).forEach(function (row) { sheet.deleteRow(row); });
  }

  if (!nameEdits.length && !toAdd.length && !delRows.length) say('  không có gì phải đổi');
}


/* ── 4. Xoá `policies` trùng code ──────────────────────── */

function dedupePolicyCodes_(ss, say) {
  say('\n[3] Xoá dòng `policies` trùng code');
  var sheet = ss.getSheetByName('policies');
  if (!sheet) { say('  ! không tìm thấy tab `policies`'); return; }

  var values = sheet.getDataRange().getValues();
  var hr = headerIndex_(values, 'code');
  if (hr === -1) { say('  ! không tìm thấy header row'); return; }

  var headers = values[hr].map(function (h) { return String(h).trim(); });
  var cCode = headers.indexOf('code');
  var cUpd = headers.indexOf('last_updated');

  var byCode = {};
  for (var r = hr + 1; r < values.length; r++) {
    var code = String(values[r][cCode]).trim();
    if (!code) continue;
    (byCode[code] = byCode[code] || []).push({
      row: r + 1,
      // last_updated dạng YYYY-MM-DD nên so sánh chuỗi là đủ; ô trống xếp cuối
      upd: cUpd >= 0 ? String(values[r][cUpd]).trim() : ''
    });
  }

  var delRows = [];
  Object.keys(byCode).forEach(function (code) {
    var hits = byCode[code];
    if (hits.length < 2) return;

    // giữ bản mới nhất; hoà thì giữ dòng nằm dưới cùng
    var keep = hits[0];
    hits.forEach(function (h) {
      if (h.upd > keep.upd || (h.upd === keep.upd && h.row > keep.row)) keep = h;
    });

    hits.forEach(function (h) {
      if (h.row === keep.row) return;
      delRows.push(h.row);
      say('  ' + code + ': xoá dòng #' + h.row + ' (last_updated ' + (h.upd || 'trống') +
          ') — giữ dòng #' + keep.row + ' (' + (keep.upd || 'trống') + ')');
    });
  });

  if (!delRows.length) { say('  không có code nào trùng'); return; }
  if (DRY_RUN) return;

  delRows.sort(function (a, b) { return b - a; }).forEach(function (row) { sheet.deleteRow(row); });
  say('  → đã xoá ' + delRows.length + ' dòng');
}
