import { debug, DebugSession, LogLevel, ProviderResult, ThemeIcon, TreeItem, TreeItemCollapsibleState, window } from "vscode";

import { errorMessage } from "src/utilities/format";

import { logMessage } from "../logger";

import { DebugEventSource, DebugTreeProvider, uniqueId } from "./tree-utils";

export interface SourceLocation {
    file: string;
    line: number;
    type?: string;
}

export interface LayeredImageComponent {
    name: string;
    type?: string;
    file?: string;
    group?: string;
    attribute?: string;
}

export interface LayeredImageBasic {
    name: string;
    attributeCount: number;
    groupCount: number;
}

export interface LayeredImageAttribute {
    name: string;
    group: string | null;
    isActive: boolean;
    isDefault: boolean;
}

export interface ShownLayeredImage {
    tag: string;
    layer: string;
    baseName: string;
    fullName: string;
    activeAttributes: string[];
}

export type PositionValue = number | { absolute?: number; relative?: number };

export interface SceneState {
    images: {
        tag: string;
        layer: string;
        attributes: string[];
        position?: { xpos?: PositionValue; ypos?: PositionValue };
        file?: string;
        isLayered?: boolean;
        components?: LayeredImageComponent[];
        definition?: SourceLocation;
    }[];
    screens: {
        name: string;
        type: string;
        layer?: string;
        definition?: SourceLocation;
    }[];
    audio: { [channel: string]: string };
    currentLabel: string | null;
    currentFile?: string | null;
    currentLine: number;
}

function formatPositionValue(value: PositionValue | undefined): string | null {
    if (typeof value === "number" && Number.isFinite(value)) return value.toFixed(2);
    if (!value || typeof value !== "object") return null;
    const abs = typeof value.absolute === "number" && Number.isFinite(value.absolute) ? value.absolute : 0;
    const rel = typeof value.relative === "number" && Number.isFinite(value.relative) ? value.relative : 0;
    const absText = Number.isInteger(abs) ? `${abs}px` : `${abs.toFixed(1)}px`;
    if (rel === 0) return absText;
    if (abs === 0) return rel.toFixed(2);
    return `${rel.toFixed(2)}${abs >= 0 ? "+" : ""}${absText}`;
}

function formatPosition(position?: { xpos?: PositionValue; ypos?: PositionValue }): string {
    if (!position) return "";
    const x = formatPositionValue(position.xpos);
    const y = formatPositionValue(position.ypos);
    if (x !== null && y !== null) return `(${x}, ${y})`;
    if (x !== null) return `x=${x}`;
    if (y !== null) return `y=${y}`;
    return "";
}

export type SceneInspectorItemType = "category" | "image" | "layeredImage" | "group" | "attribute" | "screen" | "audio" | "location" | "info";

export interface SceneInspectorItemOptions {
    id?: string | undefined;
    detail?: string | undefined;
    children?: SceneInspectorItem[] | undefined;
    filePath?: string | undefined;
    definitionLocation?: SourceLocation | undefined;
    imageInfo?: LayeredImageBasic | undefined;
    shownLayered?: ShownLayeredImage | undefined;
    attribute?: LayeredImageAttribute | undefined;
    imageTag?: string | undefined;
    showStatementName?: string | undefined;
    icon?: string | undefined;
    contextValue?: string | undefined;
}

export class SceneInspectorItem extends TreeItem {
    readonly itemType: SceneInspectorItemType;
    readonly detail: string | undefined;
    readonly children: SceneInspectorItem[] | undefined;
    readonly filePath: string | undefined;
    readonly definitionLocation: SourceLocation | undefined;
    readonly imageInfo: LayeredImageBasic | undefined;
    readonly shownLayered: ShownLayeredImage | undefined;
    readonly attribute: LayeredImageAttribute | undefined;
    readonly imageTag: string | undefined;
    readonly showStatementName: string | undefined;

