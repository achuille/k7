# K7

A self-hosted Discord music bot with a shared queue, automatic crossfades and volume leveling.

![Jane Remover playing in K7 with Aphex Twin, Ninajirachi and underscores in the queue](docs/player.gif)

## Play

Join a voice channel and type `/play` in the text channel where you want the player. Enter a title or paste a link.

| Command | Example |
| --- | --- |
| `/play` | Ninajirachi iPod Touch |
| `/album` | underscores Wallsocket |
| `/artist` | Kraftwerk |
| `/playlist` | A public Spotify, Apple Music, YouTube or SoundCloud link |

To hear Aphex Twin’s *Xtal* right after Jane Remover’s [*Census Designated*](https://music.apple.com/us/album/census-designated/1703895203?i=1703895346), choose **Play next**. Open **Queue** to move or remove tracks, or **History** to replay one.

Paste an Apple Music, Spotify or Deezer album link into `/play` or `/album`. K7 checks the artist, titles, order and durations against a YouTube Music release or an artist playlist. If the full album is unavailable, K7 looks up individual recordings. It skips store previews and stops the import after two consecutive failures.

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

[Twemoji](https://github.com/jdecked/twemoji) by Twitter and contributors · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) · resized for the preview.
