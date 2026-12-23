import { ButtonStyle, PermissionFlagsBits, escapeMarkdown } from "discord.js";
import { KeyedQueue } from "../core/discord_channels.js";
import { ROLE_PLAY_CHARACTERS_PAGE } from "../core/panel_engine.js";
import { get_neutral_role_id, is_admin, NEUTRAL_ADMIN_ROLE_ID, requireCommandAccess } from "../core/perms.js";
import { app_commands, ui } from "../runtime/discord.js";
import { now } from "../runtime/values.js";
import { chooseRPPanel, SessionForm, sessionButton, sessionView } from "../ui/session_ui.js";

export const NAMESPACE = "characters";
export const MIGRATIONS = [`
  CREATE TABLE rp_characters (
    page_id INTEGER PRIMARY KEY REFERENCES panel_pages(id) ON DELETE CASCADE,
    role_id INTEGER NOT NULL UNIQUE,
    seats INTEGER NOT NULL CHECK (seats BETWEEN 0 AND 100),
    tools INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE rp_character_applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id INTEGER NOT NULL,
    panel_id INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
    page_id INTEGER NOT NULL REFERENCES rp_characters(page_id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'approved', 'denied', 'revoked', 'cancelled')),
    reviewer_id INTEGER,
    role_granted INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    decided_at REAL
  );
  CREATE UNIQUE INDEX rp_character_one_active ON rp_character_applications (guild_id, panel_id, user_id)
    WHERE status IN ('pending', 'approved');
  CREATE INDEX rp_character_review ON rp_character_applications (guild_id, status, panel_id, id);
  CREATE INDEX rp_character_seats ON rp_character_applications (page_id, status);

  CREATE TRIGGER rp_character_keep_approved BEFORE DELETE ON rp_characters
  WHEN EXISTS (SELECT 1 FROM rp_character_applications WHERE page_id = OLD.page_id
    AND (status = 'approved' OR (status = 'pending' AND role_granted = 1)))
  BEGIN
    SELECT RAISE(ABORT, 'Resolve active character assignments before deleting this character or RP.');
  END;
  CREATE TRIGGER rp_character_keep_assigned_panel BEFORE DELETE ON panels
  WHEN EXISTS (SELECT 1 FROM rp_character_applications WHERE panel_id = OLD.id
    AND (status = 'approved' OR (status = 'pending' AND role_granted = 1)))
  BEGIN
    SELECT RAISE(ABORT, 'Resolve active character assignments before deleting this RP.');
  END;

  CREATE TABLE rp_trade_fees (
    panel_id INTEGER PRIMARY KEY REFERENCES panels(id) ON DELETE CASCADE,
    terms TEXT NOT NULL,
    author_id INTEGER NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE TABLE rp_loans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    panel_id INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
    lender_id INTEGER NOT NULL,
    borrower_id INTEGER NOT NULL,
    amount TEXT NOT NULL,
    terms TEXT NOT NULL,
    created_at REAL NOT NULL
  );
  CREATE INDEX rp_loans_borrower ON rp_loans (borrower_id, panel_id, id DESC);
  CREATE INDEX rp_loans_lender ON rp_loans (lender_id, panel_id, id DESC);
`];

const Failure = app_commands.CheckFailure;
const TOOLS = { fees: { bit: 1, label: "Set trade fees" }, loans: { bit: 2, label: "Issue loans" } };
const PRIVILEGED_PERMISSIONS = [
  PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageWebhooks, PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageThreads, PermissionFlagsBits.KickMembers, PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.MentionEveryone, PermissionFlagsBits.ViewAuditLog,
];
const MAX_NOTE = 500;
const MAX_FEE = 500;
const panelName = (panel) => escapeMarkdown(panel.title || panel.key);
const hasRole = (interaction, roleId) => interaction.user.roles?.some(({ id }) => String(id) === String(roleId));

