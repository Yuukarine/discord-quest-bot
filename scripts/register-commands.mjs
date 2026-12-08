import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDevVars } from '../gateway/discord-gateway.mjs';

export function commandDefinitions(scope) {
  if (!['guild', 'global'].includes(scope)) throw new Error('REGISTER_SCOPE must be guild or global');
  return [
    { name: 'panel', description: 'Control panel của chủ bot (chỉ trong DM)' },
    { name: 'admin-panel', description: 'Panel quản lí theo quyền được chủ bot cấp (chỉ trong DM)' },
    { name: 'settings', description: 'Panel AI/memory/kênh của server, dành cho owner hoặc quản lí bot' },
    { name: 'ai-control', description: 'Chủ bot tạm dừng/bật lại AI toàn bot trong DM; cần xác nhận' },
    { name: 'dashboard', description: 'Thống kê vận hành không chứa nội dung chat; owner/quản lí bot' },
    { name: 'forget', description: 'Xóa memory của bạn và bắt đầu hội thoại mới trong kênh này' },
    { name: 'memory', description: 'Bật/tắt memory cá nhân trong kênh này (opt-in 24 giờ)', options: [
      {name:'action',description:'Bật, tắt và xóa, hoặc xem trạng thái',type:3,required:true,choices:[
        {name:'Bật',value:'on'},{name:'Tắt và xóa',value:'off'},{name:'Trạng thái',value:'status'}
      ]}
    ] },
    { name: 'profile', description: 'Xem cấp quyền bot của bạn' },
    { name: 'quota', description: 'Xem quota AI hôm nay của server' },
    { name: 'status', description: 'Trạng thái bot, dành cho người quản lí bot' },
    { name: 'ping', description: 'Kiểm tra bot' },
    { name: 'ask', description: 'Hỏi trợ lý AI (có thể kèm ảnh, file văn bản, code hoặc file ZIP)', options: [
      { name: 'prompt', description: 'Câu hỏi', type: 3, required: true, max_length: 4000 },
      { name: 'file', description: 'Ảnh, tệp văn bản/code, tài liệu Office hoặc file ZIP đính kèm (tuỳ chọn)', type: 11, required: false },
    ] },
    { name: 'draw', description: 'Tạo và trả lời bằng hình ảnh AI (Workers AI Flux)', options: [
      { name: 'prompt', description: 'Mô tả hình ảnh muốn tạo (tiếng Việt hoặc tiếng Anh)', type: 3, required: true, min_length: 3, max_length: 500 },
    ] },
    { name: 'summary', description: 'Tóm tắt ngắn gọn cuộc trò chuyện hiện tại trong trí nhớ', options: [
      { name: 'focus', description: 'Trọng tâm muốn nhấn mạnh (tuỳ chọn)', type: 3, required: false, max_length: 300 },
    ] },
    { name: 'kb', description: 'Xem hoặc quản lý kho kiến thức/FAQ riêng của server', options: [
      { name: 'list', description: 'Xem danh sách mục kiến thức hiện có của server', type: 1 },
      { name: 'add', description: 'Thêm mục kiến thức/FAQ cho Yuuka tự tra cứu (Admin)', type: 1, options: [
        { name: 'title', description: 'Tiêu đề ngắn gọn (tối đa 80 ký tự)', type: 3, required: true, max_length: 80 },
        { name: 'content', description: 'Nội dung chi tiết (tối đa 1000 ký tự)', type: 3, required: true, max_length: 1000 },
      ] },
      { name: 'delete', description: 'Xóa một mục kiến thức theo ID (Admin)', type: 1, options: [
        { name: 'id', description: 'ID mục kiến thức cần xóa', type: 4, required: true, min_value: 1, max_value: 999999999 },
      ] },
    ] },
    { name: 'automod', description: 'Quản lí AutoMod; thay đổi luôn cần xác nhận', options: [
      { name: 'action', description: 'Xem trạng thái, chuẩn bị bật hoặc tắt rule của bot', type: 3, required: true, choices: [
        { name: 'Xem trạng thái', value: 'status' }, { name: 'Bật / cập nhật (xem trước)', value: 'setup' },
        { name: 'Tắt rule (xem trước)', value: 'disable' },
      ] },
      { name: 'preset', description: 'Preset khi chọn setup', type: 3, choices: [
        { name: 'Chặn spam mention', value: 'mentions' }, { name: 'Chặn từ khoá', value: 'keywords' },
      ] },
      { name: 'limit', description: 'Giới hạn mention 1–50; mặc định 5', type: 4, min_value: 1, max_value: 50 },
      { name: 'keywords', description: '1–25 từ khoá, tối đa 60 ký tự mỗi mục, ngăn bởi dấu phẩy', type: 3, min_length: 1, max_length: 1500 },
      { name: 'rule', description: 'Rule ID của bot cần tắt khi chọn disable', type: 3, min_length: 1, max_length: 20 },
    ] },
    { name: 'moderate', description: 'Thao tác quản trị do người xác nhận; không dùng AI', options: [
      { name: 'timeout', description: 'Xem trước timeout thành viên', type: 1, options: [
        { name: 'user', description: 'Thành viên đích', type: 6, required: true },
        { name: 'minutes', description: 'Thời hạn 1–40320 phút (tối đa 28 ngày)', type: 4, required: true, min_value: 1, max_value: 40320 },
      ] },
      { name: 'untimeout', description: 'Xem trước gỡ timeout thành viên', type: 1, options: [
        { name: 'user', description: 'Thành viên đích', type: 6, required: true },
      ] },
      { name: 'kick', description: 'Xem trước kick thành viên', type: 1, options: [
        { name: 'user', description: 'Thành viên đích', type: 6, required: true },
      ] },
      { name: 'ban', description: 'Xem trước ban; không xoá lịch sử tin nhắn', type: 1, options: [
        { name: 'user', description: 'Thành viên đích', type: 6, required: true },
      ] },
      { name: 'delete', description: 'Xem trước xoá đúng một tin nhắn theo ID', type: 1, options: [
        { name: 'channel', description: 'Channel chứa tin nhắn trong server này', type: 7, required: true, channel_types: [0, 2, 5, 10, 11, 12, 13] },
        { name: 'message', description: 'ID tin nhắn cần xoá', type: 3, required: true, min_length: 1, max_length: 20 },
      ] },
    ] },
  ].map(command => {
    if (scope !== 'global') return command;
    const isDmAdmin = ['panel', 'admin-panel', 'ai-control'].includes(command.name);
    const isGuildOnly = ['automod', 'moderate', 'settings', 'kb'].includes(command.name);
    const isUserInstallable = ['ask', 'draw', 'summary', 'ping', 'profile'].includes(command.name);
    return {
      ...command,
      contexts: isDmAdmin ? [1] : isGuildOnly ? [0] : isUserInstallable ? [0, 1, 2] : [0, 1],
      integration_types: isUserInstallable ? [0, 1] : [0],
    };
  })
    .filter(command => scope !== 'guild' || !['panel', 'admin-panel', 'ai-control'].includes(command.name));
}

