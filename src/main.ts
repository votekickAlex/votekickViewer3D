import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import * as THREE from "three";
import { HDRLoader } from "three/examples/jsm/loaders/HDRLoader.js";
import { Viewer, AXIS_COLOR_HEX } from "./viewer";
import { isSupportedFile, loadFromArrayBuffer, setResourceBase, SUPPORTED_EXTENSIONS } from "./loader";
import { loadSettings, saveSettingsSoon, setSetting, settings, type AppSettings } from "./settings";
import { DEFAULTS } from "./settings-schema";
import { createMenuBar, type MenuDef, type MenuItemDef } from "./menu";
import { currentLanguage, englishTemplate, setLanguage, t } from "./i18n";
import { iconSvg } from "./icons";
import { openColorPicker } from "./colorpicker";
import { createPluginApi, type ModelInfo } from "./plugin-api";
import "./tooltip";
import { version as APP_VERSION } from "../package.json";

const APP_TITLE = "!votekickViewer3D";

const viewport = document.getElementById("viewport")!;
const statusEl = document.getElementById("status")!;
const dropHint = document.getElementById("drop-hint")!;
const fileInput = document.getElementById("file-input") as HTMLInputElement;
const hdriInput = document.getElementById("hdri-input") as HTMLInputElement;
// The OS dialog must only offer the formats the viewer can actually load.
fileInput.accept = SUPPORTED_EXTENSIONS.join(",");
const settingsDialog = document.getElementById("settings-dialog") as HTMLDialogElement;
const pluginsDialog = document.getElementById("plugins-dialog") as HTMLDialogElement;
const aboutDialog = document.getElementById("about-dialog") as HTMLDialogElement;
const helpDialog = document.getElementById("help-dialog") as HTMLDialogElement;
const updateDialog = document.getElementById("update-dialog") as HTMLDialogElement;
const ALL_DIALOGS = [settingsDialog, pluginsDialog, aboutDialog, helpDialog, updateDialog];
const loadingOverlay = document.createElement("div");

loadingOverlay.id = "loading";
loadingOverlay.hidden = true;
loadingOverlay.innerHTML = `
  <div id="loading-icon" class="loading-icon"></div>
  <div id="loading-text">Loading…</div>
  <div id="loading-bar"><div id="loading-bar-fill"></div></div>`;
document.body.appendChild(loadingOverlay);

const viewer = new Viewer(viewport);

// ---------- plugin system ----------

/** Loaded plugin API, with internal emitters for app events. */
const vk = createPluginApi({
  getModelInfo: () => modelInfoForPlugin(),
  getModel: () => (viewer as any).modelRoot?.children[0] ?? null,
  setGrid: (on) => { if (viewer.gridVisible !== on) toggleGrid(); },
  setWireframe: (on) => { if (viewer.wireframeOn !== on) toggleWireframe(); },
  setBoundingBox: (on) => { if (viewer.bboxVisible !== on) toggleBBox(); },
  setAxes: (on) => { if (settings.view.axes !== on) toggleAxes(); },
  setViewPreset: (name) => viewer.setViewPreset(name),
  resetView: () => viewer.frameModel(false),
  showMessage: (text) => setStatus(text),
  registerButton: (label, cb) => registerPluginButton(label, cb),
});
(window as any).vk = vk;

/** Model info passed to plugins on load. */
function modelInfoForPlugin(): ModelInfo | null {
  const size = viewer.modelSize;
  if (!size) return null;
  let tris = 0;
  (viewer as any).modelRoot?.traverse((o: THREE.Object3D) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || (mesh.userData as any).wireOverlay) return;
    const idx = mesh.geometry?.getIndex();
    const pos = mesh.geometry?.getAttribute("position");
    tris += Math.floor((idx ? idx.count : pos?.count ?? 0) / 3);
  });
  return {
    name: document.title.replace(` - ${APP_TITLE}`, ""),
    width: size.x, height: size.y, depth: size.z,
    triangles: tris, clips: [...viewer.animationClipNames],
  };
}

/** Plugin buttons, added to a small bar under the menu. */
const pluginBar = document.createElement("div");
pluginBar.id = "plugin-bar";
document.body.appendChild(pluginBar);
function registerPluginButton(label: string, cb: () => void): void {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = label;
  btn.addEventListener("click", cb);
  pluginBar.appendChild(btn);
}

/** Executes a plugin's source in the page via a blob script URL. */
function runPlugin(code: string, name: string): void {
  const blob = new Blob([code], { type: "text/javascript" });
  const url = URL.createObjectURL(blob);
  const script = document.createElement("script");
  script.src = url;
  script.onerror = () => console.warn(`Plugin ${name} failed to load`);
  script.onload = () => URL.revokeObjectURL(url);
  document.head.appendChild(script);
}

/** Loads all enabled plugins from the backend at startup. */
async function loadPlugins(): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window)) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const files = await invoke<string[]>("list_plugins");
    for (const file of files) {
      const name = file.replace(/\.js$/i, "");
      if (!settings.plugins.enabled.includes(name)) continue;
      const code = await invoke<string | null>("load_plugin", { name });
      if (code) runPlugin(code, name);
    }
  } catch (err) {
    console.warn("Plugin load failed", err);
  }
}

// Status badges read these; the hex strings mirror the scene constants.
const gridStepEl = document.getElementById("st-gridstep")!;
const sizeEl = document.getElementById("st-size")!;
const unitsEl = document.getElementById("st-units")!;
const animEl = document.getElementById("st-anim")!;
const axesEl = document.getElementById("st-axes")!;
const axisEls: Record<"x" | "y" | "z", HTMLElement> = {
  x: document.getElementById("ax-x")!,
  y: document.getElementById("ax-y")!,
  z: document.getElementById("ax-z")!,
};

const UNIT_MODES = ["auto", "m", "cm", "mm"] as const;
type UnitMode = (typeof UNIT_MODES)[number];

/** Unit label and world-to-unit factor for one length. Auto picks by
 * magnitude (world unit assumed to be a meter): 1 m and above scales
 * as meters, 0.01 m and above as centimeters, below that as
 * millimeters, and shows plain numbers without a unit name (the
 * numbers are conditional, the active mode shows in the status bar).
 * Fixed modes serve files authored in another unit (OBJ/STL/FBX carry
 * no reliable unit information) and label their numbers. */
function unitFor(world: number): { unit: string; factor: number } {
  const mode = settings.general.units as UnitMode;
  if (mode === "m") return { unit: "m", factor: 1 };
  if (mode === "cm") return { unit: "cm", factor: 100 };
  if (mode === "mm") return { unit: "mm", factor: 1000 };
  if (world >= 1) return { unit: "", factor: 1 };
  if (world >= 0.01) return { unit: "", factor: 100 };
  return { unit: "", factor: 1000 };
}

/** Formats one world-space length, e.g. 2 m, 20 cm, 5 mm; plain
 * numbers (no unit name) in the auto mode. */
function formatLength(world: number): string {
  const { unit, factor } = unitFor(world);
  return unit ? `${Number((world * factor).toPrecision(3))} ${unit}` : `${Number((world * factor).toPrecision(3))}`;
}

/** Formats the model size with one unit for all three dimensions,
 * picked by the largest one; each dimension number is colored like its
 * axis so it is clear which dimension is which. Returns HTML. */
function formatSizeHtml(size: THREE.Vector3): string {
  const { unit, factor } = unitFor(Math.max(size.x, size.y, size.z));
  const dim = (v: number, color: string) =>
    `<span style="color:${color}">${Number((v * factor).toPrecision(3))}</span>`;
  const label = unit ? ` ${unit}` : "";
  return (
    `${dim(size.x, AXIS_COLOR_HEX.x)} × ${dim(size.y, AXIS_COLOR_HEX.y)}` +
    ` × ${dim(size.z, AXIS_COLOR_HEX.z)}${label}`
  );
}

