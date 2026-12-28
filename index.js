require('dotenv').config({ override: true });

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  ComponentType,
  ContainerBuilder,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
} = require('discord.js');

const token = process.env.DISCORD_TOKEN?.trim();
if (!token) {
  console.error('DISCORD_TOKEN is missing. Copy .env.example to .env and add your bot token.');
  process.exit(1);
}

const prefix = process.env.PREFIX || ',';
const developerId = '1452174704873046106';
// Free Hugging Face Inference (optional token raises rate limits — free account is enough)
const hfToken = process.env.HF_TOKEN?.trim() || process.env.HUGGINGFACE_TOKEN?.trim() || '';
// Labels: NSFW (sexual), NSFL (gore), SFW
const hfSafetyModel = process.env.HF_SAFETY_MODEL?.trim() || 'OwenElliott/image-safety-classifier-s';
const defaultTrackedEmojiNames = new Set(
  (process.env.SOB_EMOJIS || 'sob,😭')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean),
);
const mediaClassificationCache = new Map();
const MEDIA_CACHE_MAX = 500;
const UNSAFE_SCORE_THRESHOLD = Number(process.env.UNSAFE_SCORE_THRESHOLD || 0.65);
const engagementWindowMs = 60 * 60 * 1000;
const engagementIntervalMs = 2 * 60 * 60 * 1000;
const engagementRecentMs = 10 * 60 * 1000;
const engagementMinMessages = 20;
const activityByGuild = new Map();
let engagementTimer = null;
let engagementCheckRunning = false;
const engagementPrompts = [
  'chat check: drop one tiny win from today',
  'quick poll: what song is on repeat for you lately?',
  'friendly hot take time: what snack is S-tier?',
  'pick one: late-night snacks or breakfast food?',
  'what is one low-effort thing that instantly improves your day?',
];

