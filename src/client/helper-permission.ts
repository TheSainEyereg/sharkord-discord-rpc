export type HelperAccess = PermissionState | "checking" | "unsupported";

export function needsPermission(access: HelperAccess) {
	return access === "prompt" || access === "denied";
}

async function queryHelperPermission(permissions?: Permissions) {
	if (!permissions?.query)
		return;

	for (const name of ["loopback-network", "local-network-access"])
		try {
			return await permissions.query({ name: name as PermissionName });
		} catch (error) {
			if (!(error instanceof TypeError))
				return;
		}
}

export function watchHelperAccess(onChange: (access: HelperAccess) => void, page = window) {
	if ("sharkordDesktop" in page) {
		onChange("granted");

		return;
	}

	let current: PermissionStatus | undefined;
	let stopped = false;

	function update() {
		onChange(current?.state ?? "unsupported");
	}

	async function check() {
		const status = await queryHelperPermission(page.navigator.permissions);

		if (stopped)
			return;

		current?.removeEventListener("change", update);
		current = status;
		current?.addEventListener("change", update);
		update();
	}

	void check();
	page.addEventListener("focus", check);

	return () => {
		stopped = true;
		page.removeEventListener("focus", check);
		current?.removeEventListener("change", update);
	};
}
