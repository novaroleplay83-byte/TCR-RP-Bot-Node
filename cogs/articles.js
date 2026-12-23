import { ButtonStyle, Events, PermissionFlagsBits, TextInputStyle, escapeMarkdown } from "discord.js";
import { KeyedQueue } from "../core/discord_channels.js";
import { is_neutral_admin, requireCommandAccess } from "../core/perms.js";
import { commands, member, ui } from "../runtime/discord.js";
import { sessionButton, sessionView } from "../ui/session_ui.js";

/**
 * RP articles. Players write in the Articles channel (or in a thread under it) and tag the Neutral Admins.
 *
 *   a Neutral Admin reacts ✅ -> the article is counted on the author's profile and the bot reacts 📩
 *   staff gives points under /admin → Articles → Give points -> normal points leaderboard
 *
 * Only the Neutral Admin role counts. Other reactions are ignored, including server admins without the role.
 * When no Neutral Admin ✅ is left, the article leaves the profile count. Points already given stay, and the
 * row is kept so that approving it again cannot pay it twice.
 * Nobody can approve their own article. Message text is never read or stored.
 *
 * EVENTS PUBLISHED
 *   article_approved / article_withdrawn(user_id, approver_id, url)
 *   article_rewarded(user_id, actor_id, amount, url)
 *
 * TABLES (namespace "articles")
 *   articles_settings (per guild: channel_id)
 *   articles_approved (one row per approved message; points is NULL until given; withdrawn = ✅ removed)
 */

export const NAMESPACE = "articles";
export const APPROVE = "✅";
export const MARKER = "📩";
export const MAX_REWARD = 1000000;
export const MIGRATIONS = [
  `CREATE TABLE articles_settings (
      guild_id   INTEGER PRIMARY KEY,
      channel_id INTEGER NOT NULL
   );
   CREATE TABLE articles_approved (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id    INTEGER NOT NULL,
      channel_id  INTEGER NOT NULL,
      message_id  INTEGER NOT NULL,
      user_id     INTEGER NOT NULL,
      approver_id INTEGER NOT NULL,
      approved_at REAL    NOT NULL,
      points      INTEGER,
      rewarded_by INTEGER,
      rewarded_at REAL,
      UNIQUE (guild_id, message_id)
   );
   CREATE INDEX articles_approved_user ON articles_approved (guild_id, user_id);`,
  "ALTER TABLE articles_approved ADD COLUMN withdrawn INTEGER NOT NULL DEFAULT 0;",
];

const PAGE_SIZE = 25;
const now = () => Date.now() / 1000;
const link = (row) => `https://discord.com/channels/${row.guild_id}/${row.channel_id}/${row.message_id}`;

const reply = (interaction, text) => {
  const body = { content: text, ephemeral: true };
  return interaction.response.is_done() ? interaction.followup.send(body) : interaction.response.send_message(body);
};

class RewardModal extends ui.Modal {
  constructor(cog, id) {
    super({ title: "Give article points" });
    this.cog = cog;
    this.articleId = id;
    this.amount = new ui.TextInput({ label: "Points to give", style: TextInputStyle.Short, max_length: 7 });
    this.add_item(this.amount);
  }
  async on_submit(interaction) {
    await this.cog.reward(interaction, this.articleId, this.amount.value);
  }
}

export class Articles extends commands.GroupCog {
  static commandGroup = { name: "articles", description: "RP article approvals and points" };
  static slashCommands = [
    {
      name: "give_points",
      description: "Give points for approved articles",
      method: "give_points",
      permission: "staff",
    },
    {
      name: "setup",
      description: "Choose the Articles channel",
      method: "setup_cmd",
      permission: "admin",
      options: [{ name: "channel", type: "Channel", required: true }],
    },
  ];

  constructor(bot) {
    super();
    this.bot = bot;
    this.db = bot.db;
    this.queue = new KeyedQueue();
    this.pending = new Set();
  }

  cog_load() {
    this.bot.on(Events.MessageReactionAdd, this.onReactionAdd);
    this.bot.on(Events.MessageReactionRemove, this.onReactionRemove);
  }

  async cog_unload() {
    this.bot.off(Events.MessageReactionAdd, this.onReactionAdd);
    this.bot.off(Events.MessageReactionRemove, this.onReactionRemove);
    await Promise.allSettled(this.pending);
  }

  /** Number of approved articles, shown on the author's profile. */
  count(gid, userId) {
    return this.db.fetchval(
      "SELECT COUNT(*) FROM articles_approved WHERE guild_id = ? AND user_id = ? AND withdrawn = 0",
      [gid, userId],
      0,
    );
  }

  onReactionAdd(reaction, user) {
    return this.track(reaction, user, this.approve);
  }

