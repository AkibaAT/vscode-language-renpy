import { Disposable, ExtensionContext, ExtensionMode, LogLevel, LogOutputChannel, StatusBarAlignment, StatusBarItem, window } from "vscode";

let outputChannel: LogOutputChannel | undefined;
let statusBar: StatusBarItem | undefined;
let shippingBuild = true;

function getOutputChannel(): LogOutputChannel {
    if (!outputChannel) outputChannel = window.createOutputChannel("Ren'Py Language Extension", { log: true });
    return outputChannel;
}

function getStatusBar(): StatusBarItem {
    if (!statusBar) {
        statusBar = window.createStatusBarItem(StatusBarAlignment.Right, 100);
        statusBar.name = "Ren'Py Language Extension Status";
        statusBar.tooltip = "Ren'Py Language Extension Status";
    }
    return statusBar;
}

/** Initializes the extension output channel and status bar item. */
export function initializeLoggingSystems(context: ExtensionContext): void {
    shippingBuild = context.extensionMode !== ExtensionMode.Development;
    const channel = getOutputChannel();
    const bar = getStatusBar();
    channel.clear();
    context.subscriptions.push(
        new Disposable(() => {
            channel.dispose();
            if (outputChannel === channel) outputChannel = undefined;
            bar.dispose();
            if (statusBar === bar) statusBar = undefined;
        })
    );
}

/** Updates the extension status bar text, hiding it when empty. */
export function updateStatusBar(text: string): void {
    const bar = getStatusBar();
    if (text === "") {
        bar.hide();
        return;
    }

    writeLog(LogLevel.Info, "[Status]", text);
    bar.text = text;
    bar.show();
}

/** Writes a log entry to the extension output channel. */
export function logMessage(level: LogLevel, message: string): void {
    writeLog(level, "[Default]", message);
}

function writeLog(level: LogLevel, prefix: string, message: string): void {
    const outputMsg = `${prefix} > ${message}`;
    const channel = getOutputChannel();

    switch (level) {
        case LogLevel.Trace:
            channel.trace(outputMsg);
            break;
        case LogLevel.Debug:
            channel.debug(outputMsg);
            break;
        case LogLevel.Info:
            channel.info(outputMsg);
            break;
        case LogLevel.Warning:
            channel.warn(outputMsg);
            break;
        case LogLevel.Error:
            channel.error(outputMsg);
            break;
    }

    debugLog(level, outputMsg);
}

function debugLog(level: LogLevel, message: string): void {
    if (shippingBuild) return;

    switch (level) {
        case LogLevel.Trace:
            console.trace(message);
            break;
        case LogLevel.Debug:
            console.debug(message);
            break;
        case LogLevel.Info:
            console.info(message);
            break;
        case LogLevel.Warning:
            console.warn(message);
            break;
        case LogLevel.Error:
            console.error(message);
            break;
    }
}

/** Logs a message and displays a matching VS Code notification toast. */
export function logToast(level: LogLevel, message: string): void {
    logMessage(level, message);

    switch (level) {
        case LogLevel.Debug:
        case LogLevel.Info:
            window.showInformationMessage(message);
            break;
        case LogLevel.Warning:
            window.showWarningMessage(message);
            break;
        case LogLevel.Error:
            window.showErrorMessage(message);
            break;
    }
}
