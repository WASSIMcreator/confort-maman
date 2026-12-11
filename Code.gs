/**
 * ============================================================================
 * Confort Maman™ (Morocco) — Bulletproof COD Backend (Google Sheets + Telegram)
 * ============================================================================
 * Features:
 *   1. LockService (10s) to prevent simultaneous-order race conditions.
 *   2. Order ID deduplication (safe with dual fetch + sendBeacon + retries).
 *   3. Parses JSON (text/plain or application/json), URLSearchParams, and form params.
 *   4. Writes to Google Sheet FIRST before calling Telegram (zero lost orders).
 *   5. Sends formatted HTML Telegram alert with 1-tap tel: and WhatsApp links.
 *   6. Built-in health endpoint (?action=health) to verify setup in 1 click.
 *
 * SETUP (Script Properties recommended — or paste below):
 *   Project Settings (gear icon) -> Script Properties:
 *     - TELEGRAM_BOT_TOKEN = 123456:ABC-DEF...
 *     - TELEGRAM_CHAT_ID   = -1001234567890 (or your personal numeric chat ID)
 */

var SHEET_NAME = 'Confort_Maman_Orders';
var DEFAULT_SIZE_NOTE = 'تحديد المقاس في مكالمة التأكيد';

// Optional fallback if you prefer not to use Script Properties:
var FALLBACK_TELEGRAM_BOT_TOKEN = '';
var FALLBACK_TELEGRAM_CHAT_ID = '';

var HEADERS = [
  'Date',
  'Order ID',
  'Name',
  'Phone',
  'City',
  'Offer',
  'Price',
  'Size Note',
  'Status',
  'Source URL',
  'User Agent',
  'TG Status'
];

// ============================================================================
// GET — Health check (?action=health)
// ============================================================================
function doGet(e) {
  var action = (e && e.parameter && String(e.parameter.action || '').toLowerCase()) || '';
  if (action === 'health') {
    var tg = getTelegramCreds_();
    return jsonOut_({
      ok: true,
      service: 'confort-maman-cod',
      sheet: SHEET_NAME,
      hasTelegramToken: !!tg.token,
      hasTelegramChatId: !!tg.chatId,
      timestamp: new Date().toISOString()
    });
  }
  return jsonOut_({ ok: true, service: 'confort-maman-cod' });
}

// ============================================================================
// POST — Receive COD Order (Dual-transport: fetch + sendBeacon + retry safe)
// ============================================================================
function doPost(e) {
  var payload = parsePayload_(e);
  if (!payload) {
    return jsonOut_({ ok: false, error: 'empty_or_invalid_payload' });
  }

  // Honeypot spam filter (silently accept bots without alerting Telegram)
  if (clean_(payload.hp_website, 100)) {
    return jsonOut_({ ok: true, filtered: true });
  }

  var orderId   = clean_(payload.order_id, 64) || ('CM-' + Date.now() + '-' + Math.floor(Math.random() * 1000));
  var fullName  = clean_(payload.full_name, 100);
  var phoneInfo = normalizeMoroccanPhone_(payload.phone);
  var city      = clean_(payload.city, 80);
  var pack      = clean_(payload.pack, 120) || 'قطعة واحدة (1x)';
  var price     = sanitizePrice_(payload.price, pack);
  var sizeNote  = clean_(payload.size_note, 160) || DEFAULT_SIZE_NOTE;
  var sourceUrl = clean_(payload.source_url, 400);
  var userAgent = clean_(payload.user_agent, 300);

  if (fullName.length < 2 || !phoneInfo.valid || city.length < 2) {
    return jsonOut_({ ok: false, error: 'missing_or_invalid_fields' });
  }

  // Fast cache check before acquiring sheet lock (dedups simultaneous fetch + sendBeacon)
  var cache = CacheService.getScriptCache();
  var cacheKey = 'cm_ord_' + orderId;
  if (cache.get(cacheKey)) {
    return jsonOut_({ ok: true, order_id: orderId, duplicate: true });
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return jsonOut_({ ok: false, error: 'server_busy' });
  }

  var rowIndex = 0;
  try {
    // Re-check cache after lock acquisition
    if (cache.get(cacheKey)) {
      return jsonOut_({ ok: true, order_id: orderId, duplicate: true });
    }

    var sheet = getOrCreateSheet_();

    // Persistent deduplication check against Column B (Order ID) in Sheet
    if (orderIdExists_(sheet, orderId)) {
      cache.put(cacheKey, '1', 21600);
      return jsonOut_({ ok: true, order_id: orderId, duplicate: true });
    }

    // Mark in cache immediately before writing
    cache.put(cacheKey, '1', 21600);

    // 1) Write order to Google Sheet FIRST (zero-loss guarantee)
    var nowFormatted = Utilities.formatDate(new Date(), 'Africa/Casablanca', 'yyyy-MM-dd HH:mm:ss');
    sheet.appendRow([
      nowFormatted,
      orderId,
      safeCell_(fullName),
      "'" + phoneInfo.local,
      safeCell_(city),
      safeCell_(pack),
      price + ' DH',
      safeCell_(sizeNote),
      'Nouveau',
      safeCell_(sourceUrl),
      safeCell_(userAgent),
      'PENDING'
    ]);
    rowIndex = sheet.getLastRow();
  } finally {
    lock.releaseLock();
  }

  // 2) Send instant HTML Telegram Notification (outside lock so Sheet stays fast)
  var tgResult = sendTelegramOrderAlert_({
    orderId: orderId,
    fullName: fullName,
    phoneLocal: phoneInfo.local,
    phoneE164: phoneInfo.e164,
    phoneWa: phoneInfo.wa,
    city: city,
    pack: pack,
    price: price,
    sizeNote: sizeNote
  });

  // 3) Record Telegram delivery status on the Sheet row
  if (rowIndex > 1) {
    try {
      var lock2 = LockService.getScriptLock();
      if (lock2.tryLock(5000)) {
        try {
          var sh2 = getOrCreateSheet_();
          if (String(sh2.getRange(rowIndex, 2).getValue()) === orderId) {
            sh2.getRange(rowIndex, 12).setValue(tgResult.status);
          }
        } finally {
          lock2.releaseLock();
        }
      }
    } catch (_) {}
  }

  return jsonOut_({
    ok: true,
    order_id: orderId,
    telegram: tgResult.ok
  });
}

