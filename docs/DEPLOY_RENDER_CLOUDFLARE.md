# Triển khai miễn phí: Render + Cloudflare, không cần bật máy cá nhân

## 0. Sơ đồ và giới hạn

```text
Discord mention/DM → Render Gateway → Cloudflare Worker → D1 + Queue → AI
Discord slash command/nút/modal ────→ Cloudflare Worker → Discord REST
UptimeRobot → Render /ready
```

Render chạy kết nối Discord thường trực. Cloudflare chạy phân quyền, quota, safety,
AI, hàng đợi, memory và REST. Máy cá nhân chỉ dùng cấu hình ban đầu; tắt máy không
ngắt các dịch vụ đã triển khai. Không chạy thêm Gateway local cho cùng bot token.

Không phải cam kết uptime: Render Free có 750 giờ/workspace/tháng, có thể restart,
ngủ sau 15 phút không inbound traffic, không có persistent disk. Không lưu quyền,
quota hay memory trên Render. Cloudflare D1/Queues/Workers cũng có hạn mức Free;
quota 1.000 của bot không thay thế hạn mức nhà cung cấp. AI upstream có chính sách
riêng; miễn phí hosting không đồng nghĩa API AI miễn phí. Không chọn paid plan.

Thực hiện staging trước, không tự dùng UUID database đã commit nếu chưa đối chiếu
đúng tài khoản Cloudflare. Mọi lệnh deploy/migration/secret/register phía dưới là
thao tác remote do người vận hành chủ động chạy trên đúng tài khoản/app/server.

## 1. Chuẩn bị Discord

Mở https://discord.com/developers/applications và chọn đúng app.

- Application ID đã cung cấp: `1550052687469355008`.
- Server kiểm thử: `1384954131512295487`.
- Owner: `1166882182506238038`.
- General Information → Public Key: lấy `DISCORD_PUBLIC_KEY` tại đây.
- Bot → Token: lấy `DISCORD_BOT_TOKEN`. Chỉ reset nếu chủ động thay token; reset
  làm token cũ mất hiệu lực. Không gửi token vào chat/Discord/GitHub.
- Bot User ID: bật Developer Mode trong Discord, Copy User ID của bot để điền
  `DISCORD_BOT_USER_ID`, không dùng server ID.
- Installation/OAuth2: Guild Install với scopes `bot`, `applications.commands`.
- Mời vào server thử nghiệm. Ban đầu cấp View Channel, Send Messages, Embed Links;
  nếu thử thread cần quyền Send Messages in Threads. Không cấp Administrator.
- Code chỉ nhận mention và DM; không cần bật Message Content, Presence hoặc Server
  Members privileged intents cho luồng hiện tại.
- Chưa bật AutoMod/ban/kick; kiểm thử quyền và xác nhận trước khi cấp quyền đó.

API key AI từng dán trong hội thoại nên được thay mới ở nhà cung cấp trước vận hành.
Việc đổi/revoke do chủ tài khoản thực hiện, không tự diễn ra khi publish code.

## 2. Chuẩn bị source và đăng nhập Cloudflare một lần

Dùng terminal máy cá nhân khi cấu hình; không cần giữ terminal chạy sau triển khai.
Node 24 LTS được khuyến nghị.

```sh
git clone https://github.com/Yuukarine/discord-quest-bot.git
cd discord-quest-bot
npm ci --ignore-scripts
npm run check
npx wrangler login
npx wrangler whoami
npx wrangler d1 list
npx wrangler queues list
```

Kiểm đúng account. Nếu có nhiều account, chọn đúng account theo Wrangler trước khi
chạy các lệnh tiếp theo; không tiếp tục khi còn nghi ngờ danh tính môi trường.

## 3. Tạo/kiểm tra D1 và Queue staging

Chỉ tạo nếu tài nguyên cùng tên chưa tồn tại trong đúng account:

```sh
npx wrangler d1 create discord-vietapi-llm-usage-staging
npx wrangler queues create discord-vietapi-llm-staging
```