function send(interaction, content) {
  const reply = interaction.response.is_done() ? interaction.followup.send : interaction.response.send_message;
  return reply(content, { ephemeral: true });
}

function display(interaction, view, edit) {
  return edit ? interaction.response.edit_message({ view }) : interaction.response.send_message({ view, ephemeral: true });
}

function selectOne(placeholder, options, open) {
  const select = new ui.Select({ placeholder, min_values: 1, max_values: 1, options });
  select.callback = (interaction, [value]) => {
    if (options.some((option) => option.value === value)) return open(interaction, Number(value));
  };
  return select;
}

export class Characters {
  constructor(bot) {
    this.bot = bot;
    this.db = bot.db;
    this.queue = new KeyedQueue();
  }

  pages(panel, visible = false) {
    const { store } = this.bot.panels;
    if (visible && !store.list_linked_pages(panel.guild_id, panel.id, panel.home_page, { visible: true })
      .some(({ key }) => key === ROLE_PLAY_CHARACTERS_PAGE)) return [];
    return store.list_linked_pages(panel.guild_id, panel.id, ROLE_PLAY_CHARACTERS_PAGE, { visible });
  }

  config(pageId) {
    return this.db.fetchone("SELECT * FROM rp_characters WHERE page_id = ?", [pageId]);
  }

  usesRole(roleId) {
    return Boolean(this.db.fetchval("SELECT 1 FROM rp_characters WHERE role_id = ?", [roleId]));
  }

  openCharacters(panel) {
    return this.pages(panel, true).filter(({ id }) => {
      const config = this.config(id);
      return config?.seats && config.seats > this.approvedCount(id);
    });
  }

  approvedCount(pageId) {
    return this.db.fetchval("SELECT COUNT(*) FROM rp_character_applications WHERE page_id = ? AND status = 'approved'", [pageId]);
  }

  async playerPanel(interaction, panelId) {
    const panel = (await this.bot.panels.playerPanels(interaction)).find(({ id }) => id === panelId);
    if (!panel) throw new Failure("You need access to this RP panel.");
    return panel;
  }

  async configure(interaction) {
    await requireCommandAccess(interaction, "staff");
    const panels = this.db.fetchall(`
      SELECT p.* FROM panels p WHERE guild_id = ? AND EXISTS (
        SELECT 1 FROM panel_pages WHERE panel_id = p.id AND key = ?
      ) ORDER BY p.title COLLATE NOCASE, p.id`, [interaction.guild_id, ROLE_PLAY_CHARACTERS_PAGE])
      .filter((panel) => this.pages(panel).length);
    if (!panels.length) throw new Failure("Add a character to an RP first.");
    await chooseRPPanel(interaction, panels, async (current, panel, edit) => {
      await requireCommandAccess(current, "staff");
      const options = this.pages(panel).map(({ id, title, key }) => ({
        label: title || key, value: String(id),
        description: this.config(id) ? "Role configured" : "Profile only",
      }));
      if (!options.length) throw new Failure("Add a character to this RP first.");
      const select = selectOne("Choose a character", options, (click, id) => this.openConfig(click, panel, id));
      await display(current, sessionView("Configure character", panelName(panel), { owner: current.user.id, rows: [[select]] }), edit);
    }, "Configure character");
  }

