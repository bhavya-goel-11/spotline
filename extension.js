import GObject from 'gi://GObject';
import St from 'gi://St';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Cogl from 'gi://Cogl';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import Soup from 'gi://Soup';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const MPRIS_PLAYER_PATH = '/org/mpris/MediaPlayer2';

// Top-bar lyric: its width outside the left-half mode, its font size (matches
// stylesheet.css) and the smallest size a long line may shrink to before it is ellipsized
const LABEL_DEFAULT_WIDTH_PX = 344;
const LABEL_FONT_PX = 13;
const LABEL_MIN_FONT_PX = 11;
// Left-half mode: room left before the clock, and a floor for odd panel layouts
const CLOCK_GAP_PX = 8;
const LABEL_MIN_FILL_WIDTH_PX = 200;
// Space kept above and below the dropdown when the square would not fit on screen
const MENU_SCREEN_MARGIN_PX = 24;
// Dropdown width the track title, artist and the card's padding keep their
// stylesheet size at (the default 344px label in its panel button); a wider
// dropdown scales them up to match
const CARD_BASE_WIDTH_PX = 368;
const MPRIS_PLAYER_INTERFACE = 'org.mpris.MediaPlayer2.Player';

// Lyrics API configuration
const LYRICS_API_URL = 'https://lrclib.net/api/get';
const LYRICS_SEARCH_URL = 'https://lrclib.net/api/search';
const LYRICS_DURATION_TOLERANCE_S = 5;
const LYRICS_CACHE_MAX_BYTES = 10 * 1024 * 1024;
const LYRICS_CACHE_PRUNE_INTERVAL_US = 10 * 60 * GLib.USEC_PER_SEC;
// A sung line held longer than this with no next line is treated as an
// instrumental stretch (solos, outros) and the track title is shown instead
const LYRIC_LINE_MAX_MS = 10000;
// Lines that only mark music, e.g. "♪" or "(instrumental)"
const INSTRUMENTAL_LINE_RE = /^[\s♪♫♬♩🎵🎶()[\]-]*(instrumental)?[\s♪♫♬♩🎵🎶()[\]-]*$/iu;

// Transition timings
const TEXT_FADE_OUT_MS = 120;
const TEXT_FADE_IN_MS = 180;
const ALBUM_ART_CROSSFADE_MS = 300;
const ART_LYRICS_SCROLL_MS = 450;
// Upper bound on waiting for St to drop a rewritten cover from its texture cache
const ALBUM_ART_RELOAD_TIMEOUT_MS = 500;
// Covers are read into the shell's memory, so cap what a download may be
const ALBUM_ART_MAX_BYTES = 20 * 1024 * 1024;
// Only the Spotify app gets album art; other players' covers are often small or missing
const SPOTIFY_BUS_NAME = 'org.mpris.MediaPlayer2.spotify';

// Older Spotify builds report a dead open.spotify.com host for the same image
function normalizeAlbumArtUrl(artUrl) {
    return artUrl?.replace('https://open.spotify.com/image/', 'https://i.scdn.co/image/') || null;
}

// Widget that can be made as tall as it is wide, for the album art card
const SquareWidget = GObject.registerClass(
    class SquareWidget extends St.Widget {
        setSquare(square) {
            this._square = square;
            this.queue_relayout();
        }

        vfunc_get_preferred_height(forWidth) {
            if (!this._square || forWidth < 0) {
                return super.vfunc_get_preferred_height(forWidth);
            }
            return [forWidth, forWidth];
        }
    });

// Captures what the cover layer draws (the cover, mid-crossfade included) into a
// texture that PopEffect samples
const CoverCaptureEffect = GObject.registerClass(
    class CoverCaptureEffect extends Clutter.OffscreenEffect {});

// Pop: the track info and the playback buttons' icons are drawn as pop-art
// lettering whose face is the album art itself, rising out of it as 3D letters:
// the letters stay see-through, and a double outline, a solid, shaded body
// stacked down and to the right beneath it, and a long shadow of the cover,
// darkened, further out, are what show them.
//
// The double outline is what keeps them readable over anything: a line hugging
// each letter, near black or near white, whichever stands out from the cover
// inside that letter (see popInk), and a rim around it in the other, which
// stands out from whatever the first one doesn't. Each block (the track info,
// the icons) has one extrusion color: normally a near white, and over a washed
// out, light cover a dark one.
//
// The widths of the line and of the rim around it; how deep the body goes (in
// one-pixel steps down and to the right) and how much darker its back is than
// its front; how far out and how soft the long shadow is, and how dark it makes
// the cover. The icons, being small, get this share of the depth and shadow.
const POP_LINE_PX = '1.5';
const POP_RIM_PX = '1.5';
const POP_DEPTH_PX = 8;
const POP_DEPTH_SHADING = '0.5';
const POP_SHADOW_OFFSET_PX = '10.0';
const POP_SHADOW_BLUR_PX = '2.0';
const POP_SHADOW_DARKEN = '0.3';
const POP_ICON_DEPTH = 0.6;
// The near white extrusion is this share of the way from the cover's lightest
// color to white; the dark extrusion and the near black outline are the cover's
// darkest color at these luminances; the near white outline is this share of
// the way from its lightest color to white
const POP_WHITE_MIX = 0.85;
const POP_DARK_LUMINANCE = 0.04;
const POP_BLACK_LUMINANCE = 0.008;
const POP_LIGHT_OUTLINE_MIX = 0.95;
// A block goes dark when the near white would all but vanish (under this
// contrast) into more than this share of the cover behind it
const POP_WASHED_OUT_CONTRAST = 1.5;
const POP_WASHED_OUT_SHARE = 0.5;
// The size of the luminance grid of the cover the inks are worked out from
const COVER_GRID_PX = 256;
// The most letters per block with their own outline colors; any more take the
// nearest's
const POP_MAX_LETTERS = 64;
// Room left around the title and artist for the pop, which the margins give up
// (the icons get theirs in stylesheet.css)
const POP_ROOM_PX = 12;
const CONTRAST_DECLARATIONS = `
uniform vec4 spotline_map;
uniform float spotline_enabled;
uniform vec2 spotline_text_step;
uniform float spotline_depth;
uniform vec3 spotline_extrusion;
uniform vec3 spotline_dark_outline;
uniform vec3 spotline_light_outline;
uniform vec4 spotline_letters[${POP_MAX_LETTERS}];
uniform float spotline_letter_dark[${POP_MAX_LETTERS}];
uniform float spotline_letter_count;

vec3 spotline_to_linear(vec3 rgb) {
    return mix(rgb / 12.92, pow((rgb + 0.055) / 1.055, vec3(2.4)), step(0.04045, rgb));
}

vec3 spotline_to_srgb(vec3 rgb) {
    return mix(rgb * 12.92, 1.055 * pow(rgb, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, rgb));
}

// Whether the line around the letter whose ink box holds p, or else is nearest
// it (an antialiased edge, a kerned stroke reaching past its box), is dark (and
// its rim light) or light (and its rim dark)
float spotline_dark_line_at(vec2 p) {
    float dark = 1.0;
    float nearest = 1.0e6;
    for (int i = 0; i < ${POP_MAX_LETTERS}; i++) {
        if (float(i) >= spotline_letter_count) {
            break;
        }
        vec4 box = spotline_letters[i];
        vec2 outside = max(max(box.xy - p, p - box.zw), 0.0) / spotline_text_step;
        float gap = dot(outside, outside);
        if (gap < nearest) {
            nearest = gap;
            dark = spotline_letter_dark[i];
            if (gap == 0.0) {
                break;
            }
        }
    }
    return dark;
}

// Premultiplied color of a layer laid over what is below it
vec4 spotline_over(vec3 color, float alpha, vec4 below) {
    return vec4(spotline_to_srgb(color) * alpha, alpha) + below * (1.0 - alpha);
}`;
const CONTRAST_CODE = `
if (spotline_enabled > 0.5) {
    vec2 uv = spotline_map.xy + cogl_tex_coord_in[0].st * spotline_map.zw;
    vec2 st = cogl_tex_coord_in[0].st;
    vec2 diagonal = vec2(1.0, 1.0) * spotline_text_step;

    // The layers' shapes, from the letters' coverage: the face (left see-through),
    // the line spread around it, the rim spread around that, the extrusion stacked
    // a few pixels down and to the right, and the long shadow further out,
    // softened. The line and rim also note a point of the letter they come from,
    // for its colors.
    float face = texture2D(cogl_sampler0, st).a;
    float line = 0.0;
    vec2 lineFrom = st;
    float rim = 0.0;
    vec2 rimFrom = st;
    for (int ring = 1; ring <= 4; ring++) {
        // Two rings out to the line's edge, two more out to the rim's
        float reach = ring <= 2
            ? ${POP_LINE_PX} * float(ring) / 2.0
            : ${POP_LINE_PX} + ${POP_RIM_PX} * float(ring - 2) / 2.0;
        for (int i = 0; i < 12; i++) {
            float angle = float(i) * 0.5235988;
            vec2 p = st + vec2(cos(angle), sin(angle)) * spotline_text_step * reach;
            float coverage = texture2D(cogl_sampler0, p).a;
            if (ring <= 2 && coverage > line) {
                line = coverage;
                lineFrom = p;
            }
            if (coverage > rim) {
                rim = coverage;
                rimFrom = p;
            }
        }
    }
    // The body: the outlined letter (spread by the line and rim's width) stacked
    // layer by layer, noting the front-most layer that covers this pixel, for
    // its shading
    float side = 0.0;
    float sideLayer = 0.0;
    float outlined = ${POP_LINE_PX} + ${POP_RIM_PX};
    for (int i = ${POP_DEPTH_PX}; i >= 1; i--) {
        vec2 base = st - diagonal * float(i) * spotline_depth;
        float coverage = texture2D(cogl_sampler0, base).a;
        for (int j = 0; j < 8; j++) {
            float angle = float(j) * 0.7853982;
            coverage = max(coverage, texture2D(cogl_sampler0,
                base + vec2(cos(angle), sin(angle)) * spotline_text_step * outlined).a);
        }
        if (coverage > 0.0) {
            side = max(side, coverage);
            sideLayer = float(i);
        }
    }
    float shading = 1.0 - ${POP_DEPTH_SHADING} * (sideLayer - 1.0) / max(float(${POP_DEPTH_PX}) - 1.0, 1.0);
    vec2 far = st - diagonal * ${POP_SHADOW_OFFSET_PX} * spotline_depth;
    float shadow = 0.4 * texture2D(cogl_sampler0, far).a;
    for (int i = 0; i < 6; i++) {
        float angle = float(i) * 1.0471976;
        shadow += 0.1 * texture2D(cogl_sampler0,
            far + vec2(cos(angle), sin(angle)) * spotline_text_step * ${POP_SHADOW_BLUR_PX} * spotline_depth).a;
    }
    vec4 cover = texture2D(cogl_sampler1, uv);
    vec3 shadowColor = spotline_to_linear(cover.a > 0.0 ? cover.rgb / cover.a : vec3(0.0)) * ${POP_SHADOW_DARKEN};

    // Laid back to front, with the face cut out so the cover shows through it,
    // faded with the actor
    vec4 result = vec4(0.0);
    result = spotline_over(shadowColor, shadow, result);
    result = spotline_over(spotline_extrusion * shading, side, result);
    bool darkRim = spotline_dark_line_at(rimFrom) < 0.5;
    result = spotline_over(darkRim ? spotline_dark_outline : spotline_light_outline, rim, result);
    bool darkLine = spotline_dark_line_at(lineFrom) > 0.5;
    result = spotline_over(darkLine ? spotline_dark_outline : spotline_light_outline, line, result);
    cogl_color_out = result * (1.0 - face) * cogl_color_in.a;
}`;