/** Hotkey M: auto -> m -> cm -> mm -> auto. */
function cycleUnits(): void {
  const at = UNIT_MODES.indexOf(settings.general.units as UnitMode);
  const next = UNIT_MODES[(at + 1) % UNIT_MODES.length];
  setSetting("general", "units", next);
  updateStatusBadges();
  // Keep the Settings select in sync while the dialog is open.
  const select = document.getElementById("set-units") as HTMLSelectElement | null;
  if (select) select.value = next;
}

/** Animation readout on the left, next to the model stats: the active
 * clip name, a paused marker, and a tooltip with the Space hint. */
function updateAnimationBadge(): void {
  const names = viewer.animationClipNames;
  animEl.hidden = names.length === 0;
  if (names.length === 0) return;
  const name = names[viewer.animationIndex] ?? "";
  const state = viewer.animationPaused ? t("status.animPaused") : t("status.animPlaying");
  animEl.textContent = viewer.animationPaused ? `${name} (${state})` : name;
  animEl.title =
    names.length > 1
      ? t("status.animTipMulti", { name, state, count: names.length })
      : t("status.animTip", { name, state });
}

/** Grid step readout (the measurement unit for the model size), the
 * model size readout, the active unit mode and the XYZ axis legend:
 * per-axis colors; the dimmed letter is styled exactly like the
 * disabled status icons (plain text color at 30% opacity). */
function updateStatusBadges(): void {
  const size = viewer.modelSize;
  sizeEl.hidden = !size;
  if (size) {
    sizeEl.innerHTML = formatSizeHtml(size);
    sizeEl.title = t("status.sizeTip");
  }
  const mode = settings.general.units;
  unitsEl.textContent = mode === "auto" ? t("units.autoShort") : mode;
  unitsEl.title = t("status.unitsTip");
  const step = viewer.gridStep;
  gridStepEl.hidden = step === null;
  if (step !== null) {
    gridStepEl.textContent = `${t("status.gridStep")}: ${formatLength(step)}`;
    gridStepEl.title = t("status.gridStepTip");
  }
  const dim = viewer.dimmedAxis;
  for (const axis of ["x", "y", "z"] as const) {
    const el = axisEls[axis];
    if (dim === axis) {
      // Same recipe as the disabled .status-icon entries: text color at
      // 30% opacity over the panel background.
      el.style.color = "var(--text)";
      el.style.opacity = "0.3";
    } else {
      el.style.color = AXIS_COLOR_HEX[axis];
      el.style.opacity = "";
    }
  }
  axesEl.title = t("status.axes");
}

// The gizmo recolors in the render loop; this keeps the readout in the
// same frame instead of waiting for the next status refresh.
viewer.onAxisDimChange = () => updateStatusBadges();

// The WebView2 default context menu (Back, Refresh, Save as, Print)
// exposes the app as a plain HTML page; a model viewer has no use for it.
window.addEventListener("contextmenu", (e) => e.preventDefault());

// Saved settings (grid, wireframe) must be applied to the viewer before the
// menu binds, so checkmarks reflect the loaded state. The saved language is
// applied before any t() call (menus, dialogs) is made.
await loadSettings();
viewer.setGridVisible(settings.view.grid);
viewer.setWireframe(settings.view.wireframe);
viewer.setBBoxVisible(settings.view.bbox);
viewer.setAxesVisible(settings.view.axes);
viewer.setSkeletonVisible(settings.view.skeleton);
viewer.setGridColor(settings.view.gridColor);
viewer.setWireframeColor(settings.view.wireframeColor);
viewer.setBBoxColor(settings.view.bboxColor);
viewer.setBackgroundColor(settings.view.backgroundColor);
viewer.setAxesOpacity(settings.view.axesOpacity);
if (settings.general.hdriPath) {
  // Deferred: the renderer and PMREM are ready; load without blocking UI.
  void loadHDRIPath(settings.general.hdriPath);
}
await setLanguage(settings.general.language);
// Load user plugins after settings and language are ready.
void loadPlugins();

// Inline the animated line-md icons into every element carrying a
// data-icon attribute (dialog headers, about link). Static HTML only;
// menu icons are inserted by menu.ts when a menu opens.
document.querySelectorAll<HTMLElement>("[data-icon]").forEach((el) => {
  el.innerHTML = iconSvg(el.dataset.icon!);
});

// ---------- shared actions (menu + hotkeys) ----------

function toggleGrid(): void {
  viewer.setGridVisible(!viewer.gridVisible);
  setSetting("view", "grid", viewer.gridVisible);
  refreshStatusIcons();
}

function toggleWireframe(): void {
  viewer.setWireframe(!viewer.wireframeOn);
  setSetting("view", "wireframe", viewer.wireframeOn);
  refreshStatusIcons();
}

/** View > Bounding box (hotkey B): cube edges around the whole model. */
function toggleBBox(): void {
  viewer.setBBoxVisible(!viewer.bboxVisible);
  setSetting("view", "bbox", viewer.bboxVisible);
  refreshStatusIcons();
}

/** View > World axes (hotkey A): toggle the XYZ lines in the viewport. */
function toggleAxes(): void {
  const on = !settings.view.axes;
  setSetting("view", "axes", on);
  viewer.setAxesVisible(on);
  refreshStatusIcons();
  const checkbox = document.getElementById("set-axes-visible") as HTMLInputElement | null;
  if (checkbox) checkbox.checked = on;
}

/** View > Skeleton: toggle the bone helper (only for animated models). */
function toggleSkeleton(): void {
  if (!viewer.skeletonAvailable) return;
  const on = !viewer.skeletonVisible;
  viewer.setSkeletonVisible(on);
  setSetting("view", "skeleton", on);
  refreshStatusIcons();
  menuBar.refreshOpenMenu();
}

/** Num 5 / View > Orthographic: projection toggle with a status badge. */
function toggleOrtho(): void {
  viewer.setOrthographic(!viewer.orthographic);
  refreshStatusIcons();
}

/** Parses an .hdr file and uses it as the studio environment. */
function applyHDRI(buffer: ArrayBuffer): void {
  const texture = new HDRLoader().createDataTexture(buffer);
  viewer.setHDRI(texture);
  refreshStatusIcons();
}

/** Load an HDRI by its absolute path (native dialog / persisted setting). */
async function loadHDRIPath(path: string): Promise<void> {
  try {
    const res = await fetch(convertFileSrc(path));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    applyHDRI(await res.arrayBuffer());
    setSetting("general", "hdriPath", path);
  } catch (err) {
    console.warn("Could not load HDRI", err);
    setStatus(t("status.hdriFailed", { message: err instanceof Error ? err.message : String(err) }), true);
  }
}

/** Tools > Load HDRI: native dialog on Windows, HTML input in the browser. */
async function openHDRIDialog(): Promise<void> {
  if ("__TAURI_INTERNALS__" in window) {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({ multiple: false, filters: [{ name: "HDR image", extensions: ["hdr"] }] });
      if (typeof picked === "string") await loadHDRIPath(picked);
      return;
    } catch (err) {
      console.warn("Native HDRI dialog failed, falling back", err);
    }
  }
  hdriInput.click();
}

hdriInput.addEventListener("change", () => {
  const file = hdriInput.files?.[0];
  if (file) void file.arrayBuffer().then(applyHDRI);
  hdriInput.value = "";
});

/** Tools > Reset HDRI or click on the status icon: default lighting. */
function resetHDRI(): void {
  viewer.resetHDRI();
  setSetting("general", "hdriPath", "");
  refreshStatusIcons();
}

/** File > Open (hotkey O). In Tauri the native dialog returns a real
 * file path, so arrow-key folder navigation works for picked files too;
 * the plain HTML input stays as a fallback for the dev browser. */
