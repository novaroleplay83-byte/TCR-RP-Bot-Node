import { escapeMarkdown } from "discord.js";

export async function playerHome(bot, guildId, userId) {
  const { db } = bot;
  const { points } = await bot.get_cog("Points").total(guildId, userId);
  const application = db.fetchone(
    "SELECT r.status, n.name AS nation FROM registration_requests r " +
      "LEFT JOIN registration_nations n ON n.guild_id = r.guild_id AND n.id = r.nation_id " +
      "WHERE r.guild_id = ? AND r.user_id = ? " +
      "ORDER BY CASE r.status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, r.id DESC LIMIT 1",
    [guildId, userId],
  );
  const trades = db.fetchval(
    "SELECT COUNT(*) FROM trades_offers WHERE guild_id = ? AND status IN ('open', 'accepted') " +
      "AND (proposer_id = ? OR recipient_id = ?)",
    [guildId, userId, userId],
  );
  const status = {
    approved: "Approved",
    pending: "Awaiting review",
    denied: "Declined",
    cancelled: "Cancelled",
    reset: "Not registered",
  }[application?.status] ?? "Not applied";
  const hasActiveApplication = ["approved", "pending"].includes(application?.status);
  const nation = application?.status === "approved" && application.nation
    ? escapeMarkdown(application.nation.replace(/\s+/g, " ").slice(0, 100))
    : "Unassigned";
  return {
    title: "My Realm",
    emoji: "🧭",
    description: [
      `**Nation** · ${nation}`,
      `**Registration** · ${status}`,
      `**Points** · ${points}`,
      `**Open trades** · ${trades}`,
    ].join("\n"),
    shortcuts: [
      {
        category: "registration",
        name: hasActiveApplication ? "status" : "apply",
        label: hasActiveApplication ? "Registration status" : "Apply for a nation",
      },
      { category: "points", name: "me", label: "My points" },
      { category: "trade", name: "mine", label: "My trades" },
      { category: "rules", name: "list", label: "Rules and mechanics" },
      { category: "rules", name: "characters", label: "Role Play Characters" },
      { category: "progress", name: "rp_progress", label: "RP progress" },
    ],
  };
}

export function adminHome(db, guildId) {
  const { applications, characters, trades, diplomacy, articles } = db.fetchone(
    "SELECT " +
      "(SELECT COUNT(*) FROM registration_requests WHERE guild_id = ? AND status = 'pending') AS applications, " +
    "(SELECT COUNT(*) FROM rp_character_applications WHERE guild_id = ? AND status = 'pending') AS characters, " +
      "(SELECT COUNT(*) FROM trades_offers WHERE guild_id = ? AND status IN ('open', 'accepted')) AS trades, " +
      "(SELECT COUNT(*) FROM war_items WHERE guild_id = ? AND status = 'pending') AS diplomacy, " +
      "(SELECT COUNT(*) FROM articles_approved WHERE guild_id = ? AND points IS NULL AND withdrawn = 0) AS articles",
    [guildId, guildId, guildId, guildId, guildId],
  );
  return {
    title: "Needs Review",
    emoji: "📬",
    description: applications || characters || trades || diplomacy || articles
      ? "Review applications, player trades, diplomacy requests, and articles awaiting points."
      : "You're all caught up. No requests are waiting for review.",
    shortcuts: [
      { category: "session", name: "create_rp", label: "Create new RP" },
      { category: "registration", name: "pending", label: `Applications (${applications})` },
      ...(characters ? [{ category: "session", name: "character_applications", label: `Character applications (${characters})` }] : []),
      { category: "trade", name: "review", label: `Trades (${trades})` },
      { category: "war", name: "review", label: `Diplomacy (${diplomacy})` },
      { category: "articles", name: "give_points", label: `Articles (${articles})` },
      { category: "profile", name: "participant_diaries", label: "Participant diaries" },
    ],
  };
}
