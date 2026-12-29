/** Canonical file extensions for Ren'Py project media assets. */
const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "avif", "svg", "gif"] as const;
const AUDIO_EXTENSIONS = ["ogg", "opus", "mp2", "mp3", "wav", "flac"] as const;
const VIDEO_EXTENSIONS = ["webm", "mp4", "mkv", "ogv", "avi"] as const;
const FONT_EXTENSIONS = ["ttf", "otf", "ttc", "woff", "woff2"] as const;

export const ALL_MEDIA_EXTENSIONS = [...IMAGE_EXTENSIONS, ...AUDIO_EXTENSIONS, ...VIDEO_EXTENSIONS, ...FONT_EXTENSIONS] as const;

export const IMAGE_EXT_REGEX = new RegExp(`\\.(?:${IMAGE_EXTENSIONS.join("|")})$`, "i");
export const AUDIO_EXT_REGEX = new RegExp(`\\.(?:${AUDIO_EXTENSIONS.join("|")})$`, "i");
export const VIDEO_EXT_REGEX = new RegExp(`\\.(?:${VIDEO_EXTENSIONS.join("|")})$`, "i");
export const FONT_EXT_REGEX = new RegExp(`\\.(?:${FONT_EXTENSIONS.join("|")})$`, "i");
export const MEDIA_EXT_REGEX = new RegExp(`\\.(?:${ALL_MEDIA_EXTENSIONS.join("|")})$`, "i");

/** Single- or double-quoted string literal without raw newlines. */
export const QUOTED = /(["'])((?:(?!\1)[^\\\n]|\\.)*)\1/;
/** Exact match for a single- or double-quoted string literal. */
export const EXACT_QUOTED = new RegExp(`^${QUOTED.source}$`);
