import CopyWebpackPlugin from "copy-webpack-plugin";
import ForkTsCheckerWebpackPlugin from "fork-ts-checker-webpack-plugin";
import { existsSync, readdirSync, readFileSync } from "fs";
import * as path from "path";
import { Compiler, Configuration, sources, WebpackPluginInstance } from "webpack";
import WebpackShellPlugin from "webpack-shell-plugin-next";

const PATHS = {
    src: path.join(__dirname, "src"),
    dist: path.join(__dirname, "dist"),
    cache: path.join(__dirname, "node_modules/.cache/webpack"),
    node: path.join(__dirname, "node_modules"),
    scripts: path.join(__dirname, "scripts"),
};

const webpackShellPlugin = new WebpackShellPlugin({
    onBeforeCompile: {
        scripts: [`npx @manzt/uv run --directory "${PATHS.scripts}" generate.py`],
        blocking: true,
        parallel: false,
    },
});

class WatchYamlFilesPlugin {
    apply(compiler: Compiler) {
        compiler.hooks.afterCompile.tap("WatchYamlFilesPlugin", (compilation) => {
            compilation.fileDependencies.add(path.join(__dirname, "syntaxes", "renpy.atl.tmLanguage.yaml"));
            compilation.fileDependencies.add(path.join(__dirname, "syntaxes", "renpy.screen.tmLanguage.yaml"));
            compilation.fileDependencies.add(path.join(__dirname, "syntaxes", "renpy.style.tmLanguage.yaml"));
            compilation.fileDependencies.add(path.join(__dirname, "syntaxes", "renpy.test.tmLanguage.yaml"));
            compilation.fileDependencies.add(path.join(__dirname, "syntaxes", "renpy.tmLanguage.yaml"));
        });
    }
}

/** Writes the licenses of the bundled npm packages. */
class PackageLicensesPlugin {
    constructor(private readonly file = "packages.LICENSE.txt") {}

    apply(compiler: Compiler) {
        compiler.hooks.thisCompilation.tap("PackageLicensesPlugin", (compilation) => {
            const folders = new Set<string>();

            compilation.hooks.finishModules.tap("PackageLicensesPlugin", (modules) => {
                for (const module of modules) {
                    const folder = /^.*[\\/]node_modules[\\/](@[^\\/]+[\\/])?[^\\/]+/.exec(module.nameForCondition() ?? "")?.[0];
                    if (folder) {
                        this.addPackage(folder, folders);
                    }
                }
            });

            compilation.hooks.processAssets.tap("PackageLicensesPlugin", () => {
                const text = [...folders].sort((a, b) => a.localeCompare(b)).map((folder) => this.licenseOf(folder));
                compilation.emitAsset(this.file, new sources.RawSource(text.join("\n")));
            });
        });
    }

    /** Includes dependencies, which packages may ship merged into their code. */
    private addPackage(folder: string, folders: Set<string>) {
        if (folders.has(folder)) {
            return;
        }

        folders.add(folder);

        for (const name of Object.keys(this.readPackage(folder).dependencies ?? {})) {
            let parent = folder;
            while (!existsSync(path.join(parent, "node_modules", name))) {
                const next = path.dirname(parent);
                if (parent === __dirname || next === parent) {
                    throw new Error(`${name}, which ${folder} needs, is not installed.`);
                }
                parent = next;
            }
            this.addPackage(path.join(parent, "node_modules", name), folders);
        }
    }

    private readPackage(folder: string) {
        return JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8"));
    }

    private licenseOf(folder: string) {
        const { name, version, license } = this.readPackage(folder);
        const files = readdirSync(folder, { withFileTypes: true })
            .filter((entry) => entry.isFile() && /^(licen[cs]e|copying|notice|third.?party)/i.test(entry.name))
            .map((entry) => entry.name);

        if (!files.length) {
            throw new Error(`${name} ${version} has no license file.`);
        }

        const line = "=".repeat(80);
        const texts = files.map((file) => readFileSync(path.join(folder, file), "utf8").trim());
        return `${line}\n${name} ${version} (${license})\n${line}\n\n${texts.join("\n\n")}\n`;
    }
}

