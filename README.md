# Sob Tracker Bot

A small Discord bot that counts sob reactions on each server member's messages. Replies use clean Discord Components V2 containers with no accent color or footer.

## Commands

- `,sob` — show your count
- `,sc` — short alias for `,sob`
- `,sob @user` or `,sob user-id` — show another member's count
- `,sobs` — show the top 10 leaderboard
- `,sl` — short alias for the all-time leaderboard
- `,sobs weekly` — show this week's leaderboard (week starts Monday in Pakistan time)
- `,sw` — short alias for the weekly leaderboard
- `,sobboard` — same leaderboard
- `,sobboard weekly` — weekly leaderboard with pagination
- `,reactorboard` or `,sobreactors` — show users giving the most sob reactions
- `,rb` — short alias for the reactor board
- `,sobprofile [@user]` — show total sobs, server rank, and this week's count
- `,sobstats`, `,stats`, or `,ss` — aliases for the stats card
- `,sp` — short alias for the sob profile
- `,botinfo` or `,bi` — show bot status
- `,developer` or `,dev` — show a clickable developer profile link
- `,sobadd @user amount` or `,sa` — owner-only: add sobs to a member
- `,sobremove @user amount` or `,sr` — owner-only: remove sobs from a member
- `,sobaudit [@user]` or `,saudit` — owner-only: view recent manual count changes
- `,prompt status|on|off|channel #channel|auto|quiet 23 8|quiet off` or `,ps` — owner-only: configure activity prompts and quiet hours
- `,sobemoji status|set emoji1,emoji2|reset` or `,se` — server managers: configure tracked sob emojis
- `,mediafilter status|on|off` or `,mf` / `,nsfwfilter` — server managers: remove **NSFW or gore** images/GIFs in non-NSFW channels (free HF classifier + anti-snipe + warning)
- `,shelp` or `,sobhelp` — show the command help menu
- `,sh` — short alias for the help menu

The default tracked reactions are the standard 😭 emoji and custom emojis named `sob`. A reaction add increases the message author's total; removing it decreases the total. The person who reacted is not the person whose score changes. Each reactor can count once per message, and bot reactions are ignored.

## Configure and run

1. Create a bot in the Discord Developer Portal and invite it with `View Channels`, `Send Messages`, `Manage Messages`, and `Read Message History` permissions (`Manage Messages` is required for the media filter delete/anti-snipe).
2. In **Bot → Privileged Gateway Intents**, enable **Message Content Intent**. The bot also needs guild message and reaction gateway events.
3. Copy `.env.example` to `.env` and set `DISCORD_TOKEN`.
4. Run `npm install`, then `npm start` with Node.js 22.13 or newer.

The SQLite file persists counts, prompt settings, server emoji settings, media-filter settings, and adjustment history across restarts. Keep `data/` on persistent storage. Set `DATABASE_PATH` if your host mounts a volume elsewhere. `SOB_EMOJIS` sets the default comma-separated emoji names or unicode emoji; server managers can override it per server with `,sobemoji`. `PREFIX` can change the command prefix.

When the media filter is on, the bot classifies image/GIF attachments and embeds with **free Hugging Face** image models (no paid API). Only media scored as **NSFW** or **violence/gore** above the thresholds is removed in non-NSFW channels: content is cleared first (anti-snipe), then deleted, and the sender is warned. Normal photos, memes, and SFW media are left alone. Managers and the bot owner are exempt. NSFW-marked channels are not filtered. Videos are not fully scanned.

Optional free `HF_TOKEN` from [huggingface.co/settings/tokens](https://huggingface.co/settings/tokens) improves rate limits (works without a token, but HF may throttle). Default model: `OwenElliott/image-safety-classifier-s` (labels NSFW / NSFL-gore / SFW). Override with `HF_SAFETY_MODEL` and `UNSAFE_SCORE_THRESHOLD` (default `0.65`).

## Railway / Docker

Deploy this folder as a Docker service. Add `DISCORD_TOKEN` in service variables. Mount a persistent volume at `/app/data`; the default database path is `./data/sobs.sqlite`. The included Dockerfile and `railway.json` are ready for this setup.

The bot counts reaction events it receives after it is online. Reactions that already existed before the bot joined or started are not imported automatically.

When a channel has at least 20 human, non-command messages in the past hour and a recent message in the past 10 minutes, the bot may post one light conversation prompt. It posts at most once per server every two hours. The owner can set prompt quiet hours with `,prompt quiet 23 8` (Pakistan time) or turn them off with `,prompt quiet off`. The developer ID configured in the bot is the only account allowed to adjust sob scores, view adjustment history, or change prompt settings.
