import { afterEach, expect, test } from "bun:test";
import { assetUrl, clearArtwork, loadArtwork, setArtworkProxy } from "./artwork";
import { hintLines, memberOffline, partyHint, shortLabel, snapshot, timeLabel, updatePresence } from "./display";

afterEach(clearArtwork);

const game = { name: "Chess", type: 0, created_at: 1, state: "Final", details: "Blitz" };

test("short labels use the activity type and requested display field", () => {
	expect(shortLabel(game)).toBe("Playing Chess");
	expect(shortLabel({ ...game, type: 2, status_display_type: 1 })).toBe("Listening to Final");
	expect(shortLabel({ ...game, type: 3, status_display_type: 2 })).toBe("Watching Blitz");
	expect(shortLabel({ ...game, type: 5, status_display_type: 0 })).toBe("Competing in Chess");
	expect(shortLabel({ ...game, state: " ", status_display_type: 1 })).toBe("Playing Chess");
	expect(shortLabel({ ...game, details: undefined, status_display_type: 2 })).toBe("Playing Chess");
});

test("short labels use the proxied application name when the server sent the application id", async () => {
	const activity = { application_id: "123", name: "123", type: 0, created_at: 1 };

	setArtworkProxy(async () =>
		Response.json({ name: "Chess", icon: "0123456789abcdef0123456789abcdef" }));
	await loadArtwork(activity, () => {});
	expect(shortLabel(activity)).toBe("Playing Chess");
});

test("offline and missing members hide activity, idle and online keep it", () => {
	expect(memberOffline(7, [{ id: 7, status: "offline" }])).toBe(true);
	expect(memberOffline(7, [])).toBe(true);
	expect(memberOffline(7, [{ id: 7 }])).toBe(true);
	expect(memberOffline(7, [{ id: 7, status: "idle" }])).toBe(false);
	expect(memberOffline(7, [{ id: 7, status: "online" }])).toBe(false);
});

test("the UI snapshot strips secrets from every owner activity before rendering", () => {
	const secrets = { join: "private", spectate: "hidden", match: "secret" };
	const owner = { ...game, secrets };

	updatePresence({ userId: 7, activities: [owner, owner] });
	expect(snapshot.get(7)).toStrictEqual([game, game]);
	expect(owner.secrets).toEqual(secrets);

	updatePresence({ userId: 7, activities: [] });
	expect(snapshot.has(7)).toBe(false);
});

test("assets use HTTPS, Discord media proxy or application CDN", () => {
	expect(assetUrl("1", "https://example.com/a")).toBe("https://example.com/a");
	expect(assetUrl(undefined, "mp:external/a")).toBe("https://media.discordapp.net/external/a");
	expect(assetUrl("1", "2")).toBe("https://cdn.discordapp.com/app-assets/1/2.png");
	expect(assetUrl(undefined, "2")).toBeUndefined();
});

test("timers prefer remaining time and stop at zero", () => {
	expect(timeLabel({ start: 1000 }, 3_662_000)).toBe("1:01:01 elapsed");
	expect(timeLabel({ start: 1000, end: 63_000 }, 2000)).toBe("01:01 remaining");
	expect(timeLabel({ end: 1000 }, 2000)).toBe("00:00 remaining");
});

test("hover shows details and party without repeating the game or status", () => {
	expect(hintLines({ ...game, party: { size: [2, 5] } })).toEqual(["Blitz", "Final (2 of 5)"]);
	expect(hintLines({ ...game, details: "Chess", state: "Chess" })).toEqual([]);
	expect(hintLines({ ...game, state: "Blitz" })).toEqual(["Blitz"]);
	expect(hintLines({ ...game, state: undefined, party: { size: [1, 3] } })).toEqual(["Blitz", "(1 of 3)"]);
});

test("party tooltips describe available spots", () => {
	expect(partyHint(game)).toBe("");
	expect(partyHint({ ...game, party: { size: [2, 5] } })).toBe("3 open spots");
	expect(partyHint({ ...game, party: { size: [4, 5] } })).toBe("1 open spot");
	expect(partyHint({ ...game, party: { size: [5, 5] } })).toBe("Party full");
});
