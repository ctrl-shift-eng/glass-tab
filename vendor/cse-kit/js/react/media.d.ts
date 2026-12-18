import type { ReactElement, ReactNode } from "react";
import { type LogoTheme, type LogoVariant, type MeterZone } from "./types.js";
export interface MeterProps {
    label: string;
    value: number;
    max?: number;
    readout?: string;
    zone?: MeterZone;
    className?: string;
}
export declare function Meter(props: MeterProps): ReactElement;
export interface TransportProps {
    playing: boolean;
    looping: boolean;
    position: string;
    tempo: string;
    onPlayPause: () => void;
    onStop: () => void;
    onLoopToggle: () => void;
    className?: string;
}
export declare function Transport(props: TransportProps): ReactElement;
export interface LogoProps {
    variant?: LogoVariant;
    theme?: LogoTheme;
    size?: number;
    assetBase?: string;
    alt?: string;
    className?: string;
}
export declare function Logo(props: LogoProps): ReactElement;
export interface StateProps {
    title: string;
    description: string;
    action?: ReactNode;
    className?: string;
}
export declare function EmptyState(props: StateProps): ReactElement;
export declare function LoadingState(props: StateProps): ReactElement;
export declare function ErrorState(props: StateProps): ReactElement;
