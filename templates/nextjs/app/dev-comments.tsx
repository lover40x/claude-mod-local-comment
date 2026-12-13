"use client";

import { useEffect, useMemo, useRef, useState } from "react";

// Dev only (app/layout.tsx mounts it under `next dev`): click any element, write a comment, and it lands in
// .scratch/preview-comments.jsonl through /api/dev/comments, where the Claude Browser Comment Mod plugin hands it to Claude.
// Reference images go with it: Attach, paste into the box, or drop onto it.
// The Comment button is a small round chip (from 0.6.0; a wide pill before, which covered the UI being checked): drag
// it anywhere, and it stays there for this origin (localStorage). A drag is not a click; its tooltip says the rest.
// The dot on the chip says whether a Claude session reads this server's comments (green) or none does (red:
// the route refuses them, and the comment stays in the box), checked every 5 seconds while the page is shown.
// Claude Browser Comment Mod overlay 0.6.1: the plugin compares this line with its own template's and offers
// Update overlay when they differ. Change it with every change to this file or the route.

type Target = { el: Element; rect: DOMRect };
// GET /api/dev/comments: this server's folder, and the folder whose session receives its comments, or null.
type Heard = { cwd: string; to: string | null };

// As the route takes them (app/api/dev/comments/route.ts).
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_IMAGES = 6;
const imagesIn = (files: FileList | null | undefined) => [...(files ?? [])].filter((f) => IMAGE_TYPES.includes(f.type));

