/**
 * ============================================================================
 * Confort Maman™ 3-in-1 — Single-Endpoint COD Backend (Google Apps Script)
 * ============================================================================
 *
 * Architecture: Backup-First, Dispatch-Second
 *  - STEP 1: Persist order into Google Sheet ('Confort_Maman_Orders') with
 *            3-layer deduplication (Pre-lock CacheService -> ScriptLock 10s ->
 *            Post-lock CacheService + Column B Event_ID scan) + flush().
 *  - STEP 2: Dispatch Telegram order alert AND instant Meta CAPI Purchase
 *            (deduplicated with browser Meta Pixel via identical event_id)
 *            in isolated try/catch blocks, with Telegram error alerts on failure.
 *
 * SETUP INSTRUCTIONS (Dedicated Clean Google Sheet 15...):
 *  1. Open your Google Sheet (ID starting with 15...) -> Extensions -> Apps Script.
 *     Delete default code, paste this file, Save.
 *  2. Open Project Settings (gear icon) -> Script Properties -> Add properties:
 *       - TELEGRAM_BOT_TOKEN   : Bot token from @BotFather
 *       - TELEGRAM_CHAT_ID     : Target chat / group / channel ID
 *       - META_CAPI_TOKEN      : Meta Conversions API System User Access Token
 *       - META_PIXEL_ID        : (Optional) Defaults to '1521469313162842'
 *       - META_TEST_EVENT_CODE : (Optional) e.g. 'TEST12345' for Events Manager Test Events
 *       - SPREADSHEET_ID       : (Optional) Paste your Sheet 15... ID here (or in
 *                                DEFAULT_SPREADSHEET_ID below), or leave blank if bound.
 *  3. Deploy -> New deployment -> Type: Web app
 *       - Execute as: Me
 *       - Who has access: Anyone
 *     Verify in browser by visiting `<WEB_APP_URL>?action=health` and confirming
 *     `"prices":{"1":179,"2":299}`.
 *  4. Copy the resulting `/exec` Web App URL into `app.js` -> `CONFIG.APPS_SCRIPT_URL`.
 *  5. Run `testSheetConnection()`, `testTelegramAlert()`, and `testErrorAlert()`
 *     from the Apps Script IDE to authorize permissions and verify delivery.
 * ============================================================================
 */

// Optional: paste your Sheet 15... ID here or in Script Properties (`SPREADSHEET_ID`),
// or leave blank when this script is bound directly to the target Google Sheet.
var DEFAULT_SPREADSHEET_ID = '';

var SHEET_NAME = 'Confort_Maman_Orders';
var SHEET_HEADERS = [
  'Date',
  'Event_ID',
  'Nom',
  'Telephone',
  'Ville',
  'Offre',
  'Prix',
  'Statut',
  'Notes'
];

var TIMEZONE = 'Africa/Casablanca';
var META_API_VERSION = 'v21.0';
var DEFAULT_META_PIXEL_ID = '1521469313162842';
var PRODUCT_NAME = 'Confort Maman 3-in-1';
var PRODUCT_ID = 'confort-maman-3in1';
var DEDUP_CACHE_TTL_SECONDS = 21600; // 6 hours

// Strict server-enforced COD pricing (MAD / DH)
var PRICE_1X = 179;
var PRICE_2X = 299;

var OFFERS = {
  1: { qty: 1, label: '1 قطعة - ' + PRICE_1X + ' درهم', price: PRICE_1X },
  2: { qty: 2, label: '2 قطع - ' + PRICE_2X + ' درهم', price: PRICE_2X }
};

/* ============================================================================
 * CONFIGURATION
 * ============================================================================ */

function getConfig_() {
  var props = PropertiesService.getScriptProperties();
  return {
    telegramBotToken: String(props.getProperty('TELEGRAM_BOT_TOKEN') || '').trim(),
    telegramChatId: String(props.getProperty('TELEGRAM_CHAT_ID') || '').trim(),
    metaPixelId: String(props.getProperty('META_PIXEL_ID') || DEFAULT_META_PIXEL_ID).trim(),
    metaCapiToken: String(props.getProperty('META_CAPI_TOKEN') || '').trim(),
    metaTestEventCode: String(props.getProperty('META_TEST_EVENT_CODE') || '').trim(),
    spreadsheetId: String(props.getProperty('SPREADSHEET_ID') || DEFAULT_SPREADSHEET_ID || '').trim()
  };
}

