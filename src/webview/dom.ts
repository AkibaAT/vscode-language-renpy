export interface WebviewHost<ToHost, State = unknown> {
    postMessage(message: ToHost): void;
    getState(): State | undefined;
    setState(state: State): void;
}

declare function acquireVsCodeApi<ToHost, State = unknown>(): WebviewHost<ToHost, State>;

export function acquireHost<ToHost, State = unknown>(): WebviewHost<ToHost, State> {
    return acquireVsCodeApi<ToHost, State>();
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

export function button(text: string, className: string, onClick: () => void, disabled = false): HTMLButtonElement {
    const btn = element("button", className, text);
    btn.type = "button";
    btn.disabled = disabled;
    btn.addEventListener("click", (event) => {
        event.stopPropagation();
        onClick();
    });
    return btn;
}
