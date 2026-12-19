# Apps Script Web App — ghi `Status` (post-reel) và `Link Mới` (auto-link)

Một Apps Script duy nhất phục vụ 2 mode:
- `mode: post-reel`: đổi cột `Status` (B) của tab `Via` thành `Đang làm`.
- `/stats-fanpage mode: auto-link`: ghi URL phần 2 vào cột `Link Mới` (K) của tab `Story` cố định.

Skill gọi HTTPS POST từ Node tới webhook đã lưu trong `/setting`; không ghi Google Sheet bằng DOM nữa.

## 1. Tạo webhook trên Google Sheet

Khi `/setting` đặt `sheet_secret` mới (nhập tay hoặc `auto`), skill tự gửi thêm file **`apps-script-webhook.gs`** (đã điền sẵn `const SECRET`) trong thư mục cuộc trò chuyện để bạn bấm vào copy toàn bộ nội dung dán vào Apps Script. File mẫu gốc nằm tại `assets/apps-script-webhook.gs`.

1. Mở Google Sheet đã cấu hình trong `/setting` → **Tiện ích mở rộng → Apps Script**.
2. Dán đoạn code sau (hoặc toàn bộ nội dung file `apps-script-webhook.gs` đã nhận); thay `SECRET` bằng chuỗi bí mật dài (tối thiểu 8, nên 32+ ký tự in được). Có thể dùng `/setting` với `sheet_secret: auto` (hoặc chọn `auto` trong form `/setting`) để skill tự tạo secret và trả về cho bạn copy vào đây:

```js
const SECRET = 'thay-bang-secret-dai-32-ky-tu';
const DEFAULT_SHEET = 'Via';

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function findRow(data, stt) {
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0] ?? '').trim() === String(stt)) return i;
  }
  return -1;
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const body = JSON.parse((e.postData && e.postData.contents) || '{}');
    if (body.secret !== SECRET) return json({ok: false, error: 'unauthorized'});

    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(String(body.sheet || DEFAULT_SHEET).trim());
    if (!sh) return json({ok: false, error: 'sheet_not_found'});
    if (body.action === 'ping') return json({ok: true, sheet: sh.getName(), rows: sh.getLastRow()});

    lock.waitLock(15000);
    const data = sh.getDataRange().getValues();
    const results = [];

    // post-reel: Via!B = Đang làm
    if (!body.action || body.action === 'update') {
      const updates = Array.isArray(body.updates) ? body.updates : [];
      if (!updates.length) return json({ok: false, error: 'no_updates'});
      for (const item of updates) {
        const stt = String(item.stt ?? '').trim();
        const expected = String(item.expectedStatus ?? 'Chưa làm').trim();
        const next = String(item.status ?? 'Đang làm').trim();
        const rowIndex = findRow(data, stt);
        if (rowIndex < 0) { results.push({stt, ok: false, error: 'row_not_found'}); continue; }
        const current = String(data[rowIndex][1] ?? '').trim();
        if (current !== expected) { results.push({stt, ok: false, error: 'status_mismatch', current, row: rowIndex + 1}); continue; }
        sh.getRange(rowIndex + 1, 2).setValue(next); // cột B: Status
        data[rowIndex][1] = next;
        results.push({stt, ok: true, row: rowIndex + 1, status: next});
      }
      return json({ok: results.every(r => r.ok), results});
    }

    // auto-link: Story!K = Link Mới
    if (body.action === 'update_links') {
      const links = Array.isArray(body.links) ? body.links : [];
      if (!links.length) return json({ok: false, error: 'no_links'});
      for (const item of links) {
        const stt = String(item.stt ?? '').trim();
        const link = String(item.link ?? '').trim();
        if (!/^https?:\/\//i.test(link)) { results.push({stt, ok: false, error: 'invalid_link'}); continue; }
        const rowIndex = findRow(data, stt);
        if (rowIndex < 0) { results.push({stt, ok: false, error: 'row_not_found'}); continue; }
        const currentLink = String(data[rowIndex][10] ?? '').trim();
        if (currentLink) { results.push({stt, ok: false, error: 'link_present', current: currentLink, row: rowIndex + 1}); continue; }
        sh.getRange(rowIndex + 1, 11).setValue(link); // cột K: Link Mới
        data[rowIndex][10] = link;
        results.push({stt, ok: true, row: rowIndex + 1, link});
      }
      return json({ok: results.every(r => r.ok), results});
    }

    return json({ok: false, error: 'unknown_action'});
  } catch (err) {
    return json({ok: false, error: String(err)});
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}
```

3. **Triển khai → Triển khai mới → Ứng dụng web**:
   - **Thực thi dưới tên:** Tôi (Me)
   - **Ai có quyền truy cập:** Bất kỳ ai (Anyone)
   - Bấm **Triển khai**, cấp quyền và copy URL kết thúc bằng `/exec`.

