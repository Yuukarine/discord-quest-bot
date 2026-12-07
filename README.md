# Discord AI Worker — bản khởi động lại

Bot Discord TypeScript gồm Cloudflare Worker + D1 + Queue và Node Gateway chạy thường trực bằng **discord.js 14.28.1**.
Không còn VietAPI/Groq fallback, Weather, Wikipedia, runtime skill/persona cũ hoặc tool tự gọi API miễn phí.
Delta Force được giữ riêng trong `archive/delta-force`, không import, không đăng ký lệnh, không nằm trong bundle.

## Quyền và quota — quy tắc hiện hành

| Quyền lợi | Chủ bot | Người quản lí bot | Người dùng |
| --- | --- | --- | --- |
| Nguồn quyền | `BOT_OWNER_IDS` do người vận hành đặt | Chủ bot cấp/thu hồi trong DM panel, lưu D1 | Mặc định |
| Chat trong server, `/ping`, `/profile`, `/quota` | Có | Có | Có |
| Chat riêng DM | Có | Có | Không |
| `/status` | Có | Có | Không |
| DM `/panel`, cấp/thu hồi người quản lí | Có | Không | Không |
| Miễn quota AI | Có | Có | Không |
| `/automod`, `/moderate` trong server | Có, nếu đủ quyền Discord độc lập | Có, nếu đủ quyền Discord độc lập | Không |
| Đổi provider, key, owner IDs, ngoại lệ safety | Người vận hành qua secrets/config | Không | Không |
| Bỏ safety cốt lõi | Không | Không | Không |

**Người quản lí là chức vụ toàn bot do chủ bot cấp, không phải role quản trị server.**
Quyền Discord `Administrator`, `Manage Server`, `Moderate Members`, tên role “admin” hoặc lời AI không tự cấp quyền quản lí bot.
Quyền quản lí bot cũng không tự cấp quyền ban/xoá tin/quản trị server Discord.

- Mỗi nhóm/server (Discord hoặc Telegram) có **2.000 request AI/ngày**, reset 00:00 `Asia/Ho_Chi_Minh`.
- Đây là 2.000 yêu cầu logic được nhận vào Queue, không phải 2.000 HTTP calls upstream.
- Chủ bot/người quản lí bỏ qua quota hoàn toàn và không làm tăng bộ đếm nhóm/server, kể cả khi đã hết lượt.
- DM chỉ dành cho hai cấp này, không tính lượt nhóm/server. User thường bị từ chối ở Worker.
- Upstream lỗi hoặc từ chối sau khi đã nhận job vẫn tiêu thụ một lượt của user thường.
- `/ping`, thông báo Delta Force dormant, panel, AutoMod/moderation, profile, quota, status và các retry không tiêu thụ lượt AI.
- Quota độc lập giữa các nhóm/server và giữa production/staging (hai D1 riêng).
- Mỗi yêu cầu hợp lệ gọi trực tiếp model chat (`chat/completions` dùng SSE streaming, hỗ trợ **đọc hình ảnh đính kèm** tối đa 3 ảnh/lượt, <= 4 MiB/ảnh). Lỗi tạm thời trước khi stream mở được thử tối đa 3 lần; không retry mù sau khi đã phát một phần; quota nội bộ vẫn chỉ tính một câu hỏi (provider vẫn có thể tính phí từng HTTP call).
- **Code-as-file**: block code dài (`>= 25` dòng hoặc `>= 1.200` ký tự) được tự động tách thành tệp đính kèm (`code-N.<ext>`) đã che bí mật (giới hạn Discord 10 MiB / Telegram 50 MiB); đoạn code ngắn vẫn hiển thị trực tiếp trong tin nhắn.
- **Telegram song song (`POST /telegram/webhook`)**: dùng chung lõi RBAC (`TELEGRAM_OWNER_IDS` + `bot_managers` `tg:<id>`), giới hạn DM owner/manager, quota 2.000/ngày/nhóm (`tg:<chatId>`), memory opt-in 24h, vision ảnh và gửi tệp code (`sendDocument`). Mặc định ngủ đông (HTTP 503) khi chưa cấu hình `TELEGRAM_BOT_TOKEN` & `TELEGRAM_WEBHOOK_SECRET`.

## Luồng hiện tại