  async openConfig(interaction, panel, pageId) {
    await requireCommandAccess(interaction, "staff");
    const page = this.pages(panel).find(({ id }) => id === pageId);
    if (!page) throw new Failure("This character is no longer available.");
    const configuration = this.config(pageId);
    const owner = interaction.user.id;
    const fields = [
      { key: "role", label: "Existing Discord role", type: "role",
        description: "Server admins can choose an existing role. Leave blank to keep the current role." },
      { key: "newRole", label: "New Discord role name", short: true, max: 100,
        description: "Enter a name to create a new role for this character." },
      { key: "seats", label: "Maximum assignments", short: true, required: true, max: 3,
        description: "Total assignments allowed. Enter 0 to close applications.", value: String(configuration?.seats ?? 1) },
      { key: "tools", label: "Character tools", type: "choice", multiple: true,
        options: Object.entries(TOOLS).map(([value, { bit, label }]) => ({
          value, label, default: Boolean(configuration?.tools & bit),
        })) },
    ];
    const description = configuration ? `**${panelName(panel)}** · Current role <@&${configuration.role_id}>` : `**${panelName(panel)}**`;
    await interaction.response.send_modal(new SessionForm(`Configure ${page.title || page.key}`.slice(0, 45), fields, async (submit, values) => {
      if (submit.user.id !== owner || submit.guild_id !== panel.guild_id) throw new Failure("Open your own Character Setup.");
      await requireCommandAccess(submit, "staff");
      await submit.response.defer({ ephemeral: true });
      await this.queue.run(submit.guild_id, () => this.saveConfig(submit, panel, pageId, values));
    }, { description }));
  }

  async assignableRole(interaction, roleId, { removing = false } = {}) {
    const guild = this.bot.guilds.cache.get(String(interaction.guild_id));
    const role = await guild?.roles.fetch(String(roleId), { force: true });
    if (!role && removing) return null;
    if (!role || !role.editable || role.id === guild.id || role.managed) {
      throw new Failure("Choose a Discord role the bot can manage. It needs Manage Roles and must rank above the role.");
    }
    if (removing) return role;
    if (role.permissions.any(PRIVILEGED_PERMISSIONS, false) || role.id === NEUTRAL_ADMIN_ROLE_ID ||
        role.id === String(await get_neutral_role_id(this.db, interaction.guild_id))) {
      throw new Failure("Choose a dedicated role without staff permissions.");
    }
    if (this.db.fetchval("SELECT 1 FROM registration_nations WHERE guild_id = ? AND role_id = ?", [interaction.guild_id, BigInt(role.id)])) {
      throw new Failure("Choose a role dedicated to this character. This role is used for nation registration.");
    }
    return role;
  }

  async saveConfig(interaction, panel, pageId, { role, newRole, seats, tools }) {
    const page = this.pages(panel).find(({ id }) => id === pageId);
    if (!page) throw new Failure("This character is no longer available.");
    if (!/^\d{1,3}$/.test(seats) || Number(seats) > 100) throw new Failure("Enter a number of seats from 0 to 100.");
    if (role && newRole) throw new Failure("Choose an existing role or enter a new role name.");
    const previous = this.config(pageId);
    const changingRole = newRole || (role && String(previous?.role_id) !== role);
    if (changingRole && this.db.fetchval(`
      SELECT 1 FROM rp_character_applications WHERE page_id = ?
      AND (status = 'approved' OR (status = 'pending' AND role_granted = 1)) LIMIT 1`, [pageId])) {
      throw new Failure("Resolve this character’s active assignments before changing its role.");
    }
    let roleId = previous?.role_id;
    if (role && changingRole) {
      if (!is_admin(interaction.user)) throw new Failure("A server admin must link an existing Discord role.");
      roleId = BigInt((await this.assignableRole(interaction, role)).id);
    }
    if (newRole && !interaction.guild.me?.guild_permissions.manage_roles) throw new Failure("Give the bot Manage Roles to create a character role.");
    if (roleId && this.db.fetchval("SELECT 1 FROM rp_characters WHERE role_id = ? AND page_id <> ?", [roleId, pageId])) {
      throw new Failure("This Discord role is already linked to another RP character.");
    }
    let createdRole;
    try {
      if (newRole) {
        const rawGuild = this.bot.guilds.cache.get(String(interaction.guild_id));
        createdRole = await rawGuild.roles.create({ name: newRole, permissions: [], reason: "RP character setup" });
        roleId = BigInt(createdRole.id);
      }
      if (!roleId) throw new Failure("Create a role or choose an existing Discord role.");
      if (!this.pages(panel).some(({ id }) => id === pageId)) throw new Failure("This character is no longer available.");
      const toolMask = tools.reduce((mask, key) => mask | (Object.hasOwn(TOOLS, key) ? TOOLS[key].bit : 0), 0);
      this.db.execute(`
        INSERT INTO rp_characters (page_id, role_id, seats, tools) VALUES (?, ?, ?, ?)
        ON CONFLICT(page_id) DO UPDATE SET role_id = excluded.role_id, seats = excluded.seats, tools = excluded.tools`,
      [pageId, roleId, Number(seats), toolMask]);
    } catch (error) {
      if (createdRole) await createdRole.delete("Character configuration could not be saved").catch(console.error);
      throw error;
    }
    await send(interaction, `Saved **${escapeMarkdown(page.title)}** for **${panelName(panel)}** with <@&${roleId}>.`);
  }

