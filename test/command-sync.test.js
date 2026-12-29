import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {Client, Events} from 'discord.js';
import {isolate} from './fixtures/startup.mjs';

test('a failed command sync retries only while the bot is running',async t=>{
  const getStop=isolate(t);
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(Client.prototype,'login',async()=>{});
  t.mock.method(console,'warn',()=>{});
  process.env.DISCORD_TOKEN='offline';
  const {client}=await import('../dist/bot.js');
  const get=t.mock.fn(async()=>{throw Error('Gateway unavailable');});
  client.emit(Events.ClientReady,{guilds:{cache:new Map([['a',{}]])},
    application:{id:'offline',client:{rest:{get}}}});
  await tick();
  t.mock.timers.tick(60000);
  await tick();
  assert.equal(get.mock.callCount(),2);
  const stop=getStop();
  stop();
  t.mock.timers.tick(60000);
  await tick();
  assert.equal(get.mock.callCount(),2);
});
