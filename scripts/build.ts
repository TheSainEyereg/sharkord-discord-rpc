import { createHash } from "node:crypto";
import { join } from "node:path";

const builderRoot = "../.repos/plugin-builder/src";
const { build } = await import(`${builderRoot}/actions/build.ts`);
const { installPlugin } = await import(`${builderRoot}/helpers/install-plugin.ts`);
const marker = "SHARKORD_RPC_CLIENT_REVISION_PLACEHOLDER";

const { outDir } = await build({
	async onAfterBundle({ outDir }: { outDir: string }) {
		const client = Bun.file(join(outDir, "client/index.js"));
		const server = Bun.file(join(outDir, "server/index.js"));
		const [clientBundle, serverBundle] = await Promise.all([client.text(), server.text()]);

		if (!clientBundle.includes(marker) || !serverBundle.includes(marker))
			throw new Error("Missing client revision marker in the plugin bundles");

		const revision = createHash("sha256").update(clientBundle).digest("hex");

		await Promise.all([
			Bun.write(client, clientBundle.replaceAll(marker, revision)),
			Bun.write(server, serverBundle.replaceAll(marker, revision))
		]);
	}
});

const pluginsPath = process.env.SHARKORD_PLUGINS_PATH;

if (pluginsPath) {
	const target = await installPlugin(outDir, pluginsPath);

	console.log(`Installed into ${target}`);
}