  activeApplication(guildId, panelId, userId) {
    return this.db.fetchone(`
      SELECT * FROM rp_character_applications
      WHERE guild_id = ? AND panel_id = ? AND user_id = ? AND status IN ('pending', 'approved')`, [guildId, panelId, userId]);
  }

  async apply(interaction, preferredPanel) {
    const panels = (await this.bot.panels.playerPanels(interaction)).filter((panel) => this.openCharacters(panel).length);
    const open = async (current, panel, edit) => {
      const latest = await this.playerPanel(current, panel.id);
      if (this.activeApplication(current.guild_id, panel.id, current.user.id)) {
        throw new Failure("You already have a pending or approved character application for this RP.");
      }
      const choices = this.openCharacters(latest);
      if (!choices.length) throw new Failure("This RP has no characters open for applications.");
      const select = selectOne("Choose a character", choices.map(({ id, title, key, body }) => ({
        value: String(id), label: title || key, description: body.replace(/\s+/g, " ").trim().slice(0, 100) || undefined,
      })), async (click, pageId) => {
        const livePanel = await this.playerPanel(click, panel.id);
        const page = this.openCharacters(livePanel).find(({ id }) => id === pageId);
        if (!page) throw new Failure("This character is no longer open for applications.");
        const owner = click.user.id;
        await click.response.send_modal(new SessionForm(`Apply for ${page.title || page.key}`.slice(0, 45), [
          { key: "note", label: "Application note", max: MAX_NOTE, description: "Tell staff why you want to play this character." },
        ], async (submit, { note }) => {
          if (submit.user.id !== owner || submit.guild_id !== panel.guild_id) throw new Failure("Open your own character application.");
          await this.submitApplication(submit, panel.id, pageId, note);
        }));
      });
      await display(current, sessionView("Apply for a character", panelName(latest), { owner: current.user.id, rows: [[select]] }), edit);
    };
    const preferred = panels.find(({ id }) => id === preferredPanel);
    if (preferred) return open(interaction, preferred, false);
    if (preferredPanel || !panels.length) throw new Failure("There are no characters open for applications in the RP panels you can access.");
    await chooseRPPanel(interaction, panels, open, "Apply for a character");
  }

  async submitApplication(interaction, panelId, pageId, note) {
    const panel = await this.playerPanel(interaction, panelId);
    const id = this.db.transaction(() => {
      if (this.activeApplication(interaction.guild_id, panelId, interaction.user.id)) {
        throw new Failure("You already have a pending or approved character application for this RP.");
      }
      if (!this.openCharacters(panel).some(({ id }) => id === pageId)) throw new Failure("This character is no longer open for applications.");
      return this.db.execute(`
        INSERT INTO rp_character_applications (guild_id, panel_id, page_id, user_id, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`, [interaction.guild_id, panelId, pageId, interaction.user.id, note, now()]);
    });
    await send(interaction, `Character application #${id} was sent to staff for **${panelName(panel)}**.`);
    return id;
  }