    constructor(label: string, collapsibleState: TreeItemCollapsibleState, itemType: SceneInspectorItemType, options?: SceneInspectorItemOptions) {
        super(label, collapsibleState);
        const {
            detail,
            children,
            filePath,
            definitionLocation,
            imageInfo,
            shownLayered,
            attribute,
            imageTag,
            showStatementName,
            icon,
            id,
            contextValue,
        } = options ?? {};
        this.itemType = itemType;
        this.detail = detail;
        this.children = children;
        this.filePath = filePath;
        this.definitionLocation = definitionLocation;
        this.imageInfo = imageInfo;
        this.shownLayered = shownLayered;
        this.attribute = attribute;
        this.imageTag = imageTag;
        this.showStatementName = showStatementName;
        if (id !== undefined) this.id = id;

        switch (itemType) {
            case "category":
                this.iconPath = new ThemeIcon(icon ?? "folder");
                if (detail) this.description = detail;
                break;
            case "group":
                this.iconPath = new ThemeIcon(icon ?? "symbol-folder");
                if (detail) this.description = detail;
                break;
            case "layeredImage":
                this.iconPath = new ThemeIcon(icon ?? "layers");
                if (detail) this.description = detail;
                this.contextValue = contextValue ?? "layeredImage";
                break;
            case "attribute":
                this.iconPath = new ThemeIcon(icon ?? (attribute?.isActive ? "check" : "circle-outline"));
                if (detail) this.description = detail;
                this.contextValue = contextValue ?? (attribute?.isActive ? "activeAttribute" : "inactiveAttribute");
                break;
            case "image":
            case "screen": {
                this.iconPath = new ThemeIcon(icon ?? (itemType === "screen" ? "browser" : "file-media"));
                if (detail) this.description = detail;

                const contextParts: string[] = [itemType];
                if (shownLayered) contextParts.push("shownLayered");
                if (showStatementName) contextParts.push("hasShowName");
                if (definitionLocation) contextParts.push("hasDefinition");
                if (filePath) contextParts.push("hasResource");
                this.contextValue = contextValue ?? contextParts.join(",");

                if (definitionLocation) {
                    this.command = {
                        command: "renpy.sceneInspector.goToDefinition",
                        title: "Go to Definition",
                        arguments: [definitionLocation.file, definitionLocation.line],
                    };
                } else if (filePath) {
                    this.command = {
                        command: "renpy.sceneInspector.openFile",
                        title: "Open Resource File",
                        arguments: [filePath],
                    };
                }

                this.tooltip = this.buildTooltip();
                break;
            }
            case "audio":
                this.iconPath = new ThemeIcon("unmute");
                if (detail) this.description = detail;
                break;
            case "location":
                this.iconPath = new ThemeIcon("location");
                if (detail) this.description = detail;
                break;
            case "info":
                this.iconPath = new ThemeIcon(icon ?? "info");
                if (detail) this.description = detail;
                break;
        }
    }

    private buildTooltip(): string {
        const lines: string[] = [];
        if (this.definitionLocation) lines.push(`Definition: ${this.definitionLocation.file}:${this.definitionLocation.line}`);
        if (this.filePath) lines.push(`Resource: ${this.filePath}`);
        if (lines.length > 0) lines.push("", "Right-click for options");
        return lines.join("\n") || this.label?.toString() || "";
    }
}

/** TreeView data provider for the Scene Inspector panel, including live layered image controls. */
export class SceneInspectorProvider extends DebugTreeProvider<SceneInspectorItem> {
    private sceneState: SceneState | null = null;
    private sceneError: string | null = null;
    private layeredImages: LayeredImageBasic[] = [];
    private shownLayeredImages: ShownLayeredImage[] = [];
    private detailsCache = new Map<string, LayeredImageAttribute[]>();

    constructor(
        getActiveSession: () => DebugSession | undefined = () => debug.activeDebugSession,
        events: Pick<DebugEventSource, "onDidStartDebugSession" | "onDidChangeActiveDebugSession" | "onDidTerminateDebugSession"> = debug
    ) {
        super(getActiveSession, events);
    }

    protected resetData(): void {
        this.sceneState = null;
        this.sceneError = null;
        this.layeredImages = [];
        this.shownLayeredImages = [];
        this.detailsCache.clear();
    }

    async refresh(force = false): Promise<void> {
        const session = this.ensureSession();
        if (!session) return;
        if (force) this.detailsCache.clear();

        const [sceneResult, allLayeredResult, shownLayeredResult] = await Promise.allSettled([
            session.customRequest("getSceneState"),
            session.customRequest("getLayeredImages"),
            session.customRequest("getShownLayeredImages"),
        ]);
        if (session !== this.activeSession) return;

        if (sceneResult.status === "fulfilled") {
            this.sceneState = sceneResult.value as SceneState;
            this.sceneError = null;
        } else {
            const message = errorMessage(sceneResult.reason);
            if (message !== this.sceneError) logMessage(LogLevel.Debug, `[Scene Inspector] getSceneState failed: ${message}`);
            this.sceneError = message;
        }

        this.layeredImages =
            allLayeredResult.status === "fulfilled" && Array.isArray(allLayeredResult.value?.images)
                ? (allLayeredResult.value.images as LayeredImageBasic[])
                : [];
        this.shownLayeredImages =
            shownLayeredResult.status === "fulfilled" && Array.isArray(shownLayeredResult.value?.images)
                ? (shownLayeredResult.value.images as ShownLayeredImage[])
                : [];

        if (
            this.commitSnapshot(
                {
                    active: true,
                    state: this.sceneState,
                    error: this.sceneError,
                    layeredImages: this.layeredImages,
                    shownLayeredImages: this.shownLayeredImages,
                },
                force
            )
        ) {
            this.detailsCache.clear();
        }
    }

