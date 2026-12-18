import { type ReactElement, type ReactNode } from "react";
import { type DataPlateField, type TabDefinition } from "./types.js";
export interface DataPlateProps {
    title: string;
    eyebrow?: string;
    code?: string;
    fields: Array<DataPlateField>;
    hazard?: boolean;
    footer?: ReactNode;
    className?: string;
}
export declare function DataPlate(props: DataPlateProps): ReactElement;
export interface PanelProps {
    title?: string;
    eyebrow?: string;
    actions?: ReactNode;
    footer?: ReactNode;
    sunken?: boolean;
    className?: string;
    children: ReactNode;
}
export declare function Panel(props: PanelProps): ReactElement;
export interface ToolbarProps {
    label: string;
    className?: string;
    children: ReactNode;
}
export declare function Toolbar(props: ToolbarProps): ReactElement;
export interface TabsProps {
    idPrefix: string;
    label: string;
    tabs: Array<TabDefinition>;
    activeId: string;
    onChange: (id: string) => void;
    className?: string;
}
export declare function Tabs(props: TabsProps): ReactElement;
export interface DialogProps {
    id: string;
    open: boolean;
    title: string;
    onClose: () => void;
    footer?: ReactNode;
    children: ReactNode;
}
export declare function Dialog(props: DialogProps): ReactElement;
export interface ListProps {
    label: string;
    className?: string;
    children: ReactNode;
}
export declare function List(props: ListProps): ReactElement;
export interface ListItemProps {
    title: string;
    subtitle?: string;
    meta?: ReactNode;
    selected?: boolean;
    disabled?: boolean;
    tabIndex?: number;
    onSelect?: () => void;
    className?: string;
}
export declare function ListItem(props: ListItemProps): ReactElement;
