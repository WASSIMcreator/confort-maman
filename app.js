/**
 * Confort Maman™ 3-in-1 — Mobile COD Landing Page Controller
 *
 * Responsibilities:
 *  1. Touch-swipe RTL-safe product gallery carousel (arrows, dots, thumbs, keyboard)
 *  2. Offer toggle (1 piece 179 DH / 2 pieces 299 DH) + live CTA price sync
 *  3. Moroccan phone normalization (Arabic/Persian numerals, +212/00212/212/9-digit) & inline validation
 *  4. Safe storage + early fbclid/_fbc capture + UUID v4 event_id with retry reuse
 *  5. Zero-loss order delivery: persistent pending queue (cm_pending_orders_v2 / cm_sent_orders_v2),
 *     3-attempt verified fetch with backoff + keepalive + 20s timeout, pagehide/visibilitychange
 *     sendBeacon safety net, and online/reload background queue recovery
 *  6. Instant browser Meta Pixel Purchase deduplicated via exact eventID
 *  7. Inline Thank You confirmation state (NEVER auto-redirects to WhatsApp) + network-failure WhatsApp fallback
 *  8. Accessible FAQ accordion
 */
(function () {
  'use strict';

  /* =========================================================================
     CONFIG — Replace APPS_SCRIPT_URL after deploying apps-script/Code.gs
     on your new clean Google Sheet as a Web App (Execute as: Me, Access: Anyone)
     ========================================================================= */
  var CONFIG = {
    // IMPORTANT: Replace this URL with your new Google Apps Script Web App /exec URL
    // after deploying apps-script/Code.gs on the new clean Google Sheet.
    APPS_SCRIPT_URL: 'https://script.google.com/macros/s/AKfycbw9bqHm5sMdjRlY6XCopMk5S5Fnhsn74mLirwllox8x_ef28kxWh0Ja46yyI-K9q96yYA/exec',
    META_PIXEL_ID: '1521469313162842',
    WHATSAPP_NUMBER: '212706828446',
    PRODUCT_NAME: 'Confort Maman 3-in-1',
    PRODUCT_ID: 'confort-maman-3in1',
    REQUEST_TIMEOUT_MS: 20000,
    MAX_RETRIES: 3,
    RETRY_BACKOFF_MS: [900, 1800],
    OFFERS: {
      1: { qty: 1, label: '1 قطعة - 179 درهم', price: 179 },
      2: { qty: 2, label: '2 قطع - 299 درهم', price: 299 }
    }
  };

  // Expose config on window for QA verification
  window.__CONFORT_MAMAN_CONFIG__ = CONFIG;

  /* =========================================================================
     SAFE STORAGE (Resilient in restricted FB / IG in-app WebViews)
     ========================================================================= */
  var memoryStore = Object.create(null);

  var safeStorage = {
    get: function (key) {
      try {
        var v = window.localStorage.getItem(key);
        if (v !== null) return v;
      } catch (_e1) {}
      try {
        var s = window.sessionStorage.getItem(key);
        if (s !== null) return s;
      } catch (_e2) {}
      return Object.prototype.hasOwnProperty.call(memoryStore, key) ? memoryStore[key] : null;
    },
    set: function (key, value) {
      var strVal = String(value);
      memoryStore[key] = strVal;
      try {
        window.localStorage.setItem(key, strVal);
      } catch (_e1) {}
      try {
        window.sessionStorage.setItem(key, strVal);
      } catch (_e2) {}
    },
    remove: function (key) {
      delete memoryStore[key];
      try {
        window.localStorage.removeItem(key);
      } catch (_e1) {}
      try {
        window.sessionStorage.removeItem(key);
      } catch (_e2) {}
    }
  };

  /* =========================================================================
     ZERO-LOSS PERSISTENT ORDER QUEUE, RETRY TRANSPORT & BEACON SAFETY NET
     ========================================================================= */
  var PENDING_ORDERS_KEY = 'cm_pending_orders_v2';
  var SENT_ORDERS_KEY = 'cm_sent_orders_v2';
  var PENDING_QUEUE_MAX = 20;
  var SENT_ORDERS_MAX = 50;
  var RECOVERY_MAX_ATTEMPTS = 5;
  var RECOVERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  var KEEPALIVE_MAX_BYTES = 64 * 1024;
  var MAX_RETRIES = CONFIG.MAX_RETRIES || 3;
  var RETRY_BACKOFF_MS = CONFIG.RETRY_BACKOFF_MS || [900, 1800];

  var isFlushingQueue = false;
  var activeSubmitEventId = null;

  function getUtf8ByteLength(str) {
    try {
      if (typeof TextEncoder === 'function') {
        return new TextEncoder().encode(str).length;
      }
    } catch (_e1) {}
    try {
      if (typeof Blob === 'function') {
        return new Blob([str]).size;
      }
    } catch (_e2) {}
    try {
      return unescape(encodeURIComponent(str)).length;
    } catch (_e3) {}
    return String(str || '').length * 3;
  }

  function readPendingQueue() {
    var raw = safeStorage.get(PENDING_ORDERS_KEY);
    if (!raw) return [];
    try {
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(function (entry) {
        return (
          entry &&
          entry.payload &&
          typeof entry.payload === 'object' &&
          entry.payload.event_id
        );
      });
    } catch (_e) {
      return [];
    }
  }

  function writePendingQueue(queue) {
    var list = Array.isArray(queue) ? queue : [];
    if (list.length > PENDING_QUEUE_MAX) {
      list = list.slice(list.length - PENDING_QUEUE_MAX);
    }
    try {
      safeStorage.set(PENDING_ORDERS_KEY, JSON.stringify(list));
    } catch (_e) {}
  }

  function readSentOrders() {
    var raw = safeStorage.get(SENT_ORDERS_KEY);
    if (!raw) return [];
    try {
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(function (id) {
        return typeof id === 'string' && id.length > 0;
      });
    } catch (_e) {
      return [];
    }
  }

  function writeSentOrders(list) {
    var ids = Array.isArray(list) ? list : [];
    if (ids.length > SENT_ORDERS_MAX) {
      ids = ids.slice(ids.length - SENT_ORDERS_MAX);
    }
    try {
      safeStorage.set(SENT_ORDERS_KEY, JSON.stringify(ids));
    } catch (_e) {}
  }

  function isOrderSent(eventId) {
    if (!eventId) return false;
    return readSentOrders().indexOf(String(eventId)) !== -1;
  }

  function removePendingOrder(eventId) {
    if (!eventId) return;
    var target = String(eventId);
    var queue = readPendingQueue();
    var next = queue.filter(function (entry) {
      return !(entry && entry.payload && String(entry.payload.event_id) === target);
    });
    if (next.length !== queue.length) {
      writePendingQueue(next);
    }
  }

  function enqueuePendingOrder(payload) {
    if (!payload || !payload.event_id) return;
    var eventId = String(payload.event_id);
    if (isOrderSent(eventId)) return;

    var queue = readPendingQueue();
    var now = Date.now();
    var existingIdx = -1;

    for (var i = 0; i < queue.length; i++) {
      if (queue[i] && queue[i].payload && String(queue[i].payload.event_id) === eventId) {
        existingIdx = i;
        break;
      }
    }

    if (existingIdx !== -1) {
      queue[existingIdx] = {
        payload: payload,
        attempts: 0,
        createdAt:
          typeof queue[existingIdx].createdAt === 'number' ? queue[existingIdx].createdAt : now
      };
    } else {
      queue.push({
        payload: payload,
        attempts: 0,
        createdAt: now
      });
    }

    writePendingQueue(queue);
  }

  function incrementPendingAttempt(eventId) {
    if (!eventId) return;
    var target = String(eventId);
    var queue = readPendingQueue();
    var changed = false;

    for (var i = 0; i < queue.length; i++) {
      if (queue[i] && queue[i].payload && String(queue[i].payload.event_id) === target) {
        queue[i].attempts = (typeof queue[i].attempts === 'number' ? queue[i].attempts : 0) + 1;
        changed = true;
        break;
      }
    }

    if (changed) {
      writePendingQueue(queue);
    }
  }

  function markOrderSent(eventId) {
    if (!eventId) return;
    var target = String(eventId);
    removePendingOrder(target);

    var sent = readSentOrders();
    if (sent.indexOf(target) === -1) {
      sent.push(target);
      writeSentOrders(sent);
    }
  }

  function postOrderVerified(payload) {
    return new Promise(function (resolve, reject) {
      var bodyStr;
      try {
        bodyStr = JSON.stringify(payload);
      } catch (serializeErr) {
        reject(serializeErr);
        return;
      }

      var controller =
        typeof window.AbortController === 'function' ? new window.AbortController() : null;
      var timeoutId = null;

      if (controller) {
        timeoutId = window.setTimeout(function () {
          try {
            controller.abort();
          } catch (_e) {}
        }, CONFIG.REQUEST_TIMEOUT_MS);
      }

      var fetchOptions = {
        method: 'POST',
        redirect: 'follow',
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8'
        },
        body: bodyStr
      };

      if (getUtf8ByteLength(bodyStr) < KEEPALIVE_MAX_BYTES) {
        fetchOptions.keepalive = true;
      }
      if (controller) {
        fetchOptions.signal = controller.signal;
      }

      var fetchPromise;
      try {
        fetchPromise = window.fetch(CONFIG.APPS_SCRIPT_URL, fetchOptions);
      } catch (syncErr) {
        if (timeoutId) window.clearTimeout(timeoutId);
        reject(syncErr);
        return;
      }

      fetchPromise
        .then(function (res) {
          if (timeoutId) window.clearTimeout(timeoutId);
          if (!res.ok) {
            throw new Error('HTTP_' + res.status);
          }
          return res.text();
        })
        .then(function (rawText) {
          var data = null;
          try {
            data = JSON.parse(rawText);
          } catch (_parseErr) {
            throw new Error('INVALID_JSON');
          }

          if (!data || data.ok !== true) {
            throw new Error((data && data.error) || 'SERVER_REJECTED');
          }

          resolve(data);
        })
        .catch(function (err) {
          if (timeoutId) window.clearTimeout(timeoutId);
          reject(err);
        });
    });
  }

  function delayMs(ms) {
    return new Promise(function (resolve) {
      window.setTimeout(resolve, ms);
    });
  }

  function submitOrderWithRetries(payload, onRetry) {
    function runAttempt(attempt) {
      if (attempt > 0 && typeof onRetry === 'function') {
        try {
          onRetry(attempt);
        } catch (_cbErr) {}
      }

      return postOrderVerified(payload).catch(function (err) {
        var isValidationErr = err && err.message === 'validation_failed';
        var canRetry = !isValidationErr && attempt + 1 < MAX_RETRIES;

        if (canRetry) {
          var wait =
            RETRY_BACKOFF_MS[attempt] !== undefined
              ? RETRY_BACKOFF_MS[attempt]
              : RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1] || 1800;
          return delayMs(wait).then(function () {
            return runAttempt(attempt + 1);
          });
        }

        throw err;
      });
    }

    return runAttempt(0);
  }

  function sendOrderBeacon(payload) {
    if (!payload || !payload.event_id) return false;
    var eventId = String(payload.event_id);
    if (isOrderSent(eventId)) return false;

    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        var bodyStr = JSON.stringify(payload);
        var beaconData =
          typeof Blob === 'function'
            ? new Blob([bodyStr], { type: 'text/plain;charset=UTF-8' })
            : bodyStr;
        return navigator.sendBeacon(CONFIG.APPS_SCRIPT_URL, beaconData);
      }
    } catch (_e) {}
    return false;
  }

  function flushPendingBeacons() {
    var queue = readPendingQueue();
    if (!queue.length) return;

    var now = Date.now();
    for (var i = 0; i < queue.length; i++) {
      var entry = queue[i];
      if (!entry || !entry.payload || !entry.payload.event_id) continue;
      var eid = String(entry.payload.event_id);
      if (isOrderSent(eid)) continue;

      var createdAt = typeof entry.createdAt === 'number' ? entry.createdAt : now;
      if (now - createdAt >= RECOVERY_MAX_AGE_MS) continue;

      sendOrderBeacon(entry.payload);
    }
  }

  function flushPendingQueue() {
    if (isFlushingQueue) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
    } catch (_e) {}

    var queue = readPendingQueue();
    if (!queue.length) return;

    var now = Date.now();
    var eligible = [];
    var kept = [];

    for (var i = 0; i < queue.length; i++) {
      var entry = queue[i];
      if (!entry || !entry.payload || !entry.payload.event_id) continue;
      var eid = String(entry.payload.event_id);

      // Remove already-confirmed entries
      if (isOrderSent(eid)) continue;

      var createdAt = typeof entry.createdAt === 'number' ? entry.createdAt : now;
      var age = now - createdAt;
      var attempts = typeof entry.attempts === 'number' ? entry.attempts : 0;

      // Drop stale entries older than 24h
      if (age >= RECOVERY_MAX_AGE_MS) continue;

      kept.push(entry);

      if (attempts < RECOVERY_MAX_ATTEMPTS && eid !== activeSubmitEventId) {
        eligible.push(entry);
      }
    }

    if (kept.length !== queue.length) {
      writePendingQueue(kept);
    }

    if (!eligible.length) return;

    isFlushingQueue = true;

    var chain = Promise.resolve();
    eligible.forEach(function (entry) {
      chain = chain.then(function () {
        var eid = String(entry.payload.event_id);
        if (isOrderSent(eid) || eid === activeSubmitEventId) {
          return;
        }
        try {
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            return;
          }
        } catch (_e) {}

        incrementPendingAttempt(eid);

        return postOrderVerified(entry.payload)
          .then(function (data) {
            var confirmedId = data && data.event_id ? String(data.event_id) : eid;
            markOrderSent(eid);
            if (confirmedId !== eid) {
              markOrderSent(confirmedId);
            }
          })
          .catch(function () {
            // Keep unconfirmed order in queue for future recovery
          });
      });
    });

    chain.then(
      function () {
        isFlushingQueue = false;
      },
      function () {
        isFlushingQueue = false;
      }
    );
  }

  function initOrderRecoveryListeners() {
    window.addEventListener('pagehide', function () {
      flushPendingBeacons();
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        flushPendingBeacons();
      }
    });

    window.addEventListener('online', function () {
      flushPendingQueue();
    });
  }

  /* =========================================================================
     ATTRIBUTION, COOKIES & UUID HELPERS
     ========================================================================= */
  function getQueryParam(name) {
    try {
      var params = new URLSearchParams(window.location.search);
      return params.get(name);
    } catch (_e) {
      var match = new RegExp('[?&]' + name + '=([^&]+)').exec(window.location.search);
      return match ? decodeURIComponent(match[1].replace(/\+/g, ' ')) : null;
    }
  }

  function getCookie(name) {
    try {
      var cookies = document.cookie ? document.cookie.split(';') : [];
      var prefix = name + '=';
      for (var i = 0; i < cookies.length; i++) {
        var c = cookies[i].trim();
        if (c.indexOf(prefix) === 0) {
          return decodeURIComponent(c.substring(prefix.length));
        }
      }
    } catch (_e) {}
    return '';
  }

  function setCookie(name, value, days) {
    try {
      var maxAge = (days || 90) * 86400;
      var secureAttr = window.location && window.location.protocol === 'https:' ? '; Secure' : '';
      document.cookie =
        name +
        '=' +
        encodeURIComponent(value) +
        '; path=/; max-age=' +
        maxAge +
        '; SameSite=Lax' +
        secureAttr;
    } catch (_e) {}
  }

  // Capture fbclid immediately on script execution into _fbc format: fb.1.<ms>.<fbclid>
  // Preserves existing _fbc timestamp if fbevents.js already set it for the same fbclid.
  (function captureFbclidEarly() {
    var fbclid = getQueryParam('fbclid');
    if (fbclid) {
      var cleanClid = String(fbclid).trim();
      if (cleanClid) {
        var suffix = '.' + cleanClid;
        var existingCookie = getCookie('_fbc');
        var existingStored = safeStorage.get('cm_fbc') || '';
        var fbcVal = '';

        if (
          existingCookie &&
          existingCookie.indexOf('fb.1.') === 0 &&
          existingCookie.slice(-suffix.length) === suffix
        ) {
          fbcVal = existingCookie;
        } else if (
          existingStored &&
          existingStored.indexOf('fb.1.') === 0 &&
          existingStored.slice(-suffix.length) === suffix
        ) {
          fbcVal = existingStored;
        } else {
          fbcVal = 'fb.1.' + Date.now() + suffix;
        }

        safeStorage.set('cm_fbc', fbcVal);
        if (existingCookie !== fbcVal) {
          setCookie('_fbc', fbcVal, 90);
        }
      }
    }
  })();

  function getFbp() {
    var cookieFbp = getCookie('_fbp');
    if (cookieFbp) {
      safeStorage.set('cm_fbp', cookieFbp);
      return cookieFbp;
    }
    return safeStorage.get('cm_fbp') || '';
  }

  function getFbc() {
    var cookieFbc = getCookie('_fbc');
    if (cookieFbc) {
      safeStorage.set('cm_fbc', cookieFbc);
      return cookieFbc;
    }
    return safeStorage.get('cm_fbc') || '';
  }

  function generateUUIDv4() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (_e1) {}

    try {
      if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
        var bytes = new Uint8Array(16);
        window.crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        var hex = [];
        for (var i = 0; i < 16; i++) {
          hex.push((bytes[i] + 0x100).toString(16).substring(1));
        }
        return (
          hex[0] + hex[1] + hex[2] + hex[3] + '-' +
          hex[4] + hex[5] + '-' +
          hex[6] + hex[7] + '-' +
          hex[8] + hex[9] + '-' +
          hex[10] + hex[11] + hex[12] + hex[13] + hex[14] + hex[15]
        );
      }
    } catch (_e2) {}

    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function isTestQuery() {
    return getQueryParam('test') === '1';
  }

  function isTestName(name) {
    var trimmed = String(name || '').trim().toLowerCase();
    if (!trimmed) return false;
    return /(^|\s)(test|testing|qa|تست|تجربة|تجريبي)(\s|$)/i.test(trimmed);
  }

  /* =========================================================================
     MOROCCAN PHONE NORMALIZATION & VALIDATION
     ========================================================================= */
  var EASTERN_ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
  var PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

  function convertLocalizedDigits(str) {
    return String(str || '').replace(/[٠-٩۰-۹]/g, function (ch) {
      var idx = EASTERN_ARABIC_DIGITS.indexOf(ch);
      if (idx !== -1) return String(idx);
      idx = PERSIAN_DIGITS.indexOf(ch);
      return idx !== -1 ? String(idx) : ch;
    });
  }

  function stripBidiAndSeparators(str) {
    return convertLocalizedDigits(str)
      .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
      .replace(/[\s\-._()/]+/g, '')
      .trim();
  }

  function normalizeMoroccanPhone(rawInput) {
    var cleaned = stripBidiAndSeparators(rawInput);
    if (!cleaned) {
      return { valid: false, normalized: '' };
    }

    // Keep optional leading '+' and digits only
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

    // If 9-digit number starting with 5, 6, or 7 -> prepend 0
    if (/^[567]\d{8}$/.test(digits)) {
      digits = '0' + digits;
    }

    var isValid = /^0[567]\d{8}$/.test(digits);
    return {
      valid: isValid,
      normalized: isValid ? digits : ''
    };
  }

  /* =========================================================================
     WHATSAPP MESSAGE BUILDERS (Plain wa.me links, NEVER auto-redirected)
     ========================================================================= */
  function buildThankYouWhatsAppUrl(order) {
    var lines = [
      'السلام عليكم، قمت بتأكيد طلبي لمنتج ' + CONFIG.PRODUCT_NAME + ' ✅',
      'رقم الطلب: ' + order.eventId,
      'الاسم: ' + order.fullName,
      'الهاتف: ' + order.phone,
      'المدينة: ' + order.city,
      'العرض: ' + order.offer.label,
      'المجموع: ' + order.offer.price + ' درهم (الدفع عند الاستلام)'
    ];
    return (
      'https://wa.me/' +
      CONFIG.WHATSAPP_NUMBER +
      '?text=' +
      encodeURIComponent(lines.join('\n'))
    );
  }

  function buildFallbackWhatsAppUrl(order) {
    var lines = [
      'السلام عليكم، أرغب في تأكيد طلبي لمنتج ' + CONFIG.PRODUCT_NAME + ':',
      'الاسم: ' + (order.fullName || '—'),
      'الهاتف: ' + (order.phone || '—'),
      'المدينة: ' + (order.city || '—'),
      'العرض: ' + order.offer.label,
      'الثمن: ' + order.offer.price + ' درهم (الدفع عند الاستلام)'
    ];
    return (
      'https://wa.me/' +
      CONFIG.WHATSAPP_NUMBER +
      '?text=' +
      encodeURIComponent(lines.join('\n'))
    );
  }

  /* =========================================================================
     1. TOUCH-SWIPE PRODUCT CAROUSEL (RTL-safe)
     ========================================================================= */
  function initCarousel() {
    var carousel = document.getElementById('productCarousel');
    var track = document.getElementById('carouselTrack');
    if (!carousel || !track) return;

    var slides = Array.prototype.slice.call(track.children);
    var total = slides.length;
    if (total === 0) return;

    var prevBtn = document.getElementById('carouselPrev');
    var nextBtn = document.getElementById('carouselNext');
    var counterEl = document.getElementById('carouselCounter');
    var dotsContainer = document.getElementById('carouselDots');
    var thumbsContainer = document.getElementById('carouselThumbs');

    var dots = dotsContainer
      ? Array.prototype.slice.call(dotsContainer.querySelectorAll('[data-slide]'))
      : [];
    var thumbs = thumbsContainer
      ? Array.prototype.slice.call(thumbsContainer.querySelectorAll('[data-slide]'))
      : [];

    var viewport = track.parentElement || carousel;
    var currentIndex = 0;

    function syncUI() {
      track.style.transform = 'translate3d(-' + currentIndex * 100 + '%, 0, 0)';

      if (counterEl) {
        counterEl.textContent = currentIndex + 1 + ' / ' + total;
      }

      for (var i = 0; i < dots.length; i++) {
        var dotIdx = parseInt(dots[i].getAttribute('data-slide'), 10);
        var dotActive = dotIdx === currentIndex;
        dots[i].classList.toggle('is-active', dotActive);
        if (dotActive) {
          dots[i].setAttribute('aria-current', 'true');
        } else {
          dots[i].removeAttribute('aria-current');
        }
      }

      for (var j = 0; j < thumbs.length; j++) {
        var thumbIdx = parseInt(thumbs[j].getAttribute('data-slide'), 10);
        var thumbActive = thumbIdx === currentIndex;
        thumbs[j].classList.toggle('is-active', thumbActive);
        if (thumbActive) {
          thumbs[j].setAttribute('aria-current', 'true');
          // Gently keep active thumbnail centered inside horizontal strip without scrolling page
          if (thumbsContainer && thumbsContainer.scrollWidth > thumbsContainer.clientWidth) {
            var thumbEl = thumbs[j];
            var targetLeft =
              thumbEl.offsetLeft -
              thumbsContainer.clientWidth / 2 +
              thumbEl.clientWidth / 2;
            try {
              thumbsContainer.scrollTo({ left: targetLeft, behavior: 'smooth' });
            } catch (_e) {
              thumbsContainer.scrollLeft = targetLeft;
            }
          }
        } else {
          thumbs[j].removeAttribute('aria-current');
        }
      }
    }

    function goTo(index) {
      currentIndex = ((index % total) + total) % total;
      track.style.transition = '';
      syncUI();
    }

    if (prevBtn) {
      prevBtn.addEventListener('click', function () {
        goTo(currentIndex - 1);
      });
    }

    if (nextBtn) {
      nextBtn.addEventListener('click', function () {
        goTo(currentIndex + 1);
      });
    }

    dots.forEach(function (dot) {
      dot.addEventListener('click', function () {
        var idx = parseInt(dot.getAttribute('data-slide'), 10);
        if (!isNaN(idx)) goTo(idx);
      });
    });

    thumbs.forEach(function (thumb) {
      thumb.addEventListener('click', function () {
        var idx = parseInt(thumb.getAttribute('data-slide'), 10);
        if (!isNaN(idx)) goTo(idx);
      });
    });

    // Keyboard Left/Right support when carousel or its children have focus
    if (!carousel.hasAttribute('tabindex')) {
      carousel.setAttribute('tabindex', '0');
    }
    carousel.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goTo(currentIndex - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        goTo(currentIndex + 1);
      }
    });

    // Touch swipe handling (vertical-scroll friendly)
    var startX = 0;
    var startY = 0;
    var lastDx = 0;
    var isTouching = false;
    var isHorizontal = null;

    viewport.addEventListener(
      'touchstart',
      function (e) {
        if (!e.touches || e.touches.length !== 1) {
          isTouching = false;
          isHorizontal = null;
          return;
        }
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        lastDx = 0;
        isTouching = true;
        isHorizontal = null;
      },
      { passive: true }
    );

    viewport.addEventListener(
      'touchmove',
      function (e) {
        if (!isTouching || !e.touches) return;
        if (e.touches.length > 1) {
          isTouching = false;
          isHorizontal = null;
          track.style.transition = '';
          syncUI();
          return;
        }
        var dx = e.touches[0].clientX - startX;
        var dy = e.touches[0].clientY - startY;
        var absDx = Math.abs(dx);
        var absDy = Math.abs(dy);

        if (isHorizontal === null) {
          if (absDx > 6 && absDx > absDy) {
            isHorizontal = true;
            track.style.transition = 'none';
          } else if (absDy > 6 && absDy >= absDx) {
            isHorizontal = false;
            return;
          } else {
            return;
          }
        }

        if (!isHorizontal) return;

        if (e.cancelable) {
          e.preventDefault();
        }

        lastDx = dx;
        var width = viewport.clientWidth || 1;
        var dragPct = (dx / width) * 100;
        var offsetPct = -currentIndex * 100 + dragPct;
        track.style.transform = 'translate3d(' + offsetPct + '%, 0, 0)';
      },
      { passive: false }
    );

    function finishTouch() {
      if (!isTouching) return;
      isTouching = false;
      track.style.transition = '';

      if (isHorizontal) {
        if (Math.abs(lastDx) > 40) {
          if (lastDx < 0) {
            goTo(currentIndex + 1);
          } else {
            goTo(currentIndex - 1);
          }
        } else {
          syncUI();
        }
      }

      isHorizontal = null;
      lastDx = 0;
    }

    viewport.addEventListener('touchend', finishTouch, { passive: true });
    viewport.addEventListener('touchcancel', finishTouch, { passive: true });

    // Initialize first frame
    syncUI();
  }

  /* =========================================================================
     2. COD ORDER FORM, OFFER TOGGLE, VALIDATION & SINGLE-ENDPOINT SUBMIT
     ========================================================================= */
  function initOrderFlow() {
    var form = document.getElementById('codForm');
    if (!form) return;

    var fullNameInput =
      document.getElementById('fullName') || form.querySelector('[name="fullName"]');
    var phoneInput =
      document.getElementById('phone') || form.querySelector('[name="phone"]');
    var cityInput =
      document.getElementById('city') || form.querySelector('[name="city"]');
    var honeypotInput =
      document.getElementById('hpWebsite') ||
      document.getElementById('hp_website') ||
      form.querySelector('[name="hp_website"], [name="website"]');

    var errFullName = document.getElementById('errFullName');
    var errPhone = document.getElementById('errPhone');
    var errCity = document.getElementById('errCity');

    var offerRadios = Array.prototype.slice.call(
      form.querySelectorAll('input[name="offer"]')
    );
    var offerOptions = Array.prototype.slice.call(
      form.querySelectorAll('.offer-option')
    );

    var submitBtn =
      document.getElementById('submitBtn') || form.querySelector('button[type="submit"]');
    var submitBtnText = document.getElementById('submitBtnText');

    var orderErrorBox = document.getElementById('orderErrorBox');
    var orderErrorMsg = document.getElementById('orderErrorMsg');
    var orderErrorWaBtn = document.getElementById('orderErrorWaBtn');

    var thankYouState = document.getElementById('thankYouState');
    var tyEventId = document.getElementById('tyEventId');
    var tyName = document.getElementById('tyName');
    var tyPhone = document.getElementById('tyPhone');
    var tyCity = document.getElementById('tyCity');
    var tyOffer = document.getElementById('tyOffer');
    var tyPrice = document.getElementById('tyPrice');
    var tyWaLink = document.getElementById('tyWaLink');
    var newOrderBtn = document.getElementById('newOrderBtn');
    var orderSection = document.getElementById('order-form');

    var isSubmitting = false;
    var hasTrackedInitiateCheckout = false;
    var pendingEventId = null;
    var pendingSignature = null;

    var isIOS =
      /iPad|iPhone|iPod/.test(navigator.userAgent || '') ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

    function scrollIntoViewInstant(el, block) {
      if (!el || typeof el.scrollIntoView !== 'function') return;
      try {
        el.scrollIntoView({ behavior: 'instant', block: block || 'nearest' });
      } catch (_e1) {
        try {
          el.scrollIntoView({ behavior: 'auto', block: block || 'nearest' });
        } catch (_e2) {}
      }
    }

    function dismissKeyboard() {
      try {
        var active = document.activeElement;
        if (
          active &&
          active !== document.body &&
          typeof active.blur === 'function' &&
          (form.contains(active) || /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName))
        ) {
          active.blur();
        }
      } catch (_e) {}
    }

    function isElementInVisualViewport(el) {
      if (!el || typeof el.getBoundingClientRect !== 'function') return true;
      var rect = el.getBoundingClientRect();
      var vv = window.visualViewport;
      var vh =
        vv && vv.height ? vv.height : window.innerHeight || document.documentElement.clientHeight;
      return rect.top >= 16 && rect.bottom <= vh - 20;
    }

    function focusFieldSafely(targetEl) {
      if (!targetEl) return;
      var keyboardAlreadyOpen =
        document.activeElement &&
        document.activeElement !== targetEl &&
        /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName);

      try {
        if (isIOS) {
          if (keyboardAlreadyOpen) {
            targetEl.focus({ preventScroll: true });
            if (!isElementInVisualViewport(targetEl)) {
              scrollIntoViewInstant(targetEl, 'center');
            }
          } else {
            // Let iOS WKWebView perform its single native keyboard slide + scroll without JS smooth-scroll collision
            targetEl.focus();
            window.setTimeout(function () {
              if (document.activeElement === targetEl && !isElementInVisualViewport(targetEl)) {
                scrollIntoViewInstant(targetEl, 'nearest');
              }
            }, 340);
          }
        } else {
          targetEl.focus({ preventScroll: true });
          if (!isElementInVisualViewport(targetEl)) {
            if (keyboardAlreadyOpen) {
              scrollIntoViewInstant(targetEl, 'center');
            } else {
              targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
          }
        }
      } catch (_e) {
        try {
          targetEl.focus();
        } catch (_e3) {}
      }
    }

    function getSelectedOffer() {
      var checked = form.querySelector('input[name="offer"]:checked');
      var rawVal = checked ? String(checked.value).trim() : '1';
      if (rawVal === '2' || rawVal === '299') {
        return CONFIG.OFFERS[2];
      }
      return CONFIG.OFFERS[1];
    }

    function updateSubmitButtonLabel() {
      var offer = getSelectedOffer();
      if (submitBtnText && !isSubmitting) {
        submitBtnText.textContent = 'تأكيد الطلب — ' + offer.price + ' درهم';
      }
    }

    function syncOfferUI() {
      var offer = getSelectedOffer();
      offerOptions.forEach(function (opt) {
        var radio = opt.querySelector('input[name="offer"]');
        var isSelected = radio ? radio.checked : false;
        opt.classList.toggle('is-selected', isSelected);
      });
      if (submitBtnText && !isSubmitting) {
        submitBtnText.textContent = 'تأكيد الطلب — ' + offer.price + ' درهم';
      }
    }

    function resetPendingEventId() {
      pendingEventId = null;
      pendingSignature = null;
    }

    function hideErrorBox() {
      if (!orderErrorBox) return;
      orderErrorBox.hidden = true;
      orderErrorBox.classList.remove('is-visible');
    }

    function showErrorBox(message, orderContext) {
      if (!orderErrorBox) return;
      dismissKeyboard();
      if (orderErrorMsg) {
        orderErrorMsg.textContent = message;
      }
      if (orderErrorWaBtn) {
        orderErrorWaBtn.href = buildFallbackWhatsAppUrl(orderContext);
      }
      orderErrorBox.hidden = false;
      orderErrorBox.classList.add('is-visible');
      if (isIOS) {
        scrollIntoViewInstant(orderErrorBox, 'nearest');
      } else {
        try {
          orderErrorBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } catch (_e) {}
      }
    }

    function setFieldError(inputEl, errorEl, message) {
      if (inputEl) {
        inputEl.classList.toggle('is-invalid', Boolean(message));
        inputEl.setAttribute('aria-invalid', message ? 'true' : 'false');
      }
      if (errorEl) {
        errorEl.textContent = message || '';
        errorEl.hidden = !message;
      }
    }

    function resetSubmitState() {
      isSubmitting = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.classList.remove('is-loading');
        submitBtn.setAttribute('aria-busy', 'false');
      }
      updateSubmitButtonLabel();
    }

    function fireInitiateCheckoutOnce() {
      if (hasTrackedInitiateCheckout) return;
      hasTrackedInitiateCheckout = true;
      if (isTestQuery()) return;

      var offer = getSelectedOffer();
      try {
        if (typeof window.fbq === 'function') {
          window.fbq('track', 'InitiateCheckout', {
            value: offer.price,
            currency: 'MAD',
            content_name: CONFIG.PRODUCT_NAME,
            content_ids: [CONFIG.PRODUCT_ID],
            content_type: 'product',
            num_items: offer.qty
          });
        }
      } catch (_e) {}
    }

    // Bind InitiateCheckout to first form focus or #heroCta click
    form.addEventListener('focusin', fireInitiateCheckoutOnce, { once: true });
    var heroCta = document.getElementById('heroCta');
    if (heroCta) {
      heroCta.addEventListener('click', fireInitiateCheckoutOnce);
    }

    // Offer toggle listeners
    offerRadios.forEach(function (radio) {
      radio.addEventListener('change', function () {
        resetPendingEventId();
        hideErrorBox();
        syncOfferUI();
      });
    });

    offerOptions.forEach(function (opt) {
      opt.addEventListener('click', function () {
        var radio = opt.querySelector('input[name="offer"]');
        if (radio && !radio.checked) {
          radio.checked = true;
          resetPendingEventId();
          hideErrorBox();
          syncOfferUI();
        }
      });
    });

    syncOfferUI();

    // Live Arabic/Persian digit conversion on phone input + inline error clearing + Enter-key flow
    if (phoneInput) {
      phoneInput.addEventListener('input', function () {
        var converted = convertLocalizedDigits(phoneInput.value);
        if (converted !== phoneInput.value) {
          var start = phoneInput.selectionStart;
          phoneInput.value = converted;
          if (typeof start === 'number') {
            try {
              phoneInput.setSelectionRange(start, start);
            } catch (_e) {}
          }
        }
        setFieldError(phoneInput, errPhone, '');
        hideErrorBox();
        resetPendingEventId();
      });

      phoneInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          var conv = convertLocalizedDigits(phoneInput.value);
          if (conv !== phoneInput.value) {
            phoneInput.value = conv;
          }
          var norm = normalizeMoroccanPhone(phoneInput.value);
          if (norm.valid) {
            phoneInput.value = norm.normalized;
          }
          focusFieldSafely(cityInput);
        }
      });
    }

    if (fullNameInput) {
      fullNameInput.addEventListener('input', function () {
        setFieldError(fullNameInput, errFullName, '');
        hideErrorBox();
        resetPendingEventId();
      });

      fullNameInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          focusFieldSafely(phoneInput);
        }
      });
    }

    if (cityInput) {
      cityInput.addEventListener('input', function () {
        setFieldError(cityInput, errCity, '');
        hideErrorBox();
        resetPendingEventId();
      });

      cityInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          if (typeof form.requestSubmit === 'function') {
            form.requestSubmit();
          } else {
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          }
        }
      });
    }

    if (honeypotInput) {
      honeypotInput.addEventListener('focus', function () {
        try {
          honeypotInput.blur();
        } catch (_e) {}
      });
    }

    // Reset button lock cleanly when returning via bfcache
    window.addEventListener('pageshow', function (e) {
      if (e && e.persisted) {
        resetSubmitState();
      }
    });

    function validateForm() {
      var firstInvalid = null;

      var fullNameVal = fullNameInput
        ? String(fullNameInput.value || '').replace(/\s+/g, ' ').trim()
        : '';
      if (fullNameVal.length < 2) {
        setFieldError(
          fullNameInput,
          errFullName,
          'المرجو إدخال الاسم الكامل (حرفين على الأقل).'
        );
        if (!firstInvalid) firstInvalid = fullNameInput;
      } else {
        setFieldError(fullNameInput, errFullName, '');
      }

      var phoneRaw = phoneInput ? phoneInput.value : '';
      var phoneRes = normalizeMoroccanPhone(phoneRaw);
      if (!phoneRes.valid) {
        setFieldError(
          phoneInput,
          errPhone,
          'المرجو إدخال رقم هاتف مغربي صحيح (مثال: 06XXXXXXXX أو 07XXXXXXXX).'
        );
        if (!firstInvalid) firstInvalid = phoneInput;
      } else {
        setFieldError(phoneInput, errPhone, '');
      }

      var cityVal = cityInput
        ? String(cityInput.value || '').replace(/\s+/g, ' ').trim()
        : '';
      if (cityVal.length < 2) {
        setFieldError(
          cityInput,
          errCity,
          'المرجو إدخال اسم المدينة.'
        );
        if (!firstInvalid) firstInvalid = cityInput;
      } else {
        setFieldError(cityInput, errCity, '');
      }

      if (firstInvalid) {
        focusFieldSafely(firstInvalid);
        return null;
      }

      return {
        fullName: fullNameVal,
        phone: phoneRes.normalized,
        city: cityVal,
        offer: getSelectedOffer()
      };
    }

    function showThankYouState(order, confirmedEventId) {
      if (tyEventId) tyEventId.textContent = confirmedEventId;
      if (tyName) tyName.textContent = order.fullName;
      if (tyPhone) tyPhone.textContent = order.phone;
      if (tyCity) tyCity.textContent = order.city;
      if (tyOffer) tyOffer.textContent = order.offer.label;
      if (tyPrice) tyPrice.textContent = order.offer.price + ' درهم';
      if (tyWaLink) {
        tyWaLink.href = buildThankYouWhatsAppUrl({
          eventId: confirmedEventId,
          fullName: order.fullName,
          phone: order.phone,
          city: order.city,
          offer: order.offer
        });
      }

      hideErrorBox();
      resetSubmitState();
      dismissKeyboard();

      form.hidden = true;
      form.classList.add('is-hidden');

      if (thankYouState) {
        thankYouState.hidden = false;
        thankYouState.classList.add('is-visible');
        scrollIntoViewInstant(thankYouState, 'start');
      }
    }

    if (newOrderBtn) {
      newOrderBtn.addEventListener('click', function () {
        form.reset();

        // Restore default offer (1 قطعة - 179 درهم)
        offerRadios.forEach(function (radio) {
          radio.checked = String(radio.value).trim() === '1';
        });

        setFieldError(fullNameInput, errFullName, '');
        setFieldError(phoneInput, errPhone, '');
        setFieldError(cityInput, errCity, '');
        resetPendingEventId();
        hideErrorBox();
        resetSubmitState();
        syncOfferUI();

        if (thankYouState) {
          thankYouState.hidden = true;
          thankYouState.classList.remove('is-visible');
        }

        form.hidden = false;
        form.classList.remove('is-hidden');

        var scrollTarget = orderSection || form;
        try {
          scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch (_e) {}
      });
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();

      // Double-submit lock
      if (isSubmitting) return;

      hideErrorBox();

      var validated = validateForm();
      if (!validated) return;

      dismissKeyboard();

      var offer = validated.offer;
      var signature = [
        validated.fullName.toLowerCase(),
        validated.phone,
        validated.city.toLowerCase(),
        offer.qty
      ].join('|');

      // Reuse exact same event_id on retries of the identical order signature
      if (!pendingEventId || pendingSignature !== signature) {
        pendingEventId = generateUUIDv4();
        pendingSignature = signature;
      }

      var eventId = pendingEventId;
      var testFlag = isTestQuery() || isTestName(validated.fullName);

      // Lock UI immediately
      isSubmitting = true;
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.classList.add('is-loading');
        submitBtn.setAttribute('aria-busy', 'true');
      }
      if (submitBtnText) {
        submitBtnText.textContent = 'جاري تأكيد الطلب...';
      }

      var getUtmSummary = function () {
        try {
          var sp = new URLSearchParams(window.location.search || '');
          return ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content']
            .map(function (k) {
              var v = sp.get(k);
              return v ? k.replace('utm_', '') + ':' + v : '';
            })
            .filter(Boolean)
            .join(' | ');
        } catch (_e) {
          return '';
        }
      };

      var sizeNote = 'مقاس مرن قابل للتعديل بالـ Velcro (من الشهر 3 إلى الشهر 9 وبعد الولادة)';
      var payload = {
        product: 'confort_maman',
        id: eventId,
        order_id: eventId,
        event_id: eventId,
        purchase_event_id: eventId,
        fullName: validated.fullName,
        full_name: validated.fullName,
        phone: validated.phone,
        city: validated.city,
        offer: offer.label,
        pack: offer.label,
        qty: offer.qty,
        q: offer.qty,
        price: offer.price,
        total: offer.price,
        totalPrice: offer.price,
        amount: offer.price,
        size_note: sizeNote,
        fbp: testFlag ? '' : getFbp(),
        fbc: testFlag ? '' : getFbc(),
        user_agent: navigator.userAgent || '',
        source_url: window.location.href,
        event_source_url: window.location.href,
        hp_website: honeypotInput ? String(honeypotInput.value || '') : '',
        is_test: testFlag,
        src: testFlag ? 'test' : getUtmSummary(),
        timestamp: new Date().toISOString()
      };

      // Persist unconfirmed order into cm_pending_orders_v2 BEFORE firing fetch
      enqueuePendingOrder(payload);
      activeSubmitEventId = eventId;

      submitOrderWithRetries(payload, function () {
        if (submitBtnText) {
          submitBtnText.textContent = 'جاري إعادة المحاولة...';
        }
      })
        .then(function (data) {
          activeSubmitEventId = null;

          var confirmedEventId = data.event_id || eventId;

          // Remove from pending queue and record in cm_sent_orders_v2 immediately
          markOrderSent(eventId);
          if (confirmedEventId !== eventId) {
            markOrderSent(confirmedEventId);
          }

          // Fire browser Meta Pixel Purchase IMMEDIATELY (deduplicated with CAPI via eventID)
          // - Skipped for honeypot-filtered requests and ?test=1 sessions
          // - Skipped for test names in live mode, but allowed when backend confirms META_TEST_EVENT_CODE sandbox
          if (!data.filtered && !isTestQuery() && (!testFlag || data.capi_test_mode === true)) {
            try {
              if (typeof window.fbq === 'function') {
                window.fbq(
                  'track',
                  'Purchase',
                  {
                    value: offer.price,
                    currency: 'MAD',
                    content_name: CONFIG.PRODUCT_NAME,
                    content_ids: [CONFIG.PRODUCT_ID],
                    content_type: 'product',
                    num_items: offer.qty
                  },
                  { eventID: confirmedEventId }
                );
              }
            } catch (_pixelErr) {
              // Never block Thank You UI
            }
          }

          // Clear retry cache after confirmed success
          resetPendingEventId();

          // Reveal inline Thank You confirmation (NEVER auto-redirect to WhatsApp)
          showThankYouState(validated, confirmedEventId);
        })
        .catch(function (err) {
          activeSubmitEventId = null;

          var isValidationErr = err && err.message === 'validation_failed';
          if (isValidationErr) {
            removePendingOrder(eventId);
          } else {
            // Keep order in cm_pending_orders_v2 and fire a last-resort sendBeacon
            sendOrderBeacon(payload);
          }

          // Unlock form for clean manual retry with the exact same event_id
          resetSubmitState();

          var isTimeout = err && err.name === 'AbortError';
          var msg = isTimeout
            ? 'استغرق إرسال الطلب وقتاً أطول من المعتاد بسبب ضعف الاتصال. المرجو الضغط مرة أخرى لإعادة المحاولة أو تأكيد طلبك مباشرة عبر واتساب.'
            : 'تعذّر إرسال الطلب حالياً بسبب مشكلة في الاتصال. المرجو إعادة المحاولة أو تأكيد طلبك مباشرة عبر واتساب.';

          showErrorBox(msg, validated);
        });
    });
  }

  /* =========================================================================
     3. FAQ ACCORDION
     ========================================================================= */
  function initFaqAccordion() {
    var buttons = document.querySelectorAll('#faqList .faq-q');
    if (!buttons || buttons.length === 0) return;

    Array.prototype.forEach.call(buttons, function (btn) {
      btn.addEventListener('click', function () {
        var expanded = btn.getAttribute('aria-expanded') === 'true';
        var nextExpanded = !expanded;

        btn.setAttribute('aria-expanded', nextExpanded ? 'true' : 'false');

        var panel = null;
        var controlsId = btn.getAttribute('aria-controls');
        if (controlsId) {
          panel = document.getElementById(controlsId);
        }
        if (!panel && btn.nextElementSibling && btn.nextElementSibling.classList.contains('faq-a')) {
          panel = btn.nextElementSibling;
        }
        if (!panel && btn.parentElement) {
          panel = btn.parentElement.querySelector('.faq-a');
        }

        if (panel) {
          panel.hidden = !nextExpanded;
        }

        if (btn.parentElement) {
          btn.parentElement.classList.toggle('is-open', nextExpanded);
        }
      });
    });
  }

  /* =========================================================================
     BOOTSTRAP
     ========================================================================= */
  function init() {
    initCarousel();
    initOrderFlow();
    initFaqAccordion();
    initOrderRecoveryListeners();
    flushPendingQueue();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
