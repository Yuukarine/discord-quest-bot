import { describe, expect, it, vi } from 'vitest';
import { commandDefinitions, registerCommands } from '../scripts/register-commands.mjs';

const definitions = commandDefinitions('global');
const byName = (name) => definitions.find(command => command.name === name);

describe('native Discord administration command definitions (local only)', () => {
  it('restricts administration to guilds and owner panel to DM', () => {
    expect(byName('automod')).toMatchObject({ contexts: [0], integration_types: [0] });
    expect(byName('moderate')).toMatchObject({ contexts: [0], integration_types: [0] });
    expect(byName('panel')).toMatchObject({ contexts: [1], integration_types: [0] });
    const guild = commandDefinitions('guild');
    expect(guild.some(x => x.name === 'panel')).toBe(false);
    expect(guild.find(x => x.name === 'automod')).toBeDefined();
    expect(guild.find(x => x.name === 'moderate')).toBeDefined();
    expect(guild.every(x => !('contexts' in x))).toBe(true);
  });
  it('exports only deterministic AutoMod actions and bounded supported parameters', () => {
    const options = Object.fromEntries(byName('automod').options.map(option => [option.name, option]));
    expect(options.action).toMatchObject({ type: 3, required: true });
    expect(options.action.choices.map(x => x.value)).toEqual(['status', 'setup', 'disable']);
    expect(options.preset.choices.map(x => x.value)).toEqual(['mentions', 'keywords']);
    expect(options.limit).toMatchObject({ type: 4, min_value: 1, max_value: 50 });
    expect(options.keywords).toMatchObject({ type: 3, min_length: 1, max_length: 1500 });
    expect(options.rule).toMatchObject({ type: 3, min_length: 1, max_length: 20 });
    expect(byName('automod').options.map(x => x.name)).toEqual(['action', 'preset', 'limit', 'keywords', 'rule']);
  });
  it('uses handler-matching moderation subcommands and typed target options', () => {
    const commands = Object.fromEntries(byName('moderate').options.map(option => [option.name, option]));
    expect(Object.keys(commands)).toEqual(['timeout', 'untimeout', 'kick', 'ban', 'delete']);
    for (const action of ['timeout', 'untimeout', 'kick', 'ban']) {
      expect(commands[action]).toMatchObject({ type: 1 });
      expect(commands[action].options[0]).toMatchObject({ name: 'user', type: 6, required: true });
    }
    expect(commands.timeout.options[1]).toMatchObject({ name: 'minutes', type: 4, required: true, min_value: 1, max_value: 40320 });
    expect(commands.delete.options[0]).toMatchObject({ name: 'channel', type: 7, required: true });
    expect(commands.delete.options[0].channel_types).not.toContain(1);
    expect(commands.delete.options[1]).toMatchObject({ name: 'message', type: 3, required: true, min_length: 1, max_length: 20 });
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
  it('only sends administration schema when registration is explicitly called with a fixture transport', async () => {
    const fetcher = vi.fn(async (_url, request) => new Response(request.body, {
      headers: { 'Content-Type': 'application/json' },
    }));
    await expect(registerCommands({ DISCORD_APPLICATION_ID: '444', DISCORD_BOT_TOKEN: 'fixture', REGISTER_SCOPE: 'global' }, fetcher))
      .resolves.toBe(`Registered ${definitions.length} global commands.`);
    expect(fetcher).toHaveBeenCalledOnce();
    const sent = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(sent.find(x => x.name === 'automod')).toEqual(byName('automod'));
    expect(sent.find(x => x.name === 'moderate')).toEqual(byName('moderate'));
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: 'PUT', redirect: 'error' });
  });
});
