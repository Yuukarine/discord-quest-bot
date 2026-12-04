# Delta Force — DORMANT / CHỜ API

Lưu lại phần agent/planner/service và test cũ để tham khảo khi được cấp API.
Không import từ `src/`, không đăng ký slash command, không chạy test trong thư mục này,
không có feature flag để vô tình bật lại. `tsconfig.json` và `vitest.config.ts` chỉ chọn mã đang hoạt động.

Các file `*-skill.ts` ở đây chỉ là tài liệu/logic lịch sử của module dormant, KHÔNG phải skill đã nạp vào bot.
Provider cũ và key đã bỏ khỏi runtime. Hợp đồng LLM trong archive chỉ là interface, không kết nối dịch vụ.

Trước khi phục hồi: xác nhận quyền API/điều khoản sử dụng, viết adapter cho nguồn được cấp,
tích hợp quota request mới và safety guard, cập nhật test/import, rồi mới đăng ký lệnh lại.
Không scrape website hay dùng endpoint thay thế trong lúc chờ. Những URL cũ trong archive không được gọi.
