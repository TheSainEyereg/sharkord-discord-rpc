declare module "react-dom" {
	export function createPortal(children: import("react").ReactNode, container: Element, key?: string): import("react").ReactPortal;
}

declare module "*.css" {
	const css: string;

	export default css;
}
