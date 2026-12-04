# Discord AI Worker — bản khởi động lại

Bot Discord TypeScript gồm Cloudflare Worker + D1 + Queue và Node Gateway chạy thường trực bằng **discord.js 14.28.1**.
Không còn VietAPI/Groq fallback, Weather, Wikipedia, runtime skill/persona cũ hoặc tool tự gọi API miễn phí.
Delta Force được giữ riêng trong `archive/delta-force`, không import, không đăng ký lệnh, không nằm trong bundle.

Hướng dẫn chạy online không cần bật máy: [Render + Cloudflare](docs/DEPLOY_RENDER_CLOUDFLARE.md).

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

- Mỗi server có **1.000 request AI/ngày**, reset 00:00 `Asia/Ho_Chi_Minh`.
- Đây là 1.000 yêu cầu logic được nhận vào Queue, không phải 1.000 HTTP calls upstream.
- Chủ bot/người quản lí bỏ qua quota hoàn toàn và không làm tăng bộ đếm server, kể cả khi server đã hết lượt.
- DM chỉ dành cho hai cấp này, không tính lượt server. User thường bị từ chối ở Worker.
- Input bị guard chặn hoặc upstream lỗi sau khi đã nhận job vẫn tiêu thụ một lượt của user thường.
- `/ping`, thông báo Delta Force dormant, panel, AutoMod/moderation, profile, quota, status và các retry không tiêu thụ lượt AI.
- Quota độc lập giữa các server và giữa production/staging (hai D1 riêng).
- Một yêu cầu được phép thường gọi ba lượt upstream: guard input → chat → guard output. Khi lỗi tạm thời, mỗi bước thử tối đa 3 lần, nên tối đa 9 calls trong một vòng xử lý. Cần tính chi phí guard và retry riêng; quota nội bộ vẫn chỉ tính một câu hỏi.

## Luồng hiện tại

```text
Slash command / interaction → xác minh chữ ký Discord ─┐
Gateway guild mention / DM → HMAC → Worker ────────────┤
                                                     ↓
                        D1 phân quyền → quota theo server → Queue
                                                     ↓
                                 guard input → AI → guard output
                                                     ↓
                             D1 lưu kết quả an toàn → trả Discord
```

Chỉ nhận guild mention trong server. DM không cần mention nhưng Worker vẫn kiểm quyền chủ bot/quản lí.
Không có quyền thực thi tool, tìm web, gửi media hay thao tác quản trị server từ nội dung AI.
Hội thoại nhiều lượt opt-in đã có: server bật memory trong `/settings`, người dùng bật `/memory on` (tham số slash `action:on`). Có `/forget` và nút Tiếp tục bằng modal, không cần Message Content Intent. Xem `docs/CONVERSATIONS.md`.

Nhánh quản trị riêng: signed Discord interaction → owner/appointed manager → kiểm quyền Discord
trực tiếp của cả người thao tác và bot → xem trước → xác nhận một lần trong 120 giây → REST → audit.
Không đi qua AI/Queue chat và không tiêu thụ quota AI. Xem `docs/MODERATION.md`.
AutoMod/moderation đã có mã và test local, **chưa bật rule, đăng ký lệnh hoặc thực hiện trên Discord thật**.

## Hội thoại và vận hành lấy cảm hứng Waku

- `/settings` trong server: owner/appointed manager chỉnh AI, memory và channel allowlist qua draft Save/Cancel/Reload, kiểm version và audit metadata.
- `/memory action:on|off|status`: consent cá nhân theo kênh tối đa24h; `/forget` xóa ngữ cảnh, không tự gia hạn consent. Không đọc chat nền, không token-saving.
- Câu trả lời có nút **Tiếp tục** mở modal và **Cuộc trò chuyện mới** khi memory được phép. Câu tiếp theo là request mới, retry không tính lại.
- Owner DM `/ai-control` hoặc nút trong `/panel`: pause/resume AI toàn bot có xác nhận. Guard không bị tắt.
- `/dashboard`: metadata server cho owner/manager; tổng quan server hoạt động48h trong DM chỉ owner, có phân trang. Không prompt/output/key.
- Backpressure3 pending jobs/phiên, FIFO lock, tổng deadline giao Discord60s, queue12 retries. Đây là giới hạn độ tin cậy kỹ thuật, không phải token budget.