const databasePath = path.resolve(process.env.DATABASE_PATH || './data/sobs.sqlite');
fs.mkdirSync(path.dirname(databasePath), { recursive: true });
const db = new DatabaseSync(databasePath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec(`
  CREATE TABLE IF NOT EXISTS sob_reactions (
    guild_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    reactor_id TEXT NOT NULL,
    message_author_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (guild_id, message_id, reactor_id)
  );
  CREATE INDEX IF NOT EXISTS sob_reactions_guild_author
    ON sob_reactions (guild_id, message_author_id);
  CREATE TABLE IF NOT EXISTS sob_adjustments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    delta INTEGER NOT NULL,
    weekly_delta INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS sob_adjustments_guild_user
    ON sob_adjustments (guild_id, user_id);
  CREATE TABLE IF NOT EXISTS chat_engagement_posts (
    guild_id TEXT PRIMARY KEY,
    last_post_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_prompt_settings (
    guild_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    channel_id TEXT
  );
  CREATE TABLE IF NOT EXISTS sob_adjustment_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    delta INTEGER NOT NULL,
    total_after INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS sob_adjustment_audit_guild_user
    ON sob_adjustment_audit (guild_id, user_id, id);
  CREATE TABLE IF NOT EXISTS chat_prompt_quiet_hours (
    guild_id TEXT PRIMARY KEY,
    start_hour INTEGER NOT NULL,
    end_hour INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS guild_sob_emoji_settings (
    guild_id TEXT PRIMARY KEY,
    emoji_values TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS guild_media_filter (
    guild_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0
  );
`);

const reactionColumns = db.prepare('PRAGMA table_info(sob_reactions)').all();
if (!reactionColumns.some((column) => column.name === 'emoji_key')) {
  db.exec("ALTER TABLE sob_reactions ADD COLUMN emoji_key TEXT NOT NULL DEFAULT 'legacy'");
}

const addReaction = db.prepare(`
  INSERT OR IGNORE INTO sob_reactions (guild_id, message_id, reactor_id, message_author_id, emoji_key)
  VALUES (?, ?, ?, ?, ?)
`);
const removeReaction = db.prepare(`
  DELETE FROM sob_reactions WHERE guild_id = ? AND message_id = ? AND reactor_id = ?
`);
const getStoredReaction = db.prepare(`
  SELECT emoji_key FROM sob_reactions WHERE guild_id = ? AND message_id = ? AND reactor_id = ?
`);
const updateReactionEmojiKeys = db.prepare(`
  UPDATE sob_reactions SET emoji_key = ? WHERE guild_id = ? AND message_id = ? AND reactor_id = ?
`);
const allScoresCte = `
  WITH score_parts(user_id, points) AS (
    SELECT message_author_id, COUNT(*)
    FROM sob_reactions WHERE guild_id = ?
    GROUP BY message_author_id
    UNION ALL
    SELECT user_id, SUM(delta)
    FROM sob_adjustments WHERE guild_id = ?
    GROUP BY user_id
  ), scores AS (
    SELECT user_id, MAX(0, SUM(points)) AS total
    FROM score_parts GROUP BY user_id
  )
`;
const weeklyScoresCte = `
  WITH score_parts(user_id, points) AS (
    SELECT message_author_id, COUNT(*)
    FROM sob_reactions
    WHERE guild_id = ?
      AND created_at >= datetime('now', '+5 hours', 'start of day', 'weekday 0', '-6 days', '-5 hours')
    GROUP BY message_author_id
    UNION ALL
    SELECT user_id, SUM(weekly_delta)
    FROM sob_adjustments
    WHERE guild_id = ?
      AND created_at >= datetime('now', '+5 hours', 'start of day', 'weekday 0', '-6 days', '-5 hours')
    GROUP BY user_id
  ), scores AS (
    SELECT user_id, MAX(0, SUM(points)) AS total
    FROM score_parts GROUP BY user_id
  )
`;
const getCount = db.prepare(`${allScoresCte}
  SELECT COALESCE((SELECT total FROM scores WHERE user_id = ?), 0) AS total
`);
const getLeaderboardCount = db.prepare(`
  ${allScoresCte}
  SELECT COUNT(*) AS total FROM scores WHERE total > 0
`);
const getLeaderboard = db.prepare(`
  ${allScoresCte}
  SELECT user_id, total FROM scores
  WHERE total > 0
  ORDER BY total DESC, user_id ASC
  LIMIT 10 OFFSET ?
`);
const getWeeklyLeaderboardCount = db.prepare(`
  ${weeklyScoresCte}
  SELECT COUNT(*) AS total FROM scores WHERE total > 0
`);
const getWeeklyLeaderboard = db.prepare(`
  ${weeklyScoresCte}
  SELECT user_id, total FROM scores
  WHERE total > 0
  ORDER BY total DESC, user_id ASC
  LIMIT 10 OFFSET ?
`);
const getReactorLeaderboardCount = db.prepare(`
  SELECT COUNT(DISTINCT reactor_id) AS total
  FROM sob_reactions
  WHERE guild_id = ?
`);
const getReactorLeaderboard = db.prepare(`
  SELECT reactor_id AS user_id, COUNT(*) AS total
  FROM sob_reactions
  WHERE guild_id = ?
  GROUP BY reactor_id
  ORDER BY total DESC, user_id ASC
  LIMIT 10 OFFSET ?
`);
const getWeeklyCount = db.prepare(`
  ${weeklyScoresCte}
  SELECT COALESCE((SELECT total FROM scores WHERE user_id = ?), 0) AS total
`);
const getSobRank = db.prepare(`
  ${allScoresCte}
  SELECT COUNT(*) + 1 AS rank
  FROM scores
  WHERE total > 0 AND (total > ? OR (total = ? AND user_id < ?))
`);
const addScoreAdjustment = db.prepare(`
  INSERT INTO sob_adjustments (guild_id, user_id, delta, weekly_delta)
  VALUES (?, ?, ?, ?)
`);
const getLastEngagementPost = db.prepare(`
  SELECT last_post_at FROM chat_engagement_posts WHERE guild_id = ?
`);
const setLastEngagementPost = db.prepare(`
  INSERT INTO chat_engagement_posts (guild_id, last_post_at) VALUES (?, ?)
  ON CONFLICT(guild_id) DO UPDATE SET last_post_at = excluded.last_post_at
`);
const getPromptSettings = db.prepare(`
  SELECT enabled, channel_id FROM chat_prompt_settings WHERE guild_id = ?
`);
const setPromptEnabled = db.prepare(`
  INSERT INTO chat_prompt_settings (guild_id, enabled, channel_id) VALUES (?, ?, NULL)
  ON CONFLICT(guild_id) DO UPDATE SET enabled = excluded.enabled
`);
const setPromptChannel = db.prepare(`
  INSERT INTO chat_prompt_settings (guild_id, enabled, channel_id) VALUES (?, 1, ?)
  ON CONFLICT(guild_id) DO UPDATE SET channel_id = excluded.channel_id
`);
const getPromptQuietHours = db.prepare(`
  SELECT start_hour, end_hour FROM chat_prompt_quiet_hours WHERE guild_id = ?
`);
const setPromptQuietHours = db.prepare(`
  INSERT INTO chat_prompt_quiet_hours (guild_id, start_hour, end_hour) VALUES (?, ?, ?)
  ON CONFLICT(guild_id) DO UPDATE SET start_hour = excluded.start_hour, end_hour = excluded.end_hour
`);
const clearPromptQuietHours = db.prepare('DELETE FROM chat_prompt_quiet_hours WHERE guild_id = ?');
const getGuildSobEmojiSettings = db.prepare('SELECT emoji_values FROM guild_sob_emoji_settings WHERE guild_id = ?');
const setGuildSobEmojiSettings = db.prepare(`
  INSERT INTO guild_sob_emoji_settings (guild_id, emoji_values) VALUES (?, ?)
  ON CONFLICT(guild_id) DO UPDATE SET emoji_values = excluded.emoji_values
`);
const clearGuildSobEmojiSettings = db.prepare('DELETE FROM guild_sob_emoji_settings WHERE guild_id = ?');
const getMediaFilterEnabled = db.prepare('SELECT enabled FROM guild_media_filter WHERE guild_id = ?');
const setMediaFilterEnabled = db.prepare(`
  INSERT INTO guild_media_filter (guild_id, enabled) VALUES (?, ?)
  ON CONFLICT(guild_id) DO UPDATE SET enabled = excluded.enabled
`);
const insertSobAudit = db.prepare(`
  INSERT INTO sob_adjustment_audit (guild_id, actor_id, user_id, delta, total_after)
  VALUES (?, ?, ?, ?, ?)
`);
const getRecentSobAudit = db.prepare(`
  SELECT user_id, delta, total_after, created_at
  FROM sob_adjustment_audit WHERE guild_id = ?
  ORDER BY id DESC LIMIT 10
`);
const getRecentSobAuditForUser = db.prepare(`
  SELECT user_id, delta, total_after, created_at
  FROM sob_adjustment_audit WHERE guild_id = ? AND user_id = ?
  ORDER BY id DESC LIMIT 10
`);

const leaderboardModes = {
  all: {
    title: 'Sobboard',
    empty: 'No sob reactions have been counted in this server yet.',
    count: getLeaderboardCount,
    rows: getLeaderboard,
    countArgs: (guildId) => [guildId, guildId],
    rowArgs: (guildId, offset) => [guildId, guildId, offset],
    unit: (total) => total === 1 ? 'sob' : 'sobs',
  },
  weekly: {
    title: 'Weekly Sobboard',
    empty: 'No sob reactions have been counted this week yet.',
    count: getWeeklyLeaderboardCount,
    rows: getWeeklyLeaderboard,
    countArgs: (guildId) => [guildId, guildId],
    rowArgs: (guildId, offset) => [guildId, guildId, offset],
    unit: (total) => total === 1 ? 'sob' : 'sobs',
  },
  reactors: {
    title: 'Sob Reactorboard',
    empty: 'No sob reactions have been given in this server yet.',
    count: getReactorLeaderboardCount,
    rows: getReactorLeaderboard,
    countArgs: (guildId) => [guildId],
    rowArgs: (guildId, offset) => [guildId, offset],
    unit: (total) => total === 1 ? 'reaction given' : 'reactions given',
  },
};

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
});