```text
Slash command / interaction → xác minh chữ ký Discord ─┐
Gateway guild mention / DM (+ ảnh) → HMAC → Worker ────┼─→ D1 phân quyền → quota 2.000/nhóm → Queue
Telegram webhook (+ ảnh) → secret token → Worker ──────┘                         ↓
                                            AI SSE stream (+ Vision) → tách code dài ra file + gom đoạn + redactSecrets
                                                                                 ↓
                                            D1 ledger ai_job_chunks (jobId + seq) → gửi Discord / Telegram nối tiếp
```

Chỉ nhận guild mention trong server Discord (hoặc `/ask` / `@BotUsername` / reply bot trong nhóm Telegram). DM không cần mention nhưng Worker vẫn kiểm quyền chủ bot/quản lí.
Không có quyền thực thi tool, tìm web hay thao tác quản trị server từ nội dung AI.
Hội thoại nhiều lượt opt-in đã có: server bật memory trong `/settings`, người dùng bật `/memory on` (tham số slash `action:on`). Có `/forget` và nút Tiếp tục bằng modal, không cần Message Content Intent. Xem `docs/CONVERSATIONS.md`.

Nhánh quản trị riêng: signed Discord interaction → owner/appointed manager → kiểm quyền Discord
trực tiếp của cả người thao tác và bot → xem trước → xác nhận một lần trong 120 giây → REST → audit.
Không đi qua AI/Queue chat và không tiêu thụ quota AI. Xem `docs/MODERATION.md`.
AutoMod/moderation đã có mã và test local, **chưa bật rule, đăng ký lệnh hoặc thực hiện trên Discord thật**.

## Hội thoại và vận hành lấy cảm hứng Waku

- `/settings` trong server: owner/appointed manager chỉnh AI, memory và channel allowlist qua draft Save/Cancel/Reload, kiểm version và audit metadata.
- `/memory action:on|off|status`: consent cá nhân theo kênh tối đa 24h; `/forget` xóa ngữ cảnh, không tự gia hạn consent. Không đọc chat nền, không token-saving.
- Câu trả lời có nút **Tiếp tục** mở modal và **Cuộc trò chuyện mới** khi memory được phép. Câu tiếp theo là request mới, retry không tính lại.
- Owner DM `/ai-control` hoặc nút trong `/panel`: pause/resume AI toàn bot có xác nhận.
- `/dashboard`: metadata server cho owner/manager; tổng quan server hoạt động 48h trong DM chỉ owner, có phân trang. Không prompt/output/key.
- Backpressure 3 pending jobs/phiên, FIFO lock, lease 870s, queue 12 retries, `max_concurrency = 10`. Đây là giới hạn độ tin cậy kỹ thuật, không phải token budget.

## Provider mới

Base URL từ ảnh: `https://api.vilao.ai/v1`.

| Endpoint trong ảnh | Tình trạng ở bản này |
| --- | --- |
| `POST /chat/completions` | Adapter chat mặc định (hỗ trợ SSE incremental streaming + Vision ảnh đầu vào) |
| `POST /responses` | Adapter text + Vision Responses |
| `POST /messages` | Adapter text + Vision Messages |
| `GET /models` | `npm run models`, chỉ in model ID |
| `POST /embeddings` | Chưa bật, không cần cho chat hiện tại |
| `POST /images/generations`, `/images/edits` | Chưa bật |
| `POST /audio/speech`, `/audio/transcriptions`, `/audio/translations` | Chưa bật |
| `POST /videos`, `GET /videos/:id`, `GET /videos/:id/content` | Chưa bật |

Chọn đúng `LLM_MODEL` từ tài khoản của bạn; không tự đoán model ID. Đặt `LLM_API_FORMAT` thành
`chat/completions`, `responses` hoặc `messages`. Không tự fallback sang nguồn cũ. Không gửi key vào Discord hoặc repository.

### SSE Streaming, API bị miss và giới hạn kỹ thuật