const nodePlugins: (((this: Compiler, compiler: Compiler) => void) | WebpackPluginInstance)[] = [
    new WatchYamlFilesPlugin(),
    new PackageLicensesPlugin(),
    new ForkTsCheckerWebpackPlugin({
        typescript: {
            diagnosticOptions: {
                semantic: true,
                syntactic: true,
            },
            mode: "write-references",
        },
    }),
];

const nodeConfig: Configuration = {
    target: "node", // extensions run in a node context
    node: {
        __dirname: false, // leave the __dirname-behaviour intact
    },
    resolve: {
        // support reading TypeScript and JavaScript files, 📖 -> https://github.com/TypeStrong/ts-loader
        mainFields: ["module", "main"],
        extensions: [".ts", ".js"], // support ts-files and js-files
        alias: {
            // Map the 'src' path to the actual src directory
            src: path.resolve(__dirname, "src"),
        },
    },
    mode: "none", // this leaves the source code as close as possible to the original (when packaging we set this to 'production')
    entry: {
        extension: path.join(PATHS.src, "extension.ts"),
        "language-server": path.join(PATHS.src, "server", "language-server.ts"),
    },
    output: {
        // the bundle is stored in the 'dist' folder (check package.json), 📖 -> https://webpack.js.org/configuration/output/
        filename: "[name].js",
        path: PATHS.dist,
        clean: { keep: /^webview(?:\/|$)/ },
        library: {
            type: "commonjs2",
        },
        devtoolModuleFilenameTemplate: "../[resource-path]", // Removes the webpack:/// prefix from source maps
    },
    module: {
        rules: [
            {
                test: /\.ts$/,
                include: PATHS.src,
                use: [
                    {
                        // configure TypeScript loader:
                        // * enable sources maps for end-to-end source maps
                        loader: "ts-loader",
                        options: {
                            transpileOnly: true,
                            compilerOptions: {
                                sourceMap: true,
                            },
                        },
                    },
                ],
            },
        ],
    },
    externals: {
        vscode: "commonjs vscode", // the vscode-module is created on-the-fly and must be excluded. Add other modules that cannot be webpack'ed, 📖 -> https://webpack.js.org/configuration/externals/
    },
    devtool: "source-map",

    cache: {
        type: "filesystem",
        buildDependencies: {
            // This makes all dependencies of this file - build dependencies
            config: [__filename],
            // By default webpack and loaders are build dependencies
        },
        cacheDirectory: PATHS.cache,
    },

    plugins: /^(1|true|yes)$/i.test(process.env.SKIP_GRAMMAR_GENERATE ?? "") ? nodePlugins : [webpackShellPlugin, ...nodePlugins],

    watchOptions: {
        // for some systems, watching many files can result in a lot of CPU or memory usage
        // https://webpack.js.org/configuration/watch/#watchoptionsignored
        // don't use this pattern, if you have a monorepo with linked packages
        ignored: /node_modules/,
    },

    optimization: {
        splitChunks: {
            chunks: "async",
        },
    },

    stats: "normal",
};

/** Pages that the extension shows inside the editor. */
const webviewConfig: Configuration = {
    name: "webview",
    target: "web",
    mode: "none",
    entry: {
        "story-graph": path.join(PATHS.src, "webview", "story-graph.ts"),
        translations: path.join(PATHS.src, "webview", "translations.ts"),
    },
    output: { filename: "[name].js", path: path.join(PATHS.dist, "webview"), clean: true },
    resolve: { extensions: [".ts", ".js"], alias: { src: PATHS.src } },
    module: {
        rules: [
            {
                test: /\.ts$/,
                use: [{ loader: "ts-loader", options: { configFile: path.join(PATHS.src, "webview", "tsconfig.json"), instance: "webview" } }],
            },
        ],
    },
    devtool: "source-map",
    plugins: [
        new CopyWebpackPlugin({
            patterns: [{ from: path.join(PATHS.src, "webview", "*.css"), to: "[name][ext]" }],
        }),
        new PackageLicensesPlugin("webview.LICENSE.txt"),
    ],
};

export default [nodeConfig, webviewConfig];
