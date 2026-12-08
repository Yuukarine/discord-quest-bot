import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDevVars } from '../gateway/discord-gateway.mjs';

export function commandDefinitions(scope) {
  if (!['guild', 'global'].includes(scope)) throw new Error('REGISTER_SCOPE must be guild or global');
  // Group/server chats intentionally have ZERO slash commands: users interact naturally via
  // "Yuuka ...", @mention, or reply with auto-detected text/image/PDF/file/ZIP/voice/draw.
  // All slash commands are strictly Owner & Manager tools inside private DM (contexts: [1]).
  if (scope === 'guild') return [];
  return [
    { name: 'panel', description: 'Control panel của chủ bot (chỉ trong DM)' },
    { name: 'admin-panel', description: 'Panel quản lí theo quyền được chủ bot cấp (chỉ trong DM)' },
    { name: 'ai-control', description: 'Chủ bot tạm dừng/bật lại AI toàn bot trong DM; cần xác nhận' },
    { name: 'dashboard', description: 'Thống kê vận hành không chứa nội dung chat (chỉ trong DM)' },
    { name: 'status', description: 'Trạng thái bot, dành cho chủ bot / người quản lí trong DM' },
    { name: 'memory', description: 'Bật/tắt memory cá nhân trong DM (opt-in 24 giờ)', options: [
      {name:'action',description:'Bật, tắt và xóa, hoặc xem trạng thái',type:3,required:true,choices:[
        {name:'Bật',value:'on'},{name:'Tắt và xóa',value:'off'},{name:'Trạng thái',value:'status'}
      ]}
    ] },
    { name: 'forget', description: 'Xóa memory và bắt đầu hội thoại mới trong DM' },
  ].map(command => ({
    ...command,
    contexts: [1],
    integration_types: [0],
  }));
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