function normalizeSobEmoji(value) {
  const input = String(value || '').trim();
  const customMention = input.match(/^<a?:([\w]+):\d+>$/);
  if (customMention) return customMention[1].toLowerCase();
  const colonName = input.match(/^:([\w]+):$/);
  if (colonName) return colonName[1].toLowerCase();
  return input.toLowerCase();
}

function getTrackedEmojiNames(guildId) {
  const row = getGuildSobEmojiSettings.get(guildId);
  if (!row) return defaultTrackedEmojiNames;
  try {
    return new Set(JSON.parse(row.emoji_values));
  } catch (error) {
    console.error(`Could not read sob emoji settings for guild ${guildId}:`, error.message);
    return defaultTrackedEmojiNames;
  }
}

function isSobReaction(reaction, guildId) {
  return getTrackedEmojiNames(guildId).has(normalizeSobEmoji(reaction.emoji.name));
}

function reactionEmojiKey(reaction) {
  return reaction.emoji.id
    ? `id:${reaction.emoji.id}`
    : `name:${normalizeSobEmoji(reaction.emoji.name)}`;
}

function parseStoredEmojiKeys(value) {
  if (value === 'legacy') return ['legacy'];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [value];
  } catch {
    return [value];
  }
}

function makeCard(lines) {
  const content = lines.join('\n');
  const container = new ContainerBuilder().addTextDisplayComponents(
    new TextDisplayBuilder().setContent(content),
  );
  // No accent color is set, so the container has no colored left edge.
  return { components: [container], flags: MessageFlags.IsComponentsV2 };
}

function formatUptime(milliseconds) {
  let seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  const days = Math.floor(seconds / 86400);
  seconds %= 86400;
  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;
  const minutes = Math.floor(seconds / 60);
  seconds %= 60;
  return [
    days ? `${days}d` : null,
    hours ? `${hours}h` : null,
    minutes ? `${minutes}m` : null,
    `${seconds}s`,
  ].filter(Boolean).join(' ');
}

async function sendCard(channel, lines) {
  return channel.send({
    ...makeCard(lines),
    allowedMentions: { parse: [] },
  });
}

function recordChatActivity(message) {
  if (message.webhookId || message.content.trim().startsWith(prefix)) return;
  const now = Date.now();
  let channels = activityByGuild.get(message.guildId);
  if (!channels) {
    channels = new Map();
    activityByGuild.set(message.guildId, channels);
  }

  let entry = channels.get(message.channelId);
  if (!entry) {
    entry = { timestamps: [] };
    channels.set(message.channelId, entry);
  }
  entry.timestamps = entry.timestamps.filter((timestamp) => now - timestamp < engagementWindowMs);
  entry.timestamps.push(now);
}

async function checkForEngagementPrompt() {
  if (engagementCheckRunning) return;
  engagementCheckRunning = true;
  try {
  const now = Date.now();
  for (const guild of client.guilds.cache.values()) {
    const lastPostAt = getLastEngagementPost.get(guild.id)?.last_post_at || 0;
    if (now - lastPostAt < engagementIntervalMs) continue;
    const settings = getPromptSettings.get(guild.id);
    if (settings && !settings.enabled) continue;
    const quietHours = getPromptQuietHours.get(guild.id);
    if (quietHours && isWithinQuietHours(now, quietHours.start_hour, quietHours.end_hour)) continue;

    const channels = activityByGuild.get(guild.id);
    if (!channels) continue;
    const candidates = [];
    const channelEntries = settings?.channel_id
      ? [[settings.channel_id, channels.get(settings.channel_id)]]
      : [...channels.entries()];
    for (const [channelId, entry] of channelEntries) {
      if (!entry) continue;
      entry.timestamps = entry.timestamps.filter((timestamp) => now - timestamp < engagementWindowMs);
      if (entry.timestamps.length === 0) {
        channels.delete(channelId);
        continue;
      }
      const latestMessageAt = entry.timestamps[entry.timestamps.length - 1];
      if (entry.timestamps.length >= engagementMinMessages && now - latestMessageAt <= engagementRecentMs) {
        candidates.push({ channelId, count: entry.timestamps.length, latestMessageAt });
      }
    }
    candidates.sort((a, b) => b.count - a.count || b.latestMessageAt - a.latestMessageAt);

    for (const candidate of candidates) {
      const channel = guild.channels.cache.get(candidate.channelId);
      if (!channel?.isTextBased?.() || typeof channel.send !== 'function') continue;
      const prompt = engagementPrompts[Math.floor(Math.random() * engagementPrompts.length)];
      try {
        await sendCard(channel, [prompt]);
        setLastEngagementPost.run(guild.id, now);
        break;
      } catch (error) {
        console.error(`Could not send an engagement prompt in guild ${guild.id}:`, error.message);
      }
    }
  }
  } finally {
    engagementCheckRunning = false;
  }
}

function isWithinQuietHours(timestamp, startHour, endHour) {
  const hour = Number(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Karachi',
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(timestamp));
  return startHour < endHour
    ? hour >= startHour && hour < endHour
    : hour >= startHour || hour < endHour;
}