async function openFileDialog(): Promise<void> {
  if ("__TAURI_INTERNALS__" in window) {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({
        multiple: false,
        filters: [{ name: "Models", extensions: SUPPORTED_EXTENSIONS.map((e) => e.slice(1)) }],
      });
      if (typeof picked === "string") await openPath(picked);
      return;
    } catch (err) {
      console.warn("Native open dialog failed, falling back", err);
    }
  }
  fileInput.click();
}

/** A model is opening: modal dialogs must not stay above the loading. */
function closeDialogsForModelOpen(): void {
  for (const dialog of ALL_DIALOGS) {
    if (dialog.open) dialog.close();
  }
}

// ---------- full screen & interface ----------

let fullscreenOn = false;

/** Icons in the status bar reflecting the enabled View states; titles are
 * re-read so a language switch updates them too. */
function refreshStatusIcons(): void {
  const states: [string, () => boolean, () => string, boolean][] = [
    ["st-grid", () => viewer.gridVisible, () => t("menu.grid"), true],
    ["st-wireframe", () => viewer.wireframeOn, () => t("menu.wireframe"), true],
    ["st-bbox", () => viewer.bboxVisible, () => t("menu.boundingBox"), true],
    ["st-fullscreen", () => fullscreenOn, () => t("menu.fullscreen"), true],
    ["st-axes-toggle", () => settings.view.axes, () => t("menu.axes"), true],
    ["st-skeleton", () => viewer.skeletonVisible, () => viewer.skeletonVisible ? t("status.skeletonOn") : t("status.skeletonOff"), true],
    ["st-hdri", () => viewer.hdriLoaded, () => t("status.hdriOff"), true],
  ];
  for (const [id, on, title, clickable] of states) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.classList.toggle("on", on());
    el.title = id === "st-hdri" && on() ? t("status.hdriOn") : (clickable ? `${title()}, ${t("status.clickToggle")}` : title());
  }
  const proj = document.getElementById("st-proj");
  if (proj) {
    proj.textContent = viewer.orthographic ? "Orthographic" : "Perspective";
    proj.title = t("status.projection");
  }
  updateStatusBadges();
  // Notify plugins that the view state changed.
  (vk as any)._emitView?.();
}

async function toggleFullscreen(): Promise<void> {
  if ("__TAURI_INTERNALS__" in window) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const window = getCurrentWindow();
    fullscreenOn = !(await window.isFullscreen());
    await window.setFullscreen(fullscreenOn);
  } else {
    // Dev-server fallback in a plain browser.
    if (document.fullscreenElement) {
      await document.exitFullscreen();
      fullscreenOn = false;
    } else {
      await document.documentElement.requestFullscreen();
      fullscreenOn = true;
    }
  }
  // Only persisted when the opt-in setting is on; apply_startup_window_state
  // re-applies it on the next launch (gated by the same setting).
  if (settings.window.rememberFullscreen) {
    setSetting("window", "fullscreen", fullscreenOn);
  }
  refreshStatusIcons();
}

async function quitApp(): Promise<void> {
  if ("__TAURI_INTERNALS__" in window) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().close();
  } else {
    window.close();
  }
}

let uiHidden = false;

/** View > Interface (hotkey H): hide the whole UI, leaving only the 3D
 * viewport, for clean screenshots. Press H again to bring it back. */
function toggleInterface(): void {
  uiHidden = !uiHidden;
  document.body.classList.toggle("ui-hidden", uiHidden);
  // The world axes are part of the 3D scene, not the UI: they stay
  // visible with the interface hidden (H).
  viewer.setAxesVisible(settings.view.axes);
}

// ---------- hotkeys (editable in the Settings dialog) ----------

type HotkeyKey = keyof AppSettings["hotkeys"];

/** The bound actions, shared by the menu, the global key listener and
 * the Settings rows. */
const HOTKEY_ACTIONS: { key: HotkeyKey; label: () => string; run: () => void }[] = [
  { key: "open", label: () => t("hotkeys.open"), run: () => void openFileDialog() },
  { key: "grid", label: () => t("hotkeys.grid"), run: toggleGrid },
  { key: "wireframe", label: () => t("hotkeys.wireframe"), run: toggleWireframe },
  { key: "boundingBox", label: () => t("hotkeys.boundingBox"), run: toggleBBox },
  { key: "units", label: () => t("hotkeys.units"), run: cycleUnits },
  { key: "playPause", label: () => t("hotkeys.playPause"), run: () => viewer.toggleAnimationPause() },
  { key: "axes", label: () => t("hotkeys.axes"), run: toggleAxes },
  { key: "skeleton", label: () => t("hotkeys.skeleton"), run: toggleSkeleton },
  { key: "reset", label: () => t("hotkeys.resetView"), run: () => viewer.frameModel(false) },
  { key: "fullscreen", label: () => t("hotkeys.fullscreen"), run: () => void toggleFullscreen() },
  { key: "interface", label: () => t("hotkeys.interface"), run: toggleInterface },
  { key: "quit", label: () => t("hotkeys.quit"), run: () => void quitApp() },
  { key: "close", label: () => t("hotkeys.close"), run: closeModel },
];

/** Keys that never form a combination on their own. */
const MODIFIER_ONLY_KEYS = new Set([
  "Control", "Alt", "Shift", "Meta", "AltGraph",
  "CapsLock", "NumLock", "ScrollLock", "ContextMenu",
]);

/** Human-readable names for bindable mouse buttons (MouseEvent.button). */
const MOUSE_BUTTON_NAMES = [
  "Mouse Left", "Mouse Middle", "Mouse Right", "Mouse Back", "Mouse Forward",
];

/** Canonical key label from the PHYSICAL key (e.code), not the character
 * (e.key): Russian and English layouts must produce the same combination -
 * this app is English-only by design. */
function keyLabel(e: KeyboardEvent): string {
  if (e.code === "Space") return "Space";
  const letter = /^Key([A-Z])$/.exec(e.code);
  if (letter) return letter[1];
  const digit = /^Digit([0-9])$/.exec(e.code);
  if (digit) return digit[1];
  return e.key.length === 1 ? e.key.toUpperCase() : e.key;
}

/** Normalizes a keyboard event to the stored combo string, e.g. "Ctrl+O",
 * "G". Modifier order is fixed: Ctrl+Alt+Shift+Meta+Key. */
function comboFromEvent(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  parts.push(keyLabel(e));
  return parts.join("+");
}

/** Same normalization for mouse buttons, e.g. "Mouse Right", "Ctrl+Mouse1". */
function comboFromMouseEvent(e: MouseEvent): string {
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  parts.push(MOUSE_BUTTON_NAMES[e.button] ?? `Mouse ${e.button}`);
  return parts.join("+");
}

function comboLabel(combo: string): string {
  return combo || "-"; // "-" = unassigned (cleared because of a duplicate)
}

const hotkeysRows = document.getElementById("hotkeys-rows")!;

/** Non-null while a hotkey button waits for the user to press the new
 * combination; Escape cancels the capture. */
let hotkeyCapture: { key: HotkeyKey; btn: HTMLButtonElement } | null = null;

// While a modal dialog is open, everything outside it is inert: WebView2
// never delivers mouse presses made over the viewport. So during a capture
// the dialog is closed and a full-screen overlay shows instead - after
// that keys AND mouse buttons can be captured anywhere.
let captureDialogWasOpen = false;
const captureOverlay = document.createElement("div");
captureOverlay.id = "capture-overlay";
captureOverlay.hidden = true;
captureOverlay.innerHTML = `<div class="capture-box" id="capture-text"></div>`;
document.body.appendChild(captureOverlay);

