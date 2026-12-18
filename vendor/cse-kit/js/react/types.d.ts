import type { ReactNode } from "react";
export type ButtonVariant = "secondary" | "primary" | "ghost" | "signal";
export type ButtonSize = "sm" | "md" | "lg";
export type TagVariant = "default" | "accent" | "highlight" | "signal" | "outline";
export type ThemeMode = "system" | "light" | "dark";
export type LogoVariant = "mark" | "micro" | "horizontal" | "stacked" | "compact";
export type LogoTheme = "auto" | "light" | "dark" | "mono-charcoal" | "mono-ivory";
export type MeterZone = "nominal" | "hot" | "clip";
export interface DataPlateField {
    label: string;
    value: string;
}
export interface SelectOption {
    value: string;
    label: string;
    disabled?: boolean;
}
export interface TabDefinition {
    id: string;
    label: string;
    disabled?: boolean;
    content: ReactNode;
}
export declare function joinClassNames(parts: Array<string | false | null | undefined>): string;