async function sendBotInfoCard(channel) {
  const container = new ContainerBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent('## Bot Info'),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent([
        `**Name:** ${client.user.username}`,
        `**Servers:** ${client.guilds.cache.size.toLocaleString()}`,
        `**Gateway ping:** ${Math.round(client.ws.ping)} ms`,
        `**Uptime:** ${formatUptime(client.uptime || 0)}`,
        `**Developer:** <@${developerId}>`,
      ].join('\n')),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setLabel('View Developer Profile')
          .setStyle(ButtonStyle.Link)
          .setURL(`https://discord.com/users/${developerId}`),
      ),
    );

  return channel.send({
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  });
}

async function sendDeveloperCard(channel) {
  const container = new ContainerBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`## Developer\nCreated by <@${developerId}>.`),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setLabel('View Developer Profile')
          .setStyle(ButtonStyle.Link)
          .setURL(`https://discord.com/users/${developerId}`),
      ),
    );

  return channel.send({
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  });
}

async function managePromptSettings(message, args) {
  if (message.author.id !== developerId) {
    await sendCard(message.channel, ['## Owner only', 'Only the bot owner can change chat prompt settings.']);
    return;
  }

  const action = (args[0] || 'status').toLowerCase();
  const settings = getPromptSettings.get(message.guildId);
  if (action === 'status') {
    const enabled = !settings || Boolean(settings.enabled);
    const destination = settings?.channel_id ? `<#${settings.channel_id}>` : 'automatic busy channel';
    const quietHours = getPromptQuietHours.get(message.guildId);
    await sendCard(message.channel, [
      '## Chat prompt settings',
      `**Status:** ${enabled ? 'On' : 'Off'}`,
      `**Channel:** ${destination}`,
      `**Quiet hours:** ${quietHours ? `${String(quietHours.start_hour).padStart(2, '0')}:00–${String(quietHours.end_hour).padStart(2, '0')}:00 PKT` : 'Off'}`,
    ]);
    return;
  }

  if (action === 'on' || action === 'off') {
    setPromptEnabled.run(message.guildId, action === 'on' ? 1 : 0);
    await sendCard(message.channel, [`## Chat prompts ${action}`, `Automatic prompts are now **${action}** for this server.`]);
    return;
  }

  if (action === 'channel') {
    const target = (args[1] || '').toLowerCase();
    if (target === 'auto') {
      setPromptChannel.run(message.guildId, null);
      await sendCard(message.channel, ['## Chat prompt channel', 'Destination is now the busiest active channel.']);
      return;
    }

    const channelId = target.match(/^<#(\d+)>$/)?.[1] || (/^\d+$/.test(target) ? target : null);
    const channel = channelId ? await message.guild.channels.fetch(channelId).catch(() => null) : null;
    if (!channel || !channel.isTextBased() || typeof channel.send !== 'function') {
      await sendCard(message.channel, [
        '## Chat prompt channel',
        'Use `,prompt channel #text-channel` or `,prompt channel auto`.',
      ]);
      return;
    }

    setPromptChannel.run(message.guildId, channel.id);
    await sendCard(message.channel, ['## Chat prompt channel', `Prompts will go to <#${channel.id}> when that channel is active.`]);
    return;
  }

  if (action === 'quiet') {
    if ((args[1] || '').toLowerCase() === 'off') {
      clearPromptQuietHours.run(message.guildId);
      await sendCard(message.channel, ['## Quiet hours', 'Quiet hours are off.']);
      return;
    }
    const startHour = /^\d{1,2}$/.test(args[1] || '') ? Number(args[1]) : NaN;
    const endHour = /^\d{1,2}$/.test(args[2] || '') ? Number(args[2]) : NaN;
    if (!Number.isInteger(startHour) || !Number.isInteger(endHour)
      || startHour < 0 || startHour > 23 || endHour < 0 || endHour > 23 || startHour === endHour) {
      await sendCard(message.channel, [
        '## Quiet hours',
        'Use `,prompt quiet 23 8` for 23:00–08:00 PKT, or `,prompt quiet off`.',
      ]);
      return;
    }
    setPromptQuietHours.run(message.guildId, startHour, endHour);
    await sendCard(message.channel, [
      '## Quiet hours updated',
      `Prompts pause from **${String(startHour).padStart(2, '0')}:00** until **${String(endHour).padStart(2, '0')}:00 PKT**.`,
    ]);
    return;
  }

  await sendCard(message.channel, [
    '## Chat prompt settings',
    'Use `,prompt status`, `on`, `off`, `channel #channel|auto`, or `quiet start-hour end-hour|off`.',
  ]);
}

async function manageSobEmojiSettings(message, args) {
  const canManage = message.author.id === developerId
    || message.member?.permissions.has(PermissionFlagsBits.ManageGuild);
  if (!canManage) {
    await sendCard(message.channel, ['## Server manager only', 'A server manager can change tracked sob emojis.']);
    return;
  }

  const action = (args[0] || 'status').toLowerCase();
  if (action === 'status') {
    const names = [...getTrackedEmojiNames(message.guildId)];
    const isOverride = Boolean(getGuildSobEmojiSettings.get(message.guildId));
    await sendCard(message.channel, [
      '## Sob emoji settings',
      `**Tracked:** ${names.map((name) => `\`${name}\``).join(', ')}`,
      `**Source:** ${isOverride ? 'server setting' : 'bot default'}`,
    ]);
    return;
  }

  if (action === 'reset') {
    clearGuildSobEmojiSettings.run(message.guildId);
    await sendCard(message.channel, ['## Sob emoji settings', 'This server now uses the bot default emojis.']);
    return;
  }

  if (action === 'set') {
    const values = args.slice(1).join(' ').split(',').map(normalizeSobEmoji);
    const unique = [...new Set(values.filter(Boolean))];
    if (unique.length === 0 || unique.length > 10 || values.some((value) => !value)) {
      await sendCard(message.channel, [
        '## Sob emoji settings',
        'Use `,sobemoji set sob,😭` with 1–10 comma-separated emoji names or emoji.',
      ]);
      return;
    }
    setGuildSobEmojiSettings.run(message.guildId, JSON.stringify(unique));
    await sendCard(message.channel, [
      '## Sob emoji settings updated',
      `Tracked in this server: ${unique.map((name) => `\`${name}\``).join(', ')}`,
    ]);
    return;
  }

  await sendCard(message.channel, [
    '## Sob emoji settings',
    'Use `,sobemoji status`, `,sobemoji set emoji1,emoji2`, or `,sobemoji reset`.',
  ]);
}

function isScannableMediaAttachment(attachment) {
  const contentType = (attachment.contentType || '').toLowerCase();
  const name = (attachment.name || '').toLowerCase();
  if (contentType.startsWith('image/')) return true;
  // GIFs and static images only — vision APIs cannot reliably scan full videos.
  if (contentType === 'image/gif') return true;
  return /\.(gif|png|jpe?g|webp|bmp)$/i.test(name);
}

function collectScannableMediaUrls(message) {
  const urls = [];
  if (message.attachments?.size) {
    for (const attachment of message.attachments.values()) {
      if (isScannableMediaAttachment(attachment) && attachment.url) {
        urls.push(attachment.url);
      }
    }
  }
  for (const embed of message.embeds || []) {
    if (embed.image?.url) urls.push(embed.image.url);
    else if (embed.thumbnail?.url) urls.push(embed.thumbnail.url);
  }
  return [...new Set(urls)].slice(0, 4);
}

function isMediaFilterOn(guildId) {
  return Boolean(getMediaFilterEnabled.get(guildId)?.enabled);
}

function cacheMediaResult(url, flagged) {
  if (mediaClassificationCache.size >= MEDIA_CACHE_MAX) {
    const firstKey = mediaClassificationCache.keys().next().value;
    mediaClassificationCache.delete(firstKey);
  }
  mediaClassificationCache.set(url, flagged);
}

function hfHeaders() {
  const headers = { Accept: 'application/json' };
  if (hfToken) headers.Authorization = `Bearer ${hfToken}`;
  return headers;
}

async function downloadImageBytes(imageUrl) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(imageUrl, { signal: controller.signal });
    if (!response.ok) return null;
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.startsWith('image/') && !contentType.includes('octet-stream')) {
      return null;
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length < 32 || buffer.length > 8 * 1024 * 1024) return null;
    return buffer;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function hfImageClassify(model, imageBytes, retries = 2) {
  const endpoint = `https://api-inference.huggingface.co/models/${model}`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          ...hfHeaders(),
          'Content-Type': 'application/octet-stream',
        },
        body: imageBytes,
        signal: controller.signal,
      });

      if (response.status === 503) {
        const body = await response.json().catch(() => ({}));
        const waitSec = Math.min(Number(body.estimated_time) || 3, 10);
        await new Promise((resolve) => setTimeout(resolve, waitSec * 1000));
        continue;
      }

      if (response.status === 429) {
        await new Promise((resolve) => setTimeout(resolve, 2_000 * (attempt + 1)));
        continue;
      }

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        console.error(`HF model ${model} error ${response.status}: ${body.slice(0, 200)}`);
        return null;
      }

      return await response.json();
    } catch (error) {
      console.error(`HF model ${model} failed:`, error.message || error);
      if (attempt === retries) return null;
    } finally {
      clearTimeout(timeout);
    }
  }
  return null;
}