/* ============================================================================
 * HTTP ENTRYPOINTS
 * ============================================================================ */

/**
 * Health check endpoint (GET, e.g. ?action=health)
 */
function doGet(_e) {
  var cfg = getConfig_();
  return jsonResponse_({
    ok: true,
    service: 'confort-maman-cod',
    sheet: SHEET_NAME,
    hasSpreadsheetId: Boolean(cfg.spreadsheetId),
    prices: { 1: PRICE_1X, 2: PRICE_2X },
    pixelId: cfg.metaPixelId,
    hasTelegram: Boolean(cfg.telegramBotToken && cfg.telegramChatId),
    hasCapi: Boolean(cfg.metaPixelId && cfg.metaCapiToken),
    hasTestEventCode: Boolean(cfg.metaTestEventCode),
    timestamp: new Date().toISOString()
  });
}

/**
 * Single-endpoint COD order receiver (POST)
 */
function doPost(e) {
  var cfg = getConfig_();
  var parsed = parseIncomingRequest_(e);
  var rawPayload = parsed.rawPayload;
  var data = parsed.data;

  if (!data) {
    if (rawPayload) {
      sendTelegramErrorAlert_('Request Parsing', 'Invalid or unparseable POST payload', rawPayload);
    }
    return jsonResponse_({
      ok: false,
      backed_up: false,
      error: 'invalid_payload'
    });
  }

  // Honeypot anti-bot check: silently acknowledge without writing or dispatching
  var honeypot = String(data.hp_website || data.website || '').trim();
  if (honeypot.length > 0) {
    return jsonResponse_({
      ok: true,
      filtered: true
    });
  }

  // Validate and normalize order payload (server-enforced pricing)
  var validated = validateAndNormalizeOrder_(data);
  if (!validated.ok) {
    return jsonResponse_({
      ok: false,
      backed_up: false,
      error: 'validation_failed',
      details: validated.errors
    });
  }

  var order = validated.order;

  // =========================================================================
  // STEP 1 — BACKUP FIRST (Google Sheet under ScriptLock + Event_ID dedup)
  // =========================================================================
  var backupResult = backupOrderToSheet_(order, cfg);

  if (!backupResult.ok) {
    sendTelegramErrorAlert_('Google Sheets Backup', backupResult.error, rawPayload);
    return jsonResponse_({
      ok: false,
      backed_up: false,
      error: 'sheet_backup_failed'
    });
  }

  // Duplicate retry: already backed up previously, skip duplicate dispatches
  if (backupResult.duplicate) {
    return jsonResponse_({
      ok: true,
      event_id: order.eventId,
      backed_up: true,
      duplicate: true,
      telegram: false,
      capi: false,
      capi_skipped: true,
      capi_test_mode: Boolean(cfg.metaTestEventCode)
    });
  }

  // =========================================================================
  // STEP 2 — DISPATCH SECOND (Outside Lock, Isolated try/catch blocks)
  // =========================================================================

  // 2A. Telegram Order Alert
  var tgResult = { ok: false, note: 'TG:ERR' };
  try {
    tgResult = sendTelegramOrderAlert_(order, cfg);
    if (!tgResult.ok) {
      sendTelegramErrorAlert_('Telegram Order Alert', tgResult.error || 'Unknown Telegram error', rawPayload);
    }
  } catch (tgErr) {
    var tgErrMsg = formatError_(tgErr);
    tgResult = { ok: false, error: tgErrMsg, note: 'TG:ERR(' + truncate_(tgErrMsg, 40) + ')' };
    sendTelegramErrorAlert_('Telegram Order Alert', tgErrMsg, rawPayload);
  }

  // 2B. Instant Meta CAPI Purchase (exact event_id match with browser Pixel)
  var capiResult = { ok: false, note: 'CAPI:ERR' };
  try {
    capiResult = sendMetaCapiPurchase_(order, cfg);
    if (!capiResult.ok && !capiResult.skipped) {
      sendTelegramErrorAlert_('Meta CAPI Purchase', capiResult.error || 'Unknown Meta CAPI error', rawPayload);
    }
  } catch (capiErr) {
    var capiErrMsg = formatError_(capiErr);
    capiResult = { ok: false, error: capiErrMsg, note: 'CAPI:ERR(' + truncate_(capiErrMsg, 40) + ')' };
    sendTelegramErrorAlert_('Meta CAPI Purchase', capiErrMsg, rawPayload);
  }

  // Update Notes column (Col 9) with dispatch audit trail
  try {
    var summaryNote = (tgResult.note || (tgResult.ok ? 'TG:OK' : 'TG:ERR')) +
      ' | ' +
      (capiResult.note || (capiResult.ok ? 'CAPI:OK' : 'CAPI:ERR'));
    updateRowNotes_(backupResult.rowIndex, order.eventId, summaryNote, cfg);
  } catch (_noteErr) {
    // Non-fatal: order is already safely backed up
  }

  return jsonResponse_({
    ok: true,
    event_id: order.eventId,
    backed_up: true,
    telegram: Boolean(tgResult.ok),
    capi: Boolean(capiResult.ok && !capiResult.skipped),
    capi_skipped: Boolean(capiResult.skipped),
    capi_test_mode: Boolean(cfg.metaTestEventCode)
  });
}

