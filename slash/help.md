# `/help`

Show the fb-tool quick reference. Start the timer as usual, print the three tables below verbatim (in Vietnamese), then print the elapsed line. Do not call any site, Google or Facebook API.

## Lệnh

| Lệnh | Công dụng | Ví dụ |
|---|---|---|
| `/help` | Hiện bảng hướng dẫn này | `/help` |
| `/set-username` | Đăng ký username mới hoặc đổi tên profile của chat; dữ liệu đi theo tên mới. Tên viết liền, chữ thường a–z và số | `/set-username fanpage01` |
| `/setting` | Lưu cấu hình của profile: `apiweb` (token OnePublish), `excel` (link Google Sheets; luôn dùng 2 tab cố định `Story` và `Via`), `keyproxy` (khóa CloudSale, dùng khi mở profile MateLogin gặp proxy chết để đổi IP gốc), `folder_video` (thư mục lưu video trên máy, tuỳ chọn; bắt buộc để dùng `/tool-mate: mode: post-reel`), `sheet_webhook` (URL Apps Script Web App `/exec`, trường riêng; ghi `Status` tab `Via` cho `post-reel` và `Link Mới` tab `Story` cho `auto-link`) và `sheet_secret` (secret trùng `SECRET` trong Apps Script, trường riêng; nhập `auto` để hệ thống tự tạo và gửi một lần kèm hướng dẫn Apps Script). Gõ `/setting` rồi Enter sẽ mở form local ẩn mật khẩu, lưu thẳng lên fbtool.site, tự báo kết quả trên form rồi tự đóng và nhắn kết quả vào chat; sau khi lưu sẽ kiểm tra lại từng trường đã nhập có hoạt động không và báo cần sửa nếu lỗi | `/setting` |
| `/link-profile` | Liên kết chat hoặc phiên OpenCode khác vào profile đang có (chủ profile duyệt) | `/link-profile fanpage01 opencode:SESSION_ID` |
| `/stats-fanpage` | Đo Views Reel và Followers; dán link Page bên dưới hoặc để trống dùng danh sách đã lưu; có thể kết hợp nhiều mode; đọc được Page công khai khi Facebook không đăng nhập (không ép đăng nhập, tự đóng lời nhắc đăng nhập và thử bản mobile công khai 1 lần nếu cần); biểu đồ “Views theo lần thống kê” luôn tính tổng Views và giữ lịch sử khi Page lỗi/đổi danh sách Page (Page lỗi giữ số liệu lần trước); tự mở thêm tab Facebook nền cho đủ worker theo số Page (<10 Page: 1 worker, từ 10 Page: 2 worker; tối đa 2, không dùng 3); nếu Facebook báo truy cập bất thường/thao tác quá nhanh thì chờ 2 phút rồi chạy tiếp cùng lượt với tối đa 1 worker | `/stats-fanpage https://www.facebook.com/...` |
| `/stats-fanpage mode: active-status` | Thống kê các Page có `Status = Đang làm` trong tab `Via` của Google Sheets (`excel`); bỏ qua link Page gửi kèm | `/stats-fanpage mode: active-status` |
| `/stats-fanpage mode: auto-link` | Thống kê xong tự tạo ảnh + đăng truyện cho Reel ☣️: tra Page theo cột `Name page` ở tab `Via`, lấy `Id Story` làm STT ở tab `Story`, rồi ghi link phần 2 vào cột `Link Mới` | `/stats-fanpage mode: auto-link` |
| `/auto-update-link` | Rà các Reel ☣️ đã lưu, tìm link do Page đăng và đổi sang ✅. Không đo lại Views. Nếu người dùng yêu cầu chuyển trực tiếp các Reel ☣️ được chỉ định (hoặc tất cả) sang ✅ mà không cần quét bình luận, bỏ qua trình duyệt và dùng `scripts/auto-link-direct.js` | `/auto-update-link` |
| `/tool-mate: mode: link-reel` | Bình luận nội dung `FULL TITLE` cho từng Reel ☣️ theo Sheet `Via`/`Story` bằng profile MateLogin, chờ 3 giây sau mỗi bình luận đã xác nhận rồi mới tiếp tục, cuối cùng cập nhật báo cáo ☣️ → ✅ một lần | `/tool-mate: mode: link-reel` |
| `/tool-mate: mode: post-reel` | Đăng thước phim từ video trong `folder_video` theo Sheet `Via`/`Story` bằng profile MateLogin (tuần tự theo Via), rồi cập nhật cột `Status` thành `Đang làm` qua Apps Script Web App; giãn nhịp như người thật (nghỉ ngẫu nhiên 0,9–2,4 giây trước thao tác chính, chờ duyệt cuối 7–10 giây sau khi nút Đăng sáng rồi kiểm tra lại mới bấm, nghỉ 10–15 giây giữa các trang trong cùng Via; tự rút ngắn mô tả xuống dưới 2450 ký tự nếu Facebook báo quá dài rồi thử lại); nếu 1 Via gặp lỗi phía Facebook (checkpoint/xác minh hoặc Facebook từ chối đăng) thì bỏ qua Via đó và chạy tiếp Via khác, không dừng cả lượt; đồng thời tự đổi cột `Status` của tất cả các trang thuộc Via đó sang `Tạm ngưng` qua Apps Script webhook và kiểm tra lại; lỗi UI/kỹ thuật (khung cắt không hiện, nút đăng bị che, lỗi proxy/mở profile...) chỉ báo ở kết quả cuối, không đổi Status; kết quả báo dạng bảng gọn | `/tool-mate: mode: post-reel` |
| `/tool-mate: mode: reup-reel` | Reup thước phim đã đăng của Page có `Status = Đang làm` trong tab `Via` (khớp `Id Story` với `Story.STT`, khớp `Via` với profile MateLogin): lấy Reel mới nhất, hoặc Reel gốc cuối danh sách nếu Reel mới nhất đã mất >25% thời lượng gốc; cắt đầu 0,10–0,60s/đuôi 0,30–1,70s tính từ mép toàn timeline; chọn `Dọc – Cắt thủ công` ngay rồi chờ tối đa 2s, nếu video chưa hiện thì thử `Original` → `Dọc – Cắt thủ công` tối đa 5 lần; crop 0–0,05 inch (30% không crop); giãn nhịp như người thật (nghỉ ngẫu nhiên 0,9–2,4 giây trước khi mở menu tạo Reel và bấm Tiếp; duyệt cuối 1,5–4 giây sau khi nút đăng sáng rồi kiểm tra lại mới bấm đúng một lần; nghỉ 10–15 giây sau mỗi Page thành công trong cùng Via); bỏ tick Stories, chỉ đăng Reels; gom toàn bộ Page của 1 Via/chạy cùng profile rồi mới sang Via khác; nếu 1 Via gặp lỗi phía Facebook (checkpoint/xác minh hoặc Facebook từ chối đăng) thì bỏ qua Via đó (checkpoint giữ profile mở) và chạy tiếp Via khác, không dừng cả lượt; đồng thời tự đổi cột `Status` của tất cả các trang thuộc Via đó sang `Tạm ngưng` qua Apps Script webhook và kiểm tra lại; lỗi UI/kỹ thuật (khung cắt không hiện, nút đăng bị che, lỗi proxy/mở profile...) chỉ báo ở kết quả cuối, không đổi Status. Tự bấm Rời khỏi nếu có bảng xác nhận | `/tool-mate: mode: reup-reel` |