Mỗi lần sửa code Apps Script phải **Triển khai → Quản lý triển khai → sửa → Phiên bản: Phiên bản mới → Triển khai**; URL `/exec` giữ nguyên.

4. Lưu cấu hình (không lưu secret vào file skill/chat log):

```text
/setting: sheet_webhook: https://script.google.com/macros/s/<deployment-id>/exec, sheet_secret: <SECRET>
```

Có thể dùng `/setting` không tham số, nhập riêng 2 trường `sheet_webhook` và `sheet_secret`; ở `sheet_secret` chọn `auto` để skill tự tạo secret và trả về một lần cho bạn copy vào `const SECRET`.

## 2. Kiểm tra kết nối

Chỉ đọc, không mở profile, không sửa Sheet:

```powershell
node scripts/tool-mate.js sheet-ping CONVERSATION
```

Kết quả đúng: `Webhook OK | profile: ... | sheet: Via | rows: <số hàng>`.

Lỗi thường gặp:
- `Missing sheet_webhook setting` / `Missing sheet_secret setting`: chưa lưu `/setting` hoặc backend fbtool.site chưa có 2 field mới.
- `sheet_webhook must be an https://script.google.com/macros/s/.../exec...`: URL sai, thiếu `/exec` hoặc còn query string.
- `rejected sheet_secret (unauthorized)`: `sheet_secret` không khớp `SECRET` trong Apps Script (hoặc chưa cập nhật deployment bản mới).
- `could not open the requested sheet tab` / `sheet_not_found`: thiếu tab `Via` hoặc tab `Story` (tên 2 tab cố định, không cấu hình trong `/setting`).
- `returned non-JSON response`: chưa chọn quyền truy cập **Anyone**, chưa cấp quyền hoặc URL không phải bản deploy `/exec`.

## 3. Hợp đồng dữ liệu

Request `ping` (chỉ đọc):

```json
{"secret": "<SECRET>", "action": "ping", "sheet": "Via"}
```

Response: `{"ok": true, "sheet": "Via", "rows": 89}`.

Request `update` (post-reel, một lần mỗi Via):

```json
{
  "secret": "<SECRET>",
  "action": "update",
  "sheet": "Via",
  "updates": [{"stt": "53", "idStory": "210", "expectedStatus": "Chưa làm", "status": "Đang làm"}]
}
```

Response: `{"ok": true, "results": [{"stt": "53", "ok": true, "row": 54, "status": "Đang làm"}]}`.

Request `update_links` (auto-link, một lần cho các Story vừa đăng):

```json
{
  "secret": "<SECRET>",
  "action": "update_links",
  "sheet": "Story",
  "links": [{"stt": "204", "link": "https://storyify.../..."}]
}
```

Response: `{"ok": true, "results": [{"stt": "204", "ok": true, "row": 205, "link": "https://storyify.../..."}]}`.

An toàn: script tự tìm dòng theo **STT ở cột A**, không phụ thuộc thứ tự dòng.
- `update` chỉ ghi cột B khi `Status` hiện tại đúng `Chưa làm`; nếu bạn sửa tay → trả `status_mismatch`, không ghi đè.
- `update_links` chỉ ghi cột K khi ô `Link Mới` đang trống; nếu đã có link → trả `link_present`, không ghi đè.

## 4. Luồng của skill

- `post-plan` kiểm tra có đủ `sheet_webhook` + `sheet_secret`, gọi `ping` tab `Via`; thiếu/sai → báo và dừng trước khi mở profile.
- `post CONVERSATION RUN_DIR --cdp-port PORT --via VIA`: sau khi các page của Via đăng xong, gửi các kết quả thành công qua webhook (`action: "update"`), kiểm tra từng STT rồi đọc lại gviz xác nhận `Status = Đang làm`; kết quả đã xác minh vào `result.sheetUpdates`; lỗi vào `sheetErrors` và hiển thị `⚠️ Đã đăng · Lỗi Status: ...`.
- `auto-link-publish.js publish`: nếu đã cấu hình `sheet_webhook` + `sheet_secret`, sau khi đăng truyện sẽ gọi webhook `action: "update_links"` với `sheet = "Story"` (tab cố định), verify lại cột K bằng gviz; output có `sheetWrite.mode = "apps-script"` và từng result có `linkWritten`. Khi đó agent **không** mở Google Sheet để ghi `Link Mới` bằng DOM; nếu webhook chưa cấu hình, output có `sheetWrite.mode = "browser-dom"` và agent dùng quy trình ghi link bằng trình duyệt như cũ.
- Lỗi webhook (`unauthorized`, `sheet_not_found`, `status_mismatch`, `link_present`, lỗi mạng, verify fail) được ghi rõ trong kết quả; không tự sửa bù bằng DOM và không ghi đè dữ liệu người dùng đã sửa.