function toLinear(c) {
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

// The cover's main colors, most characteristic first, as [r, g, b, luminance]
// in linear light (0-1): a k-means clustering of a thumbnail, keeping clusters that cover a fair
// share of it, ranked by share boosted by saturation so accents beat greys
const PALETTE_SAMPLE_PX = 48;
const PALETTE_MAX_COLORS = 6;
const PALETTE_CLUSTERS = 8;
const PALETTE_MIN_SHARE = 0.03;
const PALETTE_MERGE_DISTANCE = 0.12;
// Along with the palette, a COVER_GRID_PX square grid of the cover's luminance,
// in linear light, row by row (see popInk)
function extractCoverPalette(bytes) {
    const cover = GdkPixbuf.Pixbuf.new_from_stream(Gio.MemoryInputStream.new_from_bytes(bytes), null);
    const grid = cover.scale_simple(COVER_GRID_PX, COVER_GRID_PX, GdkPixbuf.InterpType.BILINEAR);
    const gridData = grid.read_pixel_bytes().toArray();
    const luminance = new Float32Array(COVER_GRID_PX * COVER_GRID_PX);
    for (let y = 0; y < COVER_GRID_PX; y++) {
        for (let x = 0; x < COVER_GRID_PX; x++) {
            const i = y * grid.rowstride + x * grid.n_channels;
            luminance[y * COVER_GRID_PX + x] =
                linearLuminance([gridData[i], gridData[i + 1], gridData[i + 2]].map(v => toLinear(v / 255)));
        }
    }

    const pixbuf = cover.scale_simple(PALETTE_SAMPLE_PX, PALETTE_SAMPLE_PX, GdkPixbuf.InterpType.BILINEAR);
    const data = pixbuf.read_pixel_bytes().toArray();
    const points = [];
    for (let y = 0; y < pixbuf.height; y++) {
        for (let x = 0; x < pixbuf.width; x++) {
            const i = y * pixbuf.rowstride + x * pixbuf.n_channels;
            points.push([data[i] / 255, data[i + 1] / 255, data[i + 2] / 255]);
        }
    }
    const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

    // Seeded with mutually distant points, so small vivid accents get a cluster
    const centers = [points[0]];
    while (centers.length < PALETTE_CLUSTERS) {
        let farthest = null, farthestDistance = -1;
        for (const p of points) {
            const d = Math.min(...centers.map(c => distance(p, c)));
            if (d > farthestDistance) {
                farthest = p;
                farthestDistance = d;
            }
        }
        centers.push(farthest);
    }
    let counts = [];
    for (let iteration = 0; iteration < 8; iteration++) {
        const sums = centers.map(() => [0, 0, 0]);
        counts = centers.map(() => 0);
        for (const p of points) {
            let best = 0;
            for (let c = 1; c < centers.length; c++) {
                if (distance(p, centers[c]) < distance(p, centers[best])) {
                    best = c;
                }
            }
            sums[best][0] += p[0];
            sums[best][1] += p[1];
            sums[best][2] += p[2];
            counts[best]++;
        }
        centers.forEach((c, i) => {
            if (counts[i] > 0) {
                centers[i] = sums[i].map(v => v / counts[i]);
            }
        });
    }

    const clusters = centers
        .map((color, i) => {
            const share = counts[i] / points.length;
            const saturation = Math.max(...color) - Math.min(...color);
            return {color, share, score: share * (0.3 + saturation)};
        })
        .filter(c => c.share >= PALETTE_MIN_SHARE)
        .sort((a, b) => b.score - a.score);
    const palette = [];
    for (const {color} of clusters) {
        if (palette.length < PALETTE_MAX_COLORS &&
            palette.every(p => distance(p, color) >= PALETTE_MERGE_DISTANCE)) {
            palette.push(color);
        }
    }
    return {
        palette: palette.map(color => {
            const linear = color.map(toLinear);
            return [...linear, linearLuminance(linear)];
        }),
        luminance,
        size: COVER_GRID_PX
    };
}

function linearLuminance([r, g, b]) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a, b) {
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// A block's ink, from the cover's palette and, for each letter, its luminances
// inside the letter (face) and behind its whole pop (around), see the Pop comment
// above POP_LINE_PX: the extrusion color, the near black and near white outline
// colors, in linear light, and for each letter whether its line is the dark one
function popInk(palette, letters) {
    const byLuminance = [...palette].sort((a, b) => a[3] - b[3]);
    const darkest = byLuminance[0] ?? [0, 0, 0, 0];
    const lightest = byLuminance[byLuminance.length - 1] ?? [1, 1, 1, 1];
    const deepened = luminance =>
        darkest.slice(0, 3).map(c => c * Math.min(1, luminance / Math.max(darkest[3], 0.0001)));
    const lightened = share => lightest.slice(0, 3).map(c => c + (1 - c) * share);
    const white = lightened(POP_WHITE_MIX);
    const whiteLuminance = linearLuminance(white);
    const behind = letters.flatMap(({around}) => around);
    const washedOut = behind.filter(l => contrastRatio(whiteLuminance, l) < POP_WASHED_OUT_CONTRAST).length;
    const darkOutline = deepened(POP_BLACK_LUMINANCE);
    const lightOutline = lightened(POP_LIGHT_OUTLINE_MIX);
    return {
        extrusion: washedOut > POP_WASHED_OUT_SHARE * behind.length ? deepened(POP_DARK_LUMINANCE) : white,
        darkOutline,
        lightOutline,
        // The line in whichever stands out more from the cover inside most of the
        // letter, which it borders
        darkOutlines: letters.map(({face}) => {
            const typical = [...face].sort((a, b) => a - b)[Math.floor(face.length / 2)];
            return contrastRatio(linearLuminance(darkOutline), typical) >=
                contrastRatio(linearLuminance(lightOutline), typical);
        })
    };
}

// A point of one actor in the coordinates of another, its ancestor
function relativePoint(from, to, x, y) {
    const point = from.apply_relative_transform_to_point(to, new Graphene.Point3D({x, y, z: 0}));
    return [point.x, point.y];
}

// The boxes ([x1, y1, x2, y2], in the coordinates of actor, an ancestor) of the
// ink of a label's letters, spaces left out; none if the label isn't showing
function letterBoxes(label, actor) {
    const text = label.clutter_text;
    if (!label.visible || label.opacity === 0 || !text.text) {
        return [];
    }
    // Each character by the byte it starts at, which is how the layout counts
    const characters = new Map();
    const encoder = new TextEncoder();
    let byte = 0;
    for (const character of text.text) {
        characters.set(byte, character);
        byte += encoder.encode(character).length;
    }
    const [offsetX, offsetY] = text.get_layout_offsets();
    const iter = text.get_layout().get_iter();
    const boxes = [];
    do {
        const character = characters.get(iter.get_index());
        const [ink] = iter.get_cluster_extents();
        if (character?.trim() && ink.width > 0 && ink.height > 0) {
            const x1 = offsetX + ink.x / Pango.SCALE, y1 = offsetY + ink.y / Pango.SCALE;
            const [ax, ay] = relativePoint(text, actor, x1, y1);
            const [bx, by] = relativePoint(text, actor,
                x1 + ink.width / Pango.SCALE, y1 + ink.height / Pango.SCALE);
            boxes.push([Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)]);
        }
    } while (iter.next_cluster());
    return boxes;
}

