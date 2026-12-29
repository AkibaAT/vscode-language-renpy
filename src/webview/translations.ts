import { acquireHost, button, element as el } from "./dom";
import type {
    TranslationLanguageViewItem,
    TranslationMissingViewItem,
    TranslationPageMessage,
    TranslationStateMessage,
} from "./translation-messages";

const host = acquireHost<TranslationPageMessage>();
const root = document.getElementById("app")!;

let state: TranslationStateMessage = { type: "state", total: 0, languages: [], loading: true };
let selectedLanguage = "";
let query = "";
let fileFilter = "";
const collapsedFiles = new Set<string>();

function currentLanguage(): TranslationLanguageViewItem | null {
    if (state.languages.length === 0) return null;
    return state.languages.find((item) => item.language === selectedLanguage) ?? state.languages[0];
}

function filteredMissing(language: TranslationLanguageViewItem): TranslationMissingViewItem[] {
    const needle = query.trim().toLowerCase();
    return language.missing.filter((item) => {
        if (fileFilter && item.displayPath !== fileFilter) return false;
        if (!needle) return true;
        return (
            item.text.toLowerCase().includes(needle) ||
            (item.who?.toLowerCase().includes(needle) ?? false) ||
            item.id.toLowerCase().includes(needle) ||
            item.displayPath.toLowerCase().includes(needle)
        );
    });
}

function renderHeader(): HTMLElement {
    const header = el("header", "header");
    const titleWrap = el("div", "");
    titleWrap.append(el("h1", "", "Translation Coverage"));
    const langLabel = state.languages.length === 1 ? "1 language" : `${state.languages.length} languages`;
    titleWrap.append(el("div", "muted small", `${state.total} dialogue lines | ${langLabel}`));
    header.append(
        titleWrap,
        button("Refresh", "btn btn-primary", () => host.postMessage({ type: "refresh" }))
    );
    return header;
}

function renderLanguageCards(active: TranslationLanguageViewItem): HTMLElement {
    const grid = el("section", "cards");
    for (const lang of state.languages) {
        const card = el("button", `card ${lang.language === active.language ? "active" : ""}`);
        card.type = "button";
        card.addEventListener("click", () => {
            selectedLanguage = lang.language;
            fileFilter = "";
            render();
        });

        const top = el("div", "card-top");
        top.append(el("span", "card-name", lang.language), el("span", "card-pct", `${lang.percentage}%`));

        const bar = el("div", "progress");
        const fill = el("div", "progress-fill");
        fill.style.width = `${Math.max(0, Math.min(100, lang.percentage))}%`;
        bar.append(fill);

        const meta = el("div", "card-meta muted small");
        meta.append(el("span", "", `${lang.translated} / ${lang.total}`), el("span", "", `${lang.missing.length} missing`));

        card.append(top, bar, meta);
        grid.append(card);
    }
    return grid;
}

function renderDetail(language: TranslationLanguageViewItem): HTMLElement {
    const section = el("section", "detail");

    const fileCounts = new Map<string, number>();
    for (const item of language.missing) {
        fileCounts.set(item.displayPath, (fileCounts.get(item.displayPath) ?? 0) + 1);
    }
    if (fileFilter && !fileCounts.has(fileFilter)) {
        fileFilter = "";
    }
    const files = [...fileCounts.keys()].sort((a, b) => a.localeCompare(b));

    const toolbar = el("div", "toolbar");
    const search = el("input", "input search-input");
    search.type = "search";
    search.placeholder = "Filter by text, speaker, ID, or file...";
    search.value = query;
    search.addEventListener("input", () => {
        query = search.value;
        updateGroups(language, toolbar, groupsWrap);
    });

    const select = el("select", "select");
    const allOpt = el("option", "", `All files (${language.missing.length})`);
    allOpt.value = "";
    allOpt.selected = fileFilter === "";
    select.append(allOpt);
    for (const file of files) {
        const opt = el("option", "", `${file} (${fileCounts.get(file)})`);
        opt.value = file;
        opt.selected = fileFilter === file;
        select.append(opt);
    }
    select.addEventListener("change", () => {
        fileFilter = select.value;
        updateGroups(language, toolbar, groupsWrap);
    });

    const actions = el("div", "toolbar-actions");
    actions.id = "stub-actions";

    toolbar.append(search, select, actions);
    const groupsWrap = el("div", "groups");
    groupsWrap.id = "groups-wrap";

    section.append(toolbar, groupsWrap);
    updateGroups(language, toolbar, groupsWrap);
    return section;
}

