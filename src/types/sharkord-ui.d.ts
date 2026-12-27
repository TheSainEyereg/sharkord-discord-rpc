import type {
	ButtonHTMLAttributes,
	ComponentType,
	InputHTMLAttributes,
	LabelHTMLAttributes,
	ReactElement,
	ReactNode
} from "react";

type TButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
	asChild?: boolean;
	size?: "icon" | "sm";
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

declare const Popover: (props: { children: ReactNode }) => ReactNode;
declare const PopoverTrigger: (props: { children: ReactElement; asChild: boolean }) => ReactNode;
declare const PopoverContent: (props: { children: ReactNode; side: "top" }) => ReactNode;
declare const TooltipRoot: (props: { children: ReactNode; delayDuration: number; disableHoverableContent: boolean }) => ReactNode;
declare const TooltipTrigger: (props: { children: ReactElement; asChild: boolean }) => ReactNode;
declare const TooltipContent: (props: { children: ReactNode; className: string; sideOffset: number }) => ReactNode;
declare const Tooltip: (props: { children: ReactElement; content: ReactNode }) => ReactNode;

declare const IconButton: (props: TButtonProps & { icon: ComponentType; size: "sm" }) => ReactNode;

declare const Button: (props: TButtonProps) => ReactNode;

type TCardProps = { children: ReactNode; className?: string };

declare const AlertDot: (props: { label: string; className?: string }) => ReactNode;
declare const Avatar: (props: TCardProps) => ReactNode;
declare const AvatarFallback: (props: TCardProps) => ReactNode;
declare const AvatarImage: (props: { src: string; alt: string }) => ReactNode;
declare const Card: (props: TCardProps) => ReactNode;
declare const CardTitle: (props: TCardProps) => ReactNode;
declare const Group: (props: TGroupProps) => ReactNode;
declare const Input: (props: InputHTMLAttributes<HTMLInputElement>) => ReactNode;
declare const Label: (props: LabelHTMLAttributes<HTMLLabelElement>) => ReactNode;
declare const SettingsSection: (props: TSettingsSectionProps) => ReactNode;
declare const Switch: (props: TSwitchProps) => ReactNode;

export {
	AlertDot,
	Avatar,
	AvatarFallback,
	AvatarImage,
	Button,
	Card,
	CardTitle,
	Group,
	IconButton,
	Input,
	Label,
	Popover,
	PopoverTrigger,
	PopoverContent,
	SettingsSection,
	Switch,
	Tooltip,
	TooltipContent,
	TooltipRoot,
	TooltipTrigger
};
