import { ButtonStyle } from "discord.js";
import { ui } from "../runtime/discord.js";

export class CloseTicketButton extends ui.DynamicItem {
  static template = /^tcr:ticket:close$/;

  constructor() {
    super(new ui.Button({ label: "Close ticket", style: ButtonStyle.Danger, custom_id: "tcr:ticket:close" }));
  }

  static from_custom_id() {
    return new CloseTicketButton();
  }

  async callback(interaction) {
    await interaction.client.get_cog("Tickets").close(interaction);
  }
}

export function closeTicketRow() {
  return new ui.ActionRow(new CloseTicketButton());
}
