import type { AvatarFile } from "@sharkord/plugin-sdk/client";

export function avatarUrl(file?: AvatarFile | null) {
	if (!file)
		return;

	const url = new URL(`/public/${encodeURIComponent(file.name)}`, import.meta.url);

	if (file._accessToken) {
		url.searchParams.set("accessToken", file._accessToken);

		if (file._accessTokenExpiresAt)
			url.searchParams.set("expires", String(file._accessTokenExpiresAt));
	}

	return url.href;
}

export function initials(name: string) {
	return name.trim().split(/\s+/, 2).map((part) =>
		Array.from(part)[0]).join("").toUpperCase();
}
