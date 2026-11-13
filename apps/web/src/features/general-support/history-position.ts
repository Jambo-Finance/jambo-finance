type HistoryPosition = { scope: string; top: number; messageNumber?: string; offset: number; after?: string };

// The Account and Workspace controllers outlive the protected ticket subtree.
const positions = new WeakMap<object, HistoryPosition>();

function messages(history: HTMLElement) {
  return history.querySelectorAll<HTMLElement>('[data-support-message-number]');
}

export function rememberSupportHistory(owner: object, scope: string, history: HTMLElement) {
  const pending = positions.get(owner);
  if (pending?.scope === scope && pending.after) {
    // A second tab switch can interrupt the authorized reads for the same anchor.
    delete pending.after;
    return;
  }
  const top = history.getBoundingClientRect().top;
  const visible = [...messages(history)].find(message => message.getBoundingClientRect().bottom > top);
  positions.set(owner, {
    scope,
    top: history.scrollTop,
    messageNumber: visible?.dataset.supportMessageNumber,
    offset: visible ? visible.getBoundingClientRect().top - top : 0,
  });
}

export function restoreSupportHistory(owner: object, scope: string, history: HTMLElement, nextAfter: string | null) {
  const position = positions.get(owner);
  if (!position) return;
  if (position.scope !== scope) {
    positions.delete(owner);
    return;
  }
  const message = position.messageNumber
    ? [...messages(history)].find(row => row.dataset.supportMessageNumber === position.messageNumber)
    : undefined;
  if (position.messageNumber && !message && nextAfter && BigInt(nextAfter) < BigInt(position.messageNumber)
    && (!position.after || BigInt(nextAfter) > BigInt(position.after))) {
    position.after = nextAfter;
    return 'more';
  }

  positions.delete(owner);
  history.scrollTop = message
    ? history.scrollTop + message.getBoundingClientRect().top - history.getBoundingClientRect().top - position.offset
    : position.top;
}

export function clearSupportHistory(owner: object) {
  positions.delete(owner);
}