function renderHotkeyRows(): void {
  hotkeysRows.replaceChildren();
  for (const action of HOTKEY_ACTIONS) {
    const row = document.createElement("div");
    row.className = "hotkey-row";
    const label = document.createElement("span");
    label.className = "hotkey-label";
    label.textContent = action.label();
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "hotkey-btn";
    btn.textContent = comboLabel(settings.hotkeys[action.key]);
    btn.title = t("hotkeys.title");
    const startCapture = (): void => {
      // Cancel an ongoing capture without re-rendering: re-rendering would
      // detach this very button from the DOM before it starts capturing.
      if (hotkeyCapture) {
        hotkeyCapture.btn.classList.remove("capturing");
        hotkeyCapture.btn.textContent = comboLabel(settings.hotkeys[hotkeyCapture.key]);
        hotkeyCapture = null;
      }
      hotkeyCapture = { key: action.key, btn };
      btn.classList.add("capturing");
      btn.textContent = t("hotkeys.pressKey");
      // Un-modal the dialog for the capture (see captureOverlay above).
      if (settingsDialog.open) {
        captureDialogWasOpen = true;
        settingsDialog.close();
      }
      captureOverlay.querySelector("#capture-text")!.textContent = t("hotkeys.capture");
      captureOverlay.hidden = false;
    };
    // Capture starts on mousedown (a mouse press must be bindable, and the
    // starting click itself must not be swallowed). The click event is only
    // honored when keyboard-generated (e.detail === 0) so Enter/Space work.
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation(); // the window-level mousedown must not capture this press
      startCapture();
    });
    btn.addEventListener("click", (e) => {
      if (e.detail === 0) startCapture();
    });
    row.append(label, btn);
    hotkeysRows.appendChild(row);
  }
}

function endHotkeyCapture(): void {
  hotkeyCapture = null;
  captureOverlay.hidden = true;
  if (captureDialogWasOpen) {
    captureDialogWasOpen = false;
    settingsDialog.showModal();
  }
  renderHotkeyRows();
}

/** Stores `combo` for the action currently being captured, clearing any
 * other action that held the same combination. */
function assignHotkeyCombo(combo: string): void {
  const capture = hotkeyCapture;
  if (!capture) return;
  for (const other of HOTKEY_ACTIONS) {
    if (other.key !== capture.key && settings.hotkeys[other.key] === combo) {
      setSetting("hotkeys", other.key, "");
    }
  }
  setSetting("hotkeys", capture.key, combo);
}

function showSettings(): void {
  const launchMaximized = document.getElementById("set-launch-maximized") as HTMLInputElement;
  launchMaximized.checked = settings.window.launchMaximized;
  const alwaysOnTop = document.getElementById("set-always-on-top") as HTMLInputElement;
  alwaysOnTop.checked = settings.window.alwaysOnTop;
  const rememberFullscreen = document.getElementById("set-remember-fullscreen") as HTMLInputElement;
  rememberFullscreen.checked = settings.window.rememberFullscreen;
  (document.getElementById("set-axes-visible") as HTMLInputElement).checked = settings.view.axes;
  const unitsSelect = document.getElementById("set-units") as HTMLSelectElement;
  unitsSelect.value = settings.general.units;
  const axesOpacity = document.getElementById("set-axes-opacity") as HTMLInputElement;
  axesOpacity.value = String(settings.view.axesOpacity);
  (document.getElementById("axes-opacity-value") as HTMLElement).textContent =
    `${settings.view.axesOpacity}%`;
  const swatchKeys = {
    "set-grid-color": "gridColor",
    "set-wireframe-color": "wireframeColor",
    "set-bbox-color": "bboxColor",
    "set-bg-color": "backgroundColor",
  } as const;
  for (const [id, key] of Object.entries(swatchKeys)) {
    (document.getElementById(id) as HTMLButtonElement).style.background =
      settings.view[key];
  }
  renderHotkeyRows();
  void populateLanguages();
  settingsDialog.showModal();
}

// ---------- Help dialog (File > Help, F1) ----------

function showHelp(): void {
  // Rebuilt on every open, so a language switch or an edited hotkey
  // shows up the next time the dialog opens.
  const actions = helpDialog.querySelector<HTMLDivElement>("#help-actions")!;
  const views = helpDialog.querySelector<HTMLDivElement>("#help-views")!;
  actions.replaceChildren();
  for (const action of HOTKEY_ACTIONS) {
    actions.appendChild(helpRow(action.label(), comboLabel(settings.hotkeys[action.key])));
  }
  actions.appendChild(helpRow(t("menu.prevClip"), "Page Up"));
  actions.appendChild(helpRow(t("menu.nextClip"), "Page Down"));
  actions.appendChild(helpRow(t("help.siblingModels"), "Left / Right"));
  views.replaceChildren();
  const viewRows: [string, string][] = [
    [t("menu.front"), "Num 1"],
    [t("menu.back"), "Ctrl+Num 1"],
    [t("menu.left"), "Ctrl+Num 3"],
    [t("menu.right"), "Num 3"],
    [t("menu.top"), "Num 7"],
    [t("menu.bottom"), "Ctrl+Num 7"],
    [t("help.flip"), "Num 9"],
    [t("menu.orthographic"), "Num 5"],
    [t("help.orbit"), "Num 2 / 4 / 6 / 8"],
    [t("help.zoom"), "Num + / Num -"],
  ];
  for (const [label, combo] of viewRows) {
    views.appendChild(helpRow(label, combo));
  }
  helpDialog.showModal();
  // Open at the top: showModal focuses the close cross (the first
  // control), but a leftover scroll from a previous visit must go too.
  helpDialog.scrollTop = 0;
  const scroller = helpDialog.querySelector<HTMLDivElement>(".help-scroll")!;
  scroller.scrollTop = 0;
}

function helpRow(label: string, combo: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "help-row";
  const name = document.createElement("span");
  name.className = "help-name";
  name.textContent = label;
  const key = document.createElement("span");
  key.className = "help-combo";
  key.textContent = combo;
  row.append(name, key);
  return row;
}

// ---------- language ----------
const languageSelect = document.getElementById("set-language") as HTMLSelectElement;

async function populateLanguages(): Promise<void> {
  let names: string[] = [];
  if ("__TAURI_INTERNALS__" in window) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      names = await invoke<string[]>("list_languages");
    } catch (err) {
      console.warn("Could not list languages", err);
    }
  }
  languageSelect.replaceChildren();
  for (const name of ["english", ...names.filter((n) => n !== "english")]) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    languageSelect.appendChild(option);
  }
  languageSelect.value = currentLanguage();
}

languageSelect.addEventListener("change", () => {
  setSetting("general", "language", languageSelect.value);
  void setLanguage(languageSelect.value).then(() => {
    menuBar.rebuild();
    renderHotkeyRows();
    refreshStatusIcons();
  });
});

// Display units (Settings > General, hotkey M cycles): affects the model
// size and grid step readouts only, never the 3D world.
const unitsSelect = document.getElementById("set-units") as HTMLSelectElement;
for (const mode of UNIT_MODES) {
  const option = document.createElement("option");
  option.value = mode;
  option.textContent = t(`units.${mode}`);
  unitsSelect.appendChild(option);
}
unitsSelect.value = settings.general.units;
unitsSelect.addEventListener("change", () => {
  setSetting("general", "units", unitsSelect.value);
  updateStatusBadges();
});

// ---------- menu bar ----------