Nếu đã tồn tại, dùng lại; không xóa/tạo lại database để bỏ lỗi migration.

Trong `wrangler.toml`, mục `[[env.staging.d1_databases]]`, điền `database_id`
đúng ID của database vừa tạo hoặc đã xác minh. Giữ binding `LLM_USAGE_DB`.
Queue producer và consumer staging cùng tên `discord-vietapi-llm-staging`, binding
producer là `LLM_QUEUE`. Không sửa nhầm cấu hình production.

```sh
npx wrangler d1 migrations apply discord-vietapi-llm-usage-staging --remote --env staging
npm run deploy:staging
```

Cần đủ migrations `0001`–`0009`. Ghi lại URL Worker Wrangler trả về, dạng
`https://discord-vietapi-worker-staging.WORKERS_SUBDOMAIN.workers.dev`.
Mở `/health` sẽ thấy `{"status":"ok"}`. `/ready` có thể 503 trước khi điền secrets.

Tên resource có `vietapi` là nhãn hạ tầng cũ, không phải nguồn AI đang dùng.

## 4. Điền secrets cho Worker staging

Trong Cloudflare Dashboard → Workers & Pages → Worker staging → Settings →
Variables and Secrets, thêm secret và lưu/deploy thay đổi, hoặc dùng từng lệnh:

```sh
npx wrangler secret put DISCORD_PUBLIC_KEY --env staging
npx wrangler secret put DISCORD_BOT_TOKEN --env staging
npx wrangler secret put BOT_OWNER_IDS --env staging
npx wrangler secret put LLM_API_KEY --env staging
npx wrangler secret put LLM_MODEL --env staging
npx wrangler secret put SAFETY_MODEL --env staging
npx wrangler secret put GATEWAY_SHARED_SECRET --env staging
```

| Tên | Giá trị |
| --- | --- |
| DISCORD_PUBLIC_KEY | Public Key của đúng app Discord |
| DISCORD_BOT_TOKEN | Token bot, không phải Public Key hoặc Client Secret |
| BOT_OWNER_IDS | `1166882182506238038` |
| LLM_API_KEY | Key nguồn AI mới của bạn; không đưa vào repo |
| LLM_MODEL | `deepseek-v4-1-flash-1017`, phải có quyền truy cập thực tế |
| SAFETY_MODEL | Hiện chọn `deepseek-v4-1-flash-1017`; ưu tiên guard độc lập đáng tin cậy |
| GATEWAY_SHARED_SECRET | Chuỗi ngẫu nhiên >=32 ký tự; giống hệt bên Render |

Tạo shared secret trên terminal cá nhân (không gửi vào chat):

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Các vars staging trong `wrangler.toml`: `LLM_BASE_URL=https://api.vilao.ai/v1`,
`LLM_API_FORMAT=chat/completions`. Nếu guard riêng, thêm `SAFETY_API_KEY`,
`SAFETY_BASE_URL` và chọn `SAFETY_MODEL` tương ứng. Không tắt guard để bỏ lỗi.

Mở `WORKER_URL/ready`: kỳ vọng HTTP200 và `{"status":"ready"}`. Endpoint này chỉ
kiểm cấu hình/schema/bindings, không xác minh key/model thật hoặc chất lượng guard.

## 5. Kết nối Discord interactions và đăng ký slash commands

Discord Developer Portal → General Information → Interactions Endpoint URL:
điền URL gốc Worker staging, có thể kết thúc bằng `/`. Không dùng URL Render,
không thêm `/gateway/messages`, `/health` hoặc `/ready`.

Lưu và chờ Discord xác minh chữ ký. Nếu lỗi, đối chiếu Public Key và đúng Worker.

Tạo `.dev.vars` ở máy cấu hình nếu chưa có (đã bị Git ignore); không copy đè file
đã chứa credentials. Thêm/điền token và những trường sau bằng editor riêng:

```text
DISCORD_APPLICATION_ID=1550052687469355008
DISCORD_GUILD_ID=1384954131512295487
DISCORD_BOT_TOKEN=BOT_TOKEN
```

