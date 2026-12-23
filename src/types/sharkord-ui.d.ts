import type {
	ButtonHTMLAttributes,
	InputHTMLAttributes,
	LabelHTMLAttributes,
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

type TSwitchProps = {
	checked?: boolean;
	onCheckedChange?: (checked: boolean) => void;
	disabled?: boolean;
	className?: string;
};

type TSettingsSectionProps = {
	title: ReactNode;
	description?: string;
	children?: ReactNode;
	className?: string;
};

declare const Button: (props: TButtonProps) => ReactNode;
declare const Group: (props: TGroupProps) => ReactNode;
declare const Input: (props: InputHTMLAttributes<HTMLInputElement>) => ReactNode;
declare const Label: (props: LabelHTMLAttributes<HTMLLabelElement>) => ReactNode;
declare const SettingsSection: (props: TSettingsSectionProps) => ReactNode;
declare const Switch: (props: TSwitchProps) => ReactNode;

export {
	Button,
	Group,
	Input,
	Label,
	SettingsSection,
	Switch
};