function scoreFromLabelList(result, positiveLabels) {
  if (!Array.isArray(result)) return 0;
  let best = 0;
  for (const row of result) {
    const label = String(row.label || '').toLowerCase();
    const score = Number(row.score) || 0;
    if (positiveLabels.some((item) => label.includes(item)) && score > best) {
      best = score;
    }
  }
  return best;
}

async function classifyImageNsfwOrGore(imageUrl) {
  if (mediaClassificationCache.has(imageUrl)) {
    return mediaClassificationCache.get(imageUrl);
  }

  const imageBytes = await downloadImageBytes(imageUrl);
  if (!imageBytes) return null;

  // Single free model: NSFW (sexual) + NSFL (gore) + SFW
  const result = await hfImageClassify(hfSafetyModel, imageBytes);
  if (result == null) return null;

  const unsafeScore = scoreFromLabelList(result, ['nsfw', 'nsfl', 'gore', 'porn']);
  const flagged = unsafeScore >= UNSAFE_SCORE_THRESHOLD;
  cacheMediaResult(imageUrl, flagged);
  return flagged;
}

async function antiSnipeDelete(message) {
  // Strip content/embeds first so text snipe bots capture almost nothing, then delete.
  try {
    await message.edit({
      content: '⛔',
      embeds: [],
      files: [],
      flags: MessageFlags.SuppressEmbeds,
    });
  } catch {
    // Missing permissions or message already gone — still try delete.
  }
  try {
    await message.delete();
  } catch {
    // Already deleted or no Manage Messages permission.
  }
}