// Labels are getters so the language switch and hotkey edits show up on
// the next rebuild / open.
const menus: MenuDef[] = [
  {
    label: () => t("menu.file"),
    icon: "file",
    items: [
      { label: () => t("menu.open"), hint: () => settings.hotkeys.open, icon: "folder-arrow-right", action: () => void openFileDialog() },
      { label: () => t("menu.close"), hint: () => settings.hotkeys.close, icon: "close-small", action: closeModel },
      { label: () => t("menu.help"), hint: "F1", icon: "question-circle", action: showHelp },
      { label: () => t("menu.quit"), hint: () => settings.hotkeys.quit, icon: "logout", action: () => void quitApp() },
    ],
  },
  {
    label: () => t("menu.view"),
    icon: "image",
    items: () => {
      const items: MenuItemDef[] = [
        { label: () => t("menu.resetView"), hint: () => settings.hotkeys.reset, icon: "compass", action: () => viewer.frameModel(false) },
        { label: () => t("menu.orthographic"), hint: "Num 5", checked: () => viewer.orthographic, action: toggleOrtho },
        { separator: true },
        { label: () => t("menu.front"), hint: "Num 1", action: () => viewer.setViewPreset("front") },
        { label: () => t("menu.back"), hint: "Ctrl+Num 1", action: () => viewer.setViewPreset("back") },
        { label: () => t("menu.left"), hint: "Ctrl+Num 3", action: () => viewer.setViewPreset("left") },
        { label: () => t("menu.right"), hint: "Num 3", action: () => viewer.setViewPreset("right") },
        { label: () => t("menu.top"), hint: "Num 7", action: () => viewer.setViewPreset("top") },
        { label: () => t("menu.bottom"), hint: "Ctrl+Num 7", action: () => viewer.setViewPreset("bottom") },
        { separator: true },
        { label: () => t("menu.grid"), hint: () => settings.hotkeys.grid, checked: () => viewer.gridVisible, icon: "grid-3", action: toggleGrid },
        { label: () => t("menu.wireframe"), hint: () => settings.hotkeys.wireframe, checked: () => viewer.wireframeOn, icon: "hash", action: toggleWireframe },
        { label: () => t("menu.boundingBox"), hint: () => settings.hotkeys.boundingBox, checked: () => viewer.bboxVisible, icon: "square", action: toggleBBox },
        { label: () => t("menu.axes"), hint: () => settings.hotkeys.axes, checked: () => settings.view.axes, icon: "axes", action: toggleAxes },
        ...(viewer.skeletonAvailable ? [{ label: () => t("menu.skeleton"), hint: () => settings.hotkeys.skeleton, checked: () => viewer.skeletonVisible, icon: "skeleton", action: toggleSkeleton }] : []),
        { label: () => t("menu.fullscreen"), hint: () => settings.hotkeys.fullscreen, checked: () => fullscreenOn, icon: "arrows-diagonal", action: () => void toggleFullscreen() },
        { label: () => t("menu.interface"), hint: () => settings.hotkeys.interface, checked: () => !uiHidden, icon: "monitor-screenshot", action: toggleInterface },
      ];
      // Animation rows exist only while the loaded model has clips.
      if (viewer.animationClipNames.length > 0) {
        items.push({ separator: true });
        items.push({
          label: () => t("menu.playPause"),
          hint: () => settings.hotkeys.playPause,
          checked: () => !viewer.animationPaused,
          action: () => viewer.toggleAnimationPause(),
        });
        if (viewer.animationClipNames.length > 1) {
          items.push({ label: () => t("menu.prevClip"), hint: "Page Up", action: () => viewer.previousAnimationClip() });
          items.push({ label: () => t("menu.nextClip"), hint: "Page Down", action: () => viewer.nextAnimationClip() });
        }
      }
      return items;
    },
  },
  {
    label: () => t("menu.tools"),
    icon: "construction",
    items: [
      { label: () => t("menu.settings"), icon: "cog-loop", action: showSettings },
      { label: () => t("menu.plugins"), icon: "document-code", action: () => void showPlugins() },
      { label: () => t("menu.update"), icon: "downloading-loop", action: () => void checkForUpdates() },
      { label: () => t("menu.hdri"), icon: "image", action: () => void openHDRIDialog() },
      { label: () => t("menu.resetHdri"), action: resetHDRI },
    ],
  },
  {
    label: () => t("menu.about"),
    icon: "question-circle",
    action: showAbout,
  },
];

const menuBar = createMenuBar(document.getElementById("menubar")!, menus);

// The animation readout follows clip changes and play/pause edits.
viewer.onAnimationChange = () => {
  updateAnimationBadge();
  menuBar.refreshOpenMenu();
  (vk as any)._emitAnim?.();
};
updateAnimationBadge();
// With several clips the badge also acts as a "next clip" button.
animEl.addEventListener("click", () => viewer.nextAnimationClip());

// Clickable status readouts: same actions as the menu and hotkeys.
document.getElementById("st-grid")!.addEventListener("click", toggleGrid);
document.getElementById("st-wireframe")!.addEventListener("click", toggleWireframe);
document.getElementById("st-bbox")!.addEventListener("click", toggleBBox);
document.getElementById("st-fullscreen")!.addEventListener("click", () => void toggleFullscreen());
document.getElementById("st-axes-toggle")!.addEventListener("click", toggleAxes);
document.getElementById("st-skeleton")!.addEventListener("click", toggleSkeleton);
document.getElementById("st-hdri")!.addEventListener("click", () => {
  if (viewer.hdriLoaded) {
    viewer.resetHDRI();
    refreshStatusIcons();
  } else if (settings.general.hdriPath) {
    void loadHDRIPath(settings.general.hdriPath);
  } else {
    void openHDRIDialog();
  }
});
document.getElementById("st-hdri")!.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  if (!viewer.hdriLoaded) {
    setStatus(t("status.hdriPreviewNeedsHdri"), true);
    return;
  }
  viewer.toggleHDRIPreview();
});
unitsEl.addEventListener("click", cycleUnits);
document.getElementById("st-proj")!.addEventListener("click", toggleOrtho);

// Initial status bar: View state icons and the app version.
refreshStatusIcons();
document.getElementById("status-version")!.textContent = `v${APP_VERSION}`;

document.getElementById("settings-close")!.addEventListener("click", () => settingsDialog.close());

// Settings categories (macOS style sidebar): one visible pane at a time.
for (const catButton of settingsDialog.querySelectorAll<HTMLButtonElement>(".settings-cat")) {
  catButton.addEventListener("click", () => {
    const cat = catButton.dataset.cat!;
    for (const other of settingsDialog.querySelectorAll(".settings-cat")) {
      other.classList.toggle("active", other === catButton);
    }
    for (const pane of settingsDialog.querySelectorAll<HTMLElement>(".settings-pane")) {
      pane.hidden = pane.dataset.cat !== cat;
    }
  });
}
/** Fills the plugin list with a checkbox per discovered .js file. */
async function showPlugins(): Promise<void> {
  const list = document.getElementById("plugins-list")!;
  list.replaceChildren();
  let files: string[] = [];
  if ("__TAURI_INTERNALS__" in window) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      files = await invoke<string[]>("list_plugins");
    } catch (err) {
      console.warn("Could not list plugins", err);
    }
  }
  if (files.length === 0) {
    const empty = document.createElement("p");
    empty.className = "dialog-note";
    empty.textContent = t("plugins.empty");
    list.appendChild(empty);
  }
  for (const file of files) {
    const name = file.replace(/\.js$/i, "");
    const row = document.createElement("label");
    row.className = "plugin-row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = settings.plugins.enabled.includes(name);
    cb.addEventListener("change", () => {
      const enabled = settings.plugins.enabled.filter((n) => n !== name);
      if (cb.checked) enabled.push(name);
      setSetting("plugins", "enabled", enabled);
    });
    const label = document.createElement("span");
    label.textContent = file;
    row.append(cb, label);
    list.appendChild(row);
  }
  pluginsDialog.showModal();
}

document.getElementById("plugins-close")!.addEventListener("click", () => pluginsDialog.close());
document.getElementById("plugins-open-folder")!.addEventListener("click", async () => {
  if (!("__TAURI_INTERNALS__" in window)) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("open_plugins_folder").catch((err) => console.warn("Could not open plugins folder", err));
});


document.getElementById("help-close-x")!.addEventListener("click", () => helpDialog.close());

