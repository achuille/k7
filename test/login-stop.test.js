import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {Client, Events} from 'discord.js';
import {isolate} from './fixtures/startup.mjs';
import {commands} from '../dist/commands.js';

test('stopping during login cancels the startup watchdog and ignores late gateway events',async t=>{
  const getStop=isolate(t);
  const gate=Promise.withResolvers();
  t.mock.timers.enable({apis:['setTimeout']});
  const exit=t.mock.method(process,'exit',()=>{});
  t.mock.method(Client.prototype,'login',()=>gate.promise);
  process.env.DISCORD_TOKEN='offline';
  const {client,shutdownSignal}=await import('../dist/bot.js');
  const destroy=t.mock.method(client,'destroy');
  const shutdown=getStop();
  shutdown();
  shutdown();
  assert.equal(shutdownSignal.aborted,true);
  await tick();
  t.mock.timers.tick(60000);
  const get=t.mock.fn(async()=>[...commands.values()]);
  client.emit(Events.ClientReady,{guilds:{cache:new Map([['a',{}]])},
    application:{id:'offline',client:{rest:{get}}}});
  gate.reject(new Error('Gateway closed during login'));
  await tick();
  assert.equal(exit.mock.callCount(),0);
  assert.equal(get.mock.callCount(),0);
  assert.equal(destroy.mock.callCount(),1);
});