async function enforceMediaFilter(message) {
  if (!message.guildId || message.author.bot) return false;
  if (!isMediaFilterOn(message.guildId)) return false;
  if (message.channel?.nsfw) return false;

  const urls = collectScannableMediaUrls(message);
  if (urls.length === 0) return false;

  // Allow managers/owner to post media even with filter on.
  const isExempt = message.author.id === developerId
    || message.member?.permissions?.has(PermissionFlagsBits.ManageGuild)
    || message.member?.permissions?.has(PermissionFlagsBits.ManageMessages);
  if (isExempt) return false;

  let flagged = false;
  for (const url of urls) {
    const result = await classifyImageNsfwOrGore(url);
    if (result === true) {
      flagged = true;
      break;
    }
  }
  if (!flagged) return false;

  await antiSnipeDelete(message);

  try {
    const warning = await message.channel.send({
      content: `<@${message.author.id}> **Warning:** NSFW or gore media is not allowed here. Your message was removed.`,
      allowedMentions: { users: [message.author.id] },
    });
    setTimeout(() => {
      warning.delete().catch(() => {});
    }, 8_000);
  } catch {
    // Channel send failed (permissions, etc.).
  }

  return true;
}

async function manageMediaFilter(message, args) {
  const canManage = message.author.id === developerId
    || message.member?.permissions.has(PermissionFlagsBits.ManageGuild);
  if (!canManage) {
    await sendCard(message.channel, ['## Server manager only', 'A server manager can change the media filter.']);
    return;
  }

  const action = (args[0] || 'status').toLowerCase();

  if (action === 'status') {
    const on = isMediaFilterOn(message.guildId);
    await sendCard(message.channel, [
      '## NSFW / gore media filter',
      `**Status:** ${on ? 'on' : 'off'}`,
      `**Classifier:** free Hugging Face (${hfToken ? 'token set' : 'no token — lower rate limits'})`,
      `**Model:** \`${hfSafetyModel}\` (NSFW + NSFL/gore + SFW)`,
      'When on, only images/GIFs classified as **NSFW or gore** in non-NSFW channels are deleted (anti-snipe) and the sender is warned.',
      'Normal photos, memes, and SFW media are left alone. NSFW channels are not filtered. Managers are exempt.',
    ]);
    return;
  }

  if (action === 'on' || action === 'enable') {
    setMediaFilterEnabled.run(message.guildId, 1);
    await sendCard(message.channel, [
      '## Media filter enabled',
      'Only NSFW or gore images/GIFs in non-NSFW channels will be removed with a warning.',
      hfToken
        ? 'Using your free HF token for higher rate limits.'
        : 'Tip: set free `HF_TOKEN` from huggingface.co for better rate limits.',
    ]);
    return;
  }

  if (action === 'off' || action === 'disable') {
    setMediaFilterEnabled.run(message.guildId, 0);
    await sendCard(message.channel, ['## Media filter disabled', 'NSFW/gore auto-moderation is off.']);
    return;
  }

  await sendCard(message.channel, [
    '## Media filter',
    'Use `,mediafilter status`, `,mediafilter on`, or `,mediafilter off`.',
  ]);
}

async function sendHelpCard(channel) {
  const divider = () => new SeparatorBuilder()
    .setSpacing(SeparatorSpacingSize.Small)
    .setDivider(true);
  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('## Sob Tracker Help'))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `### Counts\n**\`${prefix}sob [@user]\`** / **\`${prefix}sc [@user]\`**\n**\`${prefix}sobprofile [@user]\`** / **\`${prefix}sp\`** / **\`${prefix}stats\`** / **\`${prefix}ss\`**`,
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `### Leaderboards\n**\`${prefix}sobs\`** / **\`${prefix}sobboard\`** / **\`${prefix}sl\`** — all time\n**\`${prefix}sobs weekly\`** / **\`${prefix}sobboard weekly\`** / **\`${prefix}sw\`** — weekly\n**\`${prefix}reactorboard\`** / **\`${prefix}sobreactors\`** / **\`${prefix}rb\`** — reactors`,
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `### Settings\nOwner: **\`${prefix}sa @user amount\`** add · **\`${prefix}sr @user amount\`** remove · **\`${prefix}saudit\`** history\nOwner: **\`${prefix}ps\`** prompt status/on/off/channel/quiet\nManagers: **\`${prefix}se status|set|reset\`** tracked sob emojis\nManagers: **\`${prefix}mediafilter\`** / **\`${prefix}mf\`** status|on|off — remove NSFW/gore images (free classifier)`,
    ))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `### Other\n**\`${prefix}bi\`** bot info · **\`${prefix}dev\`** developer · **\`${prefix}sh\`** help`,
    ));

  return channel.send({
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  });
}

async function hydrateReaction(reaction, user) {
  if (reaction.partial) await reaction.fetch();
  if (user.partial) await user.fetch();
  if (reaction.message.partial) await reaction.message.fetch();
  return reaction;
}

async function recordReaction(reaction, user, adding) {
  try {
    await hydrateReaction(reaction, user);
    const message = reaction.message;
    if (!message.guildId || user.bot) return;

    if (adding) {
      if (!isSobReaction(reaction, message.guildId)) return;
      const key = reactionEmojiKey(reaction);
      const stored = getStoredReaction.get(message.guildId, message.id, user.id);
      if (!stored) {
        addReaction.run(message.guildId, message.id, user.id, message.author.id, JSON.stringify([key]));
      } else {
        const keys = parseStoredEmojiKeys(stored.emoji_key);
        if (!keys.includes(key)) {
          keys.push(key);
          updateReactionEmojiKeys.run(JSON.stringify(keys), message.guildId, message.id, user.id);
        }
      }
    } else {
      const stored = getStoredReaction.get(message.guildId, message.id, user.id);
      if (!stored) return;
      const emojiName = normalizeSobEmoji(reaction.emoji.name);
      const keys = parseStoredEmojiKeys(stored.emoji_key);
      const matchesLegacy = keys.includes('legacy') && defaultTrackedEmojiNames.has(emojiName);
      const matchesCurrent = keys.includes(reactionEmojiKey(reaction));
      if (!matchesLegacy && !matchesCurrent) return;
      const remaining = keys.filter((key) => key !== reactionEmojiKey(reaction) && !(key === 'legacy' && matchesLegacy));
      if (remaining.length === 0) removeReaction.run(message.guildId, message.id, user.id);
      else updateReactionEmojiKeys.run(JSON.stringify(remaining), message.guildId, message.id, user.id);
    }
  } catch (error) {
    console.error(`Could not ${adding ? 'save' : 'remove'} a sob reaction:`, error);
  }
}