    async toggleAttribute(imageTag: string, attribute: string, enabled: boolean): Promise<void> {
        if (!this.activeSession) return;
        try {
            await this.activeSession.customRequest("setLayeredImageAttribute", {
                imageTag,
                attribute,
                enabled,
            });
            await this.refresh(true);
        } catch (error) {
            window.showErrorMessage(`Failed to toggle attribute: ${error}`);
        }
    }

    async previewLayeredImage(imageName: string): Promise<void> {
        if (!this.activeSession) return;
        try {
            const details = await this.activeSession.customRequest("getLayeredImageDetails", { imageName });
            if (!details || !Array.isArray(details.attributes)) {
                window.showWarningMessage("No attributes found for this image");
                return;
            }
            const attrItems = (details.attributes as LayeredImageAttribute[]).map((a) => ({
                label: a.name,
                description: a.group || "",
                picked: a.isDefault,
            }));
            const selected = await window.showQuickPick(attrItems, {
                canPickMany: true,
                placeHolder: "Select attributes to preview",
            });
            if (!selected) return;

            await this.activeSession.customRequest("previewLayeredImage", {
                imageName,
                attributes: selected.map((s) => s.label),
            });
            await this.refresh(true);
        } catch (error) {
            window.showErrorMessage(`Failed to preview image: ${error}`);
        }
    }

    getChildren(element?: SceneInspectorItem): ProviderResult<SceneInspectorItem[]> {
        if (!this.sceneState) {
            if (!this.activeSession) {
                return [new SceneInspectorItem("No active debug session", TreeItemCollapsibleState.None, "info", { id: "sceneInspector:noSession" })];
            }
            if (this.sceneError) {
                return [
                    new SceneInspectorItem(this.sceneError, TreeItemCollapsibleState.None, "info", {
                        id: "sceneInspector:error",
                        icon: "warning",
                    }),
                ];
            }
            return [new SceneInspectorItem("Loading...", TreeItemCollapsibleState.None, "info", { id: "sceneInspector:loading" })];
        }

        if (!element) {
            const items: SceneInspectorItem[] = [];
            if (this.sceneError) {
                items.push(
                    new SceneInspectorItem(this.sceneError, TreeItemCollapsibleState.None, "info", {
                        id: "sceneInspector:error",
                        icon: "warning",
                    })
                );
            }
            if (this.sceneState.currentLabel) {
                items.push(
                    new SceneInspectorItem(this.sceneState.currentLabel, TreeItemCollapsibleState.None, "location", {
                        id: "sceneInspector:location",
                        detail: `Line ${this.sceneState.currentLine}`,
                    })
                );
            }

            const images = Array.isArray(this.sceneState.images) ? this.sceneState.images : [];
            const imageCount = images.length;
            items.push(
                new SceneInspectorItem(
                    `Images (${imageCount})`,
                    imageCount > 0 ? TreeItemCollapsibleState.Expanded : TreeItemCollapsibleState.None,
                    "category",
                    { id: "sceneInspector:images", children: imageCount > 0 ? this.getImageItems() : undefined }
                )
            );

            const screenCount = Array.isArray(this.sceneState.screens) ? this.sceneState.screens.length : 0;
            items.push(
                new SceneInspectorItem(
                    `Screens (${screenCount})`,
                    screenCount > 0 ? TreeItemCollapsibleState.Expanded : TreeItemCollapsibleState.None,
                    "category",
                    { id: "sceneInspector:screens", children: screenCount > 0 ? this.getScreenItems() : undefined }
                )
            );

            const audio = this.sceneState.audio && typeof this.sceneState.audio === "object" ? this.sceneState.audio : {};
            const audioChannels = Object.keys(audio).filter((ch) => audio[ch]);
            items.push(
                new SceneInspectorItem(
                    `Audio (${audioChannels.length})`,
                    audioChannels.length > 0 ? TreeItemCollapsibleState.Expanded : TreeItemCollapsibleState.None,
                    "category",
                    { id: "sceneInspector:audio", children: audioChannels.length > 0 ? this.getAudioItems() : undefined }
                )
            );

            if (this.layeredImages.length > 0) {
                items.push(
                    new SceneInspectorItem(`Layered Images (${this.layeredImages.length})`, TreeItemCollapsibleState.Collapsed, "category", {
                        id: "sceneInspector:layeredImages",
                        icon: "layers",
                        children: this.getLayeredImageItems(),
                    })
                );
            }

            return items;
        }

        if (element.itemType === "image" && element.shownLayered) {
            return this.getLayeredChildren(element.shownLayered, element.children);
        }

        return element.children || [];
    }

