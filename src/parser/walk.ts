import { Statement } from "./ast";

/** Returns direct child statement blocks of a node. */
export function childBlocks(node: Statement): Statement[][] {
    switch (node.kind) {
        case "error":
        case "init":
        case "label":
        case "translate":
        case "user":
        case "while":
            return [node.block];
        case "if":
            return node.branches.map(({ block }) => block);
        case "menu":
            return [...(node.say ? [[node.say]] : []), ...node.items.flatMap(({ block }) => (block ? [block] : []))];
        default:
            return [];
    }
}

/** Visits statements in the order they are written. */
export function walk(statements: Statement[], visit: (node: Statement) => void): void {
    for (const node of statements) {
        visit(node);
        childBlocks(node).forEach((block) => walk(block, visit));
    }
}