function selectorOf(el: Element): string {
  const parts: string[] = [];
  for (let e: Element | null = el; e && e !== document.body; e = e.parentElement) {
    if (e.id) {
      parts.unshift(`#${CSS.escape(e.id)}`);
      break;
    }
    const classes = [...e.classList].slice(0, 2).map((c) => `.${CSS.escape(c)}`).join("");
    const siblings = e.parentElement ? [...e.parentElement.children].filter((c) => c.tagName === e!.tagName) : [];
    const nth = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(e) + 1})` : "";
    parts.unshift(e.tagName.toLowerCase() + classes + nth);
  }
  return parts.join(" > ");
}

const isOurs = (el: EventTarget | null) => el instanceof Element && !!el.closest("[data-dev-comments]");

// A modal popup (Radix, Headless UI, …) sets `pointer-events: none` on <body>, closes on a press or a focus outside
// itself, and pulls focus back into itself. The overlay sits outside every popup, so it takes its pointer events back
// (on its root's style) and stops these events at the window, before the page's listeners on document see them.
const GUARDED = ["pointerdown", "mousedown", "touchstart", "focusin", "focusout"] as const;

// Cmd+Shift+E (Ctrl+Shift+E off a Mac) turns comment mode on and off, even while a field has focus.
const isToggleKey = (e: KeyboardEvent) => (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === "KeyE";

// The chip: its size, its gap to the window's edges, and where a drag left it (top-left, in px; null: the bottom-right
// corner). A press that moves less than DRAG_PX is a click.
const CHIP = 32;
const EDGE = 8;
const DRAG_PX = 4;
const SPOT_KEY = "dev-comments:chip";
type Spot = { x: number; y: number };
type Grab = { id: number; x: number; y: number; dx: number; dy: number; isMoving: boolean };
const isSpot = (v: unknown): v is Spot =>
  !!v && typeof (v as Spot).x === "number" && typeof (v as Spot).y === "number";
// Inside the window, as it is now (a smaller window pulls the chip back in).
const within = ({ x, y }: Spot): Spot => ({
  x: Math.max(EDGE, Math.min(x, innerWidth - CHIP - EDGE)),
  y: Math.max(EDGE, Math.min(y, innerHeight - CHIP - EDGE)),
});

export default function DevComments() {
  const [isOn, setIsOn] = useState(false);
  const [hover, setHover] = useState<DOMRect | null>(null);
  // On touch (a phone, or the browser's device emulation) there is no hover: the first tap, or a finger slid over the
  // page, outlines an element (armed), and a tap on that same element picks it. Before 0.6.1 a tap picked at once,
  // with no outline first.
  const [armed, setArmed] = useState<DOMRect | null>(null);
  const armedEl = useRef<Element | null>(null);
  const isTouch = useRef(false);
  const [target, setTarget] = useState<Target | null>(null);
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState("");
  const [images, setImages] = useState<File[]>([]);
  // Unknown (no dot) until the first check.
  const [heard, setHeard] = useState<Heard | null>(null);
  // Read after mount: the server can't know the platform, and the Comment button is server-rendered.
  const [keys, setKeys] = useState({ toggle: "", send: "" });
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  // Read after mount, as the server has no localStorage.
  const [spot, setSpot] = useState<Spot | null>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const grab = useRef<Grab | null>(null);
  const wasDragged = useRef(false);

  const previews = useMemo(() => images.map((f) => URL.createObjectURL(f)), [images]);
  useEffect(() => () => previews.forEach((url) => URL.revokeObjectURL(url)), [previews]);
  const attach = (files: File[]) => files.length && setImages((had) => [...had, ...files].slice(0, MAX_IMAGES));

  const close = () => {
    setTarget(null);
    setImages([]);
  };

  const toggle = () => {
    setIsOn((on) => !on);
    close();
    setHover(null);
    setArmed(null);
    armedEl.current = null;
  };

  useEffect(() => {
    const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
    setKeys(isMac ? { toggle: "⌘⇧E", send: "cmd+enter" } : { toggle: "Ctrl+Shift+E", send: "ctrl+enter" });
    const guard = (e: Event) => {
      const moving = e.type === "focusout" && isOurs((e as FocusEvent).relatedTarget);
      if (isOurs(e.target) || moving) e.stopPropagation();
    };
    const shortcut = (e: KeyboardEvent) => {
      if (!isToggleKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      toggle();
    };
    for (const type of GUARDED) window.addEventListener(type, guard, true);
    window.addEventListener("keydown", shortcut, true);
    return () => {
      for (const type of GUARDED) window.removeEventListener(type, guard, true);
      window.removeEventListener("keydown", shortcut, true);
    };
  }, []);

  // Dragging the chip. Native listeners on window: the guard above stops our own presses at the window, before
  // React's handlers would see them. The pointer is captured once the press moves, so the click that follows the
  // release lands on the chip (never on the page under it), where wasDragged swallows it.
  useEffect(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(SPOT_KEY) ?? "null");
      if (isSpot(saved)) setSpot(within(saved));
    } catch {}
    const down = (e: PointerEvent) => {
      const el = chip.current;
      if (!el || e.button !== 0 || !(e.target instanceof Node) || !el.contains(e.target)) return;
      const r = el.getBoundingClientRect();
      wasDragged.current = false;
      grab.current = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top, isMoving: false };
    };
    const spotOf = (g: Grab, e: PointerEvent) => within({ x: e.clientX - g.dx, y: e.clientY - g.dy });
    const move = (e: PointerEvent) => {
      const g = grab.current;
      if (!g || e.pointerId !== g.id) return;
      if (!g.isMoving) {
        if (Math.hypot(e.clientX - g.x, e.clientY - g.y) < DRAG_PX) return;
        g.isMoving = true;
        chip.current?.setPointerCapture(e.pointerId);
      }
      e.preventDefault();
      setSpot(spotOf(g, e));
    };
    const up = (e: PointerEvent) => {
      const g = grab.current;
      if (!g || e.pointerId !== g.id) return;
      grab.current = null;
      if (!g.isMoving) return;
      wasDragged.current = true;
      const at = spotOf(g, e);
      setSpot(at);
      try {
        localStorage.setItem(SPOT_KEY, JSON.stringify(at));
      } catch {}
    };
    const fit = () => setSpot((s) => s && within(s));
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("resize", fit);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("resize", fit);
    };
  }, []);

  useEffect(() => {
    if (!isOn) return;
    const move = (e: MouseEvent) => {
      if (target || isOurs(e.target)) return;
      setHover(e.target instanceof Element ? e.target.getBoundingClientRect() : null);
    };
    // While picking, a press only picks: a popup's press-outside, a link or a button under it doesn't act on it.
    const press = (e: Event) => {
      if (e.type === "pointerdown") isTouch.current = (e as PointerEvent).pointerType !== "mouse";
      if (!isOurs(e.target)) e.stopPropagation();
    };
    const arm = (el: Element) => {
      armedEl.current = el;
      setArmed(el.getBoundingClientRect());
      setHover(null);
    };
    const under = (e: TouchEvent) => {
      const t = e.touches[0];
      const el = t && document.elementFromPoint(t.clientX, t.clientY);
      return el && !isOurs(el) ? el : null;
    };
    // A finger down outlines what it is on; a finger sliding arms what it ends on (no click follows a slide).
    const touchStart = (e: TouchEvent) => {
      const el = target ? null : under(e);
      if (el) setHover(el.getBoundingClientRect());
    };
    const touchMove = (e: TouchEvent) => {
      const el = target ? null : under(e);
      if (el) arm(el);
    };
    const click = (e: MouseEvent) => {
      if (isOurs(e.target) || !(e.target instanceof Element)) return;
      e.preventDefault();
      e.stopPropagation();
      const kind = (e as PointerEvent).pointerType;
      if ((kind ? kind !== "mouse" : isTouch.current) && armedEl.current !== e.target) return arm(e.target);
      armedEl.current = null;
      setArmed(null);
      setTarget({ el: e.target, rect: e.target.getBoundingClientRect() });
      setHover(null);
    };
    // The armed outline follows its element when the page scrolls.
    const scroll = () => armedEl.current && setArmed(armedEl.current.getBoundingClientRect());
    // Escape stops commenting and leaves a popup under the overlay open.
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (target) close();
      else setIsOn(false);
    };
    const presses = ["pointerdown", "mousedown", "pointerup", "mouseup"] as const;
    window.addEventListener("mousemove", move, true);
    window.addEventListener("touchstart", touchStart, { capture: true, passive: true });
    window.addEventListener("touchmove", touchMove, { capture: true, passive: true });
    window.addEventListener("scroll", scroll, { capture: true, passive: true });
    for (const type of presses) window.addEventListener(type, press, true);
    window.addEventListener("click", click, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("mousemove", move, true);
      window.removeEventListener("touchstart", touchStart, true);
      window.removeEventListener("touchmove", touchMove, true);
      window.removeEventListener("scroll", scroll, true);
      for (const type of presses) window.removeEventListener(type, press, true);
      window.removeEventListener("click", click, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [isOn, target]);

  useEffect(() => box.current?.focus(), [target]);

  const check = async () => {
    if (document.hidden) return;
    const res = await fetch("/api/dev/comments").catch(() => null);
    const body = res?.ok ? await res.json().catch(() => null) : null;
    setHeard(body && typeof body.cwd === "string" ? body : null);
  };
  useEffect(() => {
    void check();
    const timer = setInterval(check, 5000);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);
  const isUnheard = !!heard && !heard.to;

  const canSend = !!draft.trim() || images.length > 0;

  async function send() {
    if (!target || !canSend) return;
    const { el } = target;
    const text = ((el as HTMLElement).innerText || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 120);
    const form = new FormData();
    form.set("path", location.pathname + location.search);
    form.set("selector", selectorOf(el));
    form.set("text", text);
    form.set("comment", draft);
    for (const image of images) form.append("image", image);
    const res = await fetch("/api/dev/comments", { method: "POST", body: form });
    const why = res.ok ? "" : ((await res.json().catch(() => null))?.error?.message ?? String(res.status));
    setNote(res.ok ? "Sent to Claude" : "Not sent: " + why);
    setTimeout(() => setNote(""), res.ok ? 2500 : 8000);
    void check();
    if (res.ok) {
      setDraft("");
      close();
    }
  }

  const outline = (r: DOMRect, color: string): React.CSSProperties => ({
    position: "fixed", left: r.left - 2, top: r.top - 2, width: r.width + 4, height: r.height + 4,
    border: `2px solid ${color}`, borderRadius: 4, pointerEvents: "none", zIndex: 99998,
  });
  // The popup's height, about: taller by a row of thumbnails once images are attached.
  const tall = images.length ? 210 : 150;
  const below = target && target.rect.bottom + tall < innerHeight;
  const small: React.CSSProperties = { marginLeft: 4, fontSize: 11, opacity: 0.65 };

  return (
    <div data-dev-comments style={{ font: "13px system-ui, sans-serif", pointerEvents: "auto" }}>
      {isOn && hover && <div style={outline(hover, "#f97316")} />}
      {isOn && !target && armed && (
        <>
          <div style={outline(armed, "#f97316")} />
          <div
            style={{
              position: "fixed", zIndex: 99999, pointerEvents: "none", whiteSpace: "nowrap",
              left: Math.max(EDGE, Math.min(armed.left, innerWidth - 150)),
              top: armed.top > 30 ? armed.top - 28 : Math.min(armed.bottom + 6, innerHeight - 30),
              padding: "3px 8px", borderRadius: 6, fontSize: 12, color: "#fff", background: "#f97316",
            }}
          >
            Tap again to comment
          </div>
        </>
      )}
      {target && <div style={outline(target.rect, "#2563eb")} />}
      {target && (
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            attach(imagesIn(e.dataTransfer.files));
          }}
          style={{
            position: "fixed", zIndex: 99999, width: 300, padding: 8, background: "#fff", borderRadius: 8,
            boxShadow: "0 4px 20px rgba(0,0,0,.2)",
            left: Math.min(target.rect.left, innerWidth - 316),
            top: below ? target.rect.bottom + 8 : Math.max(8, target.rect.top - tall + 10),
          }}
        >
          {isUnheard && (
            <div style={{ marginBottom: 6, color: "#b91c1c", fontSize: 12 }}>
              No Claude session reads this server&apos;s comments ({heard?.cwd}): Send will refuse.
            </div>
          )}
          <textarea
            ref={box}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => (e.metaKey || e.ctrlKey) && e.key === "Enter" && send()}
            onPaste={(e) => {
              const pasted = imagesIn(e.clipboardData.files);
              if (!pasted.length) return;
              e.preventDefault();
              attach(pasted);
            }}
            placeholder="Comment for Claude… (paste or drop images)"
            rows={3}
            style={{ width: "100%", boxSizing: "border-box", padding: 6, border: "1px solid #d4d4d8", borderRadius: 6, resize: "vertical", font: "inherit" }}
          />
          {images.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
              {previews.map((url, i) => (
                <div key={url} style={{ position: "relative", width: 52, height: 52 }}>
                  {/* eslint-disable-next-line @next/next/no-img-element -- a local blob preview */}
                  <img src={url} alt={images[i]?.name ?? ""} style={{ width: 52, height: 52, objectFit: "cover", borderRadius: 4, border: "1px solid #d4d4d8" }} />
                  <button
                    onClick={() => setImages((had) => had.filter((_, j) => j !== i))}
                    aria-label="Remove image"
                    style={{
                      position: "absolute", top: -6, right: -6, width: 18, height: 18, lineHeight: "16px", padding: 0,
                      borderRadius: 999, background: "#111827", color: "#fff", fontSize: 12,
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          <input
            ref={picker}
            type="file"
            accept={IMAGE_TYPES.join(",")}
            multiple
            hidden
            onChange={(e) => {
              attach(imagesIn(e.target.files));
              e.target.value = "";
            }}
          />
          <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 6 }}>
            <button
              onClick={() => picker.current?.click()}
              disabled={images.length >= MAX_IMAGES}
              title={`Up to ${MAX_IMAGES} images: PNG, JPEG, GIF or WebP`}
              style={{ padding: "4px 10px" }}
            >
              Attach{images.length > 0 && <span style={small}>{images.length}</span>}
            </button>
            <span style={{ flex: 1 }} />
            <button onClick={close} style={{ padding: "4px 10px" }}>Cancel</button>
            <button onClick={send} disabled={!canSend} style={{ padding: "4px 10px", background: "#111827", color: "#fff", borderRadius: 6 }}>
              Send <span style={small}>{keys.send}</span>
            </button>
          </div>
        </div>
      )}
      <div
        style={{
          position: "fixed", zIndex: 99999, width: CHIP, height: CHIP,
          ...(spot ? { left: spot.x, top: spot.y } : { right: 16, bottom: 16 }),
        }}
      >
        <button
          ref={chip}
          onClick={() => {
            if (wasDragged.current) wasDragged.current = false;
            else toggle();
          }}
          aria-label={isOn ? "Stop commenting" : "Comment mode"}
          aria-pressed={isOn}
          title={[
            isOn ? "Commenting: click an element · Esc to stop" : `Comment mode${keys.toggle && ` (${keys.toggle})`}`,
            heard && (heard.to ? `Comments reach the Claude session in ${heard.to}` : `No Claude session reads comments for ${heard.cwd}`),
            "Drag to move",
          ].filter(Boolean).join(" · ")}
          style={{
            position: "relative", width: CHIP, height: CHIP, padding: 0, border: 0, borderRadius: 999,
            display: "grid", placeItems: "center", cursor: grab.current?.isMoving ? "grabbing" : "pointer",
            touchAction: "none", userSelect: "none", opacity: isOn || note ? 1 : 0.85,
            background: isOn ? "#f97316" : "#111827", color: "#fff", boxShadow: "0 2px 8px rgba(0,0,0,.3)",
          }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
          {heard && (
            <span
              aria-hidden
              style={{
                position: "absolute", top: -1, right: -1, width: 10, height: 10, borderRadius: 999,
                background: heard.to ? "#22c55e" : "#ef4444", border: "2px solid #fff", boxSizing: "border-box",
              }}
            />
          )}
        </button>
        {/* What the last Send did, beside the chip on the side with room, for a few seconds. */}
        {note && (
          <div
            role="status"
            style={{
              position: "absolute", top: "50%", transform: "translateY(-50%)", whiteSpace: "nowrap",
              ...((spot ? spot.x : innerWidth) > innerWidth / 2 ? { right: CHIP + 6 } : { left: CHIP + 6 }),
              padding: "4px 8px", borderRadius: 6, fontSize: 12, color: "#fff", pointerEvents: "none",
              background: note.startsWith("Not sent") ? "#b91c1c" : "#111827", boxShadow: "0 2px 8px rgba(0,0,0,.25)",
            }}
          >
            {note}
          </div>
        )}
      </div>
    </div>
  );
}