/* ============================================================================
 * STEP 1: BACKUP-FIRST GOOGLE SHEETS STORAGE & DEDUP
 * ============================================================================ */

function getTargetSpreadsheet_(cfg) {
  var spreadsheetId = cfg && cfg.spreadsheetId ? String(cfg.spreadsheetId).trim() : '';
  if (spreadsheetId) {
    return SpreadsheetApp.openById(spreadsheetId);
  }
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error(
      'No target spreadsheet found. Set SPREADSHEET_ID (Script Property or DEFAULT_SPREADSHEET_ID) or bind this script to your Google Sheet.'
    );
  }
  return ss;
}

function getOrCreateSheet_(cfg) {
  var ss = getTargetSpreadsheet_(cfg);
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
  }

  if (sheet.getLastRow() === 0) {
    sheet.appendRow(SHEET_HEADERS);
    sheet.getRange(1, 1, 1, SHEET_HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
    SpreadsheetApp.flush();
  }
  return sheet;
}

/**
 * 3-Layer Deduplicated Backup-First Sheet Persistence:
 *  Layer 1: Pre-lock CacheService fast-path (blocks rapid fetch + sendBeacon + retry duplicates with zero lock wait)
 *  Layer 2: LockService.getScriptLock() 10s (serializes simultaneous fetch + sendBeacon arrivals)
 *  Layer 3: Post-lock CacheService re-check + Authoritative Column B Event_ID scan
 */
function backupOrderToSheet_(order, cfg) {
  var cache = CacheService.getScriptCache();
  var cacheKey = 'cm_evt_' + order.eventId;

  // Layer 1: Pre-lock CacheService fast deduplication
  try {
    if (cache.get(cacheKey)) {
      return { ok: true, duplicate: true, rowIndex: -1 };
    }
  } catch (_preCacheErr) {}

  // Layer 2: Acquire ScriptLock (10s) to serialize concurrent dual-transport requests
  var lock = LockService.getScriptLock();
  var hasLock = false;

  try {
    hasLock = lock.tryLock(10000);
    if (!hasLock) {
      throw new Error('Could not acquire ScriptLock within 10000ms');
    }

    // Layer 3A: Post-lock CacheService re-check (catches request queued behind winner)
    try {
      if (cache.get(cacheKey)) {
        return { ok: true, duplicate: true, rowIndex: -1 };
      }
    } catch (_postCacheErr) {}

    var sheet = getOrCreateSheet_(cfg);

    // Layer 3B: Authoritative deduplication by scanning Column B (Event_ID) bottom-up
    var lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      var existingIds = sheet.getRange(2, 2, lastRow - 1, 1).getValues();
      for (var i = existingIds.length - 1; i >= 0; i--) {
        var cellId = String(existingIds[i][0] || '').trim();
        if (cellId === order.eventId) {
          try {
            cache.put(cacheKey, '1', DEDUP_CACHE_TTL_SECONDS);
          } catch (_cErr) {}
          return { ok: true, duplicate: true, rowIndex: i + 2 };
        }
      }
    }

    var rowValues = [
      order.dateCasablanca,
      safeCell_(order.eventId),
      safeCell_(order.fullName),
      "'" + order.phone.local,
      safeCell_(order.city),
      safeCell_(order.offer),
      order.price + ' DH',
      order.isTest ? 'Test' : 'Nouveau',
      'PENDING'
    ];

    sheet.appendRow(rowValues);
    SpreadsheetApp.flush();
    var writtenRow = sheet.getLastRow();

    try {
      cache.put(cacheKey, '1', DEDUP_CACHE_TTL_SECONDS);
    } catch (_cacheErr) {}

    return { ok: true, duplicate: false, rowIndex: writtenRow };
  } catch (err) {
    return { ok: false, duplicate: false, error: formatError_(err) };
  } finally {
    if (hasLock) {
      try {
        lock.releaseLock();
      } catch (_unlockErr) {}
    }
  }
}