    private findShownLayered(tag: string, layer: string): ShownLayeredImage | undefined {
        return (
            this.shownLayeredImages.find((s) => s.tag === tag && (s.layer || "master") === layer) ??
            this.shownLayeredImages.find((s) => s.tag === tag)
        );
    }

    private makeAttributeItem(tag: string, attr: LayeredImageAttribute, used: Set<string>): SceneInspectorItem {
        const item = new SceneInspectorItem(attr.name, TreeItemCollapsibleState.None, "attribute", {
            id: uniqueId(`sceneInspector:attr:${tag}:${attr.group ?? ""}`, attr.name, used),
            detail: attr.isActive ? "Active" : attr.isDefault ? "Default" : undefined,
            attribute: attr,
            imageTag: tag,
        });
        item.command = {
            command: "renpy.sceneInspector.toggleAttribute",
            title: "Toggle Attribute",
            arguments: [item],
        };
        return item;
    }

    private async getLayeredChildren(shown: ShownLayeredImage, components?: SceneInspectorItem[]): Promise<SceneInspectorItem[]> {
        let attributes = this.detailsCache.get(shown.baseName);
        const session = this.activeSession;
        if (!attributes && session) {
            try {
                const details = (await session.customRequest("getLayeredImageDetails", { imageName: shown.baseName })) as
                    { attributes?: LayeredImageAttribute[] } | undefined;
                if (session === this.activeSession && Array.isArray(details?.attributes)) {
                    attributes = details.attributes;
                    this.detailsCache.set(shown.baseName, attributes);
                }
            } catch {
                // Fall back to active attributes / components only.
            }
        }

        const items: SceneInspectorItem[] = [];
        const usedAttrs = new Set<string>();
        if (attributes && attributes.length > 0) {
            // Reconcile active state per shown tag so aliased tags of the same base image stay independent.
            const activeSet = new Set(shown.activeAttributes);
            const reconciled = attributes.map((attr) => ({ ...attr, isActive: activeSet.has(attr.name) }));

            const groups = new Map<string, LayeredImageAttribute[]>();
            const ungrouped: LayeredImageAttribute[] = [];
            for (const attr of reconciled) {
                if (attr.group) {
                    const list = groups.get(attr.group);
                    if (list) list.push(attr);
                    else groups.set(attr.group, [attr]);
                } else {
                    ungrouped.push(attr);
                }
            }

            if (groups.size === 0) {
                items.push(...ungrouped.map((attr) => this.makeAttributeItem(shown.tag, attr, usedAttrs)));
            } else {
                const usedGroups = new Set<string>();
                for (const [groupName, list] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
                    items.push(
                        new SceneInspectorItem(groupName, TreeItemCollapsibleState.Expanded, "group", {
                            id: uniqueId(`sceneInspector:group:${shown.tag}`, groupName, usedGroups),
                            detail: String(list.length),
                            children: list.map((attr) => this.makeAttributeItem(shown.tag, attr, usedAttrs)),
                        })
                    );
                }
                if (ungrouped.length > 0) {
                    items.push(
                        new SceneInspectorItem("Attributes", TreeItemCollapsibleState.Expanded, "group", {
                            id: uniqueId(`sceneInspector:group:${shown.tag}`, "__ungrouped", usedGroups),
                            detail: String(ungrouped.length),
                            icon: "list-unordered",
                            children: ungrouped.map((attr) => this.makeAttributeItem(shown.tag, attr, usedAttrs)),
                        })
                    );
                }
            }
        }

        if (components && components.length > 0) {
            if (items.length > 0) {
                items.push(
                    new SceneInspectorItem("Components", TreeItemCollapsibleState.Collapsed, "group", {
                        id: `sceneInspector:components:${shown.layer || "master"}:${shown.tag}`,
                        detail: String(components.length),
                        icon: "layers",
                        children: components,
                    })
                );
            } else {
                items.push(...components);
            }
        }
        return items;
    }