const PopEffect = GObject.registerClass(
    class PopEffect extends Shell.GLSLEffect {
        // depth: the share of the full depth and shadow it gets
        _init(coverActor, coverCapture, depth = 1) {
            super._init();
            this._depth = depth;
            this._coverActor = coverActor;
            this._coverCapture = coverCapture;
            this._ink = null;
            this._mapLocation = this.get_uniform_location('spotline_map');
            this._enabledLocation = this.get_uniform_location('spotline_enabled');
            this._textStepLocation = this.get_uniform_location('spotline_text_step');
            this._depthLocation = this.get_uniform_location('spotline_depth');
            this._extrusionLocation = this.get_uniform_location('spotline_extrusion');
            this._darkOutlineLocation = this.get_uniform_location('spotline_dark_outline');
            this._lightOutlineLocation = this.get_uniform_location('spotline_light_outline');
            this._lettersLocation = this.get_uniform_location('spotline_letters');
            this._letterDarkLocation = this.get_uniform_location('spotline_letter_dark');
            this._letterCountLocation = this.get_uniform_location('spotline_letter_count');
        }

        // The block's ink (see popInk) and its letters' boxes, as shares of the actor
        // ([x1, y1, x2, y2]), or null to leave it as it is
        setInk(ink, boxes = []) {
            this._ink = ink;
            this._letterBoxes = new Array(POP_MAX_LETTERS * 4).fill(0);
            this._letterDark = new Array(POP_MAX_LETTERS).fill(1);
            boxes.slice(0, POP_MAX_LETTERS).forEach((box, i) => {
                box.forEach((v, j) => (this._letterBoxes[i * 4 + j] = v));
                this._letterDark[i] = ink?.darkOutlines[i] ? 1 : 0;
            });
            this._letterCount = Math.min(boxes.length, POP_MAX_LETTERS);
            this.queue_repaint();
        }

        vfunc_build_pipeline() {
            this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, CONTRAST_DECLARATIONS, CONTRAST_CODE, false);
        }

        vfunc_paint_target(node, paintContext) {
            const pipeline = this.get_pipeline();
            if (pipeline) {
                const coverTexture = this._coverActor.visible ? this._coverCapture.get_texture() : null;
                // The shader always reads layer 1, so without a cover (or an ink) it
                // gets the text itself and is switched off (the menu behind is then
                // plain and dark)
                pipeline.set_layer_texture(1, coverTexture ?? this.get_texture());
                pipeline.set_layer_combine(1, 'RGBA = REPLACE(PREVIOUS)');
                this.set_uniform_float(this._enabledLocation, 1, [coverTexture && this._ink ? 1 : 0]);
                if (this._ink) {
                    this.set_uniform_float(this._depthLocation, 1, [this._depth]);
                    this.set_uniform_float(this._extrusionLocation, 3, this._ink.extrusion);
                    this.set_uniform_float(this._darkOutlineLocation, 3, this._ink.darkOutline);
                    this.set_uniform_float(this._lightOutlineLocation, 3, this._ink.lightOutline);
                    this.set_uniform_float(this._lettersLocation, 4, this._letterBoxes);
                    this.set_uniform_float(this._letterDarkLocation, 1, this._letterDark);
                    this.set_uniform_float(this._letterCountLocation, 1, [this._letterCount]);
                }

                // Where this actor sits on the cover, both in stage pixels; their
                // paint areas match their allocations, as both clip to them
                const [ax, ay] = this.actor.get_transformed_position();
                const [aw, ah] = this.actor.get_transformed_size();
                const [cx, cy] = this._coverActor.get_transformed_position();
                const [cw, ch] = this._coverActor.get_transformed_size();
                if (cw > 0 && ch > 0) {
                    this.set_uniform_float(this._mapLocation, 4,
                        [(ax - cx) / cw, (ay - cy) / ch, aw / cw, ah / ch]);
                }
                if (aw > 0 && ah > 0) {
                    this.set_uniform_float(this._textStepLocation, 2, [1 / aw, 1 / ah]);
                }
            }
            super.vfunc_paint_target(node, paintContext);
        }
    });

function newVerticalBox(params) {
    const box = new St.BoxLayout(params);
    if ('orientation' in box) {
        box.orientation = Clutter.Orientation.VERTICAL;
    } else {
        box.vertical = true;
    }
    return box;
}

// Helper function to check if a bus name is a supported music player
function isSupportedPlayer(busName) {
    // Desktop apps
    if (busName === 'org.mpris.MediaPlayer2.spotify' ||
        busName === 'org.mpris.MediaPlayer2.youtube-music') {
        return true;
    }

    // Browser-based players (chromium, chrome, firefox, etc.)
    // These have instance IDs like: org.mpris.MediaPlayer2.chromium.instance12345
    // or, for the Firefox snap: org.mpris.MediaPlayer2.firefox.instance_1_42
    return /^org\.mpris\.MediaPlayer2\.(chromium|chrome|firefox|brave|edge)\.instance[\w.]+$/.test(busName);
}