  application(guildId, id) {
    return this.db.fetchone(`
      SELECT a.*, page.title AS character, p.title, p.key, c.role_id, c.seats
      FROM rp_character_applications a JOIN rp_characters c ON c.page_id = a.page_id
      JOIN panel_pages page ON page.id = a.page_id JOIN panels p ON p.id = a.panel_id
      WHERE a.guild_id = ? AND a.id = ?`, [guildId, id]);
  }

  async review(interaction) {
    await requireCommandAccess(interaction, "staff");
    const owner = interaction.user.id;
    const guildId = interaction.guild_id;
    const show = async (current, status, offset, edit) => {
      await requireCommandAccess(current, "staff");
      const applications = this.db.fetchall(`
        SELECT a.id, page.title, p.key FROM rp_character_applications a
        JOIN panel_pages page ON page.id = a.page_id JOIN panels p ON p.id = a.panel_id
        WHERE a.guild_id = ? AND a.status = ? ORDER BY a.id DESC LIMIT 26 OFFSET ?`, [guildId, status, offset]);
      const choices = applications.slice(0, 25).map(({ id, title, key }) => ({
        value: String(id), label: `#${id} · ${title} · ${key}`.slice(0, 100),
      }));
      const toggle = status === "pending" ? ["Approved assignments", "approved"] : ["Pending applications", "pending"];
      const navigation = [sessionButton(toggle[0], (click) => show(click, toggle[1], 0, true))];
      if (offset) navigation.push(sessionButton("Previous", (click) => show(click, status, offset - 25, true)));
      if (applications.length > 25) navigation.push(sessionButton("Next", (click) => show(click, status, offset + 25, true)));
      const rows = [navigation];
      if (choices.length) rows.unshift([selectOne("Choose an application", choices, async (click, id) => {
        await requireCommandAccess(click, "staff");
        const app = this.application(guildId, id);
        if (app?.status !== status) throw new Failure("This application has already changed. Reopen the review list.");
        const details = [
          `**${escapeMarkdown(app.character)}** · ${panelName(app)}`,
          `Applicant <@${app.user_id}> · ${app.status}`,
          app.note && escapeMarkdown(app.note),
        ].filter(Boolean).join("\n");
        const actions = status === "pending" ? [
          sessionButton("Approve", (next) => this.decide(next, id, "approved"), ButtonStyle.Success),
          sessionButton("Deny", (next) => this.decide(next, id, "denied"), ButtonStyle.Danger),
        ] : [sessionButton("Revoke assignment", (next) => this.decide(next, id, "revoked"), ButtonStyle.Danger)];
        actions.push(sessionButton("Back", (next) => show(next, status, offset, true)));
        await display(click, sessionView(`Character application #${id}`, details, { owner, rows: [actions] }), true);
      })]);
      await display(current, sessionView("Character applications",
        choices.length ? (status === "pending" ? "Select an application to review." : "Select an approved assignment to review.") :
          (status === "pending" ? "No character applications are pending." : "There are no approved character assignments."),
        { owner, rows }), edit);
    };
    await show(interaction, "pending", 0, false);
  }

