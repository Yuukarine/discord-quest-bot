export type DirectoryPlatform = "discord" | "telegram";
export type DirectoryKind = "scope" | "manager";

export interface DirectoryLabel {
  entityId: string;
  displayName: string;
  note: string;
  updatedAt: number;
}

export function cleanLabelText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n\t<>`]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export async function loadDirectoryLabels(
  db: D1Database,
  platform: DirectoryPlatform,
  kind?: DirectoryKind,
): Promise<Map<string, DirectoryLabel>> {
  const map = new Map<string, DirectoryLabel>();
  try {
    const stmt = kind
      ? db.prepare(
        "SELECT entity_id, display_name, note, updated_at FROM bot_directory_labels WHERE platform = ? AND kind = ?",
      ).bind(platform, kind)
      : db.prepare(
        "SELECT entity_id, display_name, note, updated_at FROM bot_directory_labels WHERE platform = ?",
      ).bind(platform);
    const res = await stmt.all<{ entity_id: string; display_name: string; note: string; updated_at: number }>();
    for (const r of res.results) {
      map.set(r.entity_id, {
        entityId: r.entity_id,
        displayName: r.display_name ?? "",
        note: r.note ?? "",
        updatedAt: r.updated_at ?? 0,
      });
    }
  } catch {
    // Graceful degradation if migration 0013 hasn't been applied in an isolated test
  }
  return map;
}

export async function upsertDirectoryLabel(
  db: D1Database,
  params: {
    entityId: string;
    platform: DirectoryPlatform;
    kind: DirectoryKind;
    displayName?: string;
    note?: string;
    preserveNote?: boolean;
  },
): Promise<void> {
  const name = cleanLabelText(params.displayName, 60);
  const note = cleanLabelText(params.note, 160);
  const now = Date.now();
  try {
    if (params.preserveNote) {
      await db.prepare(
        `INSERT INTO bot_directory_labels(entity_id, platform, kind, display_name, note, updated_at)
         VALUES (?, ?, ?, ?, '', ?)
         ON CONFLICT(entity_id) DO UPDATE SET
           display_name = CASE WHEN excluded.display_name != '' AND bot_directory_labels.display_name = '' THEN excluded.display_name ELSE bot_directory_labels.display_name END,
           updated_at = CASE WHEN excluded.display_name != '' AND bot_directory_labels.display_name = '' THEN excluded.updated_at ELSE bot_directory_labels.updated_at END`,
      ).bind(params.entityId, params.platform, params.kind, name, now).run();
    } else {
      await db.prepare(
        `INSERT INTO bot_directory_labels(entity_id, platform, kind, display_name, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(entity_id) DO UPDATE SET
           display_name = excluded.display_name,
           note = excluded.note,
           updated_at = excluded.updated_at`,
      ).bind(params.entityId, params.platform, params.kind, name, note, now).run();
    }
  } catch {
    // Best-effort metadata label write; never block main flow
  }
}

const AUDIT_ACTION_LABELS: Record<string, string> = {
  grant_manager: "Thêm quản trị viên",
  revoke_manager: "Gỡ quản trị viên",
  update_manager_perms: "Cập nhật quyền quản trị viên",
  update_ceiling: "Cập nhật giới hạn quyền chung",
  update_global_default: "Đổi cài đặt mặc định",
  cleanup_stuck: "Gỡ câu hỏi bị kẹt",
  srv_toggle_ai: "Bật/tắt AI trong nhóm",
  srv_features: "Đổi tính năng AI trong nhóm",
  update_group_settings: "Cập nhật cài đặt nhóm",
  srv_quota: "Đổi giới hạn lượt hỏi ngày",
  srv_block: "Chặn/bỏ chặn nhóm",
  block_guild: "Chặn nhóm/server",
  unblock_guild: "Bỏ chặn nhóm/server",
  global_ai_toggle: "Bật/tắt AI toàn nền tảng",
  broadcast: "Gửi thông báo",
  clean_bot_messages: "Dọn tin nhắn của bot",
  update_directory_label: "Đổi tên gợi nhớ & ghi chú",
  kb_upsert: "Cập nhật kho kiến thức nhóm",
  kb_delete: "Xóa mục kiến thức nhóm",
  nl_moderation: "Quản trị ngôn ngữ tự nhiên (AI)",
  antispam_toggle: "Bật/tắt chống spam",
  antispam_action: "Tự động chặn spam",
  tg_mod_mute: "Tắt tiếng thành viên",
  tg_mod_unmute: "Mở tiếng thành viên",
  tg_mod_kick: "Mời ra khỏi nhóm",
  tg_mod_ban: "Chặn thành viên",
  tg_mod_delete: "Xóa tin nhắn",
};

export function translateAuditAction(action: string): string {
  if (AUDIT_ACTION_LABELS[action]) return AUDIT_ACTION_LABELS[action];
  if (action.startsWith("settings_v")) return `Lưu cài đặt nhóm (lần ${action.slice("settings_v".length)})`;
  return action;
}

const OUTCOME_LABELS: Record<string, string> = {
  answered: "Đã trả lời",
  answer_unavailable: "AI tạm không phản hồi",
  delivery_exhausted: "Không gửi được tin nhắn",
  stream_interrupted: "Mất kết nối giữa chừng",
  memory_unavailable: "Không đọc được trí nhớ",
  paused: "AI đang tạm dừng",
  owner_cleanup: "Đã gỡ câu hỏi bị kẹt",
  safety_stop: "Dừng do bộ lọc an toàn",
  limit_reached: "Chạm giới hạn độ dài trả lời",
};

export function translateOutcome(outcome: string): string {
  return OUTCOME_LABELS[outcome] ?? outcome;
}

export const ANNOUNCEMENT_STYLES = {
  info: { label: "Thông báo chung", prefix: "📢 Thông báo từ Yuuka" },
  maintenance: { label: "Bảo trì hệ thống", prefix: "🛠️ Thông báo bảo trì Yuuka" },
  update: { label: "Tính năng mới", prefix: "✨ Cập nhật mới từ Yuuka" },
  important: { label: "Lưu ý quan trọng", prefix: "⚠️ Lưu ý quan trọng từ Yuuka" },
} as const;

export type AnnouncementStyle = keyof typeof ANNOUNCEMENT_STYLES;