function updateRowNotes_(rowIndex, eventId, noteText, cfg) {
  if (!rowIndex || rowIndex < 2) return;
  var lock = LockService.getScriptLock();
  var hasLock = false;
  try {
    hasLock = lock.tryLock(5000);
    if (!hasLock) return;

    var sheet = getOrCreateSheet_(cfg);
    var rowEventId = String(sheet.getRange(rowIndex, 2).getValue() || '').trim();
    if (rowEventId === eventId) {
      sheet.getRange(rowIndex, 9).setValue(safeCell_(noteText));
      SpreadsheetApp.flush();
    }
  } finally {
    if (hasLock) {
      try {
        lock.releaseLock();
      } catch (_e) {}
    }
  }
}

/* ============================================================================
 * STEP 2A: TELEGRAM ORDER ALERT
 * ============================================================================ */

function sendTelegramOrderAlert_(order, cfg) {
  if (!cfg.telegramBotToken || !cfg.telegramChatId) {
    return {
      ok: false,
      error: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID in Script Properties',
      note: 'TG:NO_CONFIG'
    };
  }

  var waGreeting = [
    'السلام عليكم ' + order.fullName + ' 👋',
    'تلقينا طلبك لمنتج ' + PRODUCT_NAME + ' ✅',
    'العرض: ' + order.offer,
    'الثمن: ' + order.price + ' درهم (الدفع عند الاستلام)',
    'المدينة: ' + order.city,
    'المرجو تأكيد العنوان لتجهيز الإرسالية اليوم 🚚'
  ].join('\n');

  var waUrl = 'https://wa.me/' + order.phone.wa + '?text=' + encodeURIComponent(waGreeting);
  var telUrl = 'tel:' + order.phone.e164;
  var headerPrefix = order.isTest ? '🧪 <b>[TEST]</b> ' : '';

  var lines = [
    headerPrefix + '🛍️ <b>طلب جديد — Confort Maman™</b>',
    '',
    '🆔 <b>Event ID:</b> <code>' + escapeHtml_(order.eventId) + '</code>',
    '👤 <b>الاسم:</b> ' + escapeHtml_(order.fullName),
    '📞 <b>الهاتف:</b> <a href="' + escapeHtml_(telUrl) + '">' + escapeHtml_(order.phone.local) + '</a>',
    '💬 <b>واتساب:</b> <a href="' + escapeHtml_(waUrl) + '">تأكيد الطلب عبر واتساب</a>',
    '📍 <b>المدينة:</b> ' + escapeHtml_(order.city),
    '📦 <b>العرض:</b> ' + escapeHtml_(order.offer),
    '💰 <b>الثمن:</b> <b>' + order.price + ' DH</b>',
    '🧷 <b>المقاس:</b> مقاس موحّد قابل للتعديل (Velcro) — الدفع عند الاستلام',
    '🕒 <b>التوقيت:</b> ' + escapeHtml_(order.dateCasablanca)
  ];

  var endpoint = 'https://api.telegram.org/bot' + cfg.telegramBotToken + '/sendMessage';
  var res = UrlFetchApp.fetch(endpoint, {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    payload: JSON.stringify({
      chat_id: cfg.telegramChatId,
      text: lines.join('\n'),
      parse_mode: 'HTML',
      disable_web_page_preview: true
    })
  });

  var code = res.getResponseCode();
  var body = res.getContentText();
  var parsed = safeJsonParse_(body);

  if (code >= 200 && code < 300 && parsed && parsed.ok === true) {
    return { ok: true, note: 'TG:OK' };
  }

  var reason = 'HTTP ' + code + ' — ' + truncate_(body, 300);
  return {
    ok: false,
    error: reason,
    note: 'TG:ERR(' + code + ')'
  };
}

/* ============================================================================
 * STEP 2B: INSTANT META CONVERSIONS API (CAPI) PURCHASE
 * ============================================================================ */