function updateGroups(language: TranslationLanguageViewItem, toolbar: HTMLElement, groupsWrap: HTMLElement): void {
    const visible = filteredMissing(language);
    const ids = visible.map((item) => item.id);

    const actions = toolbar.querySelector("#stub-actions");
    if (actions) {
        actions.replaceChildren(
            button(
                `Copy Stubs (${visible.length})`,
                "btn",
                () => host.postMessage({ type: "copyStubs", language: language.language, ids }),
                !ids.length
            ),
            button(
                `Open Stubs (${visible.length})`,
                "btn btn-primary",
                () => host.postMessage({ type: "openStubs", language: language.language, ids }),
                !ids.length
            )
        );
    }

    groupsWrap.replaceChildren();
    if (language.missing.length === 0) {
        groupsWrap.append(el("div", "empty", `All dialogue lines are translated for "${language.language}".`));
        return;
    }
    if (visible.length === 0) {
        groupsWrap.append(el("div", "empty", "No missing lines match the current filter."));
        return;
    }

    const grouped = new Map<string, TranslationMissingViewItem[]>();
    for (const item of visible) {
        const list = grouped.get(item.displayPath);
        if (list) list.push(item);
        else grouped.set(item.displayPath, [item]);
    }

    for (const [displayPath, items] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const group = el("div", "group");
        const isCollapsed = collapsedFiles.has(displayPath);

        const head = el("button", "group-head");
        head.type = "button";
        head.setAttribute("aria-expanded", String(!isCollapsed));
        const caret = el("span", "caret", isCollapsed ? "▸" : "▾");
        head.append(caret, el("span", "group-path", displayPath), el("span", "badge", `${items.length}`));
        group.append(head);

        const list = el("div", "group-list");
        list.hidden = isCollapsed;
        for (const item of items) {
            const row = el("div", "row");
            const openBtn = el("button", "row-main");
            openBtn.type = "button";
            openBtn.addEventListener("click", () => host.postMessage({ type: "openLocation", path: item.path, line: item.line }));

            const lineCol = el("span", "line-num", `:${item.line + 1}`);
            const body = el("span", "row-body");
            const dialogue = el("span", "dialogue");
            if (item.who) dialogue.append(el("span", "speaker", item.who));
            dialogue.append(el("span", "line-text", item.text || "(empty line)"));
            body.append(dialogue, el("span", "id muted small", item.id));
            openBtn.append(lineCol, body);

            const copyBtn = button("Copy stub", "btn btn-sm", () =>
                host.postMessage({ type: "copyStubs", language: language.language, ids: [item.id] })
            );
            row.append(openBtn, copyBtn);
            list.append(row);
        }
        group.append(list);

        head.addEventListener("click", () => {
            const nowCollapsed = !collapsedFiles.has(displayPath);
            if (nowCollapsed) collapsedFiles.add(displayPath);
            else collapsedFiles.delete(displayPath);
            list.hidden = nowCollapsed;
            caret.textContent = nowCollapsed ? "▸" : "▾";
            head.setAttribute("aria-expanded", String(!nowCollapsed));
        });

        groupsWrap.append(group);
    }
}

function render(): void {
    const activeInput = document.activeElement instanceof HTMLInputElement ? document.activeElement : null;
    const isSearchFocused = Boolean(activeInput?.classList.contains("search-input"));
    const selectionStart = activeInput?.selectionStart ?? null;
    const selectionEnd = activeInput?.selectionEnd ?? null;

    const active = currentLanguage();
    root.replaceChildren(renderHeader());
    if (state.loading && !active) {
        root.append(el("div", "empty", "Checking translations..."));
        return;
    }
    if (!active) {
        root.append(
            el(
                "div",
                "empty",
                "No translation blocks were found in this project. Generate translations with Ren'Py (for example under game/tl/<language>/) to track coverage."
            )
        );
        return;
    }
    selectedLanguage = active.language;
    root.append(renderLanguageCards(active), renderDetail(active));

    if (isSearchFocused) {
        const input = root.querySelector<HTMLInputElement>(".search-input");
        if (input) {
            input.focus();
            if (selectionStart !== null && selectionEnd !== null) {
                try {
                    input.setSelectionRange(selectionStart, selectionEnd);
                } catch {
                    // Input types such as search may reject setSelectionRange in some engines.
                }
            }
        }
    }
}

window.addEventListener("message", ({ data }: MessageEvent<TranslationStateMessage>) => {
    if (!data || typeof data !== "object" || data.type !== "state") return;
    state = data;
    render();
});

render();
host.postMessage({ type: "ready" });
