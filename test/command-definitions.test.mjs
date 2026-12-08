import { describe, expect, it, vi } from 'vitest';
import { commandDefinitions, registerCommands } from '../scripts/register-commands.mjs';

const definitions = commandDefinitions('global');
const byName = (name) => definitions.find(command => command.name === name);

describe('native Discord DM-only admin command definitions (local only)', () => {
  it('registers ZERO guild commands and keeps all global commands strictly DM-only (contexts: [1])', () => {
    expect(commandDefinitions('guild')).toEqual([]);
    expect(definitions.map(x => x.name)).toEqual([
      'panel',
      'admin-panel',
      'ai-control',
      'dashboard',
      'status',
      'memory',
      'forget',
    ]);
    for (const cmd of definitions) {
      expect(cmd).toMatchObject({ contexts: [1], integration_types: [0] });
    }
    for (const removed of ['ask', 'draw', 'summary', 'kb', 'settings', 'automod', 'moderate', 'quota', 'ping', 'profile']) {
      expect(byName(removed)).toBeUndefined();
    }
  });

  it('keeps native command/option names, description lengths and required ordering valid', () => {
    function check(options) {
      let optionalSeen = false;
      for (const option of options) {
        expect(option.name).toMatch(/^[a-z0-9_-]{1,32}$/);
        expect(option.description.length).toBeGreaterThan(0);
        expect(option.description.length).toBeLessThanOrEqual(100);
        if (option.type !== 1) {
          if (!option.required) optionalSeen = true;
          else expect(optionalSeen).toBe(false);
        }
        if (option.options) check(option.options);
      }
    }
    check(definitions);
  });

  it('only sends DM-only schema when registration is explicitly called with a fixture transport', async () => {
    const fetcher = vi.fn(async (_url, request) => new Response(request.body, {
      headers: { 'Content-Type': 'application/json' },
    }));
    await expect(registerCommands({ DISCORD_APPLICATION_ID: '444', DISCORD_BOT_TOKEN: 'fixture', REGISTER_SCOPE: 'global' }, fetcher))
      .resolves.toBe(`Registered ${definitions.length} global commands.`);
    expect(fetcher).toHaveBeenCalledOnce();
    const sent = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(sent.find(x => x.name === 'panel')).toEqual(byName('panel'));
    expect(sent.find(x => x.name === 'admin-panel')).toEqual(byName('admin-panel'));
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: 'PUT', redirect: 'error' });

    await expect(registerCommands({ DISCORD_APPLICATION_ID: '444', DISCORD_BOT_TOKEN: 'fixture', DISCORD_GUILD_ID: '555', REGISTER_SCOPE: 'guild' }, fetcher))
      .resolves.toBe('Registered 0 guild commands.');
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual([]);
  });
});