- Với `chat/completions`, Worker bật `stream: true`, tách block code dài ra tệp đính kèm (`>= 25` dòng hoặc `>= 1.200` ký tự), gom delta theo đoạn (~1.800 ký tự cho Discord / ~3.800 ký tự cho Telegram hoặc 4s) có bảo toàn code fence và holdback tail, che bí mật (`redactSecrets`), lưu vào `ai_job_chunks` theo `seq` và gửi từng đoạn nối tiếp kèm `nonce` idempotent, pacing 350ms và xử lý HTTP `429`.
- Lỗi mạng/timeout/408/429/5xx trước khi mở stream thử lại tối đa **3 attempts** trong cửa sổ chung `780.000 ms` (lease `870.000 ms`), backoff 250/750 ms (`Retry-After` capped 5 giây).
- Sau khi đã gửi một phần, lỗi stream/gửi tin/crash sẽ **không gọi lại LLM** và **không lặp lại các đoạn đã gửi**, chỉ gửi nốt chunk `pending` + 1 thông báo dừng rõ ràng.
- Giới hạn tài nguyên thực tế (không "unlimited"): JSON không stream 256 KiB; SSE 64 KiB/dòng, 16 MiB raw wire, 60.000 ký tự xuất và tối đa 35 tin/lượt; ảnh đính kèm tối đa 3 ảnh <= 4 MiB/ảnh; tệp code tối đa 5 tệp trong trần nền tảng (Discord 10 MiB / Telegram 50 MiB).

## Bảo mật (không còn `SAFETY_MODEL`)

Đọc chi tiết `docs/SECURITY.md`.

- Đã loại bỏ hoàn toàn bộ phân loại `SafetyGuard` / `SAFETY_MODEL` và biến `RELAXED_*` theo yêu cầu chủ bot.
- Vẫn duy trì che khóa bí mật (`redactSecrets`, bao gồm Discord/Telegram token và `SAFETY_API_KEY` cũ nếu còn), RBAC 3 cấp (`owner`/`manager`/`user`), giới hạn DM cho owner/manager, quota 2.000/ngày, phòng chống SSRF trên provider/gateway/vision, AutoMod, moderation có xác nhận và cô lập `archive/delta-force`.

## Cài và kiểm tra local

Dùng Node 22.13+ (khuyến nghị Node 24 LTS) và npm. Test có dùng `node:sqlite` của Node, không cần thêm dịch vụ.

```sh
npm ci
# Chỉ copy nếu CHƯA có .dev.vars; không ghi đè tệp đã chứa credentials.
test -f .dev.vars || cp .dev.vars.example .dev.vars
npm run check
npm run security:audit
```

Migrations phải đầy đủ **0001–0011**, gồm schema job/quota (2.000/ngày + index), roles/audit, guild actions, DM panel confirmations, AI settings, opt-in conversation data và ledger `ai_job_chunks` cho incremental streaming.

Migrations local (không tác động Cloudflare remote):

```sh
npx wrangler d1 migrations apply discord-vietapi-llm-usage --local
npx wrangler dev --local
```

`GET /health`: tiến trình sống. `GET /ready`: cấu hình AI/Queue và schema D1 (`0001–0011`) sẵn sàng trong 1 batch (không yêu cầu `SAFETY_MODEL`).

## Triển khai staging trước

Tên Worker/D1/Queue cũ được giữ để không vô tình tạo/mất tài nguyên Cloudflare.
Staging có D1 `discord-vietapi-llm-usage-staging`, **không dùng chung D1 production**.

```sh
# Chỉ tạo queue nếu chưa tồn tại.
npx wrangler queues create discord-vietapi-llm-staging
npx wrangler d1 migrations apply discord-vietapi-llm-usage-staging --remote --env staging
npx wrangler secret put DISCORD_PUBLIC_KEY --env staging
npx wrangler secret put DISCORD_BOT_TOKEN --env staging
npx wrangler secret put GATEWAY_SHARED_SECRET --env staging
npx wrangler secret put BOT_OWNER_IDS --env staging
npx wrangler secret put LLM_API_KEY --env staging
npx wrangler secret put LLM_MODEL --env staging
npm run deploy:staging
```

Đặt Discord Interactions Endpoint URL về URL Worker staging. Worker cần `DISCORD_BOT_TOKEN`
để gửi reply mention/DM và panel; token chỉ nằm trên Gateway là chưa đủ.
Sau đó chạy Gateway theo `gateway/README.md`. Không trỏ Gateway staging vào production.

Đăng ký lệnh server để thử; đăng ký global để có `/panel` trong DM:

