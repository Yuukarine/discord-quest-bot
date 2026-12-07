# Quản trị server: AutoMod + Discord REST

## Trạng thái

Đã có backend/interaction handlers và local fixture tests. Gateway Node đã dùng `discord.js@14.28.1`; Worker giữ REST admin, RBAC, audit, quota và safety. **Chưa deploy remote, đăng ký slash commands, tạo/bật/tắt rule hoặc thực hiện moderation trên Discord thật.** Không có MCP/LLM tool quản trị server: mọi action bên dưới đến từ interaction xác định do người bấm.

## Hai lớp quyền độc lập

1. Là **owner** hoặc **manager do owner cấp** trong DM panel.
2. Có quyền Discord thật tại guild; **bot cũng phải có quyền tương ứng**.

Discord Administrator không tự cấp bot manager. Ngược lại bot owner/manager không tự vượt quyền Discord. Backend lấy guild, member, bot member và roles hiện tại qua Discord REST, không tin một chuỗi permissions do client gửi. Khi xác nhận phải kiểm lại quyền và target trước khi claim pending.

| Chức năng | Quyền Discord của cả actor và bot | Kiểm thêm |
|---|---|---|
| AutoMod xem/tạo/cập nhật/tắt | Manage Server (`MANAGE_GUILD`) | Actor/bot thực sự thuộc guild; chỉ mutate rule do bot tạo có tên riêng |
| Timeout/gỡ timeout | Moderate Members | Không đích là Administrator; actor/bot role cao hơn target |
| Kick | Kick Members | Actor/bot role cao hơn target |
| Ban | Ban Members | Actor/bot role cao hơn target; không xoá lịch sử tin khi ban |
| Xoá một tin | Manage Messages + View Channel | Channel thuộc guild; quyền hiệu lực sau channel overwrites của actor và bot; message đúng channel |

Guild owner và Discord Administrator được hưởng semantics quyền của Discord, nhưng vẫn cần cấp owner/manager bot. Không thao tác lên chính actor, bot, chủ guild hoặc target bot trong các lệnh thành viên. Trường hợp bằng role position bị từ chối bảo thủ thay vì đoán có thể được phép.

**Không cấp Administrator cho bot để bỏ qua cấu hình.** Chỉ bật chức năng cần thiết và các permission tương ứng; thêm bot vào role cao hơn những member dự định quản lí nhưng không vượt quyền cần thiết.

## AutoMod

`/automod action:status` mở giao diện trạng thái và nút điều khiển. Trường `action` là bắt buộc trong slash command.

| Lệnh | Hành vi |
|---|---|
| `/automod action:setup preset:mentions limit:5` | Xem trước rule chặn tin vượt 5 mentions; giới hạn nhập 1–50 |
| `/automod action:setup preset:keywords keywords:từ_1,từ_2` | Xem trước rule chặn từ khoá; nhập 1–25 mục phân cách dấu phẩy, mỗi mục tối đa 60 ký tự |
| Nút **Chặn từ khoá** | Mở modal nhập danh sách trước khi tạo preview |
| `/automod action:disable rule:RULE_ID` | Xem trước tắt rule thuộc bot; không xoá rule |

Preset sử dụng hai tên `bot-ai:mentions` và `bot-ai:keywords`. Chỉ tạo/cập nhật rule có tên đó và `creator_id` đúng bot. Tên trùng thuộc người khác, nhiều rule trùng tên hoặc trigger không khớp sẽ bị từ chối; không tự ghi đè. Trạng thái có thể liệt kê rule khác ở chế độ đọc (tối đa15).

**Tác dụng cấp server:** preset bật rule cho toàn guild, không chỉ các tin chat với bot, và đặt `exempt_roles=[]`, `exempt_channels=[]`. Các miễn trừ mặc định của Discord vẫn theo nền tảng. Preset hiện chỉ **block message**, không gửi alert và không tự timeout; rule mention bật mention raid protection. Preview từ khoá hiển thị danh sách JSON escaped trong phản hồi riêng tư để kiểm đúng cấu hình. Từ chỉ gồm wildcard `*` bị từ chối; preview escaped quá dài cũng bị từ chối trước tạo pending, không âm thầm cắt bớt. Wildcard/từ quá rộng vẫn có thể chặn nhầm nhiều tin: chỉ dùng danh sách đã rà, đọc preview, thử trên server riêng trước.

