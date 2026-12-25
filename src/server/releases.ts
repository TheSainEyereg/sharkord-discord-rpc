const repository = "TheSainEyereg/sharkord-discord-rpc";

export const githubUrl = `https://github.com/${repository}`;
export const helperReleases = `${githubUrl}/releases?q=helper`;

type Release = { tag_name: string; draft: boolean; prerelease: boolean };

const cacheDuration = 10 * 60_000;
let cached: { downloadUrl: string; expiresAt: number } | undefined;
let pending: Promise<string> | undefined;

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
		// Use the releases page if the GitHub API is unavailable.
	}

	return helperReleases;
}

export async function releaseLinks() {
	if (cached && Date.now() < cached.expiresAt)
		return { githubUrl, downloadUrl: cached.downloadUrl };

	pending ??= fetchReleaseLink().then((downloadUrl) => {
		cached = { downloadUrl, expiresAt: Date.now() + cacheDuration };

		return downloadUrl;
	}).finally(() => {
		pending = undefined;
	});

	return { githubUrl, downloadUrl: await pending };
}