document.getElementById("set-launch-maximized")!.addEventListener("change", (e) => {
  setSetting("window", "launchMaximized", (e.target as HTMLInputElement).checked);
});

document.getElementById("set-always-on-top")!.addEventListener("change", async (e) => {
  const on = (e.target as HTMLInputElement).checked;
  setSetting("window", "alwaysOnTop", on);
  // Apply immediately, not only on the next launch.
  if ("__TAURI_INTERNALS__" in window) {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().setAlwaysOnTop(on);
    } catch (err) {
      console.warn("Could not toggle always on top", err);
    }
  }
});

document.getElementById("set-axes-visible")!.addEventListener("change", (e) => {
  const on = (e.target as HTMLInputElement).checked;
  setSetting("view", "axes", on);
  viewer.setAxesVisible(on);
  refreshStatusIcons();
});

document.getElementById("set-remember-fullscreen")!.addEventListener("change", (e) => {
  const on = (e.target as HTMLInputElement).checked;
  setSetting("window", "rememberFullscreen", on);
  // Enabling it mid-session captures the current state right away, so the
  // next launch matches what is on screen now.
  if (on) setSetting("window", "fullscreen", fullscreenOn);
});

// Axes opacity slider (Settings > Colors): live preview, persisted.
const axesOpacityInput = document.getElementById("set-axes-opacity") as HTMLInputElement;
const axesOpacityValue = document.getElementById("axes-opacity-value")!;
axesOpacityInput.addEventListener("input", () => {
  const percent = Number(axesOpacityInput.value);
  setSetting("view", "axesOpacity", percent);
  viewer.setAxesOpacity(percent);
  axesOpacityValue.textContent = `${percent}%`;
});

// Status bar FPS, refreshed twice a second from the render loop counter.
const fpsEl = document.getElementById("status-fps")!;
fpsEl.title = t("status.fps");
setInterval(() => {
  fpsEl.textContent = `${viewer.fps} fps`;
}, 500);

// App version badge: click opens the update check.
const versionEl = document.getElementById("status-version")!;
versionEl.title = `!votekickViewer3D v${APP_VERSION}. ${t("update.clickHint")}`;
versionEl.style.cursor = "pointer";
versionEl.addEventListener("click", () => void checkForUpdates());
// Check once on launch so an available update highlights the badge
// without the user having to click it first.
void checkForUpdatesSilently();

// Viewport colors (Settings > Colors): a ShareX style picker per row,
// persisted and applied on OK.
const COLOR_ROWS: { id: string; key: "gridColor" | "wireframeColor" | "bboxColor" | "backgroundColor"; apply: (hex: string) => void }[] = [
  { id: "set-grid-color", key: "gridColor", apply: (hex) => viewer.setGridColor(hex) },
  { id: "set-wireframe-color", key: "wireframeColor", apply: (hex) => viewer.setWireframeColor(hex) },
  { id: "set-bbox-color", key: "bboxColor", apply: (hex) => viewer.setBBoxColor(hex) },
  { id: "set-bg-color", key: "backgroundColor", apply: (hex) => viewer.setBackgroundColor(hex) },
];

for (const row of COLOR_ROWS) {
  document.getElementById(row.id)!.addEventListener("click", async () => {
    const hex = await openColorPicker(settings.view[row.key], settings.general.recentColors);
    if (hex === null) return;
    setSetting("view", row.key, hex);
    row.apply(hex);
    (document.getElementById(row.id) as HTMLButtonElement).style.background = hex;
    // The picker keeps its own recent list; mirror the chosen color into
    // the persisted one (opaque, deduped, newest first).
    const short = hex.slice(0, 7);
    const recent = [
      short,
      ...settings.general.recentColors.filter((c) => c.toLowerCase() !== short.toLowerCase()),
    ].slice(0, 12);
    setSetting("general", "recentColors", recent);
  });
}

document.getElementById("hotkeys-reset")!.addEventListener("click", () => {
  Object.assign(settings.hotkeys, structuredClone(DEFAULTS.hotkeys));
  saveSettingsSoon();
  renderHotkeyRows();
});

// ---------- updates ----------

interface UpdateInfo {
  version: string;
  notes: string;
  page_url: string;
  download_url: string;
}

const updateStatusEl = document.getElementById("update-status")!;
const updateDetailsEl = document.getElementById("update-details")!;
const updateVersionEl = document.getElementById("update-version")!;
const updateNotesEl = document.getElementById("update-notes")!;
const updateAutoBtn = document.getElementById("update-auto") as HTMLButtonElement;
const updateManualBtn = document.getElementById("update-manual") as HTMLButtonElement;
let pendingUpdate: UpdateInfo | null = null;

/** Queries GitHub Releases via the backend (or directly in the dev
 * browser). Returns null when up to date; throws on network/parse errors. */
async function fetchUpdateInfo(): Promise<UpdateInfo | null> {
  if ("__TAURI_INTERNALS__" in window) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<UpdateInfo | null>("check_update", { current: APP_VERSION });
  }
  const res = await fetch("https://api.github.com/repos/votekickAlex/votekickViewer3D/releases/latest");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const tag = data.tag_name ?? "";
  const nums = (s: string): number[] => s.replace(/^v/, "").split(".").map((n: string) => parseInt(n) || 0);
  const a = nums(tag), b = nums(APP_VERSION);
  const newer = a.some((n, i) => n !== (b[i] ?? 0)) && a.reduce((acc, n, i) => acc || n > (b[i] ?? 0), false);
  if (!newer) return null;
  return {
    version: tag.replace(/^v/, ""),
    notes: data.body ?? "",
    page_url: data.html_url ?? "",
    download_url: (data.assets ?? []).find((x: any) => x.name?.endsWith("-setup.exe"))?.browser_download_url ?? "",
  };
}

/** Silent check at startup: only highlights the version badge, no dialog. */
async function checkForUpdatesSilently(): Promise<void> {
  try {
    const info = await fetchUpdateInfo();
    if (info) {
      versionEl.classList.add("update-available");
      versionEl.title = t("update.availableTitle", { version: info.version });
    }
  } catch (err) {
    console.warn("Update check failed", err);
  }
}

/** Queries GitHub Releases and shows the result in the update dialog;
 * called by clicking the version badge or About version. */
async function checkForUpdates(): Promise<void> {
  pendingUpdate = null;
  versionEl.classList.remove("update-available");
  versionEl.title = `!votekickViewer3D v${APP_VERSION}. ${t("update.clickHint")}`;
  updateDetailsEl.hidden = true;
  updateAutoBtn.hidden = true;
  updateManualBtn.hidden = true;
  updateStatusEl.textContent = t("update.checking");
  if (!updateDialog.open) updateDialog.showModal();
  let info: UpdateInfo | null = null;
  try {
    info = await fetchUpdateInfo();
  } catch (err) {
    updateStatusEl.textContent = t("update.failed", { message: err instanceof Error ? err.message : String(err) });
    return;
  }
  if (!info) {
    updateStatusEl.textContent = t("update.current");
    return;
  }
  pendingUpdate = info;
  // Highlight the version badge in the Z-axis green while an update exists.
  versionEl.classList.add("update-available");
  versionEl.title = t("update.availableTitle", { version: info.version });
  updateStatusEl.textContent = t("update.available");
  updateVersionEl.textContent = t("update.newVersion", { version: info.version });
  updateNotesEl.textContent = info.notes || t("update.noNotes");
  updateDetailsEl.hidden = false;
  // Always offer the manual button as a fallback: some releases have no
  // setup.exe asset or page URL, but the user still gets a visible action.
  updateManualBtn.hidden = false;
  // Automatic update needs the backend to download and run the installer.
  updateAutoBtn.hidden = !("__TAURI_INTERNALS__" in window) || !info.download_url;
}