```sh
DISCORD_APPLICATION_ID=APP_ID DISCORD_GUILD_ID=GUILD_ID npm run register
REGISTER_SCOPE=global DISCORD_APPLICATION_ID=APP_ID npm run register
```

Token bot được đọc từ môi trường hoặc `.dev.vars`. Bulk registration thay toàn bộ lệnh trong scope đã chọn;
kiểm tra đúng app staging trước khi chạy. `/automod` và `/moderate` chỉ xuất hiện trong guild context, không trong DM; không tự cấp quyền Discord cho bot. `/panel` global chỉ xuất hiện trong Bot DM, backend kiểm quyền lần nữa.
Owner cũng có thể gửi `panel` trong DM để mở các nút mà không chờ global command propagation.

Sau khi thử thành công mới làm tương tự cho production với D1/Queue production và bỏ `--env staging`.
`npm run build` và `build:staging` chỉ là dry-run, không deploy.

## Control panel trong DM

Xem `docs/CONTROL_PANEL.md`. Luồng: owner → `panel` hoặc `/panel` → Cấp/Thu hồi → nhập user ID → xác nhận trong 120 giây.
Nút xác nhận có nonce D1 bound owner, dùng một lần; Huỷ vô hiệu pending thay vì chỉ ẩn giao diện.
Không nhận API key qua panel. Owner IDs chỉ đổi qua cấu hình vận hành, không thể bị tự thu hồi trong panel.

## Quản trị server và công cụ phát triển đã áp dụng

- **AutoMod:** `/automod` xem rule, chuẩn bị rule chặn mention hoặc từ khoá, bật/cập nhật/tắt sau xác nhận. Chỉ thay hai rule có tên riêng và do bot tạo; không ghi đè rule của người khác. Rule có tác dụng cấp server, không chỉ chat với bot; xem kỹ preview vì preset không cấu hình role/channel exemptions.
- **Discord REST:** `/moderate` timeout, gỡ timeout, kick, ban hoặc xoá **một** tin nhắn, có live permission/hierarchy/channel checks, confirmation và audit. Owner/manager bot không vượt quyền Discord của server.
- **discord.js:** thay transport Gateway Node tự viết; SDK xử lí heartbeat/reconnect/message events. Worker vẫn giữ REST, phân quyền, quota và safety; SDK không nằm trong prompt AI.
- **`workers-profiling`:** đã dùng để thêm smoke profiler Node/V8 local, không giả nhận là profile Cloudflare production. Chạy `npm run profile:local -- --outdir /tmp/bot-profile-UNIQUE_RUN --iterations 1000` sau build. Xem `docs/PERFORMANCE.md`.
- **`sharp-edges`:** đã review các ranh giới cấu hình/auth và harden DM confirmations chống replay/expiry/cancel sai. Xem phạm vi, test và giới hạn tại `docs/SECURITY_REVIEW.md`.

Không có thao tác remote nào được tự thực hiện bởi các bước áp dụng này. Trước activation phải xác nhận app/account/server staging, migrations và quyền Discord tối thiểu. Không cấp Administrator chỉ để mọi thứ “chạy được”.

## Secrets cũ

Code/local config không còn dùng `VIETAPI_*`, `GROQ_API_KEY`, `DELTA_FORCE_API_TOKEN`.
Secrets remote không tự bị xoá chỉ vì đổi code. Chưa revoke key ở nhà cung cấp hay xoá secrets Cloudflare.
Sau khi backup, kiểm tra môi trường và chuyển nguồn mới thành công, người vận hành có thể tự xoá:

```sh
npx wrangler secret delete VIETAPI_API_KEY --env staging
npx wrangler secret delete GROQ_API_KEY --env staging
npx wrangler secret delete DELTA_FORCE_API_TOKEN --env staging
```

Lặp lại có chủ đích cho production nếu cần; revoke key tại nhà cung cấp là thao tác riêng.

## Tham khảo và hướng phát triển

- `docs/RESEARCH.md`: Waku, công cụ quản lí Discord, skills đã rà nguồn/audit và đề xuất thêm bớt.
- `.agents/skills`: chỉ phục vụ agent viết/review code, không phải tính năng runtime của bot.
- `archive/delta-force`: chỉ phục hồi khi có quyền API và adapter/test mới.
