export function onLoad(ctx: {
	ui: { enable(): void };
	logger: { log(message: string): void };
}) {
	ctx.ui.enable();
	ctx.logger.log("Rich Presence plugin loaded");
}