## Mode `auto-link` cần gì

| Cần | Ở đâu |
|---|---|
| `apiweb`, `excel` (tab cố định `Story`/`Via`) | `/setting` |
| `sheet_webhook`, `sheet_secret` (tuỳ chọn — nếu có sẽ ghi `Link Mới` qua Apps Script, không cần Google Sheet UI) | `/setting` |
| Đăng nhập Google trên trình duyệt OpenCode | Tab Google Sheets mở được và có quyền sửa (chỉ cần khi không dùng webhook) |
| Khóa ảnh Argolink | Dashboard fbtool.site → icon `f` → **Cấu hình API** → **Image Seedream 5.5** |

## Quy tắc chung

| Quy tắc | Chi tiết |
|---|---|
| Gõ lệnh | Gõ `/` để chọn lệnh; tham số ghi cách ra sau tên lệnh |
| Nhiều mode | Ghi nhiều `mode:` trong 1 lần dùng; các mode chạy lần lượt theo thứ tự, mode không hỗ trợ báo lỗi và dừng |
| Trình duyệt | `/stats-fanpage` (mọi mode) và `/auto-update-link` (quét bình luận thông thường) luôn chạy trong OpenCode browser; không thay bằng MateLogin/CDP hay dữ liệu tự tạo. Ngoại lệ: người dùng yêu cầu chuyển trực tiếp ☣️ sang ✅ thì không mở trình duyệt, dùng `scripts/auto-link-direct.js` |
| Thao tác an toàn | `/tool-mate` dùng input CDP thật (`Input.dispatchMouseEvent` cho click/kéo, `Input.insertText` sau khi chọn toàn bộ bằng bàn phím thật) ở các bước quan trọng; không dùng `.click()` DOM. Nếu cửa sổ nhỏ hơn 1920×1080 (màn hình nhỏ, scale Windows, zoom), tự chuẩn viewport lên tối thiểu 1920×1080 rồi vẫn cuộn/tìm điểm click không bị che cho từng nút |
| Không ghi đè | Khi gắn link chỉ ghi cột `Link Mới` (K); không sửa `Title Facebook` hay cột khác |
| Lưu trữ | Profile và `/setting` lưu trên fbtool.site; mỗi chat OpenCode có binding riêng |
| Bỏ qua | Reel không có ☣️ hoặc hàng đã có link thì bỏ qua |
| Lỗi | Gặp lỗi ở bước nào thì dừng, báo rõ bước đó, không đăng truyện nửa chừng |
| Proxy MateLogin | Mở profile qua MCP MateLogin: kiểm tra proxy trước; proxy chết → đổi IP gốc bằng `keyproxy` (khai trong `/setting`), vẫn chết thì không mở |
| Thời gian | Cuối mỗi lần chạy in `Thời gian thực hiện: XX giờ XX phút XX giây` |