  onReactionRemove(reaction, user) {
    return this.track(reaction, user, this.withdraw);
  }

  /** One message is handled at a time, so two quick reactions cannot count an article twice. */
  track(reaction, user, action) {
    const { guildId, id } = reaction.message;
    if (reaction.emoji.name !== APPROVE || !guildId || user.id === this.bot.user?.id) return Promise.resolve();
    const work = this.queue
      .run(id, () => action(reaction.message, user))
      .catch((error) => console.warn("Could not handle an article reaction on %s: %s", id, error.message));
    this.pending.add(work);
    void work.then(() => this.pending.delete(work));
    return work;
  }

  /** True when the message is in the Articles channel or in a thread under it. */
  async inArticlesChannel(message) {
    const configured = this.db.fetchval(
      "SELECT channel_id FROM articles_settings WHERE guild_id = ?",
      [BigInt(message.guildId)],
    );
    if (configured === null) return false;
    if (String(message.channelId) === String(configured)) return true;
    const channel = this.bot.channels.cache.get(message.channelId) ?? await this.bot.channels.fetch(message.channelId);
    return Boolean(channel?.isThread?.()) && String(channel.parentId) === String(configured);
  }

  async neutralAdmin(guildId, userId) {
    const guild = this.bot.guilds.cache.get(String(guildId));
    if (!guild) return false;
    const raw = await guild.members.fetch(String(userId));
    return is_neutral_admin(this.db, member(raw, this.bot.components));
  }

  async approve(partial, user) {
    if (!await this.inArticlesChannel(partial)) return;
    if (!await this.neutralAdmin(partial.guildId, user.id)) return;
    const message = partial.partial ? await partial.fetch() : partial;
    const author = message.author;
    if (!author || author.bot || author.id === user.id) return;
    const gid = BigInt(message.guildId);
    const added = this.db.conn.execute(
      "INSERT OR IGNORE INTO articles_approved (guild_id, channel_id, message_id, user_id, approver_id, approved_at) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
      [gid, BigInt(message.channelId), BigInt(message.id), BigInt(author.id), BigInt(user.id), now()],
    ).rowcount;
    const restored = !added && this.db.conn.execute(
      "UPDATE articles_approved SET withdrawn = 0, approver_id = ?, approved_at = ? " +
        "WHERE guild_id = ? AND message_id = ? AND withdrawn = 1",
      [BigInt(user.id), now(), gid, BigInt(message.id)],
    ).rowcount;
    try {
      await message.react(MARKER);
    } catch (error) {
      console.warn("Could not add the article marker: %s", error.message);
    }
    if (!added && !restored) return;
    await this.bot.events.publish("article_approved", gid, {
      user_id: BigInt(author.id),
      approver_id: BigInt(user.id),
      url: link({ guild_id: message.guildId, channel_id: message.channelId, message_id: message.id }),
      reviewNotified: true, // Do not ping the Neutral Admins about their own approval.
    });
  }

  /** A Neutral Admin took their ✅ back. The article stops counting unless another one still has theirs. */
  async withdraw(partial, user) {
    const gid = BigInt(partial.guildId);
    const row = this.db.fetchone(
      "SELECT * FROM articles_approved WHERE guild_id = ? AND message_id = ? AND withdrawn = 0",
      [gid, BigInt(partial.id)],
    );
    if (!row || !await this.neutralAdmin(partial.guildId, user.id)) return;
    const message = await partial.fetch();
    const users = await message.reactions.cache.get(APPROVE)?.users.fetch();
    for (const other of users?.values() ?? []) {
      if (other.bot || other.id === message.author.id) continue;
      try {
        if (await this.neutralAdmin(message.guildId, other.id)) return;
      } catch (error) {
        if (error.code !== 10007) throw error; // 10007: they left the server
      }
    }
    this.db.execute("UPDATE articles_approved SET withdrawn = 1 WHERE id = ?", [row.id]);
    await this.bot.events.publish("article_withdrawn", gid, {
      user_id: row.user_id, approver_id: BigInt(user.id), url: link(row), reviewNotified: true,
    });
    await message.reactions.cache.get(MARKER)?.users.remove(this.bot.user.id);
  }

  async setup_cmd(interaction, channel) {
    this.db.execute(
      "INSERT INTO articles_settings (guild_id, channel_id) VALUES (?, ?) " +
        "ON CONFLICT(guild_id) DO UPDATE SET channel_id = excluded.channel_id",
      [interaction.guild_id, channel.id],
    );
    const raw = this.bot.channels.cache.get(String(channel.id));
    const missing = raw?.permissionsFor?.(this.bot.user)?.missing([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.AddReactions,
    ]) ?? [];
    const warning = missing.length ? `\nI still need these permissions there: ${missing.join(", ")}.` : "";
    await reply(interaction, `Articles channel set to <#${channel.id}>. React ${APPROVE} to approve an article.${warning}`);
  }