Mã/test local, **chưa activation remote**. Hướng dẫn, TTL, privacy và giới hạn retry trong `docs/CONVERSATIONS.md`.

## Provider mới

Base URL từ ảnh: `https://api.vilao.ai/v1`.

| Endpoint trong ảnh | Tình trạng ở bản này |
| --- | --- |
| `POST /chat/completions` | Adapter chat mặc định |
| `POST /responses` | Adapter text Responses |
| `POST /messages` | Adapter text Messages |
| `GET /models` | `npm run models`, chỉ in model ID |
| `POST /embeddings` | Chưa bật, không cần cho chat hiện tại |
| `POST /images/generations`, `/images/edits` | Chưa bật |
| `POST /audio/speech`, `/audio/transcriptions`, `/audio/translations` | Chưa bật |
| `POST /videos`, `GET /videos/:id`, `GET /videos/:id/content` | Chưa bật |

Chọn đúng `LLM_MODEL` từ tài khoản của bạn; không tự đoán model ID. Đặt `LLM_API_FORMAT` thành
`chat/completions`, `responses` hoặc `messages`. Adapter được test bằng fixture; khả năng truy cập thật,
header/wire format cụ thể của nhà cung cấp và model cần xác minh bằng key của bạn trước khi deploy.
Không tự fallback sang nguồn cũ. Không gửi key vào Discord hoặc repository.

### API bị miss và giới hạn kỹ thuật

- Mỗi phản hồi được kiểm HTTP status, JSON envelope, text không rỗng và cờ kết thúc trước khi chấp nhận; không gọi thêm model chỉ để “xác nhận”. Đây là xác nhận định dạng/hoàn tất, không phải bảo đảm câu trả lời đúng sự thật.
- Lỗi mạng, timeout, HTTP 408/429/5xx, stream đứt, JSON lỗi, text rỗng hoặc cờ bị cắt → thử lại cùng yêu cầu, tối đa **3 attempts** mỗi bước, timeout **15 giây/attempt**, backoff 250/750 ms. Với 429/503 có `Retry-After`, chờ theo header nhưng tối đa 5 giây.
- Không retry lỗi key/quyền/HTTP 4xx khác, safety refusal hoặc verdict từ chối hợp lệ. Hết lượt thử thì báo lỗi an toàn, không lặp vô hạn.
- Discord gửi lỗi → dùng lại kết quả đã qua guard, không gọi lại AI. Một upstream timeout có thể đã xử lý và tính phí trước khi mất phản hồi; không cam kết exactly-once ở nhà cung cấp.
- **Không có ngân sách token/ngày, ép trả lời ngắn, tự tóm tắt để tiết kiệm token hoặc fallback model rẻ.** `chat/completions` và `responses` không gửi token cap.
- Riêng `messages` bắt buộc tham số `max_tokens`: mặc định technical ceiling 16384, điều chỉnh `LLM_MESSAGES_MAX_TOKENS` theo khả năng model. Vẫn giữ timeout, response envelope 256 KiB và giới hạn payload Discord để tránh treo/tràn dữ liệu; đây không phải cơ chế tiết kiệm chi phí token.

## Lớp an toàn

Đọc chi tiết `docs/SECURITY.md`.

