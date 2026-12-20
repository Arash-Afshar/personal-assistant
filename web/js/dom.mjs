function morphdom() {
  return window.morphdom;
}

function isField(el) {
  return el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT");
}

function focusKey(el) {
  if (!el) return "";
  return (
    el.getAttribute("data-focus-key")
    || el.getAttribute("name")
    || el.id
    || ""
  );
}

function findField(root, key) {
  if (!key || !root) return null;
  for (const node of root.querySelectorAll("input, textarea, select")) {
    if (focusKey(node) === key) return node;
  }
  return null;
}

export function isNearBottom(scroll, threshold = 80) {
  if (!scroll) return true;
  return scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - threshold;
}

/** Patch root children to match html; preserve focus/selection/scroll/details. */
export function patch(root, html, options = {}) {
  if (!root) return;
  const md = morphdom();
  if (!md) {
    root.innerHTML = html;
    return;
  }
  const scrollSelector = options.scrollSelector || ".scroll";
  const scroll = root.querySelector(scrollSelector);
  const stickBottom = options.stickBottom != null
    ? !!options.stickBottom
    : !!(scroll && isNearBottom(scroll));
  const savedTop = scroll && !stickBottom ? scroll.scrollTop : null;

  const active = document.activeElement;
  const keepFocus = isField(active) && root.contains(active);
  const key = keepFocus ? focusKey(active) : "";
  const selection = keepFocus ? { start: active.selectionStart, end: active.selectionEnd } : null;
  const liveValue = keepFocus ? active.value : null;

  const tmp = document.createElement("div");
  tmp.className = root.className;
  tmp.innerHTML = html;

  md(root, tmp, {
    childrenOnly: true,
    getNodeKey(el) {
      if (!(el instanceof Element)) return undefined;
      return (
        el.getAttribute("data-msg-id")
        || el.getAttribute("data-message-id")
        || el.getAttribute("data-focus-key")
        || el.id
        || undefined
      );
    },
    onBeforeElUpdated(fromEl, toEl) {
      if (fromEl === active && isField(fromEl) && liveValue != null) {
        toEl.value = liveValue;
      }
      if (
        fromEl.tagName === "IMG"
        && fromEl.dataset.loaded
        && fromEl.dataset.attach
        && fromEl.dataset.attach === toEl.dataset.attach
        && fromEl.src
      ) {
        toEl.src = fromEl.src;
        toEl.dataset.loaded = "1";
      }
      if (fromEl.tagName === "AUDIO" && toEl.tagName === "AUDIO") return false;
      if (fromEl.tagName === "DETAILS" && toEl.tagName === "DETAILS") {
        if (fromEl.open) toEl.setAttribute("open", "");
        else toEl.removeAttribute("open");
      }
      return true;
    },
  });

  if (key) {
    const next = findField(root, key);
    if (next) {
      next.focus();
      if (selection && typeof next.setSelectionRange === "function") {
        try {
          next.setSelectionRange(selection.start, selection.end);
        } catch {
          // ignore
        }
      }
    }
  }

  const nextScroll = root.querySelector(scrollSelector);
  if (nextScroll) {
    if (stickBottom) nextScroll.scrollTop = nextScroll.scrollHeight;
    else if (savedTop != null) nextScroll.scrollTop = savedTop;
  }
}

export function createRenderer(draw) {
  let frame = 0;
  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      draw();
    });
  }
  function sync() {
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    draw();
  }
  return { schedule, sync };
}
