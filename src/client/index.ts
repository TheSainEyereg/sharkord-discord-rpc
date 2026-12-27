import { HelperConnections } from "./helper-connections";
import { DiscordApiSettings } from "./discord-api-settings";
import { UserSettings } from "./user-settings";
import { ShortActivity, VoiceBadge, VoiceIcon, ControlIcon, Profile, UserActions, Inbox } from "./presence";

export { Background } from "./presence";

export const components = {
	member_list_item: [ShortActivity],
	voice_user_row: [VoiceIcon],
	voice_user_card: [VoiceBadge],
	user_controls: [ControlIcon, Inbox],
	user_popover: [UserActions],
	user_profile: [Profile],
	user_settings: [UserSettings]
};

export const tabs = [
	{ id: "discord-api", label: "Discord API/CDN", component: DiscordApiSettings },
	{ id: "helper-connections", label: "Connected", component: HelperConnections }
];
