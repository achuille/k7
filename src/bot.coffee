import {Client, Events, GatewayIntentBits, PermissionFlagsBits} from 'discord.js'
import {syncCommands} from './commands.js'
import {attachPlayer} from './player.js'

code = (err) -> err?.code ? err?.name
{DISCORD_TOKEN,MUSIC_CATALOG_FILE} = process.env
delete process.env[key] for key in ['DISCORD_TOKEN','SOUNDCLOUD_CLIENT_ID','SOUNDCLOUD_CLIENT_SECRET']
throw Error 'Missing DISCORD_TOKEN.' unless token = DISCORD_TOKEN?.trim()
export client = new Client intents:[GatewayIntentBits.Guilds,GatewayIntentBits.GuildVoiceStates],allowedMentions:{parse:[],repliedUser:false}
{sessions,handleCommand,audio} = attachPlayer client,MUSIC_CATALOG_FILE
export {sessions,handleCommand}

startup = setTimeout (-> process.exit 1),60000
client.once Events.ClientReady,(ready) ->
  clearTimeout startup
  console.log 'K7 online',ready.guilds.cache.size,'servers'
  console.log 'Invite:',ready.generateInvite(scopes:['bot','applications.commands'],permissions:PermissionFlagsBits.Administrator) unless ready.guilds.cache.size
  sync = -> syncCommands(ready.application).then ((n) -> console.log 'K7 commands updated',n),(err) ->
    console.warn 'Command sync failed',code(err)
    setTimeout(sync,60000).unref()
  sync()
shutdown = ->
  s.close() for s from sessions.values()
  audio.youtube.close()
  audio.memory.save()
  client.destroy()
process.once signal,shutdown for signal in ['SIGINT','SIGTERM']
client.login(token).catch (err) ->
  console.error 'Discord login failed.',code(err)
  process.exit 1
