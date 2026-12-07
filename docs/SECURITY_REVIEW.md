# Review theo `sharp-edges`

## Phạm vi và phương pháp

Đây là review phát triển về API/cấu hình dễ dùng sai, **không phải chứng nhận hoặc pentest độc lập**. Đã đọc skill `sharp-edges` và các references `config-patterns`, `auth-patterns`, `lang-javascript`. Nội dung ví dụ “DANGEROUS” trong skill là mẫu nhận diện rủi ro, không phải code được đưa vào bot.

Áp dụng bốn bước: xác định surface → kiểm empty/zero/context/config/expiry → xem attacker và người cấu hình nhầm → xác minh bằng kiểm thử. Không cài thêm runtime safety plugin và không đưa coding skills vào LLM prompts.

## Các ranh giới đã kiểm

| Ranh giới | Hành vi an toàn / phép kiểm cần giữ |
|---|---|
| Discord interaction ingress | Xác minh Ed25519 body+timestamp, freshness, giới hạn body; chữ ký thiếu/sai không đi tiếp. Không lấy danh tính owner từ một `member` giả trong DM hoặc `user` giả ở guild. |
| Gateway → Worker | HMAC SHA-256 qua WebCrypto verify, ký cả timestamp và body; thiếu secret/header, key dưới 32 ký tự/whitespace/lặp một ký tự/placeholder phổ biến, sai chữ ký hoặc timestamp quá 5 phút bị từ chối. Node startup và Worker dùng chung validator; `/ready` cũng từ chối key đã cấu hình nhưng yếu, không bắt buộc Gateway cho slash-only. Giao thức không cho payload tự chọn thuật toán. Request ID được D1 dedupe; timestamp không thay thế dedupe. |
| Bot RBAC | Chỉ owner IDs trong config và manager trong D1; Discord Administrator/role name không tự cấp manager. D1 lookup lỗi không mặc định cho phép. |
| Panel DM | Mọi interaction đều kiểm owner+DM. Modal chỉ tạo pending; confirm mới thay role. Owner IDs không sửa qua panel, manager không tự nâng quyền. |
| Grant/revoke confirmations | Sửa footgun cũ: custom ID chứa action+target đã được thay bằng nonce crypto opaque 128 bit, owner-bound và hết hạn 120 giây. Action/target lấy từ D1, không lấy từ nút. Mutation, audit và consume chạy chung D1 batch. Nút Huỷ cũng consume pending, không chỉ ẩn giao diện. Replay/nonce giả/owner khác/expired bị từ chối; một grant cũ không hồi sinh manager đã revoke. |
| Guild moderation/AutoMod | Là native human interaction riêng, không phải LLM tool. Ngoài bot owner/manager còn phải có quyền Discord thật tại guild; bot cũng phải đủ quyền. Kiểm lại trước mutation; quản lí channel phải xét overwrite/hierarchy. Pending phải bound actor+guild, expire, claim một lần trước REST mutation. Không tự retry mutation mơ hồ. Response AutoMod phải khớp ID/creator/name/trigger/enabled; audit biến mất sau REST không được báo thành công. Preview từ khoá hiển thị JSON escaped riêng tư trước xác nhận; chặn wildcard-only và preview quá dài thay vì cắt mất cấu hình cần duyệt. |
| Safety | Guard vào và ra, schema verdict phải hợp lệ; lỗi guard fail closed. DM luôn strict. Relaxed chỉ nới sắc thái qua operator config, không tắt nhóm bảo vệ cốt lõi và không miễn theo cấp bậc. |
| Quota/retry | 1.000 accepted requests/ngày Việt Nam/guild; owner/manager không tăng counter. Same request ID/retry không đếm thêm. Delivery retry dùng cached safe output, không chạy lại AI chỉ vì gửi Discord lỗi. |
| Provider/REST | HTTPS, URL không credentials/query/fragment, timeout hữu hạn, redirect bị từ chối, response size bị giới hạn. Không dùng body lỗi upstream trong log hoặc phản hồi. |
| Privacy | Tắt mention parsing mặc định, không log raw prompt/output/key. Gateway không cache lịch sử tin nhắn. D1 vẫn lưu safe output tạm để retry: dữ liệu chưa phải end-to-end encrypted hoặc “không lưu chat”. |

## Kiểm thử chống dùng sai

`test/roles-panel.test.mjs` chạy trên SQLite thật qua D1 surface, có các case: spoof Discord Administrator, manager tự cấp quyền, panel ở guild/DM context mâu thuẫn, target owner/ID không hợp lệ, audit failure không partial grant, nonce giả, legacy direct-ID button, owner khác, expiry 120 giây, replay, grant cũ sau revoke và target trở thành owner trong lúc pending. Kiểm nonce không thay thế xác minh chữ ký ingress: cả hai đều bắt buộc.

Bổ sung regression khi sửa moderation/AutoMod: user thường và manager không có quyền guild bị từ chối, actor/bot role thấp, channel ở guild khác/overwrite denied, pending sai actor/guild/hết hạn/replay, Discord 429/timeout, audit database lỗi, payload chứa mention hoặc ID malformed. Tests REST dùng fixture/mock, không phải xác nhận trực tiếp trên Discord production.

## Rủi ro/giới hạn cần theo dõi

- **Secret entropy:** Đã chặn key ngắn và các placeholder phổ biến bằng validator chung tại Node startup/Worker verifier/readiness. Validation độ dài/mẫu không đo được entropy: vẫn phải tự tạo ít nhất 32 ký tự ngẫu nhiên thực sự, không dùng chuỗi tự nghĩ hoặc fixture. Không đưa secret vào Discord/panel.
- **Lệnh thay đổi Discord:** Database và Discord không có transaction chung. Request timeout sau khi Discord nhận có thể đã thay đổi trạng thái. Mark confirmation consumed, không tự replay; người vận hành kiểm trạng thái rồi tạo yêu cầu mới. Không tuyên bố exactly-once remote action.
- **Guard model:** Một model tự phân loại không bảo đảm chống prompt injection hoặc lọt nội dung. Chọn model/provider guard đáng tin và giữ fail closed. Test bằng dữ liệu an toàn; đừng đánh đồng “guard trả JSON” với “đánh giá đúng”.
- **Operator config:** Owner IDs và endpoint là quyền tin cậy cao, không do model hoặc request body điều khiển. Sai owner IDs có thể khoá panel; sửa bằng config vận hành, không thêm bypass đặc biệt trong Discord.
- **Dữ liệu pending/audit:** Migration 0006/0007 phải chạy trước khi đăng ký lệnh mới. Pending role confirmations được xoá khi hết hạn lúc tạo modal tiếp; audit chủ động giữ để điều tra. Đặt retention theo nhu cầu, không xoá audit âm thầm khi confirm.
- **Quyền hệ thống Discord:** Không cấp Administrator cho bot chỉ để “đỡ lỗi”. Chỉ cấp permission cần thiết; bot manager toàn cục không có quyền override Discord server.
- **Scope evidence:** Typecheck/unit/SQLite/local build không chứng minh live Discord, workerd production hoặc account configuration đúng. Chưa triển khai remote, chưa revoke credential, chưa tự cài `cf` hay skill bundles.

## Checklist release tối thiểu

Chạy `npm run check` và `npm run security:audit`; kiểm secrets không nằm trong Git/diff công khai; apply migration vào staging chỉ khi chủ bot xác nhận; đăng ký commands đúng scope chỉ sau xác nhận; thử panel grant/revoke/expiry và quyền moderation/AutoMod trên server riêng; sau đó mới cân nhắc production.
