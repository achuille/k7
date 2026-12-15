# K7

A self-hosted Discord music bot with a shared queue, automatic crossfades and volume leveling.

![K7 player and queue preview with a spinning disc and playback controls](docs/player.gif)

## Play

Join a voice channel and type `/play` in the text channel where you want the player. Enter a title or paste a link.

| Command | Example |
| --- | --- |
| `/play` | Daft Punk Digital Love |
| `/album` | Discovery Daft Punk |
| `/artist` | Justice |
| `/playlist` | A public Spotify, Apple Music, YouTube or SoundCloud link |

Choose **Play next** to put a track first. Open **Queue** to move or remove tracks, or **History** to replay one.

Spotify and Apple Music supply track details. K7 looks for a full recording and skips unavailable tracks. It never plays store previews.

## Run locally

Install Node.js 22.12+, FFmpeg, curl and [yt-dlp](https://github.com/yt-dlp/yt-dlp). Create a bot in the [Discord Developer Portal](https://discord.com/developers/applications).

```sh
npm ci
cp .env.example .env
```

Set `DISCORD_TOKEN` in `.env`, then run `npm start`. On first launch, K7 prints an invite link that requests Administrator access. Review the permissions before inviting it.

Run `npm test` to check playback and commands offline.

## Home Assistant OS

On amd64, copy a clean checkout into [`/local_apps/k7`](https://contributors.home-assistant.io/apps/first-app/), refresh the app store and install K7. Set `discord_token` in the app configuration, then start the app.
