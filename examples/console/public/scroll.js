/**
 * Pure sticky-bottom scroll controller for the Muad'Dib Console chat pane.
 * Auto-scrolls to the latest message ONLY while the user is at/near the bottom;
 * pauses auto-scroll whenever the user scrolls up with wheel/trackpad/scrollbar.
 */

export const DEFAULT_BOTTOM_THRESHOLD_PX = 48;

export function isNearBottom(
  el,
  thresholdPx = DEFAULT_BOTTOM_THRESHOLD_PX,
) {
  if (!el) return true;
  const scrollHeight = Number(el.scrollHeight) || 0;
  const scrollTop = Number(el.scrollTop) || 0;
  const clientHeight = Number(el.clientHeight) || 0;
  return scrollHeight - scrollTop - clientHeight <= thresholdPx;
}

export function createChatScrollController(el, options = {}) {
  const thresholdPx = options.thresholdPx ?? DEFAULT_BOTTOM_THRESHOLD_PX;
  const onScrolledUpChange = options.onScrolledUpChange ?? (() => {});
  let pinnedToBottom = true;

  const notify = () => {
    onScrolledUpChange(!pinnedToBottom);
  };

  return {
    isPinned() {
      return pinnedToBottom;
    },
    handleScroll() {
      const next = isNearBottom(el, thresholdPx);
      if (next !== pinnedToBottom) {
        pinnedToBottom = next;
        notify();
      }
      return pinnedToBottom;
    },
    onNewContent() {
      if (!pinnedToBottom) {
        return false;
      }
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
      return true;
    },
    jumpToBottom() {
      pinnedToBottom = true;
      notify();
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    },
  };
}
