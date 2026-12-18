import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactElement, ReactNode, SelectHTMLAttributes } from "react";
import { type ButtonSize, type ButtonVariant, type SelectOption, type TagVariant, type ThemeMode } from "./types.js";
export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-selected"> {
    variant?: ButtonVariant;
    size?: ButtonSize;
    iconOnly?: boolean;
    pressed?: boolean;
    selected?: boolean;
}
export declare function Button(props: ButtonProps): ReactElement;
export interface TagProps {
    variant?: TagVariant;
    className?: string;
    children: ReactNode;
}
export declare function Tag(props: TagProps): ReactElement;
export interface KeycapProps {
    cell?: boolean;
    className?: string;
    children: ReactNode;
}
export declare function Keycap(props: KeycapProps): ReactElement;
export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
    compact?: boolean;
    mono?: boolean;
    invalid?: boolean;
}
export declare function Input(props: InputProps): ReactElement;
export interface TextFieldProps extends InputProps {
    id: string;
    label: string;
    hint?: string;
    error?: string;
}
export declare function TextField(props: TextFieldProps): ReactElement;
export interface SearchFieldProps {
    id: string;
    label?: string;
    value: string;
    placeholder?: string;
    disabled?: boolean;
    onChange: (value: string) => void;
    onClear?: () => void;
}
export declare function SearchField(props: SearchFieldProps): ReactElement;
export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
    id: string;
    label: string;
    options: Array<SelectOption>;
    compact?: boolean;
}
export declare function Select(props: SelectProps): ReactElement;
export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
    label: string;
}
export declare function Checkbox(props: CheckboxProps): ReactElement;
export interface RadioProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
    label: string;
}
export declare function Radio(props: RadioProps): ReactElement;
export interface SwitchProps {
    id?: string;
    label: string;
    checked: boolean;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
}
export declare function Switch(props: SwitchProps): ReactElement;
export interface SliderProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
    id: string;
    label: string;
    readout?: string;
}
export declare function Slider(props: SliderProps): ReactElement;
export interface ThemeToggleProps {
    mode?: ThemeMode;
    onChange?: (mode: ThemeMode) => void;
    className?: string;
}
export declare function ThemeToggle(props: ThemeToggleProps): ReactElement;
