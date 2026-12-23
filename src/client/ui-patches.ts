import { useEffect, useState } from "react";

function createPanelTargets() {
	const status = document.createElement("span");
	const logo = document.createElement("span");

	status.className = "rpc-own-status min-w-0 truncate text-xs text-muted-foreground";
	logo.className = "rpc-own-logo grid shrink-0";

	return { status, logo };
}

// Only mounted while the user has an activity and allows layout patches.
export function usePanelPatch(anchor: HTMLElement) {
	const [targets] = useState(createPanelTargets);

	useEffect(() => {
		const row = anchor.parentElement;

		if (!row)
			return;

		const { status, logo } = targets;

		function attach() {
			const panel = row?.querySelector(":scope > [data-slot='popover-trigger']");
			const statusRow = panel?.querySelector(":scope > .flex-col > div");

			if (!panel || !statusRow)
				return;

			if (status.parentElement !== statusRow)
				statusRow.appendChild(status);

			if (logo.parentElement !== panel)
				panel.appendChild(logo);
		}

		attach();

		const observer = new MutationObserver(attach);

		observer.observe(row, { childList: true, subtree: true });

		return () => {
			observer.disconnect();
			status.remove();
			logo.remove();
		};
	}, [anchor, targets]);

	return targets;
}
