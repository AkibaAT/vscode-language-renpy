import { Range, Script } from "src/analysis/project";

import { maskComments } from "./source-context";

/** RGBA color with normalized 0..1 channel values matching the LSP Color type. */
interface ColorValue {
    red: number;
    green: number;
    blue: number;
    alpha: number;
}

interface DocumentColor extends Range {
    color: ColorValue;
}

interface ColorReplacement {
    label: string;
    range: Range;
    text: string;
}

const COLOR_PATTERN =
    /(["']#)[0-9a-fA-F]{8}(["'])|(["']#)[0-9a-fA-F]{6}(["'])|(["']#)[0-9a-fA-F]{4}(["'])|(["']#)[0-9a-fA-F]{3}(["'])|\bColor\(\((\d+),\s*(\d+),\s*(\d+)\)|\bColor\(\((\d+),\s*(\d+),\s*(\d+),\s*(\d+)\)|\brgb\s*=\s*\(([.\d]+),\s*([.\d]+),\s*([.\d]+)\)|\bcolor\s*=\s*\((\d+),\s*(\d+),\s*(\d+)\)|\bcolor\s*=\s*\((\d+),\s*(\d+),\s*(\d+),\s*(\d+)\)/g;

/** Finds all hex, `Color(...)`, `color=(...)`, and `rgb=(...)` literals in a script. */
export function documentColors(script: Script): DocumentColor[] {
    const { document } = script;
    const masked = maskComments(document.source);
    const colors: DocumentColor[] = [];

    for (const match of masked.matchAll(COLOR_PATTERN)) {
        const value = match[0];
        const index = match.index ?? 0;
        let startOffset = index;
        const endOffset = index + value.length;
        let color: ColorValue | null = null;

        if (value.startsWith('"#') || value.startsWith("'#")) {
            if (value.endsWith(value[0])) color = convertHtmlToColor(value);
        } else if (value.startsWith("rgb")) {
            color = convertRgbColorToColor(value);
        } else if (value.startsWith("color")) {
            color = convertRenpyColorToColor(value);
        } else if (value.startsWith("Color(")) {
            color = convertRenpyColorToColor(value);
            if (color) {
                // Highlight only the inner tuple so edits preserve the `Color(` wrapper.
                startOffset += 6;
            }
        }

        if (color) {
            colors.push({
                start: document.positionAt(startOffset),
                end: document.positionAt(endOffset),
                color,
            });
        }
    }

    return colors;
}

/** Formats a picked color back into the original literal syntax at `range`. */
export function colorPresentations(script: Script, range: Range, color: ColorValue): ColorReplacement[] {
    const { document } = script;
    const text = document.source.slice(document.offsetAt(range.start), document.offsetAt(range.end));

    const colR = Math.round(color.red * 255);
    const colG = Math.round(color.green * 255);
    const colB = Math.round(color.blue * 255);
    const colA = Math.round(color.alpha * 255);

    let label = "";
    if (text.startsWith('"#') || text.startsWith("'#")) {
        const quote = text[0];
        const hex =
            colA === 255 && (text.length === 6 || text.length === 9) ? convertRgbToHex(colR, colG, colB) : convertRgbToHex(colR, colG, colB, colA);
        label = quote + (hex || "") + quote;
    } else if (text.startsWith("rgb")) {
        label = convertColorToRgbTuple(color);
    } else if (text.startsWith("color")) {
        label = `color=(${colR}, ${colG}, ${colB}, ${colA})`;
    } else if (text.startsWith("(") && text.endsWith(")")) {
        label = `(${colR}, ${colG}, ${colB}, ${colA})`;
    }

    return label.length > 0 ? [{ label, range, text: label }] : [];
}

function convertRgbToHex(r: number, g: number, b: number, a?: number): string | null {
    if (r > 255 || g > 255 || b > 255 || (a ?? 0) > 255) return null;
    if (a == null) {
        return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
    }
    return "#" + (256 + r).toString(16).substring(1) + ((1 << 24) + (g << 16) + (b << 8) + a).toString(16).substring(1);
}

function formatRgbChannel(channel: number): string {
    return channel
        .toFixed(4)
        .replace(/(\.\d*?[1-9])0+$/, "$1")
        .replace(/\.0000$/, ".0");
}

function convertColorToRgbTuple(color: ColorValue): string {
    return `rgb=(${formatRgbChannel(color.red)}, ${formatRgbChannel(color.green)}, ${formatRgbChannel(color.blue)})`;
}

function convertHtmlToColor(htmlHex: string): ColorValue | null {
    if (!/^(?:"|')?#(?:[a-f\d]{8}|[a-f\d]{6}|[a-f\d]{3,4})(?:"|')?$/i.test(htmlHex)) return null;

    let hex = htmlHex.replace(/["'#]/g, "");
    if (hex.length === 3) hex += "f";
    else if (hex.length === 6) hex += "ff";
    if (hex.length === 4) {
        // Expand 4-digit shorthand (e.g. "#03FF") into 8-digit RRGGBBAA.
        hex = hex.replace(/([a-f\d])/gi, "$1$1");
    }

    const result = hex.match(/[a-f\d]{2}/gi)!;
    return {
        red: parseInt(result[0], 16) / 255,
        green: parseInt(result[1], 16) / 255,
        blue: parseInt(result[2], 16) / 255,
        alpha: parseInt(result[3], 16) / 255,
    };
}

function convertRenpyColorToColor(renpy: string): ColorValue | null {
    const [r, g, b, a = 255] = (renpy.match(/\d+/g) ?? []).map(Number);
    if (b === undefined || r > 255 || g > 255 || b > 255 || a > 255) return null;
    return { red: r / 255, green: g / 255, blue: b / 255, alpha: a / 255 };
}

function convertRgbColorToColor(renpyColor: string): ColorValue | null {
    const parts = renpyColor
        .replace(/\s+/g, "")
        .replace(/^rgb=\(/, "")
        .replace(/\)$/, "")
        .split(",");
    if (parts.length !== 3) return null;
    const [r, g, b] = parts.map(Number.parseFloat);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
    if (r < 0 || r > 1 || g < 0 || g > 1 || b < 0 || b > 1) return null;
    return { red: r, green: g, blue: b, alpha: 1.0 };
}