Nút chuẩn bị/submit modal **chưa áp dụng rule**. Sau preview phải xác nhận trong 120 giây bằng cùng tài khoản, cùng guild; backend đọc lại rule/quyền và claim pending một lần rồi mới gọi REST. Tắt rule cũng phải qua preview+confirm.

## Moderation xác định

```text
/moderate timeout user:USER minutes:10
/moderate untimeout user:USER
/moderate kick user:USER
/moderate ban user:USER
/moderate delete channel:CHANNEL message:MESSAGE_ID
```

`USER`, `CHANNEL`, `MESSAGE_ID` là các giá trị chọn/nhập trong Discord UI. Timeout hợp lệ 1–40.320 phút (28 ngày); gỡ timeout gửi giá trị null. Delete chỉ xoá **một** message, không có bulk purge. Ban không xoá tin lịch sử (`delete_message_seconds=0`). Không có lệnh tự động dựa trên AI, không bulk ban hoặc tự điều chỉnh role.

Mọi lệnh trả preview có target và hành động, chưa thay đổi Discord. Bấm xác nhận trong 120 giây bằng cùng actor/guild mới thực hiện. Không dùng bộ lệnh này qua DM; DM panel chỉ quản lí cấp quyền bot, không cho phép nhập guild ID để quản trị từ xa.

## Pending, audit và lỗi mơ hồ

- Guild actions lưu trong `bot_admin_actions`/`bot_guild_audit` (migration 0006); DM role confirmations dùng `bot_panel_confirmations` riêng (migration 0007).
- Guild action bound actor+guild+kind, hết hạn 120 giây; pending+audit lưu trước preview. Claim chuyển sang executing một lần trước REST, chặn replay dù người dùng bấm lặp.
- Trước confirm, kiểm lại bot-role, quyền Discord, hierarchy/channel và tình trạng rule/target. Thu hồi manager làm pending không còn đủ quyền.
- Thành công phải có HTTP response Discord và ghi audit; log/response không chứa bot token hoặc nội dung lỗi upstream.
- 429, timeout hoặc mất kết nối không tự retry mutation. Discord có thể đã áp dụng trước khi phản hồi mất; pending đã claim không được mở lại. Kiểm trạng thái Discord/AutoMod trước khi tạo preview mới. D1+Discord không có transaction chung; không cam kết remote exactly-once.
- REST fixed Discord origin, redirect:error, timeout 10 giây, body trả về giới hạn 256 KiB. Lỗi sẽ phản hồi category/generic notice, không đưa nguyên body lỗi vào Discord.

Các thao tác này **không gọi AI và không tiêu thụ quota AI**. Miễn quota của owner/manager không làm miễn kiểm quyền hoặc safety khi họ chat AI.

## Chuẩn bị activation staging

Chỉ thực hiện sau xác nhận vận hành của chủ bot:

1. Xác nhận app/bot/account/guild staging, bot token/owner IDs, backup và quyền tối thiểu.
2. Apply **toàn bộ migrations 0001–0009** đúng D1 staging, không bỏ migrations cũ và không dùng D1 production.
3. Deploy staging; đăng ký guild commands vào server thử hoặc global command đúng contexts. `/automod` và `/moderate` là guild-only; `/panel` bot-DM-only.
4. Thử user thường, Discord-admin chưa được cấp manager, manager không có permission guild, manager đủ quyền, bot thiếu quyền/role thấp, target sai guild/channel.
5. Thử expiry/replay, role revocation sau preview, DB/audit errors, mocked 429/timeout. Thử rule hẹp và xác nhận tác dụng toàn guild trước khi dùng server thật.

SDK Gateway không đăng ký commands hoặc cấp permission cho bot tự động. Xem [Gateway](/home/yuukari_ne/My-Project/bot-agent-main/gateway/README.md), [control panel](/home/yuukari_ne/My-Project/bot-agent-main/docs/CONTROL_PANEL.md), [security review](/home/yuukari_ne/My-Project/bot-agent-main/docs/SECURITY_REVIEW.md).