function sendMetaCapiPurchase_(order, cfg) {
  // Skip live CAPI dispatch for test orders unless META_TEST_EVENT_CODE is explicitly set
  if (order.isTest && !cfg.metaTestEventCode) {
    return {
      ok: true,
      skipped: true,
      note: 'CAPI:SKIP(TEST)'
    };
  }

  if (!cfg.metaPixelId || !cfg.metaCapiToken) {
    return {
      ok: false,
      skipped: false,
      error: 'Missing META_PIXEL_ID or META_CAPI_TOKEN in Script Properties',
      note: 'CAPI:NO_CONFIG'
    };
  }

  var nameParts = splitFullName_(order.fullName);
  var userData = {
    ph: [sha256Hex_(order.phone.wa)],
    country: [sha256Hex_('ma')]
  };

  var fnNorm = normalizeForMetaHash_(nameParts.firstName);
  if (fnNorm) {
    userData.fn = [sha256Hex_(fnNorm)];
  }

  var lnNorm = normalizeForMetaHash_(nameParts.lastName);
  if (lnNorm) {
    userData.ln = [sha256Hex_(lnNorm)];
  }

  var ctNorm = normalizeCityForMetaHash_(order.city);
  if (ctNorm) {
    userData.ct = [sha256Hex_(ctNorm)];
  }

  if (order.fbp) {
    userData.fbp = order.fbp;
  }
  if (order.fbc) {
    userData.fbc = order.fbc;
  }
  if (order.userAgent) {
    userData.client_user_agent = order.userAgent;
  }

  var eventPayload = {
    event_name: 'Purchase',
    event_id: order.eventId,
    event_time: Math.floor(Date.now() / 1000),
    action_source: 'website',
    user_data: userData,
    custom_data: {
      value: order.price,
      currency: 'MAD',
      content_name: PRODUCT_NAME,
      content_ids: [PRODUCT_ID],
      content_type: 'product',
      num_items: order.qty
    }
  };

  if (order.sourceUrl && /^https?:\/\//i.test(order.sourceUrl)) {
    eventPayload.event_source_url = order.sourceUrl;
  }

  var bodyObj = {
    data: [eventPayload]
  };

  if (cfg.metaTestEventCode) {
    bodyObj.test_event_code = cfg.metaTestEventCode;
  }

  var url =
    'https://graph.facebook.com/' +
    META_API_VERSION +
    '/' +
    encodeURIComponent(cfg.metaPixelId) +
    '/events?access_token=' +
    encodeURIComponent(cfg.metaCapiToken);

  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    payload: JSON.stringify(bodyObj)
  });

  var code = res.getResponseCode();
  var text = res.getContentText();
  var parsed = safeJsonParse_(text);

  if (code >= 200 && code < 300 && parsed && !parsed.error) {
    return {
      ok: true,
      skipped: false,
      testMode: Boolean(cfg.metaTestEventCode),
      note: cfg.metaTestEventCode ? 'CAPI:OK(TEST_CODE)' : 'CAPI:OK'
    };
  }

  var reason = 'HTTP ' + code + ' — ' + truncate_(text, 350);
  return {
    ok: false,
    skipped: false,
    testMode: Boolean(cfg.metaTestEventCode),
    error: reason,
    note: 'CAPI:ERR(' + code + ')'
  };
}

/* ============================================================================
 * TELEGRAM ERROR ALERT (Resilient with plain-text fallback)
 * ============================================================================ */

