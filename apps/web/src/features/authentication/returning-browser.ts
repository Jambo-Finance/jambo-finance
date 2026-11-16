const signInHistoryKey = 'jambo-finance-has-signed-in';

export function hasSignedInBefore(): boolean {
  try {
    return window.localStorage.getItem(signInHistoryKey) === '1';
  } catch {
    return false;
  }
}

export function rememberSuccessfulSignIn(): void {
  try {
    if (hasSignedInBefore()) return;
    window.localStorage.setItem(signInHistoryKey, '1');
    // The native storage event only reaches other documents.
    window.dispatchEvent(new Event(signInHistoryKey));
  } catch {
    // Storage availability must never affect sign-in.
  }
}

export function subscribeToSignInHistory(onChange: () => void): () => void {
  function onStorage(event: StorageEvent) {
    if (event.key === signInHistoryKey || event.key === null) onChange();
  }
  window.addEventListener('storage', onStorage);
  window.addEventListener(signInHistoryKey, onChange);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(signInHistoryKey, onChange);
  };
}