// Promise wrapper around Gio.DBusProxy.new_for_bus so we never block the shell
function newProxyAsync(busName, iface) {
    return new Promise((resolve, reject) => {
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.NONE,
            null,
            busName,
            MPRIS_PLAYER_PATH,
            iface,
            null,
            (source, result) => {
                try {
                    resolve(Gio.DBusProxy.new_for_bus_finish(result));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

// Promise wrapper around Gio.DBusProxy.call
function callAsync(proxy, method, params = null, timeout = -1) {
    return new Promise((resolve, reject) => {
        proxy.call(method, params, Gio.DBusCallFlags.NONE, timeout, null, (p, result) => {
            try {
                resolve(p.call_finish(result));
            } catch (e) {
                reject(e);
            }
        });
    });
}

const MusicLyricsIndicator = GObject.registerClass(
    class MusicLyricsIndicator extends PanelMenu.Button {
        _init(settings) {
            super._init(0.5, 'Music Lyrics Indicator');

            this._settings = settings;

            // Create a box to hold the label
            const box = new St.BoxLayout({
                style_class: 'panel-status-menu-box'
            });

            this._label = new St.Label({
                text: 'No music playing',
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'spotify-lyrics-label'
            });

            // Fixed width so the indicator never shifts between lines; lines too long for
            // it shrink (see _fitLabelFont), then ellipsize
            this._labelWidth = LABEL_DEFAULT_WIDTH_PX;
            this._label.set_width(this._labelWidth);
            this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            this._label.connect('notify::mapped', () => this._fitLabelFont());

            box.add_child(this._label);
            this.add_child(box);

            this._currentTrack = null;
            this._currentLyrics = null;
            this._currentLine = '';
            this._lyricsCache = new Map();
            this._lyricsCacheDir = GLib.build_filenamev([
                GLib.get_user_cache_dir(),
                'spotline',
                'lyrics-v1'
            ]);
            this._albumArtDir = GLib.build_filenamev([
                GLib.get_user_cache_dir(),
                'spotline',
                'album-art'
            ]);
            this._albumArtUrl = null;
            this._albumArtReady = false;
            this._showAlbumArt = this._settings.get_boolean('show-album-art');
            this._albumArtExpanded = false;
            this._pendingArtSwap = null;
            this._pendingFades = new Map();
            this._labelTarget = null;
            this._trackInfoTarget = null;

            // St caches background images for the whole session and only drops one
            // when its file changes, so covers rotate through two fixed files
            this._textureFileChangedId = St.TextureCache.get_default().connect(
                'texture-file-changed',
                (cache, file) => {
                    if (this._pendingArtSwap?.file.equal(file)) {
                        this._finishArtSwap();
                    }
                }
            );
            this._proxy = null;
            this._propertiesChangedId = null;
            this._lyricsTimeoutId = null;
            this._playerProxy = null;
            this._currentBusName = null;
            this._findGeneration = 0;
            this._lastPruneTime = 0;
            this._dbusProxy = null;
            this._nameOwnerChangedId = null;
            this._propertiesSubscriptionId = null;

            this._soupSession = new Soup.Session();
            this._soupSession.user_agent = 'Spotline GNOME Extension/1.0';

            this._showLyrics = this._settings.get_boolean('show-lyrics');
            this._isDestroyed = false;
            this._lyricsOffset = this._settings.get_int('lyrics-offset');

            // Connect setting signals
            this._offsetSignalId = this._settings.connect('changed::lyrics-offset', () => {
                this._lyricsOffset = this._settings.get_int('lyrics-offset');
            });

            // Toggles and actions that live in the extension's preferences
            this._prefsSignalIds = [
                this._settings.connect('changed::show-lyrics', () => {
                    this._showLyrics = this._settings.get_boolean('show-lyrics');
                    if (!this._showLyrics) {
                        this._clearLyrics();
                    }
                    this._updateTrackInfo(true);
                }),
                this._settings.connect('changed::show-album-art', () => {
                    this._showAlbumArt = this._settings.get_boolean('show-album-art');
                    this._syncAlbumArt();
                }),
                this._settings.connect('changed::track-info-style', () => {
                    this._syncTrackInfoStyle();
                }),
                this._settings.connect('changed::refresh-player-request', () => {
                    this._findActivePlayer();
                })
            ];

            this.menu.box.add_style_class_name('spotline-menu');
            // Pin the dropdown to the indicator's width so it spans the whole
            // top-bar pill and never resizes with the track name
            this.connect('notify::width', () => this._syncMenuWidth());
            this._buildMenu();
            this._initLyricsCacheDirectory();
            this._setupDBusMonitoring();
        }

        _buildMenu() {
            // The whole dropdown is one card. With album art the cover fills all of
            // it, edge to edge, and everything else sits on top; without, it is a
            // plain compact layout.
            const cardItem = new PopupMenu.PopupBaseMenuItem({
                reactive: false,
                can_focus: false,
                style_class: 'spotline-card-item'
            });
            // (HIDDEN is missing on older shells, where the item has no ornament slot)
            if (PopupMenu.Ornament.HIDDEN !== undefined) {
                cardItem.setOrnament(PopupMenu.Ornament.HIDDEN);
            }
            const card = this._card = new SquareWidget({
                style_class: 'spotline-card',
                layout_manager: new Clutter.BinLayout(),
                x_expand: true,
                clip_to_allocation: true
            });
            cardItem.add_child(card);
            this.menu.addMenuItem(cardItem);

            // Cover, in two slots so a new one can fade in over the old one, and
            // shades that keep the text on top of it readable
            this._coverLayer = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                clip_to_allocation: true,
                x_expand: true,
                y_expand: true,
                visible: false
            });
            this._albumArtSlots = [0, 1].map(i => {
                const widget = new St.Widget({
                    style_class: 'spotline-album-art',
                    x_expand: true,
                    y_expand: true,
                    opacity: 0
                });
                this._coverLayer.add_child(widget);
                return {
                    widget,
                    file: Gio.File.new_for_path(GLib.build_filenamev([this._albumArtDir, `cover-${i}.jpg`]))
                };
            });
            this._albumArtFront = 0;
            this._artLyricsShade = new St.Widget({
                style_class: 'spotline-art-lyrics-shade',
                x_expand: true,
                y_expand: true,
                y_align: Clutter.ActorAlign.START,
                visible: false
            });
            // Shade style: behind the title, artist and buttons, a dark backing that
            // always spans exactly their area (however many lines the title wraps to),
            // so they stay readable on light covers, plus a fade above it into the cover
            const bottomShades = this._bottomShades = newVerticalBox({
                x_expand: true,
                y_expand: true,
                y_align: Clutter.ActorAlign.END
            });
            const bottomFade = new St.Widget({style_class: 'spotline-cover-bottom-fade', x_expand: true});
            this._bottomShade = new St.Widget({
                style_class: 'spotline-cover-bottom-shade',
                x_expand: true
            });
            bottomShades.add_child(bottomFade);
            bottomShades.add_child(this._bottomShade);
            this._coverLayer.add_child(this._artLyricsShade);
            this._coverLayer.add_child(bottomShades);
            card.add_child(this._coverLayer);
            card.connect('notify::width', () => {
                this._artLyricsShade.height = Math.round(card.width * 0.42);
                bottomFade.height = Math.round(card.width * 0.16);
            });
            // From the allocation, as width reports the natural size while a layout is pending
            card.connect('notify::allocation', () => this._scaleCardText(card.allocation.get_width()));

            // Upcoming lyric at the top of the cover (the current one is in the
            // top bar); on each new line it slides up out of the cover, towards the bar
            this._artLyricsBox = new St.Widget({
                style_class: 'spotline-art-lyrics',
                layout_manager: new Clutter.BinLayout(),
                x_expand: true,
                y_expand: true,
                clip_to_allocation: true,
                visible: false
            });
            // Two overlapping rows so the outgoing line can leave as the new one arrives
            this._artLyricRows = [0, 1].map(() => {
                const label = new St.Label({
                    style_class: 'spotline-art-lyric',
                    x_expand: true,
                    y_expand: true,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.START
                });
                label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                label.clutter_text.line_wrap = true;
                label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                label.clutter_text.line_alignment = Pango.Alignment.CENTER;
                this._artLyricsBox.add_child(label);
                return label;
            });
            this._artLyricFront = 0;
            this._artLyricsActive = false;
            card.add_child(this._artLyricsBox);

            // Track info and playback controls, along the bottom of the card
            const content = newVerticalBox({
                style_class: 'spotline-card-content',
                x_expand: true,
                y_expand: true,
                y_align: Clutter.ActorAlign.END
            });

            // Pop style: no shades; the text and icons pop out of the cover instead
            this._coverCapture = new CoverCaptureEffect();
            this._coverLayer.add_effect(this._coverCapture);
            this._coverColors = null;
            this._popEffects = [];
            // Each block that pops, with its labels (whose letters each get their own
            // colors), or none if it is a single shape (an icon)
            this._popBlocks = [];
            // Blocks in the same group (the three icons) share their colors too
            const addPop = (actor, labels = () => null, group = actor, depth = 1) => {
                const effect = new PopEffect(this._coverLayer, this._coverCapture, depth);
                actor.add_effect(effect);
                this._popEffects.push(effect);
                this._popBlocks.push({actor, effect, labels, group, depth});
                actor.connect('notify::allocation', () => this._queuePopLetters());
            };
            const trackTextBox = this._trackTextBox = newVerticalBox({x_expand: true});
            // Clipped, so the shader's view of where it sits on the cover is exact
            trackTextBox.clip_to_allocation = true;
            addPop(trackTextBox, () => [this._trackTitleLabel, this._trackArtistLabel]);
            this._trackTitleLabel = new St.Label({style_class: 'spotline-track-title'});
            this._trackArtistLabel = new St.Label({style_class: 'spotline-track-artist'});
            for (const label of [this._trackTitleLabel, this._trackArtistLabel]) {
                // Wrap long names inside the fixed-width menu instead of widening it
                label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                label.clutter_text.line_wrap = true;
                label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                trackTextBox.add_child(label);
                label.clutter_text.connect('notify::text', () => this._queuePopLetters());
            }
            content.add_child(trackTextBox);
            this._setTrackInfo('No track playing');

            const controlsBox = new St.BoxLayout({
                style_class: 'spotline-controls',
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER
            });

            const makeControlButton = (iconName, action) => {
                const icon = new St.Icon({
                    icon_name: iconName,
                    icon_size: 20,
                    // Clipped, like the track info, for the pop
                    clip_to_allocation: true
                });
                // Only the icon pops, so the button's backdrop stays as it is
                addPop(icon, undefined, 'buttons', POP_ICON_DEPTH);
                const button = new St.Button({
                    style_class: 'spotline-control',
                    reactive: true,
                    can_focus: true,
                    track_hover: true,
                    child: icon
                });
                button.connect('clicked', () => this._controlPlayback(action));
                return button;
            };

            const prevButton = makeControlButton('media-skip-backward-symbolic', 'Previous');
            const playPauseButton = makeControlButton('media-playback-start-symbolic', 'PlayPause');
            const nextButton = makeControlButton('media-skip-forward-symbolic', 'Next');
            this._prevButton = prevButton;
            this._playPauseButton = playPauseButton;
            this._nextButton = nextButton;

            controlsBox.add_child(prevButton);
            controlsBox.add_child(playPauseButton);
            controlsBox.add_child(nextButton);
            content.add_child(controlsBox);

            card.add_child(content);
            this._cardContent = content;

            // Match the backing's height to the content's, after layout, as sizes
            // can't change during an allocation
            content.connect('notify::allocation', () => {
                this._shadeLaterId ??= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                    this._shadeLaterId = null;
                    const height = Math.ceil(this._cardContent.allocation.get_height());
                    if (this._bottomShade.height !== height) {
                        this._bottomShade.height = height;
                    }
                    return GLib.SOURCE_REMOVE;
                });
            });

            card.connect('notify::allocation', () => this._queuePopLetters());
            // The shell can destroy the card without going through destroy() below
            // (at shutdown), and work queued then would find its actors gone
            card.connect('destroy', () => {
                this._isDestroyed = true;
                if (this._popLettersLaterId) {
                    global.compositor.get_laters().remove(this._popLettersLaterId);
                    this._popLettersLaterId = null;
                }
            });
            this._syncTrackInfoStyle();
        }

        _queuePopLetters() {
            if (this._isDestroyed) {
                return;
            }
            this._popLettersLaterId ??= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                this._popLettersLaterId = null;
                this._syncPopLetters();
                return GLib.SOURCE_REMOVE;
            });
        }

        // Gives each popping block (or group of them) its ink, from the cover behind
        // its letters (see popInk)
        _syncPopLetters() {
            const colors = this._popStyle ? this._coverColors : null;
            // Sizes from allocations, as width and height report natural sizes while
            // a layout is pending
            const cardWidth = this._card.allocation.get_width();
            const cardHeight = this._card.allocation.get_height();
            // The cover fills the card, cropped to fit like background-size: cover
            const coverSide = Math.max(cardWidth, cardHeight);
            const toGrid = (from, x, y) => {
                const [cx, cy] = relativePoint(from, this._card, x, y);
                return [(cx - (cardWidth - coverSide) / 2) / coverSide * COVER_GRID_PX,
                    (cy - (cardHeight - coverSide) / 2) / coverSide * COVER_GRID_PX];
            };
            // The cover's luminances behind a box, widened by the given margins
            const behind = (actor, [x1, y1, x2, y2], before, after) => {
                const [gx1, gy1] = toGrid(actor, x1 - before, y1 - before);
                const [gx2, gy2] = toGrid(actor, x2 + after, y2 + after);
                const left = Math.min(COVER_GRID_PX - 1, Math.max(0, Math.floor(gx1)));
                const top = Math.min(COVER_GRID_PX - 1, Math.max(0, Math.floor(gy1)));
                const right = Math.min(COVER_GRID_PX, Math.max(left + 1, Math.ceil(gx2)));
                const bottom = Math.min(COVER_GRID_PX, Math.max(top + 1, Math.ceil(gy2)));
                const cells = [];
                for (let y = top; y < bottom; y++) {
                    for (let x = left; x < right; x++) {
                        cells.push(colors.luminance[y * COVER_GRID_PX + x]);
                    }
                }
                return cells;
            };

            const groups = new Map();
            for (const block of this._popBlocks) {
                groups.set(block.group, [...groups.get(block.group) ?? [], block]);
            }
            for (const blocks of groups.values()) {
                // Each block's letters, as shares of it, with the cover behind them
                const letters = blocks.map(({actor, labels, depth}) => {
                    const width = actor.allocation.get_width(), height = actor.allocation.get_height();
                    if (!colors || coverSide <= 0 || width <= 0 || height <= 0) {
                        return [];
                    }
                    const shown = labels();
                    const boxes = shown
                        ? shown.flatMap(label => letterBoxes(label, actor)).slice(0, POP_MAX_LETTERS)
                        : [[0, 0, width, height]];
                    // Inside the letter, and its whole pop: the outline all round, the
                    // extrusion down and to the right
                    const outline = Number(POP_LINE_PX) + Number(POP_RIM_PX);
                    return boxes.map(box => ({
                        box: [box[0] / width, box[1] / height, box[2] / width, box[3] / height],
                        face: behind(actor, box, 0, 0),
                        around: behind(actor, box, outline, outline + POP_DEPTH_PX * depth)
                    }));
                });
                const all = letters.flat();
                const ink = all.length > 0 ? popInk(colors.palette, all) : null;
                let next = 0;
                blocks.forEach(({effect}, i) => {
                    const own = letters[i].length;
                    effect.setInk(ink && {...ink, darkOutlines: ink.darkOutlines.slice(next, next + own)},
                        letters[i].map(({box}) => box));
                    next += own;
                });
            }
        }

        // Shade: a dark backing behind the track info and buttons. Pop: no shades;
        // the text and icons show the cover itself, outlined so they pop out (see
        // PopEffect).
        _syncTrackInfoStyle() {
            const pop = this._popStyle = this._settings.get_string('track-info-style') === 'pop';
            this._bottomShades.visible = !pop;
            for (const effect of [this._coverCapture, ...this._popEffects]) {
                effect.enabled = pop;
            }
            if (pop) {
                this._cardContent.add_style_class_name('spotline-pop');
            } else {
                this._cardContent.remove_style_class_name('spotline-pop');
            }
            this._syncArtLyricsVisible();
            this._scaleCardText(this._card.allocation.get_width(), true);
            this._queuePopLetters();
        }

        // Scales the track title, artist and the padding and spacing around them with
        // the card's width; the playback buttons and upcoming lyric keep their size
        _scaleCardText(width, force = false) {
            const scale = Math.max(1, width / CARD_BASE_WIDTH_PX);
            const percent = Math.round(scale * 100);
            if (percent === this._cardTextPercent && !force) {
                return;
            }
            this._cardTextPercent = percent;
            const base = percent === 100;
            const px = v => Math.round(v * scale);
            // The pop needs room around the title and artist, which the margins around
            // them give up, so nothing moves
            const room = this._popStyle ? POP_ROOM_PX : 0;

            // Title and artist inherit the box's font, so a percentage scales them from
            // the theme's size
            this._trackTextBox.style = `font-size: ${percent}%; padding: ${room}px;`;
            // Padding and spacing mirror stylesheet.css. The margins grow with the card and
            // the gap above the buttons a bit more, so the larger title doesn't crowd them.
            const spacing = base ? 12 : px(16);
            this._cardContent.style = `padding: ${px(14) - room}px ${px(18) - room}px ${px(16)}px; ` +
                `spacing: ${spacing - room}px;`;
        }

        _controlPlayback(action) {
            if (!this._playerProxy) {
                this._findActivePlayer();
                return;
            }

            // Flip the icon right away instead of waiting for the player's PropertiesChanged round trip
            if (action === 'PlayPause') {
                this._playPauseButton.child.icon_name = this._isCurrentlyPlaying()
                    ? 'media-playback-start-symbolic'
                    : 'media-playback-pause-symbolic';
            }

            callAsync(this._playerProxy, action).catch(e => {
                logError(e, `Failed to execute ${action}`);
                this._updatePlayPauseButton();
            });
        }

        _getCachedBool(name, fallback = true) {
            const value = this._playerProxy?.get_cached_property(name);
            return value ? value.unpack() : fallback;
        }

        _updatePlayPauseButton() {
            if (!this._playPauseButton) {
                return;
            }

            if (!this._playerProxy) {
                this._playPauseButton.child.icon_name = 'media-playback-start-symbolic';
                this._prevButton.reactive = false;
                this._nextButton.reactive = false;
                return;
            }

            try {
                const playbackStatus = this._playerProxy.get_cached_property('PlaybackStatus');
                if (playbackStatus) {
                    const status = playbackStatus.unpack();
                    const icon = status === 'Playing' ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
                    this._playPauseButton.child.icon_name = icon;
                }

                // Grey out skip buttons when the player reports it can't skip
                this._prevButton.reactive = this._getCachedBool('CanGoPrevious');
                this._nextButton.reactive = this._getCachedBool('CanGoNext');
                this._prevButton.opacity = this._prevButton.reactive ? 255 : 100;
                this._nextButton.opacity = this._nextButton.reactive ? 255 : 100;
            } catch (e) {
                logError(e, 'Failed to update playback controls');
            }
        }

        _isCurrentlyPlaying() {
            const status = this._playerProxy?.get_cached_property('PlaybackStatus');
            return status ? status.unpack() === 'Playing' : true;
        }

        _setupDBusMonitoring() {
            try {
                this._dbusProxy = Gio.DBusProxy.new_for_bus_sync(
                    Gio.BusType.SESSION,
                    Gio.DBusProxyFlags.NONE,
                    null,
                    'org.freedesktop.DBus',
                    '/org/freedesktop/DBus',
                    'org.freedesktop.DBus',
                    null
                );

                this._nameOwnerChangedId = this._dbusProxy.connect('g-signal', (proxy, senderName, signalName, parameters) => {
                    if (signalName === 'NameOwnerChanged') {
                        const [name, oldOwner, newOwner] = parameters.deep_unpack();
                        if (name.startsWith('org.mpris.MediaPlayer2.')) {
                            // Our player went away: drop it so we stop polling a dead name
                            if (name === this._currentBusName && !newOwner) {
                                this._disconnectPlayer();
                            }
                            this._findActivePlayer();
                        }
                    }
                });

                // Watch for PropertiesChanged from any MPRIS player
                const connection = Gio.bus_get_sync(Gio.BusType.SESSION, null);
                this._propertiesSubscriptionId = connection.signal_subscribe(
                    null,
                    'org.freedesktop.DBus.Properties',
                    'PropertiesChanged',
                    MPRIS_PLAYER_PATH,
                    null,
                    Gio.DBusSignalFlags.NONE,
                    (conn, sender, path, iface, signal, parameters) => {
                        try {
                            const [changedIface, changedProps] = parameters.deep_unpack();
                            if (changedIface === MPRIS_PLAYER_INTERFACE) {
                                // If playback status changes to Playing on any player, re-evaluate
                                if (changedProps['PlaybackStatus']) {
                                    const status = changedProps['PlaybackStatus'].deep_unpack();
                                    // Resuming the player we're already on needs no rescan
                                    if (status === 'Playing' && sender !== this._playerProxy?.g_name_owner) {
                                        this._findActivePlayer();
                                    }
                                }
                            }
                        } catch (e) {
                            // Ignore unpacking errors
                        }
                    }
                );
            } catch (e) {
                logError(e, 'Failed to setup DBus monitoring');
            }

            this._findActivePlayer();
        }

        async _findActivePlayer() {
            // Only the most recent search is allowed to switch players
            const generation = ++this._findGeneration;

            try {
                const reply = await callAsync(this._dbusProxy, 'ListNames');
                if (this._isDestroyed || generation !== this._findGeneration) return;

                const names = reply.get_child_value(0).deep_unpack().filter(isSupportedPlayer);

                // Prefer a player that is actually playing
                const statuses = await Promise.all(names.map(name => this._getPlaybackStatus(name)));
                if (this._isDestroyed || generation !== this._findGeneration) return;

                const playingIndex = statuses.indexOf('Playing');
                let foundPlayer = playingIndex >= 0 ? names[playingIndex] : null;

                // Otherwise stay on the current player if it's still around, else take any
                if (!foundPlayer) {
                    foundPlayer = names.includes(this._currentBusName)
                        ? this._currentBusName
                        : names[0] ?? null;
                }

                if (foundPlayer) {
                    await this._tryConnectToPlayer(foundPlayer, generation);
                } else {
                    this._disconnectPlayer();
                    this._updateLabelText('No music playing');
                }
            } catch (e) {
                logError(e, 'Failed to find active player');
            }
        }

        async _getPlaybackStatus(busName) {
            try {
                const reply = await new Promise((resolve, reject) => {
                    Gio.DBus.session.call(
                        busName,
                        MPRIS_PLAYER_PATH,
                        'org.freedesktop.DBus.Properties',
                        'Get',
                        new GLib.Variant('(ss)', [MPRIS_PLAYER_INTERFACE, 'PlaybackStatus']),
                        null,
                        Gio.DBusCallFlags.NONE,
                        1000,
                        null,
                        (conn, result) => {
                            try {
                                resolve(conn.call_finish(result));
                            } catch (e) {
                                reject(e);
                            }
                        }
                    );
                });
                return reply.get_child_value(0).get_variant().unpack();
            } catch (e) {
                // Player might not be available
                return null;
            }
        }

        _disconnectPlayer() {
            if (this._lyricsTimeoutId) {
                GLib.source_remove(this._lyricsTimeoutId);
                this._lyricsTimeoutId = null;
            }

            if (this._propertiesChangedId && this._playerProxy) {
                this._playerProxy.disconnect(this._propertiesChangedId);
            }
            this._propertiesChangedId = null;
            this._proxy = null;
            this._playerProxy = null;
            this._currentBusName = null;
            this._currentTrack = null;
            this._currentLyrics = null;
            this._currentLine = '';
            this._setArtLyrics(null);

            this._setTrackInfo('No track playing');
            this._updateAlbumArt(null);
            this._updatePlayPauseButton();
        }

        async _tryConnectToPlayer(busName, generation) {
            if (this._currentBusName === busName && this._playerProxy) {
                return true;
            }

            try {
                // Properties proxy (for Position) and player proxy (for metadata/controls)
                const [proxy, playerProxy] = await Promise.all([
                    newProxyAsync(busName, 'org.freedesktop.DBus.Properties'),
                    newProxyAsync(busName, MPRIS_PLAYER_INTERFACE)
                ]);
                if (this._isDestroyed || generation !== this._findGeneration) return false;

                this._disconnectPlayer();

                this._proxy = proxy;
                this._playerProxy = playerProxy;
                this._currentBusName = busName;

                this._propertiesChangedId = this._playerProxy.connect(
                    'g-properties-changed',
                    this._onPropertiesChanged.bind(this)
                );

                this._updatePlayPauseButton();
                this._updateTrackInfo();
                return true;
            } catch (e) {
                logError(e, `Failed to connect to ${busName}`);
                return false;
            }
        }

        _onPropertiesChanged(proxy, changed) {
            this._updateTrackInfo();
            this._updatePlayPauseButton();

            // Resync the lyric line right away on resume/seek instead of waiting for the next tick
            if (changed.lookup_value('PlaybackStatus', null)) {
                this._updateCurrentLyricLine();
            }
        }

        _updateTrackInfo(forceFetch = false) {
            if (!this._playerProxy) {
                return;
            }

            try {
                const metadata = this._playerProxy.get_cached_property('Metadata');
                if (!metadata) {
                    this._updateLabelText('No music playing');
                    this._setTrackInfo('No track playing');
                    this._updateAlbumArt(null);
                    return;
                }

                const metadataDict = metadata.deep_unpack();
                
                let title = 'Unknown Track';
                const titleVariant = metadataDict['xesam:title'];
                if (titleVariant) {
                    const unpackedTitle = titleVariant.deep_unpack();
                    title = Array.isArray(unpackedTitle) ? unpackedTitle[0] : unpackedTitle;
                }

                let artist = 'Unknown Artist';
                const artistVariant = metadataDict['xesam:artist'];
                if (artistVariant) {
                    const unpackedArtist = artistVariant.deep_unpack();
                    artist = Array.isArray(unpackedArtist) ? unpackedArtist[0] : unpackedArtist;
                }

                let album = 'Unknown Album';
                const albumVariant = metadataDict['xesam:album'];
                if (albumVariant) {
                    const unpackedAlbum = albumVariant.deep_unpack();
                    album = Array.isArray(unpackedAlbum) ? unpackedAlbum[0] : unpackedAlbum;
                }

                let duration = 0;
                // Browsers report the largest int64 until they know a new track's length
                let durationPending = false;
                const durationVariant = metadataDict['mpris:length'];
                if (durationVariant) {
                    const unpackedDuration = durationVariant.deep_unpack();
                    durationPending = unpackedDuration >= Number.MAX_SAFE_INTEGER;
                    if (!durationPending) {
                        duration = Math.round(unpackedDuration / 1000000); // Convert microseconds to seconds
                    }
                }

                const artUrl = this._currentBusName === SPOTIFY_BUS_NAME
                    ? normalizeAlbumArtUrl(metadataDict['mpris:artUrl']?.deep_unpack())
                    : null;
                this._updateAlbumArt(artUrl);

                // If both title and artist are missing, show icon or nothing
                if (title === 'Unknown Track' && artist === 'Unknown Artist') {
                    this._updateLabelText('♪');
                    this._setTrackInfo('Unknown track');
                    return;
                }

                // Check if lyrics query inputs changed to avoid redundant API calls
                const lyricsQueryChanged = forceFetch ||
                                           !this._currentTrack ||
                                           this._currentTrack.title !== title ||
                                           this._currentTrack.artist !== artist ||
                                           this._lyricsLookupDeferred;

                this._currentTrack = {
                    title: title,
                    artist: artist,
                    album: album,
                    duration: duration
                };


                // Update menu with track info
                this._setTrackInfo(this._currentTrack.title, this._currentTrack.artist);

                // Only fetch lyrics if the query inputs changed or it's forced
                if (lyricsQueryChanged) {
                    // Update label immediately with song info
                    this._updateLabelText(`${this._currentTrack.artist} - ${this._currentTrack.title}`);

                    // Try to fetch lyrics if enabled, waiting for the real length as
                    // the lookup would match nothing with the placeholder
                    this._lyricsLookupDeferred = this._showLyrics && durationPending;
                    if (this._lyricsLookupDeferred) {
                        this._clearLyrics();
                    } else if (this._showLyrics) {
                        this._fetchLyrics(this._currentTrack.title, this._currentTrack.artist, this._currentTrack.album, this._currentTrack.duration);
                    }
                } else if (!this._showLyrics) {
                    // If lyrics are disabled but track didn't change, make sure label is still correct
                    this._updateLabelText(`${this._currentTrack.artist} - ${this._currentTrack.title}`);
                }
            } catch (e) {
                logError(e, 'Failed to get track info');
            }
        }

        _setTrackInfo(title, artist = null) {
            const target = `${title}\n${artist ?? ''}`;
            if (target === this._trackInfoTarget) {
                return;
            }
            this._trackInfoTarget = target;

            this._crossfade(this._trackTextBox, () => {
                this._trackTitleLabel.text = title;
                this._trackArtistLabel.text = artist ?? '';
                this._trackArtistLabel.visible = !!artist;
            });
        }

        // Fades the actor out, applies the change and fades it back in. A change that
        // arrives mid-fade replaces the pending one, so rapid skips settle on the last.
        _crossfade(actor, apply) {
            actor.remove_all_transitions();

            if (!actor.mapped) {
                this._pendingFades.delete(actor);
                actor.opacity = 255;
                apply();
                return;
            }

            this._pendingFades.set(actor, apply);
            actor.ease({
                opacity: 0,
                duration: TEXT_FADE_OUT_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    this._pendingFades.get(actor)?.();
                    this._pendingFades.delete(actor);
                    actor.ease({
                        opacity: 255,
                        duration: TEXT_FADE_IN_MS,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD
                    });
                }
            });
        }

        _updateAlbumArt(url) {
            if (url === this._albumArtUrl) {
                return;
            }
            this._albumArtUrl = url;

            if (!url) {
                this._cancelArtSwap();
                this._albumArtReady = false;
                this._syncAlbumArt();
                return;
            }

            this._downloadAlbumArt(url).then(bytes => {
                if (this._isDestroyed || url !== this._albumArtUrl) {
                    return;
                }
                if (!bytes?.get_size()) {
                    throw new Error('Album art is empty');
                }
                this._queueArtSwap(bytes);
            }).catch(e => {
                if (this._isDestroyed || url !== this._albumArtUrl) {
                    return;
                }
                logError(e, 'Failed to load album art');

                // Better no cover than the previous song's
                this._cancelArtSwap();
                this._albumArtReady = false;
                this._syncAlbumArt();
            });
        }

        // Spotify hands over a web URL for the cover
        _downloadAlbumArt(url) {
            if (!url.startsWith('https://') && !url.startsWith('http://')) {
                return Promise.reject(new Error(`Unsupported album art URL: ${url.slice(0, 40)}`));
            }
            const msg = Soup.Message.new('GET', url);
            const cancellable = new Gio.Cancellable();
            msg.connect('got-headers', () => {
                if (msg.get_response_headers().get_content_length() > ALBUM_ART_MAX_BYTES) {
                    cancellable.cancel();
                }
            });
            return new Promise((resolve, reject) => {
                this._soupSession.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (session, result) => {
                    try {
                        const bytes = session.send_and_read_finish(result);
                        if (msg.get_status() !== Soup.Status.OK) {
                            throw new Error(`Album art request returned ${msg.get_status()}`);
                        }
                        resolve(bytes);
                    } catch (e) {
                        reject(e);
                    }
                });
            });
        }

        // Writes the cover into the hidden slot's file, then waits for St to reload it
        _queueArtSwap(bytes) {
            this._cancelArtSwap();

            const back = this._albumArtSlots[1 - this._albumArtFront];
            try {
                // Written in place (not via a temp file and rename) so St's file
                // monitor sees the change and evicts the old texture
                GLib.file_set_contents_full(back.file.get_path(), bytes.get_data(),
                    GLib.FileSetContentsFlags.NONE, 0o600);
            } catch (e) {
                logError(e, 'Failed to save album art');
                return;
            }
            back.widget.style = `background-image: url("${back.file.get_uri()}");`;
            try {
                back.colors = extractCoverPalette(bytes);
            } catch (e) {
                logError(e, 'Failed to read the album art colors');
                back.colors = null;
            }

            // A file St never loaded has no monitor, so the signal may never come
            this._pendingArtSwap = {
                file: back.file,
                timeoutId: GLib.timeout_add(GLib.PRIORITY_DEFAULT, ALBUM_ART_RELOAD_TIMEOUT_MS, () => {
                    this._pendingArtSwap.timeoutId = 0;
                    this._finishArtSwap();
                    return GLib.SOURCE_REMOVE;
                })
            };
        }

        _finishArtSwap() {
            this._cancelArtSwap();

            const front = this._albumArtSlots[this._albumArtFront];
            this._albumArtFront = 1 - this._albumArtFront;
            const back = this._albumArtSlots[this._albumArtFront];

            front.widget.remove_all_transitions();
            back.widget.remove_all_transitions();
            // Above the old cover but still under the lyrics overlay
            back.widget.get_parent().set_child_below_sibling(back.widget, this._artLyricsShade);

            if (this._albumArtExpanded && this.menu.isOpen) {
                // Fade the new cover in over the old one, which stays opaque underneath
                back.widget.opacity = 0;
                back.widget.ease({
                    opacity: 255,
                    duration: ALBUM_ART_CROSSFADE_MS,
                    mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
                    onComplete: () => {
                        front.widget.opacity = 0;
                    }
                });
            } else {
                back.widget.opacity = 255;
                front.widget.opacity = 0;
            }

            // The text takes the new cover's colors as it starts fading in
            this._coverColors = back.colors ?? null;
            this._queuePopLetters();

            this._albumArtReady = true;
            this._syncAlbumArt();
        }

        _cancelArtSwap() {
            if (this._pendingArtSwap?.timeoutId) {
                GLib.source_remove(this._pendingArtSwap.timeoutId);
            }
            this._pendingArtSwap = null;
        }

        _syncAlbumArt() {
            this._setAlbumArtExpanded(this._albumArtReady && this._showAlbumArt);
        }

        // Grows the card into the square cover (or back to the compact layout)
        // while the menu is open, otherwise snaps
        _setAlbumArtExpanded(expanded) {
            if (expanded === this._albumArtExpanded) {
                return;
            }
            this._albumArtExpanded = expanded;

            const card = this._card;
            const cover = this._coverLayer;
            card.remove_all_transitions();
            cover.remove_all_transitions();
            this._syncArtLyricsVisible();

            if (!this.menu.isOpen) {
                card.setSquare(expanded);
                card.set_height(-1);
                cover.opacity = 255;
                cover.visible = expanded;
                return;
            }

            // From the allocation, as width and height report natural sizes while a
            // layout is pending, such as just after the track's title has changed
            const startHeight = card.allocation.get_height();
            card.setSquare(expanded);
            const [, endHeight] = card.get_preferred_height(card.allocation.get_width());
            card.height = startHeight;

            const params = {
                duration: 250,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD
            };
            card.ease({...params, height: endHeight, onComplete: () => card.set_height(-1)});
            if (expanded) {
                cover.opacity = 0;
                cover.show();
            }
            cover.ease({
                ...params,
                opacity: expanded ? 255 : 0,
                onComplete: () => {
                    cover.visible = this._albumArtExpanded;
                    cover.opacity = 255;
                }
            });
        }

        // The upcoming lyric only shows on top of the cover
        _syncArtLyricsVisible() {
            this._artLyricsBox.visible = this._artLyricsShade.visible =
                this._artLyricsActive && this._albumArtExpanded;
        }

        _clearLyrics() {
            // Clear any existing lyrics timeout
            if (this._lyricsTimeoutId) {
                GLib.source_remove(this._lyricsTimeoutId);
                this._lyricsTimeoutId = null;
            }

            // Clear previous lyrics state
            this._currentLyrics = null;
            this._currentLine = '';
            this._setArtLyrics(null);
        }

        _fetchLyrics(title, artist, album, duration) {
            this._clearLyrics();

            const cacheKey = this._getLyricsCacheKey(title, artist);
            const cachedLyrics = this._lyricsCache.get(cacheKey);
            if (cachedLyrics) {
                this._touchLyricsDiskCache(cacheKey, cachedLyrics);
                this._displayLyricsResult(cachedLyrics, title, artist);
                return;
            }

            const diskCachedLyrics = this._readLyricsFromDiskCache(cacheKey);
            if (diskCachedLyrics) {
                this._lyricsCache.set(cacheKey, diskCachedLyrics);
                this._touchLyricsDiskCache(cacheKey, diskCachedLyrics);
                this._displayLyricsResult(diskCachedLyrics, title, artist);
                return;
            }

            const isStillCurrent = () => !this._isDestroyed &&
                this._currentTrack &&
                this._currentTrack.title === title &&
                this._currentTrack.artist === artist;

            this._lookupLyrics(title, artist, album, duration, isStillCurrent).then(data => {
                if (!isStillCurrent()) return;

                if (!data) {
                    this._updateLabelText(`${artist} - ${title}`);
                    return;
                }

                const lyricsResult = {
                    syncedLines: data.syncedLyrics ? this._parseLRC(data.syncedLyrics) : null,
                    plainFirstLine: data.plainLyrics ? data.plainLyrics.split('\n')[0] : null,
                    frequency: 1
                };

                this._lyricsCache.set(cacheKey, lyricsResult);
                this._writeLyricsToDiskCache(cacheKey, lyricsResult);
                this._displayLyricsResult(lyricsResult, title, artist);
            }).catch(e => {
                if (!isStillCurrent()) return;
                logError(e, 'Failed to fetch lyrics');
                this._updateLabelText(`${artist} - ${title}`);
            });
        }

        // lrclib's /get endpoint needs an exact match on every field, and players often
        // report only the first artist or a slightly different album name. Try the
        // strict lookup first, then progressively looser ones.
        async _lookupLyrics(title, artist, album, duration, isStillCurrent) {
            const hasLyrics = data => data && (data.syncedLyrics || data.plainLyrics);
            const params = {artist_name: artist, track_name: title};
            if (duration > 0) {
                params.duration = duration;
            }

            const attempts = [];
            if (album && album !== 'Unknown Album') {
                attempts.push({...params, album_name: album});
            }
            attempts.push(params);

            for (const query of attempts) {
                // eslint-disable-next-line no-await-in-loop
                const data = await this._requestJson(LYRICS_API_URL, query);
                if (!isStillCurrent()) return null;
                if (hasLyrics(data)) {
                    return data;
                }
            }

            // Last resort: fuzzy search, preferring synced lyrics with the closest duration
            const results = await this._requestJson(LYRICS_SEARCH_URL, {artist_name: artist, track_name: title});
            if (!Array.isArray(results)) {
                return null;
            }

            const candidates = results.filter(r => hasLyrics(r) &&
                (!(duration > 0) || !r.duration || Math.abs(r.duration - duration) <= LYRICS_DURATION_TOLERANCE_S));
            candidates.sort((a, b) => {
                if (!!a.syncedLyrics !== !!b.syncedLyrics) {
                    return a.syncedLyrics ? -1 : 1;
                }
                return Math.abs((a.duration || duration) - duration) - Math.abs((b.duration || duration) - duration);
            });

            return candidates[0] ?? null;
        }

        // Returns parsed JSON for a 200 response, null for anything else
        _requestJson(baseUrl, query) {
            const queryString = Object.entries(query)
                .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
                .join('&');
            const msg = Soup.Message.new('GET', `${baseUrl}?${queryString}`);

            return new Promise((resolve, reject) => {
                this._soupSession.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (session, result) => {
                    try {
                        const bytes = session.send_and_read_finish(result);
                        if (msg.get_status() !== Soup.Status.OK) {
                            resolve(null);
                            return;
                        }

                        const decoder = new TextDecoder('utf-8');
                        resolve(JSON.parse(decoder.decode(bytes.get_data())));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
        }

        _getLyricsCacheKey(title, artist) {
            return `${this._normalizeLyricsCachePart(artist)}::${this._normalizeLyricsCachePart(title)}`;
        }

        _normalizeLyricsCachePart(value) {
            return value.trim().toLowerCase().replace(/\s+/g, ' ');
        }

        _initLyricsCacheDirectory() {
            try {
                GLib.mkdir_with_parents(this._lyricsCacheDir, 0o700);
                GLib.mkdir_with_parents(this._albumArtDir, 0o700);
            } catch (e) {
                logError(e, 'Failed to initialize lyrics cache');
            }
        }

        _getLyricsCachePath(cacheKey) {
            const fileName = `${GLib.compute_checksum_for_string(
                GLib.ChecksumType.SHA256,
                cacheKey,
                -1
            )}.json`;

            return GLib.build_filenamev([this._lyricsCacheDir, fileName]);
        }

        _readLyricsFromDiskCache(cacheKey) {
            try {
                const cachePath = this._getLyricsCachePath(cacheKey);
                const [success, contents] = GLib.file_get_contents(cachePath);
                if (!success) {
                    return null;
                }

                const decoder = new TextDecoder('utf-8');
                return this._deserializeLyricsResult(decoder.decode(contents));
            } catch (e) {
                return null;
            }
        }

        _touchLyricsDiskCache(cacheKey, lyricsResult) {
            lyricsResult.frequency = (lyricsResult.frequency || 1) + 1;
            // Rewriting an existing entry barely changes the cache size, so skip pruning
            this._writeLyricsToDiskCache(cacheKey, lyricsResult, false);
        }

        _writeLyricsToDiskCache(cacheKey, lyricsResult, shouldPrune = true) {
            try {
                this._initLyricsCacheDirectory();
                GLib.file_set_contents(
                    this._getLyricsCachePath(cacheKey),
                    this._serializeLyricsResult(lyricsResult)
                );
                if (shouldPrune) {
                    this._pruneLyricsCache();
                }
            } catch (e) {
                logError(e, 'Failed to write lyrics cache');
            }
        }

        _pruneLyricsCache() {
            // Scanning thousands of files is expensive; do it at most every 10 minutes
            const now = GLib.get_monotonic_time();
            if (now - this._lastPruneTime < LYRICS_CACHE_PRUNE_INTERVAL_US) {
                return;
            }
            this._lastPruneTime = now;

            try {
                const cacheDir = Gio.File.new_for_path(this._lyricsCacheDir);
                const enumerator = cacheDir.enumerate_children(
                    'standard::name,standard::size,time::modified',
                    Gio.FileQueryInfoFlags.NONE,
                    null
                );

                const entries = [];
                let totalBytes = 0;
                let info;

                while ((info = enumerator.next_file(null)) !== null) {
                    const name = info.get_name();
                    if (!name.endsWith('.json')) {
                        continue;
                    }

                    const path = GLib.build_filenamev([this._lyricsCacheDir, name]);
                    const size = info.get_size();
                    totalBytes += size;

                    entries.push({
                        path,
                        size,
                        modified: info.get_attribute_uint64('time::modified')
                    });
                }

                enumerator.close(null);

                if (totalBytes <= LYRICS_CACHE_MAX_BYTES) {
                    return;
                }

                // Only read each file's frequency once we know we have to evict
                for (const entry of entries) {
                    entry.frequency = this._readLyricsCacheFrequency(entry.path);
                }

                entries.sort((a, b) => {
                    if (a.frequency !== b.frequency) {
                        return a.frequency - b.frequency;
                    }
                    return a.modified - b.modified;
                });

                for (const entry of entries) {
                    if (totalBytes <= LYRICS_CACHE_MAX_BYTES) {
                        break;
                    }

                    try {
                        Gio.File.new_for_path(entry.path).delete(null);
                        totalBytes -= entry.size;
                    } catch (e) {
                        logError(e, 'Failed to prune lyrics cache entry');
                    }
                }
            } catch (e) {
                logError(e, 'Failed to prune lyrics cache');
            }
        }

        _readLyricsCacheFrequency(cachePath) {
            try {
                const [success, contents] = GLib.file_get_contents(cachePath);
                if (!success) {
                    return 0;
                }

                const decoder = new TextDecoder('utf-8');
                const payload = JSON.parse(decoder.decode(contents));
                return payload.f || 0;
            } catch (e) {
                return 0;
            }
        }

        _serializeLyricsResult(lyricsResult) {
            const payload = {
                v: 2,
                f: lyricsResult.frequency || 1
            };

            if (lyricsResult.syncedLines && lyricsResult.syncedLines.length > 0) {
                let previousTime = 0;
                payload.s = [];

                for (const line of lyricsResult.syncedLines) {
                    payload.s.push(line.time - previousTime, line.text);
                    previousTime = line.time;
                }
            } else if (lyricsResult.plainFirstLine) {
                payload.p = lyricsResult.plainFirstLine;
            }

            return JSON.stringify(payload);
        }

        _deserializeLyricsResult(serializedLyrics) {
            const payload = JSON.parse(serializedLyrics);
            if (payload.v !== 1 && payload.v !== 2) {
                return null;
            }

            if (payload.v === 1) {
                return {
                    syncedLines: Array.isArray(payload.s)
                        ? payload.s.map(line => ({ time: line[0], text: line[1] }))
                        : null,
                    plainFirstLine: payload.p || null,
                    frequency: payload.f || 1
                };
            }

            let runningTime = 0;
            const syncedLines = [];
            if (Array.isArray(payload.s)) {
                for (let i = 0; i < payload.s.length; i += 2) {
                    runningTime += payload.s[i];
                    syncedLines.push({
                        time: runningTime,
                        text: payload.s[i + 1]
                    });
                }
            }

            return {
                syncedLines: syncedLines.length > 0 ? syncedLines : null,
                plainFirstLine: payload.p || null,
                frequency: payload.f || 1
            };
        }

        _displayLyricsResult(lyricsResult, title, artist) {
            if (lyricsResult.syncedLines && lyricsResult.syncedLines.length > 0) {
                this._currentLyrics = lyricsResult.syncedLines;
                this._startLyricsDisplay();
            } else if (lyricsResult.plainFirstLine) {
                this._updateLabelText(lyricsResult.plainFirstLine);
            } else {
                this._updateLabelText(`${artist} - ${title}`);
            }
        }

        _trackLabelText() {
            const track = this._currentTrack;
            return track ? `${track.artist} - ${track.title}` : null;
        }

        _parseLRC(lrcText) {
            // Parse LRC format: [mm:ss.xx]lyrics
            const lines = [];
            const lrcLines = lrcText.split('\n');

            for (const line of lrcLines) {
                const match = line.match(/\[(\d+):(\d+)\.(\d+)\](.*)/);
                if (match) {
                    const minutes = parseInt(match[1]);
                    const seconds = parseInt(match[2]);
                    const centiseconds = parseInt(match[3]);
                    const text = match[4].trim();

                    const timeMs = (minutes * 60 + seconds) * 1000 + centiseconds * 10;

                    // Empty and "♪" lines mark instrumental stretches; keep them
                    // as empty gaps so the title shows there
                    lines.push({ time: timeMs, text: INSTRUMENTAL_LINE_RE.test(text) ? '' : text });
                }
            }

            return lines.sort((a, b) => a.time - b.time);
        }

        _startLyricsDisplay() {
            if (!this._currentLyrics || this._currentLyrics.length === 0) {
                return;
            }

            // Get current playback position
            this._updateCurrentLyricLine();

            // Update lyrics based on configured interval - use 200ms to minimize lag
            this._lyricsTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
                // No need to poll the position while paused
                if (this._isCurrentlyPlaying()) {
                    this._updateCurrentLyricLine();
                }
                return GLib.SOURCE_CONTINUE;
            });
        }

        _updateCurrentLyricLine() {
            if (!this._proxy || !this._currentLyrics || this._currentLyrics.length === 0) {
                return;
            }

            try {
                // Query position via DBus
                this._proxy.call(
                    'Get',
                    new GLib.Variant('(ss)', [MPRIS_PLAYER_INTERFACE, 'Position']),
                    Gio.DBusCallFlags.NONE,
                    -1,
                    null,
                    (proxy, result) => {
                        if (this._isDestroyed || proxy !== this._proxy || !this._currentLyrics) return;
                        try {
                            const reply = proxy.call_finish(result);
                            // Reply is a tuple containing a variant, extract the int64 value
                            const positionUs = reply.get_child_value(0).get_variant().get_int64();
                            // Convert microseconds to milliseconds and add user offset
                            const positionMs = (positionUs / 1000) + this._lyricsOffset;

                            // Find the current lyric line; the intro, gaps and an outro
                            // with no singing show the track title instead
                            const lines = this._currentLyrics;
                            let index = lines.length - 1;
                            while (index >= 0 && lines[index].time > positionMs) {
                                index--;
                            }

                            let sungLine = '';
                            if (index >= 0) {
                                const nextTime = index + 1 < lines.length ? lines[index + 1].time : Infinity;
                                const heldTooLong = nextTime - lines[index].time > LYRIC_LINE_MAX_MS &&
                                    positionMs - lines[index].time > LYRIC_LINE_MAX_MS;
                                sungLine = heldTooLong ? '' : lines[index].text;
                            }

                            let nextLine = '';
                            for (let i = index + 1; i < lines.length && !nextLine; i++) {
                                nextLine = lines[i].text;
                            }
                            this._setArtLyrics(sungLine || '♪', nextLine);

                            const currentLine = sungLine ||
                                (this._trackLabelText() ?? lines.find(line => line.text)?.text ?? '');

                            if (currentLine !== this._currentLine) {
                                this._currentLine = currentLine;
                                this._updateLabelText(currentLine);
                            }
                        } catch (e) {
                            logError(e, 'Failed to parse position');
                        }
                    }
                );
            } catch (e) {
                logError(e, 'Failed to update lyric line');
            }
        }

        // Shows the upcoming lyric over the album art (null hides it). When it
        // becomes the current line it slides up and away as the next one comes in.
        _setArtLyrics(current, next = '') {
            const box = this._artLyricsBox;
            const front = this._artLyricRows[this._artLyricFront];

            if (current === null) {
                this._artLyricsActive = false;
                this._syncArtLyricsVisible();
                this._finishArtLyricsScroll();
                for (const row of this._artLyricRows) {
                    row.text = '';
                }
                return;
            }
            this._artLyricsActive = true;
            this._syncArtLyricsVisible();

            if (next === front.text) {
                return;
            }

            // A plain change (seek, gap) crossfades; only an advance scrolls
            // (not mid-crossfade, whose pending update would overwrite the scroll)
            const scroll = box.mapped && !this._pendingFades.has(box) &&
                front.text !== '' && current === front.text;
            if (!scroll) {
                this._crossfade(box, () => {
                    this._finishArtLyricsScroll();
                    this._artLyricRows[this._artLyricFront].text = next;
                });
                return;
            }

            this._finishArtLyricsScroll();
            const outgoing = this._artLyricRows[this._artLyricFront];
            this._artLyricFront = 1 - this._artLyricFront;
            const incoming = this._artLyricRows[this._artLyricFront];
            incoming.text = next;

            const params = {
                duration: ART_LYRICS_SCROLL_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC
            };
            const shift = outgoing.height;
            outgoing.ease({...params, translation_y: -shift, opacity: 0});
            incoming.translation_y = shift;
            incoming.opacity = 0;
            incoming.ease({...params, translation_y: 0, opacity: 255});
        }

        // Jumps an in-progress scroll to its end
        _finishArtLyricsScroll() {
            this._artLyricRows.forEach((row, i) => {
                row.remove_all_transitions();
                row.translation_y = 0;
                row.opacity = i === this._artLyricFront ? 255 : 0;
            });
        }

        _updateLabelText(text = null) {
            if (text !== null) {
                this._currentText = text;
            }

            const display = this._currentText || 'No music playing';
            if (display === this._labelTarget) {
                return;
            }
            this._labelTarget = display;
            this._crossfade(this._label, () => {
                this._label.set_text(display);
                this._fitLabelFont();
            });
        }

        get labelWidth() {
            return this._labelWidth;
        }

        // Width of the top-bar lyric, padding included
        setLabelWidth(width) {
            width = Math.round(width);
            if (width === this._labelWidth) {
                return;
            }
            this._labelWidth = width;
            this._label.set_width(width);
            this._fitLabelFont();
        }

        // Shrinks the font of a line too long for the label, down to a floor, so as
        // much of it as possible shows; whatever still doesn't fit is ellipsized
        _fitLabelFont() {
            const label = this._label;
            if (!label.mapped) {
                return;
            }
            label.style = null;
            label.ensure_style();
            const avail = this._labelWidth - label.get_theme_node().get_horizontal_padding();
            // The text's natural width is its full, unellipsized width
            const textWidth = () => label.clutter_text.get_preferred_width(-1)[1];

            const width = textWidth();
            if (width <= avail) {
                return;
            }
            // Text width scales about linearly with the font size; hinting can leave it
            // a hair over, so step down a little more until it fits
            let size = Math.floor(LABEL_FONT_PX * avail / width * 2) / 2;
            for (let i = 0; i < 4; i++) {
                size = Math.max(LABEL_MIN_FONT_PX, size);
                label.style = `font-size: ${size}px;`;
                label.ensure_style();
                if (size === LABEL_MIN_FONT_PX || textWidth() <= avail) {
                    break;
                }
                size -= 0.5;
            }
        }

        // The dropdown matches the pill, but its square cover must still fit on screen
        _syncMenuWidth() {
            const workArea = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
            const maxWidth = workArea ? workArea.height - 2 * MENU_SCREEN_MARGIN_PX : Infinity;
            this.menu.actor.width = Math.min(this.width, maxWidth);
        }

        destroy() {
            this._isDestroyed = true;
            for (const id of [this._shadeLaterId, this._popLettersLaterId]) {
                if (id) {
                    global.compositor.get_laters().remove(id);
                }
            }
            this._shadeLaterId = this._popLettersLaterId = null;

            if (this._offsetSignalId) {
                this._settings.disconnect(this._offsetSignalId);
                this._offsetSignalId = null;
            }

            for (const id of this._prefsSignalIds) {
                this._settings.disconnect(id);
            }
            this._prefsSignalIds = [];

            if (this._lyricsTimeoutId) {
                GLib.source_remove(this._lyricsTimeoutId);
                this._lyricsTimeoutId = null;
            }

            if (this._propertiesChangedId && this._playerProxy) {
                this._playerProxy.disconnect(this._propertiesChangedId);
                this._propertiesChangedId = null;
            }

            if (this._nameOwnerChangedId && this._dbusProxy) {
                this._dbusProxy.disconnect(this._nameOwnerChangedId);
                this._nameOwnerChangedId = null;
            }

            if (this._propertiesSubscriptionId) {
                try {
                    const connection = Gio.bus_get_sync(Gio.BusType.SESSION, null);
                    connection.signal_unsubscribe(this._propertiesSubscriptionId);
                } catch (e) { }
                this._propertiesSubscriptionId = null;
            }

            this._soupSession.abort();
            this._cancelArtSwap();
            St.TextureCache.get_default().disconnect(this._textureFileChangedId);

            this._dbusProxy = null;
            this._proxy = null;
            this._playerProxy = null;
            super.destroy();
        }
    });

