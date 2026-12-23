import { ButtonStyle, escapeMarkdown } from "discord.js";
import { check_key, import_panel, MAX_BODY, MAX_BUTTONS_PER_PAGE, PanelError, ROLE_PLAY_CHARACTERS_PAGE } from "../core/panel_engine.js";
import { NEUTRAL_ADMIN_ROLE_ID, neutralRoleId, NotAuthorized, requireCommandAccess } from "../core/perms.js";
import { app_commands, channel, ui } from "../runtime/discord.js";
import { SessionForm, sessionButton, sessionView } from "./session_ui.js";

export const PROCEDURES = {
  escalation: "Escalation",
  declaration: "Declaration",
  deescalation: "De-escalation",
  peace: "Peace treaty",
};
export const COURT_MARTIAL_EVENT = "session_court_martial";
export const MECHANIC_TITLE_LIMIT = 80;
export const CHARACTER_NAME_LIMIT = 80;
export const CHARACTERS_TITLE = "Role Play Characters";

export function mechanicDetails(title, body) {
  title = title.trim();
  body = body.trim();
  if (!title || title.length > MECHANIC_TITLE_LIMIT || !body || body.length > MAX_BODY) {
    throw new app_commands.CheckFailure(`Enter a mechanic name of 1 to ${MECHANIC_TITLE_LIMIT} characters and details of 1 to ${MAX_BODY} characters.`);
  }
  return { title, body };
}

export function characterDetails(name, details) {
  const title = name.trim();
  const body = details.trim();
  if (!title || title.length > CHARACTER_NAME_LIMIT || !body || body.length > MAX_BODY) {
    throw new app_commands.CheckFailure(`Enter a character name of 1 to ${CHARACTER_NAME_LIMIT} characters and details of 1 to ${MAX_BODY} characters.`);
  }
  return { title, body };
}

export function characterForm(character, submit) {
  return new SessionForm(character ? "Edit character" : "Add character", [
    { key: "title", label: "Character name", required: true, short: true, max: CHARACTER_NAME_LIMIT, value: character?.title.slice(0, CHARACTER_NAME_LIMIT) },
    { key: "body", label: "Character details", required: true, max: MAX_BODY, value: character?.body },
  ], submit);
}

export async function chooseCharacter(interaction, characters, open) {
  if (!characters.length) throw new app_commands.CheckFailure("Add a character before editing.");
  const select = new ui.Select({
    placeholder: "Choose a character", min_values: 1, max_values: 1,
    options: characters.map(({ id, title }) => ({ value: String(id), label: title || "Unnamed character" })),
  });
  select.callback = async (click, [id]) => {
    if (click.guild_id !== interaction.guild_id) return;
    const character = characters.find((entry) => String(entry.id) === id);
    if (character) await open(click, character);
  };
  const view = sessionView("Edit character", "Select the character you want to edit.", {
    owner: interaction.user.id, rows: [[select]],
  });
  await interaction.response.send_message({ view, ephemeral: true });
}

const steps = [
  { title: "RP details", fields: [
    { key: "title", label: "RP name", required: true, short: true, max: 100 },
    { key: "key", label: "Panel key", description: "Use letters, numbers, hyphens or underscores (e.g. winter-campaign).", required: true, short: true, max: 32 },
    { key: "channelId", label: "Channel for the public panel", type: "channel" },
  ] },
  { title: "Scenario and rules", fields: [
    { key: "scenario", label: "RP scenario", required: true },
    { key: "general", label: "General rules" },
    { key: "fight", label: "Fight rules" },
    { key: "mechanic1", label: "Mechanic 1", description: "Add a mechanic or leave blank and edit the panel later." },
    { key: "mechanic2", label: "Mechanic 2" },
  ] },
  { title: "Diplomacy procedures", fields: [
    ...Object.entries(PROCEDURES).map(([key, label]) => ({ key, label })),
    { key: "admins", label: "Additional staff to invite", description: "Staff selected here can join discussions. Notifications go to the Neutral Admin role.", type: "users", max: 10 },
  ] },
  { title: "Trades and roster", fields: [
    { key: "trade", label: "Trade rules" },
    { key: "roster", label: "Player and team notes", description: "The roster button also lists the server’s approved registrations." },
  ] },
];

const pageButton = (label, target, style = "secondary") => ({ label, action: "page", target, style });
const actionButton = (label, target) => ({ label, action: "event", target, style: "primary" });

