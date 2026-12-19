# Confort Maman™ — Mobile-First COD Landing Page (Morocco)

Production-ready, mobile-first Cash-on-Delivery (COD) landing page for **Confort Maman™ 3-in-1 Maternity Support Belt** (`179 DH` for 1 piece / `299 DH` for 2 pieces), designed for iOS Safari, Android WebView, and Facebook/Instagram/TikTok in-app browsers with a **Backup-First, Dispatch-Second** Google Apps Script backend.

## Project Architecture
- `index.html` — Semantic RTL Arabic (`lang="ar" dir="rtl"`) landing page with swipeable 4-image carousel, lazy-loaded MP4 product video (`preload="none"` + WebP poster), 3-field COD order form, inline Thank You state (zero auto-redirect), and 5-item FAQ accordion.
- `styles.css` — Mobile-first calm pharmacy-maternity stylesheet (zero `position: fixed`, `min-height: 100dvh`, `16px` inputs to prevent iOS Safari auto-zoom, LTR carousel viewport inside RTL layout, `>= 44px` tap targets).
- `app.js` — Deferred frontend controller: touch-swipe carousel, offer toggle (`179 DH` / `299 DH`), Moroccan phone normalization (including Eastern Arabic `٠-٩` & Persian `۰-۹` digits, `+212`/`00212`/`212`/9-digit), early `fbclid` → `_fbc` capture, UUID v4 `event_id` with retry reuse, single-endpoint `text/plain` JSON POST, deduplicated browser Meta Pixel `Purchase`, inline Thank You + `#newOrderBtn` reset, and manual WhatsApp fallback on network failure.
- `apps-script/Code.gs` — Single-endpoint Google Apps Script backend (**Step 1:** Google Sheets backup under `ScriptLock` + `CacheService` & Column B `Event_ID` deduplication; **Step 2:** isolated Telegram order alert + instant Meta CAPI `Purchase` with identical `event_id`, plus automatic Telegram error alerts on failure).
- `assets/` — Optimized WebP gallery (`product.webp`, `components.webp`, `belt-worn.webp`, `mesh-breathable.webp`), PNG OG/fallback (`product.png`), video poster (`video-poster.webp`), and product demo video (`product-demo.mp4`).

---

## Step 1: Deploy Backend on a New Clean Google Sheet (`apps-script/Code.gs`)

1. Create a **new blank Google Sheet** (e.g., `Confort Maman COD Orders`).
   - On the first order, `apps-script/Code.gs` automatically creates the `Confort_Maman_Orders` tab with the exact 9 columns:
     `Date | Event_ID | Nom | Telephone | Ville | Offre | Prix | Statut | Notes`
2. Open **Extensions → Apps Script**.
3. Delete any default code, paste the full contents of `apps-script/Code.gs`, and click **Save** (`Ctrl+S`).
4. Open **Project Settings (gear icon) → Script Properties** and add:
   - `TELEGRAM_BOT_TOKEN` *(required)* — Bot token from `@BotFather`
   - `TELEGRAM_CHAT_ID` *(required)* — Your personal, group, or channel numeric Chat ID
   - `META_CAPI_TOKEN` *(required for CAPI)* — Meta Conversions API System User Access Token
   - `META_PIXEL_ID` *(optional)* — Defaults to `1521469313162842`
   - `META_TEST_EVENT_CODE` *(optional)* — e.g. `TEST12345` for Meta Events Manager Test Events sandbox (leave unset in live production)
   - `SPREADSHEET_ID` *(optional)* — Only required if deployed as a standalone Apps Script instead of bound to a Sheet
5. Verify Telegram directly from the Apps Script editor:
   - Run `testTelegramAlert()` to authorize permissions and test order notifications.
   - Run `testErrorAlert()` to verify backend failure alerts.
6. Click **Deploy → New deployment**:
   - **Type:** Web app
   - **Execute as:** Me
   - **Who has access:** Anyone
   - Copy the resulting **`/exec` Web App URL**.
7. Verify health by opening `<YOUR_WEB_APP_URL>` in a browser — confirm `ok: true`, `hasTelegram: true`, and `hasCapi: true`.

---

## Step 2: Connect Frontend (`app.js`)

Open `app.js` and update `CONFIG.APPS_SCRIPT_URL` with your deployed `/exec` Web App URL:

```js
APPS_SCRIPT_URL: 'https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec',
```

- **Meta Pixel ID:** `1521469313162842` (configured in `index.html` and `app.js`, auto-disabled when `?test=1` is in the URL).
- **WhatsApp Support Number:** `212706828446` (`07 06 82 84 46`), used strictly as plain user-clicked `https://wa.me/212706828446?...` links (never auto-redirected).

---

## Key Safeguards
- **Backup-First Zero-Loss Pipeline:** Orders are written to Google Sheets **before** Telegram or Meta CAPI dispatch. If CAPI or Telegram fails, the Sheet row is still safely stored and a Telegram error alert (with failed step, error reason, and raw payload) is sent.
- **Pixel + CAPI Deduplication:** Browser Pixel `Purchase` (`{ eventID }`) and server Meta CAPI `Purchase` (`event_id`) share the exact same UUID v4 `event_id`. Retries reuse the same `event_id` so retries never create duplicate Sheet rows, Telegram alerts, or Meta events.
- **No Size Friction & Clean UX:** Strictly 3 inputs (`الاسم الكامل`, `رقم الهاتف`, `المدينة`) + 2-option offer toggle (`1 قطعة - 179 درهم` / `2 قطع - 299 درهم`), universal Velcro adjustability (`مقاس مرن قابل للتعديل بالـ Velcro — من الشهر 3 إلى الشهر 9 وبعد الولادة`), zero fake scarcity or reviews, and `< 350 KB` initial page weight before video play.