  async decide(interaction, id, decision) {
    await requireCommandAccess(interaction, "staff");
    await interaction.response.defer({ ephemeral: true });
    const app = await this.queue.run(interaction.guild_id, async () => {
      const latest = this.application(interaction.guild_id, id);
      if (latest?.status !== (decision === "revoked" ? "approved" : "pending")) {
        throw new Failure("This application has already changed. Reopen the review list.");
      }
      let roleGranted = latest.role_granted;
      const rawGuild = this.bot.guilds.cache.get(String(interaction.guild_id));
      if (decision === "approved") {
        const panel = this.db.fetchone("SELECT * FROM panels WHERE id = ? AND guild_id = ?", [latest.panel_id, interaction.guild_id]);
        if (!panel || !this.openCharacters(panel).some(({ id }) => id === latest.page_id)) {
          throw new Failure("This character is unavailable or has no open seats.");
        }
        const role = await this.assignableRole(interaction, latest.role_id);
        const member = await this.fetchMember(rawGuild, latest.user_id);
        if (!member || member.user.bot) throw new Failure("The applicant must be a member of this server.");
        if (!member.roles.cache.has(role.id)) {
          // Save ownership before contacting Discord so an interrupted grant can be retried or removed.
          const marker = this.db.conn.execute(`
            UPDATE rp_character_applications SET role_granted = 1 WHERE id = ? AND status = 'pending'`, [id]);
          if (!marker.rowcount) throw new Failure("This application has already changed. Reopen the review list.");
          roleGranted = 1;
          await member.roles.add(role.id, `RP character application #${id}`);
        }
        if (this.finishDecision(interaction, latest, decision, roleGranted)) return latest;
        if (roleGranted) await member.roles.remove(role.id, `RP character application #${id} changed`);
        throw new Failure("The application changed during approval. Reopen the review list.");
      }
      if (roleGranted) await this.removeGrantedRole(interaction, latest);
      if (!this.finishDecision(interaction, latest, decision, roleGranted)) throw new Failure("This application has already changed.");
      return latest;
    });
    await send(interaction, `Character application #${id} was **${decision}**.`);
    await this.notify(app.user_id, `Your **${escapeMarkdown(app.character)}** application for **${panelName(app)}** was ${decision}.`);
  }

  finishDecision(interaction, app, decision, roleGranted) {
    return this.db.conn.execute(`
      UPDATE rp_character_applications SET status = ?, reviewer_id = ?, decided_at = ?, role_granted = ?
      WHERE guild_id = ? AND id = ? AND status = ?`,
    [decision, interaction.user.id, now(), roleGranted, interaction.guild_id, app.id, app.status]).rowcount;
  }

  async removeGrantedRole(interaction, app) {
    const guild = this.bot.guilds.cache.get(String(interaction.guild_id));
    const member = await this.fetchMember(guild, app.user_id);
    if (!member?.roles.cache.has(String(app.role_id))) return;
    const role = await this.assignableRole(interaction, app.role_id, { removing: true });
    if (role) await member.roles.remove(role.id, `RP character assignment #${app.id} ended`);
  }

  async fetchMember(guild, userId) {
    if (!guild) throw new Failure("The Discord server is temporarily unavailable.");
    return guild.members.fetch({ user: String(userId), force: true }).catch((error) => {
      if (error.code === 10007) return null;
      throw error;
    });
  }

  async notify(userId, message) {
    try {
      const user = this.bot.get_user(userId) ?? await this.bot.fetch_user(userId);
      await user.send(message);
    } catch (error) {
      console.warn("Could not deliver RP character notification (%s).", error.code ?? error.message);
    }
  }

  async status(interaction) {
    const panels = await this.bot.panels.playerPanels(interaction);
    const applications = this.db.fetchall(`
      SELECT MAX(id) AS id, panel_id FROM rp_character_applications WHERE guild_id = ? AND user_id = ? GROUP BY panel_id`,
    [interaction.guild_id, interaction.user.id]);
    const byPanel = new Map(applications.map(({ id, panel_id }) => [panel_id, id]));
    const visible = panels.filter(({ id }) => byPanel.has(id));
    if (!visible.length) throw new Failure("You have no character applications in RPs you can access.");
    await chooseRPPanel(interaction, visible, async (current, panel, edit) => {
      await this.playerPanel(current, panel.id);
      const app = this.application(current.guild_id, byPanel.get(panel.id));
      if (!app) throw new Failure("This character application is no longer available.");
      const rows = [];
      if (app.status === "pending") rows.push([sessionButton("Withdraw application", async (click) => {
        await click.response.defer({ ephemeral: true });
        await this.queue.run(click.guild_id, async () => {
          const currentApp = this.application(click.guild_id, app.id);
          if (currentApp?.status !== "pending" || currentApp.user_id !== click.user.id) {
            throw new Failure("Only a pending application can be withdrawn.");
          }
          if (currentApp.role_granted) await this.removeGrantedRole(click, currentApp);
          const updated = this.db.conn.execute(`
            UPDATE rp_character_applications SET status = 'cancelled', decided_at = ?
            WHERE guild_id = ? AND id = ? AND user_id = ? AND status = 'pending'`,
          [now(), click.guild_id, app.id, click.user.id]);
          if (!updated.rowcount) throw new Failure("Only a pending application can be withdrawn.");
        });
        await send(click, "Your character application was withdrawn.");
      }, ButtonStyle.Danger)]);
      await display(current, sessionView(`Character application #${app.id}`,
        `**${panelName(app)}** · ${escapeMarkdown(app.character)}\nStatus: **${app.status}**`,
        { owner: current.user.id, rows }), edit);
    }, "Character application status");
  }

