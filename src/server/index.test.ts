import { expect, test } from "bun:test";
import { onLoad } from "./index";

test("loading the plugin enables its client bundle", () => {
	let enabled = false;
	const messages: string[] = [];

	onLoad({
		ui: {
			enable() {
				enabled = true;
			}
		},
		logger: {
			log(message) {
				messages.push(message);
			}
		}
	});

	expect(enabled).toBe(true);
	expect(messages).toEqual(["Rich Presence plugin loaded"]);
});