- Bắt buộc chọn `SAFETY_MODEL`; có thể đặt `SAFETY_API_KEY` và `SAFETY_BASE_URL` riêng.
- Ưu tiên classifier đáng tin cậy, khác model không kiểm duyệt. Dùng chính một model không kiểm duyệt làm guard không tạo ra bảo đảm an toàn.
- Guard lỗi, timeout, JSON sai hoặc category lạ → **fail closed**, không chuyển nội dung AI thô tới Discord.
- `RELAXED_GUILD_IDS`: danh sách guild IDs được nới sắc thái.
- `RELAXED_CHANNEL_IDS`: danh sách cặp `GUILD_ID:CHANNEL_ID`, không phải channel ID độc lập.
- Relaxed cho phép ngôn ngữ người lớn/chửi nhẹ không nhắm mục tiêu, tranh luận và bạo lực hư cấu không đồ hoạ;
  không tắt chặn nội dung tình dục trẻ em, bạo lực tình dục, tình dục tường minh, hướng dẫn gây hại nghiêm trọng,
  tự hại, thù ghét nhắm mục tiêu, xâm phạm riêng tư hoặc lạm dụng mã độc.
- DM luôn strict. Chủ bot/người quản lí chỉ miễn quota, **không miễn safety**.
- Lớp này giảm rủi ro, không cam kết chặn được mọi prompt injection hoặc mọi nội dung không phù hợp.

## Cài và kiểm tra local

Dùng Node 22.13+ (khuyến nghị Node 24 LTS) và npm. Test có dùng `node:sqlite` của Node, không cần thêm dịch vụ.

```sh
npm ci
# Chỉ copy nếu CHƯA có .dev.vars; không ghi đè tệp đã chứa credentials.
test -f .dev.vars || cp .dev.vars.example .dev.vars
npm run check
npm run security:audit
```

Bổ sung key/model, Discord IDs và `BOT_OWNER_IDS` trong `.dev.vars` bằng trình soạn thảo.
`npm run models` gọi endpoint thật khi có `LLM_API_KEY`; không chạy nếu chưa muốn dùng key.
`.dev.vars`, `.env*`, node_modules, dist và local state đều được bỏ qua bởi Git.

Migrations phải đầy đủ **0001–0009**, gồm schema job/quota, roles/audit, guild actions, DM panel confirmations, AI settings và opt-in conversation data. Giữ migrations cũ để nâng cấp có thứ tự; không xoá database để thay schema.

Migrations local (không tác động Cloudflare remote):

```sh
npx wrangler d1 migrations apply discord-vietapi-llm-usage --local
npx wrangler dev --local
```

`GET /health`: tiến trình sống. `GET /ready`: cấu hình AI/guard/Queue và schema D1 sẵn sàng;
không xác minh key/model thật, quyền Discord thật hay tình trạng upstream.

## Triển khai staging trước

Tên Worker/D1/Queue cũ được giữ để không vô tình tạo/mất tài nguyên Cloudflare.
Tên chứa `vietapi` chỉ là nhãn hạ tầng, không phải provider đang sử dụng.
Staging có D1 `discord-vietapi-llm-usage-staging`, **không dùng chung D1 production**.

Các lệnh dưới đây là thao tác remote, phải kiểm tra tài khoản và môi trường trước khi tự chạy:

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
npx wrangler secret put SAFETY_MODEL --env staging
# Nếu guard có nguồn riêng:
npx wrangler secret put SAFETY_API_KEY --env staging
npx wrangler secret put SAFETY_BASE_URL --env staging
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

## Quản trị server

- **AutoMod:** `/automod` xem rule, chuẩn bị rule chặn mention hoặc từ khoá, bật/cập nhật/tắt sau xác nhận. Chỉ thay hai rule có tên riêng và do bot tạo; không ghi đè rule của người khác. Rule có tác dụng cấp server, không chỉ chat với bot; xem kỹ preview vì preset không cấu hình role/channel exemptions.
- **Discord REST:** `/moderate` timeout, gỡ timeout, kick, ban hoặc xoá **một** tin nhắn, có live permission/hierarchy/channel checks, confirmation và audit. Owner/manager bot không vượt quyền Discord của server.
- **discord.js:** thay transport Gateway Node tự viết; SDK xử lí heartbeat/reconnect/message events. Worker vẫn giữ REST, phân quyền, quota và safety; SDK không nằm trong prompt AI.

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

- `archive/delta-force`: chỉ phục hồi khi có quyền API và adapter/test mới.