function sendTelegramErrorAlert_(stepName, errorReason, rawPayload) {
  try {
    var cfg = getConfig_();
    if (!cfg.telegramBotToken || !cfg.telegramChatId) {
      return false;
    }

    var timestamp = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
    var safeStep = String(stepName || 'Unknown Step');
    var safeReason = truncate_(String(errorReason || 'Unknown Error'), 600);
    var safeRaw = truncate_(String(rawPayload || '(empty)'), 1500);

    var htmlMessage = [
      '🚨 <b>Confort Maman™ — Backend Error Alert</b>',
      '',
      '⚠️ <b>Failed Step:</b> ' + escapeHtml_(safeStep),
      '❌ <b>Error:</b> <code>' + escapeHtml_(safeReason) + '</code>',
      '🕒 <b>Time:</b> ' + escapeHtml_(timestamp),
      '',
      '📦 <b>Raw Payload:</b>',
      '<pre>' + escapeHtml_(safeRaw) + '</pre>'
    ].join('\n');

    var endpoint = 'https://api.telegram.org/bot' + cfg.telegramBotToken + '/sendMessage';
    var res = UrlFetchApp.fetch(endpoint, {
      method: 'post',
      contentType: 'application/json',
      muteHttpExceptions: true,
      payload: JSON.stringify({
        chat_id: cfg.telegramChatId,
        text: htmlMessage,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });

    var code = res.getResponseCode();
    var parsed = safeJsonParse_(res.getContentText());
    if (code >= 200 && code < 300 && parsed && parsed.ok === true) {
      return true;
    }

    // Fallback to plain text if HTML parsing or formatting failed
    var plainMessage = [
      'ALERT: Confort Maman Backend Error',
      'Failed Step: ' + safeStep,
      'Error: ' + safeReason,
      'Time: ' + timestamp,
      'Raw Payload: ' + safeRaw
    ].join('\n');

    var fallbackRes = UrlFetchApp.fetch(endpoint, {
      method: 'post',
      contentType: 'application/json',
      muteHttpExceptions: true,
      payload: JSON.stringify({
        chat_id: cfg.telegramChatId,
        text: truncate_(plainMessage, 3800),
        disable_web_page_preview: true
      })
    });

    var fbCode = fallbackRes.getResponseCode();
    var fbParsed = safeJsonParse_(fallbackRes.getContentText());
    return Boolean(fbCode >= 200 && fbCode < 300 && fbParsed && fbParsed.ok === true);
  } catch (_fatalErr) {
    // Never allow error alerting to crash the main request lifecycle
    return false;
  }
}

/* ============================================================================
 * PARSING, VALIDATION & NORMALIZATION HELPERS
 * ============================================================================ */

/**
 * Parses incoming POST requests from:
 *  - fetch() with text/plain;charset=UTF-8 JSON
 *  - navigator.sendBeacon() with Blob (text/plain or application/json)
 *  - application/json
 *  - application/x-www-form-urlencoded / multipart form parameters
 */
function parseIncomingRequest_(e) {
  var rawPayload = '';
  if (e && e.postData) {
    if (typeof e.postData.contents === 'string') {
      rawPayload = e.postData.contents;
    } else if (typeof e.postData.getDataAsString === 'function') {
      try {
        rawPayload = String(e.postData.getDataAsString() || '');
      } catch (_readErr) {}
    }
  }

  // Strip optional UTF-8 BOM
  var trimmedRaw = rawPayload.replace(/^\uFEFF/, '').trim();
  if (trimmedRaw) {
    var parsedJson = safeJsonParse_(trimmedRaw);
    if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
      return { rawPayload: rawPayload, data: parsedJson };
    }
  }

  // Fallback for URL-encoded or form submissions (including payload=<json> field)
  if (e && e.parameter && Object.keys(e.parameter).length > 0) {
    if (typeof e.parameter.payload === 'string' && e.parameter.payload.trim()) {
      var nestedJson = safeJsonParse_(e.parameter.payload.trim());
      if (nestedJson && typeof nestedJson === 'object' && !Array.isArray(nestedJson)) {
        return { rawPayload: e.parameter.payload, data: nestedJson };
      }
    }
    var fallbackRaw = rawPayload || JSON.stringify(e.parameter);
    return { rawPayload: fallbackRaw, data: e.parameter };
  }

  // Secondary fallback: parse raw application/x-www-form-urlencoded string if e.parameter was empty
  if (trimmedRaw && trimmedRaw.indexOf('=') !== -1) {
    var formObj = parseFormUrlEncoded_(trimmedRaw);
    if (formObj && Object.keys(formObj).length > 0) {
      if (typeof formObj.payload === 'string' && formObj.payload.trim()) {
        var formNestedJson = safeJsonParse_(formObj.payload.trim());
        if (formNestedJson && typeof formNestedJson === 'object' && !Array.isArray(formNestedJson)) {
          return { rawPayload: formObj.payload, data: formNestedJson };
        }
      }
      return { rawPayload: rawPayload, data: formObj };
    }
  }

  return { rawPayload: rawPayload, data: null };
}

function parseFormUrlEncoded_(qs) {
  var out = {};
  var pairs = String(qs || '').split('&');
  for (var i = 0; i < pairs.length; i++) {
    var pair = pairs[i];
    if (!pair) continue;
    var eqIdx = pair.indexOf('=');
    var k = eqIdx === -1 ? pair : pair.substring(0, eqIdx);
    var v = eqIdx === -1 ? '' : pair.substring(eqIdx + 1);
    try {
      k = decodeURIComponent(k.replace(/\+/g, ' '));
      v = decodeURIComponent(v.replace(/\+/g, ' '));
    } catch (_decErr) {}
    if (k) out[k] = v;
  }
  return out;
}

function validateAndNormalizeOrder_(raw) {
  var errors = [];

  var rawEventId = sanitizeSingleLine_(
    raw.event_id || raw.eventId || raw.purchase_event_id || raw.order_id || raw.orderId || raw.id || '',
    128
  );
  var eventId = rawEventId || Utilities.getUuid();

  var fullName = sanitizeSingleLine_(raw.fullName || raw.full_name || raw.name || '', 120);
  if (fullName.length < 2) {
    errors.push('fullName_required');
  }

  var phone = normalizeMoroccanPhone_(raw.phone || raw.telephone || raw.tel || '');
  if (!phone.valid) {
    errors.push('invalid_moroccan_phone');
  }

  var city = sanitizeSingleLine_(raw.city || raw.ville || '', 100);
  if (city.length < 2) {
    errors.push('city_required');
  }

  // Server-enforced quantity, offer label, and strict 179/299 DH price (never trust client price)
  var rawQty =
    raw.qty !== undefined && raw.qty !== null && String(raw.qty).trim() !== ''
      ? raw.qty
      : raw.q;
  var qtyNum = parseInt(convertLocalizedDigits_(String(rawQty === undefined || rawQty === null ? '' : rawQty)), 10);
  if (qtyNum !== 1 && qtyNum !== 2) {
    var rawOfferStr = convertLocalizedDigits_(String(raw.offer || raw.pack || '')).trim();
    qtyNum =
      rawOfferStr.indexOf(String(PRICE_2X)) !== -1 ||
      rawOfferStr.charAt(0) === '2' ||
      /\b2\s*(x|pcs|pieces|قطعتين|قطع)\b/i.test(rawOfferStr)
        ? 2
        : 1;
  }
  var offerObj = OFFERS[qtyNum] || OFFERS[1];

  var fbp = sanitizeSingleLine_(raw.fbp || '', 200);
  var fbc = sanitizeSingleLine_(raw.fbc || '', 500);
  var userAgent = sanitizeSingleLine_(raw.user_agent || raw.userAgent || '', 500);
  var sourceUrl = sanitizeSingleLine_(
    raw.source_url || raw.event_source_url || raw.sourceUrl || '',
    2000
  );

  var isTest =
    raw.is_test === true ||
    raw.is_test === 'true' ||
    raw.is_test === '1' ||
    raw.is_test === 1 ||
    String(raw.src || '').trim().toLowerCase() === 'test' ||
    isTestName_(fullName);

  if (errors.length > 0) {
    return { ok: false, errors: errors };
  }

  var dateCasablanca = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');

  return {
    ok: true,
    order: {
      eventId: eventId,
      fullName: fullName,
      phone: phone,
      city: city,
      qty: offerObj.qty,
      offer: offerObj.label,
      price: offerObj.price,
      fbp: fbp,
      fbc: fbc,
      userAgent: userAgent,
      sourceUrl: sourceUrl,
      isTest: isTest,
      dateCasablanca: dateCasablanca
    }
  };
}

function convertLocalizedDigits_(str) {
  var eastern = '٠١٢٣٤٥٦٧٨٩';
  var persian = '۰۱۲۳۴۵۶۷۸۹';
  return String(str || '').replace(/[٠-٩۰-۹]/g, function (ch) {
    var i = eastern.indexOf(ch);
    if (i !== -1) return String(i);
    i = persian.indexOf(ch);
    return i !== -1 ? String(i) : ch;
  });
}

function normalizeMoroccanPhone_(input) {
  var cleaned = convertLocalizedDigits_(input)
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\s\-._()/]+/g, '')
    .trim();

  if (!cleaned) {
    return { valid: false, local: '', e164: '', wa: '' };
  }

  var hasPlus = cleaned.charAt(0) === '+';
  var digits = cleaned.replace(/\D/g, '');

  if (hasPlus && digits.indexOf('212') === 0) {
    digits = digits.substring(3);
  } else if (digits.indexOf('00212') === 0) {
    digits = digits.substring(5);
  } else if (digits.indexOf('2120') === 0 && digits.length === 13) {
    digits = digits.substring(3);
  } else if (digits.indexOf('212') === 0 && digits.length === 12) {
    digits = digits.substring(3);
  }

  if (/^[567]\d{8}$/.test(digits)) {
    digits = '0' + digits;
  }

  if (!/^0[567]\d{8}$/.test(digits)) {
    return { valid: false, local: '', e164: '', wa: '' };
  }

  var national = digits.substring(1); // 9 digits starting with 5, 6, or 7
  return {
    valid: true,
    local: digits,
    e164: '+212' + national,
    wa: '212' + national
  };
}

