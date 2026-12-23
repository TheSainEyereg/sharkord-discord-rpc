import type {
	ButtonHTMLAttributes,
	InputHTMLAttributes,
	ReactNode
} from "react";

type TButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
	asChild?: boolean;
	variant?: "default" | "outline" | "secondary" | "ghost" | "danger" | "link";
};

type TGroupProps = {
	label: string;
	children?: ReactNode;
	description?: string;
	className?: string;
};

declare const Button: (props: TButtonProps) => ReactNode;
declare const Group: (props: TGroupProps) => ReactNode;
declare const Input: (props: InputHTMLAttributes<HTMLInputElement>) => ReactNode;

export {
	Button,
	Group,
	Input
};