client.on('messageReactionAdd', (reaction, user) => recordReaction(reaction, user, true));
client.on('messageReactionRemove', (reaction, user) => recordReaction(reaction, user, false));

function parseTarget(message, arg) {
  if (!arg) return message.author.id;
  const mention = arg.match(/^<@!?(\d+)>$/);
  if (mention) return mention[1];
  if (/^\d{15,22}$/.test(arg)) return arg;
  return null;
}

async function showCount(message, arg) {
  const userId = parseTarget(message, arg);
  if (!userId) {
    await sendCard(message.channel, [`## Sob count`, 'Use `,sob`, `,sob @user`, or `,sob user-id`.']);
    return;
  }

  const total = getCount.get(message.guildId, message.guildId, userId).total;
  await sendCard(message.channel, [
    '## Sob count',
    `<@${userId}>`,
    `**Total:** ${total.toLocaleString()} ${total === 1 ? 'sob' : 'sobs'}`,
  ]);
}

function makeLeaderboardView(guildId, requestedPage, mode = 'all', controlsDisabled = false) {
  const config = leaderboardModes[mode] || leaderboardModes.all;
  const total = config.count.get(...config.countArgs(guildId)).total;
  const pageCount = Math.max(1, Math.ceil(total / 10));
  const page = Math.max(0, Math.min(requestedPage, pageCount - 1));
  const rows = config.rows.all(...config.rowArgs(guildId, page * 10));

  const container = new ContainerBuilder().addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`## ${config.title}\nPage ${page + 1} of ${pageCount}`),
  );

  if (rows.length === 0) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(config.empty),
    );
  } else {
    const medals = ['🥇', '🥈', '🥉'];
    const lines = rows.map((row, index) => {
      const rank = page * 10 + index + 1;
      const rankLabel = medals[rank - 1] || `**${rank}.**`;
      return `${rankLabel} <@${row.user_id}> · **${row.total.toLocaleString()}** ${config.unit(row.total)}`;
    });
    container.addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    );
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')));

    const previous = new ButtonBuilder()
      .setCustomId(`sobboard:${mode}:previous`)
      .setLabel('Previous')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(controlsDisabled || page === 0);
    const next = new ButtonBuilder()
      .setCustomId(`sobboard:${mode}:next`)
      .setLabel('Next')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(controlsDisabled || page >= pageCount - 1);
    container.addActionRowComponents(new ActionRowBuilder().addComponents(previous, next));
  }

  return { container, page, pageCount, total };
}

async function showLeaderboard(message, mode = 'all') {
  const initial = makeLeaderboardView(message.guildId, 0, mode);
  if (initial.total === 0) {
    await sendCard(message.channel, [`## ${leaderboardModes[mode].title}`, leaderboardModes[mode].empty]);
    return;
  }

  const boardMessage = await message.channel.send({
    components: [initial.container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  });

  if (initial.pageCount < 2) return;

  let currentPage = initial.page;
  const collector = boardMessage.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: 15 * 60 * 1000,
  });

  collector.on('collect', async (interaction) => {
    const direction = interaction.customId.endsWith(':previous') ? -1 : 1;
    const view = makeLeaderboardView(message.guildId, currentPage + direction, mode);
    currentPage = view.page;
    await interaction.update({
      components: [view.container],
      allowedMentions: { parse: [] },
    });
  });

  collector.on('end', () => {
    const view = makeLeaderboardView(message.guildId, currentPage, mode, true);
    boardMessage.edit({
      components: [view.container],
      allowedMentions: { parse: [] },
    }).catch((error) => console.error('Could not disable expired leaderboard buttons:', error));
  });
}

async function showSobProfile(message, arg) {
  const userId = parseTarget(message, arg);
  if (!userId) {
    await sendCard(message.channel, ['## Sob profile', 'Use `,sobprofile` or `,sobprofile @user`.']);
    return;
  }

  const total = getCount.get(message.guildId, message.guildId, userId).total;
  const weekly = getWeeklyCount.get(message.guildId, message.guildId, userId).total;
  const rank = total > 0
    ? getSobRank.get(message.guildId, message.guildId, total, total, userId).rank
    : null;
  await sendCard(message.channel, [
    '## Sob profile',
    `<@${userId}>`,
    `**Total sobs:** ${total.toLocaleString()}`,
    `**Server rank:** ${rank ? `#${rank}` : 'Unranked'}`,
    `**This week:** ${weekly.toLocaleString()} ${weekly === 1 ? 'sob' : 'sobs'}`,
  ]);
}