/** Manual: open the release page / installer in the system browser. */
async function manualUpdate(): Promise<void> {
  if (!pendingUpdate) return;
  const url = pendingUpdate.page_url ||
    (pendingUpdate.version ? `https://github.com/votekickAlex/votekickViewer3D/releases/tag/v${pendingUpdate.version}` : "");
  if (!url) return;
  if ("__TAURI_INTERNALS__" in window) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url).catch((err) => console.warn("Could not open the release page", err));
  } else {
    window.open(url, "_blank");
  }
}

/** Automatic: download the installer and run it via the backend. */
async function autoUpdate(): Promise<void> {
  if (!pendingUpdate || !pendingUpdate.download_url) return;
  updateStatusEl.textContent = t("update.downloading");
  updateAutoBtn.disabled = true;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("download_installer", { url: pendingUpdate.download_url });
    updateStatusEl.textContent = t("update.installing");
    await new Promise((resolve) => setTimeout(resolve, 500));
    await quitApp();
  } catch (err) {
    updateStatusEl.textContent = t("update.failed", { message: err instanceof Error ? err.message : String(err) });
    updateAutoBtn.disabled = false;
  }
}

document.getElementById("update-close")!.addEventListener("click", () => updateDialog.close());
updateManualBtn.addEventListener("click", () => void manualUpdate());
updateAutoBtn.addEventListener("click", () => void autoUpdate());

// ---------- about ----------

function showAbout(): void {
  document.getElementById("about-version")!.textContent = t("about.version", { version: APP_VERSION });
  const v = document.getElementById("about-version")!;
  v.style.cursor = "pointer";
  v.title = t("update.clickHint");
  v.onclick = () => void checkForUpdates();
  aboutDialog.showModal();
}

document.getElementById("about-close")!.addEventListener("click", () => aboutDialog.close());

for (const id of ["about-link", "about-github"]) {
  const link = document.getElementById(id) as HTMLAnchorElement;
  link.addEventListener("click", async (e) => {
    e.preventDefault();
    const url = link.dataset.url!;
    if ("__TAURI_INTERNALS__" in window) {
      // Open in the system browser, not inside the webview.
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url).catch((err) => console.warn("Could not open the link", err));
    } else {
      window.open(url, "_blank");
    }
  });
}

fileInput.addEventListener("change", () => {
  if (fileInput.files?.length) openFile(fileInput.files[0]);
  fileInput.value = "";
});

// ---------- drag & drop ----------

let dragDepth = 0;

window.addEventListener("dragenter", (e) => {
  e.preventDefault();
  dragDepth++;
  dropHint.hidden = false;
});

window.addEventListener("dragover", (e) => e.preventDefault());

window.addEventListener("dragleave", () => {
  dragDepth--;
  if (dragDepth <= 0) {
    dragDepth = 0;
    dropHint.hidden = true;
  }
});

window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropHint.hidden = true;
  const file = e.dataTransfer?.files?.[0];
  if (file) openFile(file);
});

// ---------- loading ----------

let loadingSeq = 0;

/** Absolute path of the currently shown model, when it is known. Only
 * OS-opened files (Explorer / command line) provide one; dropped and
 * picked files do not, so Arrow Left / Right folder navigation stays
 * silent for those. */
let currentModelPath: string | null = null;

/** Arrow Left / Right: previous / next supported model file in the
 * current model's folder, wrapping around at both ends. */
async function switchModel(step: number): Promise<void> {
  if (!currentModelPath) return;
  let files: string[];
  try {
    files = await invoke<string[]>("list_models", { dir: dirname(currentModelPath) });
  } catch (err) {
    console.warn("Could not list the model folder", err);
    return;
  }
  if (files.length === 0) return;
  const lower = currentModelPath.toLowerCase();
  const index = files.findIndex((path) => path.toLowerCase() === lower);
  if (index < 0) return;
  const next = files[(index + step + files.length) % files.length];
  if (next === currentModelPath) return;
  await openPath(next);
}

/** Entry point for drag&drop and the file dialog. */
async function openFile(file: File): Promise<void> {
  closeDialogsForModelOpen();
  if (!isSupportedFile(file.name)) {
    setStatus(t("status.unsupported", { name: file.name }), true);
    return;
  }
  // Dropped files arrive alone; any stale sidecar texture base is invalid here.
  setResourceBase("");
  try {
    const buffer = await readFile(file, (p) => setLoading(true, t("status.loadingModel", { name: file.name }), p));
    // Dropped and picked files carry no folder path, so folder navigation
    // (Arrow Left / Right) is only available for OS-opened models.
    if (await loadModel(buffer, file.name)) currentModelPath = null;
  } catch (err) {
    handleLoadError(err, file.name);
  }
}

/** Entry point for files opened through the OS (command line / Explorer). */
async function openPath(path: string): Promise<void> {
  closeDialogsForModelOpen();
  if (!isSupportedFile(path)) {
    setStatus(t("status.unsupported", { name: path }), true);
    return;
  }
  const name = basename(path);
  setLoading(true, t("status.loadingModel", { name }), 0);
  try {
    const res = await fetch(convertFileSrc(path));
    if (!res.ok) throw new Error(`Cannot read file (HTTP ${res.status})`);
    // Sidecar textures (FBX/OBJ) resolve relative to the model's folder,
    // so the base must be known before parsing starts.
    setResourceBase(convertFileSrc(dirname(path)));
    const buffer = await readBodyWithProgress(res, (p) =>
      setLoading(true, t("status.loadingModel", { name }), p),
    );
    if (await loadModel(buffer, name)) currentModelPath = path;
  } catch (err) {
    handleLoadError(err, name);
  }
}

/** Reads the response body chunk by chunk so huge files show real read
 * progress instead of a frozen bar; falls back to arrayBuffer() when
 * streaming is unavailable. */
async function readBodyWithProgress(
  res: Response,
  onProgress: (p: number) => void,
): Promise<ArrayBuffer> {
  const total = Number(res.headers.get("Content-Length") ?? 0);
  if (!res.body || !total) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress(received / total);
  }
  const buffer = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.length;
  }
  return buffer.buffer;
}

async function loadModel(buffer: ArrayBuffer, name: string): Promise<boolean> {
  const seq = ++loadingSeq;
  // Parsing has no progress events; for very large files say so explicitly,
  // otherwise a long parse looks like a hang.
  const parsingText =
    buffer.byteLength > 50 * 1024 * 1024
      ? t("status.parsing", { name })
      : t("status.loadingModel", { name });
  setLoading(true, parsingText, 1);

  try {
    const result = await loadFromArrayBuffer(buffer, name);
    if (seq !== loadingSeq) return false; // superseded by another open

    viewer.setModel(result.object, result.animations);
    setStatus(
      t("status.info", {
        name,
        size: (buffer.byteLength / 1024 / 1024).toFixed(1),
        polys: countTriangles(result.object).toLocaleString("en-US"),
      }),
    );
    document.title = `${name} - ${APP_TITLE}`;
    updateStatusBadges();
    // Refresh status icons too: skeleton availability/state and the HDRI
    // icon depend on the freshly loaded model.
    refreshStatusIcons();
    // Notify plugins: a model was loaded.
    (vk as any)._emitModel?.(modelInfoForPlugin());
    return true;
  } catch (err) {
    if (seq !== loadingSeq) return false;
    handleLoadError(err, name);
    return false;
  } finally {
    if (seq === loadingSeq) setLoading(false);
  }
}

/** Total triangles across every mesh in the loaded model. */
function countTriangles(root: THREE.Object3D): number {
  let tris = 0;
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!(mesh as unknown as { isMesh?: boolean }).isMesh || !mesh.geometry) return;
    // Wireframe overlays share the source geometry and would double count.
    if ((mesh.userData as { wireOverlay?: boolean }).wireOverlay) return;
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const index = geometry.getIndex();
    const position = geometry.getAttribute("position");
    const corners = index ? index.count : position ? position.count : 0;
    tris += Math.floor(corners / 3);
  });
  return tris;
}