  assignments(interaction) {
    return this.db.fetchall(`
      SELECT a.panel_id, a.page_id, c.role_id, c.tools FROM rp_character_applications a
      JOIN rp_characters c ON c.page_id = a.page_id WHERE a.guild_id = ? AND a.user_id = ?
      AND a.status = 'approved' AND c.tools <> 0`, [interaction.guild_id, interaction.user.id]
    ).filter(({ role_id }) => hasRole(interaction, role_id));
  }

  async requireTool(interaction, panelId, tool) {
    const panel = await this.playerPanel(interaction, panelId);
    const assignment = this.assignments(interaction).find((entry) => entry.panel_id === panelId && (entry.tools & TOOLS[tool].bit));
    if (!assignment || !this.pages(panel, true).some(({ id }) => id === assignment.page_id)) {
      throw new Failure("Your approved character does not have this tool in this RP.");
    }
    return panel;
  }

  async openTools(interaction) {
    const panels = await this.bot.panels.playerPanels(interaction);
    const assignments = new Map(this.assignments(interaction).map((entry) => [entry.panel_id, entry]));
    const available = panels.filter((panel) => this.pages(panel, true).some(({ id }) => id === assignments.get(panel.id)?.page_id));
    if (!available.length) throw new Failure("You have no character tools in the RPs you can access.");
    await chooseRPPanel(interaction, available, async (current, panel, edit) => {
      const assignment = this.assignments(current).find(({ panel_id }) => panel_id === panel.id);
      if (!assignment) throw new Failure("Your character tools are no longer available in this RP.");
      const rows = [Object.entries(TOOLS).filter(([, { bit }]) => assignment.tools & bit).map(([key, { label }]) =>
        sessionButton(label, (click) => key === "fees" ? this.openFeeForm(click, panel.id) : this.openLoanForm(click, panel.id)))];
      await display(current, sessionView("Character tools", panelName(panel), { owner: current.user.id, rows }), edit);
    }, "Character tools");
  }

  feeTerms(panelId) {
    return this.db.fetchval("SELECT terms FROM rp_trade_fees WHERE panel_id = ?", [panelId], "");
  }

  async openFeeForm(interaction, panelId) {
    const panel = await this.requireTool(interaction, panelId, "fees");
    const owner = interaction.user.id;
    await interaction.response.send_modal(new SessionForm("Set trade fees", [
      { key: "terms", label: "Trade fee terms", value: this.feeTerms(panelId), max: MAX_FEE,
        description: "Shown on new offers in this RP. Leave blank to clear the fee." },
    ], async (submit, { terms }) => {
      if (submit.user.id !== owner || submit.guild_id !== panel.guild_id) throw new Failure("Open your own character tools.");
      await this.requireTool(submit, panelId, "fees");
      this.db.execute(`
        INSERT INTO rp_trade_fees (panel_id, terms, author_id, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(panel_id) DO UPDATE SET terms = excluded.terms, author_id = excluded.author_id, updated_at = excluded.updated_at`,
      [panelId, terms, submit.user.id, now()]);
      await send(submit, terms ? `Saved the trade fee for **${panelName(panel)}**.` : `Cleared the trade fee for **${panelName(panel)}**.`);
    }));
  }