export function sessionPanel(draft) {
  const page = (key, title, body, buttons = []) => ({
    key, title, body: body || "Staff haven’t added details yet.", buttons,
  });
  const procedureButtons = Object.entries(PROCEDURES).map(([key, title]) => pageButton(title, key));
  const mechanics = [
    { title: "Mechanic 1", body: draft.mechanic1 },
    { title: "Mechanic 2", body: draft.mechanic2 },
    ...(draft.mechanics ?? []),
  ].map(({ title, body }, index) => page(`mechanic-${index + 1}`, title, body));
  const characters = (draft.characters ?? []).map(({ title, body }, index) =>
    page(`character-${index + 1}`, title, body));
  return {
    key: draft.key,
    title: draft.title,
    home_page: "home",
    pages: [
      page("home", escapeMarkdown(draft.title), "Choose a section to get started.", [
        pageButton("RP scenario", "scenario", "primary"), pageButton("General rules", "general"),
        pageButton("Fight rules", "fight"), pageButton("Mechanics", "mechanics"),
        pageButton("Neutral Admins", "neutral-admins"), pageButton("War procedures", "war"),
        pageButton("Trades", "trades"), pageButton("Players and teams", "players"),
        actionButton("World maps", "session_maps"), actionButton("Event timeline", "session_timeline"),
        actionButton("RP progress", "clock_progress"),
        actionButton("Diary", "profile_diary"),
        pageButton(CHARACTERS_TITLE, ROLE_PLAY_CHARACTERS_PAGE),
      ]),
      page("scenario", "RP scenario", draft.scenario),
      page("general", "General rules", draft.general),
      page("fight", "Fight rules", draft.fight),
      page("mechanics", "Specific mechanics", "Choose a mechanic.", mechanics.map(({ title, key }) => pageButton(title, key))),
      ...mechanics,
      {
        key: ROLE_PLAY_CHARACTERS_PAGE, title: CHARACTERS_TITLE,
        buttons: characters.map(({ title, key }) => pageButton(title, key)),
      },
      ...characters,
      page("neutral-admins", "Neutral Admins", `<@&${draft.neutralRoleId ?? NEUTRAL_ADMIN_ROLE_ID}> reviews RP requests.`),
      ...(draft.admins?.length ? [{
        ...page("diplomacy-reviewers", "Additional staff invitations", draft.admins.map((id) => `<@${id}>`).join("\n")),
        visible: false,
      }] : []),
      page("war", "War procedures", "Choose a diplomacy procedure or open a court-martial ticket.", [
        ...procedureButtons, actionButton("Court-martial", COURT_MARTIAL_EVENT),
      ]),
      ...Object.entries(PROCEDURES).map(([key, title]) => page(key, title, draft[key], [
        actionButton("Open private discussion", `session_${key}`),
      ])),
      page("trades", "Trade rules", draft.trade, [
        actionButton("Offer a trade", "session_trade"), actionButton("My trades", "session_my_trades"),
      ]),
      page("players", "Players and teams", draft.roster, [actionButton("View registered players", "session_roster")]),
    ],
  };
}