// ============================================================================
// Telegram HTML Notification with 1-tap Call & WhatsApp Links
// ============================================================================
function sendTelegramOrderAlert_(order) {
  var creds = getTelegramCreds_();
  if (!creds.token || !creds.chatId) {
    return { ok: false, status: 'SKIP (no TG creds)' };
  }

  var waPrefill = encodeURIComponent(
    'السلام عليكم ' + order.fullName + ' 🌸\n' +
    'معاك فريق Confort Maman لتأكيد طلبك (' + order.pack + ' - ' + order.price + ' DH) وتحديد المقاس المناسب ليك إن شاء الله.'
  );
  var waUrl = 'https://wa.me/' + order.phoneWa + '?text=' + waPrefill;

  var html =
    '🌸 <b>طلب جديد — Confort Maman™</b>\n' +
    '━━━━━━━━━━━━━━━━━━━━\n' +
    '🔖 <b>رقم الطلب:</b> <code>' + escHtml_(order.orderId) + '</code>\n' +
    '👤 <b>الاسم:</b> ' + escHtml_(order.fullName) + '\n' +
    '📞 <b>الهاتف:</b> <a href="tel:' + escHtml_(order.phoneE164) + '">' + escHtml_(order.phoneLocal) + '</a>\n' +
    '📍 <b>المدينة:</b> ' + escHtml_(order.city) + '\n' +
    '📦 <b>العرض:</b> ' + escHtml_(order.pack) + '\n' +
    '💰 <b>المبلغ عند الاستلام:</b> <b>' + escHtml_(String(order.price)) + ' DH</b> (توصيل مجاني)\n' +
    '📏 <b>المقاس:</b> يتم تحديده في مكالمة التأكيد\n' +
    '━━━━━━━━━━━━━━━━━━━━\n' +
    '📲 <a href="tel:' + escHtml_(order.phoneE164) + '">📞 اتصال مباشر</a>   |   ' +
    '<a href="' + waUrl + '">💬 رسالة واتساب</a>';

  try {
    var res = UrlFetchApp.fetch('https://api.telegram.org/bot' + creds.token + '/sendMessage', {
      method: 'post',
      contentType: 'application/json',
      muteHttpExceptions: true,
      payload: JSON.stringify({
        chat_id: creds.chatId,
        text: html,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });
    var code = res.getResponseCode();
    if (code >= 200 && code < 300) {
      return { ok: true, status: 'SENT' };
    }
    return { ok: false, status: 'ERR ' + code + ': ' + String(res.getContentText() || '').slice(0, 80) };
  } catch (err) {
    return { ok: false, status: 'ERR: ' + String(err).slice(0, 80) };
  }
}

// ============================================================================
// Helpers
// ============================================================================
function parsePayload_(e) {
  if (!e) return null;
  // 1) Raw body (JSON or URL-encoded from sendBeacon / fetch)
  if (e.postData && e.postData.contents) {
    var raw = String(e.postData.contents).trim();
    if (raw.charAt(0) === '{') {
      try { return JSON.parse(raw); } catch (_) {}
    }
    // Parse application/x-www-form-urlencoded fallback
    if (raw.indexOf('=') !== -1 && raw.indexOf('Content-Disposition') === -1) {
      var obj = {};
      raw.split('&').forEach(function (pair) {
        var idx = pair.indexOf('=');
        if (idx > 0) {
          var k = decodeURIComponent(pair.slice(0, idx).replace(/\+/g, ' '));
          var v = decodeURIComponent(pair.slice(idx + 1).replace(/\+/g, ' '));
          obj[k] = v;
        }
      });
      if (Object.keys(obj).length) return obj;
    }
  }
  // 2) Standard form parameters
  if (e.parameter && Object.keys(e.parameter).length) {
    return e.parameter;
  }
  return null;
}

function getOrCreateSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME) || ss.getActiveSheet();
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
  }
  return sheet;
}