Thay `BOT_TOKEN` ở máy bạn, không commit. Đăng ký guild commands để kiểm thử trước:

```sh
REGISTER_SCOPE=guild npm run register
```

Lệnh dùng bulk PUT, thay danh sách commands của app trong phạm vi đã chọn. Không
chạy với app/server khác. `panel` và `ai-control` không có trong guild commands.
Để thử owner panel ngay, DM chữ `panel` sau khi Gateway online. Khi cần slash
commands DM, chủ động đăng ký global commands (cũng thay danh sách global của app):

```sh
REGISTER_SCOPE=global npm run register
```

Không thêm lệnh register vào Render build/start: deploy/restart không nên tự sửa
commands. Nếu guild/global có tên trùng trong server thử nghiệm, guild command có
thể được ưu tiên; đừng xóa commands production để khắc phục theo suy đoán.

## 6. Tạo Render Web Service miễn phí

Dashboard Render → New → Web Service → chọn GitHub repo
`Yuukarine/discord-quest-bot`. Nếu đang chạy bot cũ ở dịch vụ khác, không vô tình
đổi source của dịch vụ đó. Chỉ một Gateway cho bot token của Yuuka.

| Trường | Điền |
| --- | --- |
| Branch | `main` |
| Runtime/Language | Node |
| Root Directory | Để trống |
| Build Command | `npm ci --omit=dev --ignore-scripts` |
| Start Command | `npm run gateway:render` |
| Instance Type | Free, không chọn paid |
| Health Check Path | `/health` |

Environment variables của Render, không đặt trong repository:

| Tên | Giá trị |
| --- | --- |
| NODE_VERSION | `24` |
| DISCORD_BOT_TOKEN | Cùng token bot phía Worker |
| DISCORD_BOT_USER_ID | ID thật của bot Discord |
| STAGING_WORKER_URL | URL Worker staging HTTPS gốc, không query/token |
| GATEWAY_SHARED_SECRET | Cùng chuỗi secret đã đặt phía Worker |

Không điền LLM_API_KEY trên Render. Render tự cấp `PORT`; không cần đặt thủ công.
Entry point bind `0.0.0.0:$PORT`. Đừng dùng `npm run deploy:staging` làm Start Command:
đó là triển khai Worker, không chạy Gateway. `GATEWAY_VALIDATE_ONLY` không được đặt
thành `1` trên Render: nó chỉ kiểm cấu hình, không đăng nhập Discord.

Bấm Deploy Web Service. Log bình thường có `connecting` → `READY`. Không công khai
screenshot phần Environment hoặc bật log raw prompt/output/token.

- `https://RENDER_SERVICE.onrender.com/health`: HTTP200 `{"status":"alive"}`.
- `https://RENDER_SERVICE.onrender.com/ready`: HTTP200 `{"status":"ready"}` sau
  khi Discord SDK đã ready; trả503 khi SDK không ready hoặc đang dừng.
- Readiness Render không kiểm tra backend Worker/API AI. Phải kiểm cả Worker và
  bài chat end-to-end. HTTP200 ở `/health` không đồng nghĩa bot trả lời được.

Nếu đã gắn Workers Builds với repo, cấu hình deploy command `npm run deploy:staging`
và các tài nguyên/secrets đúng account staging trước khi cho tự deploy. Build
command chỉ dry-run không kích hoạt Worker. Vòng đầu có thể dùng deploy thủ công ở
bước3 rồi mới bật Git integration; không upload Cloudflare API token lên Render.

## 7. UptimeRobot

Add New Monitor → HTTP(s) → URL `https://RENDER_SERVICE.onrender.com/ready` → chọn
5 phút nếu gói của bạn hỗ trợ. `/ready` giúp phát hiện Gateway mất kết nối; mọi lần
check là request HTTP vào Render. Đặt health check nội bộ Render là `/health` để
không restart process liên tục vì Discord reconnect thoáng qua.

