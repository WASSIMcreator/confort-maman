# Confort Maman™ — Deployment Guide (Sheet `15...` & 179/299 DH Fix)

## علاش Telegram كان كيبان فيه 199 DH؟ / Why Telegram Showed 199 DH
الموقع (`app.js`) كيصيفط **179 DH (1x)** و **299 DH (2x)**، ولكن السيرفر القديم اللي مـديبلويي دابا فـ Google Cloud (`al-baraka-cod-backend`) مازال فيه الأثمنة القديمة **`199 / 329`** مكتوبة لداخل (hardcoded server-side)، وكيعوّض بها ثمن الفورم قبل ما يصيفط رسالة Telegram.

> **English:** The frontend (`app.js`) already sends `179 / 299 DH`, but the previously deployed `al-baraka-cod-backend` Web App on Google Cloud still has `199 / 329` hardcoded server-side and overrides the price before sending the Telegram alert.

عندك جوج اختيارات واضحين باش تحل المشكل نهائياً:

---

## Option 1: Dedicated Clean Sheet `15...` (موصى به — Recommended)

هذا هو الحل الأنظف والأكثر أماناً (Backup-First فـ Sheet خاص بـ Confort Maman + حماية ضد تكرار الطلبات من `fetch` + `sendBeacon` + 3x retries + Meta CAPI + تنبيهات الأخطاء فـ Telegram).

### الخطوات / Step-by-Step:
1. **فتح Sheet `15...`:**
   - افتح Google Sheet الخاص بـ Confort Maman (اللي الـ ID ديالو كيبدا بـ `15...`).
   - من القائمة الفوق: **Extensions → Apps Script** (`الإضافات ← Apps Script`).
2. **لصق الكود الجديد:**
   - امسح الكود الافتراضي، وانسخ كامل محتوى الملف `apps-script/Code.gs` ولصقو تما، ثم اضغط **Save** (`Ctrl+S`).
   - *(اختياري)* إيلا كان السكريبت مستقل (standalone) أو بغيتي تربطو بشكل صريح بالـ Sheet، حط الـ ID ديال Sheet (`15...` من رابط الـ Sheet بين `/d/` و `/edit`) إما فـ `SPREADSHEET_ID` داخل Script Properties أو فـ `DEFAULT_SPREADSHEET_ID` فـ أعلى `Code.gs`. إيلا كان مربوط مباشرة بالـ Sheet، تقدر تخليه خاوي وكيخدم أوتوماتيكياً.
3. **إعداد Script Properties:**
   - اضغط على **Project Settings (⚙️)** ← أنزل لـ **Script Properties** ← **Add script property**:
     | Property | Value |
     | --- | --- |
     | `TELEGRAM_BOT_TOKEN` | التوكن ديال البوت من `@BotFather` |
     | `TELEGRAM_CHAT_ID` | الـ Chat ID ديال التليغرام فين كيجيوك الطلبات |
     | `META_CAPI_TOKEN` | Meta Conversions API System User Access Token |
     | `SPREADSHEET_ID` *(اختياري)* | Sheet `15...` ID (اتركه فارغاً إذا كان مربوطاً بالـ Sheet) |
     | `META_PIXEL_ID` *(اختياري)* | افتراضياً `1521469313162842` |
     | `META_TEST_EVENT_CODE` *(اختياري)* | للتجربة فـ Meta Events Manager فقط (احذفه فـ Live) |
   - اضغط **Save script properties**.
4. **اختبار سريع وتفعيل الصلاحيات (اختياري لكن مهم):**
   - فـ محرر Apps Script اختار الدالة `testSheetConnection` واضغط **Run** (وافق على الصلاحيات)، ثم جرب `testTelegramAlert` باش تتأكد رسالة Telegram كتوصل بالثمن الصحيح (**299 DH**).
5. **نشر الـ Web App (Deploy):**
   - اضغط **Deploy → New deployment** ← اختار Type: **Web app**.
   - **Execute as:** `Me`
   - **Who has access:** `Anyone`
   - اضغط **Deploy** وانسخ رابط الـ Web App اللي كينتهي بـ `/exec`.
6. **تأكيد التشغيل من المتصفح (Health Check):**
   - افتح هذا الرابط فـ المتصفح:
     ```text
     https://script.google.com/macros/s/YOUR_NEW_DEPLOYMENT_ID/exec?action=health
     ```
   - تأكد أن الجواب فيه:
     ```json
     {
       "ok": true,
       "service": "confort-maman-cod",
       "sheet": "Confort_Maman_Orders",
       "prices": { "1": 179, "2": 299 },
       "hasTelegram": true
     }
     ```
7. **تحديث الموقع (`app.js`):**
   - افتح `app.js` وعدّل `CONFIG.APPS_SCRIPT_URL` بالرابط الجديد `/exec`، ثم ارفع التحديث للموقع.

---

## Option 2: Quick 30-Second Fix in Existing `al-baraka-cod-backend`

إيلا بغيتي تصلح الثمن فـ 30 ثانية بدون ما تبدّل رابط الـ Web App فـ `app.js`:

1. افتح مشروع Google Apps Script القديم **`al-baraka-cod-backend`**.
2. دير بحث (`Ctrl+F`) على **`199`** و **`329`** داخل إعدادات المنتج `confort_maman`.
3. بدّل **`199` ← `179`** و **`329` ← `299`** (فـ الأرقام و فـ نص العرض `1 قطعة - 179 درهم` / `2 قطع - 299 درهم`) واضغط **Save** (`Ctrl+S`).
4. **مهم جداً (بدون هاد الخطوة التغيير ما كيتفعلش!):**
   - اضغط **Deploy → Manage deployments**
   - اضغط على أيقونة التعديل (**✏️ Edit**)
   - فـ **Version** اختار **New version**
   - اضغط **Deploy**.

> ⚠️ **ملاحظة:** مجرد الضغط على Save ما كيبدّلش النسخة اللي خدامة على رابط `/exec`. خاص ضروري **Manage deployments → ✏️ → New version → Deploy**.
