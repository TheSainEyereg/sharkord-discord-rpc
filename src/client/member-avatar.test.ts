import { expect, test } from "bun:test";
import { avatarUrl, initials } from "./member-avatar";

test("member avatars preserve file names and signed access parameters", () => {
	expect(avatarUrl(null)).toBeUndefined();
	expect(avatarUrl({ name: "test #1.png" })).toEndWith("/public/test%20%231.png");
	expect(avatarUrl({ name: "a.png", _accessToken: "a+b", _accessTokenExpiresAt: 123 }))
		.toEndWith("/public/a.png?accessToken=a%2Bb&expires=123");
});

test("avatar fallback uses initials from the first two words", () => {
	expect(initials("alice")).toBe("A");
	expect(initials("Alice  Bob Smith")).toBe("AB");
});