function orderIdExists_(sheet, orderId) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  // Scan most recent 1000 rows for speed
  var startRow = Math.max(2, lastRow - 999);
  var numRows = lastRow - startRow + 1;
  var values = sheet.getRange(startRow, 2, numRows, 1).getValues();
  for (var i = values.length - 1; i >= 0; i--) {
    if (String(values[i][0]).trim() === orderId) return true;
  }
  return false;
}

function normalizeMoroccanPhone_(raw) {
  // Convert Eastern Arabic & Persian digits to Western 0-9
  var s = String(raw || '')
    .replace(/[\u0660-\u0669]/g, function (d) { return String(d.charCodeAt(0) - 0x0660); })
    .replace(/[\u06F0-\u06F9]/g, function (d) { return String(d.charCodeAt(0) - 0x06F0); })
    .replace(/[^\d+]/g, '');

  if (s.indexOf('00212') === 0) s = '0' + s.slice(5);
  else if (s.indexOf('+2120') === 0) s = '0' + s.slice(5);
  else if (s.indexOf('+212') === 0) s = '0' + s.slice(4);
  else if (s.indexOf('2120') === 0 && s.length === 13) s = '0' + s.slice(4);
  else if (s.indexOf('212') === 0 && s.length === 12) s = '0' + s.slice(3);
  else if (/^[567]\d{8}$/.test(s)) s = '0' + s;

  var valid = /^0[567]\d{8}$/.test(s);
  return {
    valid: valid,
    local: s,
    e164: valid ? '+212' + s.slice(1) : s,
    wa: valid ? '212' + s.slice(1) : s
  };
}

function sanitizePrice_(rawPrice, packStr) {
  var p = Number(String(rawPrice || '').replace(/[^\d.]/g, ''));
  if (p === 199 || p === 329) return p;
  if (/2x|قطعتين/i.test(String(packStr || ''))) return 329;
  return 199;
}

function getTelegramCreds_() {
  var props = PropertiesService.getScriptProperties();
  return {
    token: String(props.getProperty('TELEGRAM_BOT_TOKEN') || FALLBACK_TELEGRAM_BOT_TOKEN || '').trim(),
    chatId: String(props.getProperty('TELEGRAM_CHAT_ID') || FALLBACK_TELEGRAM_CHAT_ID || '').trim()
  };
}

function clean_(val, maxLen) {
  return String(val || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen || 200);
}

// Neutralize spreadsheet formula injection (=, +, -, @)
function safeCell_(val) {
  var s = String(val || '');
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function escHtml_(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Optional 1-click test function inside Apps Script Editor:
 * Select `testTelegramAlert` in the toolbar and click Run.
 */
function testTelegramAlert() {
  var res = sendTelegramOrderAlert_({
    orderId: 'CM-TEST-' + Date.now(),
    fullName: 'سلمى (طلب تجريبي)',
    phoneLocal: '0612345678',
    phoneE164: '+212612345678',
    phoneWa: '212612345678',
    city: 'الدار البيضاء',
    pack: 'قطعة واحدة (1x)',
    price: 199,
    sizeNote: DEFAULT_SIZE_NOTE
  });
  Logger.log(JSON.stringify(res));
}
