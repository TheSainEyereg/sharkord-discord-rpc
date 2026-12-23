import { DiscordApiSettings } from "./discord-api-settings";
import { UserSettings } from "./user-settings";

export const Background = () =>
	null;

export const components = {
	user_settings: [UserSettings]
};

export const tabs = [
	{ id: "discord-api", label: "Discord API", component: DiscordApiSettings }
];