  async openLoanForm(interaction, panelId) {
    const panel = await this.requireTool(interaction, panelId, "loans");
    const owner = interaction.user.id;
    const fields = [
      { key: "borrower", label: "Borrower", type: "users", required: true, max: 1 },
      { key: "amount", label: "Amount and currency or resource", required: true, short: true, max: 100 },
      { key: "terms", label: "Repayment terms", required: true, max: MAX_NOTE },
    ];
    await interaction.response.send_modal(new SessionForm("Issue loan", fields, async (submit, { borrower: [borrower], amount, terms }) => {
      if (submit.user.id !== owner || submit.guild_id !== panel.guild_id) throw new Failure("Open your own character tools.");
      if (!borrower || borrower === String(owner) || !amount || !terms) throw new Failure("Choose another player and enter the amount and terms.");
      const rawGuild = this.bot.guilds.cache.get(String(submit.guild_id));
      const recipient = await this.fetchMember(rawGuild, borrower);
      if (!recipient || recipient.user.bot) throw new Failure("The borrower must be a player in this server.");
      await this.playerPanel({ guild_id: submit.guild_id, user: { id: borrower } }, panelId);
      await this.requireTool(submit, panelId, "loans");
      const id = this.db.execute(`
        INSERT INTO rp_loans (panel_id, lender_id, borrower_id, amount, terms, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [panelId, owner, BigInt(borrower), amount, terms, now()]);
      await send(submit, `Recorded loan #${id} for <@${borrower}> in **${panelName(panel)}**. View it under **My RP loans**.`);
      await this.notify(borrower, `A loan was recorded for you in **${panelName(panel)}**. Open **/rp → Registration → My RP loans** to see the terms.`);
    }));
  }

  hasLoans(interaction) {
    return Boolean(this.db.fetchval(`
      SELECT 1 FROM rp_loans l JOIN panels p ON p.id = l.panel_id
      WHERE p.guild_id = ? AND (l.lender_id = ? OR l.borrower_id = ?) LIMIT 1`,
    [interaction.guild_id, interaction.user.id, interaction.user.id]));
  }

  async loans(interaction) {
    const panels = (await this.bot.panels.playerPanels(interaction)).filter(({ id }) => this.db.fetchval(`
      SELECT 1 FROM rp_loans WHERE panel_id = ? AND (lender_id = ? OR borrower_id = ?) LIMIT 1`,
    [id, interaction.user.id, interaction.user.id]));
    if (!panels.length) throw new Failure("You have no loans in RPs you can access.");
    await chooseRPPanel(interaction, panels, async (current, panel, edit) => {
      const show = async (click, offset, update) => {
        await this.playerPanel(click, panel.id);
        const entries = this.db.fetchall(`
          SELECT * FROM rp_loans WHERE panel_id = ? AND (lender_id = ? OR borrower_id = ?) ORDER BY id DESC LIMIT 4 OFFSET ?`,
        [panel.id, click.user.id, click.user.id, offset]);
        const body = entries.slice(0, 3).map(({ id, lender_id, borrower_id, amount, terms }) =>
          `**Loan #${id} · ${escapeMarkdown(amount)}**\nLender <@${lender_id}> · Borrower <@${borrower_id}>\n${escapeMarkdown(terms)}`).join("\n\n");
        const navigation = [];
        if (offset) navigation.push(sessionButton("Previous", (next) => show(next, offset - 3, true)));
        if (entries.length > 3) navigation.push(sessionButton("Next", (next) => show(next, offset + 3, true)));
        await display(click, sessionView("My RP loans", `**${panelName(panel)}**\n\n${body || "No loans."}`,
          { owner: click.user.id, rows: navigation.length ? [navigation] : [] }), update);
      };
      await show(current, 0, edit);
    }, "My RP loans");
  }
}

export async function setup(bot) {
  await bot.add_cog(new Characters(bot));
}
