# Apps Script Web App — cập nhật `Status` cho `mode: post-reel`

`post-reel` không ghi Google Sheet bằng DOM nữa. Sau khi đăng thành công, `scripts/tool-mate.js` gọi HTTPS POST tới Apps Script Web App đã lưu trong `/setting` để đổi đúng cột `Status` (B) của tab `Via` thành `Đang làm`, rồi đọc lại gviz để xác minh.

## 1. Tạo webhook trên Google Sheet

1. Mở Google Sheet đã cấu hình trong `/setting` → **Tiện ích mở rộng → Apps Script**.
2. Dán đoạn code sau; thay `SECRET` bằng chuỗi bí mật dài (tối thiểu 8, nên 32+ ký tự in được). Có thể dùng `/setting` với `sheet_secret: auto` (hoặc chọn `auto` trong form `/setting`) để skill tự tạo secret và trả về cho bạn copy vào đây; khi đó không cần tự nghĩ secret:

```js
const SECRET = 'thay-bang-secret-dai-32-ky-tu';
const SHEET_NAME = 'Via';

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const body = JSON.parse((e.postData && e.postData.contents) || '{}');
    if (body.secret !== SECRET) return json({ok: false, error: 'unauthorized'});

    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(body.sheet || SHEET_NAME);
    if (!sh) return json({ok: false, error: 'sheet_not_found'});

    if (body.action === 'ping') {
      return json({ok: true, sheet: sh.getName(), rows: sh.getLastRow()});
    }

    const updates = Array.isArray(body.updates) ? body.updates : [];
    if (!updates.length) return json({ok: false, error: 'no_updates'});

    lock.waitLock(15000);
    const data = sh.getDataRange().getValues();
    const results = [];

    for (const item of updates) {
      const stt = String(item.stt ?? '').trim();
      const expected = String(item.expectedStatus ?? 'Chưa làm').trim();
      const next = String(item.status ?? 'Đang làm').trim();

      let rowIndex = -1;
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][0]).trim() === stt) { rowIndex = i; break; }
      }
      if (rowIndex < 0) {
        results.push({stt, ok: false, error: 'row_not_found'});
        continue;
      }
      const current = String(data[rowIndex][1]).trim();
      if (current !== expected) {
        results.push({stt, ok: false, error: 'status_mismatch', current, row: rowIndex + 1});
        continue;
      }
      sh.getRange(rowIndex + 1, 2).setValue(next);
      data[rowIndex][1] = next;
      results.push({stt, ok: true, row: rowIndex + 1, status: next});
    }
    return json({ok: results.every(r => r.ok), results});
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

4. Lưu cấu hình (không lưu secret vào file skill/chat log):

```text
/setting: sheet_webhook: https://script.google.com/macros/s/<deployment-id>/exec, sheet_secret: <SECRET>
```

## 2. Kiểm tra kết nối

Chạy lệnh chỉ đọc, không mở profile, không sửa Sheet:

```powershell
node scripts/tool-mate.js sheet-ping CONVERSATION
```

Kết quả đúng: `Webhook OK | profile: ... | sheet: Via | rows: <số hàng>`.

Lỗi thường gặp:

- `Missing sheet_webhook setting` / `Missing sheet_secret setting`: chưa lưu `/setting` hoặc backend fbtool.site chưa có 2 field mới.
- `sheet_webhook must be an https://script.google.com/macros/s/.../exec...`: URL sai, thiếu `/exec`, hoặc còn query string.
- `rejected sheet_secret (unauthorized)`: `sheet_secret` không khớp `SECRET` trong Apps Script.
- `could not open the Via sheet`: tab không tên đúng `Via`.
- `returned non-JSON response`: chưa chọn quyền truy cập **Anyone**, chưa cấp quyền, hoặc URL không phải bản deploy `/exec`.

## 3. Hợp đồng dữ liệu

Request `ping` (chỉ đọc):

```json
{"secret": "<SECRET>", "action": "ping", "sheet": "Via"}
```

Response: `{"ok": true, "sheet": "Via", "rows": 89}`.

Request `update` (một lần cho mỗi Via, chỉ gồm các Reel đã đăng thành công trong Via đó):

```json
{
  "secret": "<SECRET>",
  "action": "update",
  "sheet": "Via",
  "updates": [
    {"stt": "53", "idStory": "210", "expectedStatus": "Chưa làm", "status": "Đang làm"}
  ]
}
```

Response:

```json
{"ok": true, "results": [{"stt": "53", "ok": true, "row": 54, "status": "Đang làm"}]}
```

Apps Script tự tìm dòng theo **STT ở cột A**, nên không phụ thuộc thứ tự dòng; chỉ ghi cột B khi `Status` hiện tại đúng là `Chưa làm`. Nếu bạn đã sửa tay dòng đó, script trả `status_mismatch` và skill **không ghi đè**.

## 4. Luồng của skill

- `post-plan` kiểm tra có đủ `sheet_webhook` + `sheet_secret`, gọi `ping` (song song với tải `Via`/`Story`); thiếu/sai → báo và dừng trước khi mở profile.
- `post CONVERSATION RUN_DIR --cdp-port PORT --via VIA`: sau khi các page của Via đăng xong, gửi các kết quả thành công qua webhook (batch 1 lần), theo dõi redirect 302 của Apps Script, kiểm tra kết quả từng STT rồi đọc lại gviz xác nhận `Status = Đang làm`; các dòng đã xác minh vào `result.sheetUpdates`.
- Nếu webhook trả `unauthorized`, `status_mismatch`, `row_not_found`, lỗi mạng hoặc gviz chưa xác nhận: ghi `sheetErrors`, hiển thị `⚠️ Đã đăng · Lỗi Status: ...` trong bảng kết quả, không dùng DOM để sửa bù. Lỗi giống nhau lần 2 sẽ dừng theo quy tắc lỗi chung.
- Không cần đăng nhập Google/OpenCode browser cho `post-reel` nữa.