Có thể theo dõi thêm `WORKER_URL/ready`. Không đặt secret trong URL monitor.
Ping không vượt qua quota giờ chạy hoặc đảm bảo không bao giờ bị gián đoạn.

## 8. Kiểm thử có thứ tự trên server riêng

| Bước | Thao tác | Kỳ vọng |
| --- | --- | --- |
| 1 | Mở Worker `/health`, `/ready`; Render `/health`, `/ready` | Bốn URL đều200; không thay thế kiểm thử AI |
| 2 | Server: `/ping`, `/profile` | Bot trả lời; tài khoản owner được nhận đúng |
| 3 | Mention `@Yuuka chào bạn` | Câu trả lời qua AI và guard, không đăng lại nhiều bản |
| 4 | Owner DM `panel` | Native panel; không yêu cầu API key |
| 5 | Cấp manager cho tài khoản thử qua panel, rồi xác nhận | Manager có DM và bypass quota; chưa xác nhận không đổi quyền |
| 6 | Tài khoản thường DM | Bị từ chối, không trả lời AI như owner |
| 7 | Tài khoản chỉ có Discord Administrator, chưa được cấp manager | Không trở thành manager và không được quyền DM |
| 8 | User thường: xem `/quota`, gửi một câu AI, xem lại | Tăng một accepted request; owner/manager không tăng |
| 9 | Chỉ thử retry bằng mock/offline; không cố tình phá API production | Một yêu cầu logic không bị trừ thêm vì retry |
| 10 | Memory: owner bật trong `/settings`; user `/memory action:on`, chat hai lượt, `/forget` | Chỉ có memory khi double opt-in; forget xóa context |
| 11 | Thử input vô hại; kiểm guard hoạt động, kiểm lỗi guard bằng test offline | Guard lỗi fail closed, không gửi output AI thô |
| 12 | Chủ động restart Render một lần | Gateway tự login lại; quyền/quota/memory trong D1 không mất |
| 13 | Tắt máy cá nhân, nhắn từ điện thoại | Bot tiếp tục hoạt động trên Render + Cloudflare |

Không spam1.000 request để kiểm quota thật. Boundary test1000/1001, retry dedupe,
fail-closed và replay panel có thể chạy offline bằng `npm test`. Không thử ban/kick
hoặc bật AutoMod trên server thật ngay vòng đầu. Delta Force vẫn dormant.

## 9. Chẩn đoán nhanh

| Triệu chứng | Kiểm |
| --- | --- |
| No open ports | Start Command phải `npm run gateway:render`; PORT do Render cấp |
| configuration_invalid / login_failed | Đúng bot token/user ID/HTTPS Worker URL/shared secret; không dán raw lỗi chứa secrets |
| Render `/health`200, `/ready`503 | Gateway chưa kết nối Discord; xem category log, không tăng privileged intents tùy tiện |
| Worker `/ready`503 | Đủ secrets/guard/model, Queue binding, D1 đúng account và migrations0001–0009 |
| worker_delivery401/403 | HMAC secret hai nơi giống nhau, không whitespace, URL trỏ đúng staging |
| Gateway READY nhưng mention im lặng | Bot được mention đúng, có quyền channel; Worker/Queue logs và D1 jobs; không chạy Gateway trùng |
| AI401/403/404 hoặc guard fail | Kiểm key/model/base URL thật; readiness không kiểm được quyền model; không tắt guard |
| Slash command không xuất hiện | Đúng application/guild ID, scopes, REGISTER_SCOPE; DM cần global registration |
| Dịch vụ suspended | Giờ dùng chung workspace/bandwidth/build limits; ping không gỡ suspension |

## Nguồn chính thức

- https://render.com/docs/web-services
- https://render.com/docs/free
- https://render.com/docs/node-version
- https://developers.cloudflare.com/workers/wrangler/commands/
- https://developers.cloudflare.com/d1/get-started/
- https://developers.cloudflare.com/queues/get-started/
- https://discord.com/developers/applications
