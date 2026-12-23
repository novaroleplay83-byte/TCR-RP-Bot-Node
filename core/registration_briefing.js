import { createHash } from "node:crypto";
import { ButtonStyle, escapeMarkdown } from "discord.js";
import { fill_tokens, ROLE_PLAY_CHARACTERS_PAGE } from "./panel_engine.js";
import { banner, container, text } from "./theme.js";
import { ui } from "../runtime/discord.js";
import { guarded, RegError } from "../ui/registration_ui.js";
import { chooseRPPanel, sessionButton } from "../ui/session_ui.js";

const TITLE = "Review before applying";

export class RegistrationBriefing {
  constructor(registration) {
    this.registration = registration;
    this.bot = registration.bot;
    this.db = registration.db;
  }

  campaignIds(guildId) {
    return new Set(this.db.fetchall(`
      SELECT DISTINCT post.panel_id FROM panel_messages post
      WHERE post.guild_id = ? AND (
        EXISTS (SELECT 1 FROM panel_pages WHERE panel_id = post.panel_id AND key = ?)
        OR (SELECT COUNT(*) FROM panel_pages WHERE panel_id = post.panel_id AND key IN ('scenario', 'mechanics')) = 2
      )`, [guildId, ROLE_PLAY_CHARACTERS_PAGE]).map(({ panel_id }) => panel_id));
  }

  async availablePanel(interaction, panelId) {
    const campaigns = this.campaignIds(interaction.guild_id);
    if (panelId === null && !campaigns.size) return null;
    const panel = campaigns.has(panelId) && (await this.bot.panels.playerPanels(interaction)).find(({ id }) => id === panelId);
    if (!panel) throw new RegError("Open Registration → Apply and choose an RP you can access.");
    return panel;
  }

  pages(guildId, panel) {
    const rules = this.bot.get_cog("Rules");
    const serverRules = rules.pages(guildId);
    if (!panel) return serverRules;

    const linked = (key) => this.bot.panels.store.list_linked_pages(guildId, panel.id, key, { visible: true });
    const home = linked(panel.home_page);
    const scenario = home.find(({ key }) => key === "scenario");
    const campaignRules = rules.campaignSections(panel).filter(({ key, body, image_url }) =>
      key !== "mechanics" && (image_url || (body && body !== "Staff haven’t added details yet.")));
    const characters = home.find(({ key }) => key === ROLE_PLAY_CHARACTERS_PAGE);
    const profiles = characters ? linked(ROLE_PLAY_CHARACTERS_PAGE) : [];
    const characterPages = profiles.length ? profiles.map((profile) => ({ ...profile, section: "Role Play Characters" })) : characters ? [{
      ...characters, body: characters.body || "No characters have been added yet.",
    }] : [];
    return [...(scenario ? [scenario] : []), ...serverRules, ...campaignRules, ...characterPages];
  }

  fingerprint(pages) {
    // Any change to the material invalidates an earlier acknowledgment.
    return createHash("sha256").update(JSON.stringify(pages.map(({ id, key, title, body, image_url }) =>
      [String(id), key, title, body, image_url]))).digest("hex");
  }

  completed(interaction, panel, fingerprint) {
    return this.db.fetchval(`
      SELECT fingerprint FROM registration_briefings WHERE guild_id = ? AND user_id = ? AND panel_id = ?`,
    [interaction.guild_id, interaction.user.id, panel?.id ?? 0]) === fingerprint;
  }

  requireCompleted(interaction, panel) {
    const { guild_id: guildId } = interaction;
    const campaigns = this.campaignIds(guildId);
    if (panel ? !campaigns.has(panel.id) : campaigns.size) {
      throw new RegError("This RP selection has changed. Open Registration → Apply again.");
    }
    const current = panel && this.db.fetchone("SELECT * FROM panels WHERE guild_id = ? AND id = ?", [guildId, panel.id]);
    const pages = this.pages(guildId, current);
    if (pages.length && !this.completed(interaction, current, this.fingerprint(pages))) {
      throw new RegError("Open Registration → Apply and confirm you’ve read the current RP material before submitting.");
    }
  }

  async open(interaction, preferredKey) {
    const campaigns = this.campaignIds(interaction.guild_id);
    if (!campaigns.size) return this.review(interaction, null, false);
    const panels = (await this.bot.panels.playerPanels(interaction)).filter(({ id }) => campaigns.has(id));
    if (!panels.length) throw new RegError("You need access to a published RP to apply for a nation.");
    const preferred = panels.find(({ key }) => key === preferredKey);
    if (preferred) return this.review(interaction, preferred, false);
    await chooseRPPanel(interaction, panels, (current, panel, edit) =>
      guarded(current, async () => this.review(current, await this.availablePanel(current, panel.id), edit)), TITLE);
  }

  async review(interaction, panel, edit) {
    const guildId = interaction.guild_id;
    const owner = interaction.user.id;
    const panelId = panel?.id ?? null;
    const pages = this.pages(guildId, panel);
    const fingerprint = this.fingerprint(pages);
    if (!pages.length || this.completed(interaction, panel, fingerprint)) {
      return this.registration.showApplication(interaction, panel, edit);
    }

    const show = async (current, index, update) => {
      const page = pages[index];
      const view = new ui.LayoutView({ timeout: 600 });
      view.interaction_check = (click) => click.guild_id === guildId && click.user.id === owner;
      const confirm = sessionButton("I’ve read this", (click) => guarded(click, async () => {
        const latest = await this.availablePanel(click, panelId);
        if (this.fingerprint(this.pages(guildId, latest)) !== fingerprint) {
          throw new RegError("The RP material changed. Open Registration → Apply to review the latest version.");
        }
        if (index + 1 < pages.length) {
          await show(click, index + 1, true);
        } else {
          this.db.execute(`
            INSERT INTO registration_briefings (guild_id, user_id, panel_id, fingerprint) VALUES (?, ?, ?, ?)
            ON CONFLICT (guild_id, user_id, panel_id) DO UPDATE SET fingerprint = excluded.fingerprint`,
          [guildId, owner, panelId ?? 0, fingerprint]);
          await this.registration.showApplication(click, latest, true);
        }
        view.stop();
      }), ButtonStyle.Primary);
      const context = [panel && escapeMarkdown(panel.title || panel.key), TITLE, `${index + 1}/${pages.length}`, page.section]
        .filter(Boolean).join(" · ");
      view.add_item(container(
        text(`-# ${context}`),
        text(`## ${fill_tokens(page.title || page.key, current.guild, current.user)}`),
        ...(page.body ? [text(fill_tokens(page.body, current.guild, current.user))] : []),
        ...(page.image_url ? [banner(page.image_url)] : []),
        new ui.ActionRow(confirm),
        { accent: panel?.accent },
      ));
      if (update) await current.response.edit_message({ view });
      else await current.response.send_message({ view, ephemeral: true });
    };
    await show(interaction, 0, edit);
  }
}
