# Confort Maman™ — Mobile-First COD Landing Page (Morocco)

Production-ready, ultra-fast Cash-on-Delivery (COD) landing page for **Confort Maman™ 3-in-1 Maternity Support Belt** (`199 DH` / `329 DH` for 2x), built with iOS Safari, Android WebView, and Facebook/Instagram/TikTok in-app browser safeguards and zero-loss Google Sheets + Telegram delivery.

## Project Files
- `index.html` — Complete single-page RTL Arabic landing page (embedded CSS + resilient dual-transport checkout JS).
- `Code.gs` — Google Apps Script backend with `LockService`, `order_id` deduplication, Google Sheets logging, and 1-tap Telegram HTML alerts.
- `assets/product.png` — Main hero visual (replace with your own `image_0df968.png` anytime by saving it over `assets/product.png`).

---

## Step 1: Deploy Google Sheets + Telegram Backend (`Code.gs`)

1. Create a new **Google Sheet** (e.g., `Confort Maman Orders`).
2. Go to **Extensions → Apps Script**.
3. Delete any existing code in `Code.gs` and paste the entire contents of `Code.gs` from this folder, then press **Ctrl+S**.
4. Configure Telegram credentials safely in **Project Settings (gear icon) → Script Properties**:
   - `TELEGRAM_BOT_TOKEN`: Your bot token from `@BotFather` (e.g. `123456789:AAH...`).
   - `TELEGRAM_CHAT_ID`: Your personal or group numeric Chat ID (e.g. `-1001234567890`).
   - *(Tip: Select `testTelegramAlert` in the editor toolbar and click **Run** to verify Telegram immediately.)*
5. Click **Deploy → New deployment**:
   - Type: **Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
   - Click **Deploy**, authorize permissions, and copy the resulting **`Web app URL`** (ends with `/exec`).
6. Test your deployment by opening `<YOUR_WEB_APP_URL>?action=health` in a browser — confirm `hasTelegramToken: true` and `hasTelegramChatId: true`.

---

## Step 2: Connect `index.html` (3 Lines to Edit)

Open `index.html` and find the `CONFIG` block near the top of the `<script>` tag (and Meta Pixel `<head>` snippet):

1. **Google Apps Script URL:**
   ```js
   const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec';
   ```
2. **WhatsApp Support Number** (international format without `+`):
   ```js
   const WHATSAPP_NUMBER = '212600000000';
   ```
3. **Meta Pixel ID:**
   Replace `YOUR_META_PIXEL_ID` in `<head>` with your real Meta Pixel ID (e.g. `1521469313162842`). `PageView`, `ViewContent`, `InitiateCheckout`, and deduplicated `Lead` (with `eventID: order_id`) fire automatically.

---

## Built-In Zero-Loss & Mobile Safeguards
- **No Size Friction:** Size is intentionally omitted from the form; `size_note: "تحديد المقاس في مكالمة التأكيد"` is automatically attached to every Sheet row and Telegram alert.
- **Dual-Transport + Retry Queue:** Every order submits via `fetch(..., { mode: 'no-cors', keepalive: true })` **and** `navigator.sendBeacon(...)` in parallel, backed by a `localStorage` exponential-backoff retry queue (up to 3 retries + reload recovery).
- **Server Deduplication:** `Code.gs` uses `LockService` + `CacheService` + Column B `Order ID` scan so parallel transports or retries never create duplicate rows or duplicate Telegram messages.
- **iOS & In-App Browser Ready:** `16px` inputs (prevents iOS Safari auto-zoom), `100dvh`, `48px+` tap targets with `touch-action: manipulation`, Eastern Arabic numeral auto-conversion (`٠١٢٣٤٥٦٧٨٩` → `0-9`), and automatic sticky bar hiding when typing or viewing `#order-form`.