  async give_points(interaction) {
    const gid = interaction.guild_id;
    const owner = interaction.user.id;
    const show = async (current, requested = 0) => {
      await requireCommandAccess(current, "staff");
      const total = this.db.fetchval(
        "SELECT COUNT(*) FROM articles_approved WHERE guild_id = ? AND points IS NULL AND withdrawn = 0",
        [gid],
      );
      const page = Math.max(0, Math.min(requested, Math.ceil(total / PAGE_SIZE) - 1));
      const rows = this.db.fetchall(
        "SELECT a.*, (SELECT n.name FROM registration_requests r JOIN registration_nations n " +
          "ON n.guild_id = r.guild_id AND n.id = r.nation_id " +
          "WHERE r.guild_id = a.guild_id AND r.user_id = a.user_id AND r.status = 'approved' " +
          "ORDER BY r.id DESC LIMIT 1) AS nation " +
          "FROM articles_approved a WHERE a.guild_id = ? AND a.points IS NULL AND a.withdrawn = 0 ORDER BY a.id LIMIT ? OFFSET ?",
        [gid, PAGE_SIZE, page * PAGE_SIZE],
      );
      const controls = [];
      if (rows.length) {
        const select = new ui.Select({
          placeholder: "Choose an article", min_values: 1, max_values: 1,
          options: rows.map((row) => {
            const name = current.guild.get_member?.(row.user_id)?.display_name ?? String(row.user_id);
            return {
              value: String(row.id),
              label: `#${row.id} · ${[name, row.nation].filter(Boolean).join(" · ")}`.slice(0, 100),
              description: `Approved ${new Date(row.approved_at * 1000).toISOString().slice(0, 10)}`,
            };
          }),
        });
        select.callback = async (click, [id]) => {
          await requireCommandAccess(click, "staff");
          await click.response.send_modal(new RewardModal(this, Number(id)));
        };
        controls.push([select]);
      }
      const buttons = [];
      if (page > 0) buttons.push(sessionButton("Previous", (click) => show(click, page - 1)));
      if ((page + 1) * PAGE_SIZE < total) buttons.push(sessionButton("Next", (click) => show(click, page + 1)));
      buttons.push(sessionButton("Refresh", (click) => show(click, page), ButtonStyle.Primary));
      controls.push(buttons);
      const body = rows.length
        ? rows.map((row) =>
            `**#${row.id}** <@${row.user_id}>${row.nation ? ` · ${escapeMarkdown(row.nation).slice(0, 40)}` : ""} · [read](${link(row)})`,
          ).join("\n")
        : "No approved articles are waiting for points.";
      const view = sessionView("Articles awaiting points", body, { rows: controls, owner });
      if (current === interaction) await current.response.send_message({ view, ephemeral: true });
      else await current.response.edit_message({ view });
    };
    await show(interaction);
  }

  async reward(interaction, id, raw) {
    await requireCommandAccess(interaction, "staff");
    const text = String(raw).trim();
    const amount = Number(text);
    if (!/^\d+$/.test(text) || amount < 1 || amount > MAX_REWARD) {
      await reply(interaction, `Enter a whole number from 1 to ${MAX_REWARD.toLocaleString("en-US")}.`);
      return;
    }
    const gid = interaction.guild_id;
    const row = this.db.fetchone("SELECT * FROM articles_approved WHERE id = ? AND guild_id = ?", [id, gid]);
    // Claim the article first so two admins cannot both pay for it.
    const claimed = row && this.db.conn.execute(
      "UPDATE articles_approved SET points = ?, rewarded_by = ?, rewarded_at = ? WHERE id = ? AND points IS NULL AND withdrawn = 0",
      [amount, interaction.user.id, now(), row.id],
    ).rowcount;
    if (!claimed) {
      await reply(interaction, "That article already has points, or its approval was withdrawn.");
      return;
    }
    let total;
    try {
      total = await this.bot.get_cog("Points").change(interaction.guild, row.user_id, amount, {
        source: "article",
        reason: `Article: ${link(row)}`,
        actor_id: interaction.user.id,
      });
    } catch (error) {
      this.db.execute(
        "UPDATE articles_approved SET points = NULL, rewarded_by = NULL, rewarded_at = NULL WHERE id = ?",
        [row.id],
      );
      throw error;
    }
    await this.bot.events.publish("article_rewarded", gid, {
      user_id: row.user_id, actor_id: interaction.user.id, amount, url: link(row), reviewNotified: true,
    });
    await reply(interaction, `Gave <@${row.user_id}> ${amount} points for article #${row.id} (now ${total}).`);
  }
}

export async function setup(bot) {
  await bot.add_cog(new Articles(bot));
}
