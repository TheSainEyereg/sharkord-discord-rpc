import { expect, test } from "bun:test";
import { parseActivity, parsePresenceUpdate, sessionActions } from "./activity";

test("parses a gateway-shaped activity and converts second timestamps", () => {
	const activity = parseActivity({
		name: "Rocket League",
		type: 0,
		details: "Competitive",
		timestamps: { start: 1_700_000_000 },
		party: { id: "abc", size: [2, 4] },
		buttons: [{ label: "Site", url: "https://example.com" }]
	}, 50);

	expect(activity?.name).toBe("Rocket League");
	expect(activity?.created_at).toBe(50);
	expect(activity?.timestamps?.start).toBe(1_700_000_000_000);
	expect(activity?.party?.size).toEqual([2, 4]);
	expect(activity?.buttons).toEqual([{ label: "Site", url: "https://example.com" }]);
});

test("rejects streaming and custom types", () => {
	expect(parseActivity({ name: "Twitch", type: 1 })).toBeNull();
	expect(parseActivity({ name: "Custom Status", type: 4 })).toBeNull();
});

test("empty activities clears presence", () => {
	expect(parsePresenceUpdate({ activities: [] })).toEqual([]);
});

test("keeps several gateway activities from one update", () => {
	const activities = parsePresenceUpdate({
		activities: [
			{ name: "Rocket League", type: 0 },
			{ name: "Spotify", type: 2, details: "Song" }
		]
	}, 9);

	expect(activities).toHaveLength(2);
	expect(activities?.[1]?.name).toBe("Spotify");
	expect(activities?.[1]?.type).toBe(2);
});

test("available session actions require game secrets and respect party capacity", () => {
	const game = { name: "Game", type: 0, created_at: 1, application_id: "123" };
	const secrets = { join: "j", spectate: "s" };

	expect(sessionActions(game)).toEqual([]);
	expect(sessionActions({ ...game, secrets: { match: "m" } })).toEqual([]);
	expect(sessionActions({ ...game, secrets, application_id: "0" })).toEqual([]);
	expect(sessionActions({ ...game, secrets })).toEqual(["join", "ask", "spectate"]);
	expect(sessionActions({ ...game, secrets, party: { privacy: 0 } })).toEqual(["ask", "spectate"]);
	expect(sessionActions({ ...game, secrets, party: { size: [2, 2] } })).toEqual(["spectate"]);
	expect(parseActivity({ ...game, sessionActions: ["join"] })?.sessionActions).toBeUndefined();
});