/** File > Close: unload the current model, leaving an empty scene. */
function closeModel(): void {
  viewer.clearModel();
  currentModelPath = null;
  document.title = APP_TITLE;
  setStatus(t("status.noModel"));
  setLoading(false);
  refreshStatusIcons();
  updateAnimationBadge();
  menuBar.refreshOpenMenu();
}

function handleLoadError(err: unknown, name: string): void {
  closeModel();
  console.error(err);
  const message = err instanceof Error ? err.message : String(err);
  const line = `Failed: ${name} - ${message}`;
  setStatus(line, true);
  void logError(line);
}

function readFile(file: File, onProgress: (p: number) => void): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onprogress = (e) => {
      if (e.lengthComputable && e.loaded > 0) onProgress(e.loaded / e.total);
    };
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error("File read error"));
    reader.readAsArrayBuffer(file);
  });
}

function setLoading(on: boolean, text?: string, progress = 0): void {
  loadingOverlay.hidden = !on;
  if (on) {
    // Re-inserting the spinner SVG replays its SMIL animation.
    loadingOverlay.querySelector<HTMLElement>("#loading-icon")!.innerHTML =
      iconSvg("downloading-loop");
    const textEl = loadingOverlay.querySelector("#loading-text")!;
    const fill = loadingOverlay.querySelector<HTMLElement>("#loading-bar-fill")!;
    if (text) textEl.textContent = text;
    fill.style.width = `${Math.round(progress * 100)}%`;
  }
}

function setStatus(text: string, isError = false): void {
  statusEl.textContent = text;
  statusEl.title = text;
  statusEl.style.color = isError ? "#f28b82" : "";
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i >= 0 ? path.slice(i + 1) : path;
}

function dirname(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i > 0 ? path.slice(0, i) : ".";
}

// ---------- keyboard & mouse ----------

window.addEventListener("keydown", (e) => {
  // While a hotkey button is capturing, every key (except Escape) becomes
  // the new combination, and the global shortcuts stay silent. Escape ends
  // the capture without closing the Settings dialog, Backspace clears the
  // binding.
  if (hotkeyCapture) {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      endHotkeyCapture();
      return;
    }
    if (e.key === "Backspace" && !e.ctrlKey && !e.altKey && !e.metaKey) {
      setSetting("hotkeys", hotkeyCapture.key, "");
      endHotkeyCapture();
      return;
    }
    if (e.key !== "Escape" && !MODIFIER_ONLY_KEYS.has(e.key)) {
      assignHotkeyCombo(comboFromEvent(e));
      endHotkeyCapture();
    }
    return;
  }

  // Open dialogs swallow keys; Escape closes them natively.
  if (settingsDialog.open || pluginsDialog.open || aboutDialog.open || helpDialog.open) return;
  if (e.target instanceof HTMLInputElement) return;

  // F1: Help dialog with every hotkey.
  if (e.code === "F1") {
    e.preventDefault();
    showHelp();
    return;
  }

  // Blender-style numpad view shortcuts, fixed (not editable): e.code is
  // used, so they work with NumLock on or off and in any layout.
  switch (e.code) {
    case "Numpad1":
      e.preventDefault();
      viewer.setViewPreset(e.ctrlKey ? "back" : "front");
      return;
    case "Numpad3":
      e.preventDefault();
      viewer.setViewPreset(e.ctrlKey ? "left" : "right");
      return;
    case "Numpad7":
      e.preventDefault();
      viewer.setViewPreset(e.ctrlKey ? "bottom" : "top");
      return;
    case "Numpad9":
      e.preventDefault();
      viewer.flipView();
      return;
    case "Numpad5":
      e.preventDefault();
      toggleOrtho();
      return;
    case "Numpad4":
      e.preventDefault();
      viewer.orbitView(-5, 0);
      return;
    case "Numpad6":
      e.preventDefault();
      viewer.orbitView(5, 0);
      return;
    case "Numpad8":
      e.preventDefault();
      viewer.orbitView(0, 5);
      return;
    case "Numpad2":
      e.preventDefault();
      viewer.orbitView(0, -5);
      return;
    case "NumpadAdd":
      e.preventDefault();
      viewer.zoomView(0.8);
      return;
    case "NumpadSubtract":
      e.preventDefault();
      viewer.zoomView(1.25);
      return;
    case "PageUp":
      e.preventDefault();
      viewer.previousAnimationClip();
      return;
    case "PageDown":
      e.preventDefault();
      viewer.nextAnimationClip();
      return;
  }

  // Arrow Left / Right: previous / next model in the current model's
  // folder (fixed binding). With a menu open the keys are consumed by the
  // menu itself; here they stay inert while the pointer sits on the menu
  // bar so browsing models cannot start from it.
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    if ((e.target as HTMLElement | null)?.closest?.("#menubar")) return;
    e.preventDefault();
    void switchModel(e.key === "ArrowRight" ? 1 : -1);
    return;
  }

  for (const action of HOTKEY_ACTIONS) {
    const combo = settings.hotkeys[action.key];
    if (combo && comboFromEvent(e) === combo) {
      e.preventDefault();
      action.run();
      // If a dropdown is open, its checkmarks must reflect the change.
      menuBar.refreshOpenMenu();
      return;
    }
  }
});

let mouseHotkeyConsumed = false;

window.addEventListener("mousedown", (e) => {
  // Mouse buttons are bindable too: while capturing, any press (with
  // modifiers, e.g. Ctrl+Mouse Right) becomes the new combination.
  if (hotkeyCapture) {
    e.preventDefault();
    e.stopPropagation();
    assignHotkeyCombo(comboFromMouseEvent(e));
    endHotkeyCapture();
    mouseHotkeyConsumed = true;
    return;
  }

  // Open dialogs and clicks on UI controls are UI actions, not hotkeys.
  if (settingsDialog.open || pluginsDialog.open || aboutDialog.open || helpDialog.open) return;
  const target = e.target as HTMLElement | null;
  if (
    target instanceof HTMLButtonElement ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLAnchorElement ||
    (target && target.closest("#menubar, .dialog-actions"))
  ) {
    return;
  }

  for (const action of HOTKEY_ACTIONS) {
    const combo = settings.hotkeys[action.key];
    if (combo && comboFromMouseEvent(e) === combo) {
      e.preventDefault();
      mouseHotkeyConsumed = true;
      action.run();
      menuBar.refreshOpenMenu();
      return;
    }
  }
});

// A mouse button used as a hotkey must not also trigger the context menu.
window.addEventListener("contextmenu", (e) => {
  if (hotkeyCapture || mouseHotkeyConsumed) {
    e.preventDefault();
    mouseHotkeyConsumed = false;
  }
});

// ---------- error log (log.txt next to the exe, AppData fallback) ----------

async function logError(message: string): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window)) return;
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    await invoke("log_error", { message });
  } catch (err) {
    console.warn("Could not write to log", err);
  }
}

// ---------- OS integration (only runs inside the Tauri webview) ----------

if ("__TAURI_INTERNALS__" in window) {
  const { invoke } = await import("@tauri-apps/api/core");
  const { getCurrentWebview } = await import("@tauri-apps/api/webview");

  // Ensure the translation template %APPDATA%\...\lang\english.json exists
  // (backend only writes it when missing). Translators copy, edit and
  // rename it; the result shows up in Settings > Language.
  try {
    await invoke("save_language_template", { json: englishTemplate() });
  } catch (err) {
    console.warn("Could not create the language template", err);
  }

  // A path given on first launch, before the frontend was listening.
  const initial = await invoke<string | null>("initial_file");
  if (initial) openPath(initial);

  // Files routed from a second app instance (single-instance plugin).
  await getCurrentWebview().listen<string>("open-file", (event) => openPath(event.payload));
}