export async function runSessionSetup(interaction, cog) {
  const owner = interaction.user.id;
  const guildId = interaction.guild_id;
  const draft = { mechanics: [], characters: [] };
  const completed = new Set();
  const extraMechanicsLimit = MAX_BUTTONS_PER_PAGE - 2;
  let publishing = false;
  let saved = false;
  let published = false;

  async function check(current) {
    if (current.user.id !== owner || current.guild_id !== guildId) {
      throw new NotAuthorized("Open your own setup to use these controls.");
    }
    await requireCommandAccess(current, "staff");
  }

  async function publish(current) {
    await check(current);
    if (publishing || published) throw new app_commands.CheckFailure("This panel is already being published or has been posted.");
    if (completed.size !== steps.length) throw new app_commands.CheckFailure("Complete all setup steps before publishing.");

    publishing = true;
    try {
      await current.response.defer({ ephemeral: true });
      const target = await cog.textChannel(current, draft.channelId);
      if (!saved) {
        const roleId = await neutralRoleId(cog.db, guildId, target.guild?.roles?.cache);
        await import_panel(cog.bot.panels.store, guildId, sessionPanel({ ...draft, neutralRoleId: roleId }));
        saved = true;
      }
      const message = await cog.bot.panels.post(channel(target, cog.bot.components), current.guild, draft.key);
      published = true;
      await current.followup.send(`Published [${escapeMarkdown(draft.title)}](${message.jump_url}) in <#${target.id}>. Edit panel \`${draft.key}\` under **Admin → Panels**.`, { ephemeral: true });
    } catch (error) {
      if (published) throw error;
      if (!(error instanceof PanelError || error instanceof app_commands.CheckFailure)) console.error("RP publish failed", error);
      const detail = error instanceof PanelError || error instanceof app_commands.CheckFailure
        ? error.message
        : "Discord couldn’t post the panel. Check the bot’s channel permissions and retry.";
      const status = saved ? `Panel \`${draft.key}\` is saved. You can retry here or use **Admin → Panels → Post**.` : "Your setup is still open.";
      await current.followup.send(`${detail}\n${status}`, { ephemeral: true });
    } finally {
      publishing = false;
    }
  }

  async function openStep(current, index) {
    await check(current);
    if (publishing || saved) throw new app_commands.CheckFailure("This setup has been saved. Use Admin → Panels to make changes.");
    const step = steps[index];
    await current.response.send_modal(new SessionForm(step.title, step.fields.map((field) => ({
      ...field, value: draft[field.key],
    })), async (submit, values) => {
      await check(submit);
      if (publishing || saved) throw new app_commands.CheckFailure("This setup has been saved. Use Admin → Panels to make changes.");
      if (index === 0) {
        try {
          values.key = check_key(values.key, "panel key");
        } catch (error) {
          if (!(error instanceof PanelError)) throw error;
          throw new app_commands.CheckFailure(error.message);
        }
        if (!values.title || !values.channelId) throw new app_commands.CheckFailure("Enter an RP name and select a text channel.");
        if (await cog.bot.panels.store.get_panel(guildId, values.key)) {
          throw new app_commands.CheckFailure(`Panel \`${values.key}\` is already in use. Choose a different key.`);
        }
      }
      if (index === 1 && !values.scenario) throw new app_commands.CheckFailure("Enter the RP scenario before continuing.");
      Object.assign(draft, values);
      completed.add(index);
      await show(submit);
    }));
  }

  async function addMechanic(current) {
    await check(current);
    if (publishing || saved) throw new app_commands.CheckFailure("This setup has been saved. Add mechanics under Admin → RP Setup.");
    await current.response.send_modal(new SessionForm("Add mechanic", [
      { key: "title", label: "Mechanic name", required: true, short: true, max: MECHANIC_TITLE_LIMIT },
      { key: "body", label: "Mechanic details", required: true, max: MAX_BODY },
    ], async (submit, { title, body }) => {
      await check(submit);
      if (publishing || saved) throw new app_commands.CheckFailure("This setup has been saved. Add mechanics under Admin → RP Setup.");
      if (draft.mechanics.length >= extraMechanicsLimit) {
        throw new app_commands.CheckFailure(`The Mechanics page can have up to ${MAX_BUTTONS_PER_PAGE} buttons.`);
      }
      draft.mechanics.push(mechanicDetails(title, body));
      await show(submit);
    }));
  }

  async function checkCharacterSetup(current) {
    await check(current);
    if (publishing || saved) throw new app_commands.CheckFailure("This setup has been saved. Manage characters under Admin → RP Setup.");
  }

  async function addCharacter(current) {
    await checkCharacterSetup(current);
    await current.response.send_modal(characterForm(null, async (submit, { title, body }) => {
      await checkCharacterSetup(submit);
      if (draft.characters.length >= MAX_BUTTONS_PER_PAGE) {
        throw new app_commands.CheckFailure(`You can add up to ${MAX_BUTTONS_PER_PAGE} characters per RP.`);
      }
      draft.characters.push(characterDetails(title, body));
      await show(submit);
    }));
  }

  async function editCharacter(current) {
    await checkCharacterSetup(current);
    await chooseCharacter(current, draft.characters.map((character, id) => ({ ...character, id })), async (click, { id }) => {
      await checkCharacterSetup(click);
      await click.response.send_modal(characterForm(draft.characters[id], async (submit, { title, body }) => {
        await checkCharacterSetup(submit);
        draft.characters[id] = characterDetails(title, body);
        await show(submit);
      }));
    });
  }

  async function show(current) {
    const stage = steps.findIndex((_, index) => !completed.has(index));
    const buttons = steps.map(({ title }, index) => sessionButton(title, (click) => openStep(click, index),
      index === stage ? ButtonStyle.Primary : ButtonStyle.Secondary));
    const finish = sessionButton("Publish RP panel", publish, ButtonStyle.Success);
    finish.builder.setDisabled(stage >= 0);
    const add = sessionButton("Add mechanic", addMechanic);
    add.builder.setDisabled(draft.mechanics.length >= extraMechanicsLimit);
    const addCharacterButton = sessionButton("Add character", addCharacter);
    addCharacterButton.builder.setDisabled(draft.characters.length >= MAX_BUTTONS_PER_PAGE);
    const editCharacterButton = sessionButton("Edit character", editCharacter);
    editCharacterButton.builder.setDisabled(!draft.characters.length);
    const body = [
      ...(draft.title ? [`**${escapeMarkdown(draft.title)}** · <#${draft.channelId}>`, ""] : []),
      ...steps.map(({ title }, index) => `${completed.has(index) ? "✓" : "○"} ${title}`),
      ...(draft.mechanics.length ? [`Additional mechanics: ${draft.mechanics.length}`] : []),
      ...(draft.characters.length ? [`Role Play Characters: ${draft.characters.length}`] : []),
      "",
      stage >= 0 ? `Next up: ${steps[stage].title}.` : "All steps are complete. Publish when you’re ready.",
    ].join("\n");
    await current.response.send_message({
      view: sessionView("Create new RP", body, { rows: [buttons, [add, addCharacterButton, editCharacterButton, finish]], owner }),
      ephemeral: true,
    });
  }

  await show(interaction);
}