function isTestName_(name) {
  var trimmed = String(name || '').trim().toLowerCase();
  if (!trimmed) return false;
  return /(^|\s)(test|testing|qa|تست|تجربة|تجريبي)(\s|$)/i.test(trimmed);
}

/* ============================================================================
 * SECURITY, HASHING & UTILITY HELPERS
 * ============================================================================ */

/**
 * Prevents spreadsheet formula injection (CSV/Sheet injection) on untrusted strings.
 */
function safeCell_(val) {
  var str = String(val === null || val === undefined ? '' : val);
  if (/^[=+\-@\t\r]/.test(str)) {
    return "'" + str;
  }
  return str;
}

function sanitizeSingleLine_(val, maxLen) {
  var str = String(val === null || val === undefined ? '' : val)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxLen && str.length > maxLen) {
    str = str.substring(0, maxLen);
  }
  return str;
}

function splitFullName_(fullName) {
  var parts = String(fullName || '').trim().split(/\s+/);
  if (parts.length <= 1) {
    return { firstName: parts[0] || '', lastName: '' };
  }
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' ')
  };
}

function normalizeForMetaHash_(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s\-_.'"`!?,;:()\[\]{}\/\\0-9]+/g, '')
    .trim();
}

function normalizeCityForMetaHash_(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s\-_.'"`!?,;:()\[\]{}\/\\0-9]+/g, '')
    .trim();
}

