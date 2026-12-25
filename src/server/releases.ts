import { githubUrl, repository } from "../releases";

type Release = { tag_name: string; draft: boolean; prerelease: boolean };

const cacheDuration = 10 * 60_000;
let cached: { downloadUrl: string | null; expiresAt: number } | undefined;
let pending: Promise<string | null> | undefined;

async function fetchReleaseLink() {
	try {
		const response = await fetch(`https://api.github.com/repos/${repository}/releases?per_page=100`, {
			signal: AbortSignal.timeout(5000)
		});

		if (response.ok) {
			const releases: Release[] = await response.json();

			const latest = releases.find((release) =>
				!release.draft && !release.prerelease && /^helper-\d+\.\d+\.\d+$/.test(release.tag_name));

			if (latest)
				return `${githubUrl}/releases/tag/${latest.tag_name}`;
		}
	} catch {
		// The client already has the fallback releases page.
	}

	return null;
}

export async function releaseLinks() {
	if (cached && Date.now() < cached.expiresAt)
		return { downloadUrl: cached.downloadUrl };

	pending ??= fetchReleaseLink().then((downloadUrl) => {
		cached = { downloadUrl, expiresAt: Date.now() + cacheDuration };

		return downloadUrl;
	}).finally(() => {
		pending = undefined;
	});

	return { downloadUrl: await pending };
}