async function adjustSobScore(message, targetArg, amountArg, adding) {
  if (message.author.id !== developerId) {
    await sendCard(message.channel, ['## Owner only', 'Only the bot owner can adjust sob counts.']);
    return;
  }

  const userId = parseTarget(message, targetArg);
  const requested = /^\d+$/.test(amountArg || '') ? Number(amountArg) : NaN;
  if (!userId || !Number.isSafeInteger(requested) || requested < 1 || requested > 1_000_000) {
    const command = adding ? 'sobadd' : 'sobremove';
    await sendCard(message.channel, [
      '## Sob count adjustment',
      `Usage: \`,${command} @user amount\` (amount must be from 1 to 1,000,000).`,
    ]);
    return;
  }

  const currentTotal = getCount.get(message.guildId, message.guildId, userId).total;
  if (adding) {
    addScoreAdjustment.run(message.guildId, userId, requested, requested);
    const newTotal = getCount.get(message.guildId, message.guildId, userId).total;
    insertSobAudit.run(message.guildId, message.author.id, userId, requested, newTotal);
    await sendCard(message.channel, [
      '## Sob count updated',
      `Added **${requested.toLocaleString()}** sobs to <@${userId}>.`,
      `New total: **${newTotal.toLocaleString()}**.`,
    ]);
    return;
  }

  const removed = Math.min(requested, currentTotal);
  if (removed > 0) {
    const currentWeekly = getWeeklyCount.get(message.guildId, message.guildId, userId).total;
    addScoreAdjustment.run(
      message.guildId,
      userId,
      -removed,
      -Math.min(removed, currentWeekly),
    );
  }
  const newTotal = getCount.get(message.guildId, message.guildId, userId).total;
  if (removed > 0) {
    insertSobAudit.run(message.guildId, message.author.id, userId, -removed, newTotal);
  }
  await sendCard(message.channel, [
    '## Sob count updated',
    removed > 0
      ? `Removed **${removed.toLocaleString()}** sobs from <@${userId}>.`
      : `<@${userId}> has no sobs to remove.`,
    `New total: **${newTotal.toLocaleString()}**.`,
  ]);
}

async function showSobAudit(message, targetArg) {
  if (message.author.id !== developerId) {
    await sendCard(message.channel, ['## Owner only', 'Only the bot owner can view sob adjustment history.']);
    return;
  }

  const userId = targetArg ? parseTarget(message, targetArg) : null;
  if (targetArg && !userId) {
    await sendCard(message.channel, ['## Sob adjustment history', 'Use `,sobaudit` or `,sobaudit @user`.']);
    return;
  }
  const rows = userId
    ? getRecentSobAuditForUser.all(message.guildId, userId)
    : getRecentSobAudit.all(message.guildId);
  if (rows.length === 0) {
    await sendCard(message.channel, ['## Sob adjustment history', 'No manual changes have been recorded in this server.']);
    return;
  }

  await sendCard(message.channel, [
    '## Recent sob adjustments',
    ...rows.map((row) => {
      const delta = row.delta > 0 ? `+${row.delta}` : `${row.delta}`;
      return `<@${row.user_id}> · **${delta}** · total **${row.total_after.toLocaleString()}** · ${row.created_at} UTC`;
    }),
  ]);
}

client.on('messageCreate', async (message) => {
  if (!message.guildId || message.author.bot) return;

  try {
    if (await enforceMediaFilter(message)) return;
  } catch (error) {
    console.error('Media filter failed:', error);
  }

  recordChatActivity(message);
  const content = message.content.trim();
  if (!content.startsWith(prefix)) return;
  const [command, ...args] = content.slice(prefix.length).trim().split(/\s+/);
  if (!command) return;

  try {
    const normalized = command.toLowerCase();
    if (['sob', 'sc'].includes(normalized)) {
      await showCount(message, args[0]);
    } else if (['sobs', 'sobboard', 'sl', 'sw'].includes(normalized)) {
      await showLeaderboard(message, normalized === 'sw' || args[0]?.toLowerCase() === 'weekly' ? 'weekly' : 'all');
    } else if (['reactorboard', 'sobreactors', 'rb'].includes(normalized)) {
      await showLeaderboard(message, 'reactors');
    } else if (['sobprofile', 'sp'].includes(normalized)) {
      await showSobProfile(message, args[0]);
    } else if (['sobstats', 'stats', 'ss'].includes(normalized)) {
      await showSobProfile(message, args[0]);
    } else if (['botinfo', 'bi'].includes(normalized)) {
      await sendBotInfoCard(message.channel);
    } else if (['developer', 'dev'].includes(normalized)) {
      await sendDeveloperCard(message.channel);
    } else if (['sobadd', 'sa'].includes(normalized)) {
      await adjustSobScore(message, args[0], args[1], true);
    } else if (['sobremove', 'sr'].includes(normalized)) {
      await adjustSobScore(message, args[0], args[1], false);
    } else if (['sobaudit', 'saudit'].includes(normalized)) {
      await showSobAudit(message, args[0]);
    } else if (['prompt', 'ps'].includes(normalized)) {
      await managePromptSettings(message, args);
    } else if (['sobemoji', 'se'].includes(normalized)) {
      await manageSobEmojiSettings(message, args);
    } else if (['mediafilter', 'nsfwfilter', 'mf'].includes(normalized)) {
      await manageMediaFilter(message, args);
    } else if (['shelp', 'sobhelp', 'sh'].includes(normalized)) {
      await sendHelpCard(message.channel);
    }
  } catch (error) {
    console.error('Command failed:', error);
    try {
      await sendCard(message.channel, ['## Something went wrong', 'Please try that command again in a moment.']);
    } catch (sendError) {
      console.error('Could not send the error card:', sendError);
    }
  }
});

client.once('clientReady', () => {
  console.log(`Logged in as ${client.user.tag}`);
  console.log(`Prefix: ${prefix} | Default tracking emoji: ${[...defaultTrackedEmojiNames].join(', ')}`);
  engagementTimer = setInterval(() => {
    checkForEngagementPrompt().catch((error) => console.error('Engagement prompt check failed:', error));
  }, 5 * 60 * 1000);
  engagementTimer.unref?.();
});

client.on('error', (error) => console.error('Discord client error:', error));
process.on('SIGINT', () => {
  if (engagementTimer) clearInterval(engagementTimer);
  db.close();
  client.destroy();
  process.exit(0);
});
process.on('SIGTERM', () => {
  if (engagementTimer) clearInterval(engagementTimer);
  db.close();
  client.destroy();
  process.exit(0);
});

client.login(token).catch((error) => {
  console.error('Discord login failed:', error.message);
  process.exit(1);
});
