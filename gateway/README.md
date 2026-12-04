# Discord Gateway (Node chạy thường trực)

Gateway dùng **discord.js 14.28.1** để quản lí login, heartbeat, reconnect/resume và
Discord message events. Không còn vòng lặp WebSocket tự viết ở runtime `.mjs`.
`gateway-core.mjs` và bản TypeScript là helpers/fixtures tương thích, không mở kết nối.
Không thể chạy kết nối Discord thường trực bên trong Worker HTTP.
Dùng Node 22.13+; khuyến nghị Node 24 LTS. Cần một host/process supervisor riêng.

## Cấu hình

Bổ sung vào `.dev.vars` hiện có, không copy đè secrets:

- `DISCORD_BOT_TOKEN`, `DISCORD_BOT_USER_ID`
- `STAGING_WORKER_URL`: URL Worker staging đã triển khai
- `GATEWAY_SHARED_SECRET`: giống secret phía Worker staging; tối thiểu 32 ký tự ngẫu nhiên, không whitespace/placeholder. Node startup, Worker verifier và `/ready` cùng từ chối key yếu đã cấu hình. Tạo key riêng bằng `openssl rand -hex 32`, không dùng key fixture và không gửi key qua Discord

Worker còn cần bot token, AI key/model, guard model và owner IDs, xem README gốc.
Gateway tự đọc `.dev.vars`, không cần `source` một file chứa dữ liệu không tin cậy.
SDK xác nhận user ID đăng nhập trùng `DISCORD_BOT_USER_ID` trước khi nhận tin nhắn.
Worker URL bắt buộc HTTPS, không credentials/query/fragment; delivery không follow redirect.

```sh
# Local: chỉ kiểm cấu hình, không đăng nhập Discord hoặc gọi Worker.
GATEWAY_VALIDATE_ONLY=1 npm run gateway:staging

# Chỉ chạy các lệnh remote này sau khi chủ bot xác nhận vận hành/tài khoản:
npx wrangler d1 migrations apply discord-vietapi-llm-usage-staging --remote --env staging
npm run deploy:staging
npm run gateway:staging
```

## Quyền và xử lý sự kiện

Intents không đặc quyền: `Guilds` + `GuildMessages` + `DirectMessages`.
`Guilds` cần cho cache guild/channel của SDK; thiếu nó có thể không phát message event.
`Partials.Channel` hỗ trợ DM chưa có trong cache. Không yêu cầu `MessageContent`
để xử lý tin mention/DM và không lấy toàn bộ lịch sử server; message cache bị tắt.
Guild phải mention bot; DM không cần mention. Bot/webhook/tin hệ thống bị bỏ qua.

Guild ID và user ID thực tế được lấy từ Discord event rồi ký HMAC sang Worker.
Gateway không tự cấp quyền dựa trên Discord Administrator hoặc tên role.
Worker kiểm owner IDs + manager do owner cấp trong D1, chỉ owner/manager được DM.
Owner gửi `panel` trong DM để mở control panel. Mỗi guild có quota riêng;
owner/manager không trừ quota; SDK transport không thay đổi safety/quota.

Gateway chỉ dùng discord.js để nhận sự kiện/kết nối. REST gửi câu trả lời/panel
vẫn ở Worker để kiểm soát idempotency, timeout, quyền và audit tập trung.
Không chuyển AI output thành thao tác moderation.

## Vận hành và kiểm thử

Log kỳ vọng: `connecting` (transport `discord.js`) → `READY`/`RESUMED`.
Log chỉ có category cố định/status/thời gian, không token, raw prompt/output hoặc session ID.
SDK tự reconnect theo giới hạn Discord; không có vòng reconnect song song tự viết.
Dừng bằng Ctrl+C/SIGTERM: ngừng nhận event mới, clear typing timers, đóng Client,
chờ các Worker delivery đang chạy (retry/timeout có giới hạn). Shutdown idempotent.
Không bật nhiều Gateway cho cùng bot token khi chưa có thiết kế sharding.
Resume không được lưu bền vững qua lần restart process.

```sh
npx vitest run test/gateway-runtime.test.mjs test/discordjs-gateway.test.mjs
npm run typecheck
npm audit
```

Test inject Client/transport giả và decode fixture bằng SDK thật, **không login bot thật**.
Kiểm identity mismatch, DM, mention, bot/system/webhook filtering, HMAC delivery retry,
cache không lưu message history, shutdown và log không lộ secrets.

## Nguồn dependency

Pinned `discord.js@14.28.1`, nguồn chính thức
[discordjs/discord.js](https://github.com/discordjs/discord.js/tree/main/packages/discord.js),
license Apache-2.0; npm metadata yêu cầu Node >=18 (dự án dùng >=22.13).
Đã đọc metadata, dependency list, Client/message action/cache source và LICENSE;
không có lifecycle install script trong package này. Cài với `--ignore-scripts`.
`npm audit` sau cài báo **0 vulnerabilities** tại thời điểm kiểm tra;
đây không phải bảo đảm không còn mọi rủi ro chuỗi cung ứng.

## Render Web Service

Dùng `npm run gateway:render`, không dùng entry point Gateway thuần làm web service.
Wrapper bind `0.0.0.0:$PORT` (mặc định10000), có `/health` cho liveness và `/ready`
cho trạng thái Discord SDK hiện tại, không chỉ lần login đầu. Không công khai env,
raw lỗi hoặc nội dung chat. SIGTERM đóng cả HTTP server và Gateway.

Xem [hướng dẫn triển khai và kiểm thử](../docs/DEPLOY_RENDER_CLOUDFLARE.md).
