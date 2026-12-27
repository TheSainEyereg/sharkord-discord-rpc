import { expect, test } from "bun:test";
import { formatBuild, matchesServerBuild } from "./client-build";

test("Connected requires a known matching version and full revision", () => {
	const server = { version: "0.1.1", revision: "a".repeat(64) };

	expect(matchesServerBuild(undefined, server)).toBe(false);
	expect(matchesServerBuild({ version: server.version }, server)).toBe(false);
	expect(matchesServerBuild({ ...server, version: "0.1.2" }, server)).toBe(false);
	expect(matchesServerBuild({ ...server, revision: `${"a".repeat(63)}b` }, server)).toBe(false);
	expect(matchesServerBuild(server, server)).toBe(true);
});

test("Connected shows short revisions for both client and server builds", () => {
	expect(formatBuild({ version: "0.2.0", revision: "123456789abcdef" })).toBe("0.2.0 (123456789)");
	expect(formatBuild({ version: "0.2.0" })).toBe("0.2.0 (unknown)");
	expect(formatBuild()).toBe("Unknown");
});
