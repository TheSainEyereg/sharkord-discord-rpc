import { $ } from "bun";
import { lstat, mkdir, readlink, symlink } from "node:fs/promises";
import { resolve } from "node:path";

process.chdir(resolve(import.meta.dir, ".."));

const repositories = [
	["sharkord", "0ab00eb30cfe7087b6c63fd7f96773974acac931"],
	["plugin-builder", "d89aff8b0865994e17f13f056e80c81733c49f44"]
] as const;

const exists = async (path: string) => {
	try {
		await lstat(path);

		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return false;

		throw error;
	}
};

await mkdir(".repos", { recursive: true });

for (const [name, commit] of repositories) {
	const directory = `.repos/${name}`;

	if (!(await exists(directory)))
		await $`git clone --depth 1 --revision=${commit} https://github.com/Sharkord/${name}.git ${directory}`;

	const currentCommit = (await $`git -C ${directory} rev-parse HEAD`.text()).trim();

	if (currentCommit !== commit)
		throw new Error(`${directory} must be at ${commit}; found ${currentCommit}`);
}

await $`bun install --frozen-lockfile --ignore-scripts --filter '@sharkord/plugin-sdk' --filter '@sharkord/shared' --filter '@sharkord/ui'`.cwd(".repos/sharkord");
await $`bun install --frozen-lockfile`.cwd(".repos/plugin-builder");
await $`bun install --frozen-lockfile`;

await mkdir("node_modules/@sharkord", { recursive: true });

for (const name of ["plugin-sdk", "ui"] as const) {
	const link = `node_modules/@sharkord/${name}`;
	const target = `../../.repos/sharkord/packages/${name}`;

	if (!(await exists(link)))
		await symlink(target, link);
	else if (await readlink(link) !== target)
		throw new Error(`${link} already points to a different package`);
}

console.log("Ready: bun run check && bun run build");