    private getImageItems(): SceneInspectorItem[] {
        if (!this.sceneState || !Array.isArray(this.sceneState.images)) return [];

        const byLayer = new Map<string, typeof this.sceneState.images>();
        for (const img of this.sceneState.images) {
            const layer = img.layer || "master";
            const list = byLayer.get(layer);
            if (list) list.push(img);
            else byLayer.set(layer, [img]);
        }

        const usedImages = new Set<string>();
        const usedLayers = new Set<string>();
        const createImageItem = (layer: string, img: SceneState["images"][0]): SceneInspectorItem => {
            const attrs = Array.isArray(img.attributes) ? img.attributes : [];
            const name = attrs.length > 0 ? `${img.tag} ${attrs.join(" ")}` : img.tag;
            const imgId = uniqueId(`sceneInspector:image:${layer}`, name, usedImages);
            const pos = formatPosition(img.position);

            const shownLayered =
                this.findShownLayered(img.tag, layer) ??
                (img.isLayered ? { tag: img.tag, layer, baseName: img.tag, fullName: name, activeAttributes: attrs } : undefined);

            const componentChildren =
                img.isLayered && img.components && img.components.length > 0
                    ? (() => {
                          const usedComponents = new Set<string>();
                          return img.components.map((comp) => {
                              const compLabel = comp.group ? `${comp.group}: ${comp.attribute || comp.name}` : comp.name;
                              return new SceneInspectorItem(compLabel, TreeItemCollapsibleState.None, "image", {
                                  id: uniqueId(`${imgId}:comp`, compLabel, usedComponents),
                                  detail: comp.type || "",
                                  filePath: comp.file,
                              });
                          });
                      })()
                    : undefined;

            if (shownLayered || componentChildren) {
                const baseTokens = shownLayered?.baseName.split(" ") ?? [];
                const showStatementName =
                    shownLayered && baseTokens[0] && baseTokens[0] !== shownLayered.tag
                        ? `${[shownLayered.baseName, ...attrs.filter((a) => !baseTokens.slice(1).includes(a))].join(" ")} as ${shownLayered.tag}`
                        : (shownLayered?.fullName ?? name);
                return new SceneInspectorItem(name, TreeItemCollapsibleState.Collapsed, "image", {
                    id: imgId,
                    detail: pos || (componentChildren ? `${componentChildren.length} layers` : "layered"),
                    children: componentChildren,
                    definitionLocation: img.definition,
                    shownLayered,
                    showStatementName,
                    icon: "layers",
                });
            }

            return new SceneInspectorItem(name, TreeItemCollapsibleState.None, "image", {
                id: imgId,
                detail: pos,
                filePath: img.file,
                definitionLocation: img.definition,
                showStatementName: name,
            });
        };

        const items: SceneInspectorItem[] = [];
        for (const [layer, images] of byLayer) {
            if (images.length === 1 && byLayer.size === 1) {
                items.push(createImageItem(layer, images[0]));
            } else {
                items.push(
                    new SceneInspectorItem(`[${layer}]`, TreeItemCollapsibleState.Expanded, "category", {
                        id: uniqueId("sceneInspector:layer", layer, usedLayers),
                        children: images.map((img) => createImageItem(layer, img)),
                    })
                );
            }
        }
        return items;
    }

    private getLayeredImageItems(): SceneInspectorItem[] {
        const used = new Set<string>();
        return this.layeredImages.map(
            (img) =>
                new SceneInspectorItem(img.name, TreeItemCollapsibleState.None, "layeredImage", {
                    id: uniqueId("sceneInspector:layeredImage", img.name, used),
                    detail: `${img.attributeCount} attrs, ${img.groupCount} groups`,
                    imageInfo: img,
                    showStatementName: img.name,
                })
        );
    }

    private getScreenItems(): SceneInspectorItem[] {
        if (!this.sceneState || !this.sceneState.screens) return [];
        const used = new Set<string>();
        return this.sceneState.screens.map(
            (screen) =>
                new SceneInspectorItem(screen.name, TreeItemCollapsibleState.None, "screen", {
                    id: uniqueId("sceneInspector:screen", screen.name, used),
                    detail: screen.layer || screen.type || "screen",
                    definitionLocation: screen.definition,
                    icon: "browser",
                })
        );
    }

    private getAudioItems(): SceneInspectorItem[] {
        if (!this.sceneState || !this.sceneState.audio || typeof this.sceneState.audio !== "object") return [];
        const items: SceneInspectorItem[] = [];
        const used = new Set<string>();
        for (const [channel, file] of Object.entries(this.sceneState.audio)) {
            if (file) {
                items.push(
                    new SceneInspectorItem(channel, TreeItemCollapsibleState.None, "audio", {
                        id: uniqueId("sceneInspector:audio", channel, used),
                        detail: file,
                    })
                );
            }
        }
        return items;
    }
}