function sha256Hex_(value) {
  var bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(value || ''),
    Utilities.Charset.UTF_8
  );
  var hex = [];
  for (var i = 0; i < bytes.length; i++) {
    var b = bytes[i];
    if (b < 0) b += 256;
    hex.push((b < 16 ? '0' : '') + b.toString(16));
  }
  return hex.join('');
}

function escapeHtml_(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function truncate_(str, maxLen) {
  var s = String(str || '');
  if (s.length <= maxLen) return s;
  return s.substring(0, maxLen) + '...[truncated]';
}

function safeJsonParse_(text) {
  try {
    return JSON.parse(text);
  } catch (_e) {
    return null;
  }
}

function formatError_(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  return err.message ? String(err.message) : String(err);
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ============================================================================
 * IDE TEST HELPERS (Run directly from Apps Script Editor to verify setup)
 * ============================================================================ */

/**
 * Verifies Google Sheet connection (SPREADSHEET_ID or active bound sheet)
 * and ensures the 'Confort_Maman_Orders' tab + header row exist.
 */
function testSheetConnection() {
  var cfg = getConfig_();
  var sheet = getOrCreateSheet_(cfg);
  var info = {
    ok: true,
    spreadsheetName: sheet.getParent().getName(),
    spreadsheetId: sheet.getParent().getId(),
    sheetName: sheet.getName(),
    lastRow: sheet.getLastRow(),
    prices: { 1: PRICE_1X, 2: PRICE_2X }
  };
  Logger.log('testSheetConnection result: ' + JSON.stringify(info));
  return info;
}

/**
 * Sends a test order notification to Telegram using current Script Properties.
 */
function testTelegramAlert() {
  var cfg = getConfig_();
  var sampleOrder = {
    eventId: 'test-ide-' + Utilities.getUuid().substring(0, 8),
    fullName: 'سلمى بنعلي (Test)',
    phone: normalizeMoroccanPhone_('0612345678'),
    city: 'الدار البيضاء',
    qty: 2,
    offer: OFFERS[2].label,
    price: OFFERS[2].price,
    isTest: true,
    dateCasablanca: Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss')
  };

  var result = sendTelegramOrderAlert_(sampleOrder, cfg);
  Logger.log('testTelegramAlert result: ' + JSON.stringify(result));
  return result;
}

/**
 * Sends a simulated error alert to Telegram to verify failure notifications.
 */
function testErrorAlert() {
  var samplePayload = JSON.stringify({
    event_id: 'test-err-001',
    fullName: 'Test User',
    phone: '0612345678',
    city: 'Casablanca',
    qty: 1,
    price: PRICE_1X
  });

  var ok = sendTelegramErrorAlert_(
    'Manual IDE Test',
    'Simulated failure to verify Telegram error alert delivery',
    samplePayload
  );
  Logger.log('testErrorAlert delivered: ' + ok);
  return ok;
}