/** Operational entry point. Importing definitions for tests never registers remotely. */
export async function registerCommands(env, fetcher = fetch) {
  const applicationId = env.DISCORD_APPLICATION_ID;
  const botToken = env.DISCORD_BOT_TOKEN;
  const guildId = env.DISCORD_GUILD_ID;
  const scope = env.REGISTER_SCOPE ?? 'guild';
  const id = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
  if (!id(applicationId) || !botToken || !['guild', 'global'].includes(scope) || (scope === 'guild' && !id(guildId))) {
    throw new Error('Set numeric DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN and (for guild scope) numeric DISCORD_GUILD_ID; REGISTER_SCOPE=guild|global');
  }
  const commands = commandDefinitions(scope);
  const route = scope === 'global' ? `applications/${applicationId}/commands` : `applications/${applicationId}/guilds/${guildId}/commands`;
  const response = await fetcher(`https://discord.com/api/v10/${route}`, {
    method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!response.ok) throw new Error(`Discord HTTP ${response.status}`);
  const registered = await response.json();
  return `Registered ${Array.isArray(registered) ? registered.length : 0} ${scope} commands.`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  loadDevVars(process.env);
  try { console.log(await registerCommands(process.env)); }
  catch (error) { console.error(error instanceof Error ? error.message : 'Discord command registration failed'); process.exitCode = 1; }
}