export default class MusicLyricsExtension extends Extension {
    constructor(metadata) {
        super(metadata);
        this._indicator = null;
        this._settings = null;
    }

    enable() {
        this._settings = this.getSettings();
        this._createIndicator();

        // Moving an indicator between panel boxes isn't supported by the panel API,
        // so rebuild it in the new position
        this._settingsSignalId = this._settings.connect('changed::position-in-panel', () => {
            this._destroyIndicator();
            this._createIndicator();
        });

        // Opens or closes the dropdown; the shell rebinds it when the setting changes
        Main.wm.addKeybinding('toggle-menu-shortcut', this._settings, Meta.KeyBindingFlags.NONE,
            // (POPUP so the same shortcut closes it again while it holds the keyboard)
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP,
            () => this._indicator?.menu.toggle());
    }

    disable() {
        Main.wm.removeKeybinding('toggle-menu-shortcut');

        if (this._settingsSignalId) {
            this._settings.disconnect(this._settingsSignalId);
            this._settingsSignalId = null;
        }

        this._destroyIndicator();
        this._settings = null;
    }

    _createIndicator() {
        this._indicator = new MusicLyricsIndicator(this._settings);

        const position = this._settings.get_string('position-in-panel');
        const box = position === 'left-half' ? 'left' : ['left', 'center'].includes(position) ? position : 'right';
        // Place after existing items on the left, before them elsewhere
        const index = box === 'left' ? Main.panel._leftBox.get_n_children() : 0;

        // addToStatusArea registers the menu with the panel's menu manager,
        // which is what gives the popup its input grab and keyboard focus
        Main.panel.addToStatusArea(this.uuid, this._indicator, index, box);

        if (position === 'left-half') {
            // Panel items can't stretch, so size the lyric to reach from where it starts
            // in the left box up to the clock in the center box. Resizing during the
            // allocation it reacts to would relayout mid-layout, so wait for it to finish.
            const container = this._indicator.container;
            const queueFill = () => {
                this._fillLaterId ??= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                    this._fillLaterId = null;
                    this._fillLeftOfClock();
                    return GLib.SOURCE_REMOVE;
                });
            };
            this._allocationId = container.connect('notify::allocation', queueFill);
            this._centerAllocationId = Main.panel._centerBox.connect('notify::allocation', queueFill);
            this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', queueFill);
        }
    }

    _fillLeftOfClock() {
        const indicator = this._indicator;
        if (!indicator) {
            return;
        }

        // From layout positions within the panel, as on-screen ones are thrown off
        // by transitions such as the startup zoom
        const container = indicator.container;
        const containerX = container.get_parent().allocation.x1 + container.allocation.x1;
        const centerX = Main.panel._centerBox.allocation.x1;
        // Whatever the panel button adds around the label, such as its padding
        const [, containerWidth] = container.get_preferred_width(-1);
        const overhead = containerWidth - indicator.labelWidth;
        indicator.setLabelWidth(Math.max(LABEL_MIN_FILL_WIDTH_PX, centerX - CLOCK_GAP_PX - containerX - overhead));
    }

    _destroyIndicator() {
        if (this._fillLaterId) {
            global.compositor.get_laters().remove(this._fillLaterId);
            this._fillLaterId = null;
        }
        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = null;
        }
        if (this._centerAllocationId) {
            Main.panel._centerBox.disconnect(this._centerAllocationId);
            this._centerAllocationId = null;
        }
        if (this._allocationId) {
            this._indicator?.container.disconnect(this._allocationId);
            this._allocationId = null;
        }

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}
